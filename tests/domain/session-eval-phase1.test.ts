import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openSqliteDatabase } from '../../src/db/driver.js';
import {
  migrate,
  openDb,
  openHistoryDb,
  PROJECT_ROOT,
  readMeta,
  tableExists,
  type Db,
  type SqliteDriverKind,
} from '../../src/db/index.js';
import { SCHEMA_VERSION } from '../../src/db/schema.js';
import { getAgentSession, listAgentSessions, upsertAgentSession } from '../../src/domain/agentSessions.js';
import { computeEvolutionScorecard } from '../../src/domain/evolutionScorecard.js';
import { captureEvalDiffSnapshot } from '../../src/domain/evalSnapshot.js';
import { distillExperienceBatch, registerDeterministicRule } from '../../src/domain/experienceDistill.js';
import { createUnifiedExternalSessionSync } from '../../src/domain/externalSessionSync.js';
import { graphItemDetail } from '../../src/domain/graph.js';
import { addProjectLink, createItem } from '../../src/domain/items.js';
import {
  addProjectByRemote,
  setProjectTrustedCommands,
  syncFastProjectCache,
} from '../../src/domain/projects.js';
import { recordRuleInjections } from '../../src/domain/ruleAttribution.js';
import { listRules } from '../../src/domain/rules.js';
import {
  commitStagedSessionEval,
  flushReadySessionEvalGates,
  getLatestSessionEval,
  getSessionHarvest,
  ingestSettledSessionTree,
  updateSessionHumanOutcome,
} from '../../src/domain/sessionHarvest.js';
import {
  backfillMemoryVerdictsOnRollback,
  checkRuleCodeRefFreshness,
  collectTouchedMemoriesForSession,
  listSessionMemoryEvals,
  settleSessionMemoryVerdicts,
} from '../../src/domain/sessionMemoryEval.js';
import { captureWorkspaceRunmark, diffWorkspaceRunmark } from '../../src/domain/workspaceRunmark.js';
import { syncHistoryIncremental } from '../../src/history/index.js';
import { drainSpoolEvents, processHookEvent } from '../../src/hooks/index.js';
import { NavmarkMcpServer } from '../../src/mcp/index.js';
import { createPluginContext } from '../../src/plugins/context.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

function initGitRepo(repoDir: string, files: Record<string, string>): void {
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
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/eval-p1.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init']);
}

function registerCheckout(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-18T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoPath), now, now, now);
}

describe('Phase 1: Schema v2 Migration, Zero-LLM L0 Probes, Harvest Staging & True Session-End Gate', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-eval-p1-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  for (const driver of DRIVERS) {
    it(`supports fresh v2 bootstrap, v1->v2 data-preserving upgrade, and idempotent reopen on ${driver}`, () => {
      // 1. Fresh empty DB -> v2
      const freshPath = join(tempDir, `fresh-${driver.replace(':', '-')}.db`);
      const freshDb = openDb(freshPath, { driver });
      try {
        expect(readMeta(freshDb, 'schema_version')).toBe(String(SCHEMA_VERSION));
        expect(tableExists(freshDb, 'session_eval')).toBe(true);
        expect(tableExists(freshDb, 'session_eval_review')).toBe(true);
        expect(tableExists(freshDb, 'session_memory_eval')).toBe(true);
        const viewRow = freshDb
          .prepare<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'latest_session_eval'",
          )
          .get();
        expect(viewRow?.name).toBe('latest_session_eval');
        const kqCols = freshDb.prepare<{ name: string }>('PRAGMA table_info(knowledge_query)').all();
        expect(kqCols.some((c) => c.name === 'session_id')).toBe(true);
        const krCols = freshDb.prepare<{ name: string }>('PRAGMA table_info(knowledge_read)').all();
        expect(krCols.some((c) => c.name === 'session_id')).toBe(true);
        expect(freshDb.pragma('foreign_key_check')).toEqual([]);
      } finally {
        freshDb.close();
      }

      // 2. Existing v1 DB with pre-existing rows -> smooth upgrade to v2
      const v1Path = join(tempDir, `v1-legacy-${driver.replace(':', '-')}.db`);
      const rawV1 = openSqliteDatabase(v1Path, { driver });
      const now = '2026-12-17T10:00:00.000Z';
      rawV1.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1');
        CREATE TABLE item (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 2, version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE agent_session (
          session_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'idle', last_synced_at TEXT NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE knowledge_query (
          id INTEGER PRIMARY KEY, query TEXT NOT NULL, project_key TEXT, hit_count INTEGER NOT NULL,
          empty INTEGER NOT NULL, top_source_id INTEGER, top_topic_id INTEGER, rerank TEXT NOT NULL,
          actor TEXT NOT NULL, duration_ms INTEGER NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE knowledge_read (
          id INTEGER PRIMARY KEY, kind TEXT NOT NULL, subject_id INTEGER NOT NULL,
          actor TEXT NOT NULL, created_at TEXT NOT NULL
        );
        INSERT INTO agent_session VALUES ('s-v1', '/tmp/repo', 'V1 Session', 'idle', '${now}', '${now}', '${now}');
        INSERT INTO knowledge_query (query, project_key, hit_count, empty, rerank, actor, duration_ms, created_at)
        VALUES ('retry queue', 'github.com/acme/repo', 2, 0, 'off', 'mcp', 12, '${now}');
        INSERT INTO knowledge_read (kind, subject_id, actor, created_at) VALUES ('topic', 1, 'web', '${now}');
      `);
      rawV1.close();

      const upgraded = openDb(v1Path, { driver });
      try {
        expect(readMeta(upgraded, 'schema_version')).toBe(String(SCHEMA_VERSION));
        expect(tableExists(upgraded, 'session_eval')).toBe(true);
        expect(tableExists(upgraded, 'session_eval_review')).toBe(true);
        expect(tableExists(upgraded, 'session_memory_eval')).toBe(true);
        expect(tableExists(upgraded, 'metric_event')).toBe(true);
        const preservedQuery = upgraded
          .prepare<{ query: string; session_id: string | null }>('SELECT query, session_id FROM knowledge_query')
          .get();
        expect(preservedQuery?.query).toBe('retry queue');
        expect(preservedQuery?.session_id).toBeNull();
        expect(upgraded.pragma('foreign_key_check')).toEqual([]);
      } finally {
        upgraded.close();
      }

      // 3. Re-opening latest DB & re-running migrate() is 100% idempotent
      const reopened = openDb(v1Path, { driver });
      try {
        migrate(reopened);
        expect(readMeta(reopened, 'schema_version')).toBe(String(SCHEMA_VERSION));
        expect(reopened.pragma('foreign_key_check')).toEqual([]);
      } finally {
        reopened.close();
      }
    });
  }

  it('invalidates same-batch pass-then-edit hook_attested checks, retains investigation sessions, extracts model from transcript_path, and claims fast early edits', async () => {
    const db = openDb(join(navHome, 'navmark.db'));
    try {
      const repoDir = join(tempDir, 'repos', 'eval-p1');
      initGitRepo(repoDir, {
        'src/core.ts': 'export function calc(x: number) { return x + 1; }\n',
        'src/dirty.ts': 'export const userDraft = 1;\n',
      });
      const project = addProjectByRemote(db, 'https://github.com/acme-oss/eval-p1.git');
      registerCheckout(db, project.id, repoDir);
      setProjectTrustedCommands(
        db,
        project.projectKey,
        [{ label: 'Unit Tests', kind: 'test', executable: 'npm', args: ['test'] }],
        { actor: 'human' },
      );
      const item = createItem(db, {
        kind: 'bug',
        title: 'Fix off-by-one in calc',
        actor: 'human',
      }).item;
      addProjectLink(db, item.id, { projectKey: project.projectKey });
      syncFastProjectCache(db, project.projectKey);

      // Synthetic transcript file for model extraction
      const transcriptPath = join(tempDir, 'claude-sess.jsonl');
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }] } })}\n`,
        'utf8',
      );

      // Emit PASS test, THEN EDIT file, THEN Stop ALL in the SAME spool batch (G2 bug scenario!)
      const t0 = Date.parse('2026-12-18T10:00:00.000Z');
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-same-batch',
          cwd: repoDir,
          transcript_path: transcriptPath,
          prompt: `Fix ${item.id} in src/core.ts`,
        }),
        { eventOverride: 'UserPromptSubmit', navmarkHome: navHome, nowMs: t0 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-same-batch',
          cwd: repoDir,
          tool_name: 'Read',
          tool_input: { file_path: join(repoDir, 'src/core.ts') },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 100 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-same-batch',
          cwd: repoDir,
          tool_name: 'Edit',
          tool_input: { file_path: join(repoDir, 'src/core.ts') },
        }),
        { eventOverride: 'PostToolUseFailure', navmarkHome: navHome, nowMs: t0 + 150 },
      );
      // Test passes at t0+200
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-same-batch',
          cwd: repoDir,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
          tool_response: { exit_code: 0, stdout: 'Test Files 1 passed' },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 200 },
      );
      // Edit happens AFTER test pass, BEFORE drainSpoolEvents runs!
      writeFileSync(
        join(repoDir, 'src/core.ts'),
        'export function calc(x: number) { return x + 2; }\n',
        'utf8',
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-same-batch',
          cwd: repoDir,
          tool_name: 'Edit',
          tool_input: { file_path: join(repoDir, 'src/core.ts') },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 300 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-same-batch',
          cwd: repoDir,
          last_assistant_message: 'Done',
        }),
        { eventOverride: 'SessionEnd', navmarkHome: navHome, nowMs: t0 + 400 },
      );

      // Single drain batch processes pass -> edit -> stop together
      await drainSpoolEvents(db, { navmarkHome: navHome });

      // 1. Verification MUST be downgraded to stale despite being in the same drain batch!
      const checks = graphItemDetail(db, item.id).verificationChecks ?? [];
      expect(checks).toHaveLength(1);
      expect(checks[0]?.result).toBe('stale');
      expect(checks[0]?.invalidatedReason).toBe('superseded_by_edit');

      // 2. Model extracted from transcript_path
      const sess = getAgentSession(db, 'sess-same-batch');
      expect(sess?.model).toBe('claude-sonnet-4-5');

      // 3. Per-turn Stop staged candidate in session_harvest.metadata_json, NOT yet written to session_eval!
      const harvest = getSessionHarvest(db, 'sess-same-batch');
      expect(harvest).not.toBeNull();
      const staged = harvest?.metadata?.evalCandidate as {
        verificationTier: string;
        staleAfterPass: boolean;
        signals: { readCalls: number; editCalls: number; editFailures: number; readsBeforeFirstEdit: number };
      };
      expect(staged.verificationTier).toBe('stale');
      expect(staged.staleAfterPass).toBe(true);
      expect(staged.signals.readCalls).toBe(1);
      expect(staged.signals.editCalls).toBe(2); // 1 failure + 1 success
      expect(staged.signals.editFailures).toBe(1);
      expect(staged.signals.readsBeforeFirstEdit).toBe(1);
      expect(getLatestSessionEval(db, 'sess-same-batch')).toBeNull();

      // 4. True Session-End Gate: 20m idle lease commits candidate into `session_eval`
      const committed = flushReadySessionEvalGates(db, {
        idleMinutes: 20,
        nowMs: Date.now() + 25 * 60_000,
      });
      expect(committed.length).toBe(1);
      const evalRec = getLatestSessionEval(db, 'sess-same-batch');
      expect(evalRec).not.toBeNull();
      expect(evalRec?.endReason).toBe('idle_lease');
      expect(evalRec?.verificationTier).toBe('stale');
      expect(evalRec?.modelId).toBe('claude-sonnet-4-5');
      expect(evalRec?.modelFamily).toBe('anthropic');
      expect(evalRec?.editFailures).toBe(1);

      // 5. Read-only investigation session (>= 2 probes, 0 edits) is RETAINED (ephemeral_readonly = 0)
      processHookEvent(
        JSON.stringify({ session_id: 'sess-investigate', cwd: repoDir }),
        { eventOverride: 'SessionStart', navmarkHome: navHome, nowMs: t0 + 1000 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-investigate',
          cwd: repoDir,
          tool_name: 'Read',
          tool_input: { file_path: join(repoDir, 'src/core.ts') },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 1100 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-investigate',
          cwd: repoDir,
          tool_name: 'Grep',
          tool_input: { pattern: 'calc', path: repoDir },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 1200 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-investigate',
          cwd: repoDir,
          last_assistant_message: 'Found root cause in src/core.ts:1',
        }),
        { eventOverride: 'SessionEnd', navmarkHome: navHome, nowMs: t0 + 1300 },
      );
      await drainSpoolEvents(db, { navmarkHome: navHome });

      const invSess = getAgentSession(db, 'sess-investigate');
      expect(invSess?.ephemeralReadonly).toBe(false);
      const invHarvest = getSessionHarvest(db, 'sess-investigate');
      expect(invHarvest).not.toBeNull();
      const invEval = commitStagedSessionEval(db, 'sess-investigate', 'manual');
      expect(invEval?.taskKind).toBe('investigation');
      expect(invEval?.readCalls).toBe(1);
      expect(invEval?.searchCalls).toBe(1);

      // 6. Early edit before 5s-delayed preRunmark (#7):
      //    - Missing sessionStartHeadSha -> cannot claim early edits
      //    - Without explicit preExistingDirtyFiles (standard <50ms hook zero-disk-scan) -> conservatively `unattributable` (exempt from preDirtyViolations)
      //    - With explicit preExistingDirtyFiles -> clean early edit is claimed while pre-existing dirty is `unattributable`
      writeFileSync(join(repoDir, 'src/fastNew.ts'), 'export const fastCreated = 1;\n', 'utf8');
      writeFileSync(join(repoDir, 'src/dirty.ts'), 'export const userDraft = 2;\n', 'utf8');
      const delayedPreRunmark = captureWorkspaceRunmark(repoDir);
      const noShaDiff = diffWorkspaceRunmark(repoDir, delayedPreRunmark, {
        earlyEditedFiles: ['src/fastNew.ts'],
        sessionStartHeadSha: null,
      });
      expect(noShaDiff.sessionDirtyFiles).not.toContain('src/fastNew.ts');

      const conservativeDiff = diffWorkspaceRunmark(repoDir, delayedPreRunmark, {
        earlyEditedFiles: ['src/fastNew.ts', 'src/dirty.ts'],
        sessionStartHeadSha: delayedPreRunmark.headSha,
      });
      expect(conservativeDiff.unattributableFiles).toContain('src/fastNew.ts');
      expect(conservativeDiff.unattributableFiles).toContain('src/dirty.ts');
      expect(conservativeDiff.preDirtyViolations).not.toContain('src/fastNew.ts');
      expect(conservativeDiff.preDirtyViolations).not.toContain('src/dirty.ts');

      const explicitDiff = diffWorkspaceRunmark(repoDir, delayedPreRunmark, {
        earlyEditedFiles: ['src/fastNew.ts', 'src/dirty.ts'],
        sessionStartHeadSha: delayedPreRunmark.headSha,
        preExistingDirtyFiles: ['src/dirty.ts'],
      });
      expect(explicitDiff.sessionDirtyFiles).toContain('src/fastNew.ts');
      expect(explicitDiff.unattributableFiles).not.toContain('src/fastNew.ts');
      expect(explicitDiff.unattributableFiles).toContain('src/dirty.ts');
    } finally {
      db.close();
    }
  });

  it('indexes Gemini/Antigravity JSONL with main-DB agent_session sync, enforces active-only preRunmark on external sync, tracks post-truncation MCP knowledge delivery, and excludes pending from firstPassRate', async () => {
    const db = openDb(join(navHome, 'navmark.db'));
    const historyDb = openHistoryDb(join(navHome, 'history.db'));
    try {
      const repoDir = join(tempDir, 'repos', 'eval-p1');
      initGitRepo(repoDir, {
        'src/service.ts': 'export function runService() { return 42; }\n',
        'docs/arch.md': '# Architecture\n\nService retry and timeout specification.\n',
      });
      const project = addProjectByRemote(db, 'https://github.com/acme-oss/eval-p1.git');
      registerCheckout(db, project.id, repoDir);

      // 1. Gemini/Antigravity JSONL transcript -> history.db + idempotent main-DB agent_session
      const brainLogDir = join(
        agentHome,
        '.gemini',
        'antigravity-cli',
        'brain',
        'conv-gemini-001',
        '.system_generated',
        'logs',
      );
      mkdirSync(brainLogDir, { recursive: true });
      writeFileSync(
        join(brainLogDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            conversationId: 'conv-gemini-001',
            cwd: repoDir,
            model: 'gemini-2.5-pro',
            role: 'user',
            text: 'Inspect runService timeout handling',
            timestamp: '2026-12-18T09:00:00.000Z',
          }),
          JSON.stringify({
            conversationId: 'conv-gemini-001',
            toolName: 'read_file',
            args: { Path: join(repoDir, 'src/service.ts') },
            exitCode: 0,
            timestamp: '2026-12-18T09:00:05.000Z',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const histStats = await syncHistoryIncremental(db, historyDb, { homeDir: agentHome });
      expect(histStats.filesDiscovered).toBeGreaterThanOrEqual(1);
      const geminiSession = getAgentSession(db, 'conv-gemini-001');
      expect(geminiSession).not.toBeNull();
      expect(geminiSession?.runtimePlugin).toBe('gemini-antigravity');
      expect(geminiSession?.model).toBe('gemini-2.5-pro');
      expect(geminiSession?.metadata.snapshotAvailability).toBe('unavailable');

      // Satisfies `session_eval -> agent_session` FK immediately
      const geminiEval = commitStagedSessionEval(db, 'conv-gemini-001', 'manual');
      expect(geminiEval?.modelFamily).toBe('google');
      expect(geminiEval?.signalCoverage.workspaceSnapshot).toBe('unavailable');

      // 2. Unified external sync: active-only preRunmark protection
      writeFileSync(join(repoDir, 'src/service.ts'), 'export function runService() { return 99; }\n', 'utf8');
      const baseCtx = createPluginContext(db, 'ext-runtime', { navmarkHome: navHome, userHome: agentHome });
      const syncCtx = createUnifiedExternalSessionSync(db, baseCtx, {
        runtimeId: 'ext-runtime',
        enforceWorkspaceScope: true,
        userHome: agentHome,
      });

      // Historical archived session seen for the first time -> NO fake preRunmark!
      syncCtx.upsertExternalSession({
        sessionId: 'ext-old-archived',
        cwd: repoDir,
        title: 'Old archived session',
        status: 'archived',
        settled: true,
      });
      const oldArchived = getAgentSession(db, 'ext-old-archived');
      expect(oldArchived?.preRunmark).toBeNull();
      expect(oldArchived?.metadata.snapshotAvailability).toBe('unavailable');

      // Active running session seen for the first time -> auto-captures preRunmark!
      syncCtx.upsertExternalSession({
        sessionId: 'ext-live-running',
        cwd: repoDir,
        title: 'Live running session',
        status: 'running',
        settled: false,
      });
      const liveRunning = getAgentSession(db, 'ext-live-running');
      expect(liveRunning?.preRunmark).not.toBeNull();

      // 3. MCP adopts active hook_passive session without creating duplicate session & records knowledge_read
      upsertAgentSession(db, {
        sessionId: 'hook-active-01',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: project.projectKey,
        cwd: repoDir,
        branch: 'main',
        title: 'Active Hook Session',
        status: 'running',
        settled: false,
      });
      // Seed a topic & source so navmark_context + navmark_drilldown deliver real knowledge
      const now = '2026-12-18T10:00:00.000Z';
      const topicInsert = db
        .prepare(
          `INSERT INTO knowledge_topic (project_id, topic_key, title, summary, verification, created_at, updated_at)
           VALUES (?, 'service-arch', 'Service Timeout Architecture', 'Details about runService retry and timeout handling.', 'verified', ?, ?)`,
        )
        .run(project.id, now, now);
      const topicId = Number(topicInsert.lastInsertRowid);

      const beforeSessionsCount = listAgentSessions(db).length;
      const mcp = new NavmarkMcpServer({
        db,
        historyDb,
        cwd: repoDir,
        navmarkHome: navHome,
        userHome: agentHome,
      });
      mcp.start();

      await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'navmark_context', arguments: { query: 'Service Timeout Architecture' } },
      });
      expect(mcp.windowManager.getActiveWindow()?.sessionId).toBe('hook-active-01');
      expect(listAgentSessions(db).length).toBe(beforeSessionsCount);

      const kqRow = db
        .prepare<{ session_id: string | null; top_topic_id: number | null }>(
          'SELECT session_id, top_topic_id FROM knowledge_query ORDER BY id DESC LIMIT 1',
        )
        .get();
      expect(kqRow?.session_id).toBe('hook-active-01');
      expect(kqRow?.top_topic_id).toBe(topicId);

      await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'navmark_drilldown', arguments: { ref: `topic:${topicId}` } },
      });
      const krRow = db
        .prepare<{ kind: string; subject_id: number; session_id: string | null }>(
          'SELECT kind, subject_id, session_id FROM knowledge_read ORDER BY id DESC LIMIT 1',
        )
        .get();
      expect(krRow).toEqual({ kind: 'topic', subject_id: topicId, session_id: 'hook-active-01' });
      await mcp.close();

      // 4. First-pass rate strictly excludes `pending` from numerator & denominator,
      //    and `ignored_valid` protects valid rules from hurt_count / auto-retire!
      const rule = registerDeterministicRule(db, {
        projectKey: project.projectKey,
        dimension: 'dom',
        title: 'Guard timeout bounds',
        cue: 'service timeout',
        cueGlobs: ['src/service.ts'],
        mechanism: 'Missing timeout guard causes hang',
        action: 'Always pass explicit timeoutMs',
        status: 'active',
      });

      const preRm = captureWorkspaceRunmark(repoDir);
      upsertAgentSession(db, {
        sessionId: 'sess-pending-1',
        runtimePlugin: 'codex',
        origin: 'navmark_manual',
        projectKey: project.projectKey,
        cwd: repoDir,
        title: 'Pending session',
        status: 'idle',
        settled: true,
        preRunmark: preRm,
      });
      recordRuleInjections(db, {
        sessionId: 'sess-pending-1',
        inlineRules: [rule],
        cueScores: { [rule.id]: 4 },
      });
      await ingestSettledSessionTree(db, {
        runtimePlugin: 'codex',
        mainSessionId: 'sess-pending-1',
      });

      // Only pending session exists -> confirmedSessions = 0, firstPassRate = null (NOT fake 100%!)
      const scBefore = computeEvolutionScorecard(db, { windowDays: 7 });
      expect(scBefore.execution.harvestedSessions).toBe(1);
      expect(scBefore.execution.confirmedSessions).toBe(0);
      expect(scBefore.execution.pendingSessions).toBe(1);
      expect(scBefore.execution.firstPassRate).toBeNull();

      // Legacy evaluateSessionRules did NOT preemptively mutate rule counts on harvest
      const ruleAfterHarvest = listRules(db, { status: 'all' }).find((r) => r.id === rule.id);
      expect(ruleAfterHarvest?.helpedCount).toBe(0);
      expect(ruleAfterHarvest?.hurtCount).toBe(0);

      // Mark `ignored_valid` via unified settlement -> rule stays active with hurt_count = 0!
      const eval1 = commitStagedSessionEval(db, 'sess-pending-1', 'manual')!;
      settleSessionMemoryVerdicts(db, {
        evalId: eval1.id,
        sessionId: 'sess-pending-1',
        projectKey: project.projectKey,
        entries: [
          {
            assetKind: 'rule',
            assetId: String(rule.id),
            mountMode: 'inline',
            scopeOverlapped: true,
            modelComplied: false,
            verdict: 'ignored_valid',
            evalSource: 'blind_judge',
            evidence: 'Model ignored valid timeout guardrail rule',
          },
        ],
      });
      const ruleAfterIgnored = listRules(db, { status: 'all' }).find((r) => r.id === rule.id);
      expect(ruleAfterIgnored?.status).toBe('active');
      expect(ruleAfterIgnored?.hurtCount).toBe(0);
      const memRows = listSessionMemoryEvals(db, eval1.id);
      expect(memRows.some((m) => m.assetKind === 'rule' && m.verdict === 'ignored_valid')).toBe(true);

      // Accept outcome -> confirmedSessions = 1, firstPassRate = 1
      await updateSessionHumanOutcome(db, 'sess-pending-1', 'accepted');
      const scAfter = computeEvolutionScorecard(db, { windowDays: 7 });
      expect(scAfter.execution.confirmedSessions).toBe(1);
      expect(scAfter.execution.pendingSessions).toBe(0);
      expect(scAfter.execution.firstPassRate).toBe(1);
    } finally {
      historyDb.close();
      db.close();
    }
  });

  it('enforces regression guards for staging anti-kill (#3), pre-session baseline freshness (#4), multi-epoch memory dedup (#6), cross-session invalidation (#8), non-sticky ephemeral (#9), unavailable snapshot (#10), unified net diff (#13), real memory delivery (#17), idle gate clock (#24), and incremental history sync (#25)', async () => {
    const db = openDb(join(navHome, 'navmark.db'));
    const historyDb = openHistoryDb(join(navHome, 'history.db'));
    try {
      const repoDir = join(tempDir, 'repos', 'eval-p1-reg');
      initGitRepo(repoDir, {
        'src/auth.ts': 'export function verifyToken(t: string) { return t.length > 0; }\n',
        'src/shared.ts': 'export const sharedVersion = 1;\n',
      });
      const project = addProjectByRemote(db, 'https://github.com/acme-oss/eval-p1.git');
      registerCheckout(db, project.id, repoDir);
      setProjectTrustedCommands(
        db,
        project.projectKey,
        [{ label: 'Unit Tests', kind: 'test', executable: 'npm', args: ['test'] }],
        { actor: 'human' },
      );
      syncFastProjectCache(db, project.projectKey);

      const item = createItem(db, {
        kind: 'bug',
        title: 'Harden auth token validation',
        actor: 'human',
      }).item;
      addProjectLink(db, item.id, { projectKey: project.projectKey });

      // #9: ephemeral_readonly is NOT sticky MAX() — explicitly setting false clears it!
      upsertAgentSession(db, {
        sessionId: 'sess-ephem-clear',
        cwd: repoDir,
        projectKey: project.projectKey,
        title: 'Initially casual',
        status: 'running',
        ephemeralReadonly: true,
      });
      expect(getAgentSession(db, 'sess-ephem-clear')?.ephemeralReadonly).toBe(true);
      upsertAgentSession(db, {
        sessionId: 'sess-ephem-clear',
        cwd: repoDir,
        ephemeralReadonly: false,
      });
      expect(getAgentSession(db, 'sess-ephem-clear')?.ephemeralReadonly).toBe(false);

      // #8: Cross-session pass-then-edit invalidation in shared workspace
      const t0 = Date.parse('2026-12-18T11:00:00.000Z');
      processHookEvent(
        JSON.stringify({ session_id: 'sess-peer-pass', cwd: repoDir, prompt: `Verify ${item.id}` }),
        { eventOverride: 'UserPromptSubmit', navmarkHome: navHome, nowMs: t0 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-peer-pass',
          cwd: repoDir,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
          tool_response: { exit_code: 0, stdout: 'Tests passed' },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 100 },
      );
      await drainSpoolEvents(db, { navmarkHome: navHome });
      expect(graphItemDetail(db, item.id).verificationChecks?.[0]?.result).toBe('passed');

      // Peer session B edits a file in the SAME workspace without touching item A
      processHookEvent(
        JSON.stringify({ session_id: 'sess-peer-edit', cwd: repoDir }),
        { eventOverride: 'SessionStart', navmarkHome: navHome, nowMs: t0 + 200 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-peer-edit',
          cwd: repoDir,
          tool_name: 'Edit',
          tool_input: { file_path: join(repoDir, 'src/shared.ts') },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 300 },
      );
      await drainSpoolEvents(db, { navmarkHome: navHome });
      const peerChecks = graphItemDetail(db, item.id).verificationChecks ?? [];
      expect(peerChecks[0]?.result).toBe('stale');
      const peerPassSess = getAgentSession(db, 'sess-peer-pass');
      const peerHookSpool = (peerPassSess?.metadata.hookSpool ?? {}) as {
        staleAfterPass?: boolean;
        verifiedCommandLogs?: Array<{ stale?: boolean }>;
      };
      expect(peerHookSpool.staleAfterPass).toBe(true);
      expect(peerHookSpool.verifiedCommandLogs?.some((l) => l.stale === true)).toBe(true);

      // #4: Baseline codeRefFresh uses preHeadSha so legitimate in-session edits NEVER cause false `misleading_stale`
      const baselineRunmark = captureWorkspaceRunmark(repoDir);
      const baselineSha = baselineRunmark.headSha!;
      const authDigestAtBase = spawnSync(
        'node',
        ['-e', `const c=require('crypto'),fs=require('fs');process.stdout.write(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'));`, join(repoDir, 'src/auth.ts')],
        { encoding: 'utf8' },
      ).stdout.trim();
      const freshRuleBase = registerDeterministicRule(db, {
        projectKey: project.projectKey,
        dimension: 'dom',
        title: 'Check auth token expiry',
        cue: 'auth token',
        cueGlobs: ['src/auth.ts'],
        mechanism: 'Missing expiry check allows replay',
        action: 'Verify expiry in verifyToken',
        status: 'active',
      });
      db.prepare('UPDATE rule SET code_refs_json = ? WHERE id = ?').run(
        JSON.stringify([{ path: 'src/auth.ts', line: 1, fileDigest: authDigestAtBase }]),
        freshRuleBase.id,
      );
      const freshRule = listRules(db, { status: 'all' }).find((r) => r.id === freshRuleBase.id)!;

      const staleRuleBase = registerDeterministicRule(db, {
        projectKey: project.projectKey,
        dimension: 'dom',
        title: 'Stale pre-session rule',
        cue: 'auth token',
        cueGlobs: ['src/auth.ts'],
        mechanism: 'Old digest mismatch before session even started',
        action: 'Legacy check',
        status: 'active',
      });
      db.prepare('UPDATE rule SET code_refs_json = ? WHERE id = ?').run(
        JSON.stringify([{ path: 'src/auth.ts', line: 1, fileDigest: '0'.repeat(64) }]),
        staleRuleBase.id,
      );
      const alreadyStaleRule = listRules(db, { status: 'all' }).find(
        (r) => r.id === staleRuleBase.id,
      )!;

      // #13: Commit AND then edit the SAME file dirty -> unified net diff has ONLY ONE `diff --git a/src/auth.ts` header!
      writeFileSync(
        join(repoDir, 'src/auth.ts'),
        'export function verifyToken(t: string) { return t.trim().length > 2; }\n',
        'utf8',
      );
      spawnSync('git', ['add', 'src/auth.ts'], { cwd: repoDir });
      spawnSync('git', ['commit', '-m', 'fix: trim token'], { cwd: repoDir });
      writeFileSync(
        join(repoDir, 'src/auth.ts'),
        'export function verifyToken(t: string, exp = 1) { return exp > 0 && t.trim().length > 2; }\n',
        'utf8',
      );
      const netWsDiff = diffWorkspaceRunmark(repoDir, baselineRunmark);
      const netSnap = captureEvalDiffSnapshot(repoDir, baselineRunmark, netWsDiff);
      const headerCount = (netSnap.frozenDiffText.match(/^diff --git a\/src\/auth\.ts b\/src\/auth\.ts$/gm) ?? []).length;
      expect(headerCount).toBe(1);

      // Verify #4 against preHeadSha: freshRule is fresh (true) despite in-session edit; alreadyStaleRule is false!
      expect(
        checkRuleCodeRefFreshness(db, freshRule, {
          preHeadSha: baselineSha,
          changedFiles: ['src/auth.ts'],
        }),
      ).toBe(true);
      expect(
        checkRuleCodeRefFreshness(db, alreadyStaleRule, {
          preHeadSha: baselineSha,
          changedFiles: ['src/auth.ts'],
        }),
      ).toBe(false);
      // Without preHeadSha, editing the referenced file returns null (indeterminate, never false-kill!)
      expect(
        checkRuleCodeRefFreshness(db, freshRule, {
          preHeadSha: null,
          changedFiles: ['src/auth.ts'],
        }),
      ).toBeNull();

      // #3: During 20m staging window (`evalCandidate` staged, no `session_eval` yet),
      // legacy `distillExperienceBatch` MUST skip `evaluateSessionRules` and leave rule hurtCount = 0!
      upsertAgentSession(db, {
        sessionId: 'sess-staged-no-kill',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: project.projectKey,
        cwd: repoDir,
        itemId: item.id,
        title: 'Staged session in 20m window',
        status: 'idle',
        settled: true,
        preRunmark: baselineRunmark,
      });
      recordRuleInjections(db, {
        sessionId: 'sess-staged-no-kill',
        itemId: item.id,
        inlineRules: [freshRule.id],
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-staged-no-kill',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      await updateSessionHumanOutcome(db, 'sess-staged-no-kill', 'rolled_back');
      expect(getLatestSessionEval(db, 'sess-staged-no-kill')).toBeNull();
      await distillExperienceBatch(db, { triggerSource: 'manual' });
      expect(listRules(db, { status: 'all' }).find((r) => r.id === freshRule.id)?.hurtCount).toBe(0);

      // #24: Idle gate uses real candidate `capturedAt`, NOT bumped `agent_session.updated_at`
      db.prepare("UPDATE agent_session SET updated_at = '2099-01-01T00:00:00.000Z' WHERE session_id = ?").run(
        'sess-staged-no-kill',
      );
      const flushed = flushReadySessionEvalGates(db, {
        idleMinutes: 20,
        nowMs: Date.now() + 30 * 60_000,
      });
      expect(flushed.some((r) => r.sessionId === 'sess-staged-no-kill')).toBe(true);
      // Second flush on already-committed epoch returns 0 rows
      const flushedAgain = flushReadySessionEvalGates(db, {
        idleMinutes: 20,
        nowMs: Date.now() + 60 * 60_000,
      });
      expect(flushedAgain.some((r) => r.sessionId === 'sess-staged-no-kill')).toBe(false);

      // #6: Multi-epoch memory settlement NEVER double-counts helpedCount, and rollback restores exact 0!
      const ep1 = getLatestSessionEval(db, 'sess-staged-no-kill')!;
      settleSessionMemoryVerdicts(db, {
        evalId: ep1.id,
        sessionId: 'sess-staged-no-kill',
        projectKey: project.projectKey,
        entries: [
          {
            assetKind: 'rule',
            assetId: String(freshRule.id),
            mountMode: 'inline',
            scopeOverlapped: true,
            modelComplied: true,
            verdict: 'helped',
            evalSource: 'blind_judge',
            evidence: 'Epoch 1 helped',
          },
        ],
      });
      expect(listRules(db, { status: 'all' }).find((r) => r.id === freshRule.id)?.helpedCount).toBe(1);

      // Stage & commit Epoch 2 on same session and settle `helped` again -> count MUST stay 1!
      // Re-harvesting with no code change must NOT create a new eval row: identical
      // (post_code_fingerprint, frozen_diff_text, diff_files_count) reuses the existing row, so a
      // long session can no longer accumulate duplicate eval rows and re-run the judge panel on the
      // same diff. The memory-settlement invariant below still holds either way.
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-staged-no-kill',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      const ep2 = commitStagedSessionEval(db, 'sess-staged-no-kill', 'manual')!;
      expect(ep2.id).toBe(ep1.id);
      settleSessionMemoryVerdicts(db, {
        evalId: ep2.id,
        sessionId: 'sess-staged-no-kill',
        projectKey: project.projectKey,
        entries: [
          {
            assetKind: 'rule',
            assetId: String(freshRule.id),
            mountMode: 'inline',
            scopeOverlapped: true,
            modelComplied: true,
            verdict: 'helped',
            evalSource: 'blind_judge',
            evidence: 'Epoch 2 helped',
          },
        ],
      });
      expect(listRules(db, { status: 'all' }).find((r) => r.id === freshRule.id)?.helpedCount).toBe(1);
      backfillMemoryVerdictsOnRollback(db, {
        sessionId: 'sess-staged-no-kill',
        evalSource: 'survival_backfill',
        reason: 'Multi-epoch rollback test',
      });
      expect(listRules(db, { status: 'all' }).find((r) => r.id === freshRule.id)?.helpedCount).toBe(0);

      // #1 & #2: Runmark rejects dirty symlinks without reading outside target, and `captureEvalDiffSnapshot`
      // excludes sensitive `.env` files (including non-regex plaintext passwords) from `frozenDiffText`!
      const outsidePath = join(tempDir, 'runmark-outside-secret.txt');
      writeFileSync(outsidePath, 'OUTSIDE_RUNMARK_SECRET_BODY\n', 'utf8');
      symlinkSync(outsidePath, join(repoDir, 'src', 'bad-link.ts'));
      writeFileSync(join(repoDir, '.env'), 'DB_PASSWORD=plain_non_regex_secret_999\n', 'utf8');
      const preSymRm = captureWorkspaceRunmark(repoDir);
      expect(preSymRm.dirtyFileHashes['src/bad-link.ts']).toBe('SYMLINK');
      rmSync(join(repoDir, 'src', 'bad-link.ts'), { force: true });
      const envWsDiff = diffWorkspaceRunmark(repoDir, baselineRunmark);
      const envSnap = captureEvalDiffSnapshot(repoDir, baselineRunmark, envWsDiff);
      expect(envSnap.frozenDiffText).not.toContain('plain_non_regex_secret_999');
      expect(envSnap.lineFingerprints['.env']).toBeUndefined();
      rmSync(join(repoDir, '.env'), { force: true });

      // #8 (settled staged peer): Already-settled peer session in 20m staging window gets invalidated
      // when another session edits the same workspace!
      const itemSettledPeer = createItem(db, {
        kind: 'bug',
        title: 'Settled peer verification check',
        actor: 'human',
      }).item;
      addProjectLink(db, itemSettledPeer.id, { projectKey: project.projectKey });
      processHookEvent(
        JSON.stringify({ session_id: 'sess-settled-pass', cwd: repoDir, prompt: `Verify ${itemSettledPeer.id}` }),
        { eventOverride: 'UserPromptSubmit', navmarkHome: navHome, nowMs: t0 + 1000 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-settled-pass',
          cwd: repoDir,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
          tool_response: { exit_code: 0, stdout: 'Tests passed' },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 1100 },
      );
      processHookEvent(
        JSON.stringify({ session_id: 'sess-settled-pass', cwd: repoDir, last_assistant_message: 'Verified' }),
        { eventOverride: 'SessionEnd', navmarkHome: navHome, nowMs: t0 + 1200 },
      );
      await drainSpoolEvents(db, { navmarkHome: navHome });
      expect(getAgentSession(db, 'sess-settled-pass')?.settled).toBe(true);
      expect(
        (getSessionHarvest(db, 'sess-settled-pass')?.metadata?.evalCandidate as { verificationTier?: string } | undefined)
          ?.verificationTier,
      ).toBe('hook_attested');

      // Peer session edits file in SAME workspace AFTER `sess-settled-pass` already settled into staging
      processHookEvent(
        JSON.stringify({ session_id: 'sess-after-settled-edit', cwd: repoDir }),
        { eventOverride: 'SessionStart', navmarkHome: navHome, nowMs: t0 + 1300 },
      );
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-after-settled-edit',
          cwd: repoDir,
          tool_name: 'Edit',
          tool_input: { file_path: join(repoDir, 'src/shared.ts') },
        }),
        { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: t0 + 1400 },
      );
      await drainSpoolEvents(db, { navmarkHome: navHome });
      expect(graphItemDetail(db, itemSettledPeer.id).verificationChecks?.[0]?.result).toBe('stale');
      expect(
        (getSessionHarvest(db, 'sess-settled-pass')?.metadata?.evalCandidate as { verificationTier?: string; staleAfterPass?: boolean } | undefined)
          ?.verificationTier,
      ).toBe('stale');

      // #17: Real MCP delivery (NOT manual args!) records `deliveredRootCauseIds` & `deliveredHandoffSessionIds`
      // on `agent_session.metadata_json`, and un-delivered sessions stay empty; non-overlapping handoff has scopeOverlapped=false
      const nowIsoStr = new Date().toISOString();
      const rcId = Number(
        db
          .prepare(
            `INSERT INTO root_cause (bug_item_id, category, mechanism, state, created_at, updated_at)
             VALUES (?, 'auth', 'Token replay bug', 'confirmed', ?, ?)`,
          )
          .run(item.id, nowIsoStr, nowIsoStr).lastInsertRowid,
      );
      upsertAgentSession(db, {
        sessionId: 'sess-no-delivery',
        cwd: repoDir,
        projectKey: project.projectKey,
        itemId: item.id,
        title: 'Did not read root_cause or handoff',
        status: 'idle',
      });
      const untouchedAssets = collectTouchedMemoriesForSession(db, {
        sessionId: 'sess-no-delivery',
        projectKey: project.projectKey,
        itemId: item.id,
        changedFiles: ['src/auth.ts'],
      });
      expect(untouchedAssets.some((a) => a.assetKind === 'root_cause' || a.assetKind === 'handoff')).toBe(false);

      // Drive REAL MCP `navmark_context` + `navmark_drilldown` on a fresh active session
      upsertAgentSession(db, {
        sessionId: 'sess-mcp-real-delivery',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        cwd: repoDir,
        branch: 'main',
        projectKey: project.projectKey,
        itemId: item.id,
        title: 'MCP real delivery session',
        status: 'running',
        settled: false,
      });
      const mcpDelivery = new NavmarkMcpServer({
        db,
        historyDb,
        cwd: repoDir,
        navmarkHome: navHome,
        userHome: agentHome,
      });
      mcpDelivery.start();
      await mcpDelivery.handleMessage({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'navmark_context', arguments: { query: 'auth token', itemId: item.id } },
      });
      await mcpDelivery.handleMessage({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'navmark_drilldown', arguments: { ref: `item:${item.id}` } },
      });
      await mcpDelivery.close();

      // Notice: ZERO manual `deliveredRootCauseIds` / `deliveredHandoffSessionIds` passed!
      const mcpDeliveredAssets = collectTouchedMemoriesForSession(db, {
        sessionId: 'sess-mcp-real-delivery',
        projectKey: project.projectKey,
        itemId: item.id,
        changedFiles: ['src/auth.ts'],
      });
      expect(mcpDeliveredAssets.some((a) => a.assetKind === 'root_cause' && a.assetId === String(rcId))).toBe(true);
      const handoffMatch = mcpDeliveredAssets.find(
        (a) => a.assetKind === 'handoff' && a.assetId === 'sess-staged-no-kill',
      );
      expect(handoffMatch).toBeDefined();
      expect(handoffMatch?.scopeOverlapped).toBe(true);

      // Unrelated or substring-colliding file (`src/myauth.ts` vs `src/auth.ts`) -> `scopeOverlapped === false`!
      const nonOverlapAssets = collectTouchedMemoriesForSession(db, {
        sessionId: 'sess-mcp-real-delivery',
        projectKey: project.projectKey,
        itemId: item.id,
        changedFiles: ['src/myauth.ts'],
      });
      expect(
        nonOverlapAssets.find((a) => a.assetKind === 'handoff' && a.assetId === 'sess-staged-no-kill')
          ?.scopeOverlapped,
      ).toBe(false);

      // #24: Re-harvesting an unchanged trajectory (`same evalEpoch`) preserves `capturedAt`!
      const beforeReharvestCap = (
        getSessionHarvest(db, 'sess-settled-pass')?.metadata?.evalCandidate as { capturedAt?: string } | undefined
      )?.capturedAt;
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-settled-pass',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      const afterReharvestCap = (
        getSessionHarvest(db, 'sess-settled-pass')?.metadata?.evalCandidate as { capturedAt?: string } | undefined
      )?.capturedAt;
      expect(afterReharvestCap).toBe(beforeReharvestCap);

      // #10: `snapshotAvailability === 'unavailable'` session NEVER scrapes live dirty files from disk
      upsertAgentSession(db, {
        sessionId: 'sess-unavail-snap',
        cwd: repoDir,
        projectKey: project.projectKey,
        title: 'Archived historical import',
        status: 'archived',
        settled: true,
        metadata: { snapshotAvailability: 'unavailable' },
      });
      const unavailHarvest = await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-unavail-snap',
        runtimePlugin: 'gemini-antigravity',
        harvestSource: 'deterministic',
      });
      expect(unavailHarvest.postRunmark).toBeNull();
      expect(unavailHarvest.finalChangedFiles).toEqual([]);

      // #25: Incremental JSONL append updates main-DB `agent_session`, AND truncation/rebuild REPLACES counts cleanly!
      const logDir = join(
        agentHome,
        '.gemini',
        'antigravity-cli',
        'brain',
        'conv-gemini-inc',
        '.system_generated',
        'logs',
      );
      mkdirSync(logDir, { recursive: true });
      const logPath = join(logDir, 'transcript_full.jsonl');
      writeFileSync(
        logPath,
        `${JSON.stringify({ conversationId: 'conv-gemini-inc', cwd: repoDir, model: 'gemini-2.5-pro', role: 'user', text: 'Turn 1', timestamp: '2026-12-18T10:00:00.000Z' })}\n`,
        'utf8',
      );
      await syncHistoryIncremental(db, historyDb, { homeDir: agentHome });
      const beforeInc = getAgentSession(db, 'conv-gemini-inc');
      expect(beforeInc?.turnCount).toBe(1);

      writeFileSync(
        logPath,
        [
          JSON.stringify({ conversationId: 'conv-gemini-inc', cwd: repoDir, model: 'gemini-2.5-pro', role: 'user', text: 'Turn 1', timestamp: '2026-12-18T10:00:00.000Z' }),
          JSON.stringify({ conversationId: 'conv-gemini-inc', cwd: repoDir, model: 'gemini-2.5-pro', role: 'user', text: 'Turn 2 follow up', timestamp: '2026-12-18T10:05:00.000Z' }),
          JSON.stringify({ conversationId: 'conv-gemini-inc', toolName: 'edit_file', args: { Path: join(repoDir, 'src/auth.ts') }, exitCode: 0, timestamp: '2026-12-18T10:06:00.000Z' }),
        ].join('\n') + '\n',
        'utf8',
      );
      await syncHistoryIncremental(db, historyDb, { homeDir: agentHome });
      const afterInc = getAgentSession(db, 'conv-gemini-inc');
      expect(afterInc?.turnCount).toBe(2);
      expect(afterInc?.changedFiles).toContain(join(repoDir, 'src/auth.ts'));
      expect((afterInc?.metadata.historySignals as { humanTurns?: number })?.humanTurns).toBe(2);

      // Truncate/rewrite JSONL to 1 turn -> MUST replace counts cleanly to 1 (NOT 3!)
      writeFileSync(
        logPath,
        `${JSON.stringify({ conversationId: 'conv-gemini-inc', cwd: repoDir, model: 'gemini-2.5-pro', role: 'user', text: 'Rebuilt single turn', timestamp: '2026-12-18T10:10:00.000Z' })}\n`,
        'utf8',
      );
      await syncHistoryIncremental(db, historyDb, { homeDir: agentHome });
      const afterRebuild = getAgentSession(db, 'conv-gemini-inc');
      expect(afterRebuild?.turnCount).toBe(1);
      expect((afterRebuild?.metadata.historySignals as { humanTurns?: number })?.humanTurns).toBe(1);
    } finally {
      historyDb.close();
      db.close();
    }
  });

  it('excludes pre-existing user dirty files from the eval snapshot so the model is never blamed for them', () => {
    const repoDir = join(tempDir, 'repos', 'pre-dirty-eval');
    initGitRepo(repoDir, {
      'src/user-wip.ts': 'export const userWork = 1;\n',
      'src/ai-target.ts': 'export const target = 1;\n',
    });

    // The human already has an uncommitted change BEFORE the session starts.
    writeFileSync(
      join(repoDir, 'src/user-wip.ts'),
      'export const userWork = 2;\nexport const userSecretHelper = () => 42;\n',
      'utf8',
    );
    const preRunmark = captureWorkspaceRunmark(repoDir);
    expect(Object.keys(preRunmark.dirtyFileHashes)).toContain('src/user-wip.ts');

    // During the session the model edits its own file AND touches the user's WIP file.
    writeFileSync(
      join(repoDir, 'src/ai-target.ts'),
      'export const target = 2;\nexport function addedByModel() { return 7; }\n',
      'utf8',
    );
    writeFileSync(
      join(repoDir, 'src/user-wip.ts'),
      'export const userWork = 2;\nexport const userSecretHelper = () => 42;\nexport const modelTouch = 3;\n',
      'utf8',
    );

    const wsDiff = diffWorkspaceRunmark(repoDir, preRunmark);
    expect(wsDiff.preDirtyViolations).toContain('src/user-wip.ts');

    const snap = captureEvalDiffSnapshot(repoDir, preRunmark, wsDiff);

    // The user's pre-existing file must be reported as excluded...
    expect(snap.preExistingDirtyFiles).toContain('src/user-wip.ts');
    // ...and must not appear in the frozen diff handed to blind judges...
    expect(snap.frozenDiffText).not.toContain('src/user-wip.ts');
    expect(snap.frozenDiffText).not.toContain('userSecretHelper');
    // ...nor in the survival fingerprints.
    expect(Object.keys(snap.lineFingerprints)).not.toContain('src/user-wip.ts');
    // The model's own file is still captured in full.
    expect(snap.frozenDiffText).toContain('src/ai-target.ts');
    expect(snap.frozenDiffText).toContain('addedByModel');
    expect(Object.keys(snap.lineFingerprints)).toContain('src/ai-target.ts');
  });

  it('skips Context-3 fingerprints above the scale gate instead of writing an unusable multi-MB blob', () => {
    const repoDir = join(tempDir, 'repos', 'scale-gate');
    const files: Record<string, string> = {};
    // 201 changed files > MAX_FINGERPRINT_FILES (200): only a passive MCP window cutover gets here.
    for (let i = 0; i < 201; i += 1) {
      files[`src/gen/file-${i}.ts`] = `export const v${i} = ${i};\n`;
    }
    initGitRepo(repoDir, files);
    const preRunmark = captureWorkspaceRunmark(repoDir);

    for (let i = 0; i < 201; i += 1) {
      writeFileSync(
        join(repoDir, `src/gen/file-${i}.ts`),
        `export const v${i} = ${i};\nexport function added${i}() { return ${i}; }\n`,
        'utf8',
      );
    }
    const wsDiff = diffWorkspaceRunmark(repoDir, preRunmark);
    const snap = captureEvalDiffSnapshot(repoDir, preRunmark, wsDiff);

    expect(snap.fingerprintsSkippedReason).toBeTruthy();
    expect(snap.lineFingerprints).toEqual({});
    expect(snap.linesAttributed).toBe(0);
    // The 64KB-bounded frozen diff is still produced for blind review.
    expect(snap.frozenDiffText.length).toBeGreaterThan(0);
    expect(snap.frozenDiffText.length).toBeLessThanOrEqual(64 * 1024);
  });
});
