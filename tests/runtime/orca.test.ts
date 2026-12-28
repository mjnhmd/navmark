import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  buildOrcaAgentLaunchArgs,
  buildOrcaWorktreeCreateArgs,
  createOrcaRuntime,
  extractOrcaStageStructuredOutput,
  type OrcaExecFn,
} from '../../src/runtime/adapters/orca.js';
import type {
  ExternalSessionUpsertInput,
  RuntimeContext,
  RuntimeSyncContext,
  StageExecutionRequest,
} from '../../src/shared/pluginSdk.js';

function okJson(result: unknown) {
  return {
    code: 0,
    stdout: JSON.stringify({ id: 'req-1', ok: true, result }),
    stderr: '',
  };
}

function makeRuntimeCtx(): RuntimeContext {
  return {
    pluginId: 'builtin',
    navmarkHome: '/tmp/navmark-test',
    kv: {
      get: () => null,
      set: () => {},
      delete: () => {},
      list: () => [],
    },
    audit: {
      recordStep: () => ({ id: 1 }),
      hasStepForTarget: () => false,
    },
    llm: {
      enabled: false,
      complete: async () => {
        throw new Error('unused');
      },
    },
    inbox: {
      queryRecentSignals: () => [],
      getCursor: () => null,
      setCursor: () => {},
    },
    git: {
      collectProjectSignals: async () => [],
    },
  };
}

function makeStageReq(overrides: Partial<StageExecutionRequest> = {}): StageExecutionRequest {
  return {
    runId: 'run-abcdef1234',
    stage: 'edit',
    itemId: 'BUG-0142',
    projectKey: 'github.com/acme/demo',
    cwd: '/tmp/demo-repo',
    baseBranch: 'main',
    runContextDir: '/tmp/run-ctx',
    gitHooksDir: '/tmp/git-hooks',
    missionPrompt: 'Fix the crash when loading empty profile',
    readOnly: false,
    outputSchema: {},
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

describe('Orca runtime adapter', () => {
  it('builds worktree create and agent launch args respecting --effort requires --model', () => {
    const withModel = buildOrcaWorktreeCreateArgs({
      repoPath: '/repo',
      name: 'bug-0142-123456',
      agent: 'antigravity',
      surface: 'chat',
      prompt: 'fix it',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      baseBranch: 'release/1.0',
    });
    expect(withModel).toEqual([
      'worktree',
      'create',
      '--repo',
      'path:/repo',
      '--name',
      'bug-0142-123456',
      '--agent',
      'antigravity',
      '--surface',
      'chat',
      '--prompt',
      'fix it',
      '--no-parent',
      '--model',
      'gemini-4-neon',
      '--effort',
      'xhigh',
      '--base-branch',
      'release/1.0',
      '--json',
    ]);

    const withoutModel = buildOrcaAgentLaunchArgs({
      worktreePath: '/repo-wt',
      agent: 'claude',
      surface: 'chat',
      prompt: 'review it',
      effort: 'high',
    });
    expect(withoutModel).not.toContain('--effort');
    expect(withoutModel).not.toContain('--model');
  });

  it('extracts last navmark-stage-json fenced block cleanly', () => {
    const text = [
      'Done fixing.',
      '```navmark-stage-json',
      '{"summary":"Fixed null guard","rootCauseMechanism":"missing check","touchedFiles":["src/a.ts"],"openedRuleIds":[12],"detours":[],"wrongRepository":{"detected":false,"suggestedProjectKey":null,"reason":""}}',
      '```',
    ].join('\n');
    const parsed = extractOrcaStageStructuredOutput(text);
    expect(parsed).toMatchObject({
      summary: 'Fixed null guard',
      touchedFiles: ['src/a.ts'],
      openedRuleIds: [12],
    });
  });

  it('probes Orca status and installed agents', async () => {
    const calls: string[][] = [];
    const execImpl: OrcaExecFn = async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === 'status') {
        return okJson({
          app: { running: true },
          runtime: { reachable: true, appVersion: '1.4.319' },
          graph: { state: 'ready' },
        });
      }
      if (args[0] === 'agent' && args[1] === 'installed') {
        return okJson({
          agents: [
            { id: 'antigravity', name: 'Antigravity' },
            { id: 'claude', name: 'Claude' },
          ],
        });
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    };

    const rt = createOrcaRuntime({ execImpl });
    const status = await rt.probeStatus(makeRuntimeCtx());
    expect(status.installed).toBe(true);
    expect(status.reachable).toBe(true);
    expect(status.details).toContain('v1.4.319');
    expect(status.details).toContain('antigravity, claude');
    expect(calls.length).toBe(2);
  });

  it('registers repo, creates worktree in full-access chat mode, retries without rejected base-branch, and parses structured reply', async () => {
    const seenArgs: string[][] = [];
    let pollCount = 0;

    const execImpl: OrcaExecFn = async (_bin, args) => {
      seenArgs.push([...args]);
      const key = args.slice(0, 2).join(' ');
      if (key === 'repo list') {
        return okJson({ repos: [] });
      }
      if (key === 'repo add') {
        return okJson({ id: 'repo-1', path: '/tmp/demo-repo' });
      }
      if (key === 'worktree create') {
        if (args.includes('--base-branch')) {
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false, error: { message: 'unknown revision: main' } }),
            stderr: '',
          };
        }
        return okJson({
          worktree: {
            id: 'repo-1::/tmp/orca-wt/bug-0142',
            path: '/tmp/orca-wt/bug-0142',
            branch: 'refs/heads/mjnhmd/bug-0142',
            baseRef: 'refs/remotes/origin/master',
          },
          launch: {
            outcome: {
              kind: 'structured',
              sessionId: 'sess-orca-1',
            },
          },
        });
      }
      if (key === 'chat rename') {
        return okJson({ applied: true });
      }
      if (key === 'agent show') {
        pollCount += 1;
        return okJson({
          orcaSessionId: 'sess-orca-1',
          places: [{ state: pollCount === 1 ? 'working' : 'done' }],
        });
      }
      if (key === 'agent read') {
        if (pollCount === 1) {
          return okJson({ state: 'working', entries: [{ role: 'user', text: 'prompt' }] });
        }
        return okJson({
          state: 'done',
          entries: [
            { role: 'user', text: 'prompt' },
            {
              role: 'assistant',
              text: 'All fixed.\n```navmark-stage-json\n{"summary":"Fixed crash","rootCauseMechanism":"null deref","touchedFiles":["src/profile.ts"],"openedRuleIds":[],"detours":[],"wrongRepository":{"detected":false,"suggestedProjectKey":null,"reason":""}}\n```',
            },
          ],
        });
      }
      throw new Error(`unexpected command: ${args.join(' ')}`);
    };

    const rt = createOrcaRuntime({
      execImpl,
      pollIntervalMs: 20,
      defaultAgent: 'antigravity',
      defaultModel: 'gemini-4-neon',
      defaultEffort: 'xhigh',
    });
    const res = await rt.executeStage(makeStageReq(), makeRuntimeCtx());

    expect(res.externalSessionId).toBe('sess-orca-1');
    expect(res.worktreePathOverride).toBe('/tmp/orca-wt/bug-0142');
    expect(res.effectiveBaseBranch).toBe('master');
    expect(res.effectiveMode).toEqual({
      requested: 'full-access',
      actual: 'full-access',
      lowered: false,
    });
    expect(res.structured).toMatchObject({
      summary: 'Fixed crash',
      touchedFiles: ['src/profile.ts'],
    });
    expect(seenArgs.some((a) => a[0] === 'repo' && a[1] === 'add')).toBe(true);
    expect(seenArgs.some((a) => a[0] === 'chat' && a[1] === 'rename')).toBe(true);
  });

  it('resumes existing session via agent send + agent wait (including timeout retry) + agent read', async () => {
    let waitCalls = 0;
    const execImpl: OrcaExecFn = async (_bin, args) => {
      const key = args.slice(0, 2).join(' ');
      if (key === 'agent read' && waitCalls === 0) {
        return okJson({
          state: 'done',
          entries: [{ role: 'assistant', text: 'first turn' }],
        });
      }
      if (key === 'agent send') {
        return okJson({
          status: 'accepted',
          receipt: { requestId: 'req-wait-1', orcaSessionId: 'sess-orca-1' },
        });
      }
      if (key === 'agent wait') {
        waitCalls += 1;
        if (waitCalls === 1) {
          return {
            code: 2,
            stdout: JSON.stringify({ ok: true, result: { status: 'timed_out' } }),
            stderr: '',
          };
        }
        return okJson({ status: 'done', outcome: 'success' });
      }
      if (key === 'agent read') {
        return okJson({
          state: 'done',
          entries: [
            { role: 'assistant', text: 'first turn' },
            {
              role: 'assistant',
              text: '```navmark-stage-json\n{"summary":"Rework passed","rootCauseMechanism":"fixed test","touchedFiles":["tests/a.test.ts"],"openedRuleIds":[],"detours":[],"wrongRepository":{"detected":false,"suggestedProjectKey":null,"reason":""}}\n```',
            },
          ],
        });
      }
      throw new Error(`unexpected command: ${args.join(' ')}`);
    };

    const rt = createOrcaRuntime({ execImpl, pollIntervalMs: 20, waitChunkSeconds: 5 });
    const res = await rt.executeStage(
      makeStageReq({ resumeExternalSessionId: 'sess-orca-1' }),
      makeRuntimeCtx(),
    );

    expect(waitCalls).toBe(2);
    expect(res.externalSessionId).toBe('sess-orca-1');
    expect(res.structured).toMatchObject({ summary: 'Rework passed' });
  });

  it('launches review stage on configured reviewAgent without creating a duplicate worktree', async () => {
    const seenCommands: string[][] = [];
    const execImpl: OrcaExecFn = async (_bin, args) => {
      seenCommands.push([...args]);
      const key = args.slice(0, 2).join(' ');
      if (key === 'repo list') {
        return okJson({ repos: [{ id: 'r1', path: '/tmp/demo-repo' }] });
      }
      if (key === 'agent launch') {
        return okJson({ outcome: { kind: 'structured', sessionId: 'sess-review-1' } });
      }
      if (key === 'chat rename') {
        return okJson({ applied: true });
      }
      if (key === 'agent show') {
        return okJson({ places: [{ state: 'done' }] });
      }
      if (key === 'agent read') {
        return okJson({
          state: 'done',
          entries: [
            {
              role: 'assistant',
              text: '```navmark-stage-json\n{"verdict":"pass","summary":"LGTM","findings":[],"openedRuleIds":[]}\n```',
            },
          ],
        });
      }
      throw new Error(`unexpected command: ${args.join(' ')}`);
    };

    const rt = createOrcaRuntime({
      execImpl,
      pollIntervalMs: 20,
      reviewAgent: 'claude',
      reviewModel: 'opus',
      reviewEffort: 'high',
    });
    const res = await rt.executeStage(
      makeStageReq({ stage: 'review', readOnly: true }),
      makeRuntimeCtx(),
    );

    expect(res.externalSessionId).toBe('sess-review-1');
    expect(res.structured).toMatchObject({ verdict: 'pass', summary: 'LGTM' });
    const launchCmd = seenCommands.find((c) => c[0] === 'agent' && c[1] === 'launch');
    expect(launchCmd).toContain('claude');
    expect(launchCmd).toContain('opus');
    expect(seenCommands.some((c) => c[0] === 'worktree' && c[1] === 'create')).toBe(false);
  });

  it('syncs external Orca sessions with mapped worktree paths and branches', async () => {
    const upserts: ExternalSessionUpsertInput[] = [];
    const execImpl: OrcaExecFn = async (_bin, args) => {
      const key = args.slice(0, 2).join(' ');
      if (key === 'agent list') {
        return okJson({
          agents: [
            {
              orcaSessionId: 'ext-sess-1',
              kind: 'chat',
              agent: 'antigravity',
              state: 'done',
              worktreeId: 'r1::/Users/dev/orca/workspaces/demo/fix-1',
              workspace: 'fix-1',
              title: 'Fix login bug',
              lastAssistantMessage: 'All tests passed',
              updatedAt: 1797996519653,
            },
          ],
        });
      }
      if (key === 'worktree list') {
        return okJson({
          worktrees: [
            {
              id: 'r1::/Users/dev/orca/workspaces/demo/fix-1',
              path: '/Users/dev/orca/workspaces/demo/fix-1',
              branch: 'refs/heads/feat/fix-1',
              isMainWorktree: false,
            },
          ],
        });
      }
      throw new Error(`unexpected command: ${args.join(' ')}`);
    };

    const syncCtx: RuntimeSyncContext = {
      ...makeRuntimeCtx(),
      upsertExternalSession: (input) => upserts.push(input),
      ingestSettledSessionTree: async () => {},
    };

    const rt = createOrcaRuntime({ execImpl, enableExternalSync: true });
    expect(rt.capabilities.externalSessionSync).toBe(true);
    const synced = await rt.syncExternalSessions!(syncCtx);
    expect(synced).toEqual({ seen: 1, updated: 1, warnings: [] });
    expect(upserts[0]).toMatchObject({
      sessionId: 'ext-sess-1',
      origin: 'external',
      cwd: '/Users/dev/orca/workspaces/demo/fix-1',
      worktreePath: '/Users/dev/orca/workspaces/demo/fix-1',
      branch: 'feat/fix-1',
      status: 'idle',
      settled: true,
      provider: 'antigravity',
      title: 'Fix login bug',
    });
  });

  it('auto-detects default agent and cross-review agent from Orca installed list when unconfigured', async () => {
    const seenCommands: string[][] = [];
    const execImpl: OrcaExecFn = async (_bin, args) => {
      seenCommands.push([...args]);
      const key = args.slice(0, 2).join(' ');
      if (key === 'agent installed') {
        return okJson({
          agents: [
            { id: 'claude-agent-teams', default: false },
            { id: 'codex', default: true },
            { id: 'claude', default: false },
          ],
        });
      }
      if (key === 'repo list') {
        return okJson({ repos: [{ id: 'r1', path: '/tmp/demo-repo' }] });
      }
      if (key === 'worktree create') {
        return okJson({
          worktree: { path: '/tmp/wt-auto', baseRef: 'refs/heads/main' },
          launch: { outcome: { kind: 'structured', sessionId: 'sess-auto-edit' } },
        });
      }
      if (key === 'agent launch') {
        return okJson({ outcome: { kind: 'structured', sessionId: 'sess-auto-review' } });
      }
      if (key === 'chat rename') return okJson({ applied: true });
      if (key === 'agent show') return okJson({ places: [{ state: 'done' }] });
      if (key === 'agent read') {
        return okJson({
          state: 'done',
          entries: [{ role: 'assistant', text: '{"summary":"ok","verdict":"pass"}' }],
        });
      }
      throw new Error(`unexpected command: ${args.join(' ')}`);
    };

    const rt = createOrcaRuntime({ execImpl, pollIntervalMs: 20, env: {} });
    await rt.executeStage(makeStageReq({ stage: 'edit', readOnly: false }), makeRuntimeCtx());
    await rt.executeStage(makeStageReq({ stage: 'review', readOnly: true }), makeRuntimeCtx());

    const wtCreate = seenCommands.find((c) => c[0] === 'worktree' && c[1] === 'create')!;
    expect(wtCreate).toContain('--agent');
    expect(wtCreate[wtCreate.indexOf('--agent') + 1]).toBe('codex');
    expect(wtCreate).not.toContain('--model');
    expect(wtCreate).not.toContain('--effort');

    const revLaunch = seenCommands.find((c) => c[0] === 'agent' && c[1] === 'launch')!;
    expect(revLaunch[revLaunch.indexOf('--agent') + 1]).toBe('claude');
    expect(revLaunch).not.toContain('--model');
  });

  it('rejects disableTools: true before invoking Orca CLI', async () => {
    let called = false;
    const execImpl: OrcaExecFn = async () => {
      called = true;
      return okJson({});
    };

    const rt = createOrcaRuntime({ execImpl, pollIntervalMs: 20 });
    await expect(
      rt.executeStage(
        makeStageReq({ stage: 'review', readOnly: true, disableTools: true }),
        makeRuntimeCtx(),
      ),
    ).rejects.toThrow(/disableTools/i);
    expect(called).toBe(false);
  });

  it('reports explicit read-only warning on clean review and fails closed when a read-only Orca stage mutates the workspace', async () => {
    const tmpRepo = mkdtempSync(join(tmpdir(), 'navmark-orca-ro-'));
    try {
      const git = (args: string[]) =>
        spawnSync('git', args, { cwd: tmpRepo, encoding: 'utf8' });
      expect(git(['init']).status).toBe(0);
      expect(git(['config', 'user.email', 'test@navmark.local']).status).toBe(0);
      expect(git(['config', 'user.name', 'NavMark Test']).status).toBe(0);
      writeFileSync(join(tmpRepo, 'app.ts'), 'export const v = 1;\n', 'utf8');
      expect(git(['add', '.']).status).toBe(0);
      expect(git(['commit', '-m', 'init']).status).toBe(0);

      let mutateDuringReview = false;
      const execImpl: OrcaExecFn = async (_bin, args) => {
        const key = args.slice(0, 2).join(' ');
        if (key === 'repo list') {
          return okJson({ repos: [{ id: 'r1', path: tmpRepo }] });
        }
        if (key === 'agent launch') {
          if (mutateDuringReview) {
            writeFileSync(join(tmpRepo, 'app.ts'), 'export const v = 999;\n', 'utf8');
          }
          return okJson({ outcome: { kind: 'structured', sessionId: 'sess-ro-1' } });
        }
        if (key === 'chat rename') return okJson({ applied: true });
        if (key === 'agent show') return okJson({ places: [{ state: 'done' }] });
        if (key === 'agent read') {
          return okJson({
            state: 'done',
            entries: [
              {
                role: 'assistant',
                text: '```navmark-stage-json\n{"verdict":"pass","summary":"LGTM","findings":[],"openedRuleIds":[]}\n```',
              },
            ],
          });
        }
        throw new Error(`unexpected command: ${args.join(' ')}`);
      };

      const rt = createOrcaRuntime({
        execImpl,
        pollIntervalMs: 20,
        reviewAgent: 'claude',
      });

      const cleanRes = await rt.executeStage(
        makeStageReq({ stage: 'review', readOnly: true, cwd: tmpRepo }),
        makeRuntimeCtx(),
      );
      expect(cleanRes.effectiveMode).toMatchObject({
        requested: 'read-only',
        actual: 'full-access',
        lowered: false,
      });
      expect(cleanRes.effectiveMode?.warning).toMatch(/read-only sandbox/i);

      mutateDuringReview = true;
      await expect(
        rt.executeStage(
          makeStageReq({ stage: 'review', readOnly: true, cwd: tmpRepo }),
          makeRuntimeCtx(),
        ),
      ).rejects.toThrow(/mutated workspace.*app\.ts/i);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
