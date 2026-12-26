import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { getAgentSession } from '../../src/domain/agentSessions.js';
import { listAutomationSteps } from '../../src/domain/automationAudit.js';
import { registerDeterministicRule } from '../../src/domain/experienceDistill.js';
import {
  getInboxEvent,
  ingestInboxBatch,
  triagePendingInboxEvents,
} from '../../src/domain/inbox.js';
import { buildItemContext } from '../../src/domain/itemContext.js';
import { relationViewsForItem } from '../../src/domain/itemRelations.js';
import { addBranchLink, createItem, getItem, updateItem } from '../../src/domain/items.js';
import {
  collectPriorWorkSnapshot,
  findPriorRelatedItems,
  scanCrossBranchRelatedCommits,
} from '../../src/domain/priorWork.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { createRootCause } from '../../src/domain/rules.js';
import { buildRunContextTree } from '../../src/domain/runContext.js';
import {
  dispatchInboxEventToRuntime,
  EDIT_STAGE_SCHEMA,
  FORENSIC_STAGE_SCHEMA,
  runAgentPipeline,
  validateEditPayload,
  validateForensicPayload,
  type AgentRuntimePlugin,
  type StageExecutionRequest,
} from '../../src/runtime/index.js';

function gitExec(repoDir: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return (res.stdout ?? '').trim();
}

function initRepoWithBranches(repoDir: string, remoteUrl: string): {
  baseSha: string;
  iterCommitSha: string;
  fixBranchSha: string;
} {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'speech.kt'), 'val vadHeadMs = 4000\n', 'utf8');
  gitExec(repoDir, ['init', '-b', 'master']);
  gitExec(repoDir, ['config', 'user.email', 'dev@example.org']);
  gitExec(repoDir, ['config', 'user.name', 'Test Developer']);
  gitExec(repoDir, ['remote', 'add', 'origin', remoteUrl]);
  gitExec(repoDir, ['add', '.']);
  gitExec(repoDir, ['commit', '-m', 'chore: init baseline 6.9.52']);
  const baseSha = gitExec(repoDir, ['rev-parse', 'HEAD']);

  // Iteration branch with released prior fix (not merged into master)
  gitExec(repoDir, ['checkout', '-b', 'feat/classroom-iteration']);
  writeFileSync(join(repoDir, 'speech.kt'), 'val vadHeadMs = 4000\nval budget = 3800\n', 'utf8');
  gitExec(repoDir, ['add', '.']);
  gitExec(repoDir, [
    'commit',
    '-m',
    'FIX: KESUPPORT-7287 SimplePPT 4s 语音测评 304 边界竞态修复',
  ]);
  const iterCommitSha = gitExec(repoDir, ['rev-parse', 'HEAD']);

  // Separate unmerged fix branch building on iteration
  gitExec(repoDir, ['checkout', '-b', 'fix/bug-0144-speech-vad-head']);
  writeFileSync(
    join(repoDir, 'speech.kt'),
    'fun effectiveVadHeadMsForRequest(ms: Long) = if (ms <= 5000) ms + 500 else 4000\n',
    'utf8',
  );
  gitExec(repoDir, ['add', '.']);
  gitExec(repoDir, [
    'commit',
    '-m',
    'fix(speech): 短题语音测评自动抬升 vadHeadSil 避免低分误撞 304 (BUG-0001)',
  ]);
  const fixBranchSha = gitExec(repoDir, ['rev-parse', 'HEAD']);

  // Switch back to master as default checkout
  gitExec(repoDir, ['checkout', 'master']);
  return { baseSha, iterCommitSha, fixBranchSha };
}

function registerCheckout(db: Db, projectId: number, repoDir: string, defaultBranch = 'master'): void {
  const now = '2026-12-26T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, default_branch, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?, ?)`,
  ).run(projectId, realpathSync(repoDir), defaultBranch, now, now, now);
}

describe('Prior-Work Discovery, Already-Handled Early Exit & Inbox Prior-Fix Triage', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let prevHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-prior-work-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    prevHome = process.env.NAVMARK_HOME;
    process.env.NAVMARK_HOME = navHome;
    db = openDb(join(navHome, 'navmark.db'));
  });

  afterEach(() => {
    db.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('discovers generic-titled pending_test items via root causes/rule sourceBugs, released items, and unmerged cross-branch commits', async () => {
    const repoDir = join(tempDir, 'repos', 'classroom-android');
    const { iterCommitSha, fixBranchSha } = initRepoWithBranches(
      repoDir,
      'https://github.com/acme/classroom-android.git',
    );
    const proj = addProjectByRemote(db, 'https://github.com/acme/classroom-android.git');
    registerCheckout(db, proj.id, repoDir, 'master');

    // BUG-0001: generic room-ID title (like BUG-0144), details live in latestProgress + rootCause + branch
    const priorPending = createItem(db, {
      kind: 'bug',
      title: '直播间id：7324313902227456',
      description: '学生反馈语音问题',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;
    updateItem(db, priorPending.id, {
      status: 'pending_test',
      latestProgress: '语音测评 vadHeadSil 抬升修复已落地提交，等待打包验证',
    });
    addBranchLink(db, priorPending.id, {
      projectKey: proj.projectKey,
      branchName: 'fix/bug-0144-speech-vad-head',
      commitSha: fixBranchSha,
    });
    createRootCause(db, {
      bugItemId: priorPending.id,
      category: '语音测评/协议边界',
      mechanism: '前 vadHeadSil(4000ms) 内未产出识别词时服务端发 errorCode=304 强制断连',
      avoidance: '对 <=5s 短题将 vadHeadSil 至少抬升至 requestedMs + 500ms',
    });
    registerDeterministicRule(db, {
      projectKey: proj.projectKey,
      title: '短题语音 vadHeadSil 须大于题时长',
      cue: '实时语音测评 stream_capt 304 vadHeadSil',
      cueGlobs: ['vadHeadSil', 'stream_capt'],
      mechanism: 'vadHeadSil=4000ms 会在短题结束前触发 304 断连',
      action: '抬升 vadHeadSil 至 requestedMs + 500ms',
      sourceBugs: [priorPending.id],
    });

    // BUG-0002: released historical fix (like BUG-0102)
    const priorReleased = createItem(db, {
      kind: 'bug',
      title: '【KESUPPORT-7287】华为 BAH3-W59 语音测评 304 边界竞态',
      description: '4秒短题语音测评 304 异常关闭',
      trackerKey: 'KESUPPORT-7287',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;
    updateItem(db, priorReleased.id, {
      status: 'released',
      latestProgress: '已合入 feat/classroom-iteration',
    });

    // BUG-0003: new incoming bug on old client version 6.9.52 (like BUG-0161)
    const newBug = createItem(db, {
      kind: 'bug',
      title: '赛车游戏互动画面卡顿：实时语音测评 STREAM_CAPT_SERVER_CLOSE(304) 异常关闭（6.9.52）',
      description: '设备华为平板 BAH3-W59，客户端 6.9.52，连续三次出现 STREAM_CAPT_SERVER_CLOSE 304，每次 5~6 秒',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;

    const priorItems = findPriorRelatedItems(db, {
      projectKey: proj.projectKey,
      queryText: `${newBug.title}\n${newBug.description}`,
      excludeItemId: newBug.id,
      ruleSourceBugIds: [priorPending.id],
    });
    expect(priorItems.map((i) => i.itemId)).toContain(priorPending.id);
    expect(priorItems.map((i) => i.itemId)).toContain(priorReleased.id);
    expect(priorItems.map((i) => i.itemId)).not.toContain(newBug.id);

    const commits = scanCrossBranchRelatedCommits(repoDir, {
      queryText: `${newBug.title}\n${newBug.description}`,
      targetBaseRef: 'master',
      relatedItemIds: priorItems.map((i) => i.itemId),
      relatedTrackerKeys: priorItems
        .map((i) => i.trackerKey)
        .filter((k): k is string => Boolean(k)),
    });
    const fixHit = commits.find((c) => c.sha === fixBranchSha);
    const iterHit = commits.find((c) => c.sha === iterCommitSha);
    expect(fixHit).toBeDefined();
    expect(fixHit!.reachableFromBase).toBe(false);
    expect(fixHit!.branches).toContain('fix/bug-0144-speech-vad-head');
    expect(iterHit).toBeDefined();
    expect(iterHit!.reachableFromBase).toBe(false);
    expect(iterHit!.branches).toContain('feat/classroom-iteration');

    // RunContext writes PRIOR_WORK.md, links it in MISSION.md, and inlines summary
    const ctxTree = await buildRunContextTree(db, {
      itemId: newBug.id,
      projectKey: proj.projectKey,
      cwd: repoDir,
      targetBaseBranch: 'master',
      homeDir: agentHome,
    });
    expect(ctxTree.filesWritten).toContain('PRIOR_WORK.md');
    const priorMd = readFileSync(join(ctxTree.runContextDir, 'PRIOR_WORK.md'), 'utf8');
    const missionMd = readFileSync(join(ctxTree.runContextDir, 'MISSION.md'), 'utf8');
    expect(missionMd).toContain('PRIOR_WORK.md');
    expect(priorMd).toContain(priorPending.id);
    expect(priorMd).toContain(priorReleased.id);
    expect(priorMd).toContain('fix/bug-0144-speech-vad-head');
    expect(priorMd).toContain('[NOT in base master]');
    expect(priorMd).toContain('Root cause [语音测评/协议边界]');
    expect(priorMd).toContain('vadHeadSil(4000ms)');
    expect(ctxTree.inlineContextBlock).toContain('Prior Related Fixes & Cross-Branch Commits');
    expect(ctxTree.inlineContextBlock).toContain('fix/bug-0144-speech-vad-head');

    // Manual copy-context (`itemContext.ts`) also surfaces prior related fixes
    const manualCtx = buildItemContext(db, newBug.id);
    expect(manualCtx.text).toContain('## Prior Related Fixes (Check Before Editing)');
    expect(manualCtx.text).toContain('fix/bug-0144-speech-vad-head');

    // Direct snapshot helper matches
    const snap = collectPriorWorkSnapshot(db, {
      projectKey: proj.projectKey,
      repoDir,
      targetBaseBranch: 'master',
      queryText: newBug.title,
      excludeItemId: newBug.id,
    });
    expect(snap.priorItems.length).toBeGreaterThanOrEqual(2);
    expect(snap.crossBranchCommits.some((c) => c.reachableFromBase === false)).toBe(true);
  });

  it('validates alreadyHandled schemas and exits cleanly on partial_fix_elsewhere without touching code, running review, or switching branches', async () => {
    // Strict JSON Schema compatibility (OpenAI & Anthropic): additionalProperties=false, required covers all keys
    for (const schema of [FORENSIC_STAGE_SCHEMA, EDIT_STAGE_SCHEMA]) {
      const props = schema.properties as Record<string, unknown>;
      const req = schema.required as string[];
      expect(props.alreadyHandled).toBeDefined();
      expect(req).toContain('alreadyHandled');
      const ah = props.alreadyHandled as {
        additionalProperties: boolean;
        required: string[];
        properties: Record<string, unknown>;
      };
      expect(ah.additionalProperties).toBe(false);
      expect(new Set(ah.required)).toEqual(new Set(Object.keys(ah.properties)));
    }

    const parsedForensic = validateForensicPayload({
      hypothesis: '',
      keyEvidence: [],
      suspectFiles: [],
      logSources: [],
      openedRuleIds: [],
      alreadyHandled: {
        detected: true,
        disposition: 'already_fixed',
        relatedItemIds: ['bug-0001'],
        existingBranches: ['feat/classroom-iteration'],
        existingCommits: ['abc1234'],
        reason: 'Old version 6.9.52 hitting fix already in feat/classroom-iteration',
      },
    });
    expect(parsedForensic?.alreadyHandled?.detected).toBe(true);
    expect(parsedForensic?.alreadyHandled?.relatedItemIds).toEqual(['BUG-0001']);

    const parsedEdit = validateEditPayload({
      summary: '',
      rootCauseMechanism: '',
      touchedFiles: [],
      openedRuleIds: [],
      detours: [],
      alreadyHandled: {
        detected: true,
        disposition: 'partial_fix_elsewhere',
        relatedItemIds: ['BUG-0001'],
        existingBranches: ['fix/bug-0144-speech-vad-head'],
        existingCommits: ['82d2ed46'],
        reason: 'Prerequisite fix lives on fix/bug-0144-speech-vad-head; 6s gap remains.',
      },
    });
    expect(parsedEdit?.alreadyHandled?.disposition).toBe('partial_fix_elsewhere');

    const repoDir = join(tempDir, 'repos', 'speech-repo');
    const { fixBranchSha } = initRepoWithBranches(
      repoDir,
      'https://github.com/acme/speech-repo.git',
    );
    const proj = addProjectByRemote(db, 'https://github.com/acme/speech-repo.git');
    registerCheckout(db, proj.id, repoDir, 'master');

    const priorBug = createItem(db, {
      kind: 'bug',
      title: '短题语音测评 304 断连',
      description: 'vadHeadSil 4000ms 触发 304',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;
    addBranchLink(db, priorBug.id, {
      projectKey: proj.projectKey,
      branchName: 'fix/bug-0144-speech-vad-head',
      commitSha: fixBranchSha,
    });

    const newBug = createItem(db, {
      kind: 'bug',
      title: '赛车游戏 6s 实时语音测评 304 异常关闭',
      description: 'STREAM_CAPT_SERVER_CLOSE 304 每次 5~6 秒',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;

    const stagesCalled: string[] = [];
    const runtime: AgentRuntimePlugin = {
      id: 'mock-prior-rt',
      displayName: 'Mock Prior Runtime',
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: true,
        enforcesReadOnlySandbox: true,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: false,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>(req: StageExecutionRequest) {
        stagesCalled.push(req.stage);
        expect(req.missionPrompt).toContain('PRIOR_WORK.md');
        expect(req.missionPrompt).toContain('fix/bug-0144-speech-vad-head');
        return {
          externalSessionId: 'sess-partial-1',
          structured: {
            summary: 'Stopped before editing: prerequisite fix is on fix/bug-0144-speech-vad-head',
            rootCauseMechanism: 'BUG-0001 lifted <=5s but race game uses 6s',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
            wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
            alreadyHandled: {
              detected: true,
              disposition: 'partial_fix_elsewhere',
              relatedItemIds: [priorBug.id],
              existingBranches: ['fix/bug-0144-speech-vad-head'],
              existingCommits: [fixBranchSha],
              reason:
                'fix/bug-0144-speech-vad-head 已处理 <=5s 语音 304；本案 6s 赛车题尚有 1s 缺口，需确认基于该分支补差量。',
            },
          } as unknown as T,
          rawLastMessage: 'Stopped before editing',
          usage: { promptTokens: 300, completionTokens: 90, cachedTokens: 0, estimated: false },
        };
      },
    };

    const res = await runAgentPipeline(db, {
      runtime,
      projectKey: proj.projectKey,
      repoRoot: repoDir,
      itemId: newBug.id,
      origin: 'navmark_auto',
      enableForensic: false,
      enableReview: true,
      autoCommit: 'on_pass',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(res.status).toBe('already_handled');
    expect(res.alreadyHandled?.disposition).toBe('partial_fix_elsewhere');
    expect(res.commitSha).toBeNull();
    // Review NEVER ran and branch in repoDir stayed on master (never auto-switched)
    expect(stagesCalled).toEqual(['edit']);
    expect(gitExec(repoDir, ['branch', '--show-current'])).toBe('master');

    // Item updated with clear progress/nextStep and linked via related_to relation
    const updated = getItem(db, newBug.id);
    expect(updated.latestProgress).toContain('其他分支已有前置修复');
    expect(updated.nextStep).toContain('fix/bug-0144-speech-vad-head');
    const rels = relationViewsForItem(db, newBug.id, (d, id) => getItem(d, id));
    expect(rels.some((r) => r.kind === 'related_to' && r.item.id === priorBug.id)).toBe(true);

    // Session settled cleanly & audit step recorded as warning for partial_fix_elsewhere
    expect(getAgentSession(db, 'sess-partial-1')?.status).toBe('completed');
    expect(getAgentSession(db, 'sess-partial-1')?.settled).toBe(true);
    const steps = listAutomationSteps(db, { module: 'agent_execution' });
    expect(
      steps.some(
        (s) => s.action === 'already_handled_detected' && s.status === 'warning',
      ),
    ).toBe(true);
  });

  it('exits in forensic stage on already_fixed without launching edit stage and updates inbox duplicate link', async () => {
    const repoDir = join(tempDir, 'repos', 'forensic-prior-repo');
    const { iterCommitSha } = initRepoWithBranches(
      repoDir,
      'https://github.com/acme/forensic-prior-repo.git',
    );
    const proj = addProjectByRemote(db, 'https://github.com/acme/forensic-prior-repo.git');
    registerCheckout(db, proj.id, repoDir, 'master');

    const priorFixed = createItem(db, {
      kind: 'bug',
      title: 'KESUPPORT-7287 语音测评 304 修复',
      description: '已修复 4s 语音 304',
      trackerKey: 'KESUPPORT-7287',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;
    updateItem(db, priorFixed.id, { status: 'released' });

    ingestInboxBatch(db, 'popo', {
      events: [
        {
          externalEventId: 'popo-evt-old-ver',
          channelId: 'chan-1',
          channelType: 'group_chat',
          channelName: 'Support',
          sender: 'qa',
          title: '6.9.52 语音测评 304 异常关闭',
          kind: 'bug',
          firstTsMs: Date.now() - 500,
          lastTsMs: Date.now(),
          inputFingerprint: 'fp-old-ver',
          payload: { description: '旧版 6.9.52 触发 4s 语音测评 304' },
        },
      ],
    });
    const ev = db.prepare<{ id: string }>('SELECT id FROM inbox_event LIMIT 1').get()!;

    const stagesCalled: string[] = [];
    const runtime: AgentRuntimePlugin = {
      id: 'mock-forensic-rt',
      displayName: 'Mock Forensic Runtime',
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: true,
        enforcesReadOnlySandbox: true,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: false,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>(req: StageExecutionRequest) {
        stagesCalled.push(req.stage);
        return {
          externalSessionId: 'sess-forensic-1',
          structured: {
            hypothesis: 'Old client 6.9.52 reproducing already fixed BUG-0001',
            keyEvidence: [`commit ${iterCommitSha} in feat/classroom-iteration`],
            suspectFiles: ['speech.kt'],
            logSources: ['PRIOR_WORK.md'],
            openedRuleIds: [],
            wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
            alreadyHandled: {
              detected: true,
              disposition: 'already_fixed',
              relatedItemIds: [priorFixed.id],
              existingBranches: ['feat/classroom-iteration'],
              existingCommits: [iterCommitSha],
              reason: '已在 feat/classroom-iteration 修复（KESUPPORT-7287），线上报障版本 6.9.52 未含该修复。',
            },
          } as unknown as T,
          rawLastMessage: 'Already fixed',
          usage: { promptTokens: 200, completionTokens: 60, cachedTokens: 0, estimated: false },
        };
      },
    };

    const { loadPluginRegistry } = await import('../../src/plugins/index.js');
    const registry = await loadPluginRegistry({ db, userHome: agentHome });

    const disp = await dispatchInboxEventToRuntime(db, registry, {
      eventId: ev.id,
      projectKey: proj.projectKey,
      repoRoot: repoDir,
      runtime,
      origin: 'navmark_auto',
      enableForensic: true,
      enableReview: true,
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(disp.pipeline.status).toBe('already_handled');
    expect(stagesCalled).toEqual(['forensic']);
    expect(getInboxEvent(db, ev.id)?.duplicateItemId).toBe(priorFixed.id);
    const rels = relationViewsForItem(db, disp.item.id, (d, id) => getItem(d, id));
    expect(rels.some((r) => r.kind === 'duplicate_of' && r.item.id === priorFixed.id)).toBe(true);
  });

  it('enriches inbox triage prompt with open item progress/branch/rootCause AND matching released historical items', async () => {
    const repoDir = join(tempDir, 'repos', 'inbox-prior-repo');
    initRepoWithBranches(repoDir, 'https://github.com/acme/inbox-prior-repo.git');
    const proj = addProjectByRemote(db, 'https://github.com/acme/inbox-prior-repo.git');
    registerCheckout(db, proj.id, repoDir, 'master');

    // Generic-titled pending_test item (like BUG-0144)
    const openItem = createItem(db, {
      kind: 'bug',
      title: '直播间id：7324313902227456',
      description: '语音日志排查',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;
    updateItem(db, openItem.id, {
      status: 'pending_test',
      latestProgress: 'Android 语音测评 vadHeadSil 抬升修复已提交',
    });
    addBranchLink(db, openItem.id, {
      projectKey: proj.projectKey,
      branchName: 'fix/bug-0144-speech-vad-head',
    });
    createRootCause(db, {
      bugItemId: openItem.id,
      category: '语音测评/协议边界',
      mechanism: 'vadHeadSil(4000ms) 触发 304 断连',
    });

    // Released historical item (like BUG-0102)
    const releasedItem = createItem(db, {
      kind: 'bug',
      title: '【KESUPPORT-7287】语音测评 304 异常关闭与华为平板 BAH3-W59 卡顿',
      description: 'STREAM_CAPT_SERVER_CLOSE 304',
      trackerKey: 'KESUPPORT-7287',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;
    updateItem(db, releasedItem.id, {
      status: 'released',
      latestProgress: '已合入迭代分支并提测',
    });

    ingestInboxBatch(db, 'popo', {
      events: [
        {
          externalEventId: 'evt-race-304',
          channelId: 'chan-qa',
          channelType: 'group_chat',
          channelName: 'QA群',
          sender: 'qa',
          title: '赛车游戏实时语音测评 STREAM_CAPT_SERVER_CLOSE(304) 异常关闭',
          kind: 'bug',
          firstTsMs: Date.now() - 1000,
          lastTsMs: Date.now(),
          inputFingerprint: 'fp-race-304',
          payload: { description: '华为平板 BAH3-W59 6.9.52 语音测评 304' },
        },
      ],
    });
    const ev = db.prepare<{ id: string }>('SELECT id FROM inbox_event LIMIT 1').get()!;

    let capturedUserPrompt = '';
    const triageRes = await triagePendingInboxEvents(db, {
      force: true,
      transport: async ({ messages }) => {
        capturedUserPrompt = messages.find((m) => m.role === 'user')?.content ?? '';
        return {
          text: JSON.stringify({
            decisions: [
              {
                eventId: ev.id,
                action: 'duplicate',
                confidence: 'high',
                duplicateItemId: releasedItem.id,
                matchedSessionId: null,
                projectKey: proj.projectKey,
                suggestedTitle: null,
                shouldAutoDispatch: false,
                reason: `Matches released ${releasedItem.id} on older client 6.9.52`,
              },
            ],
          }),
          model: 'mock-triage',
        };
      },
    });

    // Prompt exposes open item's branch + progress + rootCause (so generic room title is now recognizable)
    expect(capturedUserPrompt).toContain(openItem.id);
    expect(capturedUserPrompt).toContain('fix/bug-0144-speech-vad-head');
    expect(capturedUserPrompt).toContain('vadHeadSil');
    expect(capturedUserPrompt).toContain('| cause: 语音测评/协议边界:');
    // Prompt ALSO includes matching released historical item
    expect(capturedUserPrompt).toContain('### Recently Released / Historical Related Items');
    expect(capturedUserPrompt).toContain(releasedItem.id);
    expect(capturedUserPrompt).toContain('KESUPPORT-7287');

    expect(triageRes.linkedDuplicates).toBe(1);
    expect(getInboxEvent(db, ev.id)?.duplicateItemId).toBe(releasedItem.id);
  });

  it('does NOT early-exit when edit stage actually modified workspace files despite setting alreadyHandled=true', async () => {
    const repoDir = join(tempDir, 'repos', 'edited-despite-flag');
    initRepoWithBranches(repoDir, 'https://github.com/acme/edited-despite-flag.git');
    const proj = addProjectByRemote(db, 'https://github.com/acme/edited-despite-flag.git');
    registerCheckout(db, proj.id, repoDir, 'master');

    const bug = createItem(db, {
      kind: 'bug',
      title: '6s speech gap fix',
      description: 'Need incremental change on top of baseline',
      projects: [proj.projectKey],
      actor: 'ai',
    }).item;

    const stagesCalled: string[] = [];
    const runtime: AgentRuntimePlugin = {
      id: 'mock-edited-rt',
      displayName: 'Mock Edited Runtime',
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: true,
        enforcesReadOnlySandbox: true,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: false,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>(req: StageExecutionRequest) {
        stagesCalled.push(req.stage);
        if (req.stage === 'edit') {
          writeFileSync(join(req.cwd, 'speech.kt'), 'val vadHeadMs = 6500\n', 'utf8');
          return {
            externalSessionId: 'sess-edited-1',
            structured: {
              summary: 'Applied incremental fix',
              rootCauseMechanism: 'Lifted threshold',
              touchedFiles: ['speech.kt'],
              openedRuleIds: [],
              detours: [],
              wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
              alreadyHandled: {
                detected: true,
                disposition: 'partial_fix_elsewhere',
                relatedItemIds: [],
                existingBranches: ['fix/old'],
                existingCommits: [],
                reason: 'Modified file anyway',
              },
            } as unknown as T,
            rawLastMessage: 'Edited',
            usage: { promptTokens: 200, completionTokens: 60, cachedTokens: 0, estimated: false },
          };
        }
        return {
          externalSessionId: 'sess-review-edited-1',
          structured: {
            verdict: 'pass',
            summary: 'Looks good',
            findings: [],
            openedRuleIds: [],
          } as unknown as T,
          rawLastMessage: 'PASS',
          usage: { promptTokens: 100, completionTokens: 40, cachedTokens: 0, estimated: false },
        };
      },
    };

    const res = await runAgentPipeline(db, {
      runtime,
      projectKey: proj.projectKey,
      repoRoot: repoDir,
      itemId: bug.id,
      origin: 'navmark_manual',
      enableForensic: false,
      enableReview: true,
      autoCommit: 'never',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(res.status).toBe('succeeded');
    expect(stagesCalled).toEqual(['edit', 'review']);
  });
});
