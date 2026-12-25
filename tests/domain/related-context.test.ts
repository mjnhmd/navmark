import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli/main.js';
import { openDb, openHistoryDb, type Db } from '../../src/db/index.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import {
  registerDeterministicRule,
  reviewPendingCandidateRules,
  synthesizeCandidateRules,
} from '../../src/domain/experienceDistill.js';
import { saveRelation } from '../../src/domain/graph.js';
import { createItem } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import {
  assembleRelatedContext,
  inferGitDirtyTargetPaths,
  resolveRelatedContextTargets,
} from '../../src/domain/relatedContext.js';
import {
  enforceRuleDarwinism,
  evaluateSessionRules,
  listRuleEvaluationsForSession,
  recordRuleInjections,
} from '../../src/domain/ruleAttribution.js';
import { createRootCause, createRule, listRules } from '../../src/domain/rules.js';
import { commitStagedSessionEval, ingestSettledSessionTree } from '../../src/domain/sessionHarvest.js';
import {
  evaluateSessionMemoriesDeterministic,
  listSessionMemoryEvals,
} from '../../src/domain/sessionMemoryEval.js';
import { captureWorkspaceRunmark } from '../../src/domain/workspaceRunmark.js';
import { NAVMARK_MCP_TOOLS, NavmarkMcpServer } from '../../src/mcp/index.js';

function initGitRepo(repoDir: string, remoteUrl: string, files: Record<string, string>): void {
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
  git(['remote', 'add', 'origin', remoteUrl]);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init repo']);
}

function registerCheckoutRow(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-25T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoPath), now, now, now);
}

function insertCompiledTopic(
  db: Db,
  projectId: number,
  topicKey: string,
  title: string,
  summary: string,
): number {
  const now = '2026-12-25T00:00:00.000Z';
  const info = db
    .prepare(
      `INSERT INTO knowledge_topic (
         project_id, topic_key, title, summary, verification, generated_by, generated_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'verified', 'test', ?, ?, ?)`,
    )
    .run(projectId, topicKey, title, summary, now, now, now);
  return Number(info.lastInsertRowid);
}

function makeCliCapture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (s: string) => out.push(s),
      stderr: (s: string) => err.push(s),
    },
    stdoutText: () => out.join(''),
    stderrText: () => err.join(''),
    reset: () => {
      out.length = 0;
      err.length = 0;
    },
  };
}

describe('Cross-Repo Intent-Gated Context Retrieval, Attribution Protection & CLI', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let historyDb: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-cross-repo-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    db = openDb(join(navHome, 'data', 'navmark.db'));
    historyDb = openHistoryDb(join(navHome, 'data', 'history.db'));
  });

  afterEach(() => {
    historyDb.close();
    db.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  function setupMobileMultiRepoTopology() {
    const flutterDir = join(tempDir, 'repos', 'flutter-app');
    const androidDir = join(tempDir, 'repos', 'host-android');
    const iosDir = join(tempDir, 'repos', 'host-ios');
    const otaDir = join(tempDir, 'repos', 'ota-sdk');

    initGitRepo(flutterDir, 'https://github.com/acme/flutter-app.git', {
      'lib/homework/editor.dart': 'class HomeworkEditor {}\n',
      'lib/paint/stroke.dart': 'class StrokePainter {}\n',
    });
    initGitRepo(androidDir, 'https://github.com/acme/host-android.git', {
      'app/src/main/AndroidManifest.xml': '<manifest/>\n',
    });
    initGitRepo(iosDir, 'https://github.com/acme/host-ios.git', {
      'ios/Runner/Info.plist': '<plist/>\n',
    });
    initGitRepo(otaDir, 'https://github.com/acme/ota-sdk.git', {
      'lib/patch.dart': 'class PatchLoader {}\n',
    });

    const flutterProj = addProjectByRemote(db, 'https://github.com/acme/flutter-app.git');
    const androidProj = addProjectByRemote(db, 'https://github.com/acme/host-android.git');
    const iosProj = addProjectByRemote(db, 'https://github.com/acme/host-ios.git');
    const otaProj = addProjectByRemote(db, 'https://github.com/acme/ota-sdk.git');

    registerCheckoutRow(db, flutterProj.id, flutterDir);
    registerCheckoutRow(db, androidProj.id, androidDir);
    registerCheckoutRow(db, iosProj.id, iosDir);
    registerCheckoutRow(db, otaProj.id, otaDir);

    // Deliberately add DUPLICATE edges (different labels) to verify peer deduplication
    saveRelation(db, {
      sourceProjectKey: androidProj.projectKey,
      targetProjectKey: flutterProj.projectKey,
      kind: 'dependency',
      label: 'gradle-module',
      note: 'Android host embeds Flutter module',
    });
    saveRelation(db, {
      sourceProjectKey: androidProj.projectKey,
      targetProjectKey: flutterProj.projectKey,
      kind: 'dependency',
      label: 'source-module',
      note: 'Duplicate manual edge for same host pair',
    });
    saveRelation(db, {
      sourceProjectKey: iosProj.projectKey,
      targetProjectKey: flutterProj.projectKey,
      kind: 'dependency',
      label: 'git-submodule',
      note: 'iOS host embeds Flutter module',
    });
    saveRelation(db, {
      sourceProjectKey: iosProj.projectKey,
      targetProjectKey: flutterProj.projectKey,
      kind: 'dependency',
      label: 'submodule-mirror',
    });
    saveRelation(db, {
      sourceProjectKey: flutterProj.projectKey,
      targetProjectKey: otaProj.projectKey,
      kind: 'dependency',
      label: 'ota-sdk',
      triggers: ['hotfix-ota', 'patch-signature'],
    });

    const androidCrossRule = registerDeterministicRule(db, {
      projectKey: androidProj.projectKey,
      propagation: 'cross_repo',
      title: 'Android host strips storage permissions; use Photo Picker / ImagePickHelper',
      cue: '移动端 相册 选择图片 选图 权限 photo picker ImagePickHelper AndroidManifest',
      cueGlobs: ['AndroidManifest.xml', 'ImagePickHelper'],
      mechanism: 'AndroidManifest removes READ_MEDIA_IMAGES with tools:node="remove".',
      action: 'Use system Photo Picker / host ImagePickHelper instead of file_picker storage reads.',
      status: 'active',
    });

    const androidLocalRule = registerDeterministicRule(db, {
      projectKey: androidProj.projectKey,
      propagation: 'local',
      title: 'TikuActivity recycler view diff guard',
      cue: 'TikuActivity 相册 选择图片 移动端 列表复用',
      cueGlobs: ['TikuActivity.kt'],
      mechanism: 'Local Android UI adapter bug.',
      action: 'Use DiffUtil in TikuActivity.',
      status: 'active',
    });

    const iosCrossRule = registerDeterministicRule(db, {
      projectKey: iosProj.projectKey,
      propagation: 'cross_repo',
      title: 'iOS 13+ host container orientation and picker present contract',
      cue: '移动端 相册 选择图片 选图 横屏 旋转 present fullScreen iOS',
      cueGlobs: ['Info.plist', 'FlutterHostViewController.swift'],
      mechanism: 'iOS 13 deployment target forbids PHPicker-only assumptions and fullScreen breaks landscape.',
      action: 'Respect iOS 13 fallback and avoid .fullScreen presentation from landscape Flutter containers.',
      status: 'active',
    });

    const iosLocalRule = registerDeterministicRule(db, {
      projectKey: iosProj.projectKey,
      propagation: 'local',
      title: 'PlayListViewController cell cache',
      cue: 'PlayListViewController 相册 移动端',
      cueGlobs: ['PlayListViewController.swift'],
      mechanism: 'Local iOS UI list cache bug.',
      action: 'Reset cell state on prepareForReuse.',
      status: 'active',
    });

    const otaCrossRule = registerDeterministicRule(db, {
      projectKey: otaProj.projectKey,
      propagation: 'cross_repo',
      title: 'OTA patch signature verification invariant',
      cue: 'hotfix-ota patch-signature manifest sha256',
      cueGlobs: ['PatchLoader.dart'],
      mechanism: 'Unsigned patch payloads fail native loader startup.',
      action: 'Always sign patch bundle before publish.',
      status: 'active',
    });

    const androidTopicId = insertCompiledTopic(
      db,
      androidProj.projectKey ? androidProj.id : 0,
      'feature:store-review-storage-permission',
      '应用商店审核整改：移除存储与相册权限',
      '清单层使用 tools:node="remove" 移除存储与相册读权限，相册选图改走系统 Photo Picker 或宿主 ImagePickHelper。' +
        ' 额外补充说明：'.repeat(30),
    );

    return {
      flutterDir,
      androidDir,
      iosDir,
      flutterProj,
      androidProj,
      iosProj,
      otaProj,
      androidCrossRule,
      androidLocalRule,
      iosCrossRule,
      iosLocalRule,
      otaCrossRule,
      androidTopicId,
    };
  }

  it('deduplicates multi-edge relations, routes cross-platform mobile queries to both hosts, excludes local rules, and enforces zero noise on pure primary-repo queries', () => {
    const fx = setupMobileMultiRepoTopology();

    // 1. Cross-platform mobile photo picker query -> routes to BOTH android & ios hosts (NOT ota-sdk)
    const routed = resolveRelatedContextTargets(db, {
      projectKey: fx.flutterProj.projectKey,
      query: 'AI作业 移动端实现相册选择图片功能',
    });
    expect(routed.map((r) => r.projectKey).sort()).toEqual(
      [fx.androidProj.projectKey, fx.iosProj.projectKey].sort(),
    );
    expect(routed.every((r) => r.relation === 'host_dependency')).toBe(true);

    const assembled = assembleRelatedContext(db, {
      projectKey: fx.flutterProj.projectKey,
      query: 'AI作业 移动端实现相册选择图片功能',
      maxChars: 12000,
    });
    expect(assembled.relatedContext).not.toBeNull();
    const rc = assembled.relatedContext!;
    expect(JSON.stringify(rc, null, 2).length).toBeLessThanOrEqual(2400);
    expect(rc.rules.inlineHighMatch.map((r) => r.ruleId).sort()).toEqual(
      [fx.androidCrossRule.id, fx.iosCrossRule.id].sort(),
    );
    // Local host rules MUST NEVER leak across repos
    const allCrossRuleIds = [
      ...rc.rules.inlineHighMatch.map((r) => r.ruleId),
      ...rc.rules.onDemandIndex.map((r) => r.ruleId),
    ];
    expect(allCrossRuleIds).not.toContain(fx.androidLocalRule.id);
    expect(allCrossRuleIds).not.toContain(fx.iosLocalRule.id);
    // High-relevance Android topic included with snippet <= 240 chars
    expect(rc.topics.some((t) => t.topicId === fx.androidTopicId)).toBe(true);
    for (const t of rc.topics) {
      expect(t.snippet.length).toBeLessThanOrEqual(240);
    }

    // 2. Pure single-repo query -> ZERO routed projects, ZERO extra overhead
    const pureLocal = assembleRelatedContext(db, {
      projectKey: fx.flutterProj.projectKey,
      query: '修复 SimplePPT 涂色题描边算法与错峰动画',
      maxChars: 12000,
    });
    expect(pureLocal.routedProjects).toEqual([]);
    expect(pureLocal.relatedContext).toBeNull();

    // 2b. Noisy mega-dirty workspace (>8 unrelated dirty files including native build.gradle)
    // must NOT cause false cross-repo fan-out on an unrelated pure single-repo query
    const noisyDirtyPaths = [
      'docs/features/homework-ios-engine-destroy/context.md',
      'qinghe_plugin/android/build.gradle',
      'lib/a.dart',
      'lib/b.dart',
      'lib/c.dart',
      'lib/d.dart',
      'lib/e.dart',
      'lib/f.dart',
      'lib/g.dart',
      'lib/h.dart',
      'lib/i.dart',
    ];
    const noisyPureLocal = assembleRelatedContext(db, {
      projectKey: fx.flutterProj.projectKey,
      query: '修复 SimplePPT 涂色题描边算法与错峰动画',
      targetPaths: noisyDirtyPaths,
      targetPathsSource: 'git_dirty',
      maxChars: 12000,
    });
    expect(noisyPureLocal.routedProjects).toEqual([]);
    expect(noisyPureLocal.relatedContext).toBeNull();

    // 3. Single-platform Android query -> routes ONLY to Android host, NOT iOS host
    const androidOnly = resolveRelatedContextTargets(db, {
      projectKey: fx.flutterProj.projectKey,
      query: 'Android 端修改 manifest queries 与图片压缩权限',
    });
    expect(androidOnly.map((r) => r.projectKey)).toEqual([fx.androidProj.projectKey]);

    // 4. Explicit triggers_json Signal 1 routes non-host dependency when triggered
    const otaRouted = resolveRelatedContextTargets(db, {
      projectKey: fx.flutterProj.projectKey,
      query: 'Check hotfix-ota patch-signature failure',
    });
    expect(otaRouted.map((r) => r.projectKey)).toEqual([fx.otaProj.projectKey]);
  });

  it('integrates auto targetPaths, relatedContext, budget priority, and is_cross_repo accounting in navmark_context MCP while keeping schema < 7,000 chars', async () => {
    expect(JSON.stringify(NAVMARK_MCP_TOOLS).length).toBeLessThan(7000);

    const fx = setupMobileMultiRepoTopology();

    // Dirty a primary Dart file so inferGitDirtyTargetPaths triggers a primary cueGlob rule
    writeFileSync(
      join(fx.flutterDir, 'lib/homework/editor.dart'),
      'class HomeworkEditor { void pick() {} }\n',
      'utf8',
    );
    const dirtyPaths = inferGitDirtyTargetPaths(fx.flutterDir);
    expect(dirtyPaths).toContain('lib/homework/editor.dart');

    const primaryPathRule = registerDeterministicRule(db, {
      projectKey: fx.flutterProj.projectKey,
      propagation: 'local',
      title: 'HomeworkEditor dispose guard',
      cue: 'HomeworkEditor lifecycle',
      cueGlobs: ['lib/homework/editor.dart'],
      mechanism: 'Forgetting controller dispose leaks streams.',
      action: 'Dispose HomeworkEditor controllers in State.dispose().',
      status: 'active',
    });

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: fx.flutterDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    try {
      const resp = await server.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'navmark_context',
          arguments: {
            query: 'AI作业 移动端实现相册选择图片功能',
            cwd: fx.flutterDir,
            maxChars: 12000,
          },
        },
      });
      const result = resp?.result as { content: Array<{ text: string }> };
      const payload = JSON.parse(result.content[0]!.text) as {
        rules: { inlineHighMatch: Array<{ ruleId: number }> };
        relatedContext?: {
          budgetChars: number;
          rules: { inlineHighMatch: Array<{ ruleId: number; projectKey: string }> };
          topics: Array<{ topicId: number }>;
        };
      };

      // Primary dirty-path cueGlob rule matched automatically via inferredTargetPaths
      expect(payload.rules.inlineHighMatch.map((r) => r.ruleId)).toContain(primaryPathRule.id);

      // Cross-repo contract rules + topic delivered cleanly
      expect(payload.relatedContext).toBeDefined();
      expect(payload.relatedContext!.rules.inlineHighMatch.map((r) => r.ruleId).sort()).toEqual(
        [fx.androidCrossRule.id, fx.iosCrossRule.id].sort(),
      );
      expect(payload.relatedContext!.topics.some((t) => t.topicId === fx.androidTopicId)).toBe(true);

      // Verify rule_evaluation recorded is_cross_repo = 0 for primary rule and 1 for cross-repo rules
      const activeWin = server.windowManager.getActiveWindow()!;
      const evals = listRuleEvaluationsForSession(db, activeWin.sessionId);
      expect(evals.find((e) => e.ruleId === primaryPathRule.id)?.isCrossRepo).toBe(false);
      expect(evals.find((e) => e.ruleId === fx.androidCrossRule.id)?.isCrossRepo).toBe(true);
      expect(evals.find((e) => e.ruleId === fx.iosCrossRule.id)?.isCrossRepo).toBe(true);

      // relatedProjects: 'off' suppresses cross-repo fan-out
      const offResp = await server.handleMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'navmark_context',
          arguments: {
            query: 'AI作业 移动端实现相册选择图片功能',
            cwd: fx.flutterDir,
            relatedProjects: 'off',
          },
        },
      });
      const offPayload = JSON.parse(
        (offResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as Record<string, unknown>;
      expect(offPayload.relatedContext).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('protects cross-repo rules from false_trigger penalties and cueGlobs corruption in BOTH evaluateSessionRules and sessionMemoryEval', async () => {
    const fx = setupMobileMultiRepoTopology();

    // Also create a primary-repo local rule with non-overlapping cueGlobs to prove local detection still works
    const unrelatedLocalRule = registerDeterministicRule(db, {
      projectKey: fx.flutterProj.projectKey,
      propagation: 'local',
      title: 'Unrelated local widget rule',
      cue: 'UnrelatedWidget',
      cueGlobs: ['lib/unrelated/widget.dart'],
      mechanism: 'Local widget issue.',
      action: 'Fix UnrelatedWidget.',
      status: 'active',
    });

    // --- Path A: Legacy evaluateSessionRules + enforceRuleDarwinism ---
    const preRm1 = captureWorkspaceRunmark(fx.flutterDir);
    upsertAgentSession(db, {
      sessionId: 'sess-cross-legacy',
      runtimePlugin: 'codex',
      origin: 'navmark_manual',
      projectKey: fx.flutterProj.projectKey,
      cwd: fx.flutterDir,
      title: 'Implement flutter photo picker UI',
      status: 'idle',
      settled: true,
      preRunmark: preRm1,
    });
    writeFileSync(
      join(fx.flutterDir, 'lib/homework/editor.dart'),
      'class HomeworkEditor { void pickFromAlbum() {} }\n',
      'utf8',
    );
    recordRuleInjections(db, {
      sessionId: 'sess-cross-legacy',
      inlineRules: [fx.androidCrossRule.id, unrelatedLocalRule.id],
      cueScores: { [fx.androidCrossRule.id]: 5.5, [unrelatedLocalRule.id]: 4.0 },
      crossRepoRuleIds: [fx.androidCrossRule.id],
    });
    await ingestSettledSessionTree(
      db,
      { mainSessionId: 'sess-cross-legacy', runtimePlugin: 'codex' },
      { triggerEvolution: false },
    );

    await evaluateSessionRules(db, 'sess-cross-legacy');
    enforceRuleDarwinism(db);

    const rulesAfterLegacy = listRules(db, { status: 'all' });
    const crossAfterLegacy = rulesAfterLegacy.find((r) => r.id === fx.androidCrossRule.id)!;
    const localAfterLegacy = rulesAfterLegacy.find((r) => r.id === unrelatedLocalRule.id)!;
    expect(crossAfterLegacy.falseTriggerCount).toBe(0);
    expect(crossAfterLegacy.inScopeNoEffectCount).toBe(0);
    expect(crossAfterLegacy.cueGlobs).toEqual(['AndroidManifest.xml', 'ImagePickHelper']);
    expect(localAfterLegacy.falseTriggerCount).toBe(1);

    // --- Path B: Modern sessionMemoryEval (`evaluateSessionMemoriesDeterministic`) ---
    const preRm2 = captureWorkspaceRunmark(fx.flutterDir);
    upsertAgentSession(db, {
      sessionId: 'sess-cross-modern',
      runtimePlugin: 'mcp-client',
      origin: 'mcp_passive',
      projectKey: fx.flutterProj.projectKey,
      cwd: fx.flutterDir,
      title: 'Implement flutter album picker',
      status: 'idle',
      settled: true,
      preRunmark: preRm2,
    });
    writeFileSync(
      join(fx.flutterDir, 'lib/paint/stroke.dart'),
      'class StrokePainter { int width = 2; }\n',
      'utf8',
    );
    recordRuleInjections(db, {
      sessionId: 'sess-cross-modern',
      inlineRules: [fx.iosCrossRule.id, unrelatedLocalRule.id],
      cueScores: { [fx.iosCrossRule.id]: 5.0, [unrelatedLocalRule.id]: 4.0 },
      crossRepoRuleIds: [fx.iosCrossRule.id],
    });
    await ingestSettledSessionTree(
      db,
      { mainSessionId: 'sess-cross-modern', runtimePlugin: 'mcp-client' },
      { triggerEvolution: false },
    );

    const evalRec = commitStagedSessionEval(db, 'sess-cross-modern', 'manual')!;
    evaluateSessionMemoriesDeterministic(db, {
      evalId: evalRec.id,
      sessionId: 'sess-cross-modern',
      projectKey: fx.flutterProj.projectKey,
      itemId: null,
      changedFiles: ['lib/paint/stroke.dart'],
    });
    enforceRuleDarwinism(db);

    const memRows = listSessionMemoryEvals(db, evalRec.id);
    expect(
      memRows.find((m) => m.assetKind === 'rule' && m.assetId === String(fx.iosCrossRule.id))?.verdict,
    ).toBe('pending');
    expect(
      memRows.find((m) => m.assetKind === 'rule' && m.assetId === String(unrelatedLocalRule.id))?.verdict,
    ).toBe('false_trigger');

    const rulesAfterModern = listRules(db, { status: 'all' });
    const iosAfterModern = rulesAfterModern.find((r) => r.id === fx.iosCrossRule.id)!;
    expect(iosAfterModern.falseTriggerCount).toBe(0);
    expect(iosAfterModern.cueGlobs).toEqual(['Info.plist', 'FlutterHostViewController.swift']);
  });

  it('supports propagation in rule synthesis and blocks empty-cue rules from auto-activating', async () => {
    const proj = addProjectByRemote(db, 'https://github.com/acme/host-android.git');
    const bug1 = createItem(db, {
      kind: 'bug',
      title: 'Store rejected READ_MEDIA_IMAGES permission',
      projects: [proj.projectKey],
      actor: 'human',
    }).item;
    const bug2 = createItem(db, {
      kind: 'bug',
      title: 'AAR merged storage permission back into manifest',
      projects: [proj.projectKey],
      actor: 'human',
    }).item;

    createRootCause(db, {
      bugItemId: bug1.id,
      category: 'Auth/Security',
      mechanism: 'AAR re-introduces READ_MEDIA_IMAGES during manifest merge.',
      avoidance: 'Add tools:node="remove" and use system Photo Picker.',
      state: 'auto_verified',
      actor: 'ai',
    });
    createRootCause(db, {
      bugItemId: bug2.id,
      category: 'Build/Config',
      mechanism: 'Unconstrained manifest permissions fail store review.',
      avoidance: 'Verify merged manifest permissions before release.',
      state: 'auto_verified',
      actor: 'ai',
    });

    const created = await synthesizeCandidateRules(db, {
      projectKey: proj.projectKey,
      transport: async () => ({
        model: 'mock-llm',
        text: JSON.stringify({
          rules: [
            {
              dimension: 'dom',
              propagation: 'cross_repo',
              title: 'Android host permission boundary contract',
              cue: 'AndroidManifest storage permission Photo Picker album',
              cueGlobs: ['AndroidManifest.xml'],
              mechanism: 'AAR manifest merge re-adds forbidden READ_MEDIA_IMAGES.',
              scope: 'Manifest permissions',
              action: 'Use tools:node="remove" and route album picking through system Photo Picker.',
              sourceBugs: [bug1.id, bug2.id],
              evidence: 'Both bugs stemmed from merged storage permissions.',
              confidence: 'high',
            },
            {
              dimension: 'dom',
              propagation: 'local',
              title: 'Missing cue rule should not auto-activate',
              cue: '',
              cueGlobs: [],
              mechanism: 'Vague mechanism without narrow trigger cue.',
              scope: 'Build',
              action: 'Check manifest before release.',
              sourceBugs: [bug1.id],
              evidence: 'No cue provided.',
              confidence: 'high',
            },
          ],
        }),
      }),
    });

    expect(created).toHaveLength(2);
    const crossRule = created.find((r) => r.title.includes('boundary contract'))!;
    const emptyCueRule = created.find((r) => r.title.includes('Missing cue'))!;
    expect(crossRule.status).toBe('active');
    expect(crossRule.propagation).toBe('cross_repo');
    expect(emptyCueRule.status).toBe('candidate');
    expect(emptyCueRule.cue).toBe('');

    // Candidate reviewer also refuses to auto-activate empty-cue candidates
    const reviewed = await reviewPendingCandidateRules(db, {
      transport: async () => ({
        model: 'mock-llm',
        text: JSON.stringify({
          decisions: [
            {
              id: emptyCueRule.id,
              decision: 'activate',
              confidence: 'high',
              reason: 'Looks useful',
            },
          ],
        }),
      }),
    });
    expect(reviewed.activated).toHaveLength(0);
    expect(listRules(db, { status: 'candidate' }).some((r) => r.id === emptyCueRule.id)).toBe(true);
  });

  it('exposes CLI commands for project relation triggers, rule update, rule audit-cues, and context related contracts', async () => {
    const fx = setupMobileMultiRepoTopology();
    const emptyRule = createRule(db, {
      projectKey: fx.androidProj.projectKey,
      title: 'Legacy empty cue rule',
      cue: '',
      mechanism: 'Legacy rule without cue.',
      action: 'Fill cue before relying on inline matching.',
      status: 'active',
      actor: 'human',
    });

    const cap = makeCliCapture();

    // 1. project relation set & list
    expect(
      await runCli(
        [
          'project',
          'relation',
          'set',
          fx.androidProj.projectKey,
          fx.flutterProj.projectKey,
          '--kind',
          'dependency',
          '--label',
          'gradle-module',
          '--triggers',
          'android,permission,photo,picker',
          '--json',
        ],
        cap.io,
      ),
    ).toBe(0);
    const relSet = JSON.parse(cap.stdoutText()) as { relation: { triggers: string[] } };
    expect(relSet.relation.triggers).toEqual(['android', 'permission', 'photo', 'picker']);

    // 2. rule audit-cues
    cap.reset();
    expect(
      await runCli(['rule', 'audit-cues', '--project', fx.androidProj.projectKey, '--json'], cap.io),
    ).toBe(0);
    const auditBefore = JSON.parse(cap.stdoutText()) as { count: number; rules: Array<{ id: number }> };
    expect(auditBefore.count).toBe(1);
    expect(auditBefore.rules[0]!.id).toBe(emptyRule.id);

    // 3. rule update (cue + globs + propagation)
    cap.reset();
    expect(
      await runCli(
        [
          'rule',
          'update',
          String(emptyRule.id),
          '--cue',
          'camera release barrier lifecycle',
          '--globs',
          'CameraBridge.kt,CameraSession.swift',
          '--propagation',
          'cross_repo',
          '--json',
        ],
        cap.io,
      ),
    ).toBe(0);
    const updated = JSON.parse(cap.stdoutText()) as {
      rule: { cue: string; cueGlobs: string[]; propagation: string };
    };
    expect(updated.rule.cue).toBe('camera release barrier lifecycle');
    expect(updated.rule.cueGlobs).toEqual(['CameraBridge.kt', 'CameraSession.swift']);
    expect(updated.rule.propagation).toBe('cross_repo');

    // audit-cues is now clean!
    cap.reset();
    expect(
      await runCli(['rule', 'audit-cues', '--project', fx.androidProj.projectKey, '--json'], cap.io),
    ).toBe(0);
    expect((JSON.parse(cap.stdoutText()) as { count: number }).count).toBe(0);

    // 4. navmark context CLI includes Related Repository Contracts
    cap.reset();
    expect(
      await runCli(
        [
          'context',
          '--project',
          fx.flutterProj.projectKey,
          '--q',
          'AI作业 移动端实现相册选择图片功能',
          '--json',
        ],
        cap.io,
      ),
    ).toBe(0);
    const ctxOut = JSON.parse(cap.stdoutText()) as {
      text: string;
      relatedContext?: { rules: { inlineHighMatch: Array<{ ruleId: number }> } };
    };
    expect(ctxOut.text).toContain('## Related Repository Contracts');
    expect(ctxOut.relatedContext?.rules.inlineHighMatch.length).toBeGreaterThanOrEqual(1);
  });
});
