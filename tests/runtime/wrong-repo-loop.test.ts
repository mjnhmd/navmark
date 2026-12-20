import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrate, openDb, type Db } from '../../src/db/index.js';
import { openSqliteDatabase } from '../../src/db/driver.js';
import {
  activeTuningPoliciesPromptBlock,
  listAutomationSteps,
  listTuningNotes,
  updateTuningNote,
} from '../../src/domain/automationAudit.js';
import {
  buildInboxFeatureSignature,
  isBlockedByNegativeSample,
  listNegativeSamples,
  recordWrongRepoCorrection,
} from '../../src/domain/correctionLoop.js';
import { graphItemDetail } from '../../src/domain/graph.js';
import {
  getInboxEvent,
  ingestInboxBatch,
  triagePendingInboxEvents,
} from '../../src/domain/inbox.js';
import { createItem, reassignItemProject } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { getAgentSession } from '../../src/domain/agentSessions.js';
import {
  runAgentPipeline,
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
});
