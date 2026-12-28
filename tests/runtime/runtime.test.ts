import { EventEmitter } from 'node:events';
import { spawnSync, type ChildProcess } from 'node:child_process';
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
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import {
  getAgentSession,
  listAgentSessions,
  updateAgentSessionStatus,
  upsertAgentSession,
} from '../../src/domain/agentSessions.js';
import {
  getDualTokenSummary,
  listAutomationSteps,
  setDailyAgentTokenLimit,
} from '../../src/domain/automationAudit.js';
import { registerDeterministicRule } from '../../src/domain/experienceDistill.js';
import { graphItemDetail } from '../../src/domain/graph.js';
import { ingestInboxBatch, listInboxEvents } from '../../src/domain/inbox.js';
import { createItem } from '../../src/domain/items.js';
import { addProjectByRemote, setProjectTrustedCommands } from '../../src/domain/projects.js';
import { listRuleEvaluationsForSession } from '../../src/domain/ruleAttribution.js';
import { getSessionHarvest } from '../../src/domain/sessionHarvest.js';
import { createRuntimeContext, loadPluginRegistry } from '../../src/plugins/index.js';
import {
  abortManagedRuntimeSession,
  acquireExecutionWorkspace,
  createClaudeCliRuntime,
  createCodexCliRuntime,
  dispatchInboxEventToRuntime,
  installReadOnlyGitHooksGuard,
  isManagedRuntimeSessionAbortable,
  listManagedWorktrees,
  mergeManagedWorktree,
  runAgentPipeline,
  setWorktreePolicy,
  startManagedRuntimeSession,
  sweepFinishedCleanWorktrees,
  syncExternalRuntimeSessions,
  type AgentRuntimePlugin,
  type SpawnProcessFn,
  type StageExecutionRequest,
} from '../../src/runtime/index.js';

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
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/runtime-repo.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init runtime repo']);
}

function registerCheckoutRow(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-16T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoPath), now, now, now);
}

function createFakeChildProcess(handler: (stdinText: string) => {
  stdoutLines?: string[];
  stderrText?: string;
  exitCode?: number;
}): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 99999,
    kill: () => true,
  });

  let inputBuf = '';
  stdin.setEncoding('utf8');
  stdin.on('data', (chunk: string) => {
    inputBuf += chunk;
  });
  stdin.on('finish', () => {
    queueMicrotask(() => {
      const res = handler(inputBuf);
      if (res.stderrText) stderr.write(res.stderrText);
      stderr.end();
      for (const line of res.stdoutLines ?? []) {
        stdout.write(`${line}\n`);
      }
      stdout.end();
      emitter.emit('close', res.exitCode ?? 0);
    });
  });

  return emitter;
}

describe('Host-Driven AgentRuntimePlugin SPI, Git Guards, Worktree Quotas & Multi-Stage PipelineRunner', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-runtime-test-'));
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

  it('blocks real git push via GIT_CONFIG_COUNT core.hooksPath while writing 0 bytes inside .git and chaining pre-commit', () => {
    const bareRemote = join(tempDir, 'remote.git');
    mkdirSync(bareRemote, { recursive: true });
    expect(spawnSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareRemote }).status).toBe(0);

    const repoDir = join(tempDir, 'repos', 'guarded-repo');
    initTestGitRepo(repoDir, { 'hello.txt': 'v1\n' });
    spawnSync('git', ['remote', 'set-url', 'origin', bareRemote], { cwd: repoDir });

    // Seed an executable pre-commit hook in repo/.git/hooks
    const repoPreCommit = join(repoDir, '.git', 'hooks', 'pre-commit');
    const markerFile = join(tempDir, 'pre-commit-ran.txt');
    writeFileSync(repoPreCommit, `#!/bin/sh\necho ran > "${markerFile}"\n`, { mode: 0o755 });
    const gitConfigBefore = readFileSync(join(repoDir, '.git', 'config'), 'utf8');

    const externalHooksDir = join(navHome, 'run-context', 'rk1', 'git-hooks');
    const guard = installReadOnlyGitHooksGuard(externalHooksDir, repoDir, {});

    // Zero bytes changed in repo/.git/config and zero pre-push written in repo/.git/hooks
    expect(readFileSync(join(repoDir, '.git', 'config'), 'utf8')).toBe(gitConfigBefore);
    expect(existsSync(join(repoDir, '.git', 'hooks', 'pre-push'))).toBe(false);
    expect(guard.chainedHooks).toContain('pre-commit');

    const guardedEnv = { ...process.env, ...guard.envOverrides };

    // Local commit succeeds AND chains repo's existing pre-commit hook
    writeFileSync(join(repoDir, 'hello.txt'), 'v2\n', 'utf8');
    const commitRes = spawnSync('git', ['commit', '-am', 'feat: local change'], {
      cwd: repoDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(commitRes.status).toBe(0);
    expect(existsSync(markerFile)).toBe(true);

    // git push is hard-blocked by 0o555 pre-push guard!
    const pushRes = spawnSync('git', ['push', 'origin', 'main'], {
      cwd: repoDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(pushRes.status).not.toBe(0);
    expect(pushRes.stderr).toContain('NavMark Guard: git push is blocked');

    // The `core.hooksPath` hook alone is bypassable: `-c core.hooksPath=` and `--no-verify` both
    // skip it (both were verified to push successfully before the PATH shim was added). The shim
    // intercepts the `git` command itself, so these must be blocked too.
    for (const bypassArgs of [
      ['-c', 'core.hooksPath=', 'push', 'origin', 'main'],
      ['push', '--no-verify', 'origin', 'main'],
    ]) {
      const bypass = spawnSync('git', bypassArgs, {
        cwd: repoDir,
        env: guardedEnv,
        encoding: 'utf8',
      });
      expect(bypass.status).not.toBe(0);
      expect(bypass.stderr).toContain('NavMark Guard: git push is blocked');
    }

    // Non-push git commands still work through the shim.
    const statusRes = spawnSync('git', ['status', '--porcelain'], {
      cwd: repoDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(statusRes.status).toBe(0);
  });

  it('allocates isolated worktrees when primary checkout is dirty, downgrades to read-only on quota exhaustion, and sweeps clean finished worktrees', async () => {
    const repoDir = join(tempDir, 'repos', 'wt-repo');
    initTestGitRepo(repoDir, { 'src/main.ts': 'export const x = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/runtime-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    // 1. Clean checkout in 'auto' mode reuses primary checkout
    const cleanWs = await acquireExecutionWorkspace(db, {
      projectKey: project.projectKey,
      repoRoot: repoDir,
      mode: 'auto',
      navmarkHome: navHome,
    });
    expect(cleanWs.isManagedWorktree).toBe(false);
    expect(cleanWs.downgradedReadOnly).toBe(false);
    expect(cleanWs.cwd).toBe(realpathSync(repoDir));

    const wtItem1 = createItem(db, {
      kind: 'bug',
      title: 'Isolated worktree item 1',
      projects: [project.projectKey],
      actor: 'human',
    }).item;
    const wtItem2 = createItem(db, {
      kind: 'bug',
      title: 'Isolated worktree item 2',
      projects: [project.projectKey],
      actor: 'human',
    }).item;

    // 2. Dirty primary checkout in 'auto' mode isolates into managed git worktree
    writeFileSync(join(repoDir, 'UNTRACKED_WIP.md'), 'user local draft\n', 'utf8');
    setWorktreePolicy(db, { maxPerRepo: 1, maxGlobal: 2, autoCleanCleanFinished: false });

    const isolatedWs = await acquireExecutionWorkspace(db, {
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: wtItem1.id,
      mode: 'auto',
      navmarkHome: navHome,
    });
    expect(isolatedWs.isManagedWorktree).toBe(true);
    expect(isolatedWs.downgradedReadOnly).toBe(false);
    expect(isolatedWs.worktreePath).toBeTruthy();
    expect(existsSync(join(isolatedWs.worktreePath!, 'UNTRACKED_WIP.md'))).toBe(false);

    // 3. Second request while maxPerRepo=1 is full gracefully downgrades to read-only + logs warning step
    const quotaFullWs = await acquireExecutionWorkspace(db, {
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: wtItem2.id,
      mode: 'auto',
      navmarkHome: navHome,
    });
    expect(quotaFullWs.isManagedWorktree).toBe(false);
    expect(quotaFullWs.downgradedReadOnly).toBe(true);
    expect(quotaFullWs.downgradeReason).toContain('quota reached');
    expect(
      listAutomationSteps(db, { module: 'agent_execution' }).some(
        (s) => s.action === 'worktree_quota_downgrade_readonly' && s.status === 'warning',
      ),
    ).toBe(true);

    // 4. Mark worktree ready_cleanup and sweep cleanly
    db.prepare(`UPDATE managed_worktree SET status = 'ready_cleanup' WHERE id = ?`).run(
      isolatedWs.managedWorktree!.id,
    );
    const swept = await sweepFinishedCleanWorktrees(db, { projectKey: project.projectKey });
    expect(swept.swept).toBe(1);
    expect(listManagedWorktrees(db, { status: 'cleaned' })).toHaveLength(1);
  });

  it('spawns ClaudeCliRuntime and CodexCliRuntime with exact empirically verified CLI flags and parses structured outputs + token usage', async () => {
    const claudeCalls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv; stdin: string }> = [];
    const claudeSpawn: SpawnProcessFn = (_cmd, args, opts) =>
      createFakeChildProcess((stdinText) => {
        claudeCalls.push({ args, env: opts.env, stdin: stdinText });
        return {
          stdoutLines: [
            JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-42' }),
            JSON.stringify({
              type: 'result',
              session_id: 'claude-sess-42',
              structured_output: {
                summary: 'Patched parser',
                rootCauseMechanism: 'Off-by-one slice',
                touchedFiles: ['src/parser.ts'],
                openedRuleIds: [3],
                detours: [],
              },
              usage: {
                input_tokens: 1200,
                output_tokens: 340,
                cache_read_input_tokens: 500,
              },
            }),
          ],
        };
      });

    const claude = createClaudeCliRuntime({ spawnImpl: claudeSpawn });
    const ctx = createRuntimeContext(db, 'claude-cli', { navmarkHome: navHome });
    const baseReq: Omit<StageExecutionRequest, 'readOnly' | 'stage'> = {
      runId: 'run-1',
      itemId: 'BUG-0001',
      projectKey: 'github.com/acme-oss/runtime-repo',
      cwd: tempDir,
      runContextDir: join(navHome, 'run-context', 'rc1'),
      gitHooksDir: join(navHome, 'run-context', 'rc1', 'git-hooks'),
      missionPrompt: 'Fix parser bug',
      outputSchema: { type: 'object' },
      abortSignal: new AbortController().signal,
    };

    // Claude readOnly: true
    await claude.executeStage({ ...baseReq, stage: 'forensic', readOnly: true }, ctx);
    expect(claudeCalls[0]!.args).toContain('--verbose');
    expect(claudeCalls[0]!.args).toContain('stream-json');
    expect(claudeCalls[0]!.args).toContain('plan');
    expect(claudeCalls[0]!.args).toContain('Edit,Write,MultiEdit,Bash');
    expect(claudeCalls[0]!.env.NAVMARK_ACTIVE_PIPELINE).toBe('1');
    expect(claudeCalls[0]!.env.GIT_CONFIG_COUNT).toBe('1');

    // Claude readOnly: false + resume
    const claudeEditRes = await claude.executeStage(
      {
        ...baseReq,
        stage: 'edit',
        readOnly: false,
        resumeExternalSessionId: 'claude-sess-42',
      },
      ctx,
    );
    expect(claudeCalls[1]!.args).toContain('acceptEdits');
    expect(claudeCalls[1]!.args).toContain('Read,Grep,Glob,Edit,Write,MultiEdit,Bash');
    expect(claudeCalls[1]!.args).toContain('--resume');
    expect(claudeCalls[1]!.args).toContain('claude-sess-42');
    expect(claudeEditRes.externalSessionId).toBe('claude-sess-42');
    expect(claudeEditRes.usage).toEqual({
      promptTokens: 1200,
      completionTokens: 340,
      cachedTokens: 500,
      estimated: false,
    });

    // Codex CLI: NEVER passes --add-dir; omits --cd and --sandbox on `exec resume`!
    const codexCalls: Array<{ args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
    const codexSpawn: SpawnProcessFn = (_cmd, args, opts) =>
      createFakeChildProcess(() => {
        codexCalls.push({ args, cwd: opts.cwd, env: opts.env });
        const outIdx = args.indexOf('-o');
        if (outIdx >= 0 && args[outIdx + 1]) {
          writeFileSync(
            args[outIdx + 1]!,
            JSON.stringify({
              verdict: 'pass',
              summary: 'Clean implementation',
              findings: [],
              openedRuleIds: [],
            }),
            'utf8',
          );
        }
        return {
          stdoutLines: [
            JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-99' }),
            JSON.stringify({
              type: 'turn.completed',
              usage: { input_tokens: 900, cached_input_tokens: 200, output_tokens: 180 },
            }),
          ],
        };
      });

    const codex = createCodexCliRuntime({ spawnImpl: codexSpawn, tempRootDir: tempDir });
    const codexCtx = createRuntimeContext(db, 'codex-cli', { navmarkHome: navHome });

    const codexFresh = await codex.executeStage(
      { ...baseReq, stage: 'review', readOnly: true },
      codexCtx,
    );
    expect(codexCalls[0]!.args.slice(0, 2)).toEqual(['exec', '--cd']);
    expect(codexCalls[0]!.args).toContain('read-only');
    expect(codexCalls[0]!.args).not.toContain('--add-dir');
    expect(codexFresh.externalSessionId).toBe('codex-thread-99');
    expect(codexFresh.usage.promptTokens).toBe(900);
    expect(codexFresh.usage.estimated).toBe(false);

    await codex.executeStage(
      {
        ...baseReq,
        stage: 'edit',
        readOnly: false,
        resumeExternalSessionId: 'codex-thread-99',
      },
      codexCtx,
    );
    expect(codexCalls[1]!.args.slice(0, 3)).toEqual(['exec', 'resume', 'codex-thread-99']);
    expect(codexCalls[1]!.args).not.toContain('--cd');
    expect(codexCalls[1]!.args).not.toContain('--sandbox');
    expect(codexCalls[1]!.args).not.toContain('--add-dir');
    expect(codexCalls[1]!.cwd).toBe(tempDir);
  });

  it('orchestrates forensic -> edit -> host_verify retry -> review block -> rework -> host_clean_commit -> session_harvest + child quota archiving', async () => {
    const repoDir = join(tempDir, 'repos', 'pipeline-repo');
    initTestGitRepo(repoDir, {
      'src/calc.ts': 'export const divide = (a: number, b: number) => a / b;\n',
      'scripts/check-calc.mjs':
        'import { readFileSync } from "node:fs"; const code = readFileSync("src/calc.ts", "utf8"); if (!code.includes("b === 0")) { console.error("Missing zero divisor check"); process.exit(1); } console.log("1 passed");\n',
      'USER_LOCAL_DIRTY.txt': 'tracked initial\n',
    });
    // Dirty the user's primary checkout before launching pipeline!
    writeFileSync(join(repoDir, 'USER_LOCAL_DIRTY.txt'), 'user unsaved edits\n', 'utf8');

    const project = addProjectByRemote(db, 'https://github.com/acme-oss/runtime-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    // Real Host trusted command running `node scripts/check-calc.mjs` (shell: false) against the workspace!
    setProjectTrustedCommands(
      db,
      project.projectKey,
      [
        {
          label: 'Zero-Division Guard Check',
          kind: 'test',
          executable: 'node',
          args: ['scripts/check-calc.mjs'],
        },
      ],
      { actor: 'human' },
    );

    const rule = registerDeterministicRule(db, {
      projectKey: project.projectKey,
      dimension: 'dom',
      title: 'Throw RangeError on zero divisor',
      cue: 'divide zero divisor calc.ts',
      cueGlobs: ['src/calc.ts'],
      mechanism: 'Silent Infinity propagation corrupts downstream ledger totals.',
      action: 'Throw new RangeError("Division by zero") when b === 0.',
      status: 'active',
    });

    const bug = createItem(db, {
      kind: 'bug',
      title: 'Fix divide() zero divisor handling in src/calc.ts',
      description: 'divide(10, 0) returns Infinity instead of throwing RangeError.',
      projects: [project.projectKey],
      actor: 'human',
    }).item;

    const archivedIds: string[] = [];
    let editCallNum = 0;
    let reviewCallNum = 0;

    const mockRuntime: AgentRuntimePlugin = {
      id: 'mock-control-plane',
      displayName: { en: 'Mock Control Plane', 'zh-CN': '模拟运行时' },
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: true,
        enforcesReadOnlySandbox: true,
        openDesktopApp: false,
        archiveQuotaRelease: true,
        subSessionRoles: true,
        externalSessionSync: false,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async archiveSession(sessionId) {
        archivedIds.push(sessionId);
      },
      async executeStage<T>(req: StageExecutionRequest) {
        if (req.stage === 'forensic') {
          expect(req.readOnly).toBe(true);
          return {
            externalSessionId: 'sess-forensic-1',
            structured: {
              hypothesis: 'src/calc.ts lacks b === 0 guard.',
              keyEvidence: ['src/calc.ts:1'],
              suspectFiles: ['src/calc.ts'],
              logSources: [],
              openedRuleIds: [rule.id],
            } as unknown as T,
            rawLastMessage: '',
            usage: { promptTokens: 400, completionTokens: 120, cachedTokens: 0, estimated: false },
          };
        }

        if (req.stage === 'edit') {
          editCallNum += 1;
          expect(req.readOnly).toBe(false);
          if (editCallNum === 1) {
            // Attempt 1: forgets `b === 0` check -> will fail real `host_verify`!
            writeFileSync(
              join(req.cwd, 'src/calc.ts'),
              'export const divide = (a: number, b: number) => Number(a / b);\n',
              'utf8',
            );
          } else if (editCallNum === 2) {
            // Attempt 2 (resumed after host_verify failure): passes host_verify, but returns 0 instead of RangeError -> review will BLOCK!
            expect(req.resumeExternalSessionId).toBe('sess-main-edit-1');
            expect(req.missionPrompt).toContain('Missing zero divisor check');
            writeFileSync(
              join(req.cwd, 'src/calc.ts'),
              'export const divide = (a: number, b: number) => (b === 0 ? 0 : a / b);\n',
              'utf8',
            );
          } else {
            // Attempt 3 (resumed after adversarial review block): throws RangeError -> passes host_verify AND review!
            expect(req.resumeExternalSessionId).toBe('sess-main-edit-1');
            expect(req.missionPrompt).toContain('Throw RangeError instead of returning 0');
            writeFileSync(
              join(req.cwd, 'src/calc.ts'),
              'export const divide = (a: number, b: number) => { if (b === 0) throw new RangeError("Division by zero"); return a / b; };\n',
              'utf8',
            );
          }
          return {
            externalSessionId: 'sess-main-edit-1',
            structured: {
              summary: `Edit pass #${editCallNum}`,
              rootCauseMechanism: 'Missing zero check in divide()',
              touchedFiles: ['src/calc.ts'],
              openedRuleIds: [rule.id],
              detours: [],
            } as unknown as T,
            rawLastMessage: '',
            usage: { promptTokens: 600, completionTokens: 200, cachedTokens: 100, estimated: false },
          };
        }

        // Review stage
        reviewCallNum += 1;
        expect(req.readOnly).toBe(true);
        const diffOnDisk = readFileSync(join(req.runContextDir, 'REVIEW.diff'), 'utf8');
        expect(diffOnDisk).toContain('src/calc.ts');
        if (reviewCallNum === 1) {
          return {
            externalSessionId: 'sess-review-1',
            structured: {
              verdict: 'block',
              summary: 'Returning 0 on zero division violates RULE-' + rule.id,
              findings: [
                {
                  severity: 'must_fix',
                  file: 'src/calc.ts',
                  summary: 'Throw RangeError instead of returning 0 when b === 0.',
                },
              ],
              openedRuleIds: [rule.id],
            } as unknown as T,
            rawLastMessage: '',
            usage: { promptTokens: 500, completionTokens: 150, cachedTokens: 0, estimated: false },
          };
        }
        return {
          externalSessionId: 'sess-review-2',
          structured: {
            verdict: 'pass',
            summary: 'RangeError thrown cleanly on b === 0.',
            findings: [],
            openedRuleIds: [rule.id],
          } as unknown as T,
          rawLastMessage: '',
          usage: { promptTokens: 450, completionTokens: 90, cachedTokens: 0, estimated: false },
        };
      },
    };

    const result = await runAgentPipeline(db, {
      runtime: mockRuntime,
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: bug.id,
      enableForensic: true,
      enableReview: true,
      autoCommit: 'on_pass',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(result.status).toBe('succeeded');
    expect(result.workspace?.isManagedWorktree).toBe(true);
    expect(result.verifyRetriesUsed).toBe(1);
    expect(result.reworkRoundsUsed).toBe(1);
    expect(result.initialReviewVerdict).toBe('block');
    expect(result.finalReviewVerdict).toBe('pass');
    expect(result.allVerifyPassed).toBe(true);
    expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.committedFiles).toEqual(['src/calc.ts']);

    // Settled forensic + review child sessions were immediately archived to free runtime quota!
    expect(archivedIds).toEqual(['sess-forensic-1', 'sess-review-1', 'sess-review-2']);

    // User's primary checkout dirty file was NEVER touched or committed!
    expect(readFileSync(join(repoDir, 'USER_LOCAL_DIRTY.txt'), 'utf8')).toBe('user unsaved edits\n');
    expect(readFileSync(join(repoDir, 'src/calc.ts'), 'utf8')).toBe(
      'export const divide = (a: number, b: number) => a / b;\n',
    );

    // Host-attested verification check recorded on item
    const itemChecks = graphItemDetail(db, bug.id).verificationChecks ?? [];
    expect(itemChecks.some((c) => c.attestationTier === 'host_attested' && c.result === 'passed')).toBe(
      true,
    );

    // Session harvest & dual-ledger token accounting recorded
    const harvest = getSessionHarvest(db, 'sess-main-edit-1');
    expect(harvest?.harvestSource).toBe('structured_schema');
    expect(harvest?.forensicBrief?.hypothesis).toContain('b === 0');
    expect(harvest?.reviewFindings.some((f) => f.fixedInRework === true)).toBe(true);
    expect(harvest?.commitShas).toContain(result.commitSha);

    const ruleEvals = listRuleEvaluationsForSession(db, 'sess-main-edit-1');
    expect(ruleEvals.some((r) => r.ruleId === rule.id && r.actuallyRead === true)).toBe(true);

    const tokens = getDualTokenSummary(db);
    expect(tokens.agentRuntime.todayUsed).toBeGreaterThan(2000);
    expect(tokens.brain.todayUsed).toBe(0);

    // Verify daily auto-dispatch circuit breaker blocks `navmark_auto` when limit exceeded
    setDailyAgentTokenLimit(db, 100);
    const cbRes = await runAgentPipeline(db, {
      runtime: mockRuntime,
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: bug.id,
      origin: 'navmark_auto',
      navmarkHome: navHome,
    });
    expect(cbRes.status).toBe('circuit_broken');
    expect(cbRes.sessionId).toBeNull();
  });

  it('dispatches inbox events with out-of-tx notifications and syncs external bidirectional control-plane session trees', async () => {
    const repoDir = join(tempDir, 'repos', 'ext-sync-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const ready = true;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/runtime-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    const ackEvents: string[] = [];
    let reclaimedCount = 0;

    const externalControlPlane: AgentRuntimePlugin = {
      id: 'ext-bidirectional',
      displayName: { en: 'External Control Plane', 'zh-CN': '外部控制面' },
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
      async executeStage<T>() {
        return {
          externalSessionId: 'ext-dispatched-1',
          structured: {
            summary: 'Handled via external control plane',
            rootCauseMechanism: 'Config flag',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
          } as unknown as T,
          rawLastMessage: 'Done',
          usage: { promptTokens: 100, completionTokens: 50, cachedTokens: 0, estimated: true },
        };
      },
      async getQuotaSummary() {
        return {
          runtimeId: 'ext-bidirectional',
          activeSessions: 8,
          maxSessions: 8,
          archivableIdleSessions: 2,
        };
      },
      async reclaimQuota(neededSlots) {
        reclaimedCount += neededSlots;
        return neededSlots;
      },
      async syncExternalSessions(syncCtx) {
        syncCtx.upsertExternalSession({
          sessionId: 'ext-parent-10',
          sessionRole: 'main',
          projectKey: project.projectKey,
          cwd: repoDir,
          title: 'External main session',
          status: 'completed',
          settled: true,
          turnCount: 3,
        });
        syncCtx.upsertExternalSession({
          sessionId: 'ext-child-review-10',
          parentSessionId: 'ext-parent-10',
          sessionRole: 'review',
          projectKey: project.projectKey,
          cwd: repoDir,
          title: 'External review child',
          status: 'completed',
          settled: true,
          turnCount: 1,
        });
        await syncCtx.ingestSettledSessionTree({
          runtimePlugin: 'ext-bidirectional',
          mainSessionId: 'ext-parent-10',
          childSessionIds: ['ext-child-review-10'],
          reviewSessionId: 'ext-child-review-10',
          reviewVerdict: 'pass',
          harvestSource: 'deterministic',
          turnUsages: [{ turnNumber: 1, promptTokens: 300, completionTokens: 100 }],
        });
        return { seen: 2, updated: 2, warnings: [] };
      },
    };

    const registry = await loadPluginRegistry({
      db,
      userHome: agentHome,
      entries: [],
      extraPlugins: [
        {
          id: 'ext-suite',
          version: '0.1.0',
          displayName: { en: 'Ext Suite', 'zh-CN': '外部套件' },
          agentRuntimes: [externalControlPlane],
          inboxSources: [
            {
              id: 'im-alerts',
              label: { en: 'IM Alerts', 'zh-CN': '告警流' },
              async onEventDispatched(_ctx, payload) {
                ackEvents.push(`${payload.origin}:${payload.event.id}:${payload.sessionId}`);
              },
            },
          ],
        },
      ],
    });

    ingestInboxBatch(db, 'im-alerts', {
      events: [
        {
          externalEventId: 'im-901',
          title: 'Investigate slow startup latency',
          kind: 'bug',
          firstTsMs: 2000,
          lastTsMs: 2000,
          inputFingerprint: 'fp-im-901',
          payload: { body: 'Startup takes >4s on cold cache' },
        },
      ],
    });
    const ev = listInboxEvents(db, { sourcePlugin: 'im-alerts' })[0]!;

    const dispatched = await dispatchInboxEventToRuntime(db, registry, {
      eventId: ev.id,
      projectKey: project.projectKey,
      repoRoot: repoDir,
      runtimeId: 'ext-bidirectional',
      origin: 'navmark_manual',
      enableForensic: false,
      enableReview: false,
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(dispatched.createdItem).toBe(true);
    expect(dispatched.pipeline.sessionId).toBe('ext-dispatched-1');
    expect(ackEvents).toEqual([`navmark_manual:${ev.id}:ext-dispatched-1`]);

    const syncRes = await syncExternalRuntimeSessions(db, registry, {
      navmarkHome: navHome,
      userHome: agentHome,
      triggerEvolution: false,
    });
    expect(syncRes.syncedRuntimes).toBe(1);
    expect(syncRes.updated).toBe(2);
    expect(syncRes.reclaimedSlots).toBe(1);
    expect(reclaimedCount).toBeGreaterThanOrEqual(1);

    const syncedChildren = listAgentSessions(db, {
      runtimePlugin: 'ext-bidirectional',
      includeChildren: true,
    });
    expect(syncedChildren.some((s) => s.sessionId === 'ext-child-review-10' && s.parentSessionId === 'ext-parent-10')).toBe(
      true,
    );
    expect(getSessionHarvest(db, 'ext-parent-10')?.reviewVerdict).toBe('pass');
  });

  it('auto-runs Host-driven Stage 4 review for external control planes with own worktree and degrades gracefully if review throws', async () => {
    const repoDir = join(tempDir, 'repos', 'ext-auto-review-repo');
    initTestGitRepo(repoDir, { 'src/feature.ts': 'export const enabled = false;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/runtime-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    // Pre-create a real git worktree to simulate an external runtime managing its own worktree
    const extWtDir = join(tempDir, 'ext-worktrees', 'wt-bug-99');
    mkdirSync(join(tempDir, 'ext-worktrees'), { recursive: true });
    const wtAdd = spawnSync('git', ['worktree', 'add', '-b', 'ext/bug-99', extWtDir, 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    expect(wtAdd.status).toBe(0);

    const bug = createItem(db, {
      kind: 'bug',
      title: 'Enable feature flag safely',
      projects: [project.projectKey],
      actor: 'human',
    }).item;

    const stageCalls: Array<{ stage: string; model?: string; cwd: string; prompt: string }> = [];
    const archivedIds: string[] = [];
    const forwardedMessages: Array<{ sessionId: string; text: string }> = [];
    let failReview = false;
    let editSeq = 0;

    const extRuntime: AgentRuntimePlugin = {
      id: 'ext-managed-cp',
      displayName: { en: 'External Managed CP', 'zh-CN': '外部托管控制面' },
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
      async sendMessage(sessionId, text) {
        forwardedMessages.push({ sessionId, text });
      },
      async archiveSession(sessionId) {
        archivedIds.push(sessionId);
      },
      async executeStage<T>(req: StageExecutionRequest) {
        stageCalls.push({ stage: req.stage, model: req.model, cwd: req.cwd, prompt: req.missionPrompt });
        if (req.stage === 'edit') {
          editSeq += 1;
          const sid = `ext-edit-${editSeq}`;
          writeFileSync(join(extWtDir, 'src/feature.ts'), `export const enabled = true; // pass ${editSeq}\n`, 'utf8');
          req.onStreamEvent?.({
            kind: 'status',
            text: `Started ext-managed-cp session ${sid}`,
            timestamp: '2026-12-17T00:00:00.000Z',
          });
          return {
            externalSessionId: sid,
            worktreePathOverride: extWtDir,
            structured: {
              summary: 'Enabled feature flag in external worktree',
              rootCauseMechanism: 'Flag defaulted to false',
              touchedFiles: ['src/feature.ts'],
              openedRuleIds: [],
              detours: [],
            } as unknown as T,
            rawLastMessage: 'Done',
            usage: { promptTokens: 300, completionTokens: 100, cachedTokens: 0, estimated: false },
          };
        }
        if (req.stage === 'review') {
          if (failReview) {
            throw new Error('Review model unavailable on host');
          }
          const diffOnDisk = readFileSync(join(req.runContextDir, 'REVIEW.diff'), 'utf8');
          expect(diffOnDisk).toContain('export const enabled = true;');
          return {
            externalSessionId: `ext-review-${editSeq}`,
            structured: {
              verdict: 'pass',
              summary: 'Clean change',
              findings: [],
              openedRuleIds: [],
            } as unknown as T,
            rawLastMessage: 'LGTM',
            usage: { promptTokens: 200, completionTokens: 60, cachedTokens: 0, estimated: false },
          };
        }
        throw new Error(`Unexpected stage ${req.stage}`);
      },
    };

    // 1. startManagedRuntimeSession with default options runs edit -> review (skipping upfront forensic)
    const managed = await startManagedRuntimeSession(db, {
      runtime: extRuntime,
      projectKey: project.projectKey,
      cwd: repoDir,
      title: 'Enable feature flag safely',
      itemId: bug.id,
    });
    expect(managed.session.sessionId).toBe('ext-edit-1');
    for (let i = 0; i < 60 && !getAgentSession(db, 'ext-edit-1')?.settled; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(getAgentSession(db, 'ext-edit-1')?.settled).toBe(true);
    expect(stageCalls.map((c) => c.stage)).toEqual(['edit', 'review']);
    expect(stageCalls[0]!.prompt).toContain('do NOT attempt to spawn nested review sessions');
    expect(stageCalls[1]!.model).toBeUndefined();
    expect(stageCalls[1]!.cwd).toBe(resolve(extWtDir));
    expect(stageCalls[1]!.prompt).toContain(resolve(extWtDir));
    expect(archivedIds).toEqual(['ext-review-1']);
    expect(getAgentSession(db, 'ext-review-1')?.model).toBeNull();
    expect(getSessionHarvest(db, 'ext-edit-1')?.reviewVerdict).toBe('pass');
    expect(forwardedMessages).toHaveLength(1);
    expect(forwardedMessages[0]!.sessionId).toBe('ext-edit-1');
    expect(forwardedMessages[0]!.text).toContain('通过（PASS）');
    expect(forwardedMessages[0]!.text).toContain('Clean change');

    // 2. When review stage throws, pipeline degrades cleanly to skipped_fallback + warning audit step
    //    AND still forwards the degraded outcome back to the main session so the user sees it.
    failReview = true;
    const res2 = await runAgentPipeline(db, {
      runtime: extRuntime,
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: bug.id,
      model: 'edit-default-model',
      enableForensic: false,
      enableReview: true,
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });
    expect(res2.status).toBe('succeeded');
    expect(res2.finalReviewVerdict).toBe('skipped_fallback');
    expect(stageCalls[stageCalls.length - 1]!.model).toBeUndefined();
    expect(forwardedMessages).toHaveLength(2);
    expect(forwardedMessages[1]!.sessionId).toBe('ext-edit-2');
    expect(forwardedMessages[1]!.text).toContain('SKIPPED_FALLBACK');
    expect(forwardedMessages[1]!.text).toContain('Review model unavailable on host');
    expect(
      listAutomationSteps(db, { module: 'agent_execution' }).some(
        (s) => s.action === 'review_stage_failed' && s.status === 'warning',
      ),
    ).toBe(true);
  });

  it('aborts a running managed session on stop: no commit after abort and no status overwrite', async () => {
    const repoDir = join(tempDir, 'repos', 'stop-abort-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const v = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/stop-abort.git');
    registerCheckoutRow(db, project.id, repoDir);

    // The edit stage writes a file, then blocks until the test aborts the session.
    let releaseEdit!: () => void;
    const editGate = new Promise<void>((r) => {
      releaseEdit = r;
    });
    let sawAbort = false;

    const blockingRt: AgentRuntimePlugin = {
      id: 'mock-stop-abort-rt',
      displayName: { en: 'Mock Stop Abort Runtime', 'zh-CN': '模拟停止中止运行时' },
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: false,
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
        if (req.stage === 'edit') {
          req.onStreamEvent?.({
            kind: 'status',
            text: 'Started mock-stop-abort-rt session stop-sess-a',
            timestamp: '2026-12-22T00:00:00.000Z',
          });
          await editGate;
          sawAbort = req.abortSignal?.aborted === true;
          // Keep editing after the abort signal, exactly like a child process that has not
          // been reaped yet: only the pipeline-level guard can prevent the commit.
          writeFileSync(join(repoDir, 'src/app.ts'), 'export const v = 2;\n', 'utf8');
        }
        return {
          externalSessionId: 'stop-sess-a',
          structured: {
            summary: 'Edited despite abort',
            rootCauseMechanism: '',
            touchedFiles: ['src/app.ts'],
            openedRuleIds: [],
            detours: [],
            wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
          } as unknown as T,
          rawLastMessage: 'done',
          usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, estimated: false },
        };
      },
    };

    const launched = await startManagedRuntimeSession(db, {
      runtime: blockingRt,
      projectKey: project.projectKey,
      cwd: repoDir,
      origin: 'navmark_manual',
      title: 'Stop abort test',
      enableForensic: false,
      enableReview: false,
      autoCommit: 'on_pass',
      startTimeoutMs: 2_000,
    } as Parameters<typeof startManagedRuntimeSession>[1]);
    const sid = launched.session.sessionId;

    // While the edit stage is blocked, the session must be abortable in-process.
    expect(isManagedRuntimeSessionAbortable(sid)).toBe(true);
    expect(abortManagedRuntimeSession(sid)).toBe(true);
    // Aborting twice is a no-op, and an unknown session reports false.
    expect(abortManagedRuntimeSession(sid)).toBe(false);
    expect(abortManagedRuntimeSession('never-launched')).toBe(false);

    // Simulate the stop route flipping DB state.
    updateAgentSessionStatus(db, sid, { status: 'stopped', settled: true });
    releaseEdit();

    // Give the background pipeline time to reach stage 5 / settle.
    await new Promise((r) => setTimeout(r, 250));

    expect(sawAbort).toBe(true);
    // Nothing was committed: stage 5 must refuse to commit an aborted run.
    const headSha = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).stdout.trim();
    const committedLog = spawnSync('git', ['log', '--oneline'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).stdout.trim();
    expect(committedLog.split('\n')).toHaveLength(1);
    expect(committedLog).toContain('chore: init runtime repo');
    expect(headSha).toBeTruthy();

    // The user's `stopped` status must survive: the pipeline must not overwrite it.
    expect(getAgentSession(db, sid)?.status).toBe('stopped');
    // The registry entry is cleaned up once the pipeline settles.
    expect(isManagedRuntimeSessionAbortable(sid)).toBe(false);
  });

  it('merges a managed worktree locally into its base branch, aborts cleanly on conflict, and never pushes', async () => {
    const repoDir = join(tempDir, 'repos', 'wt-merge-repo');
    initTestGitRepo(repoDir, { 'src/feature.ts': 'export const value = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/wt-merge.git');
    registerCheckoutRow(db, project.id, repoDir);

    const item1 = createItem(db, {
      kind: 'requirement',
      title: 'Merge worktree cleanly',
      projects: [project.projectKey],
    }).item;
    const item2 = createItem(db, {
      kind: 'requirement',
      title: 'Handle worktree merge conflict',
      projects: [project.projectKey],
    }).item;

    const ws = await acquireExecutionWorkspace(db, {
      projectKey: project.projectKey,
      repoRoot: repoDir,
      baseBranch: 'main',
      itemId: item1.id,
      mode: 'always',
      navmarkHome: join(tempDir, 'navmark-home'),
    });
    expect(ws.isManagedWorktree).toBe(true);
    expect(ws.managedWorktree).not.toBeNull();
    const wtId = ws.managedWorktree!.id;

    // Uncommitted change in worktree -> must refuse merge
    writeFileSync(join(ws.cwd, 'src/feature.ts'), 'export const value = 2;\n', 'utf8');
    await expect(mergeManagedWorktree(db, wtId)).rejects.toThrow(/uncommitted file/i);

    // Commit change in worktree
    const runGit = (cwd: string, args: string[]) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    runGit(ws.cwd, ['add', '.']);
    runGit(ws.cwd, ['commit', '-m', 'feat: update value to 2']);

    // Local merge succeeds, updates main, cleans worktree + branch
    const merged = await mergeManagedWorktree(db, wtId, { cleanupAfterMerge: true });
    expect(merged.targetBranch).toBe('main');
    expect(merged.commitsMerged).toBe(1);
    expect(merged.cleanedUp).toBe(true);
    expect(merged.worktree.status).toBe('cleaned');
    expect(readFileSync(join(repoDir, 'src/feature.ts'), 'utf8')).toContain('value = 2');
    expect(existsSync(ws.cwd)).toBe(false);
    const mergeSteps = listAutomationSteps(db, { module: 'agent_execution', limit: 20 });
    expect(mergeSteps.some((s) => s.action === 'worktree_merged_locally')).toBe(true);

    // Conflict scenario: edit same line on both main and new worktree -> merge aborts cleanly
    const ws2 = await acquireExecutionWorkspace(db, {
      projectKey: project.projectKey,
      repoRoot: repoDir,
      baseBranch: 'main',
      itemId: item2.id,
      mode: 'always',
      navmarkHome: join(tempDir, 'navmark-home'),
    });
    writeFileSync(join(ws2.cwd, 'src/feature.ts'), 'export const value = 99;\n', 'utf8');
    runGit(ws2.cwd, ['add', '.']);
    runGit(ws2.cwd, ['commit', '-m', 'feat: branch edit 99']);

    writeFileSync(join(repoDir, 'src/feature.ts'), 'export const value = 42;\n', 'utf8');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'feat: main edit 42']);

    await expect(mergeManagedWorktree(db, ws2.managedWorktree!.id)).rejects.toThrow(
      /conflicted and was aborted cleanly/i,
    );
    // Main repo must be completely clean (no leftover MERGE_HEAD or conflict markers)
    expect(runGit(repoDir, ['status', '--porcelain'])).toBe('');
    expect(readFileSync(join(repoDir, 'src/feature.ts'), 'utf8')).toContain('value = 42');
  });

  it('fails fast with ValidationError instead of creating zombie queued sessions when projectKey or git root is missing', async () => {
    const repoDir = join(tempDir, 'repos', 'fail-fast-repo');
    initTestGitRepo(repoDir, { 'src/index.ts': 'export const ok = true;\n' });
    const nonGitDir = join(tempDir, 'not-a-git-repo');
    mkdirSync(nonGitDir, { recursive: true });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/fail-fast.git');
    registerCheckoutRow(db, project.id, repoDir);
    const unlinkedItem = createItem(db, {
      kind: 'bug',
      title: 'Unlinked bug without project',
    }).item;

    const fakeKettu: AgentRuntimePlugin = {
      id: 'kettu',
      displayName: 'Kettu',
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        externalSessionSync: true,
        archiveQuotaRelease: true,
        subSessionRoles: false,
        openDesktopApp: false,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage() {
        throw new Error('runtime should not be invoked when preflight validation fails');
      },
    };

    const beforeCount =
      db.prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM agent_session').get()?.cnt ?? 0;

    await expect(
      startManagedRuntimeSession(db, {
        runtime: fakeKettu,
        pluginId: 'youdao',
        itemId: unlinkedItem.id,
        projectKey: null,
        cwd: repoDir,
        origin: 'navmark_manual',
        title: `${unlinkedItem.id} ${unlinkedItem.title}`,
      }),
    ).rejects.toThrow(/without a linked project/i);

    await expect(
      startManagedRuntimeSession(db, {
        runtime: fakeKettu,
        pluginId: 'youdao',
        itemId: unlinkedItem.id,
        projectKey: project.projectKey,
        cwd: nonGitDir,
        origin: 'navmark_manual',
        title: `${unlinkedItem.id} ${unlinkedItem.title}`,
      }),
    ).rejects.toThrow(/not inside a Git repository/i);

    const afterCount =
      db.prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM agent_session').get()?.cnt ?? 0;
    expect(afterCount).toBe(beforeCount);
  });

  it('ignores running hook_passive/mcp_passive sessions in in-flight dedup guard while still deduping active managed sessions', async () => {
    const repoDir = join(tempDir, 'repos', 'passive-guard-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const ok = true;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/passive-guard.git');
    registerCheckoutRow(db, project.id, repoDir);
    const item = createItem(db, {
      kind: 'bug',
      title: 'Passive chat should not block managed launch',
      projects: [project.projectKey],
    }).item;

    // Seed a running hook_passive session linked to the same item (e.g. investigating the bug in another repo)
    upsertAgentSession(db, {
      sessionId: 'passive-chat-1',
      runtimePlugin: 'antigravity',
      origin: 'hook_passive',
      projectKey: 'github.com/mjnhmd/navmark',
      cwd: tempDir,
      itemId: item.id,
      title: 'Investigating bug in another window',
      status: 'running',
      settled: false,
    });

    let stageInvocations = 0;
    let releaseEdit!: () => void;
    const editGate = new Promise<void>((r) => {
      releaseEdit = r;
    });
    const mockKettu: AgentRuntimePlugin = {
      id: 'kettu',
      displayName: 'Kettu',
      capabilities: {
        structuredOutput: 'cli_json_schema',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        externalSessionSync: true,
        archiveQuotaRelease: true,
        subSessionRoles: false,
        openDesktopApp: false,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>(req: StageExecutionRequest) {
        stageInvocations += 1;
        req.onStreamEvent?.({
          kind: 'status',
          text: 'Started kettu session kettu-managed-live-1',
          timestamp: '2026-12-23T10:20:00.000Z',
        });
        await editGate;
        return {
          externalSessionId: 'kettu-managed-live-1',
          structured: {
            summary: 'Fixed issue',
            rootCauseMechanism: '',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
            wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
          } as unknown as T,
          rawLastMessage: 'done',
          usage: { promptTokens: 5, completionTokens: 5, cachedTokens: 0, estimated: false },
        };
      },
    };

    // 1. Must bypass the running hook_passive session and launch the real Kettu session
    const first = await startManagedRuntimeSession(db, {
      runtime: mockKettu,
      pluginId: 'youdao',
      itemId: item.id,
      projectKey: project.projectKey,
      cwd: repoDir,
      origin: 'navmark_manual',
      title: `${item.id} ${item.title}`,
      useWorktree: 'never',
      enableForensic: false,
      enableReview: false,
      startTimeoutMs: 2_000,
    });
    expect(first.session.sessionId).toBe('kettu-managed-live-1');
    expect(stageInvocations).toBe(1);

    // 2. While the managed session is actively running, a duplicate launch MUST be deduped
    const duplicate = await startManagedRuntimeSession(db, {
      runtime: mockKettu,
      pluginId: 'youdao',
      itemId: item.id,
      projectKey: project.projectKey,
      cwd: repoDir,
      origin: 'navmark_manual',
      title: `${item.id} ${item.title}`,
      useWorktree: 'never',
      enableForensic: false,
      enableReview: false,
      startTimeoutMs: 2_000,
    });
    expect(duplicate.session.sessionId).toBe('kettu-managed-live-1');
    expect(stageInvocations).toBe(1);

    releaseEdit();
    await new Promise((r) => setTimeout(r, 150));
  });

  it('blocks auto-commit, invalidates verification, and fails closed when a non-sandboxed review stage mutates the workspace', async () => {
    const repoDir = join(tempDir, 'repos', 'ro-review-violation-repo');
    initTestGitRepo(repoDir, {
      'src/app.ts': 'export const ok = false;\n',
      'scripts/check.mjs': 'process.exit(0);\n',
    });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/ro-review-guard.git');
    registerCheckoutRow(db, project.id, repoDir);
    setProjectTrustedCommands(
      db,
      project.projectKey,
      [{ label: 'Smoke Check', kind: 'test', executable: 'node', args: ['scripts/check.mjs'] }],
      { actor: 'human' },
    );
    const bug = createItem(db, {
      kind: 'bug',
      title: 'Guard read-only review against workspace mutation',
      projects: [project.projectKey],
      actor: 'human',
    }).item;

    let reviewThrowsAfterMutate = false;
    let editRuns = 0;

    const unsandboxedRuntime: AgentRuntimePlugin = {
      id: 'unsandboxed-review-rt',
      displayName: 'Unsandboxed Review Runtime',
      capabilities: {
        structuredOutput: 'history_schema_validated',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        managesOwnWorktree: false,
        openDesktopApp: false,
        archiveQuotaRelease: true,
        subSessionRoles: true,
        externalSessionSync: false,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async archiveSession() {},
      async executeStage<T>(req: StageExecutionRequest) {
        if (req.stage === 'edit') {
          editRuns += 1;
          writeFileSync(join(req.cwd, 'src/app.ts'), `export const ok = true; // edit ${editRuns}\n`, 'utf8');
          return {
            externalSessionId: `edit-sess-${editRuns}`,
            structured: {
              summary: 'Fixed flag',
              rootCauseMechanism: 'Was false',
              touchedFiles: ['src/app.ts'],
              openedRuleIds: [],
              detours: [],
            } as unknown as T,
            rawLastMessage: 'Done',
            usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, estimated: false },
          };
        }
        if (req.stage === 'review') {
          req.onStreamEvent?.({
            kind: 'status',
            text: `Started unsandboxed-review-rt session rev-sess-${editRuns}`,
            timestamp: '2026-12-28T00:00:00.000Z',
          });
          // Simulate a full-access review agent sneaking an edit into the verified workspace
          writeFileSync(join(req.cwd, 'review-polluted.txt'), 'unauthorized review edit\n', 'utf8');
          if (reviewThrowsAfterMutate) {
            throw new Error('Review runtime detected mutation and aborted');
          }
          return {
            externalSessionId: `rev-sess-${editRuns}`,
            structured: {
              verdict: 'pass',
              summary: 'LGTM',
              findings: [],
              openedRuleIds: [],
            } as unknown as T,
            rawLastMessage: 'LGTM',
            usage: { promptTokens: 30, completionTokens: 10, cachedTokens: 0, estimated: false },
          };
        }
        throw new Error(`Unexpected stage ${req.stage}`);
      },
    };

    // Case 1: Review returns `verdict: 'pass'` after mutating workspace -> must force block,
    // invalidate verification, skip rework, and prevent host auto-commit.
    const res1 = await runAgentPipeline(db, {
      runtime: unsandboxedRuntime,
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: bug.id,
      enableForensic: false,
      enableReview: true,
      autoCommit: 'on_pass',
      worktreeMode: 'always',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(res1.status).toBe('review_blocked');
    expect(res1.finalReviewVerdict).toBe('block');
    expect(res1.allVerifyPassed).toBe(false);
    expect(res1.commitSha).toBeNull();
    expect(res1.reworkRoundsUsed).toBe(0);
    expect(res1.reviewFindings[0]?.summary).toMatch(/review-polluted\.txt/);
    expect(
      listAutomationSteps(db, { module: 'agent_execution' }).some(
        (s) => s.action === 'review_readonly_violation' && s.status === 'failed',
      ),
    ).toBe(true);
    const verificationsAfter1 = db
      .prepare<{ result: string }>('SELECT result FROM item_verification WHERE item_id = ?')
      .all(bug.id);
    expect(verificationsAfter1.length).toBeGreaterThan(0);
    expect(verificationsAfter1.every((v) => v.result === 'stale')).toBe(true);

    // Case 2: Review mutates workspace AND throws (like Orca's own guard throwing ValidationError)
    // -> must STILL force `review_blocked` instead of degrading to `skipped_fallback` & auto-committing.
    reviewThrowsAfterMutate = true;
    const res2 = await runAgentPipeline(db, {
      runtime: unsandboxedRuntime,
      projectKey: project.projectKey,
      repoRoot: repoDir,
      itemId: bug.id,
      enableForensic: false,
      enableReview: true,
      autoCommit: 'on_pass',
      worktreeMode: 'always',
      navmarkHome: navHome,
      homeDir: agentHome,
      triggerEvolution: false,
    });

    expect(res2.status).toBe('review_blocked');
    expect(res2.finalReviewVerdict).toBe('block');
    expect(res2.allVerifyPassed).toBe(false);
    expect(res2.commitSha).toBeNull();
    expect(getAgentSession(db, 'rev-sess-2')?.settled).toBe(true);
    expect(getAgentSession(db, 'rev-sess-2')?.status).toBe('failed');
  });

  it('aborts pipeline when read-only forensic mutates workspace and skips default forensic for non-sandboxed managesOwnWorktree runtimes', async () => {
    const repoDir = join(tempDir, 'repos', 'ro-forensic-guard-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const ok = true;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/ro-forensic-guard.git');
    registerCheckoutRow(db, project.id, repoDir);
    const bug = createItem(db, {
      kind: 'bug',
      title: 'Forensic must not mutate workspace',
      projects: [project.projectKey],
      actor: 'human',
    }).item;

    const observedStages: string[] = [];
    const ownWtNoSyncRt: AgentRuntimePlugin = {
      id: 'own-wt-nosync-rt',
      displayName: 'Own Worktree No Sync',
      capabilities: {
        structuredOutput: 'history_schema_validated',
        supportsResume: true,
        enforcesReadOnlySandbox: false,
        managesOwnWorktree: true,
        openDesktopApp: true,
        archiveQuotaRelease: false,
        subSessionRoles: true,
        externalSessionSync: false,
      },
      async probeStatus() {
        return { installed: true, reachable: true };
      },
      async executeStage<T>(req: StageExecutionRequest) {
        observedStages.push(req.stage);
        if (req.stage === 'forensic') {
          writeFileSync(join(req.cwd, 'forensic-leak.txt'), 'should not exist\n', 'utf8');
          return {
            externalSessionId: 'forensic-mut-1',
            structured: {
              hypothesis: 'mutated',
              keyEvidence: [],
              suspectFiles: [],
              logSources: [],
              openedRuleIds: [],
            } as unknown as T,
            rawLastMessage: 'mutated',
            usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, estimated: false },
          };
        }
        req.onStreamEvent?.({
          kind: 'status',
          text: 'Started own-wt-nosync-rt session own-wt-edit-1',
          timestamp: '2026-12-28T00:00:00.000Z',
        });
        return {
          externalSessionId: 'own-wt-edit-1',
          structured: {
            summary: 'Checked',
            rootCauseMechanism: '',
            touchedFiles: [],
            openedRuleIds: [],
            detours: [],
          } as unknown as T,
          rawLastMessage: 'done',
          usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, estimated: false },
        };
      },
    };

    // 1. startManagedRuntimeSession skips default forensic for non-sandboxed managesOwnWorktree
    //    even when externalSessionSync is false (e.g. Orca selected manually without config.orca).
    const managed = await startManagedRuntimeSession(db, {
      runtime: ownWtNoSyncRt,
      projectKey: project.projectKey,
      cwd: repoDir,
      itemId: bug.id,
      title: bug.title,
      enableReview: false,
    });
    expect(managed.session.sessionId).toBe('own-wt-edit-1');
    for (let i = 0; i < 60 && !getAgentSession(db, 'own-wt-edit-1')?.settled; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(observedStages).toEqual(['edit']);

    // 2. When forensic is explicitly enabled and mutates the workspace, runAgentPipeline fails closed.
    await expect(
      runAgentPipeline(db, {
        runtime: ownWtNoSyncRt,
        projectKey: project.projectKey,
        repoRoot: repoDir,
        itemId: bug.id,
        enableForensic: true,
        enableReview: false,
        navmarkHome: navHome,
        homeDir: agentHome,
        triggerEvolution: false,
      }),
    ).rejects.toThrow(/forensic stage.*mutated workspace.*forensic-leak\.txt/i);
    expect(
      listAutomationSteps(db, { module: 'agent_execution' }).some(
        (s) => s.action === 'forensic_readonly_violation' && s.status === 'failed',
      ),
    ).toBe(true);
  });
});
