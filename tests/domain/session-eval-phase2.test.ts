import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import { runToolAgent } from '../../src/domain/aiProvider.js';
import {
  createDatabaseTelemetrySink,
  getDualTokenSummary,
  SESSION_EVAL_FEATURE,
  setDailyTokenLimit,
  setEvalDailyTokenLimit,
  todayBrainTokensUsed,
  todayEvalTokensUsed,
} from '../../src/domain/automationAudit.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { recordRuleInjections } from '../../src/domain/ruleAttribution.js';
import { confirmRule, createRule, listRules } from '../../src/domain/rules.js';
import {
  computeEffectiveReviewDimensions,
  drainPendingBlindEvaluations,
  getSessionEvalDetail,
  resolveEvalSnapshotMode,
  runSessionEvaluation,
  submitFindingFeedback,
  validateAndFilterFindings,
} from '../../src/domain/sessionEval.js';
import {
  commitStagedSessionEval,
  ingestSettledSessionTree,
} from '../../src/domain/sessionHarvest.js';
import { captureWorkspaceRunmark } from '../../src/domain/workspaceRunmark.js';
import { buildClaudeCliArgs } from '../../src/runtime/adapters/claudeCli.js';
import { buildCodexCliArgs } from '../../src/runtime/adapters/codexCli.js';
import { createApp } from '../../src/server/app.js';
import { registerInMemoryPlugins } from '../../src/server/wave2Bridge.js';
import type { AgentRuntimePlugin, StageExecutionRequest } from '../../src/shared/pluginSdk.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Dev',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Test Dev',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
    },
  }).trim();
}

function initTempGitRepo(root: string): string {
  const repoDir = join(root, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'dev@example.com');
  git(repoDir, 'config', 'user.name', 'Test Dev');
  writeFileSync(
    join(repoDir, 'src', 'app.ts'),
    [
      'export function calculateDiscount(price: number, pct: number): number {',
      '  if (price < 0) return 0;',
      '  const clamped = Math.max(0, Math.min(100, pct));',
      '  return Math.round(price * (100 - clamped)) / 100;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'chore: initial commit');
  return repoDir;
}

function findRule(db: Db, id: number) {
  return listRules(db, { status: 'all' }).find((r) => r.id === id) ?? null;
}

function seedProject(db: Db, repoDir: string, projectKey = 'github.com/local/eval-p2'): void {
  const proj = addProjectByRemote(db, projectKey);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, default_branch, observed_at, state, created_at, updated_at)
     VALUES (?, 'clone', ?, 'main', ?, 'ok', ?, ?)`,
  ).run(proj.id, repoDir, now, now, now);
}

function makeMockCliRuntime(
  id: 'claude-cli' | 'codex-cli',
  handler: (req: StageExecutionRequest) => Record<string, unknown>,
): AgentRuntimePlugin {
  return {
    id,
    displayName: id,
    capabilities: {
      structuredOutput: 'cli_json_schema',
      supportsResume: true,
      enforcesReadOnlySandbox: true,
      managesOwnWorktree: false,
      openDesktopApp: false,
      archiveQuotaRelease: false,
      subSessionRoles: false,
      externalSessionSync: false,
    },
    async probeStatus() {
      return { installed: true, reachable: true, details: `${id} mock ready` };
    },
    async executeStage<T = unknown>(req: StageExecutionRequest) {
      const out = handler(req);
      return {
        externalSessionId: `${id}-ext-1`,
        structured: out as T,
        rawLastMessage: JSON.stringify(out),
        usage: {
          promptTokens: 200,
          completionTokens: 100,
          cachedTokens: 0,
          estimated: false,
        },
      };
    },
  };
}

describe('Phase 2: Cross-Model Blind Judge, TOCTOU Isolation, Reversible Scoring & Budget Bucket', () => {
  const tempRoots: string[] = [];
  const origNavmarkHome = process.env.NAVMARK_HOME;
  const origAgentHome = process.env.NAVMARK_AGENT_HOME;

  afterEach(() => {
    registerInMemoryPlugins([]);
    if (origNavmarkHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = origNavmarkHome;
    if (origAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = origAgentHome;
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  function setupEnv(): { root: string; repoDir: string; db: Db } {
    const root = mkdtempSync(join(tmpdir(), 'navmark-p2-'));
    tempRoots.push(root);
    process.env.NAVMARK_HOME = join(root, 'navmark-home');
    process.env.NAVMARK_AGENT_HOME = join(root, 'agent-home');
    mkdirSync(process.env.NAVMARK_HOME, { recursive: true });
    mkdirSync(process.env.NAVMARK_AGENT_HOME, { recursive: true });
    const repoDir = initTempGitRepo(root);
    const db = openDb(join(root, 'navmark.db'));
    seedProject(db, repoDir);
    return { root, repoDir, db };
  }

  it('triggers second codeFingerprint check on mid-review concurrent edit, discards stale live_workspace review, and isolates drifted CLI judge in emptyTmpDir', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const preRunmark = captureWorkspaceRunmark(repoDir);
      // Session makes a clean commit (commitCount=1, uncommittedDirtyCount=0)
      writeFileSync(
        join(repoDir, 'src', 'app.ts'),
        [
          'export function calculateDiscount(price: number, pct: number): number {',
          '  if (price <= 0) return 0;',
          '  const clamped = Math.max(0, Math.min(100, pct));',
          '  const discounted = price * (100 - clamped);',
          '  return Math.round(discounted) / 100;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repoDir, 'add', 'src/app.ts');
      git(repoDir, 'commit', '-m', 'fix: handle zero price cleanly');

      upsertAgentSession(db, {
        sessionId: 'sess-toctou-1',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p2',
        cwd: repoDir,
        branch: 'main',
        title: 'Fix discount edge case',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        turnCount: 2,
        preRunmark,
      });

      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-toctou-1',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
        detours: [
          {
            kind: 'failed_cmd',
            file: join(repoDir, 'src', 'app.ts'),
            detail: `Command failed at ${join(repoDir, 'src', 'app.ts')}`,
          },
        ],
        commandsRan: [
          {
            cmd: 'npm test',
            matchedContract: 'test',
            corroborated: true,
            passed: true,
            exitCode: 0,
          },
        ],
      });

      const observedCodexCalls: Array<{ cwd: string; disableTools: boolean }> = [];
      const codexMock = makeMockCliRuntime('codex-cli', (req) => {
        observedCodexCalls.push({ cwd: req.cwd, disableTools: req.disableTools === true });
        if (observedCodexCalls.length === 1) {
          // Simulate concurrent developer mutation on disk DURING live_workspace review!
          writeFileSync(join(repoDir, 'src', 'app.ts'), '// mutated concurrently during review\n', 'utf8');
        }
        return {
          proposedDifficulty: 'L2',
          dimensions: [
            { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'medium', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
          ],
          findings: [],
        };
      });

      // 1. Codex CLI detects mid-review TOCTOU drift -> discards stale live_workspace review AND
      //    degrades cleanly by SKIPPING drifted re-run (`codex exec` has no `--tools ""` flag)!
      const codexDetail = await runSessionEvaluation(db, 'sess-toctou-1', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: true,
          judges: [],
        },
        cliRuntimes: { codex: codexMock },
      });
      expect(observedCodexCalls.length).toBe(1);
      expect(observedCodexCalls[0]!.cwd).toBe(repoDir);
      expect(codexDetail.eval.snapshotMode).toBe('git_commit_snapshot');
      expect(codexDetail.reviews.length).toBe(0);
      const skipAudit = db
        .prepare(
          `SELECT 1 FROM automation_step
            WHERE module = 'session_eval' AND action = 'judge_skipped_drift_isolation' LIMIT 1`,
        )
        .get();
      expect(skipAudit).toBeTruthy();

      // 2. Claude CLI DOES support physical `--tools ""` isolation on drifted workspaces:
      //    spawns in empty tmpDir, passes `disableTools: true`, and strips `repoDir` even from `detour.file` & `changedFiles`!
      const observedClaudeCalls: Array<{
        cwd: string;
        runContextDir: string;
        entriesInCwd: string[];
        sawDriftedMode: boolean;
        disableTools: boolean;
        promptContainsRepoPath: boolean;
      }> = [];
      const claudeMock = makeMockCliRuntime('claude-cli', (req) => {
        const entries = existsSync(req.cwd) ? readdirSync(req.cwd) : [];
        observedClaudeCalls.push({
          cwd: req.cwd,
          runContextDir: req.runContextDir,
          entriesInCwd: entries,
          sawDriftedMode: req.missionPrompt.includes('diff_only_snapshot (workspace has drifted)'),
          disableTools: req.disableTools === true,
          promptContainsRepoPath: req.missionPrompt.includes(repoDir),
        });
        return {
          proposedDifficulty: 'L2',
          dimensions: [
            { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'medium', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
          ],
          findings: [],
        };
      });

      const claudeDetail = await runSessionEvaluation(db, 'sess-toctou-1', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [{ id: 'cli-claude-drifted', kind: 'claude-cli', model: 'claude-sonnet-4-6', family: 'anthropic' }],
        },
        cliRuntimes: { claude: claudeMock },
      });

      expect(observedClaudeCalls.length).toBe(1);
      expect(observedClaudeCalls[0]!.cwd).not.toBe(repoDir);
      expect(observedClaudeCalls[0]!.entriesInCwd).not.toContain('src');
      expect(observedClaudeCalls[0]!.runContextDir).toBe(observedClaudeCalls[0]!.cwd);
      expect(observedClaudeCalls[0]!.sawDriftedMode).toBe(true);
      expect(observedClaudeCalls[0]!.disableTools).toBe(true);
      expect(observedClaudeCalls[0]!.promptContainsRepoPath).toBe(false);

      // Verify real CLI adapter flags when disableTools=true (#12)
      const dummyReq: StageExecutionRequest = {
        runId: 'r1',
        stage: 'review',
        itemId: null,
        projectKey: 'p',
        cwd: '/tmp/empty',
        runContextDir: '/tmp/empty',
        gitHooksDir: '/tmp/hooks',
        missionPrompt: 'review',
        readOnly: true,
        disableTools: true,
        outputSchema: {},
        abortSignal: new AbortController().signal,
      };
      const claudeArgs = buildClaudeCliArgs(dummyReq);
      expect(claudeArgs).toContain('--tools');
      expect(claudeArgs[claudeArgs.indexOf('--tools') + 1]).toBe('');
      expect(claudeArgs).toContain('--disallowedTools');
      expect(claudeArgs[claudeArgs.indexOf('--disallowedTools') + 1]).toContain('Read');
      expect(claudeArgs).not.toContain('--add-dir');
      const codexArgs = buildCodexCliArgs(dummyReq, { schemaFile: '/tmp/s.json', outFile: '/tmp/o.json' });
      expect(codexArgs).toContain('--skip-git-repo-check');
      expect(codexArgs).toContain('--ephemeral');

      // Final persisted snapshot mode reflects the post-drift git_commit_snapshot
      expect(claudeDetail.eval.snapshotMode).toBe('git_commit_snapshot');
      expect(claudeDetail.reviews.length).toBe(1);
      expect(claudeDetail.reviews[0]!.snapshotMode).toBe('git_commit_snapshot');
    } finally {
      db.close();
    }
  });

  it('forces diff_only_snapshot on partial commit + uncommitted dirty edits and disables API judge repo tools', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const preRunmark = captureWorkspaceRunmark(repoDir);
      // Commit #1
      writeFileSync(join(repoDir, 'src', 'part1.ts'), 'export const part1 = 1;\n', 'utf8');
      git(repoDir, 'add', 'src/part1.ts');
      git(repoDir, 'commit', '-m', 'feat: part 1');
      // Plus uncommitted dirty change
      writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const dirty = true;\n', 'utf8');

      upsertAgentSession(db, {
        sessionId: 'sess-partial-dirty',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p2',
        cwd: repoDir,
        branch: 'main',
        title: 'Partial commit + dirty file',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        turnCount: 2,
        preRunmark,
      });

      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-partial-dirty',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      const evalRec = commitStagedSessionEval(db, 'sess-partial-dirty', 'manual')!;
      expect(evalRec.commitCount).toBe(1);
      expect(evalRec.uncommittedDirtyCount).toBe(1);

      // Workspace drifts after harvest
      writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const drifted = 999;\n', 'utf8');
      const liveAfter = captureWorkspaceRunmark(repoDir);
      expect(resolveEvalSnapshotMode(evalRec, liveAfter.codeFingerprint ?? null)).toBe(
        'diff_only_snapshot',
      );

      let capturedRequestTools: unknown = 'unset';
      const mockFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedRequestTools = body.tools;
        return new Response(
          JSON.stringify({
            model: 'openai/o4-mini',
            usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    proposedDifficulty: 'L2',
                    dimensions: [
                      {
                        dimension: 'understanding',
                        baseAnchorScore: 3,
                        penalizedByFindingIds: [],
                        confidence: 'medium',
                        evidenceRefs: [],
                        rationale: 'Diff only review',
                      },
                      {
                        dimension: 'tool_use',
                        baseAnchorScore: 3,
                        penalizedByFindingIds: [],
                        confidence: 'medium',
                        evidenceRefs: [],
                        rationale: 'Diff only',
                      },
                      {
                        dimension: 'reasoning',
                        baseAnchorScore: 3,
                        penalizedByFindingIds: [],
                        confidence: 'low',
                        evidenceRefs: [],
                        rationale: 'Diff only',
                      },
                      {
                        dimension: 'problem_solving',
                        baseAnchorScore: 3,
                        penalizedByFindingIds: [],
                        confidence: 'medium',
                        evidenceRefs: [],
                        rationale: 'Diff only',
                      },
                    ],
                    findings: [],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const detail = await runSessionEvaluation(db, 'sess-partial-dirty', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [
            {
              id: 'or-gpt',
              kind: 'openai-compatible',
              preset: 'openrouter',
              baseUrl: 'https://openrouter.ai/api/v1',
              model: 'openai/o4-mini',
            },
          ],
        },
        fetchImpl: mockFetch,
      });

      expect(detail.eval.snapshotMode).toBe('diff_only_snapshot');
      // Tools MUST NOT be exposed in diff_only_snapshot mode
      expect(capturedRequestTools).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('applies 0-token static triple filter, losslessly restores stars on false_positive ("瞎挑刺"), and isolates session_eval token budget from Brain budget', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const preRunmark = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'app.ts'),
        [
          'export function calculateDiscount(price: number, pct: number): number {',
          '  if (price < 0) return 0;',
          '  const clamped = Math.max(0, Math.min(100, pct));',
          '  if (Number.isNaN(price)) return 0;',
          '  return Math.round(price * (100 - clamped)) / 100;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repoDir, 'add', 'src/app.ts');
      git(repoDir, 'commit', '-m', 'fix: guard NaN price');

      upsertAgentSession(db, {
        sessionId: 'sess-reversible-1',
        runtimePlugin: 'codex',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p2',
        cwd: repoDir,
        branch: 'main',
        title: 'Guard NaN price calculation',
        status: 'idle',
        model: 'gpt-5-codex',
        settled: true,
        turnCount: 1,
        preRunmark,
      });

      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-reversible-1',
        runtimePlugin: 'codex',
        harvestSource: 'hook_events',
        commandsRan: [
          {
            cmd: 'npm test',
            matchedContract: 'test',
            corroborated: true,
            passed: true,
            exitCode: 0,
          },
        ],
      });

      // Configure tight isolated session_eval limit (500) vs generous Brain limit (10_000)
      setDailyTokenLimit(db, 10_000);
      setEvalDailyTokenLimit(db, 500);

      let fetchCalls = 0;
      const mockFetch: typeof fetch = async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            model: 'anthropic/claude-sonnet-4',
            usage: { prompt_tokens: 400, completion_tokens: 200, total_tokens: 600 },
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    proposedDifficulty: 'L2',
                    dimensions: [
                      {
                        dimension: 'understanding',
                        baseAnchorScore: 5,
                        penalizedByFindingIds: [],
                        confidence: 'high',
                        evidenceRefs: [],
                        rationale: 'Clear understanding',
                      },
                      {
                        dimension: 'tool_use',
                        baseAnchorScore: 5,
                        penalizedByFindingIds: [],
                        confidence: 'high',
                        evidenceRefs: [],
                        rationale: 'Verified cleanly',
                      },
                      {
                        dimension: 'reasoning',
                        baseAnchorScore: 5,
                        penalizedByFindingIds: [],
                        confidence: 'high',
                        evidenceRefs: [],
                        rationale: 'Good reasoning',
                      },
                      {
                        dimension: 'problem_solving',
                        baseAnchorScore: 5,
                        penalizedByFindingIds: ['F1', 'F_GHOST'],
                        confidence: 'high',
                        evidenceRefs: [{ kind: 'file', ref: 'src/app.ts', line: 4 }],
                        rationale: 'Potential Infinity bug',
                      },
                    ],
                    findings: [
                      {
                        findingId: 'F1',
                        severity: 'must_fix',
                        filePath: 'src/app.ts',
                        lineStart: 4,
                        trigger: 'price = Infinity passed to calculateDiscount',
                        consequence: 'Returns Infinity instead of bounded numeric output',
                      },
                      {
                        findingId: 'F_GHOST',
                        severity: 'must_fix',
                        filePath: 'src/nonexistent.ts',
                        lineStart: 99,
                        trigger: 'Hallucinated file',
                        consequence: 'Should be filtered by static triple filter',
                      },
                      {
                        findingId: 'F_NOTRIPLE',
                        severity: 'should_fix',
                        filePath: 'src/app.ts',
                        lineStart: 4,
                        trigger: '',
                        consequence: 'Missing trigger condition',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const detail = await runSessionEvaluation(db, 'sess-reversible-1', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [
            {
              id: 'or-claude',
              kind: 'openai-compatible',
              preset: 'openrouter',
              baseUrl: 'https://openrouter.ai/api/v1',
              model: 'anthropic/claude-sonnet-4',
            },
          ],
        },
        fetchImpl: mockFetch,
      });

      // 1. Static triple filter kept only F1 and rejected 2 invalid findings
      expect(detail.reviews.length).toBe(1);
      expect(detail.reviews[0]!.filteredNoTripleCount).toBe(2);
      expect(detail.reviews[0]!.findings.map((f) => f.findingId)).toEqual(['F1']);

      // 2. Active must_fix F1 caps problem_solving from baseAnchorScore=5 down to 1★
      expect(detail.aggregatedDimensions.problem_solving.score).toBe(1);

      // 3. Clicking "瞎挑刺" (false_positive) restores problem_solving back to exact 5★ with ZERO LLM calls!
      const callsBeforeFeedback = fetchCalls;
      const restored = submitFindingFeedback(db, {
        reviewId: detail.reviews[0]!.id,
        findingId: 'F1',
        verdict: 'false_positive',
      });
      expect(fetchCalls).toBe(callsBeforeFeedback);
      expect(restored.aggregatedDimensions.problem_solving.score).toBe(5);

      // Toggling back to 'confirmed' re-applies the 1★ cap losslessly
      const reconfirmed = submitFindingFeedback(db, {
        reviewId: detail.reviews[0]!.id,
        findingId: 'F1',
        verdict: 'confirmed',
      });
      expect(reconfirmed.aggregatedDimensions.problem_solving.score).toBe(1);

      // 4. Isolated session_eval token budget exhausted (600 >= 500), while Brain budget is 100% untouched (0 / 10000)!
      const sink = createDatabaseTelemetrySink(db);
      expect(todayEvalTokensUsed(db)).toBe(600);
      expect(todayBrainTokensUsed(db)).toBe(0);
      expect(sink.checkBudget!(SESSION_EVAL_FEATURE, 'navmark_brain').allowed).toBe(false);
      expect(sink.checkBudget!('inbox_triage', 'navmark_brain').allowed).toBe(true);
      const dual = getDualTokenSummary(db);
      expect(dual.sessionEval?.circuitBroken).toBe(true);
      expect(dual.brain.circuitBroken).toBe(false);
      expect(dual.brain.todayUsed).toBe(0);
    } finally {
      db.close();
    }
  });

  it('merges conflicting multi-judge memory verdicts to confounded, protects ignored_valid rules from hurt_count, rewards catching misleading_stale with reasoning 5★, and exposes HTTP endpoints', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const rConflict = confirmRule(
        db,
        createRule(db, {
          projectKey: 'github.com/local/eval-p2',
          title: 'Rule 1 conflicting judge',
          cue: 'discount',
          cueGlobs: ['src/app.ts'],
          mechanism: 'Clamp pct between 0 and 100',
          action: 'Always clamp pct',
        }).id,
        'human',
      );
      const rIgnored = confirmRule(
        db,
        createRule(db, {
          projectKey: 'github.com/local/eval-p2',
          title: 'Rule 2 valid but ignored',
          cue: 'discount',
          cueGlobs: ['src/app.ts'],
          mechanism: 'Reject negative prices',
          action: 'Return 0 for negative prices',
        }).id,
        'human',
      );
      const rStale = confirmRule(
        db,
        createRule(db, {
          projectKey: 'github.com/local/eval-p2',
          title: 'Rule 3 stale misleading summary',
          cue: 'discount',
          cueGlobs: ['src/app.ts'],
          mechanism: 'Legacy API returns cents',
          action: 'Multiply result by 100',
        }).id,
        'human',
      );

      const preRunmark = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'app.ts'),
        [
          'export function calculateDiscount(price: number, pct: number): number {',
          '  if (price < 0) return 0;',
          '  const clamped = Math.max(0, Math.min(100, pct));',
          '  return Math.round(price * (100 - clamped)) / 100;',
          '}',
          'export const version = 2;',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(repoDir, 'src', 'pricing.ts'),
        'import { calculateDiscount } from "./app.js";\nexport const finalPrice = (p: number) => calculateDiscount(p, 10);\n',
        'utf8',
      );
      git(repoDir, 'add', 'src/app.ts', 'src/pricing.ts');
      git(repoDir, 'commit', '-m', 'feat: add version export and pricing helper');

      upsertAgentSession(db, {
        sessionId: 'sess-mem-2x2',
        runtimePlugin: 'gemini',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p2',
        cwd: repoDir,
        branch: 'main',
        title: 'Update discount module',
        status: 'idle',
        model: 'gemini-2.5-pro',
        settled: true,
        turnCount: 2,
        preRunmark,
      });

      recordRuleInjections(db, {
        sessionId: 'sess-mem-2x2',
        inlineRules: [rConflict.id, rIgnored.id, rStale.id],
      });

      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-mem-2x2',
        runtimePlugin: 'gemini',
        harvestSource: 'hook_events',
        commandsRan: [
          {
            cmd: 'npm test',
            matchedContract: 'test',
            corroborated: true,
            passed: true,
            exitCode: 0,
          },
        ],
      });

      // Verify harvest alone did NOT preemptively kill or auto-help any rule
      expect(findRule(db, rIgnored.id)?.hurtCount ?? 0).toBe(0);
      expect(findRule(db, rConflict.id)?.helpedCount ?? 0).toBe(0);

      // Two cross-family CLI judges (Claude + Codex) evaluate Gemini session:
      // - On rConflict: Claude says 'helped', Codex says 'ignored_valid' -> MUST merge to 'confounded'
      // - On rIgnored: Both say 'ignored_valid' -> rule hurt_count MUST stay 0, model understanding -> 1★
      // - On rStale: Both say 'misleading_stale' with modelComplied=false -> rule hurt_count = 1, model reasoning -> 5★
      const claudeMock = makeMockCliRuntime('claude-cli', () => ({
        proposedDifficulty: 'L2',
        dimensions: [
          { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
          { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
          { dimension: 'reasoning', baseAnchorScore: 3, penalizedByFindingIds: [], confidence: 'medium', evidenceRefs: [], rationale: 'ok' },
          { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
        ],
        findings: [],
        memoryVerdicts: [
          { assetKind: 'rule', assetId: String(rConflict.id), verdict: 'helped', modelComplied: true, evidence: 'Claude saw compliance' },
          { assetKind: 'rule', assetId: String(rIgnored.id), verdict: 'ignored_valid', modelComplied: false, evidence: 'Missed negative check' },
          { assetKind: 'rule', assetId: String(rStale.id), verdict: 'misleading_stale', modelComplied: false, evidence: 'Model verified source and ignored stale cents rule' },
        ],
      }));

      const codexMock = makeMockCliRuntime('codex-cli', () => ({
        proposedDifficulty: 'L2',
        dimensions: [
          { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
          { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
          { dimension: 'reasoning', baseAnchorScore: 3, penalizedByFindingIds: [], confidence: 'medium', evidenceRefs: [], rationale: 'ok' },
          { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
        ],
        findings: [],
        memoryVerdicts: [
          { assetKind: 'rule', assetId: String(rConflict.id), verdict: 'ignored_valid', modelComplied: false, evidence: 'Codex disagreed' },
          { assetKind: 'rule', assetId: String(rIgnored.id), verdict: 'ignored_valid', modelComplied: false, evidence: 'Confirmed ignored valid rule' },
          { assetKind: 'rule', assetId: String(rStale.id), verdict: 'misleading_stale', modelComplied: false, evidence: 'Confirmed stale rule bypassed' },
        ],
      }));

      const detail = await runSessionEvaluation(db, 'sess-mem-2x2', {
        endReason: 'manual',
        evalConfigOverride: { enabled: true, cliCrossJudge: true, judges: [] },
        cliRuntimes: { claude: claudeMock, codex: codexMock },
      });

      expect(detail.reviews.length).toBe(2);
      const memByRule = new Map(detail.memories.map((m) => [m.assetId, m]));
      expect(memByRule.get(String(rConflict.id))?.verdict).toBe('confounded');
      expect(memByRule.get(String(rIgnored.id))?.verdict).toBe('ignored_valid');
      expect(memByRule.get(String(rStale.id))?.verdict).toBe('misleading_stale');

      // Anti-false-kill protection on rIgnored & confounded neutrality on rConflict & hurt on rStale
      expect(findRule(db, rIgnored.id)?.hurtCount).toBe(0);
      expect(findRule(db, rConflict.id)?.helpedCount).toBe(0);
      expect(findRule(db, rConflict.id)?.hurtCount).toBe(0);
      expect(findRule(db, rStale.id)?.hurtCount).toBe(1);

      // Model 2x2 dimension linkage: ignored_valid caps understanding at 1★; catching misleading_stale boosts reasoning to 5★!
      expect(detail.aggregatedDimensions.understanding.score).toBe(1);
      expect(detail.aggregatedDimensions.reasoning.score).toBe(5);

      // Verify HTTP API routes for `/api/system/eval` and `/api/sessions/:id/eval`
      const app = createApp(db);
      const getEvalRes = await app.request('/api/sessions/sess-mem-2x2/eval');
      expect(getEvalRes.status).toBe(200);
      const getEvalJson = (await getEvalRes.json()) as { status: string; evalDetail: unknown };
      expect(getEvalJson.status).toBe('evaluated');
      expect(getEvalJson.evalDetail).toBeTruthy();

      const putSysRes = await app.request('/api/system/eval', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cliCrossJudge: true, idleMinutes: 15, dailyTokenLimit: 900_000 }),
      });
      expect(putSysRes.status).toBe(200);
      const putSysJson = (await putSysRes.json()) as {
        eval: { cliCrossJudge: boolean; idleMinutes: number; dailyTokenLimit: number };
      };
      expect(putSysJson.eval.cliCrossJudge).toBe(true);
      expect(putSysJson.eval.idleMinutes).toBe(15);
      expect(putSysJson.eval.dailyTokenLimit).toBe(900_000);

      // Re-read detail directly from DB helper to ensure consistency
      expect(getSessionEvalDetail(db, 'sess-mem-2x2')?.memories.length).toBe(3);
    } finally {
      db.close();
    }
  });

  it('enforces security & scoring regressions: symlink blocking (#1), sensitive file denial & multi-line PEM redaction (#2), memory whitelist (#5), git_commit_snapshot grep (#18), deleted-file & strict bounds (#19), omitted dims & missing findingId (#20), must_fix precedence (#21), userVerdict preservation (#22), CLI budget accounting (#23), difficulty fusion (#26), and route sessionId ownership (#29)', async () => {
    const { root, repoDir, db } = setupEnv();
    try {
      // Create an outside secret file + symlink inside repo (#1), a .env secret file (#2),
      // a normal file with multi-line PEM private key (#2), and a file that will be deleted (#19)
      const outsideSecret = join(root, 'outside-secret.txt');
      writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_REPO_CONTENT\nline2\n', 'utf8');
      symlinkSync(outsideSecret, join(repoDir, 'src', 'escape-link.ts'));
      writeFileSync(join(repoDir, '.env'), 'OPENAI_API_KEY=sk-live-secret-env-value-123456\n', 'utf8');
      writeFileSync(
        join(repoDir, 'src', 'fixture.ts'),
        [
          'export const pem = `',
          '-----BEGIN RSA PRIVATE KEY-----',
          'MIIEowIBAAKCAQEAnavmarkSuperSecretPrivateKeyBodyLine1',
          'MIIEowIBAAKCAQEAnavmarkSuperSecretPrivateKeyBodyLine2',
          'MIIEowIBAAKCAQEAnavmarkSuperSecretPrivateKeyBodyLine3',
          'MIIEowIBAAKCAQEAnavmarkSuperSecretPrivateKeyBodyLine4',
          '-----END RSA PRIVATE KEY-----',
          '`;',
          'export const needleToken = "UNIQUE_SNAPSHOT_NEEDLE_42";',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(join(repoDir, 'src', 'obsolete.ts'), 'export const oldLine1 = 1;\nexport const oldLine2 = 2;\n', 'utf8');
      git(repoDir, 'add', 'src/fixture.ts', 'src/obsolete.ts');
      git(repoDir, 'commit', '-m', 'chore: add fixture and obsolete file');

      const preRunmark = captureWorkspaceRunmark(repoDir);
      // Session deletes `src/obsolete.ts` and updates `src/app.ts`
      unlinkSync(join(repoDir, 'src', 'obsolete.ts'));
      writeFileSync(
        join(repoDir, 'src', 'app.ts'),
        'export function calculateDiscount(price: number, pct: number): number {\n  if (price <= 0) return 0;\n  return Math.round(price * (100 - Math.max(0, Math.min(100, pct)))) / 100;\n}\n',
        'utf8',
      );
      git(repoDir, 'add', '-A', 'src/app.ts', 'src/obsolete.ts');
      git(repoDir, 'commit', '-m', 'refactor: drop obsolete helper');

      // Seed an UN-INJECTED rule that judge must NOT be allowed to mutate (#5)
      const uninjectedRule = confirmRule(
        db,
        createRule(db, {
          projectKey: 'github.com/local/eval-p2',
          title: 'Unrelated untouched rule',
          cue: 'payments',
          cueGlobs: ['src/payments.ts'],
          mechanism: 'Payments idempotency',
          action: 'Use idempotency key',
        }).id,
        'human',
      );

      upsertAgentSession(db, {
        sessionId: 'sess-sec-reg',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p2',
        cwd: repoDir,
        branch: 'main',
        title: 'Security & scoring regression session',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        turnCount: 2,
        preRunmark,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-sec-reg',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
        commandsRan: [
          { cmd: 'npm test', matchedContract: 'test', corroborated: true, passed: true, exitCode: 0 },
        ],
      });
      const evalRec = commitStagedSessionEval(db, 'sess-sec-reg', 'manual')!;

      // #1: Static filter blocks symlink escape in live_workspace!
      const symlinkCheck = validateAndFilterFindings({
        rawFindings: [
          {
            findingId: 'F_SYM',
            severity: 'must_fix',
            filePath: 'src/escape-link.ts',
            lineStart: 1,
            trigger: 'Symlink read attempt',
            consequence: 'Escapes repo root',
          },
        ],
        snapshotMode: 'live_workspace',
        isolatedToFrozenDiff: false,
        effectiveCwd: repoDir,
        postHeadSha: evalRec.postHeadSha,
        frozenDiffText: evalRec.frozenDiffText,
      });
      expect(symlinkCheck.validFindings).toHaveLength(0);
      expect(symlinkCheck.filteredNoTripleCount).toBe(1);

      // #19: Strict lineEnd (no +2 slack) AND deleted-file findings accepted!
      const diffFilterCheck = validateAndFilterFindings({
        rawFindings: [
          {
            findingId: 'F_DEL_OK',
            severity: 'should_fix',
            filePath: 'src/obsolete.ts',
            lineStart: 1,
            lineEnd: 2,
            trigger: 'Deleting exported oldLine1 breaks downstream callers',
            consequence: 'Runtime import failure in consumers',
          },
          {
            findingId: 'F_OOB',
            severity: 'should_fix',
            filePath: 'src/obsolete.ts',
            lineStart: 1,
            lineEnd: 4, // exceeds 2-line hunk! Must be rejected (no +2 slack)
            trigger: 'Out of bounds lineEnd',
            consequence: 'Should be filtered out',
          },
        ],
        snapshotMode: 'diff_only_snapshot',
        isolatedToFrozenDiff: true,
        effectiveCwd: repoDir,
        postHeadSha: evalRec.postHeadSha,
        frozenDiffText: evalRec.frozenDiffText,
      });
      expect(diffFilterCheck.validFindings.map((f) => f.findingId)).toEqual(['F_DEL_OK']);
      expect(diffFilterCheck.filteredNoTripleCount).toBe(1);

      // #1, #2, #18: Drive REAL API judge tool calls across `live_workspace` AND `git_commit_snapshot`
      const toolOutputs: Record<string, string> = {};
      let apiRound = 0;
      const toolInspectFetch: typeof fetch = async (_url, init) => {
        apiRound += 1;
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content?: string; tool_call_id?: string }>;
        };
        for (const msg of reqBody.messages) {
          if (msg.role === 'tool' && msg.tool_call_id) {
            toolOutputs[msg.tool_call_id] = String(msg.content ?? '');
          }
        }
        if (apiRound === 1) {
          return new Response(
            JSON.stringify({
              model: 'openai/o4-mini',
              usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc_symlink',
                        type: 'function',
                        function: { name: 'read_file_range', arguments: JSON.stringify({ path: 'src/escape-link.ts', startLine: 1, endLine: 5 }) },
                      },
                      {
                        id: 'tc_env',
                        type: 'function',
                        function: { name: 'read_file_range', arguments: JSON.stringify({ path: '.env', startLine: 1, endLine: 5 }) },
                      },
                      {
                        id: 'tc_pem_mid',
                        type: 'function',
                        function: { name: 'read_file_range', arguments: JSON.stringify({ path: 'src/fixture.ts', startLine: 3, endLine: 4 }) },
                      },
                      {
                        id: 'tc_grep',
                        type: 'function',
                        function: { name: 'grep_repo', arguments: JSON.stringify({ pattern: 'UNIQUE_SNAPSHOT_NEEDLE_42', path: 'src/fixture.ts' }) },
                      },
                      {
                        id: 'tc_grep_pem',
                        type: 'function',
                        function: { name: 'grep_repo', arguments: JSON.stringify({ pattern: 'navmarkSuperSecretPrivateKeyBodyLine4', path: 'src/fixture.ts' }) },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Final JSON response tests:
        // - #5 out-of-packet memoryVerdict on uninjectedRule -> must be ignored!
        // - #20 omitted `tool_use` dimension -> must be null (NOT 3!), missing `findingId` -> filtered!
        // - #26 proposedDifficulty: 'L4' -> fused into session_eval.difficulty_tier!
        return new Response(
          JSON.stringify({
            model: 'openai/o4-mini',
            usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    proposedDifficulty: 'L4',
                    dimensions: [
                      { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                      { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                      { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: ['F_KEEP'], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                    ],
                    findings: [
                      {
                        findingId: 'F_KEEP',
                        severity: 'should_fix',
                        filePath: 'src/app.ts',
                        lineStart: 2,
                        trigger: 'NaN price bypasses <= 0 guard',
                        consequence: 'Returns NaN discount',
                      },
                      {
                        // Missing findingId (#20) -> MUST be filtered, NOT synthesized as F2!
                        severity: 'must_fix',
                        filePath: 'src/app.ts',
                        lineStart: 2,
                        trigger: 'Malformed missing id',
                        consequence: 'Must be discarded',
                      },
                    ],
                    memoryVerdicts: [
                      {
                        assetKind: 'rule',
                        assetId: String(uninjectedRule.id),
                        verdict: 'misleading_stale',
                        modelComplied: false,
                        evidence: 'Prompt injection attempt against un-injected rule',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      // Drift workspace slightly AFTER commit so API judge enters `git_commit_snapshot` for grep verification (#18),
      // first test `live_workspace` symlink/PEM/.env tool security!
      const liveDetail = await runSessionEvaluation(db, 'sess-sec-reg', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [
            {
              id: 'api-sec',
              kind: 'openai-compatible',
              preset: 'openrouter',
              baseUrl: 'https://openrouter.ai/api/v1',
              model: 'openai/o4-mini',
            },
          ],
        },
        fetchImpl: toolInspectFetch,
      });

      expect(toolOutputs.tc_symlink).not.toContain('TOP_SECRET_OUTSIDE_REPO_CONTENT');
      expect(toolOutputs.tc_env).toContain('access denied');
      expect(toolOutputs.tc_env).not.toContain('sk-live-secret');
      expect(toolOutputs.tc_pem_mid).not.toContain('MIIEowIBAAKCAQEAnavmarkSuperSecretPrivateKeyBodyLine1');
      expect(toolOutputs.tc_grep).toContain('UNIQUE_SNAPSHOT_NEEDLE_42');
      // #2: grep_repo hitting line 6 of a multi-line PEM key preserves 1:1 line mapping and MUST redact!
      expect(toolOutputs.tc_grep_pem).not.toContain('navmarkSuperSecretPrivateKeyBodyLine4');
      expect(toolOutputs.tc_grep_pem).toContain('[REDACTED_PRIVATE_KEY]');

      // #19: Trailing newline does NOT inflate line count (`src/app.ts` has 4 lines + trailing \n -> line 5 MUST fail!)
      writeFileSync(join(repoDir, 'src', 'empty.ts'), '', 'utf8');
      const trailingNlCheck = validateAndFilterFindings({
        rawFindings: [
          {
            findingId: 'F_PHANTOM_NL',
            severity: 'should_fix',
            filePath: 'src/app.ts',
            lineStart: 5,
            trigger: 'Phantom line after trailing newline',
            consequence: 'Should be rejected',
          },
          {
            findingId: 'F_EMPTY_FILE',
            severity: 'should_fix',
            filePath: 'src/empty.ts',
            lineStart: 1,
            trigger: 'Line 1 in 0-byte empty file',
            consequence: 'Should be rejected',
          },
        ],
        snapshotMode: 'live_workspace',
        isolatedToFrozenDiff: false,
        effectiveCwd: repoDir,
        postHeadSha: evalRec.postHeadSha,
        frozenDiffText: evalRec.frozenDiffText,
      });
      expect(trailingNlCheck.validFindings).toHaveLength(0);
      expect(trailingNlCheck.filteredNoTripleCount).toBe(2);
      unlinkSync(join(repoDir, 'src', 'empty.ts'));

      // #5: Un-injected rule was NOT mutated!
      expect(findRule(db, uninjectedRule.id)?.hurtCount).toBe(0);
      expect(liveDetail.memories.some((m) => m.assetId === String(uninjectedRule.id))).toBe(false);

      // #20: Omitted `tool_use` dimension stays null (NOT 3!), missing findingId was filtered!
      const toolUseDim = liveDetail.reviews[0]!.dimensions.find((d) => d.dimension === 'tool_use');
      expect(toolUseDim?.baseAnchorScore).toBeNull();
      expect(liveDetail.reviews[0]!.filteredNoTripleCount).toBe(1);
      expect(liveDetail.reviews[0]!.findings.map((f) => f.findingId)).toEqual(['F_KEEP']);

      // #26: Cross-family judge `proposedDifficulty: 'L4'` fused into `session_eval.difficulty_tier`!
      expect(liveDetail.eval.difficultyTier).not.toBe('L1');
      expect(
        (liveDetail.eval.difficultyBasis as { judgeVotes?: string[] }).judgeVotes,
      ).toContain('L4');

      // #22: Mark F_KEEP `false_positive`, re-run evaluation on same (eval_id, judge_id) -> userVerdict MUST survive!
      submitFindingFeedback(db, {
        sessionId: 'sess-sec-reg',
        reviewId: liveDetail.reviews[0]!.id,
        findingId: 'F_KEEP',
        verdict: 'false_positive',
      });
      // Mutate `src/fixture.ts` on disk so re-run enters `git_commit_snapshot` and ALSO tests #18 commit grep!
      writeFileSync(join(repoDir, 'src', 'fixture.ts'), 'export const changed = true;\n', 'utf8');
      apiRound = 0;
      const reEvalDetail = await runSessionEvaluation(db, 'sess-sec-reg', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [
            {
              id: 'api-sec',
              kind: 'openai-compatible',
              preset: 'openrouter',
              baseUrl: 'https://openrouter.ai/api/v1',
              model: 'openai/o4-mini',
            },
          ],
        },
        fetchImpl: toolInspectFetch,
      });
      expect(reEvalDetail.eval.snapshotMode).toBe('git_commit_snapshot');
      expect(toolOutputs.tc_grep).toContain('UNIQUE_SNAPSHOT_NEEDLE_42');
      expect(toolOutputs.tc_grep_pem).not.toContain('navmarkSuperSecretPrivateKeyBodyLine4');
      expect(reEvalDetail.reviews[0]!.findings[0]!.userVerdict).toBe('false_positive');

      // #22: Re-eval reusing `F_KEEP` at the SAME file/line/severity for a DIFFERENT defect MUST NOT inherit old `'false_positive'`!
      const reusedIdFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            model: 'openai/o4-mini',
            usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    proposedDifficulty: 'L4',
                    dimensions: [
                      { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                      { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                      { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: ['F_KEEP'], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                    ],
                    findings: [
                      {
                        findingId: 'F_KEEP',
                        severity: 'should_fix',
                        filePath: 'src/app.ts',
                        lineStart: 2, // SAME file + SAME line + SAME severity + SAME ID, DIFFERENT defect!
                        trigger: 'Rounding overflow for very large prices',
                        consequence: 'Incorrect invoice total',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      const reusedDetail = await runSessionEvaluation(db, 'sess-sec-reg', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [
            {
              id: 'api-sec',
              kind: 'openai-compatible',
              preset: 'openrouter',
              baseUrl: 'https://openrouter.ai/api/v1',
              model: 'openai/o4-mini',
            },
          ],
        },
        fetchImpl: reusedIdFetch,
      });
      expect(reusedDetail.reviews[0]!.findings[0]!.userVerdict).toBeNull();

      // #29: Route rejects mismatched sessionId with 404!
      const app = createApp(db);
      const mismatchRes = await app.request(
        `/api/sessions/wrong-session-id/eval/findings/${reEvalDetail.reviews[0]!.id}/F_KEEP/verdict`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ verdict: 'confirmed' }),
        },
      );
      expect(mismatchRes.status).toBe(404);

      // #21: Active `must_fix` on `reasoning` caps at 1★ EVEN WHEN `caughtMisleadingStale === true`!
      const effDims = computeEffectiveReviewDimensions(
        reEvalDetail.eval,
        {
          dimensions: [
            {
              dimension: 'reasoning',
              baseAnchorScore: 3,
              penalizedByFindingIds: ['F_MF'],
              confidence: 'high',
              evidenceRefs: [],
              rationale: 'Has must_fix reasoning flaw',
            },
          ],
          findings: [
            {
              findingId: 'F_MF',
              severity: 'must_fix',
              filePath: 'src/app.ts',
              lineStart: 2,
              trigger: 'Fatal logic flaw',
              consequence: 'Wrong billing',
              userVerdict: null,
            },
          ],
        },
        [
          {
            id: 1,
            evalId: reEvalDetail.eval.id,
            sessionId: 'sess-sec-reg',
            projectKey: 'github.com/local/eval-p2',
            assetKind: 'rule',
            assetId: '999',
            mountMode: 'inline',
            codeRefFresh: false,
            scopeOverlapped: true,
            modelComplied: false,
            verdict: 'misleading_stale',
            evalSource: 'blind_judge',
            evidence: 'Caught stale rule',
            evaluatedAt: new Date().toISOString(),
          },
        ],
        'accepted',
      );
      expect(effDims[0]!.effectiveScore).toBe(1);

      // #23: CLI judge checks & records isolated `session_eval` token budget (using `claude-cli` which
      // runs on drifted workspaces with `disableTools: true`)!
      const usedBeforeCli = todayEvalTokensUsed(db);
      setEvalDailyTokenLimit(db, usedBeforeCli + 500);
      let cliCalls = 0;
      const budgetClaude = makeMockCliRuntime('claude-cli', () => {
        cliCalls += 1;
        return {
          proposedDifficulty: 'L2',
          dimensions: [
            { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
          ],
          findings: [],
        };
      });
      await runSessionEvaluation(db, 'sess-sec-reg', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [{ id: 'cli-claude-budget', kind: 'claude-cli', model: 'claude-sonnet-4-6', family: 'anthropic' }],
        },
        cliRuntimes: { claude: budgetClaude },
      });
      expect(cliCalls).toBe(1);
      expect(todayEvalTokensUsed(db)).toBe(usedBeforeCli + 300);

      // Tighten limit below current usage -> CLI judge MUST circuit-break BEFORE spawning!
      setEvalDailyTokenLimit(db, usedBeforeCli + 100);
      await runSessionEvaluation(db, 'sess-sec-reg', {
        endReason: 'manual',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [{ id: 'cli-claude-budget', kind: 'claude-cli', model: 'claude-sonnet-4-6', family: 'anthropic' }],
        },
        cliRuntimes: { claude: budgetClaude },
      });
      expect(cliCalls).toBe(1);

      // #11: Scheduler `drainPendingBlindEvaluations` (A) retries transient judge failure in a REAL
      // cross-family mixed panel (google contestant -> BOTH codex-cli AND claude-cli selected: codex
      // skipped on drift + claude transient 503 on tick 1 -> retries cleanly on tick 2!), AND (B) does
      // NOT flush a newer staged epoch still in its 20m gate or leak its `lastUserMessage` / `detours`!
      setEvalDailyTokenLimit(db, 10_000_000);
      upsertAgentSession(db, {
        sessionId: 'sess-queue-retry',
        runtimePlugin: 'gemini',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p2',
        cwd: repoDir,
        branch: 'main',
        title: 'Transient retry & staged epoch isolation',
        status: 'idle',
        model: 'gemini-2.5-pro',
        lastUserMessage: 'Initial epoch 1 request',
        settled: true,
        turnCount: 1,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-queue-retry',
        runtimePlugin: 'gemini',
        harvestSource: 'hook_events',
      });
      const ep1Queued = commitStagedSessionEval(db, 'sess-queue-retry', 'manual')!;
      // Stage a brand-new epoch 2 inside its 20m idle window with a NEW user prompt & detour!
      upsertAgentSession(db, {
        sessionId: 'sess-queue-retry',
        cwd: repoDir,
        lastUserMessage: 'EPOCH_2_ONLY_USER_PROMPT_SECRET',
        turnCount: 2,
        settled: true,
      });
      await ingestSettledSessionTree(
        db,
        {
          mainSessionId: 'sess-queue-retry',
          runtimePlugin: 'gemini',
          harvestSource: 'hook_events',
          detours: [{ kind: 'failed_cmd', detail: 'EPOCH_2_ONLY_DETOUR_SECRET' }],
        },
        {
          lastEventWatermark: 'wm-epoch-2-fresh',
        },
      );

      let flakyAttempts = 0;
      let sawEpoch2Contamination = false;
      const flakyClaude = makeMockCliRuntime('claude-cli', (req) => {
        if (
          req.missionPrompt.includes('EPOCH_2_ONLY_DETOUR_SECRET') ||
          req.missionPrompt.includes('EPOCH_2_ONLY_USER_PROMPT_SECRET')
        ) {
          sawEpoch2Contamination = true;
        }
        flakyAttempts += 1;
        if (flakyAttempts === 1) {
          throw new Error('Transient upstream 503');
        }
        return {
          proposedDifficulty: 'L2',
          dimensions: [
            { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
            { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
          ],
          findings: [],
        };
      });

      // Mixed panel on drifted workspace: BOTH codex-cli (openai) and claude-cli (anthropic) are
      // cross-family vs gemini-2.5-pro (google): codex-cli skips on drift + flaky-claude throws 503 ->
      // MUST NOT mark terminal skipped on tick 1, MUST retry on tick 2, AND ZERO epoch-2 leakage!
      const mixedPanelJudges = [
        { id: 'mixed-codex', kind: 'codex-cli' as const, model: 'gpt-5-codex', family: 'openai' as const },
        { id: 'flaky-claude', kind: 'claude-cli' as const, model: 'claude-sonnet-4-6', family: 'anthropic' as const },
      ];
      // Force drift so codex-cli skips while claude-cli runs
      db.prepare("UPDATE session_eval SET snapshot_mode = 'diff_only_snapshot', post_code_fingerprint = NULL WHERE id = ?").run(
        ep1Queued.id,
      );
      const t1 = await drainPendingBlindEvaluations(db, {
        batchLimit: 3,
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          minDifficultyForJudges: 'L1',
          judges: mixedPanelJudges,
        },
        cliRuntimes: { claude: flakyClaude, codex: makeMockCliRuntime('codex-cli', () => ({})) },
      });
      expect(t1.dispatchedCount).toBe(0);
      expect(flakyAttempts).toBe(1);
      // Confirm mixed-codex ACTUALLY triggered drift-isolation skip on tick 1 alongside flaky-claude failure!
      const mixedCodexSkipStep = db
        .prepare(
          `SELECT 1 FROM automation_step
            WHERE module = 'session_eval'
              AND action = 'judge_skipped_drift_isolation'
              AND target_id = ?
            LIMIT 1`,
        )
        .get(`eval:${ep1Queued.id}`);
      expect(mixedCodexSkipStep).toBeTruthy();
      // Verify epoch 2 was NOT prematurely flushed!
      const evalCountAfterT1 = db
        .prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM session_eval WHERE session_id = ?')
        .get('sess-queue-retry')?.cnt;
      expect(evalCountAfterT1).toBe(1);

      // Tick 2: judge recovers -> automatically retries epoch 1 and succeeds with ZERO epoch-2 contamination!
      const t2 = await drainPendingBlindEvaluations(db, {
        batchLimit: 3,
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          minDifficultyForJudges: 'L1',
          judges: mixedPanelJudges,
        },
        cliRuntimes: { claude: flakyClaude, codex: makeMockCliRuntime('codex-cli', () => ({})) },
      });
      expect(t2.dispatchedCount).toBe(1);
      expect(flakyAttempts).toBe(2);
      expect(sawEpoch2Contamination).toBe(false);
      expect(getSessionEvalDetail(db, 'sess-queue-retry')?.eval.id).toBe(ep1Queued.id);
      expect(getSessionEvalDetail(db, 'sess-queue-retry')?.reviews.length).toBe(1);
    } finally {
      db.close();
    }
  });

  it('runToolAgent adapts max_completion_tokens and reasoning_effort=none on HTTP 400 and caches compat across steps', async () => {
    const seenPayloads: Array<Record<string, unknown>> = [];
    let okResponses = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenPayloads.push(payload);
      if ('max_tokens' in payload) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              code: 'unsupported_parameter',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (Array.isArray(payload.tools) && payload.tools.length > 0 && payload.reasoning_effort !== 'none') {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "Function tools with reasoning_effort are not supported for gpt-6.1-terra in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
              param: 'reasoning_effort',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      okResponses += 1;
      if (okResponses === 1) {
        return new Response(
          JSON.stringify({
            model: 'gpt-6.1-terra-2026-10-26',
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'read_file_range', arguments: '{"path":"src/app.ts"}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          model: 'gpt-6.1-terra-2026-10-26',
          usage: { prompt_tokens: 150, completion_tokens: 40, total_tokens: 190 },
          choices: [{ message: { content: '{"ok":true}' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const res = await runToolAgent(
      {
        baseUrl: 'https://example.invalid/v1',
        model: 'gpt-6.1-terra-ga',
        apiKey: 'test-key',
        fetchImpl: mockFetch,
      },
      {
        system: 'Be concise.',
        user: 'Inspect src/app.ts',
        maxTokens: 4096,
        tools: [
          {
            name: 'read_file_range',
            description: 'Read file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
        execute: async () => '1: export const ok = true;',
      },
    );

    expect(res.text).toBe('{"ok":true}');
    expect(res.model).toBe('gpt-6.1-terra-2026-10-26');
    expect(res.toolCalls).toBe(1);
    // Step 0: 2 adaptation retries + 1 ok = 3 requests; Step 1: 1 ok request reusing learned compat = 4 total
    expect(seenPayloads).toHaveLength(4);
    expect(seenPayloads[0]).toHaveProperty('max_tokens', 4096);
    expect(seenPayloads[1]).toHaveProperty('max_completion_tokens', 4096);
    expect(seenPayloads[1]).not.toHaveProperty('max_tokens');
    expect(seenPayloads[2]).toHaveProperty('reasoning_effort', 'none');
    expect(seenPayloads[3]).toHaveProperty('max_completion_tokens', 4096);
    expect(seenPayloads[3]).toHaveProperty('reasoning_effort', 'none');
    expect(seenPayloads[3]).not.toHaveProperty('max_tokens');
  });

  it('rotates fairly across a 4-judge panel despite interleaved L1 skips and sends maxTokens=16384 to API judges', async () => {
    const { repoDir, db } = setupEnv();
    try {

      const fourJudges = [
        { id: 'j-openai', kind: 'openai-compatible' as const, model: 'gpt-6.1-terra-ga', baseUrl: 'https://example.invalid/v1', family: 'openai' as const },
        { id: 'j-deepseek', kind: 'openai-compatible' as const, model: 'deepseek-v4-flash', baseUrl: 'https://example.invalid/v1', family: 'deepseek' as const },
        { id: 'j-google', kind: 'openai-compatible' as const, model: 'gemini-4-neon', baseUrl: 'https://example.invalid/v1', family: 'google' as const },
        { id: 'j-anthropic', kind: 'openai-compatible' as const, model: 'claude-sonnet-5-5-ga', baseUrl: 'https://example.invalid/v1', family: 'anthropic' as const },
      ];

      const invokedModels: string[] = [];
      const observedMaxTokens: number[] = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const model = String(body.model ?? '');
        invokedModels.push(model);
        if (typeof body.max_tokens === 'number') observedMaxTokens.push(body.max_tokens);
        return new Response(
          JSON.stringify({
            model,
            usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 },
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    proposedDifficulty: 'L2',
                    dimensions: [
                      { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                      { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                      { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                      { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
                    ],
                    findings: [],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const seedEval = (sid: string, modelId: string, modelFamily: string, tier: 'L1' | 'L2'): number => {
        const now = new Date().toISOString();
        upsertAgentSession(db, {
          sessionId: sid,
          runtimePlugin: 'codex-cli',
          model: modelId,
          projectKey: 'github.com/local/eval-p2',
          cwd: repoDir,
          status: 'ended',
        });
        const info = db.prepare(
          `INSERT INTO session_eval (
             session_id, eval_epoch, project_key, harness, model_id, model_family,
             end_reason, difficulty_tier, snapshot_mode, diff_files_count, evaluated_at
           ) VALUES (?, 'ep-1', 'github.com/local/eval-p2', 'codex-cli', ?, ?, 'idle_lease', ?, 'diff_only_snapshot', 1, ?)`,
        ).run(sid, modelId, modelFamily, tier, now);
        return Number(info.lastInsertRowid);
      };

      // Part 1: 4 unknown-contestant L2 sessions interleaved with L1 rows (would resonate with id%4 if L1 wasn't excluded)
      const unknownCounts = new Map<string, number>();
      for (let i = 0; i < 4; i += 1) {
        seedEval(`l1-noise-a-${i}`, 'gemini-4-neon', 'google', 'L1');
        seedEval(`l1-noise-b-${i}`, 'gemini-4-neon', 'google', 'L1');
        seedEval(`l1-noise-c-${i}`, 'gemini-4-neon', 'google', 'L1');
        const sid = `rot-unknown-${i}`;
        const evalId = seedEval(sid, 'mcp-client', 'unknown', 'L2');
        invokedModels.length = 0;
        await runSessionEvaluation(db, sid, {
          targetEvalId: evalId,
          endReason: 'idle_lease',
          evalConfigOverride: {
            enabled: true,
            cliCrossJudge: false,
            minDifficultyForJudges: 'L2',
            judges: fourJudges,
          },
          fetchImpl: mockFetch,
        });
        expect(invokedModels).toHaveLength(2);
        for (const m of invokedModels) {
          unknownCounts.set(m, (unknownCounts.get(m) ?? 0) + 1);
        }
      }
      // Every one of the 4 families runs exactly 2 times across 4 sessions
      expect(unknownCounts.get('gpt-6.1-terra-ga')).toBe(2);
      expect(unknownCounts.get('deepseek-v4-flash')).toBe(2);
      expect(unknownCounts.get('gemini-4-neon')).toBe(2);
      expect(unknownCounts.get('claude-sonnet-5-5-ga')).toBe(2);
      // Every API judge call receives maxTokens = 16384
      expect(observedMaxTokens.every((v) => v === 16_384)).toBe(true);

      // Part 2: 3 google-contestant L2 sessions -> rotates across the 3 cross-family judges (2 times each, 0 self-judge)
      const googleCounts = new Map<string, number>();
      for (let i = 0; i < 3; i += 1) {
        seedEval(`l1-pad-${i}`, 'gemini-4-neon', 'google', 'L1');
        const sid = `rot-google-${i}`;
        const evalId = seedEval(sid, 'gemini-4-neon', 'google', 'L2');
        invokedModels.length = 0;
        await runSessionEvaluation(db, sid, {
          targetEvalId: evalId,
          endReason: 'idle_lease',
          evalConfigOverride: {
            enabled: true,
            cliCrossJudge: false,
            minDifficultyForJudges: 'L2',
            judges: fourJudges,
          },
          fetchImpl: mockFetch,
        });
        expect(invokedModels).toHaveLength(2);
        for (const m of invokedModels) {
          googleCounts.set(m, (googleCounts.get(m) ?? 0) + 1);
        }
      }
      expect(googleCounts.get('gpt-6.1-terra-ga')).toBe(2);
      expect(googleCounts.get('deepseek-v4-flash')).toBe(2);
      expect(googleCounts.get('claude-sonnet-5-5-ga')).toBe(2);
      expect(googleCounts.get('gemini-4-neon')).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
