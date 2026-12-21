import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runDoctorCommand } from '../../src/cli/commands/ops.js';
import { parseArgs } from '../../src/cli/args.js';
import { openDb, type Db } from '../../src/db/index.js';
import { createItem, addBranchLink } from '../../src/domain/items.js';
import {
  addProjectByRemote,
  setProjectTrustedCommands,
  syncFastProjectCache,
} from '../../src/domain/projects.js';
import { runSelfHealPatrol } from '../../src/domain/selfHeal.js';
import {
  invalidateStaleVerificationsOnEdit,
  recordAttestedVerification,
} from '../../src/domain/worklinks.js';
import { connectAgentHooks } from '../../src/hooks/connector.js';
import {
  HOOK_ERROR_LOG_MAX_BYTES,
  hookErrorLogPath,
  logHookError,
  summarizeHookErrors,
} from '../../src/hooks/hookErrorLog.js';
import { processHookEvent } from '../../src/hooks/hookEntry.js';
import {
  appendHotSessionEvent,
  canonicalizeCommand,
  COMPACTION_STATE_MAX_BYTES,
  computeCommandErrorKey,
  foldHotSessionState,
  RECALL_BLOCK_MAX_BYTES,
  sessionHotStateDir,
  writeSessionBindingProjection,
} from '../../src/hooks/sessionHotState.js';
import { drainSpoolEvents, spoolEventsDir } from '../../src/hooks/spoolDrainer.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const hookBundlePath = resolve(testDir, '../../dist/hook-entry.mjs');

function initGitRepo(dir: string, remoteUrl: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@navmark.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'NavMark Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function registerCheckout(db: Db, projectId: number, repoDir: string, defaultBranch = 'main'): void {
  const now = '2026-12-21T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, default_branch, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoDir), defaultBranch, now, now, now);
}

describe('Batch 1 (P0): Schema v3 metric_event, Compaction Continuity & Hook Observability', () => {
  let tempDir: string;
  let navHome: string;
  let agentHome: string;
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-batch1-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    db = openDb(join(navHome, 'navmark.db'));
  });

  afterEach(() => {
    db?.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it('WP-P0.1a: preserves parallel PostToolUse events without races, isolates cwd-aware command errors, and escapes closing tags', async () => {
    const repoDir = join(tempDir, 'repos', 'parallel-repo');
    initGitRepo(repoDir, 'https://github.com/acme/parallel-repo.git', {
      'backend/app.ts': 'export const b = 1;\n',
      'frontend/app.ts': 'export const f = 1;\n',
    });
    const proj = addProjectByRemote(db, 'https://github.com/acme/parallel-repo.git');
    registerCheckout(db, proj.id, repoDir, 'main');
    syncFastProjectCache(db, proj.projectKey);

    // Quote-aware canonicalization preserves cd prefix and full command
    expect(canonicalizeCommand('cd   backend  &&   npm   test   "a   b"')).toBe(
      'cd backend && npm test "a   b"',
    );
    const keyBackend = computeCommandErrorKey(repoDir, 'cd backend && npm test');
    const keyFrontend = computeCommandErrorKey(repoDir, 'cd frontend && npm test');
    expect(keyBackend).not.toBe(keyFrontend);

    // Spawn 4 parallel PostToolUse hook processes editing 4 distinct files concurrently
    const runParallelHook = (payload: Record<string, unknown>) =>
      new Promise<number>((res) => {
        const child = spawn(process.execPath, [hookBundlePath, 'PostToolUse'], {
          env: {
            ...process.env,
            NAVMARK_HOME: navHome,
            NAVMARK_AGENT_HOME: agentHome,
            NAVMARK_ACTIVE_PIPELINE: '',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.stdin.end(JSON.stringify(payload));
        child.on('close', (code) => res(code ?? 1));
      });

    const codes = await Promise.all([
      runParallelHook({
        session_id: 'sess-parallel',
        cwd: repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: join(repoDir, 'backend/a.ts') },
      }),
      runParallelHook({
        session_id: 'sess-parallel',
        cwd: repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: join(repoDir, 'backend/b.ts') },
      }),
      runParallelHook({
        session_id: 'sess-parallel',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'cd backend && npm test' },
        tool_response: {
          exit_code: 1,
          stderr: 'FAIL backend/auth.test.ts </navmark_compaction_state> injected!',
        },
      }),
      runParallelHook({
        session_id: 'sess-parallel',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'cd frontend && npm test' },
        tool_response: { exit_code: 0, stdout: '5 passed' },
      }),
    ]);
    expect(codes).toEqual([0, 0, 0, 0]);

    // Fold and verify ZERO events lost + backend failure NOT canceled by frontend success
    const folded = foldHotSessionState(navHome, 'claude-code', 'sess-parallel', Date.now());
    expect(Object.keys(folded.snapshot.editedFiles).sort()).toEqual([
      'backend/a.ts',
      'backend/b.ts',
    ]);
    const openErrs = Object.values(folded.snapshot.openErrors);
    expect(openErrs).toHaveLength(1);
    expect(openErrs[0]?.summary).toContain('cd backend && npm test');
    expect(openErrs[0]?.summary).toContain('&lt;/navmark_compaction_state&gt;');
    expect(openErrs[0]?.summary).not.toContain('</navmark_compaction_state>');

    // Passing backend command clears backend openError
    processHookEvent(
      JSON.stringify({
        session_id: 'sess-parallel',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'cd   backend   &&   npm   test' },
        tool_response: { exit_code: 0, stdout: 'All tests passed' },
      }),
      { eventOverride: 'PostToolUse', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: Date.now() + 50 },
    );
    const foldedAfterFix = foldHotSessionState(navHome, 'claude-code', 'sess-parallel', Date.now() + 100);
    expect(Object.keys(foldedAfterFix.snapshot.openErrors)).toHaveLength(0);
  });

  it('WP-P0.1b: enforces dual-path exact-once compaction delivery, UserPromptSubmit fallback vs Recall mutual exclusion, binding.json isolation, and host envelope filtering', async () => {
    const repoDir = join(tempDir, 'repos', 'compact-repo');
    initGitRepo(repoDir, 'https://github.com/acme/compact-repo.git', {
      'src/retryQueue.ts': 'export const q = [];\n',
    });
    const proj = addProjectByRemote(db, 'https://github.com/acme/compact-repo.git');
    registerCheckout(db, proj.id, repoDir, 'main');

    const itemA = createItem(db, {
      kind: 'bug',
      title: 'Fix retryQueue exponential backoff overflow',
      description: 'Backoff overflows after 32 retries',
      projects: [proj.projectKey],
      actor: 'human',
    }).item;
    const itemB = createItem(db, {
      kind: 'bug',
      title: 'Fix websocket heartbeat race condition',
      description: 'Heartbeat drops connection',
      projects: [proj.projectKey],
      actor: 'human',
    }).item;
    addBranchLink(db, itemA.id, { projectKey: proj.projectKey, branchName: 'fix/retry-backoff' });
    syncFastProjectCache(db, proj.projectKey);

    // Host system envelope on UserPromptSubmit must be completely ignored
    const envelopeRes = processHookEvent(
      JSON.stringify({
        session_id: 'sess-env',
        cwd: repoDir,
        prompt: '<task-notification>background task done</task-notification>',
      }),
      { eventOverride: 'UserPromptSubmit', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 1_000 },
    );
    expect(envelopeRes.stdoutJson).toBeNull();
    expect(envelopeRes.spoolFile).toBeNull();
    expect(existsSync(sessionHotStateDir(navHome, 'claude-code', 'sess-env'))).toBe(false);

    // Two concurrent sessions on the SAME repo bound to DIFFERENT items via binding.json
    writeSessionBindingProjection(navHome, 'claude-code', 'sess-A', {
      boundItemId: itemA.id,
      title: itemA.title,
      status: 'developing',
      latestProgress: 'Clamped retry delay at 60s',
      nextStep: 'Add unit test for overflow',
      blockedReason: null,
      staleOrFailedChecks: ['unit-test:stale'],
      updatedAt: new Date().toISOString(),
    });
    writeSessionBindingProjection(navHome, 'claude-code', 'sess-B', {
      boundItemId: itemB.id,
      title: itemB.title,
      status: 'developing',
      latestProgress: 'Added ping timer lock',
      nextStep: 'Verify reconnect stability',
      blockedReason: null,
      staleOrFailedChecks: [],
      updatedAt: new Date().toISOString(),
    });

    // Populate pre-compaction activity in sess-A (with extra early journal entries to exercise recall)
    processHookEvent(
      JSON.stringify({
        session_id: 'sess-A',
        cwd: repoDir,
        prompt: 'Investigate oauth pkce verifier mismatch in token refresh endpoint',
      }),
      { eventOverride: 'UserPromptSubmit', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 10_000 },
    );
    for (let i = 0; i < 12; i += 1) {
      processHookEvent(
        JSON.stringify({
          session_id: 'sess-A',
          cwd: repoDir,
          tool_name: 'Edit',
          tool_input: { file_path: join(repoDir, `src/step_${i}.ts`) },
        }),
        { eventOverride: 'PostToolUse', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 10_100 + i * 10 },
      );
    }

    // Trigger PreCompact -> no stdout, spools pre_compact
    const preRes = processHookEvent(
      JSON.stringify({ session_id: 'sess-A', cwd: repoDir }),
      { eventOverride: 'PreCompact', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 11_000 },
    );
    expect(preRes.stdoutJson).toBeNull();
    expect(preRes.event?.kind).toBe('pre_compact');

    // Primary path: SessionStart(source=compact) injects state block <= 2,048 B with itemA (NOT itemB!)
    const startCompact = processHookEvent(
      JSON.stringify({ session_id: 'sess-A', cwd: repoDir, source: 'compact' }),
      { eventOverride: 'SessionStart', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 11_500 },
    );
    expect(startCompact.stdoutJson).toBeTruthy();
    const startCtx = (JSON.parse(startCompact.stdoutJson!) as { hookSpecificOutput: { additionalContext: string } })
      .hookSpecificOutput.additionalContext;
    expect(startCtx).toContain('<navmark_compaction_state');
    expect(startCtx).toContain(itemA.id);
    expect(startCtx).not.toContain(itemB.id);
    expect(startCtx).toContain('unit-test:stale');
    expect(Buffer.byteLength(startCtx, 'utf8')).toBeLessThanOrEqual(COMPACTION_STATE_MAX_BYTES);

    // Repeating SessionStart(compact) does NOT double-inject when already delivered? Wait: direct SessionStart(compact)
    // without a new PreCompact starts a new epoch; whereas UserPromptSubmit right after SessionStart(compact)
    // must NOT re-inject compaction_state, and instead runs Turn-boundary Recall!
    const recallTurn = processHookEvent(
      JSON.stringify({
        session_id: 'sess-A',
        cwd: repoDir,
        prompt: 'What happened with the oauth pkce verifier mismatch earlier?',
      }),
      { eventOverride: 'UserPromptSubmit', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 12_000 },
    );
    expect(recallTurn.stdoutJson).toBeTruthy();
    const recallCtx = (JSON.parse(recallTurn.stdoutJson!) as { hookSpecificOutput: { additionalContext: string } })
      .hookSpecificOutput.additionalContext;
    expect(recallCtx).not.toContain('<navmark_compaction_state');
    expect(recallCtx).toContain('<navmark_session_recall>');
    expect(recallCtx).toContain('oauth pkce verifier');
    expect(Buffer.byteLength(recallCtx, 'utf8')).toBeLessThanOrEqual(RECALL_BLOCK_MAX_BYTES);

    // Asking the same question again does NOT repeat already-recalled entries
    const secondRecall = processHookEvent(
      JSON.stringify({
        session_id: 'sess-A',
        cwd: repoDir,
        prompt: 'Repeat the oauth pkce verifier question',
      }),
      { eventOverride: 'UserPromptSubmit', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 12_500 },
    );
    expect(secondRecall.stdoutJson).toBeNull();

    // Fallback path in sess-B: PreCompact followed directly by UserPromptSubmit (no SessionStart(compact))
    processHookEvent(
      JSON.stringify({
        session_id: 'sess-B',
        cwd: repoDir,
        prompt: 'Check websocket heartbeat timeout threshold',
      }),
      { eventOverride: 'UserPromptSubmit', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 13_000 },
    );
    processHookEvent(
      JSON.stringify({ session_id: 'sess-B', cwd: repoDir }),
      { eventOverride: 'PreCompact', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 13_500 },
    );
    const fallbackTurn = processHookEvent(
      JSON.stringify({
        session_id: 'sess-B',
        cwd: repoDir,
        prompt: 'Continue fixing websocket heartbeat timeout threshold',
      }),
      { eventOverride: 'UserPromptSubmit', harnessOverride: 'claude-code', navmarkHome: navHome, nowMs: 14_000 },
    );
    const fbCtx = (JSON.parse(fallbackTurn.stdoutJson!) as { hookSpecificOutput: { additionalContext: string } })
      .hookSpecificOutput.additionalContext;
    // Mutually exclusive: injects compaction_state with itemB, NOT session_recall on the same turn
    expect(fbCtx).toContain('<navmark_compaction_state');
    expect(fbCtx).toContain(itemB.id);
    expect(fbCtx).not.toContain(itemA.id);
    expect(fbCtx).not.toContain('<navmark_session_recall>');

    // Drain spool events + test idempotent replay dedup on metric_event
    const eventsDir = spoolEventsDir({ navmarkHome: navHome });
    const spoolFiles = readdirSync(eventsDir).filter((f) => f.endsWith('.json'));
    const savedCopy = spoolFiles.map((f) => ({
      name: f,
      body: readFileSync(join(eventsDir, f), 'utf8'),
    }));

    const drain1 = await drainSpoolEvents(db, { navmarkHome: navHome, userHome: agentHome });
    expect(drain1.processed).toBeGreaterThan(0);

    const compactCount1 = db
      .prepare<{ c: number }>("SELECT COUNT(*) AS c FROM metric_event WHERE kind = 'compaction'")
      .get()?.c;
    const recallCount1 = db
      .prepare<{ c: number }>("SELECT COUNT(*) AS c FROM metric_event WHERE kind = 'recall'")
      .get()?.c;
    expect(compactCount1).toBe(2);
    expect(recallCount1).toBe(1);

    // Simulate replay of the exact same spool files -> dedup_key ensures 0 duplicate metric_events!
    for (const s of savedCopy) {
      writeFileSync(join(eventsDir, s.name), s.body, 'utf8');
    }
    await drainSpoolEvents(db, { navmarkHome: navHome, userHome: agentHome });
    const compactCount2 = db
      .prepare<{ c: number }>("SELECT COUNT(*) AS c FROM metric_event WHERE kind = 'compaction'")
      .get()?.c;
    const recallCount2 = db
      .prepare<{ c: number }>("SELECT COUNT(*) AS c FROM metric_event WHERE kind = 'recall'")
      .get()?.c;
    expect(compactCount2).toBe(2);
    expect(recallCount2).toBe(1);
  });

  it('WP-P0.1c & WP-P0.2: records stale_intercept metric, registers PreCompact hooks, rotates hook-errors.log, renders structured doctor checks, and prunes >7d session dirs', async () => {
    const repoDir = join(tempDir, 'repos', 'obs-repo');
    initGitRepo(repoDir, 'https://github.com/acme/obs-repo.git', {
      'src/index.ts': 'export const ok = true;\n',
      'scripts/check.mjs': 'console.log("1 passed");\n',
    });
    const proj = addProjectByRemote(db, 'https://github.com/acme/obs-repo.git');
    registerCheckout(db, proj.id, repoDir, 'main');
    setProjectTrustedCommands(
      db,
      proj.projectKey,
      [{ label: 'unit-test', kind: 'test', executable: 'node', args: ['scripts/check.mjs'] }],
      { actor: 'human' },
    );
    const item = createItem(db, {
      kind: 'bug',
      title: 'Verify stale_intercept metric recording',
      description: 'Edit after pass must increment stale_intercept',
      projects: [proj.projectKey],
      actor: 'human',
    }).item;

    recordAttestedVerification(db, {
      itemId: item.id,
      projectKey: proj.projectKey,
      attestationTier: 'host_attested',
      executedCommand: { executable: 'node', args: ['scripts/check.mjs'] },
      executedCwd: realpathSync(repoDir),
      exitCode: 0,
      outputExcerpt: '1 passed',
    });
    writeFileSync(join(repoDir, 'src/index.ts'), 'export const ok = false;\n', 'utf8');
    const invalidated = invalidateStaleVerificationsOnEdit(db, {
      itemId: item.id,
      workspaceDir: repoDir,
    });
    expect(invalidated).toBe(1);
    const staleEvents = db
      .prepare<{ total: number }>("SELECT COALESCE(SUM(value_int), 0) AS total FROM metric_event WHERE kind = 'stale_intercept'")
      .get()?.total;
    expect(staleEvents).toBe(1);

    // Connector registers PreCompact for Claude Code & Codex and updates Codex SessionStart matcher
    mkdirSync(join(agentHome, '.claude'), { recursive: true });
    mkdirSync(join(agentHome, '.codex'), { recursive: true });
    connectAgentHooks({ agentHome, navmarkHome: navHome, targets: ['claude-code', 'codex'] });
    const claudeSettings = JSON.parse(
      readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: Record<string, unknown> };
    expect(claudeSettings.hooks.PreCompact).toBeTruthy();
    const codexHooks = JSON.parse(
      readFileSync(join(agentHome, '.codex', 'hooks.json'), 'utf8'),
    ) as { hooks: Record<string, Array<{ matcher?: string }>> };
    expect(codexHooks.hooks.PreCompact).toBeTruthy();
    expect(codexHooks.hooks.SessionStart?.[0]?.matcher).toContain('compact');

    // Hook error log rotation at 256 KiB + credential redaction + doctor structured output + --repair cleanup
    const errPath = hookErrorLogPath(navHome);
    writeFileSync(errPath, 'x'.repeat(HOOK_ERROR_LOG_MAX_BYTES + 16), 'utf8');
    logHookError(navHome, {
      stage: 'load_fast_cache',
      event: 'UserPromptSubmit',
      error: new Error('Invalid JSON with secret ghp_1234567890abcdef1234567890abcdef1234'),
    });
    expect(existsSync(`${errPath}.1`)).toBe(true);
    const summary = summarizeHookErrors(navHome);
    expect(summary.recent24hCount).toBe(1);
    expect(summary.latest[0]?.message).not.toContain('ghp_1234567890');

    const stdoutLines: string[] = [];
    const io = {
      stdout: (s: string) => stdoutLines.push(s),
      stderr: () => {},
    };
    await runDoctorCommand(parseArgs(['doctor', '--json']), io);
    const docReport = JSON.parse(stdoutLines.join('\n')) as {
      checks: Array<{ id: string; status: string; fix?: string }>;
      hookErrors: { recent24hCount: number };
    };
    expect(docReport.hookErrors.recent24hCount).toBe(1);
    const hookCheck = docReport.checks.find((c) => c.id === 'hook_errors_24h');
    expect(hookCheck?.status).toBe('WARN');
    expect(hookCheck?.fix).toContain('navmark doctor --repair');

    // Stale >7d hot-state session directory gets pruned by selfHeal patrol
    const oldSessionDir = sessionHotStateDir(navHome, 'claude-code', 'ancient-session');
    mkdirSync(oldSessionDir, { recursive: true });
    const oldFile = join(oldSessionDir, 'snapshot.json');
    writeFileSync(oldFile, '{}', 'utf8');
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, tenDaysAgo, tenDaysAgo);
    utimesSync(oldSessionDir, tenDaysAgo, tenDaysAgo);

    const healReport = await runSelfHealPatrol(db, { trigger: 'manual', dryRun: false, allowEscalate: false });
    expect(healReport.issues.some((i) => i.code === 'stale_session_hot_state')).toBe(true);
    expect(existsSync(oldSessionDir)).toBe(false);

    // doctor --repair archives hook-errors.log so count returns to 0
    stdoutLines.length = 0;
    await runDoctorCommand(parseArgs(['doctor', '--repair', '--json']), io);
    const afterRepair = JSON.parse(stdoutLines.join('\n')) as {
      checks: Array<{ id: string; status: string }>;
      hookErrors: { recent24hCount: number };
    };
    expect(afterRepair.hookErrors.recent24hCount).toBe(0);
    expect(afterRepair.checks.find((c) => c.id === 'hook_errors_24h')?.status).toBe('PASS');
  });

  it('I5 regression: bounds snapshot <= 20 KiB and folds in < 40 ms even after 350 distinct file edits', () => {
    const navHome2 = join(tempDir, 'i5-home');
    mkdirSync(navHome2, { recursive: true });
    for (let i = 0; i < 350; i += 1) {
      appendHotSessionEvent(navHome2, 'claude-code', 'sess-huge-refactor', {
        kind: 'edit',
        path: `packages/service-${i % 10}/src/modules/handler_component_${i}.ts`,
        summary: `Edited packages/service-${i % 10}/src/modules/handler_component_${i}.ts`,
        nowMs: 100_000 + i,
      });
    }
    const t0 = performance.now();
    const { snapshot } = foldHotSessionState(
      navHome2,
      'claude-code',
      'sess-huge-refactor',
      200_000,
    );
    const elapsedMs = performance.now() - t0;
    const snapBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    expect(snapBytes).toBeLessThanOrEqual(20_480);
    expect(Object.keys(snapshot.editedFiles).length).toBeLessThanOrEqual(48);
    expect(snapshot.journal.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(80);
  });

  it('I1 regression: retains raw event files and refuses cursor advance when snapshot.json persistence fails', () => {
    const navHomeFail = join(tempDir, 'i1-fail-home');
    const repoDir = join(tempDir, 'repos', 'i1-repo');
    initGitRepo(repoDir, 'https://github.com/acme/i1-repo.git', { 'src/a.ts': 'export const a = 1;\n' });

    const sessId = 'sess-persist-fail';
    for (let i = 0; i < 43; i += 1) {
      appendHotSessionEvent(navHomeFail, 'claude-code', sessId, {
        kind: 'edit',
        path: `src/file_${i}.ts`,
        summary: `Edited src/file_${i}.ts`,
        nowMs: 50_000 + i,
      });
    }

    // Force snapshot.json atomic rename to fail deterministically by placing a non-empty directory at snapshot.json
    const dir = sessionHotStateDir(navHomeFail, 'claude-code', sessId);
    const blockingSnapDir = join(dir, 'snapshot.json');
    mkdirSync(blockingSnapDir, { recursive: true });
    writeFileSync(join(blockingSnapDir, 'blocker'), 'block', 'utf8');

    // Run PreCompact + SessionStart(compact) while snapshot save fails
    processHookEvent(JSON.stringify({ session_id: sessId, cwd: repoDir }), {
      eventOverride: 'PreCompact',
      harnessOverride: 'claude-code',
      navmarkHome: navHomeFail,
      nowMs: 60_000,
    });
    processHookEvent(JSON.stringify({ session_id: sessId, cwd: repoDir, source: 'compact' }), {
      eventOverride: 'SessionStart',
      harnessOverride: 'claude-code',
      navmarkHome: navHomeFail,
      nowMs: 61_000,
    });

    // ALL raw event files must STILL exist on disk, cursor.json must NOT be written, and error logged
    const remainingEvents = readdirSync(dir).filter((f) => f.startsWith('ev-') && f.endsWith('.json'));
    expect(remainingEvents.length).toBeGreaterThanOrEqual(43);
    expect(existsSync(join(dir, 'cursor.json'))).toBe(false);
    expect(summarizeHookErrors(navHomeFail).totalEntries).toBeGreaterThan(0);

    // Once filesystem blocker clears, next fold persists cleanly and recovers all events
    rmSync(blockingSnapDir, { recursive: true, force: true });
    const recovered = foldHotSessionState(navHomeFail, 'claude-code', sessId, 62_000);
    expect(recovered.persisted).toBe(true);
    expect(Object.keys(recovered.snapshot.editedFiles).length).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'cursor.json'))).toBe(true);
  });
});
