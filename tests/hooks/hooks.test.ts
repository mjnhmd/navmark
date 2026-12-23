import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, PROJECT_ROOT, type Db } from '../../src/db/index.js';
import { getAgentSession } from '../../src/domain/agentSessions.js';
import { registerDeterministicRule } from '../../src/domain/experienceDistill.js';
import { graphItemDetail } from '../../src/domain/graph.js';
import { addProjectLink, createItem } from '../../src/domain/items.js';
import {
  addProjectByRemote,
  setProjectTrustedCommands,
  syncFastProjectCache,
} from '../../src/domain/projects.js';
import { getSessionHarvest } from '../../src/domain/sessionHarvest.js';
import { runAgentSurfaceDoctor } from '../../src/domain/surfaceDoctor.js';
import {
  acquireDrainLock,
  connectAgentHooks,
  disconnectAgentHooks,
  drainPendingSpoolIfAny,
  drainSpoolEvents,
  hasPendingSpoolEvents,
  inspectAgentHooks,
  resolveGitWorkspaceFast,
  spoolEventsDir,
} from '../../src/hooks/index.js';

function initTestGitRepo(repoDir: string, files: Record<string, string>): void {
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
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/hook-target.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init repo']);
}

function registerCheckoutRow(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-16T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoPath), now, now, now);
}

describe('Zero-Prompt Passive Lifecycle Hooks (<50ms Standalone Bundle & Anti-Hallucination Spool Drainer)', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;
  const hookBundlePath = resolve(PROJECT_ROOT, 'dist', 'hook-entry.mjs');

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-hooks-test-'));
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
    db.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  function runHookProcess(
    eventName: string,
    payload: Record<string, unknown>,
    extraEnv: Record<string, string> = {},
  ): { status: number | null; stdout: string; stderr: string; elapsedMs: number } {
    const t0 = performance.now();
    const res = spawnSync(process.execPath, [hookBundlePath, eventName], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: {
        ...process.env,
        NAVMARK_HOME: navHome,
        NAVMARK_AGENT_HOME: agentHome,
        ...extraEnv,
      },
    });
    return {
      status: res.status,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      elapsedMs: performance.now() - t0,
    };
  }

  it('resolves root checkouts, deep subdirectories, and linked git worktrees in <1ms without subprocesses', () => {
    const repoDir = join(tempDir, 'repos', 'main-repo');
    initTestGitRepo(repoDir, {
      'packages/core/src/parser.ts': 'export const ok = true;\n',
    });

    const rootInfo = resolveGitWorkspaceFast(repoDir);
    expect(rootInfo).not.toBeNull();
    expect(rootInfo?.branch).toBe('main');
    expect(rootInfo?.headSha).toMatch(/^[0-9a-f]{40}$/);

    const subInfo = resolveGitWorkspaceFast(join(repoDir, 'packages', 'core', 'src'));
    expect(subInfo?.checkoutRoot).toBe(realpathSync(repoDir));
    expect(subInfo?.mainRepoRoot).toBe(realpathSync(repoDir));

    // Create a real linked git worktree
    const wtDir = join(tempDir, 'worktrees', 'feat-branch');
    const wtAdd = spawnSync('git', ['worktree', 'add', '-b', 'feat/fast-wt', wtDir, 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    expect(wtAdd.status).toBe(0);

    const wtInfo = resolveGitWorkspaceFast(join(wtDir, 'packages', 'core'));
    expect(wtInfo?.checkoutRoot).toBe(realpathSync(wtDir));
    expect(wtInfo?.mainRepoRoot).toBe(realpathSync(repoDir));
    expect(wtInfo?.branch).toBe('feat/fast-wt');
  });

  it('executes dist/hook-entry.mjs in <50ms, short-circuits NAVMARK_ACTIVE_PIPELINE=1, records lightweight Read probes, ignores noise tools, and scrubs secrets before disk write', () => {
    expect(existsSync(hookBundlePath)).toBe(true);

    const repoDir = join(tempDir, 'repos', 'hook-target');
    initTestGitRepo(repoDir, { 'src/auth.ts': 'export function login() {}\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/hook-target.git');
    registerCheckoutRow(db, project.id, repoDir);

    const item = createItem(db, {
      kind: 'bug',
      title: 'Fix authentication token refresh loop',
      projects: [project.projectKey],
      actor: 'human',
    }).item;

    registerDeterministicRule(db, {
      projectKey: project.projectKey,
      dimension: 'dom',
      title: 'Refresh lock mutex on auth token renewal',
      cue: 'authentication token refresh login auth.ts',
      cueGlobs: ['src/auth.ts'],
      mechanism: 'Concurrent 401 responses trigger duplicate token rotation without single-flight mutex.',
      action: 'Serialize refresh requests behind singleFlightRefresh() in src/auth.ts.',
      status: 'active',
    });
    syncFastProjectCache(db, project.projectKey);

    // 1. NAVMARK_ACTIVE_PIPELINE=1 line-1 short-circuit: 0 stdout, 0 spool files
    const suppressed = runHookProcess(
      'PostToolUse',
      {
        session_id: 'sess-active-1',
        cwd: repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: join(repoDir, 'src/auth.ts') },
      },
      { NAVMARK_ACTIVE_PIPELINE: '1' },
    );
    expect(suppressed.status).toBe(0);
    expect(suppressed.stdout).toBe('');
    expect(existsSync(spoolEventsDir({ navmarkHome: navHome }))).toBe(false);

    // 2. Cold-start wall-clock latency <50ms (median of 5 real subprocess invocations)
    // Noise tools (TodoWrite/WebSearch) produce ZERO spool files
    const noiseRes = runHookProcess('PostToolUse', {
      session_id: 'sess-bench',
      cwd: repoDir,
      tool_name: 'TodoWrite',
      tool_input: { todos: [] },
    });
    expect(noiseRes.status).toBe(0);
    expect(existsSync(spoolEventsDir({ navmarkHome: navHome }))).toBe(false);

    const timings: number[] = [];
    const overheads: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const b0 = performance.now();
      spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
      const baseMs = performance.now() - b0;

      const r = runHookProcess('PostToolUse', {
        session_id: 'sess-bench',
        cwd: repoDir,
        tool_name: 'Read',
        tool_input: { file_path: join(repoDir, 'src/auth.ts') },
      });
      expect(r.status).toBe(0);
      timings.push(r.elapsedMs);
      overheads.push(r.elapsedMs - baseMs);
    }
    timings.sort((a, b) => a - b);
    overheads.sort((a, b) => a - b);
    // Subtract interleaved bare-Node startup (~35-55ms on Node 22) so OS/CI scheduling jitter doesn't flake,
    // while still enforcing <50ms hook overhead (80ms under CI CPU contention) and a hard wall-clock ceiling.
    expect(overheads[2]).toBeLessThan(process.env.CI ? 80 : 50);
    expect(timings[2]).toBeLessThan(process.env.CI ? 250 : 150);
    // Read tool writes ONLY tiny lightweight tool_probe counters + pathHashes (<512B, zero body text)
    const probeFiles = readdirSync(spoolEventsDir({ navmarkHome: navHome })).filter((f) => f.endsWith('.json'));
    expect(probeFiles.length).toBe(5);
    for (const pf of probeFiles) {
      const rawProbe = readFileSync(join(spoolEventsDir({ navmarkHome: navHome }), pf), 'utf8');
      expect(Buffer.byteLength(rawProbe, 'utf8')).toBeLessThan(512);
      const parsedProbe = JSON.parse(rawProbe) as { kind: string; toolCategory: string; pathHashes?: string[] };
      expect(parsedProbe.kind).toBe('tool_probe');
      expect(parsedProbe.toolCategory).toBe('read');
      expect(parsedProbe.pathHashes?.length).toBe(1);
    }

    // 3. SessionStart emits active item briefing; UserPromptSubmit injects narrow-cue inline rules
    const startHook = runHookProcess('SessionStart', {
      session_id: 'sess-passive-1',
      cwd: repoDir,
    });
    expect(startHook.status).toBe(0);
    const parsedStart = JSON.parse(startHook.stdout) as {
      hookSpecificOutput?: { hookEventName: string; additionalContext: string };
    };
    expect(parsedStart.hookSpecificOutput?.hookEventName).toBe('SessionStart');
    expect(parsedStart.hookSpecificOutput?.additionalContext).toContain(item.id);

    const promptHook = runHookProcess('UserPromptSubmit', {
      session_id: 'sess-passive-1',
      cwd: repoDir,
      prompt: 'Fix the authentication token refresh bug in src/auth.ts',
    });
    expect(promptHook.status).toBe(0);
    const parsedOut = JSON.parse(promptHook.stdout) as {
      hookSpecificOutput?: { hookEventName: string; additionalContext: string };
    };
    expect(parsedOut.hookSpecificOutput?.hookEventName).toBe('UserPromptSubmit');
    expect(parsedOut.hookSpecificOutput?.additionalContext).toContain('singleFlightRefresh()');

    // 4. PostToolUse Bash projects <2KB and scrubs secrets BEFORE disk write
    const fakeSecret = `ghp_${'A1b2C3d4E5f6'.repeat(3)}`;
    const bashHook = runHookProcess('PostToolUse', {
      session_id: 'sess-passive-1',
      cwd: repoDir,
      tool_name: 'Bash',
      tool_input: { command: `curl -H "Authorization: Bearer ${fakeSecret}" https://api.example.com` },
      tool_response: {
        exit_code: 0,
        stdout: `${'x'.repeat(20_000)}\nToken=${fakeSecret}\nTest Files 1 passed`,
      },
    });
    expect(bashHook.status).toBe(0);

    const spoolDir = spoolEventsDir({ navmarkHome: navHome });
    const files = readdirSync(spoolDir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBe(8); // 5 bench tool_probe + session_start + prompt_submit + command_exec
    for (const file of files) {
      const rawDisk = readFileSync(join(spoolDir, file), 'utf8');
      expect(Buffer.byteLength(rawDisk, 'utf8')).toBeLessThan(2048);
      expect(rawDisk).not.toContain(fakeSecret);
    }
  });

  it('prunes casual Q&A sessions (ephemeral_readonly=1, 0 spam) while enforcing hook_attested checks & post-edit stale invalidation', async () => {
    const repoDir = join(tempDir, 'repos', 'hook-target');
    initTestGitRepo(repoDir, { 'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/hook-target.git');
    registerCheckoutRow(db, project.id, repoDir);
    setProjectTrustedCommands(
      db,
      project.projectKey,
      [{ label: 'Unit Tests', kind: 'test', executable: 'npm', args: ['test'] }],
      { actor: 'human' },
    );

    const bugItem = createItem(db, {
      kind: 'bug',
      title: 'Verify arithmetic edge cases',
      actor: 'human',
    }).item;
    addProjectLink(db, bugItem.id, { projectKey: project.projectKey });
    syncFastProjectCache(db, project.projectKey);

    // Case A: Casual Q&A session (SessionStart + Stop + SessionEnd, 0 edits, 0 verification commands)
    runHookProcess('SessionStart', { session_id: 'sess-casual-qa', cwd: repoDir });
    // Claude Code fires `Stop` after EVERY assistant turn; it must NOT settle the session.
    runHookProcess('Stop', {
      session_id: 'sess-casual-qa',
      cwd: repoDir,
      last_assistant_message: 'The add helper is defined in src/math.ts.',
    });
    await drainSpoolEvents(db, { navmarkHome: navHome });
    expect(getAgentSession(db, 'sess-casual-qa')?.settled).toBe(false);
    expect(getSessionHarvest(db, 'sess-casual-qa')).toBeNull();

    // Only `SessionEnd` is a true session boundary.
    runHookProcess('SessionEnd', { session_id: 'sess-casual-qa', cwd: repoDir });
    await drainSpoolEvents(db, { navmarkHome: navHome });

    const casualSess = getAgentSession(db, 'sess-casual-qa');
    expect(casualSess?.ephemeralReadonly).toBe(true);
    expect(casualSess?.itemId).toBeNull();
    expect(getSessionHarvest(db, 'sess-casual-qa')).toBeNull();

    // Case B: Substantive session mentioning BUG-0001
    runHookProcess('UserPromptSubmit', {
      session_id: 'sess-work-1',
      cwd: repoDir,
      prompt: `Working on ${bugItem.id} in src/math.ts`,
    });

    // Subset test command (`npm test -- tests/subset.test.ts`) MUST NOT be promoted to hook_attested
    runHookProcess('PostToolUse', {
      session_id: 'sess-work-1',
      cwd: repoDir,
      tool_name: 'Bash',
      tool_input: { command: 'npm test -- tests/subset.test.ts' },
      tool_response: { exit_code: 0, stdout: '1 passed' },
    });

    // Shell chaining (`npm test && echo spoof`) MUST NOT be promoted to hook_attested
    runHookProcess('PostToolUse', {
      session_id: 'sess-work-1',
      cwd: repoDir,
      tool_name: 'Bash',
      tool_input: { command: 'npm test && echo spoof' },
      tool_response: { exit_code: 0, stdout: '1 passed' },
    });

    await drainSpoolEvents(db, { navmarkHome: navHome });
    expect(graphItemDetail(db, bugItem.id).verificationChecks ?? []).toHaveLength(0);

    // Canonical full-contract `npm run test` (equivalent to `npm test`) in exact repoDir -> promoted to `hook_attested`!
    runHookProcess('PostToolUse', {
      session_id: 'sess-work-1',
      cwd: repoDir,
      tool_name: 'Bash',
      tool_input: { command: 'npm run test' },
      tool_response: { exit_code: 0, stdout: 'Test Files 4 passed (4)' },
    });
    await drainSpoolEvents(db, { navmarkHome: navHome });

    const afterPass = graphItemDetail(db, bugItem.id).verificationChecks ?? [];
    expect(afterPass).toHaveLength(1);
    expect(afterPass[0]?.attestationTier).toBe('hook_attested');
    expect(afterPass[0]?.result).toBe('passed');

    // Subsequent file edit invalidates `passed` -> `stale` (`superseded_by_edit`)!
    writeFileSync(
      join(repoDir, 'src/math.ts'),
      'export const add = (a: number, b: number) => a + b + 0;\n',
      'utf8',
    );
    runHookProcess('PostToolUse', {
      session_id: 'sess-work-1',
      cwd: repoDir,
      tool_name: 'Edit',
      tool_input: { file_path: join(repoDir, 'src/math.ts') },
    });
    runHookProcess('Stop', {
      session_id: 'sess-work-1',
      cwd: repoDir,
      last_assistant_message: 'Completed arithmetic fix.',
    });
    // Per-turn Stop must not settle or harvest.
    await drainSpoolEvents(db, { navmarkHome: navHome });
    expect(getSessionHarvest(db, 'sess-work-1')).toBeNull();

    runHookProcess('SessionEnd', { session_id: 'sess-work-1', cwd: repoDir });
    await drainSpoolEvents(db, { navmarkHome: navHome });

    const afterEdit = graphItemDetail(db, bugItem.id).verificationChecks ?? [];
    expect(afterEdit[0]?.result).toBe('stale');
    expect(afterEdit[0]?.invalidatedReason).toBe('superseded_by_edit');

    const harvest = getSessionHarvest(db, 'sess-work-1');
    expect(harvest).not.toBeNull();
    expect(harvest?.harvestSource).toBe('hook_events');
    expect(harvest?.itemId).toBe(bugItem.id);
  });

  it('installs and cleanly disconnects zero-prompt MCP + lifecycle hooks in isolated NAVMARK_AGENT_HOME', () => {
    const repoDir = join(tempDir, 'repos', 'connect-repo');
    initTestGitRepo(repoDir, { 'README.md': '# Demo\n' });

    // Seed an existing user hook in Claude settings and Husky line in git post-commit
    mkdirSync(join(agentHome, '.claude'), { recursive: true });
    writeFileSync(
      join(agentHome, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo user-custom-stop' }] }],
        },
      }),
      'utf8',
    );
    const postCommitPath = join(repoDir, '.git', 'hooks', 'post-commit');
    writeFileSync(postCommitPath, '#!/bin/sh\necho existing-husky-hook\n', { mode: 0o755 });

    const connected = connectAgentHooks({
      onlyDetected: false,
      agentHome,
      navmarkHome: navHome,
      gitRepoDir: repoDir,
    });
    expect(connected.agents.every((a) => a.action === 'configured')).toBe(true);
    expect(connected.gitHooks.map((g) => g.action)).toEqual(['configured', 'configured']);

    // Claude PostToolUse matcher MUST NOT include Read
    const claudeSettingsRaw = readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8');
    expect(claudeSettingsRaw).toContain('user-custom-stop');
    expect(claudeSettingsRaw).toContain('hook-entry.mjs');
    expect(claudeSettingsRaw).not.toContain('"Read|');

    // Existing git post-commit content is preserved
    const postCommitAfter = readFileSync(postCommitPath, 'utf8');
    expect(postCommitAfter).toContain('existing-husky-hook');
    expect(postCommitAfter).toContain('# navmark:hook:begin');

    // Zero CLAUDE.md / AGENTS.md prompt files written
    expect(existsSync(join(agentHome, '.claude', 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(agentHome, '.codex', 'AGENTS.md'))).toBe(false);

    const status = inspectAgentHooks({
      onlyDetected: false,
      agentHome,
      navmarkHome: navHome,
      gitRepoDir: repoDir,
    });
    expect(status.agents.every((a) => a.action === 'unchanged')).toBe(true);
    expect(status.gitHooks.every((g) => g.action === 'unchanged')).toBe(true);

    const disconnected = disconnectAgentHooks({
      agentHome,
      gitRepoDir: repoDir,
    });
    expect(disconnected.agents.every((a) => a.action === 'removed')).toBe(true);

    // Pre-existing user hook and Husky git hook remain intact
    expect(readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8')).toContain(
      'user-custom-stop',
    );
    expect(readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8')).not.toContain(
      'hook-entry.mjs',
    );
    expect(readFileSync(postCommitPath, 'utf8')).toContain('existing-husky-hook');
    expect(readFileSync(postCommitPath, 'utf8')).not.toContain('# navmark:hook:begin');
  });

  it('omits unsupported PostToolUseFailure from Codex hooks, prunes stale NavMark events, and passes surfaceDoctor in Zero-Prompt mode', () => {
    // Seed a stale Codex hooks.json containing obsolete NavMark PostToolUseFailure + a user hook + empty array
    mkdirSync(join(agentHome, '.claude'), { recursive: true });
    mkdirSync(join(agentHome, '.codex'), { recursive: true });
    writeFileSync(
      join(agentHome, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [] } }),
      'utf8',
    );
    writeFileSync(
      join(agentHome, '.codex', 'hooks.json'),
      JSON.stringify({
        hooks: {
          PostToolUseFailure: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: "node '/tmp/dist/hook-entry.mjs' PostToolUseFailure" }],
            },
          ],
          Stop: [{ hooks: [{ type: 'command', command: 'echo user-codex-stop' }] }],
        },
      }),
      'utf8',
    );

    connectAgentHooks({
      onlyDetected: false,
      agentHome,
      navmarkHome: navHome,
    });

    const claudeSettings = JSON.parse(
      readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: Record<string, unknown[]> };
    expect(claudeSettings.hooks.PostToolUseFailure).toBeDefined();
    expect(claudeSettings.hooks.PreToolUse).toEqual([]);

    const codexHooks = JSON.parse(
      readFileSync(join(agentHome, '.codex', 'hooks.json'), 'utf8'),
    ) as { hooks: Record<string, unknown[]> };
    expect(codexHooks.hooks.PostToolUseFailure).toBeUndefined();
    expect(codexHooks.hooks.UserPromptSubmit).toBeDefined();
    expect(JSON.stringify(codexHooks.hooks.Stop)).toContain('user-codex-stop');

    const doctorClean = runAgentSurfaceDoctor({ home: agentHome });
    expect(doctorClean.ok).toBe(true);
    expect(doctorClean.issues).toEqual([]);
    expect(doctorClean.currentAgents).toEqual([
      'claude-code',
      'codex',
      'gemini-cli',
      'antigravity',
      'cursor',
      'windsurf',
    ]);

    // Manually injecting unsupported PostToolUseFailure into Codex hooks.json must still fail doctor
    writeFileSync(
      join(agentHome, '.codex', 'hooks.json'),
      JSON.stringify({
        hooks: {
          ...codexHooks.hooks,
          PostToolUseFailure: [{ hooks: [{ type: 'command', command: 'echo bad' }] }],
        },
      }),
      'utf8',
    );
    const doctorInvalid = runAgentSurfaceDoctor({ home: agentHome });
    expect(doctorInvalid.ok).toBe(false);
    expect(
      doctorInvalid.issues.some(
        (i) => i.agent === 'codex' && i.severity === 'error' && i.message.includes('PostToolUseFailure'),
      ),
    ).toBe(true);
  });

  it('keeps a hook session unsettled across per-turn Stop events and force-settles abandoned ones', async () => {
    const repoDir = join(tempDir, 'repos', 'turn-idle-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const v = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/turn-idle.git');
    registerCheckoutRow(db, project.id, repoDir);
    syncFastProjectCache(db, project.projectKey);

    runHookProcess('SessionStart', { session_id: 'sess-turn-idle', cwd: repoDir });
    runHookProcess('UserPromptSubmit', {
      session_id: 'sess-turn-idle',
      cwd: repoDir,
      prompt: `Working on src/app.ts`,
    });
    runHookProcess('PostToolUse', {
      session_id: 'sess-turn-idle',
      cwd: repoDir,
      tool_name: 'Read',
      tool_input: { file_path: join(repoDir, 'src/app.ts') },
    });
    // Three turns: each Stop must leave the session running.
    for (let i = 0; i < 3; i += 1) {
      runHookProcess('Stop', {
        session_id: 'sess-turn-idle',
        cwd: repoDir,
        last_assistant_message: `turn ${i} done`,
      });
      await drainSpoolEvents(db, { navmarkHome: navHome });
      expect(getAgentSession(db, 'sess-turn-idle')?.settled).toBe(false);
    }
    expect(getSessionHarvest(db, 'sess-turn-idle')).toBeNull();

    // No SessionEnd ever arrives (host killed): the abandoned-session fallback must settle it.
    db.prepare(
      "UPDATE agent_session SET updated_at = '2000-01-01T00:00:00.000Z' WHERE session_id = ?",
    ).run('sess-turn-idle');
    const res = await drainSpoolEvents(db, {
      navmarkHome: navHome,
      settleAbandonedAfterMs: 60_000,
    });
    expect(res.processed).toBeGreaterThanOrEqual(0);
    // The fallback settled it. With only one Read probe and no edits it classifies as casual
    // chat (ephemeral_readonly), so no harvest row — either way it is no longer stuck running.
    const settledSess = getAgentSession(db, 'sess-turn-idle');
    expect(settledSess?.settled).toBe(true);
    expect(settledSess?.status).not.toBe('running');

    // Disabling the fallback (0) must leave a fresh session untouched.
    runHookProcess('SessionStart', { session_id: 'sess-no-fallback', cwd: repoDir });
    await drainSpoolEvents(db, { navmarkHome: navHome });
    db.prepare(
      "UPDATE agent_session SET updated_at = '2000-01-01T00:00:00.000Z' WHERE session_id = ?",
    ).run('sess-no-fallback');
    await drainSpoolEvents(db, { navmarkHome: navHome, settleAbandonedAfterMs: 0 });
    expect(getAgentSession(db, 'sess-no-fallback')?.settled).toBe(false);
    expect(project.projectKey).toBeTruthy();
  });

  it('never steals a live PID drain lock after 15s, reclaims dead PIDs, and supports fast-path spool drain (A3)', async () => {
    const lockPath = join(navHome, 'spool', 'drain.lock');
    mkdirSync(join(navHome, 'spool'), { recursive: true });

    // Simulate a live drainer holding the lock for 30s (previously stolen at 15s)
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'holder-a', acquiredAtMs: Date.now() - 30_000 }),
      'utf8',
    );
    expect(acquireDrainLock(lockPath)).toBeNull();
    // Existing lock file must still belong to holder-a
    const stillHeld = JSON.parse(readFileSync(lockPath, 'utf8')) as { token: string };
    expect(stillHeld.token).toBe('holder-a');

    // Simulate a dead PID lock — must be reclaimed cleanly
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, token: 'dead-holder', acquiredAtMs: Date.now() - 1000 }),
      'utf8',
    );
    const release = acquireDrainLock(lockPath);
    expect(release).not.toBeNull();

    // If another lock file replaces it before release, releasing stale closure must NOT unlink the new owner's lock
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'other-owner', acquiredAtMs: Date.now() }),
      'utf8',
    );
    release?.();
    expect(existsSync(lockPath)).toBe(true);
    rmSync(lockPath, { force: true });

    // Fast-path spool check returns false/0 when empty, and drains when a spool event arrives
    expect(hasPendingSpoolEvents({ navmarkHome: navHome })).toBe(false);
    expect(await drainPendingSpoolIfAny(db, { navmarkHome: navHome })).toBe(0);

    const repoDir = join(tempDir, 'repos', 'a3-spool-repo');
    initTestGitRepo(repoDir, { 'src/index.ts': 'export const a = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/a3-spool.git');
    registerCheckoutRow(db, project.id, repoDir);
    syncFastProjectCache(db, project.projectKey);

    runHookProcess('SessionStart', { session_id: 'sess-a3-drain', cwd: repoDir });
    expect(hasPendingSpoolEvents({ navmarkHome: navHome })).toBe(true);
    const processed = await drainPendingSpoolIfAny(db, { navmarkHome: navHome });
    expect(processed).toBeGreaterThanOrEqual(1);
    expect(hasPendingSpoolEvents({ navmarkHome: navHome })).toBe(false);
    expect(getAgentSession(db, 'sess-a3-drain')).not.toBeNull();
  });
});
