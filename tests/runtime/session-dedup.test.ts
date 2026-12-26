import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { getAgentSession, upsertAgentSession } from '../../src/domain/agentSessions.js';
import { listAutomationSteps } from '../../src/domain/automationAudit.js';
import { getInboxEvent, ingestInboxBatch, triagePendingInboxEvents } from '../../src/domain/inbox.js';
import { createItem, getItem } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { loadPluginRegistry } from '../../src/plugins/index.js';
import { dispatchAgentSession, registerInMemoryPlugins } from '../../src/server/wave2Bridge.js';
import {
  dispatchInboxEventToRuntime,
  evaluateSessionDedupCandidates,
  extractHighSignalAnchors,
  listManagedWorktrees,
  resolveEffectiveBaseBranch,
  runAgentPipeline,
  startManagedRuntimeSession,
  type AgentRuntimePlugin,
  type RuntimeRecentSessionSnapshot,
  type StageExecutionRequest,
} from '../../src/runtime/index.js';
import type { NavMarkPlugin } from '../../src/shared/pluginSdk.js';

function initTestGitRepo(repoDir: string, files: Record<string, string>, extraBranch?: string): void {
  mkdirSync(repoDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.org']);
  git(['config', 'user.name', 'Test Developer']);
  git(['remote', 'add', 'origin', 'https://gitlab.corp.example.com/ai-course/course-classrooom.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init repo']);

  if (extraBranch) {
    git(['checkout', '-b', extraBranch]);
    const extraFile = join(repoDir, 'qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift');
    mkdirSync(join(extraFile, '..'), { recursive: true });
    writeFileSync(extraFile, 'struct HomeworkPhotoPicker {}\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'feat: add homework photo picker']);
    git(['checkout', 'main']);
  }
}

function registerCheckoutRow(db: Db, projectId: number, repoPath: string, defaultBranch = 'main'): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, default_branch, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoPath), defaultBranch, now, now, now);
}

describe('Pre-dispatch Mission session deduplication & explicit branch resolution', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    registerInMemoryPlugins([]);
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-session-dedup-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    db = openDb(join(navHome, 'navmark.db'));
  });

  afterEach(() => {
    registerInMemoryPlugins([]);
    db.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('extracts high-signal anchors accurately while ignoring UUIDs, branch suffix hashes, and generic noise', () => {
    const anchors = extractHighSignalAnchors([
      'Course_iOS_Package_mac5 #1434 编译失败，分支 release/homework-v2-26f739360，提交 e4f743064，报错在 qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift',
      '会话 94bc043b-0c8c-449f-9493-3cbb1743ea97 关联 KESUPPORT-90123；忽略 UTF-8、SHA-256、IOS-18、#12、main、index.ts、package.json',
    ]);

    const pairs = anchors.map((a) => `${a.kind}:${a.value}`);
    expect(pairs).toContain('ci_job_name:course_ios_package_mac5');
    expect(pairs).toContain('build_number:#1434');
    expect(pairs).toContain('branch_name:release/homework-v2-26f739360');
    expect(pairs).toContain('commit_sha:e4f743064');
    expect(pairs).toContain('file_path:qinghe_plugin/ios/classes/homeworkphotopicker.swift');
    expect(pairs).toContain('ticket_key:kesupport-90123');

    // Noise must NEVER be extracted as strong anchors:
    // - UUID segments (`94bc043b`, `3cbb1743ea97`)
    // - Branch trailing hash (`26f739360` attached via `-`)
    // - Non-ticket prefixes (`UTF-8`, `SHA-256`, `IOS-18`), small list `#12`, generic branch/files
    const shaValues = anchors.filter((a) => a.kind === 'commit_sha').map((a) => a.value);
    expect(shaValues).toEqual(['e4f743064']);
    expect(pairs.some((p) => p.includes('utf-8') || p.includes('sha-256') || p.includes('ios-18'))).toBe(false);
    expect(pairs.some((p) => p.includes('#12'))).toBe(false);
    expect(pairs.some((p) => p.includes('index.ts') || p.includes('package.json'))).toBe(false);
  });

  it('prevents double-scoring path + basename of the same file and keeps single-file / single-branch overlaps as weak allow', () => {
    const nowMs = Date.parse('2026-12-24T19:45:00.000Z');
    const recentIso = '2026-12-24T19:44:00.000Z';

    // 1. Only a shared source file path (no build #, no commit SHA, no branch, no ticket) -> weak (score=2), NOT strong
    const fileOnly = evaluateSessionDedupCandidates({
      targetTexts: ['修改 qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift 的弹窗文案'],
      projectKeys: ['gitlab.corp.example.com/ai-course/course-classrooom'],
      projectPaths: ['/repo/course-classrooom'],
      nowMs,
      candidates: [
        {
          sessionId: 'sess-other-bug',
          origin: 'external',
          cwd: 'course-classrooom',
          title: '修复相册权限提示',
          status: 'idle',
          lastAssistantMessage:
            '已修改 qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift（HomeworkPhotoPicker.swift）中的权限文案。',
          updatedAt: recentIso,
          source: 'runtime_live',
        },
      ],
    });
    expect(fileOnly.decision).toBe('allow');
    expect(fileOnly.strongMatch).toBeNull();
    expect(fileOnly.weakMatch?.score).toBe(2);

    // 2. Only a shared routine release branch -> weak (score=2), NOT strong
    const branchOnly = evaluateSessionDedupCandidates({
      targetTexts: ['release/5.3.0 上发现登录按钮点击无响应'],
      projectKeys: ['gitlab.corp.example.com/ai-course/course-classrooom'],
      projectPaths: ['/repo/course-classrooom'],
      nowMs,
      candidates: [
        {
          sessionId: 'sess-branch-other',
          origin: 'external',
          cwd: 'course-classrooom',
          title: '修复 release/5.3.0 音频播放问题',
          status: 'running',
          lastAssistantMessage: '在 release/5.3.0 分支修复了播放器音量调节。',
          updatedAt: recentIso,
          source: 'runtime_live',
        },
      ],
    });
    expect(branchOnly.decision).toBe('allow');
    expect(branchOnly.strongMatch).toBeNull();
    expect(branchOnly.weakMatch?.score).toBe(2);

    // 3. Build number #1434 + distinctive filename HomeworkPhotoPicker.swift -> score=4 -> strong skip
    const compositeHit = evaluateSessionDedupCandidates({
      targetTexts: ['#1434 编译失败，报错 HomeworkPhotoPicker.swift'],
      projectKeys: ['gitlab.corp.example.com/ai-course/course-classrooom'],
      projectPaths: ['/repo/course-classrooom'],
      nowMs,
      candidates: [
        {
          sessionId: '94bc043b-0c8c-449f-9493-3cbb1743ea97',
          origin: 'external',
          cwd: 'course-classrooom',
          title: '清理 Mac 5 构建机',
          status: 'idle',
          lastAssistantMessage:
            '排查了构建 #1434 的报错，根因在 qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift 缺少导入。',
          updatedAt: recentIso,
          source: 'runtime_live',
        },
      ],
    });
    expect(compositeHit.decision).toBe('skip');
    expect(compositeHit.strongMatch?.score).toBe(4);
    expect(compositeHit.strongMatch?.sessionId).toBe('94bc043b-0c8c-449f-9493-3cbb1743ea97');

    // 4. Short SHA matches full 40-char commit SHA -> strong skip
    const shaPrefixHit = evaluateSessionDedupCandidates({
      targetTexts: ['提交 e4f743064 导致编译失败'],
      projectKeys: ['gitlab.corp.example.com/ai-course/course-classrooom'],
      projectPaths: ['/repo/course-classrooom'],
      nowMs,
      candidates: [
        {
          sessionId: 'sess-sha-full',
          origin: 'external',
          cwd: 'course-classrooom',
          title: '无关标题',
          status: 'idle',
          lastAssistantMessage: '问题引入提交为 e4f743064a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d。',
          updatedAt: recentIso,
          source: 'runtime_live',
        },
      ],
    });
    expect(shaPrefixHit.decision).toBe('skip');
    expect(shaPrefixHit.strongMatch?.score).toBe(4);
  });

  it('intercepts real-world collision (unrelated title "清理 Mac 5 构建机" with latest reply containing #1434 / e4f743064 / HomeworkPhotoPicker.swift) before worktree creation and executeStage', async () => {
    const repoDir = join(tempDir, 'repos', 'course-classrooom');
    initTestGitRepo(repoDir, { 'README.md': '# course-classrooom\n' }, 'release/homework-v2-26f739360');
    const project = addProjectByRemote(db, 'https://gitlab.corp.example.com/ai-course/course-classrooom.git');
    registerCheckoutRow(db, project.id, repoDir, 'main');

    const recentTs = new Date(Date.now() - 2 * 60_000).toISOString();
    const existingKettuSessionId = '94bc043b-0c8c-449f-9493-3cbb1743ea97';

    let executeStageCalls = 0;
    let dispatchedAckCalls = 0;

    const mockKettuRuntime: AgentRuntimePlugin = {
      id: 'kettu',
      displayName: 'Kettu',
      capabilities: {
        structuredOutput: 'history_schema_validated',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        managesOwnWorktree: false,
        openDesktopApp: true,
        archiveQuotaRelease: true,
        subSessionRoles: true,
        externalSessionSync: true,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async listRecentSessions(): Promise<RuntimeRecentSessionSnapshot[]> {
        return [
          {
            sessionId: existingKettuSessionId,
            origin: 'external',
            cwd: 'course-classrooom',
            title: '清理 Mac 5 构建机',
            status: 'idle',
            lastAssistantMessage: [
              '磁盘清理完成后顺便排查了 Course_iOS_Package_mac5 #1434 编译失败：',
              '分支 release/homework-v2-26f739360 的提交 e4f743064 修改了 qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift，导致 iOS 打包失败，已定位根因。',
            ].join('\n'),
            updatedAt: recentTs,
          },
        ];
      },
      async executeStage<T>(_req: StageExecutionRequest) {
        executeStageCalls += 1;
        return {
          externalSessionId: 'should-never-launch',
          structured: null as T,
          rawLastMessage: '',
          usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimated: true },
        };
      },
    };

    const testPlugin: NavMarkPlugin = {
      id: 'youdao-test',
      version: '0.1.0',
      displayName: 'Youdao Test',
      agentRuntimes: [mockKettuRuntime],
      inboxSources: [
        {
          id: 'popo',
          label: 'POPO',
          async onEventDispatched() {
            dispatchedAckCalls += 1;
          },
        },
      ],
    };
    const registry = await loadPluginRegistry({ extraPlugins: [testPlugin] });

    ingestInboxBatch(db, 'popo', {
      events: [
        {
          externalEventId: 'popo-dingmaoni-1434',
          channelType: 'direct_chat',
          channelName: '丁毛妮',
          sender: '丁毛妮',
          title: 'Course_iOS_Package_mac5 #1434 编译失败',
          kind: 'bug',
          firstTsMs: Date.now() - 60_000,
          lastTsMs: Date.now() - 60_000,
          inputFingerprint: 'fp-1434',
          payload: {
            description:
              'Course_iOS_Package_mac5 #1434 编译报错，分支 release/homework-v2-26f739360，commit e4f743064，报错文件 qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift',
          },
        },
      ],
    });
    const evt = db
      .prepare<{ id: string }>('SELECT id FROM inbox_event LIMIT 1')
      .get()!;

    const result = await dispatchInboxEventToRuntime(db, registry, {
      eventId: evt.id,
      projectKey: project.projectKey,
      repoRoot: repoDir,
      runtimeId: 'kettu',
      origin: 'navmark_auto',
      worktreeMode: 'always',
    });

    // 1. Blocked cleanly before worktree allocation or executeStage
    expect(result.pipeline.status).toBe('dedup_skipped');
    expect(result.pipeline.sessionId).toBeNull();
    expect(result.pipeline.workspace).toBeNull();
    expect(result.pipeline.dedupMatch?.sessionId).toBe(existingKettuSessionId);
    expect(result.pipeline.dedupMatch?.title).toBe('清理 Mac 5 构建机');
    expect(result.pipeline.dedupMatch?.score).toBeGreaterThanOrEqual(8);
    expect(executeStageCalls).toBe(0);
    expect(dispatchedAckCalls).toBe(0);
    expect(listManagedWorktrees(db)).toHaveLength(0);

    // 2. Item & inbox event preserve full traceability (never silently dropped)
    const updatedItem = getItem(db, result.item.id);
    expect(updatedItem.status).toBe('developing');
    expect(updatedItem.latestProgress).toContain(existingKettuSessionId);
    expect(updatedItem.latestProgress).toContain('清理 Mac 5 构建机');
    expect(updatedItem.nextStep).toContain(existingKettuSessionId);

    const updatedEvent = getInboxEvent(db, evt.id)!;
    expect(updatedEvent.handlingStatus).toBe('processed');
    expect(updatedEvent.dispatchedSessionId).toBe(existingKettuSessionId);
    expect(updatedEvent.handlingReason).toContain(existingKettuSessionId);
    expect(updatedEvent.handlingReason).toContain('清理 Mac 5 构建机');

    // 3. Matched external session synced cleanly without fabricating fake preRunmark
    const syncedSess = getAgentSession(db, existingKettuSessionId);
    expect(syncedSess).not.toBeNull();
    expect(syncedSess?.origin).toBe('external');
    expect(syncedSess?.preRunmark).toBeNull();

    // 4. Guard audit step recorded with structured evidence
    const steps = listAutomationSteps(db, { module: 'agent_execution', limit: 20 });
    const skipStep = steps.find((s) => s.action === 'dispatch_dedup_skipped');
    expect(skipStep).toBeDefined();
    expect(skipStep?.status).toBe('skipped');
    expect(skipStep?.title).toContain(existingKettuSessionId);
  });

  it('allows normal auto-dispatch when recent sessions have no anchor overlap, and respects manual dispatch override', async () => {
    const repoDir = join(tempDir, 'repos', 'allow-dispatch-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const ok = true;\n' });
    const project = addProjectByRemote(db, 'https://gitlab.corp.example.com/ai-course/course-classrooom.git');
    registerCheckoutRow(db, project.id, repoDir, 'main');

    const recentTs = new Date(Date.now() - 5 * 60_000).toISOString();
    let executeStageCalls = 0;

    const runtime: AgentRuntimePlugin = {
      id: 'kettu',
      displayName: 'Kettu',
      capabilities: {
        structuredOutput: 'history_schema_validated',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        managesOwnWorktree: false,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: true,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async listRecentSessions(): Promise<RuntimeRecentSessionSnapshot[]> {
        return [
          {
            sessionId: 'sess-disk-cleanup-only',
            origin: 'external',
            cwd: repoDir,
            title: '清理 Mac 5 构建机',
            status: 'idle',
            lastAssistantMessage: '已清理 ~/Library/Developer/Xcode/DerivedData 释放 42GB 磁盘空间。',
            updatedAt: recentTs,
          },
        ];
      },
      async executeStage<T>(req: StageExecutionRequest) {
        executeStageCalls += 1;
        req.onStreamEvent?.({
          kind: 'status',
          text: `Started kettu session kettu-new-${executeStageCalls}`,
          timestamp: new Date().toISOString(),
        });
        return {
          externalSessionId: `kettu-new-${executeStageCalls}`,
          structured: {
            summary: 'Investigated build failure',
            rootCauseMechanism: '',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
            wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
          } as unknown as T,
          rawLastMessage: 'done',
          usage: { promptTokens: 20, completionTokens: 10, cachedTokens: 0, estimated: false },
        };
      },
    };

    const item = createItem(db, {
      kind: 'bug',
      title: 'Course_iOS_Package_mac5 #1434 编译失败',
      description: 'commit e4f743064 in qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift',
      projects: [project.projectKey],
    }).item;

    // 1. Unrelated existing session -> auto-dispatch proceeds normally
    const res = await runAgentPipeline(db, {
      runtime,
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: item.id,
      origin: 'navmark_auto',
      worktreeMode: 'never',
      enableForensic: false,
      enableReview: false,
    });
    expect(res.status).toBe('succeeded');
    expect(res.sessionId).toBe('kettu-new-1');
    expect(executeStageCalls).toBe(1);

    // 2. Manual dispatch (`origin: 'navmark_manual'`) bypasses `auto_only` pre-dispatch dedup even if DB now has a recent matching session
    upsertAgentSession(db, {
      sessionId: 'manual-existing-match',
      runtimePlugin: 'kettu',
      origin: 'external',
      projectKey: project.projectKey,
      cwd: repoDir,
      title: '清理 Mac 5 构建机',
      status: 'idle',
      settled: true,
      lastAssistantMessage: '已定位 #1434 / e4f743064 / HomeworkPhotoPicker.swift 问题',
      externalUpdatedAt: recentTs,
    });
    const manualRes = await startManagedRuntimeSession(db, {
      runtime,
      pluginId: 'youdao',
      itemId: item.id,
      projectKey: project.projectKey,
      cwd: repoDir,
      origin: 'navmark_manual',
      title: `${item.id} manual rerun`,
      useWorktree: 'never',
      enableForensic: false,
      enableReview: false,
      startTimeoutMs: 2_000,
    });
    expect(manualRes.dedupSkipped).toBeUndefined();
    expect(manualRes.session.sessionId).toBe('kettu-new-2');
    expect(executeStageCalls).toBe(2);
  });

  it('degrades safely (fail-open) when runtime.listRecentSessions throws or times out', async () => {
    const repoDir = join(tempDir, 'repos', 'degrade-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const ok = true;\n' });
    const project = addProjectByRemote(db, 'https://gitlab.corp.example.com/ai-course/course-classrooom.git');
    registerCheckoutRow(db, project.id, repoDir, 'main');

    let executeStageCalls = 0;
    const flakyRuntime: AgentRuntimePlugin = {
      id: 'kettu',
      displayName: 'Kettu',
      capabilities: {
        structuredOutput: 'history_schema_validated',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        managesOwnWorktree: false,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: true,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async listRecentSessions() {
        throw new Error('Kettu MCP connection refused');
      },
      async executeStage<T>() {
        executeStageCalls += 1;
        return {
          externalSessionId: 'kettu-after-degrade',
          structured: {
            summary: 'Completed after graceful dedup fallback',
            rootCauseMechanism: '',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
            wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
          } as unknown as T,
          rawLastMessage: 'done',
          usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, estimated: false },
        };
      },
    };

    const item = createItem(db, {
      kind: 'bug',
      title: 'KESUPPORT-88881 crash on startup',
      projects: [project.projectKey],
    }).item;

    const res = await runAgentPipeline(db, {
      runtime: flakyRuntime,
      pluginId: 'youdao',
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: item.id,
      origin: 'navmark_auto',
      worktreeMode: 'never',
      enableForensic: false,
      enableReview: false,
    });
    expect(res.status).toBe('succeeded');
    expect(res.sessionId).toBe('kettu-after-degrade');
    expect(executeStageCalls).toBe(1);

    const warnSteps = listAutomationSteps(db, { module: 'plugins', limit: 20 });
    expect(warnSteps.some((s) => s.action === 'plugin_hook_error' && s.status === 'warning')).toBe(true);
  });

  it('ignores failed/archived/stale/passive sessions and matches across project_relation linked projects', async () => {
    const mainRepo = join(tempDir, 'repos', 'course-ios');
    const pluginRepo = join(tempDir, 'repos', 'qinghe-plugin');
    initTestGitRepo(mainRepo, { 'README.md': '# main\n' });
    initTestGitRepo(pluginRepo, { 'README.md': '# plugin\n' });

    const mainProj = addProjectByRemote(db, 'https://gitlab.corp.example.com/ai-course/course-ios.git');
    const pluginProj = addProjectByRemote(db, 'https://gitlab.corp.example.com/ai-course/qinghe-plugin.git');
    registerCheckoutRow(db, mainProj.id, mainRepo, 'main');
    registerCheckoutRow(db, pluginProj.id, pluginRepo, 'main');

    // Link mainProj -> pluginProj via project_relation
    db.prepare(
      `INSERT INTO project_relation (source_project_id, target_project_id, kind, label, created_at)
       VALUES (?, ?, 'dependency', 'qinghe_plugin', ?)`,
    ).run(mainProj.id, pluginProj.id, new Date().toISOString());

    const staleTs = new Date(Date.now() - 12 * 3_600_000).toISOString();
    const freshTs = new Date(Date.now() - 10 * 60_000).toISOString();

    // Seed ineligible sessions that MUST NOT block dispatch
    upsertAgentSession(db, {
      sessionId: 'failed-sess',
      runtimePlugin: 'kettu',
      origin: 'navmark_auto',
      projectKey: mainProj.projectKey,
      cwd: mainRepo,
      title: 'Failed attempt',
      status: 'failed',
      settled: true,
      lastAssistantMessage: '#1434 e4f743064 HomeworkPhotoPicker.swift',
      externalUpdatedAt: freshTs,
    });
    upsertAgentSession(db, {
      sessionId: 'stale-sess',
      runtimePlugin: 'kettu',
      origin: 'external',
      projectKey: mainProj.projectKey,
      cwd: mainRepo,
      title: 'Old idle session',
      status: 'idle',
      settled: true,
      lastAssistantMessage: '#1434 e4f743064 HomeworkPhotoPicker.swift',
      externalUpdatedAt: staleTs,
    });
    upsertAgentSession(db, {
      sessionId: 'passive-sess',
      runtimePlugin: 'claude-cli',
      origin: 'hook_passive',
      projectKey: mainProj.projectKey,
      cwd: mainRepo,
      title: 'Passive observation',
      status: 'running',
      settled: false,
      lastAssistantMessage: '#1434 e4f743064 HomeworkPhotoPicker.swift',
      externalUpdatedAt: freshTs,
    });

    // Seed an eligible recent session on the RELATED dependency repo (`qinghe-plugin`)
    upsertAgentSession(db, {
      sessionId: 'related-repo-sess',
      runtimePlugin: 'kettu',
      origin: 'external',
      projectKey: pluginProj.projectKey,
      cwd: pluginRepo,
      title: '调试插件编译',
      status: 'idle',
      settled: true,
      lastAssistantMessage: '排查 #1434：提交 e4f743064 在 HomeworkPhotoPicker.swift 中编译报错',
      externalUpdatedAt: freshTs,
    });

    let executeStageCalls = 0;
    const runtime: AgentRuntimePlugin = {
      id: 'kettu',
      displayName: 'Kettu',
      capabilities: {
        structuredOutput: 'history_schema_validated',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: true,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>() {
        executeStageCalls += 1;
        return {
          externalSessionId: 'should-not-run',
          structured: null as T,
          rawLastMessage: '',
          usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimated: true },
        };
      },
    };

    const item = createItem(db, {
      kind: 'bug',
      title: '#1434 编译失败',
      description: 'commit e4f743064 in qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift',
      projects: [mainProj.projectKey],
    }).item;

    const launched = await startManagedRuntimeSession(db, {
      runtime,
      pluginId: 'youdao',
      itemId: item.id,
      projectKey: mainProj.projectKey,
      cwd: mainRepo,
      origin: 'navmark_auto',
      title: `${item.id} ${item.title}`,
      useWorktree: 'always',
      enableForensic: false,
      enableReview: false,
    });

    expect(launched.dedupSkipped).toBe(true);
    expect(launched.dedupMatch?.sessionId).toBe('related-repo-sess');
    expect(launched.session.sessionId).toBe('related-repo-sess');
    expect(executeStageCalls).toBe(0);
    expect(listManagedWorktrees(db)).toHaveLength(0);
  });

  it('resolves explicit existing branch from task text in resolveEffectiveBaseBranch instead of blindly falling back to main', () => {
    const repoDir = join(tempDir, 'repos', 'branch-detect-repo');
    initTestGitRepo(repoDir, { 'README.md': '# repo\n' }, 'release/homework-v2-26f739360');
    const project = addProjectByRemote(db, 'https://gitlab.corp.example.com/ai-course/course-classrooom.git');
    registerCheckoutRow(db, project.id, repoDir, 'main');

    const item = createItem(db, {
      kind: 'bug',
      title: 'Course_iOS_Package_mac5 #1434 编译失败',
      description: '分支 release/homework-v2-26f739360 提交 e4f743064 缺少符号',
      projects: [project.projectKey],
    }).item;

    // 1. Existing branch mentioned in description -> selected over defaultBranch (`main`)
    expect(
      resolveEffectiveBaseBranch(db, {
        itemId: item.id,
        projectKey: project.projectKey,
        repoRoot: repoDir,
        hintTexts: [item.title, item.description],
      }),
    ).toBe('release/homework-v2-26f739360');

    // 2. Non-existent branch mentioned -> safely falls back to `main`
    expect(
      resolveEffectiveBaseBranch(db, {
        itemId: item.id,
        projectKey: project.projectKey,
        repoRoot: repoDir,
        hintTexts: ['分支 release/does-not-exist-9999 报错'],
      }),
    ).toBe('main');
  });

  it('intercepts wave2Bridge dispatchAgentSession auto-dispatch cleanly (no sticker ack, no desktop focus, triage dispatched=0) and exposes session latest reply to triage prompt', async () => {
    const repoDir = join(tempDir, 'repos', 'wave2-dedup-repo');
    initTestGitRepo(repoDir, { 'README.md': '# course-classrooom\n' }, 'release/homework-v2-26f739360');
    const project = addProjectByRemote(db, 'https://gitlab.corp.example.com/ai-course/course-classrooom.git');
    registerCheckoutRow(db, project.id, repoDir, 'main');

    const existingSid = '94bc043b-0c8c-449f-9493-3cbb1743ea97';
    const recentTs = new Date(Date.now() - 3 * 60_000).toISOString();
    let executeCalls = 0;
    let stickerAckCalls = 0;
    let focusAppCalls = 0;

    registerInMemoryPlugins([
      {
        id: 'youdao-e2e',
        version: '0.1.0',
        displayName: 'Youdao E2E',
        inboxSources: [
          {
            id: 'popo',
            label: 'POPO',
            async onEventDispatched() {
              stickerAckCalls += 1;
            },
          },
        ],
        agentRuntimes: [
          {
            id: 'kettu',
            displayName: 'Kettu',
            capabilities: {
              structuredOutput: 'history_schema_validated',
              supportsResume: true,
              enforcesReadOnlySandbox: false,
              managesOwnWorktree: true,
              openDesktopApp: true,
              archiveQuotaRelease: true,
              subSessionRoles: true,
              externalSessionSync: true,
            },
            async probeStatus() {
              return { installed: true, reachable: true };
            },
            async listRecentSessions() {
              return [
                {
                  sessionId: existingSid,
                  origin: 'external',
                  cwd: 'course-classrooom',
                  title: '清理 Mac 5 构建机',
                  status: 'idle',
                  lastAssistantMessage:
                    '已定位 Course_iOS_Package_mac5 #1434（release/homework-v2-26f739360 / e4f743064）在 qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift 的编译失败根因。',
                  updatedAt: recentTs,
                },
              ];
            },
            async openDesktopApp() {
              focusAppCalls += 1;
              return true;
            },
            async executeStage<T>() {
              executeCalls += 1;
              return {
                externalSessionId: 'should-never-start',
                structured: null as T,
                rawLastMessage: '',
                usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimated: true },
              };
            },
          },
        ],
      },
    ]);

    // Seed an earlier local DB session row with a latest reply so we also verify triage prompt includes it
    upsertAgentSession(db, {
      sessionId: 'db-recent-session-1',
      runtimePlugin: 'kettu',
      origin: 'external',
      projectKey: project.projectKey,
      cwd: repoDir,
      title: '清理 Mac 5 构建机',
      status: 'idle',
      settled: true,
      lastAssistantMessage: '最近回复包含 #1434 排查摘要',
      externalUpdatedAt: recentTs,
    });

    const nowMs = Date.now();
    ingestInboxBatch(db, 'popo', {
      events: [
        {
          externalEventId: 'popo-auto-1434',
          channelType: 'direct_chat',
          channelName: '丁毛妮',
          sender: '丁毛妮',
          title: 'Course_iOS_Package_mac5 #1434 编译失败',
          kind: 'bug',
          firstTsMs: nowMs,
          lastTsMs: nowMs,
          inputFingerprint: 'fp-auto-1434',
          payload: {
            description:
              'Course_iOS_Package_mac5 #1434 编译失败，分支 release/homework-v2-26f739360，提交 e4f743064，文件 qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift',
          },
        },
      ],
    });
    const evt = db.prepare<{ id: string }>('SELECT id FROM inbox_event LIMIT 1').get()!;

    let capturedTriagePrompt = '';
    const triageRes = await triagePendingInboxEvents(db, {
      triggerSource: 'poll',
      autoPromote: true,
      autoDispatch: true,
      autoDispatchCutoverMs: nowMs - 10_000,
      transport: async ({ messages }) => {
        capturedTriagePrompt = messages.map((m) => m.content).join('\n');
        return {
          model: 'mock-brain',
          text: JSON.stringify({
            decisions: [
              {
                eventId: evt.id,
                action: 'promote_bug',
                confidence: 'high',
                duplicateItemId: null,
                matchedSessionId: null,
                projectKey: project.projectKey,
                suggestedTitle: 'Course_iOS_Package_mac5 #1434 编译失败',
                shouldAutoDispatch: true,
                reason: '现有 BUG 列表无此编译问题',
              },
            ],
          }),
        };
      },
      dispatchEvent: async ({ event, item, projectKey, runId, triageReason, triageConfidence }) => {
        const launched = await dispatchAgentSession(db, {
          runtimeId: 'kettu',
          inboxEventId: event.id,
          itemId: item.id,
          projectKey,
          triageReason: triageReason ?? null,
          triageConfidence: triageConfidence ?? null,
          origin: 'navmark_auto',
          focusApp: true,
          runId,
        });
        expect(launched.dedupSkipped).toBe(true);
        expect(launched.dedupMatch?.sessionId).toBe(existingSid);
        return launched.dedupSkipped ? null : { sessionId: launched.session.sessionId };
      },
    });

    // Triage prompt includes latest reply snippet of recent sessions
    expect(capturedTriagePrompt).toContain('latest: 最近回复包含 #1434 排查摘要');
    // Triage promoted the item, but pre-dispatch dedup intercepted the duplicate mission launch
    expect(triageRes.promoted).toHaveLength(1);
    expect(triageRes.dispatched).toBe(0);
    expect(executeCalls).toBe(0);
    expect(stickerAckCalls).toBe(0);
    expect(focusAppCalls).toBe(0);

    const updatedEvent = getInboxEvent(db, evt.id)!;
    expect(updatedEvent.dispatchedSessionId).toBe(existingSid);
    expect(updatedEvent.handlingReason).toContain('自动派发去重跳过');
    expect(updatedEvent.handlingReason).toContain(existingSid);
    expect(updatedEvent.handlingReason).toContain('清理 Mac 5 构建机');

    // No misleading `auto_dispatch_session` step was written
    const inboxSteps = listAutomationSteps(db, { module: 'inbox', limit: 20 });
    expect(inboxSteps.some((s) => s.action === 'auto_dispatch_session')).toBe(false);
  });

  it('ignores foreign NavMark item IDs, same-prefix foreign tracker keys, and unrelated-project sessions (KESUPPORT-7334 regression)', async () => {
    // 1. Unit check: explicitItemId + explicitTrackerKey filter out contrasted foreign IDs
    const anchors = extractHighSignalAnchors(
      [
        'BUG-0164',
        'KESUPPORT-7334 SimplePPT 第22页动画缺失（不同于 BUG-0163 / REQ-0012 / KESUPPORT-7333 的视频拖动问题）',
      ],
      {
        explicitItemId: 'BUG-0164',
        explicitTrackerKey: 'KESUPPORT-7334',
      },
    );
    const ticketValues = anchors.filter((a) => a.kind === 'ticket_key').map((a) => a.value);
    expect(ticketValues).toContain('bug-0164');
    expect(ticketValues).toContain('kesupport-7334');
    expect(ticketValues).not.toContain('bug-0163');
    expect(ticketValues).not.toContain('req-0012');
    expect(ticketValues).not.toContain('kesupport-7333');

    // 2. Scope isolation: a running session in an unrelated repo (`navmark`) mentioning the EXACT ticket
    //    `KESUPPORT-7334` / `BUG-0164` must NEVER block business-repo dispatch, while an `unknown`-scope
    //    or `same_or_related` session still blocks.
    const nowMs = Date.parse('2026-12-26T13:00:00.000Z');
    const recentIso = '2026-12-26T12:55:00.000Z';

    const unrelatedRepoOnly = evaluateSessionDedupCandidates({
      targetTexts: ['BUG-0164', 'KESUPPORT-7334 SimplePPT snapshot replay bug'],
      explicitItemId: 'BUG-0164',
      explicitTrackerKey: 'KESUPPORT-7334',
      projectKeys: ['gitlab.corp.example.com/ai-course/course-classrooom'],
      projectPaths: ['/repo/course-classrooom'],
      nowMs,
      candidates: [
        {
          sessionId: 'navmark-meta-debug-sess',
          origin: 'external',
          projectKey: 'github.com/mjnhmd/navmark',
          cwd: '/Users/dev/code/navmark',
          title: '修复 7334 消息处理',
          status: 'running',
          lastAssistantMessage: '正在排查 NavMark 为什么误跳过了 KESUPPORT-7334（BUG-0164）。',
          updatedAt: recentIso,
          source: 'local_db',
        },
      ],
    });
    expect(unrelatedRepoOnly.decision).toBe('allow');
    expect(unrelatedRepoOnly.strongMatch).toBeNull();
    expect(unrelatedRepoOnly.weakMatch).toBeNull();
    expect(unrelatedRepoOnly.inspectedCount).toBe(0);

    const sameRepoMatch = evaluateSessionDedupCandidates({
      targetTexts: ['BUG-0164', 'KESUPPORT-7334 SimplePPT snapshot replay bug'],
      explicitItemId: 'BUG-0164',
      explicitTrackerKey: 'KESUPPORT-7334',
      projectKeys: ['gitlab.corp.example.com/ai-course/course-classrooom'],
      projectPaths: ['/repo/course-classrooom'],
      nowMs,
      candidates: [
        {
          sessionId: 'same-repo-7334-sess',
          origin: 'external',
          projectKey: 'gitlab.corp.example.com/ai-course/course-classrooom',
          cwd: '/repo/course-classrooom',
          title: '手动排查 7334',
          status: 'running',
          lastAssistantMessage: '已在 qinghe_core 定位 KESUPPORT-7334 根因。',
          updatedAt: recentIso,
          source: 'runtime_live',
        },
      ],
    });
    expect(sameRepoMatch.decision).toBe('skip');
    expect(sameRepoMatch.strongMatch?.sessionId).toBe('same-repo-7334-sess');

    // 3. End-to-end pipeline reproduction: triageSummary.reason contrasts BUG-0163 & another branch;
    //    neither the unrelated navmark session nor a same-repo BUG-0163 session may block BUG-0164.
    const repoDir = join(tempDir, 'repos', 'course-classrooom-7334');
    initTestGitRepo(repoDir, { 'README.md': '# course-classrooom\n' }, 'release/other-bug-branch');
    const project = addProjectByRemote(
      db,
      'https://gitlab.corp.example.com/ai-course/course-classrooom.git',
    );
    registerCheckoutRow(db, project.id, repoDir, 'main');

    const priorItem = createItem(db, {
      kind: 'bug',
      title: '【KESUPPORT-7333】SimplePPT 视频拖动卡顿',
      trackerType: 'popo',
      trackerKey: 'KESUPPORT-7333',
      projects: [project.projectKey],
    }).item;

    const freshTs = new Date(Date.now() - 60_000).toISOString();
    upsertAgentSession(db, {
      sessionId: 'navmark-sess-163',
      runtimePlugin: 'kettu',
      origin: 'external',
      projectKey: 'github.com/mjnhmd/navmark',
      cwd: '/Users/dev/code/navmark',
      title: '解释 Bug 163 重复赋值',
      status: 'running',
      settled: false,
      lastAssistantMessage: `已修复 ${priorItem.id} 路由规则并验证。`,
      externalUpdatedAt: freshTs,
    });
    upsertAgentSession(db, {
      sessionId: 'classroom-sess-163',
      runtimePlugin: 'kettu',
      origin: 'navmark_auto',
      projectKey: project.projectKey,
      cwd: repoDir,
      itemId: priorItem.id,
      title: `${priorItem.id} KESUPPORT-7333 视频拖动卡顿`,
      status: 'running',
      settled: false,
      lastAssistantMessage: `正在排查 ${priorItem.id} / KESUPPORT-7333。`,
      externalUpdatedAt: freshTs,
    });

    const item = createItem(db, {
      kind: 'bug',
      title: '【KESUPPORT-7334】学生重进教室后第22页 scene=2 仅显示背景图',
      description: '用户反馈重进教室动画缺失（与之前的 KESUPPORT-7333 视频问题无关）',
      trackerType: 'popo',
      trackerKey: 'KESUPPORT-7334',
      projects: [project.projectKey],
    }).item;

    let executeStageCalls = 0;
    const runtime: AgentRuntimePlugin = {
      id: 'kettu',
      displayName: 'Kettu',
      capabilities: {
        structuredOutput: 'history_schema_validated',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        managesOwnWorktree: false,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: true,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>() {
        executeStageCalls += 1;
        return {
          externalSessionId: 'kettu-7334-dispatched',
          structured: {
            summary: 'Investigated KESUPPORT-7334',
            rootCauseMechanism: '',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
            wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
          } as unknown as T,
          rawLastMessage: 'done',
          usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, estimated: false },
        };
      },
    };

    const res = await runAgentPipeline(db, {
      runtime,
      pluginId: 'youdao',
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: item.id,
      origin: 'navmark_auto',
      triageSummary: {
        sourceLabel: 'popo:素养产研技术对接群',
        sender: '李明轩',
        confidence: 'high',
        reason:
          `Open KESUPPORT-7334; no existing item/session covers it (${priorItem.id} is 7333 video seek on release/other-bug-branch).`,
      },
      worktreeMode: 'never',
      enableForensic: false,
      enableReview: false,
    });

    expect(res.status).toBe('succeeded');
    expect(res.sessionId).toBe('kettu-7334-dispatched');
    expect(executeStageCalls).toBe(1);
    // Unrelated navmark session must remain untouched (no polluted itemId)
    expect(getAgentSession(db, 'navmark-sess-163')?.itemId).toBeNull();
  });
});
