import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrate, openDb, type Db } from '../../src/db/index.js';
import { openSqliteDatabase } from '../../src/db/driver.js';
import {
  activeTuningPoliciesPromptBlock,
  answerTuningNote,
  listAutomationRuns,
  listAutomationSteps,
  listTuningNotes,
  setDailyAgentTokenLimit,
  updateTuningNote,
} from '../../src/domain/automationAudit.js';
import {
  buildInboxFeatureSignature,
  consolidatePluginLearningRules,
  consolidateWrongRepoPolicies,
  isBlockedByNegativeSample,
  listNegativeSamples,
  negativeSamplesPromptBlock,
  reconcilePendingWrongRepoSamples,
  recordImplicitNegativeSample,
  recordWrongRepoCorrection,
  upsertLearnedTuningPolicy,
} from '../../src/domain/correctionLoop.js';
import { createUnifiedExternalSessionSync } from '../../src/domain/externalSessionSync.js';
import { synthesizeCandidateRules } from '../../src/domain/experienceDistill.js';
import { graphItemDetail } from '../../src/domain/graph.js';
import {
  getInboxEvent,
  ingestInboxBatch,
  triagePendingInboxEvents,
  updateInboxEventStatus,
} from '../../src/domain/inbox.js';
import { createItem, getItem, reassignItemProject } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { createRootCause } from '../../src/domain/rules.js';
import { buildRunContextTree } from '../../src/domain/runContext.js';
import { runSelfHealPatrol } from '../../src/domain/selfHeal.js';
import {
  getAgentSession,
  updateAgentSessionStatus,
  upsertAgentSession,
} from '../../src/domain/agentSessions.js';
import { checkPluginTarget, scaffoldPlugin } from '../../src/plugins/scaffolder.js';
import type { LearningPolicyAdapter, PluginContext } from '../../src/shared/pluginSdk.js';
import {
  cleanupEmptyWrongRepoWorktree,
  runAgentPipeline,
  startManagedRuntimeSession,
  type AgentRuntimePlugin,
  type StageExecutionRequest,
} from '../../src/runtime/index.js';
import { createApp } from '../../src/server/app.js';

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

function registerCheckout(db: Db, projectId: number, repoDir: string): void {
  const now = '2026-12-20T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoDir), now, now, now);
}

describe('Wrong-Repository Detection, Auto-Reroute & Self-Learning Routing Loop', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let prevHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-wrong-repo-'));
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

  it('detects wrong repository in edit stage, records negative sample + project_mapping policy, reassigns item, and auto-reroutes once (with hard loop cap = 1)', async () => {
    const wrongRepoDir = join(tempDir, 'repos', 'legacy-host');
    const rightRepoDir = join(tempDir, 'repos', 'ClassroomSdk');
    initGitRepo(wrongRepoDir, 'https://github.com/acme/legacy-host.git', {
      'src/host.ts': 'export const host = true;\n',
    });
    initGitRepo(rightRepoDir, 'https://github.com/acme/classroom-sdk.git', {
      'src/webview.ts': 'export const handleRenderGone = () => false;\n',
    });

    const wrongProj = addProjectByRemote(db, 'https://github.com/acme/legacy-host.git');
    const rightProj = addProjectByRemote(db, 'https://github.com/acme/classroom-sdk.git');
    registerCheckout(db, wrongProj.id, wrongRepoDir);
    registerCheckout(db, rightProj.id, rightRepoDir);

    // Link cross-repo dependency edge so runContext surfaces related local repos to the agent
    db.prepare(
      `INSERT INTO project_relation (source_project_id, target_project_id, kind, label, created_at)
       VALUES (?, ?, 'dependency', 'SDK', '2026-12-20T00:00:00.000Z')`,
    ).run(wrongProj.id, rightProj.id);

    ingestInboxBatch(db, 'webhook', {
      events: [
        {
          externalEventId: 'evt-webview-1',
          channelId: 'chan-1',
          channelType: 'group_chat',
          channelName: 'Support',
          sender: 'qa',
          title: 'Classroom WebView render process crash',
          kind: 'bug',
          firstTsMs: Date.now() - 1000,
          lastTsMs: Date.now(),
          inputFingerprint: 'fp-webview-1',
          payload: { description: 'WebView onRenderProcessGone white screen in classroom' },
        },
      ],
    });
    const inboxEvent = db
      .prepare<{ id: string }>('SELECT id FROM inbox_event LIMIT 1')
      .get()!;

    const bug = createItem(db, {
      kind: 'bug',
      title: 'Classroom WebView render process crash',
      description: 'WebView onRenderProcessGone white screen in classroom',
      projects: [wrongProj.projectKey],
      actor: 'ai',
    }).item;

    const calls: Array<{ projectKey: string; stage: string; prompt: string }> = [];
    const runtime: AgentRuntimePlugin = {
      id: 'mock-reroute-rt',
      displayName: 'Mock Reroute Runtime',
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
        calls.push({ projectKey: req.projectKey, stage: req.stage, prompt: req.missionPrompt });
        if (req.projectKey === wrongProj.projectKey && req.stage === 'edit') {
          // Verify runContext exposed the related local repository to the agent
          expect(req.missionPrompt).toContain(rightProj.projectKey);
          // Report target repo via local checkout directory basename (`ClassroomSdk`) to test fuzzy resolution
          return {
            externalSessionId: 'sess-wrong-1',
            structured: {
              summary: 'Wrong repo: WebView classroom code is in ClassroomSdk, not legacy-host',
              rootCauseMechanism: 'Wrong repository assignment',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
              wrongRepository: {
                detected: true,
                suggestedProjectKey: 'ClassroomSdk',
                reason:
                  'src/webview.ts lives in acme/classroom-sdk (ClassroomSdk), whereas acme/legacy-host only contains host shell code.',
              },
            } as unknown as T,
            rawLastMessage: 'Wrong repo',
            usage: { promptTokens: 400, completionTokens: 120, cachedTokens: 0, estimated: false },
          };
        }
        if (req.projectKey === rightProj.projectKey && req.stage === 'edit') {
          writeFileSync(
            join(req.cwd, 'src/webview.ts'),
            'export const handleRenderGone = () => true;\n',
            'utf8',
          );
          return {
            externalSessionId: 'sess-right-1',
            structured: {
              summary: 'Fixed onRenderProcessGone recovery in src/webview.ts',
              rootCauseMechanism: 'Missing WebView render process crash handler',
              touchedFiles: ['src/webview.ts'],
              openedRuleIds: [],
              detours: [],
              wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
            } as unknown as T,
            rawLastMessage: 'Fixed',
            usage: { promptTokens: 500, completionTokens: 150, cachedTokens: 0, estimated: false },
          };
        }
        if (req.stage === 'review') {
          return {
            externalSessionId: 'sess-review-1',
            structured: {
              verdict: 'pass',
              summary: 'Clean fix in classroom-sdk',
              findings: [],
              openedRuleIds: [],
            } as unknown as T,
            rawLastMessage: 'PASS',
            usage: { promptTokens: 200, completionTokens: 60, cachedTokens: 0, estimated: false },
          };
        }
        throw new Error(`Unexpected call: ${req.projectKey} / ${req.stage}`);
      },
    };

    const result = await runAgentPipeline(db, {
      runtime,
      projectKey: wrongProj.projectKey,
      repoRoot: wrongRepoDir,
      itemId: bug.id,
      inboxEventId: inboxEvent.id,
      origin: 'navmark_auto',
      enableForensic: false,
      enableReview: true,
      autoCommit: 'never',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(result.status).toBe('rerouted');
    expect(result.wrongRepository?.detected).toBe(true);
    expect(result.wrongRepository?.suggestedProjectKey).toBe(rightProj.projectKey);
    expect(result.reroutedTo?.projectKey).toBe(rightProj.projectKey);
    expect(result.reroutedTo?.status).toBe('succeeded');
    expect(result.sessionId).toBe('sess-right-1');
    // Review NEVER ran on wrongProj; only ran on rightProj
    expect(calls.map((c) => `${c.projectKey}:${c.stage}`)).toEqual([
      `${wrongProj.projectKey}:edit`,
      `${rightProj.projectKey}:edit`,
      `${rightProj.projectKey}:review`,
    ]);

    // Wrong session settled as wrong_repo, item reassigned to rightProj, inbox event updated
    expect(getAgentSession(db, 'sess-wrong-1')?.status).toBe('wrong_repo');
    expect(graphItemDetail(db, bug.id).projects.map((p) => p.projectKey)).toEqual([
      rightProj.projectKey,
    ]);
    expect(getInboxEvent(db, inboxEvent.id)?.dispatchedSessionId).toBe('sess-right-1');

    // Negative sample & auto-consolidated `project_mapping` tuning note both exist immediately!
    const samples = listNegativeSamples(db, { module: 'inbox' });
    expect(samples).toHaveLength(1);
    expect(samples[0]!.sourceKind).toBe('wrong_repo_reroute');
    expect(samples[0]!.aiWrongAction).toBe(`route_to:${wrongProj.projectKey}`);
    expect(samples[0]!.humanRightAction).toBe(`route_to:${rightProj.projectKey}`);
    expect(samples[0]!.consolidatedNoteId).toBeTruthy();

    const notes = listTuningNotes(db, { status: 'applied' });
    expect(notes.some((n) => n.category === 'project_mapping' && n.module === 'inbox')).toBe(true);
    const tuningPrompt = activeTuningPoliciesPromptBlock(db, 'inbox');
    expect(tuningPrompt).toContain(wrongProj.projectKey);
    expect(tuningPrompt).toContain(rightProj.projectKey);

    // Audit steps recorded both detection and auto-reroute
    const steps = listAutomationSteps(db, { module: 'agent_execution' });
    expect(steps.some((s) => s.action === 'wrong_repo_detected' && s.status === 'warning')).toBe(
      true,
    );
    expect(steps.some((s) => s.action === 'wrong_repo_auto_reroute' && s.status === 'ok')).toBe(
      true,
    );

    // Hard loop cap = 1: ping-pong runtime cannot loop infinitely
    let pingPongCount = 0;
    const pingPongRuntime: AgentRuntimePlugin = {
      ...runtime,
      id: 'mock-pingpong',
      async executeStage<T>(req: StageExecutionRequest) {
        pingPongCount += 1;
        const other =
          req.projectKey === wrongProj.projectKey ? rightProj.projectKey : wrongProj.projectKey;
        return {
          externalSessionId: `pp-${pingPongCount}`,
          structured: {
            summary: `Belongs to ${other}`,
            rootCauseMechanism: 'ping-pong',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
            wrongRepository: {
              detected: true,
              suggestedProjectKey: other,
              reason: `Confirmed source code lives in ${other} rather than ${req.projectKey}.`,
            },
          } as unknown as T,
          rawLastMessage: 'Wrong repo',
          usage: { promptTokens: 100, completionTokens: 40, cachedTokens: 0, estimated: false },
        };
      },
    };
    const pingPongRes = await runAgentPipeline(db, {
      runtime: pingPongRuntime,
      projectKey: wrongProj.projectKey,
      repoRoot: wrongRepoDir,
      itemId: bug.id,
      enableForensic: false,
      enableReview: false,
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });
    expect(pingPongCount).toBe(2); // initial + at most 1 reroute
    expect(pingPongRes.status).toBe('rerouted');
    expect(pingPongRes.reroutedTo?.status).toBe('wrong_repo');
  });

  it('injects project_relation deps, routingHints, and learned project_mapping policies into inbox triage without blocking re-triage', async () => {
    const hostDir = join(tempDir, 'repos', 'app-host');
    const sdkDir = join(tempDir, 'repos', 'classroom-lib');
    initGitRepo(hostDir, 'https://github.com/acme/app-host.git', { 'README.md': '# host\n' });
    initGitRepo(sdkDir, 'https://github.com/acme/classroom-lib.git', { 'README.md': '# lib\n' });

    const hostProj = addProjectByRemote(db, 'https://github.com/acme/app-host.git');
    const sdkProj = addProjectByRemote(db, 'https://github.com/acme/classroom-lib.git');
    registerCheckout(db, hostProj.id, hostDir);
    registerCheckout(db, sdkProj.id, sdkDir);
    db.prepare(
      `INSERT INTO project_relation (source_project_id, target_project_id, kind, label, created_at)
       VALUES (?, ?, 'dependency', 'Gradle AAR', '2026-12-20T00:00:00.000Z')`,
    ).run(hostProj.id, sdkProj.id);

    // Record a verified wrong-repo correction and confirm it NEVER blocks pending event triage
    const corr = recordWrongRepoCorrection(db, {
      fromProjectKey: hostProj.projectKey,
      toProjectKey: sdkProj.projectKey,
      sourceKind: 'wrong_repo_reroute',
      sourceRef: 'reroute:test-1',
      itemId: 'BUG-0099',
      title: 'WebView blank screen in class',
      reason: 'Classroom WebView container lives in acme/classroom-lib, not acme/app-host.',
      evidenceVerified: true,
    });
    expect(corr.consolidatedNoteId).toBeTruthy();

    ingestInboxBatch(db, 'webhook', {
      events: [
        {
          externalEventId: 'evt-class-2',
          channelId: 'c-2',
          channelType: 'group_chat',
          channelName: 'Ops',
          sender: 'alice',
          title: 'Another classroom WebView blank screen',
          kind: 'bug',
          firstTsMs: Date.now() - 500,
          lastTsMs: Date.now(),
          inputFingerprint: 'fp-class-2',
          payload: { description: 'Same WebView white reload inside classroom' },
        },
      ],
    });
    const ev = db.prepare<{ id: string }>('SELECT id FROM inbox_event LIMIT 1').get()!;
    expect(
      isBlockedByNegativeSample(db, {
        module: 'inbox',
        featureSignature: buildInboxFeatureSignature('webhook', 'c-2', 'bug', 'fp-class-2'),
        targetId: ev.id,
        signalDigest: 'fp-class-2',
      }),
    ).toBeNull();

    let capturedUserPrompt = '';
    const triageRes = await triagePendingInboxEvents(db, {
      triggerSource: 'manual',
      routingHints: 'Classroom WebView bugs belong to github.com/acme/classroom-lib.',
      transport: async (req) => {
        capturedUserPrompt = req.messages.find((m) => m.role === 'user')?.content ?? '';
        return {
          model: 'mock-brain',
          text: JSON.stringify({
            decisions: [
              {
                eventId: ev.id,
                action: 'promote_bug',
                confidence: 'high',
                duplicateItemId: null,
                matchedSessionId: null,
                projectKey: sdkProj.projectKey,
                suggestedTitle: 'Classroom WebView blank screen',
                shouldAutoDispatch: false,
                reason: 'Matched via deps and routing policy',
              },
            ],
          }),
        };
      },
    });

    expect(triageRes.promoted).toHaveLength(1);
    expect(graphItemDetail(db, triageRes.promoted[0]!.id).projects.map((p) => p.projectKey)).toEqual([
      sdkProj.projectKey,
    ]);
    expect(capturedUserPrompt).toContain('| deps: acme/classroom-lib');
    expect(capturedUserPrompt).toContain('## User Tuning Policies');
    expect(capturedUserPrompt).toContain('## Project Routing Hints');
    expect(capturedUserPrompt).toContain('Classroom WebView bugs belong to github.com/acme/classroom-lib.');
    expect(capturedUserPrompt).toContain('## Negative Samples');
  });

  it('records manual_project_reassign via HTTP API & consolidates on 2nd occurrence while respecting dismissed notes', async () => {
    const p1 = addProjectByRemote(db, 'https://github.com/acme/old-pc.git');
    const p2 = addProjectByRemote(db, 'https://github.com/acme/new-desktop.git');
    const b1 = createItem(db, { kind: 'bug', title: 'PC installer issue 1', projects: [p1.projectKey], actor: 'ai' }).item;
    const b2 = createItem(db, { kind: 'bug', title: 'PC installer issue 2', projects: [p1.projectKey], actor: 'ai' }).item;
    const b3 = createItem(db, { kind: 'bug', title: 'PC installer issue 3', projects: [p1.projectKey], actor: 'ai' }).item;

    // 1st manual reassignment via HTTP POST /api/items/:id/projects with replaceProjectKey
    const app = createApp(db);
    const resp = await app.request(`/api/items/${b1.id}/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectKey: p2.projectKey,
        replaceProjectKey: p1.projectKey,
        reason: 'New desktop installer lives in new-desktop',
      }),
    });
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as {
      replacedProjectKey: string;
      negativeSampleId: number | null;
      consolidatedNoteId: number | null;
    };
    expect(json.replacedProjectKey).toBe(p1.projectKey);
    expect(json.negativeSampleId).toBeTruthy();
    expect(json.consolidatedNoteId).toBeNull(); // Only 1 manual reassignment so far (< 2 threshold)

    // 2nd manual reassignment consolidates into a persistent project_mapping tuning_note
    const r2 = reassignItemProject(db, b2.id, {
      fromProjectKey: p1.projectKey,
      toProjectKey: p2.projectKey,
      reason: 'Desktop TLS cert bug also lives in new-desktop',
      actor: 'human',
    });
    expect(r2.consolidatedNoteId).toBeTruthy();

    // If user explicitly dismisses that tuning note, a 3rd sample must NOT force-reactivate it
    updateTuningNote(db, r2.consolidatedNoteId!, { status: 'dismissed', injectToAi: false });
    reassignItemProject(db, b3.id, {
      fromProjectKey: p1.projectKey,
      toProjectKey: p2.projectKey,
      actor: 'human',
    });
    const noteAfter = listTuningNotes(db, { status: 'dismissed' }).find(
      (n) => n.id === r2.consolidatedNoteId,
    );
    expect(noteAfter?.status).toBe('dismissed');
    expect(noteAfter?.injectToAi).toBe(false);
  });

  it('migrates legacy negative_sample table CHECK constraint losslessly to accept wrong_repo_reroute', () => {
    const legacyPath = join(tempDir, 'legacy.db');
    const legacyDb = openDb(legacyPath);
    // Downgrade negative_sample table to legacy CHECK constraint without wrong_repo_reroute
    legacyDb.pragma('foreign_keys = OFF');
    legacyDb.exec(`
      DROP TABLE negative_sample;
      CREATE TABLE negative_sample (
        id                   INTEGER PRIMARY KEY,
        module               TEXT NOT NULL CHECK (module IN ('inbox','board_lifecycle','board_workstream','experience','knowledge','agent_execution')),
        project_key          TEXT,
        source_kind          TEXT NOT NULL CHECK (source_kind IN ('step_undo','manual_status_rollback','manual_inbox_override','rule_retire','workstream_ungroup','session_rollback','review_block','topic_thumbs_down')),
        source_ref           TEXT NOT NULL,
        target_kind          TEXT NOT NULL,
        target_id            TEXT NOT NULL,
        ai_wrong_action      TEXT NOT NULL,
        human_right_action   TEXT NOT NULL,
        feature_signature    TEXT NOT NULL,
        signal_digest        TEXT,
        context_snapshot     TEXT NOT NULL DEFAULT '{}',
        counter_example      TEXT NOT NULL,
        user_tag             TEXT,
        active               INTEGER NOT NULL DEFAULT 1,
        hit_count            INTEGER NOT NULL DEFAULT 0,
        consolidated_note_id INTEGER REFERENCES tuning_note(id) ON DELETE SET NULL,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL,
        UNIQUE (source_kind, source_ref)
      );
      INSERT INTO negative_sample (
        module, source_kind, source_ref, target_kind, target_id,
        ai_wrong_action, human_right_action, feature_signature, counter_example, created_at, updated_at
      ) VALUES (
        'inbox', 'manual_inbox_override', 'legacy:1', 'inbox_event', 'evt_old',
        'triage_pending', 'manual_ignored', 'inbox:old', 'Old sample', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'
      );
    `);
    legacyDb.pragma('foreign_keys = ON');
    legacyDb.close();

    const reopened = openSqliteDatabase(legacyPath);
    migrate(reopened);
    const res = recordWrongRepoCorrection(reopened, {
      fromProjectKey: 'github.com/acme/a',
      toProjectKey: 'github.com/acme/b',
      sourceRef: 'reroute:migrated',
      reason: 'Verified after migration',
      evidenceVerified: true,
    });
    expect(res.sample.sourceKind).toBe('wrong_repo_reroute');
    expect(listNegativeSamples(reopened, { module: 'inbox' })).toHaveLength(2);
    reopened.close();
  });

  it('executes plugin LearningPolicyAdapter rules: prose reroute, retry_with_directive, mark_item_blocked, patrol consolidation, and execution prompt injection', async () => {
    const repoA = join(tempDir, 'repos', 'outer-shell');
    const repoB = join(tempDir, 'repos', 'inner-sdk');
    initGitRepo(repoA, 'https://github.com/acme/outer-shell.git', {
      'src/shell.ts': 'export const shell = 1;\n',
    });
    initGitRepo(repoB, 'https://github.com/acme/inner-sdk.git', {
      'src/core.ts': 'export const core = 1;\n',
    });

    const projA = addProjectByRemote(db, 'https://github.com/acme/outer-shell.git');
    const projB = addProjectByRemote(db, 'https://github.com/acme/inner-sdk.git');
    registerCheckout(db, projA.id, repoA);
    registerCheckout(db, projB.id, repoB);

    const customLearningPolicy: LearningPolicyAdapter = {
      id: 'acme-custom-learning',
      consolidationRules: [
        {
          id: 'submodule-guard',
          module: 'agent_execution',
          sourceKinds: ['review_block'],
          matchPattern: /submodule/i,
          minClusterSize: 2,
          targetCategory: 'prompt_hint',
          targetModule: 'agent_execution',
          priority: 'high',
          injectToAi: true,
          formatPolicy: ({ samples }) => ({
            title: 'Never leave stray submodule bumps',
            policyAnswer: `Avoid touching unrelated git submodules (${samples.length} blocked cases).`,
          }),
        },
      ],
      buildPromptGuidance(_ctx, { module }) {
        if (module === 'agent_execution') {
          return 'Plugin Execution Rule: never edit vendored binaries.';
        }
        return null;
      },
      evaluateExecution(_ctx, input) {
        if (input.stage !== 'edit') return null;
        // 1. Prose-only wrong-repo fallback -> reroute_project
        if (
          input.changedFiles.length === 0 &&
          input.projectKey === projA.projectKey &&
          /actually lives in inner-sdk/i.test(input.summary)
        ) {
          return {
            ruleId: 'prose-reroute',
            healAction: {
              kind: 'reroute_project',
              targetProjectKey: projB.projectKey,
              reason: 'Plugin matched inner-sdk ownership from diagnosis prose.',
              autoRedispatch: true,
            },
            reason: 'Redirecting to inner-sdk',
          };
        }
        // 2. Closed-source third-party binary -> mark_item_blocked + plugin_learning sample + policy
        if (input.changedFiles.length === 0 && /closed-source vendor\.dll/i.test(input.summary)) {
          return {
            ruleId: 'vendor-binary-block',
            healAction: {
              kind: 'mark_item_blocked',
              blockedReason: 'Blocked on closed-source vendor.dll upgrade',
              reason: 'Closed-source binary cannot be patched in business repo',
            },
            samples: [
              {
                module: 'agent_execution',
                sourceKind: 'plugin_learning',
                aiWrongAction: 'edit_business_repo_for_vendor_dll',
                humanRightAction: 'mark_blocked_and_escalate_vendor',
                counterExample: 'vendor.dll crash cannot be fixed inside business repo',
                userTag: 'vendor_binary',
              },
            ],
            policies: [
              {
                slug: 'vendor-dll-escalation',
                category: 'prompt_hint',
                module: 'agent_execution',
                priority: 'high',
                title: 'Escalate vendor.dll crashes instead of editing business code',
                contextText: 'vendor.dll is a closed-source binary',
                policyAnswer: 'When crash stack is inside vendor.dll, diagnose and block without fake edits.',
              },
            ],
            reason: 'Vendor binary escalation',
          };
        }
        // 3. Missing regression test -> retry_with_directive
        if (
          input.changedFiles.includes('src/core.ts') &&
          !/test added/i.test(input.summary)
        ) {
          return {
            ruleId: 'require-test-retry',
            healAction: {
              kind: 'retry_with_directive',
              directive: 'Add a regression assertion comment before finishing.',
              reason: 'Missing regression check',
            },
            reason: 'Requesting one self-heal retry',
          };
        }
        return null;
      },
      runPatrol(_ctx, { dryRun }) {
        return [
          {
            code: 'custom-health-note',
            severity: 'info',
            title: dryRun ? 'Dry-run patrol check' : 'Recorded patrol learning sample',
            detail: 'Verified custom patrol hook',
            samples: [
              {
                module: 'inbox',
                sourceKind: 'plugin_learning',
                sourceRef: 'patrol:acme:1',
                aiWrongAction: 'patrol_wrong',
                humanRightAction: 'patrol_right',
                counterExample: 'Patrol counter example',
              },
            ],
          },
        ];
      },
    };

    const bug1 = createItem(db, {
      kind: 'bug',
      title: 'Inner SDK crash reported against outer shell',
      projects: [projA.projectKey],
      actor: 'ai',
    }).item;

    const promptsSeen: string[] = [];
    let retrySeen = false;
    const mockRt: AgentRuntimePlugin = {
      id: 'mock-plugin-learn-rt',
      displayName: 'Mock Plugin Learn RT',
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
        promptsSeen.push(req.missionPrompt);
        if (req.projectKey === projA.projectKey) {
          return {
            externalSessionId: 'pl-sess-a',
            structured: {
              summary: 'Code actually lives in inner-sdk, not outer-shell',
              rootCauseMechanism: 'wrong repo',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
            } as unknown as T,
            rawLastMessage: 'Code actually lives in inner-sdk',
            usage: { promptTokens: 100, completionTokens: 40, cachedTokens: 0, estimated: false },
          };
        }
        if (req.resumeExternalSessionId === 'pl-sess-b') {
          retrySeen = true;
          return {
            externalSessionId: 'pl-sess-b',
            structured: {
              summary: 'Updated src/core.ts with regression test added',
              rootCauseMechanism: 'fixed',
              touchedFiles: ['src/core.ts'],
              openedRuleIds: [],
              detours: [],
            } as unknown as T,
            rawLastMessage: 'Retry ok',
            usage: { promptTokens: 80, completionTokens: 30, cachedTokens: 0, estimated: false },
          };
        }
        writeFileSync(join(req.cwd, 'src/core.ts'), 'export const core = 2;\n', 'utf8');
        return {
          externalSessionId: 'pl-sess-b',
          structured: {
            summary: 'Updated src/core.ts',
            rootCauseMechanism: 'fixed',
            touchedFiles: ['src/core.ts'],
            openedRuleIds: [],
            detours: [],
          } as unknown as T,
          rawLastMessage: 'Updated core.ts',
          usage: { promptTokens: 120, completionTokens: 50, cachedTokens: 0, estimated: false },
        };
      },
    };

    const res1 = await runAgentPipeline(db, {
      runtime: mockRt,
      learningPolicies: [{ pluginId: 'acme-priv', adapter: customLearningPolicy }],
      projectKey: projA.projectKey,
      repoRoot: repoA,
      itemId: bug1.id,
      enableForensic: false,
      enableReview: false,
      autoCommit: 'never',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(res1.status).toBe('rerouted');
    expect(res1.reroutedTo?.projectKey).toBe(projB.projectKey);
    expect(retrySeen).toBe(true);
    expect(promptsSeen[0]).toContain('Plugin Execution Rule: never edit vendored binaries.');
    expect(promptsSeen.some((p) => p.includes('Plugin Self-Heal Directive'))).toBe(true);

    // 2. Closed-source vendor.dll triggers mark_item_blocked + plugin_learning sample + tuning_note
    const bug2 = createItem(db, {
      kind: 'bug',
      title: 'Crash inside vendor.dll',
      projects: [projB.projectKey],
      actor: 'ai',
    }).item;
    const vendorRt: AgentRuntimePlugin = {
      ...mockRt,
      id: 'mock-vendor-rt',
      async executeStage<T>() {
        return {
          externalSessionId: 'pl-sess-vendor',
          structured: {
            summary: 'Crash is strictly inside closed-source vendor.dll',
            rootCauseMechanism: 'vendor binary bug',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
          } as unknown as T,
          rawLastMessage: 'closed-source vendor.dll',
          usage: { promptTokens: 100, completionTokens: 30, cachedTokens: 0, estimated: false },
        };
      },
    };
    await runAgentPipeline(db, {
      runtime: vendorRt,
      learningPolicies: [{ pluginId: 'acme-priv', adapter: customLearningPolicy }],
      projectKey: projB.projectKey,
      repoRoot: repoB,
      itemId: bug2.id,
      enableForensic: false,
      enableReview: false,
      autoCommit: 'never',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });
    expect(getItem(db, bug2.id).blockedReason).toBe('Blocked on closed-source vendor.dll upgrade');
    expect(
      listTuningNotes(db, { status: 'applied' }).some(
        (n) => n.slug === 'plugin_acme-priv_vendor-dll-escalation',
      ),
    ).toBe(true);

    // 3. Declarative consolidationRules + runPatrol via runSelfHealPatrol
    recordImplicitNegativeSample(db, {
      module: 'agent_execution',
      projectKey: projA.projectKey,
      sourceKind: 'review_block',
      sourceRef: 'rev:sub:1',
      targetKind: 'item',
      targetId: bug1.id,
      aiWrongAction: 'Initial patch blocked by adversarial review',
      humanRightAction: 'Revert stray submodule pointer',
      counterExample: 'Review block: stray submodule pointer bump',
    });
    recordImplicitNegativeSample(db, {
      module: 'agent_execution',
      projectKey: projA.projectKey,
      sourceKind: 'review_block',
      sourceRef: 'rev:sub:2',
      targetKind: 'item',
      targetId: bug2.id,
      aiWrongAction: 'Initial patch blocked by adversarial review',
      humanRightAction: 'Revert stray submodule pointer',
      counterExample: 'Review block: another submodule pointer bump',
    });

    const mockCtx: PluginContext = {
      pluginId: 'acme-priv',
      navmarkHome: navHome,
      kv: { get: () => null, set: () => {}, delete: () => {}, list: () => [] },
      audit: { recordStep: () => ({ id: 1 }), hasStepForTarget: () => false },
      llm: { enabled: false, async complete() { throw new Error('disabled'); } },
      inbox: { queryRecentSignals: () => [], getCursor: () => null, setCursor: () => {} },
      git: { collectProjectSignals: async () => [] },
    };
    const patrol = await runSelfHealPatrol(db, {
      trigger: 'manual',
      learningPolicies: [
        {
          pluginId: 'acme-priv',
          adapter: customLearningPolicy,
          createContext: () => mockCtx,
        },
      ],
    });
    expect(patrol.issues.some((i) => i.code === 'learning_policy_consolidation')).toBe(true);
    expect(patrol.issues.some((i) => i.code === 'plugin_acme-custom-learning_custom-health-note')).toBe(
      true,
    );

    // Next buildRunContextTree automatically injects the consolidated agent_execution policy!
    const ctxTree = await buildRunContextTree(db, {
      itemId: bug1.id,
      projectKey: projB.projectKey,
      cwd: repoB,
      baseDir: join(navHome, 'run-context'),
    });
    expect(ctxTree.inlineContextBlock).toContain('Never leave stray submodule bumps');

    // 4. Scaffolder & conformance check support `--slots learning`
    const scaffoldDir = join(tempDir, 'navmark-plugin-learn-demo');
    const scaffoldRes = scaffoldPlugin({
      target: scaffoldDir,
      slots: ['learning'],
    });
    expect(scaffoldRes.ok).toBe(true);
    const checkRes = await checkPluginTarget(scaffoldDir, { runProbes: true });
    expect(checkRes.ok).toBe(true);
    expect(checkRes.slots.learningPolicies).toEqual(['learn-demo-learning']);
  });

  it('tracks rerouted session in startManagedRuntimeSession, settles B on failure without corrupting A, and preserves concurrent inbox edits', async () => {
    const repoA = join(tempDir, 'repos', 'async-a');
    const repoB = join(tempDir, 'repos', 'async-b');
    initGitRepo(repoA, 'https://github.com/acme/async-a.git', { 'src/a.ts': 'export const a = 1;\n' });
    initGitRepo(repoB, 'https://github.com/acme/async-b.git', { 'src/b.ts': 'export const b = 1;\n' });

    const projA = addProjectByRemote(db, 'https://github.com/acme/async-a.git');
    const projB = addProjectByRemote(db, 'https://github.com/acme/async-b.git');
    registerCheckout(db, projA.id, repoA);
    registerCheckout(db, projB.id, repoB);

    ingestInboxBatch(db, 'webhook', {
      events: [
        {
          externalEventId: 'evt-async-1',
          channelId: 'chan-async',
          channelType: 'group_chat',
          channelName: 'AsyncRoom',
          sender: 'qa',
          title: 'Async reroute test bug',
          kind: 'bug',
          firstTsMs: 1_000,
          lastTsMs: 2_000,
          inputFingerprint: 'fp-async-1',
          payload: { description: 'crash' },
        },
      ],
    });
    const ev = db.prepare<{ id: string }>('SELECT id FROM inbox_event LIMIT 1').get()!;
    const bug = createItem(db, {
      kind: 'bug',
      title: 'Async reroute test bug',
      projects: [projA.projectKey],
      actor: 'ai',
    }).item;

    let releaseSessionA!: () => void;
    const sessionAGate = new Promise<void>((r) => {
      releaseSessionA = r;
    });
    let sessionBStartedResolve!: () => void;
    const sessionBStarted = new Promise<void>((r) => {
      sessionBStartedResolve = r;
    });
    let releaseSessionB!: () => void;
    const sessionBGate = new Promise<void>((r) => {
      releaseSessionB = r;
    });

    const asyncRt: AgentRuntimePlugin = {
      id: 'mock-async-reroute',
      displayName: 'Mock Async Reroute',
      capabilities: {
        structuredOutput: 'cli_json_schema',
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
      async executeStage<T>(req: StageExecutionRequest) {
        if (req.projectKey === projA.projectKey) {
          req.onStreamEvent?.({
            kind: 'status',
            text: 'Started mock-async-reroute session async-sess-a',
            timestamp: '2026-12-21T00:00:00.000Z',
          });
          await sessionAGate;
          return {
            externalSessionId: 'async-sess-a',
            structured: {
              summary: 'Code belongs to async-b',
              rootCauseMechanism: 'wrong repo',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
              wrongRepository: {
                detected: true,
                suggestedProjectKey: projB.projectKey,
                reason: 'Confirmed target file lives in acme/async-b rather than acme/async-a.',
              },
            } as unknown as T,
            rawLastMessage: 'wrong repo',
            usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, estimated: false },
          };
        }
        req.onStreamEvent?.({
          kind: 'status',
          text: 'Started mock-async-reroute session async-sess-b',
          timestamp: '2026-12-21T00:00:01.000Z',
        });
        sessionBStartedResolve();
        await sessionBGate;
        throw new Error('Simulated timeout inside rerouted session B');
      },
    };

    const launched = await startManagedRuntimeSession(db, {
      runtime: asyncRt,
      projectKey: projA.projectKey,
      cwd: repoA,
      itemId: bug.id,
      inboxEventId: ev.id,
      inboxEventRef: ev.id,
      origin: 'navmark_auto',
      title: bug.title,
      enableForensic: false,
      enableReview: false,
    });
    expect(launched.session.sessionId).toBe('async-sess-a');

    // Simulate triage marking inbox event as processed with initial session A
    updateInboxEventStatus(db, ev.id, {
      handlingStatus: 'processed',
      handlingSource: 'ai',
      dispatchedSessionId: 'async-sess-a',
    });

    // Let A detect wrong repo and start B
    releaseSessionA();
    await sessionBStarted;

    // Immediately while B is running, inbox event is already rebound to B!
    expect(getInboxEvent(db, ev.id)?.dispatchedSessionId).toBe('async-sess-b');

    // User manually ignores the inbox event while B is still running
    updateInboxEventStatus(db, ev.id, {
      handlingStatus: 'ignored',
      handlingSource: 'human',
      handlingReason: 'User dismissed duplicate alert',
    });

    // Now B fails in background
    releaseSessionB();
    // Wait briefly for background catch handlers to settle
    await new Promise((r) => setTimeout(r, 80));

    // A MUST stay `wrong_repo` (settled), B MUST be `failed` (settled), outer run stays `succeeded`
    expect(getAgentSession(db, 'async-sess-a')?.status).toBe('wrong_repo');
    expect(getAgentSession(db, 'async-sess-a')?.settled).toBe(true);
    expect(getAgentSession(db, 'async-sess-b')?.status).toBe('failed');
    expect(getAgentSession(db, 'async-sess-b')?.settled).toBe(true);
    const runs = listAutomationRuns(db, { module: 'agent_execution', limit: 10 });
    expect(runs.some((r) => r.status === 'succeeded' && r.summary?.includes('auto-rerouted'))).toBe(true);
    expect(runs.some((r) => r.status === 'failed' && r.errorText?.includes('Simulated timeout'))).toBe(true);

    // User's manual `ignored` decision MUST NOT be overwritten back to `processed`
    expect(getInboxEvent(db, ev.id)?.handlingStatus).toBe('ignored');
    expect(getInboxEvent(db, ev.id)?.handlingSource).toBe('human');
  });

  it('prevents contradictory policies on ping-pong, respects explicit detected=false, re-checks wrong_repo after retry_with_directive, and protects inbox re-opened to pending', async () => {
    const repoX = join(tempDir, 'repos', 'ping-x');
    const repoY = join(tempDir, 'repos', 'ping-y');
    initGitRepo(repoX, 'https://github.com/acme/ping-x.git', { 'src/x.ts': 'export const x = 1;\n' });
    initGitRepo(repoY, 'https://github.com/acme/ping-y.git', { 'src/y.ts': 'export const y = 1;\n' });

    const projX = addProjectByRemote(db, 'https://github.com/acme/ping-x.git');
    const projY = addProjectByRemote(db, 'https://github.com/acme/ping-y.git');
    registerCheckout(db, projX.id, repoX);
    registerCheckout(db, projY.id, repoY);

    const bugPP = createItem(db, {
      kind: 'bug',
      title: 'Ambiguous cross-repo ping-pong bug',
      projects: [projX.projectKey],
      actor: 'ai',
    }).item;

    let ppTurn = 0;
    const pingPongRt: AgentRuntimePlugin = {
      id: 'mock-fresh-pp',
      displayName: 'Mock Fresh PP',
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
        ppTurn += 1;
        const other = req.projectKey === projX.projectKey ? projY.projectKey : projX.projectKey;
        return {
          externalSessionId: `fresh-pp-${ppTurn}`,
          structured: {
            summary: `Belongs to ${other}`,
            rootCauseMechanism: 'ping-pong',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
            wrongRepository: {
              detected: true,
              suggestedProjectKey: other,
              reason: `Confirmed target implementation belongs to ${other}, not ${req.projectKey}.`,
            },
          } as unknown as T,
          rawLastMessage: 'ping-pong',
          usage: { promptTokens: 40, completionTokens: 20, cachedTokens: 0, estimated: false },
        };
      },
    };

    const ppRes = await runAgentPipeline(db, {
      runtime: pingPongRt,
      projectKey: projX.projectKey,
      repoRoot: repoX,
      itemId: bugPP.id,
      enableForensic: false,
      enableReview: false,
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });
    expect(ppRes.status).toBe('rerouted');
    expect(ppRes.reroutedTo?.status).toBe('wrong_repo');
    // Even after explicit consolidation, ZERO contradictory project_mapping policies are created!
    consolidateWrongRepoPolicies(db);
    expect(listTuningNotes(db, { category: 'project_mapping' })).toHaveLength(0);
    expect(listNegativeSamples(db, { module: 'inbox' })).toHaveLength(2);

    // Explicit `wrongRepository.detected = false` is passed verbatim (NOT null) to plugins,
    // and retry_with_directive discovering `wrongRepository.detected = true` exits cleanly without review.
    ingestInboxBatch(db, 'webhook', {
      events: [
        {
          externalEventId: 'evt-retry-wr',
          channelId: 'chan-r',
          channelType: 'group_chat',
          channelName: 'RetryRoom',
          sender: 'qa',
          title: 'Retry discovers wrong repo',
          kind: 'bug',
          firstTsMs: 1_000,
          lastTsMs: 2_000,
          inputFingerprint: 'fp-retry-wr',
          payload: { description: 'check' },
        },
      ],
    });
    const evRetry = db
      .prepare<{ id: string }>("SELECT id FROM inbox_event WHERE external_event_id = 'evt-retry-wr'")
      .get()!;
    upsertAgentSession(db, {
      sessionId: 'retry-wr-a',
      runtimePlugin: 'mock-retry-wr',
      origin: 'navmark_auto',
      projectKey: projX.projectKey,
      cwd: repoX,
      status: 'running',
      settled: false,
    });
    updateInboxEventStatus(db, evRetry.id, {
      handlingStatus: 'processed',
      handlingSource: 'ai',
      dispatchedSessionId: 'retry-wr-a',
    });

    const observedWrongRepoInputs: unknown[] = [];
    let reviewCalledOnX = false;
    const retryPolicy: LearningPolicyAdapter = {
      id: 'retry-check-policy',
      evaluateExecution(_ctx, input) {
        observedWrongRepoInputs.push(input.wrongRepository);
        if (input.stage === 'edit' && input.projectKey === projX.projectKey) {
          return {
            ruleId: 'double-check-ownership',
            healAction: {
              kind: 'retry_with_directive',
              directive: 'Double-check whether this actually belongs to ping-y.',
              reason: 'Need ownership confirmation',
            },
            reason: 'Double check',
          };
        }
        return null;
      },
    };

    const retryRt: AgentRuntimePlugin = {
      ...pingPongRt,
      id: 'mock-retry-wr',
      async executeStage<T>(req: StageExecutionRequest) {
        if (req.stage === 'review' && req.projectKey === projX.projectKey) {
          reviewCalledOnX = true;
        }
        if (req.projectKey === projX.projectKey && !req.resumeExternalSessionId) {
          return {
            externalSessionId: 'retry-wr-a',
            structured: {
              summary: 'Initial check inconclusive, no edits',
              rootCauseMechanism: '',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
              wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
            } as unknown as T,
            rawLastMessage: 'inconclusive',
            usage: { promptTokens: 40, completionTokens: 20, cachedTokens: 0, estimated: false },
          };
        }
        if (req.projectKey === projX.projectKey && req.resumeExternalSessionId === 'retry-wr-a') {
          return {
            externalSessionId: 'retry-wr-a',
            structured: {
              summary: 'Confirmed code belongs to ping-y',
              rootCauseMechanism: 'wrong repo',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
              wrongRepository: {
                detected: true,
                suggestedProjectKey: projY.projectKey,
                reason: 'Confirmed after retry: source lives in acme/ping-y.',
              },
            } as unknown as T,
            rawLastMessage: 'belongs to ping-y',
            usage: { promptTokens: 40, completionTokens: 20, cachedTokens: 0, estimated: false },
          };
        }
        if (req.projectKey === projY.projectKey && req.stage === 'edit') {
          // Simulate new chat message arriving while Y runs, re-opening inbox event to `pending`
          ingestInboxBatch(db, 'webhook', {
            events: [
              {
                externalEventId: 'evt-retry-wr',
                channelId: 'chan-r',
                channelType: 'group_chat',
                channelName: 'RetryRoom',
                sender: 'qa',
                title: 'Retry discovers wrong repo',
                kind: 'bug',
                firstTsMs: 1_000,
                lastTsMs: 9_000,
                inputFingerprint: 'fp-retry-wr-2',
                payload: { description: 'new follow-up message!' },
              },
            ],
          });
          writeFileSync(join(req.cwd, 'src/y.ts'), 'export const y = 2;\n', 'utf8');
          return {
            externalSessionId: 'retry-wr-b',
            structured: {
              summary: 'Fixed in ping-y',
              rootCauseMechanism: 'fixed',
              touchedFiles: ['src/y.ts'],
              openedRuleIds: [],
              detours: [],
              wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
            } as unknown as T,
            rawLastMessage: 'fixed',
            usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, estimated: false },
          };
        }
        return {
          externalSessionId: 'retry-wr-rev',
          structured: { verdict: 'pass', summary: 'ok', findings: [], openedRuleIds: [] } as unknown as T,
          rawLastMessage: 'pass',
          usage: { promptTokens: 20, completionTokens: 10, cachedTokens: 0, estimated: false },
        };
      },
    };

    const retryRes = await runAgentPipeline(db, {
      runtime: retryRt,
      learningPolicies: [{ pluginId: 'test-priv', adapter: retryPolicy }],
      projectKey: projX.projectKey,
      repoRoot: repoX,
      inboxEventId: evRetry.id,
      enableForensic: false,
      enableReview: true,
      autoCommit: 'never',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });
    expect(observedWrongRepoInputs[0]).toEqual({
      detected: false,
      suggestedProjectKey: null,
      reason: '',
    });
    expect(reviewCalledOnX).toBe(false);
    expect(retryRes.status).toBe('rerouted');
    expect(retryRes.reroutedTo?.projectKey).toBe(projY.projectKey);
    // Inbox event re-opened to `pending` by newer messages MUST stay `pending` (not clobbered back to `processed`)!
    expect(getInboxEvent(db, evRetry.id)?.handlingStatus).toBe('pending');
    expect(getInboxEvent(db, evRetry.id)?.dispatchedSessionId).toBe('retry-wr-b');

    // Prose-inferred plugin reroute without evidenceVerified=true does NOT 1-shot promote to project_mapping
    const prosePolicy: LearningPolicyAdapter = {
      id: 'prose-only-policy',
      evaluateExecution(_ctx, input) {
        if (input.wrongRepository === null && input.projectKey === projX.projectKey) {
          return {
            ruleId: 'prose-fallback',
            healAction: {
              kind: 'reroute_project',
              targetProjectKey: projY.projectKey,
              reason: 'Heuristic prose guess with more than twelve characters.',
              autoRedispatch: false,
              evidenceVerified: false,
            },
            reason: 'Heuristic guess',
          };
        }
        return null;
      },
    };
    const db2 = openDb(join(tempDir, 'prose-check.db'));
    try {
      const px2 = addProjectByRemote(db2, 'https://github.com/acme/ping-x.git');
      const py2 = addProjectByRemote(db2, 'https://github.com/acme/ping-y.git');
      registerCheckout(db2, px2.id, repoX);
      registerCheckout(db2, py2.id, repoY);
      const omitRt: AgentRuntimePlugin = {
        ...pingPongRt,
        id: 'mock-omit-wr',
        async executeStage<T>() {
          return {
            externalSessionId: 'omit-1',
            structured: {
              summary: 'Heuristic prose mention',
              rootCauseMechanism: '',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
            } as unknown as T,
            rawLastMessage: 'Heuristic prose mention',
            usage: { promptTokens: 20, completionTokens: 10, cachedTokens: 0, estimated: false },
          };
        },
      };
      const omitRes = await runAgentPipeline(db2, {
        runtime: omitRt,
        learningPolicies: [{ pluginId: 'p1', adapter: prosePolicy }],
        projectKey: px2.projectKey,
        repoRoot: repoX,
        enableForensic: false,
        enableReview: false,
        navmarkHome: navHome,
        homeDir: agentHome,
        triggerEvolution: false,
      });
      expect(omitRes.status).toBe('wrong_repo');
      expect(listTuningNotes(db2, { category: 'project_mapping' })).toHaveLength(0);
    } finally {
      db2.close();
    }
  });

  it('excludes dismissed policies from negative-sample prompts, preserves human answers, allows multi-rule consolidation, bridges board/experience modules, and keeps wrong_repo on external sync', async () => {
    // 1. Preserve human user_answer & filter dismissed policy samples from negativeSamplesPromptBlock
    const c1 = recordWrongRepoCorrection(db, {
      fromProjectKey: 'github.com/acme/old-a',
      toProjectKey: 'github.com/acme/new-b',
      sourceRef: 'reroute:hum-1',
      title: 'Case 1',
      reason: 'Confirmed code lives in acme/new-b rather than acme/old-a.',
      evidenceVerified: true,
    });
    expect(c1.consolidatedNoteId).toBeTruthy();

    answerTuningNote(db, c1.consolidatedNoteId!, 'Human-curated routing boundary: only WebView issues go to new-b.');
    recordWrongRepoCorrection(db, {
      fromProjectKey: 'github.com/acme/old-a',
      toProjectKey: 'github.com/acme/new-b',
      sourceRef: 'reroute:hum-2',
      title: 'Case 2',
      reason: 'Second confirmed misroute from old-a to new-b.',
      evidenceVerified: true,
    });
    const afterSecond = listTuningNotes(db, { status: 'answered' }).find(
      (n) => n.id === c1.consolidatedNoteId,
    );
    expect(afterSecond?.userAnswer).toBe(
      'Human-curated routing boundary: only WebView issues go to new-b.',
    );
    expect(afterSecond?.contextText).toContain('Case 2');

    // Dismissing the policy hides BOTH the policy AND its linked samples from AI prompts
    updateTuningNote(db, c1.consolidatedNoteId!, { status: 'dismissed', injectToAi: false });
    expect(activeTuningPoliciesPromptBlock(db, 'inbox')).toBe('');
    expect(negativeSamplesPromptBlock(db, 'inbox')).toBe('');

    // 2. Multi-plugin / multi-rule consolidation: two overlapping rules BOTH consolidate the same samples
    recordImplicitNegativeSample(db, {
      module: 'agent_execution',
      projectKey: 'github.com/acme/app',
      sourceKind: 'review_block',
      sourceRef: 'rev:overlap:1',
      targetKind: 'item',
      targetId: 'BUG-1',
      aiWrongAction: 'Initial patch blocked by adversarial review',
      humanRightAction: 'Revert stray submodule pointer',
      counterExample: 'Review block: stray submodule pointer drift #1',
    });
    recordImplicitNegativeSample(db, {
      module: 'agent_execution',
      projectKey: 'github.com/acme/app',
      sourceKind: 'review_block',
      sourceRef: 'rev:overlap:2',
      targetKind: 'item',
      targetId: 'BUG-2',
      aiWrongAction: 'Initial patch blocked by adversarial review',
      humanRightAction: 'Revert stray submodule pointer',
      counterExample: 'Review block: stray submodule pointer drift #2',
    });
    const touched = consolidatePluginLearningRules(db, [
      {
        pluginId: 'plugin-a',
        adapterId: 'adapter-a',
        rule: {
          id: 'submodule-rule',
          module: 'agent_execution',
          sourceKinds: ['review_block'],
          matchPattern: /submodule/i,
          minClusterSize: 1,
          targetCategory: 'prompt_hint',
          targetModule: 'agent_execution',
        },
      },
      {
        pluginId: 'plugin-b',
        adapterId: 'adapter-b',
        rule: {
          id: 'all-review-blocks',
          module: 'agent_execution',
          sourceKinds: ['review_block'],
          minClusterSize: 2,
          targetCategory: 'prompt_hint',
          targetModule: 'agent_execution',
        },
      },
    ]);
    expect(touched).toBe(2);
    const execNotes = listTuningNotes(db, { module: 'agent_execution' });
    expect(execNotes.some((n) => n.question.includes('plugin-a/adapter-a:submodule-rule'))).toBe(true);
    expect(execNotes.some((n) => n.question.includes('plugin-b/adapter-b:all-review-blocks'))).toBe(true);

    // 3. SDK `board` targetModule is visible when boardIntelligence queries `board_lifecycle`
    upsertLearnedTuningPolicy(db, {
      slug: 'plugin_demo_board_rule',
      category: 'lifecycle_rule',
      module: 'board',
      priority: 'high',
      title: 'Board status rule from SDK targetModule=board',
      contextText: 'board context',
      policyAnswer: 'Never auto-close bugs without QA signoff.',
    });
    expect(activeTuningPoliciesPromptBlock(db, 'board_lifecycle')).toContain(
      'Never auto-close bugs without QA signoff.',
    );

    // 4. `experience` plugin guidance is injected into `synthesizeCandidateRules`
    const projExp = addProjectByRemote(db, 'https://github.com/acme/exp-repo.git');
    const eb1 = createItem(db, { kind: 'bug', title: 'Thread crash 1', projects: [projExp.projectKey] }).item;
    const eb2 = createItem(db, { kind: 'bug', title: 'Thread crash 2', projects: [projExp.projectKey] }).item;
    createRootCause(db, {
      bugItemId: eb1.id,
      category: 'concurrency',
      mechanism: 'UI mutated on background thread',
      avoidance: 'Dispatch to main thread',
    });
    createRootCause(db, {
      bugItemId: eb2.id,
      category: 'concurrency',
      mechanism: 'State callback ran off main thread',
      avoidance: 'Assert main looper',
    });
    let capturedExpPrompt = '';
    await synthesizeCandidateRules(db, {
      projectKey: projExp.projectKey,
      resolvePluginGuidance: async (pk) => `Custom Experience Guide for ${pk}: enforce thread checks.`,
      transport: async (req) => {
        capturedExpPrompt = req.messages.find((m) => m.role === 'user')?.content ?? '';
        return { model: 'mock', text: JSON.stringify({ rules: [] }) };
      },
    });
    expect(capturedExpPrompt).toContain(
      `Custom Experience Guide for ${projExp.projectKey}: enforce thread checks.`,
    );

    // 5. External runtime sync preserves settled `wrong_repo` status
    upsertAgentSession(db, {
      sessionId: 'ext-wr-1',
      runtimePlugin: 'kettu',
      origin: 'navmark_auto',
      projectKey: projExp.projectKey,
      cwd: tempDir,
      status: 'wrong_repo',
      settled: true,
    });
    const mockCtx: PluginContext = {
      pluginId: 'kettu',
      navmarkHome: navHome,
      kv: { get: () => null, set: () => {}, delete: () => {}, list: () => [] },
      audit: { recordStep: () => ({ id: 1 }), hasStepForTarget: () => false },
      llm: { enabled: false, async complete() { throw new Error('disabled'); } },
      inbox: { queryRecentSignals: () => [], getCursor: () => null, setCursor: () => {} },
      git: { collectProjectSignals: async () => [] },
    };
    const syncCtx = createUnifiedExternalSessionSync(db, mockCtx, { runtimeId: 'kettu' });
    syncCtx.upsertExternalSession({
      sessionId: 'ext-wr-1',
      title: 'Wrong repo session',
      cwd: tempDir,
      status: 'idle',
      settled: true,
    });
    expect(getAgentSession(db, 'ext-wr-1')?.status).toBe('wrong_repo');
    expect(getAgentSession(db, 'ext-wr-1')?.settled).toBe(true);
  });

  it('settles timeout fallback queued session Q, rebinds Q -> A -> B, isolates pendingReroute/disputed samples, and protects human-applied tuning answers', async () => {
    const repoA = join(tempDir, 'repos', 'timeout-a');
    const repoB = join(tempDir, 'repos', 'timeout-b');
    initGitRepo(repoA, 'https://github.com/acme/timeout-a.git', { 'src/a.ts': 'export const a = 1;\n' });
    initGitRepo(repoB, 'https://github.com/acme/timeout-b.git', { 'src/b.ts': 'export const b = 1;\n' });

    const projA = addProjectByRemote(db, 'https://github.com/acme/timeout-a.git');
    const projB = addProjectByRemote(db, 'https://github.com/acme/timeout-b.git');
    registerCheckout(db, projA.id, repoA);
    registerCheckout(db, projB.id, repoB);

    ingestInboxBatch(db, 'webhook', {
      events: [
        {
          externalEventId: 'evt-timeout-1',
          channelId: 'chan-t',
          channelType: 'group_chat',
          channelName: 'TimeoutRoom',
          sender: 'qa',
          title: 'Timeout fallback reroute test',
          kind: 'bug',
          firstTsMs: 1_000,
          lastTsMs: 2_000,
          inputFingerprint: 'fp-timeout-1',
          payload: { description: 'slow startup' },
        },
      ],
    });
    const ev = db
      .prepare<{ id: string }>("SELECT id FROM inbox_event WHERE external_event_id = 'evt-timeout-1'")
      .get()!;
    const bug = createItem(db, {
      kind: 'bug',
      title: 'Timeout fallback reroute test',
      projects: [projA.projectKey],
      actor: 'ai',
    }).item;

    let releaseStartA!: () => void;
    const startAGate = new Promise<void>((r) => {
      releaseStartA = r;
    });
    let sessionBRunningResolve!: () => void;
    const sessionBRunning = new Promise<void>((r) => {
      sessionBRunningResolve = r;
    });
    let releaseB!: () => void;
    const finishBGate = new Promise<void>((r) => {
      releaseB = r;
    });

    const slowRt: AgentRuntimePlugin = {
      id: 'mock-slow-start',
      displayName: 'Mock Slow Start',
      capabilities: {
        structuredOutput: 'cli_json_schema',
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
      async executeStage<T>(req: StageExecutionRequest) {
        if (req.projectKey === projA.projectKey) {
          await startAGate;
          req.onStreamEvent?.({
            kind: 'status',
            text: 'Started mock-slow-start session slow-sess-a',
            timestamp: '2026-12-21T00:00:00.000Z',
          });
          return {
            externalSessionId: 'slow-sess-a',
            structured: {
              summary: 'Wrong repo: belongs to timeout-b',
              rootCauseMechanism: 'wrong repo',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
              wrongRepository: {
                detected: true,
                suggestedProjectKey: projB.projectKey,
                reason: 'Confirmed file lives in acme/timeout-b rather than acme/timeout-a.',
              },
            } as unknown as T,
            rawLastMessage: 'wrong repo',
            usage: { promptTokens: 40, completionTokens: 15, cachedTokens: 0, estimated: false },
          };
        }
        req.onStreamEvent?.({
          kind: 'status',
          text: 'Started mock-slow-start session slow-sess-b',
          timestamp: '2026-12-21T00:00:01.000Z',
        });
        sessionBRunningResolve();
        await finishBGate;
        return {
          externalSessionId: 'slow-sess-b',
          structured: {
            summary: 'Ping-pong: actually belongs to timeout-a',
            rootCauseMechanism: 'ping-pong',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
            wrongRepository: {
              detected: true,
              suggestedProjectKey: projA.projectKey,
              reason: 'Confirmed file actually lives in acme/timeout-a rather than acme/timeout-b.',
            },
          } as unknown as T,
          rawLastMessage: 'ping-pong',
          usage: { promptTokens: 40, completionTokens: 15, cachedTokens: 0, estimated: false },
        };
      },
    };

    // 1. Timeout returns fallback queued session Q
    const launched = await startManagedRuntimeSession(db, {
      runtime: slowRt,
      projectKey: projA.projectKey,
      cwd: repoA,
      itemId: bug.id,
      inboxEventId: ev.id,
      inboxEventRef: ev.id,
      origin: 'navmark_auto',
      title: bug.title,
      enableForensic: false,
      enableReview: false,
      startTimeoutMs: 25,
    });
    const qSid = launched.session.sessionId;
    expect(launched.session.status).toBe('queued');
    expect(launched.session.settled).toBe(false);

    // Caller binds inbox_event to Q
    updateInboxEventStatus(db, ev.id, {
      handlingStatus: 'processed',
      handlingSource: 'ai',
      dispatchedSessionId: qSid,
    });

    // Release A -> A starts (superseding Q and rebinding Q -> A), detects wrong repo, starts B (rebinding A -> B)
    releaseStartA();
    await sessionBRunning;

    expect(getAgentSession(db, qSid)?.status).toBe('superseded');
    expect(getAgentSession(db, qSid)?.settled).toBe(true);
    expect(getInboxEvent(db, ev.id)?.dispatchedSessionId).toBe('slow-sess-b');

    // 2. While B is still running, A's sample is `pendingReroute=true`:
    // global consolidation MUST NOT prematurely promote A->B, and prompt injection MUST NOT expose it!
    consolidateWrongRepoPolicies(db);
    expect(listTuningNotes(db, { category: 'project_mapping' })).toHaveLength(0);
    expect(negativeSamplesPromptBlock(db, 'inbox')).toBe('');

    // Release B -> B reports ping-pong `wrong_repo` -> both samples marked `disputed=true`
    releaseB();
    await new Promise((r) => setTimeout(r, 80));

    consolidateWrongRepoPolicies(db);
    expect(listTuningNotes(db, { category: 'project_mapping' })).toHaveLength(0);
    // Neither disputed sample may leak into Negative Samples prompt block!
    expect(negativeSamplesPromptBlock(db, 'inbox')).toBe('');
    // Both samples still exist in raw audit listing
    expect(listNegativeSamples(db, { module: 'inbox' })).toHaveLength(2);

    // 3. Startup failure after timeout MUST settle Q as `failed` so future dispatches are NOT blocked
    const bugFail = createItem(db, {
      kind: 'bug',
      title: 'Timeout then fail before start',
      projects: [projA.projectKey],
      actor: 'ai',
    }).item;
    let releaseFail!: () => void;
    const failGate = new Promise<void>((r) => {
      releaseFail = r;
    });
    const failRt: AgentRuntimePlugin = {
      ...slowRt,
      id: 'mock-timeout-fail',
      async executeStage() {
        await failGate;
        throw new Error('Runtime died before starting session');
      },
    };
    const launchedFail = await startManagedRuntimeSession(db, {
      runtime: failRt,
      projectKey: projA.projectKey,
      cwd: repoA,
      itemId: bugFail.id,
      origin: 'navmark_auto',
      title: bugFail.title,
      enableForensic: false,
      enableReview: false,
      startTimeoutMs: 25,
    });
    expect(launchedFail.session.status).toBe('queued');
    releaseFail();
    await new Promise((r) => setTimeout(r, 80));
    expect(getAgentSession(db, launchedFail.session.sessionId)?.status).toBe('failed');
    expect(getAgentSession(db, launchedFail.session.sessionId)?.settled).toBe(true);

    // 4. Web UI "Apply" (`answerTuningNote` with `status: 'applied'`) MUST NOT be overwritten on next consolidation
    const cApplied = recordWrongRepoCorrection(db, {
      fromProjectKey: 'github.com/acme/ui-a',
      toProjectKey: 'github.com/acme/ui-b',
      sourceRef: 'reroute:ui-applied-1',
      title: 'UI Apply Case 1',
      reason: 'Confirmed code belongs to acme/ui-b rather than acme/ui-a.',
      evidenceVerified: true,
    });
    expect(cApplied.consolidatedNoteId).toBeTruthy();
    answerTuningNote(db, cApplied.consolidatedNoteId!, 'Human-applied Web UI routing policy.', {
      status: 'applied',
      injectToAi: true,
    });
    recordWrongRepoCorrection(db, {
      fromProjectKey: 'github.com/acme/ui-a',
      toProjectKey: 'github.com/acme/ui-b',
      sourceRef: 'reroute:ui-applied-2',
      title: 'UI Apply Case 2',
      reason: 'Second confirmed misroute from ui-a to ui-b.',
      evidenceVerified: true,
    });
    const uiAppliedNote = listTuningNotes(db, { status: 'applied' }).find(
      (n) => n.id === cApplied.consolidatedNoteId,
    );
    expect(uiAppliedNote?.userAnswer).toBe('Human-applied Web UI routing policy.');
    expect(uiAppliedNote?.contextText).toContain('UI Apply Case 2');

    // Same guarantee for plugin-learned policies edited via UI Apply (`status: 'applied'`)
    const pluginUpsert = upsertLearnedTuningPolicy(db, {
      slug: 'plugin_demo_ui_applied',
      category: 'prompt_hint',
      module: 'agent_execution',
      priority: 'high',
      title: 'Auto plugin title',
      contextText: 'Evidence v1',
      policyAnswer: 'Auto plugin answer v1',
    });
    answerTuningNote(db, pluginUpsert.noteId, 'Human-edited plugin guardrail via Apply button.', {
      status: 'applied',
      injectToAi: true,
    });
    upsertLearnedTuningPolicy(db, {
      slug: 'plugin_demo_ui_applied',
      category: 'prompt_hint',
      module: 'agent_execution',
      priority: 'high',
      title: 'Auto plugin title v2',
      contextText: 'Evidence v2',
      policyAnswer: 'Auto plugin answer v2 (must not overwrite)',
    });
    const pluginNoteAfter = listTuningNotes(db, { status: 'applied' }).find(
      (n) => n.id === pluginUpsert.noteId,
    );
    expect(pluginNoteAfter?.userAnswer).toBe('Human-edited plugin guardrail via Apply button.');
    expect(pluginNoteAfter?.contextText).toBe('Evidence v2');

    // 5. Stopped timeout fallback Q MUST NOT rebind inbox_event and stops late session A
    ingestInboxBatch(db, 'webhook', {
      events: [
        {
          externalEventId: 'evt-stopped-q',
          channelId: 'chan-sq',
          channelType: 'group_chat',
          channelName: 'StopRoom',
          sender: 'qa',
          title: 'Stopped queued fallback test',
          kind: 'bug',
          firstTsMs: 1_000,
          lastTsMs: 2_000,
          inputFingerprint: 'fp-stopped-q',
          payload: { description: 'stop test' },
        },
      ],
    });
    const evStopped = db
      .prepare<{ id: string }>("SELECT id FROM inbox_event WHERE external_event_id = 'evt-stopped-q'")
      .get()!;
    let releaseLateA!: () => void;
    const lateAGate = new Promise<void>((r) => {
      releaseLateA = r;
    });
    const stoppedSessionIds: string[] = [];
    const lateStopRt: AgentRuntimePlugin = {
      ...slowRt,
      id: 'mock-late-stop',
      async stopSession(sid) {
        stoppedSessionIds.push(sid);
      },
      async executeStage<T>(req: StageExecutionRequest) {
        await lateAGate;
        req.onStreamEvent?.({
          kind: 'status',
          text: 'Started mock-late-stop session late-sess-a',
          timestamp: '2026-12-21T00:00:00.000Z',
        });
        return {
          externalSessionId: 'late-sess-a',
          structured: {
            summary: 'Late session finished',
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
    const stoppedLaunch = await startManagedRuntimeSession(db, {
      runtime: lateStopRt,
      projectKey: projA.projectKey,
      cwd: repoA,
      inboxEventId: evStopped.id,
      inboxEventRef: evStopped.id,
      origin: 'navmark_auto',
      title: 'Stopped Q test',
      enableForensic: false,
      enableReview: false,
      startTimeoutMs: 25,
    });
    const stoppedQSid = stoppedLaunch.session.sessionId;
    updateInboxEventStatus(db, evStopped.id, {
      handlingStatus: 'processed',
      handlingSource: 'ai',
      dispatchedSessionId: stoppedQSid,
    });
    // Simulate user clicking Stop on Q before A returns
    updateAgentSessionStatus(db, stoppedQSid, { status: 'stopped', settled: true });
    releaseLateA();
    await new Promise((r) => setTimeout(r, 80));
    expect(getInboxEvent(db, evStopped.id)?.dispatchedSessionId).toBe(stoppedQSid);
    expect(stoppedSessionIds).toContain('late-sess-a');

    // 6. Target repo budget `circuit_broken` MUST NOT confirm A's pendingReroute sample
    const dbBudget = openDb(join(tempDir, 'budget-reroute.db'));
    try {
      const bpA = addProjectByRemote(dbBudget, 'https://github.com/acme/budget-a.git');
      const bpB = addProjectByRemote(dbBudget, 'https://github.com/acme/budget-b.git');
      registerCheckout(dbBudget, bpA.id, repoA);
      registerCheckout(dbBudget, bpB.id, repoB);
      setDailyAgentTokenLimit(dbBudget, 500);
      const budgetRt: AgentRuntimePlugin = {
        ...slowRt,
        id: 'mock-budget-rt',
        async executeStage<T>() {
          return {
            externalSessionId: 'budget-sess-a',
            structured: {
              summary: 'Wrong repo, belongs to budget-b',
              rootCauseMechanism: 'wrong repo',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
              wrongRepository: {
                detected: true,
                suggestedProjectKey: bpB.projectKey,
                reason: 'Confirmed code belongs to acme/budget-b rather than acme/budget-a.',
              },
            } as unknown as T,
            rawLastMessage: 'wrong repo',
            usage: { promptTokens: 400, completionTokens: 200, cachedTokens: 0, estimated: false },
          };
        },
      };
      const budgetRes = await runAgentPipeline(dbBudget, {
        runtime: budgetRt,
        projectKey: bpA.projectKey,
        repoRoot: repoA,
        origin: 'navmark_auto',
        enableForensic: false,
        enableReview: false,
        navmarkHome: navHome,
        homeDir: agentHome,
        triggerEvolution: false,
      });
      expect(budgetRes.status).toBe('rerouted');
      expect(budgetRes.reroutedTo?.status).toBe('circuit_broken');
      // B never ran -> A's sample stays unconfirmed and produces ZERO project_mapping policies
      consolidateWrongRepoPolicies(dbBudget);
      expect(listTuningNotes(dbBudget, { category: 'project_mapping' })).toHaveLength(0);
      expect(negativeSamplesPromptBlock(dbBudget, 'inbox')).toBe('');
    } finally {
      dbBudget.close();
    }
  });

  it('reconciles orphaned pendingReroute samples when outer reroute dies mid-flight and target session settles later', async () => {
    const repoA = join(tempDir, 'reconcile-a');
    const repoB = join(tempDir, 'reconcile-b');
    initGitRepo(repoA, 'https://github.com/acme/pc-shell.git', { 'README.md': 'pc\n' });
    initGitRepo(repoB, 'https://github.com/acme/classroom-renderer.git', { 'README.md': 'cls\n' });

    const projA = addProjectByRemote(db, 'https://github.com/acme/pc-shell.git');
    const projB = addProjectByRemote(db, 'https://github.com/acme/classroom-renderer.git');
    registerCheckout(db, projA.id, repoA);
    registerCheckout(db, projB.id, repoB);

    const bug = createItem(db, {
      kind: 'bug',
      title: 'SimplePPT embedded video pause blocked by bottom toolbar',
      projects: [projA.projectKey],
      actor: 'ai',
    }).item;

    // Simulate outer reroute pipeline launching target session B, then crashing on transient MCP disconnect
    const crashRt: AgentRuntimePlugin = {
      id: 'mock-reroute-crash',
      displayName: 'Mock Reroute Crash',
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: false,
        enforcesReadOnlySandbox: false,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: true,
        managesOwnWorktree: true,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>(req: StageExecutionRequest) {
        if (req.projectKey === projA.projectKey) {
          return {
            externalSessionId: 'orphan-sess-a',
            structured: {
              summary: 'Root cause is in classroom-renderer, zero edits in pc-shell',
              rootCauseMechanism: 'SimplePPT renderer toolbar overlaps pause control',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
              wrongRepository: {
                detected: true,
                suggestedProjectKey: projB.projectKey,
                reason: 'Confirmed SimplePPT video renderer lives in acme/classroom-renderer',
              },
            } as unknown as T,
            rawLastMessage: 'wrong repo',
            usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, estimated: false },
          };
        }
        // Target session B starts in external runtime, then MCP connection drops mid-turn
        upsertAgentSession(db, {
          sessionId: 'orphan-sess-b',
          sessionRole: 'main',
          runtimePlugin: 'mock-reroute-crash',
          origin: 'navmark_auto',
          projectKey: projB.projectKey,
          cwd: repoB,
          itemId: bug.id,
          title: bug.title,
          status: 'running',
          settled: false,
        });
        req.onStreamEvent?.({
          kind: 'status',
          text: 'Started mock-reroute-crash session orphan-sess-b',
          timestamp: new Date().toISOString(),
        });
        throw new Error('Lost connection to local MCP endpoint');
      },
    };

    await expect(
      runAgentPipeline(db, {
        runtime: crashRt,
        projectKey: projA.projectKey,
        repoRoot: repoA,
        itemId: bug.id,
        origin: 'navmark_auto',
        enableForensic: false,
        enableReview: false,
        navmarkHome: navHome,
        homeDir: agentHome,
        triggerEvolution: false,
      }),
    ).rejects.toThrow(/Lost connection to local MCP endpoint/);

    // Verify `reroutedSessionId` was persisted on the pending sample before the crash
    const pendingSample = listNegativeSamples(db, { module: 'inbox' }).find(
      (s) => s.targetId === bug.id,
    );
    expect(pendingSample?.contextSnapshot.pendingReroute).toBe(true);
    expect(pendingSample?.contextSnapshot.reroutedSessionId).toBe('orphan-sess-b');

    // While B is still running (settled=0), sample remains pending and invisible to prompt/policy
    expect(reconcilePendingWrongRepoSamples(db)).toEqual({ confirmed: 0, disputed: 0 });
    expect(negativeSamplesPromptBlock(db, 'inbox')).toBe('');
    expect(listTuningNotes(db, { category: 'project_mapping' })).toHaveLength(0);

    // Once B finishes and settles as `idle`, patrol reconciles and promotes the verified routing rule
    updateAgentSessionStatus(db, 'orphan-sess-b', { status: 'idle', settled: true });
    const patrol = await runSelfHealPatrol(db, { trigger: 'manual' });
    expect(patrol.issues.some((i) => i.code === 'pending_reroute_reconciled')).toBe(true);
    expect(negativeSamplesPromptBlock(db, 'inbox')).toContain('classroom-renderer');
    expect(listTuningNotes(db, { category: 'project_mapping' })).toHaveLength(1);

    // Legacy sample without `reroutedSessionId` in snapshot: falls back to itemId + toProjectKey
    const legacyBug = createItem(db, {
      kind: 'bug',
      title: 'Legacy orphaned reroute sample',
      projects: [projB.projectKey],
      actor: 'ai',
    }).item;
    const legacyCorr = recordWrongRepoCorrection(db, {
      fromProjectKey: 'github.com/acme/legacy-a',
      toProjectKey: projB.projectKey,
      sourceRef: 'reroute:legacy-sess-a',
      itemId: legacyBug.id,
      title: legacyBug.title,
      reason: 'Target code lives in classroom-renderer',
      evidenceVerified: false,
      pendingReroute: true,
      skipConsolidate: true,
    });
    // Failed target session MUST NOT confirm pending sample
    upsertAgentSession(db, {
      sessionId: 'legacy-sess-b-failed',
      sessionRole: 'main',
      runtimePlugin: 'kettu',
      origin: 'navmark_auto',
      projectKey: projB.projectKey,
      cwd: repoB,
      itemId: legacyBug.id,
      title: legacyBug.title,
      status: 'failed',
      settled: true,
    });
    expect(reconcilePendingWrongRepoSamples(db)).toEqual({ confirmed: 0, disputed: 0 });

    // Ping-pong target session settled as `wrong_repo` MUST mark sample disputed
    upsertAgentSession(db, {
      sessionId: 'legacy-sess-b-pingpong',
      sessionRole: 'main',
      runtimePlugin: 'kettu',
      origin: 'navmark_auto',
      projectKey: projB.projectKey,
      cwd: repoB,
      itemId: legacyBug.id,
      title: legacyBug.title,
      status: 'wrong_repo',
      settled: true,
    });
    expect(reconcilePendingWrongRepoSamples(db)).toEqual({ confirmed: 0, disputed: 1 });
    const updatedLegacy = listNegativeSamples(db, { module: 'inbox' }).find(
      (s) => s.id === legacyCorr.sample.id,
    );
    expect(updatedLegacy?.contextSnapshot.disputed).toBe(true);
    expect(updatedLegacy?.contextSnapshot.pendingReroute).toBe(false);
  });

  it('auto-removes empty external worktree on wrong_repo exit while preserving dirty or committed worktrees', async () => {
    const repoA = join(tempDir, 'wt-clean-a');
    const repoB = join(tempDir, 'wt-clean-b');
    initGitRepo(repoA, 'https://github.com/acme/wt-wrong.git', { 'README.md': 'a\n' });
    initGitRepo(repoB, 'https://github.com/acme/wt-right.git', { 'README.md': 'b\n' });

    const projA = addProjectByRemote(db, 'https://github.com/acme/wt-wrong.git');
    const projB = addProjectByRemote(db, 'https://github.com/acme/wt-right.git');
    registerCheckout(db, projA.id, repoA);
    registerCheckout(db, projB.id, repoB);

    const extWtPath = join(tempDir, 'wt-clean-a-kettu-mission-bug-163');
    const extBranch = 'kettu/mission-bug-163-empty';
    const addWt = spawnSync('git', ['worktree', 'add', '-b', extBranch, extWtPath, 'HEAD'], {
      cwd: repoA,
      encoding: 'utf8',
    });
    expect(addWt.status).toBe(0);
    expect(existsSync(extWtPath)).toBe(true);

    const extRt: AgentRuntimePlugin = {
      id: 'mock-ext-wt-rt',
      displayName: 'Mock External Worktree Runtime',
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: false,
        enforcesReadOnlySandbox: false,
        openDesktopApp: false,
        archiveQuotaRelease: false,
        subSessionRoles: false,
        externalSessionSync: true,
        managesOwnWorktree: true,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>(req: StageExecutionRequest) {
        if (req.projectKey === projA.projectKey) {
          return {
            externalSessionId: 'ext-wt-sess-a',
            worktreePathOverride: extWtPath,
            structured: {
              summary: 'Wrong repo, belongs to wt-right',
              rootCauseMechanism: 'Code lives in wt-right',
              touchedFiles: [],
              openedRuleIds: [],
              detours: [],
              wrongRepository: {
                detected: true,
                suggestedProjectKey: projB.projectKey,
                reason: 'Confirmed code belongs to acme/wt-right rather than acme/wt-wrong.',
              },
            } as unknown as T,
            rawLastMessage: 'wrong repo',
            usage: { promptTokens: 40, completionTokens: 20, cachedTokens: 0, estimated: false },
          };
        }
        return {
          externalSessionId: 'ext-wt-sess-b',
          structured: {
            summary: 'Fixed in wt-right',
            rootCauseMechanism: 'Applied fix in wt-right',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
          } as unknown as T,
          rawLastMessage: 'fixed',
          usage: { promptTokens: 40, completionTokens: 20, cachedTokens: 0, estimated: false },
        };
      },
    };

    const res = await runAgentPipeline(db, {
      runtime: extRt,
      projectKey: projA.projectKey,
      repoRoot: repoA,
      origin: 'navmark_auto',
      enableForensic: false,
      enableReview: false,
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });
    expect(res.status).toBe('rerouted');
    expect(existsSync(extWtPath)).toBe(false);
    const branchCheck = spawnSync('git', ['rev-parse', '--verify', `refs/heads/${extBranch}`], {
      cwd: repoA,
      encoding: 'utf8',
    });
    expect(branchCheck.status).not.toBe(0);

    // Safety guard: dirty worktree and worktree with an extra commit MUST NOT be removed
    const baseHead = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoA,
      encoding: 'utf8',
    }).stdout.trim();

    const dirtyWtPath = join(tempDir, 'wt-dirty-keep');
    expect(
      spawnSync('git', ['worktree', 'add', '-b', 'kettu/dirty-keep', dirtyWtPath, 'HEAD'], {
        cwd: repoA,
        encoding: 'utf8',
      }).status,
    ).toBe(0);
    writeFileSync(join(dirtyWtPath, 'untracked.txt'), 'keep me\n', 'utf8');
    const dirtyRes = await cleanupEmptyWrongRepoWorktree(db, {
      repoRoot: repoA,
      worktreePath: dirtyWtPath,
      branch: 'kettu/dirty-keep',
      baseSha: baseHead,
    });
    expect(dirtyRes.cleaned).toBe(false);
    expect(dirtyRes.skippedReason).toBe('dirty_worktree');
    expect(existsSync(dirtyWtPath)).toBe(true);

    const committedWtPath = join(tempDir, 'wt-committed-keep');
    expect(
      spawnSync('git', ['worktree', 'add', '-b', 'kettu/committed-keep', committedWtPath, 'HEAD'], {
        cwd: repoA,
        encoding: 'utf8',
      }).status,
    ).toBe(0);
    writeFileSync(join(committedWtPath, 'extra.txt'), 'committed work\n', 'utf8');
    expect(spawnSync('git', ['add', 'extra.txt'], { cwd: committedWtPath }).status).toBe(0);
    expect(
      spawnSync('git', ['commit', '-m', 'keep commit'], { cwd: committedWtPath }).status,
    ).toBe(0);
    const committedRes = await cleanupEmptyWrongRepoWorktree(db, {
      repoRoot: repoA,
      worktreePath: committedWtPath,
      branch: 'kettu/committed-keep',
      baseSha: baseHead,
    });
    expect(committedRes.cleaned).toBe(false);
    expect(committedRes.skippedReason).toBe('has_unmerged_commits');
    expect(existsSync(committedWtPath)).toBe(true);

    // Primary checkout MUST NEVER be removed
    const primaryRes = await cleanupEmptyWrongRepoWorktree(db, {
      repoRoot: repoA,
      worktreePath: repoA,
      baseSha: baseHead,
    });
    expect(primaryRes.cleaned).toBe(false);
    expect(primaryRes.skippedReason).toBe('primary_checkout');
  });
});
