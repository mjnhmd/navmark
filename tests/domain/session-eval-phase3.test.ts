import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import {
  inspectSessionCodeSurvival,
  runCodeSurvivalPatrol,
} from '../../src/domain/codeSurvival.js';
import {
  drainPendingEvalEscalations,
  ensureEvalAutoEscalateCutover,
  escalateEvalFindingsToBug,
  EVAL_VERDICT_FALSE_POSITIVE_PREFIX,
  isEvalEscalationDescendant,
  reconcileEscalationVerdicts,
  selectAutoEscalationFindings,
  type EvalEscalationDispatcher,
} from '../../src/domain/evalEscalation.js';
import { computeEvalLeaderboard } from '../../src/domain/evalLeaderboard.js';
import { computeEvolutionScorecard } from '../../src/domain/evolutionScorecard.js';
import { createItem, findItem } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { recordRuleInjections } from '../../src/domain/ruleAttribution.js';
import { confirmRule, createRule, listRules } from '../../src/domain/rules.js';
import {
  drainPendingBlindEvaluations,
  getSessionEvalDetail,
  listEvalSessionSummaries,
  localizeSessionEvalReviews,
  needsEvalReviewLocalization,
  runSessionEvaluation,
} from '../../src/domain/sessionEval.js';
import {
  commitStagedSessionEval,
  flushReadySessionEvalGates,
  ingestSettledSessionTree,
  updateSessionHumanOutcome,
} from '../../src/domain/sessionHarvest.js';
import {
  evaluateSessionMemoriesDeterministic,
  settleSessionMemoryVerdicts,
} from '../../src/domain/sessionMemoryEval.js';
import {
  listTopics,
  proposeTopics,
  recompileTopicWithAi,
  showTopic,
} from '../../src/domain/topics.js';
import { captureWorkspaceRunmark } from '../../src/domain/workspaceRunmark.js';
import { createApp } from '../../src/server/app.js';
import type { AgentRuntimePlugin } from '../../src/shared/pluginSdk.js';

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
    join(repoDir, 'src', 'base.ts'),
    [
      'export function guardBoilerplate(x: number | null): string | null {',
      '  if (x === null) {',
      '    return null;',
      '  }',
      '  if (x < 0) {',
      '    return null;',
      '  }',
      '  return `val:${x}`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(join(repoDir, 'src', 'trivial.ts'), 'export const stub = 1;\n', 'utf8');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'chore: base commit');
  return repoDir;
}

function seedProject(db: Db, repoDir: string, projectKey = 'github.com/local/eval-p3'): void {
  const proj = addProjectByRemote(db, projectKey);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, default_branch, observed_at, state, created_at, updated_at)
     VALUES (?, 'clone', ?, 'main', ?, 'ok', ?, ?)`,
  ).run(proj.id, repoDir, now, now, now);
}

function makeApprovingJudge(
  id: 'claude-cli' | 'codex-cli',
  proposedDifficulty: 'L1' | 'L2' | 'L3' | 'L4' = 'L2',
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
      return { installed: true, reachable: true, details: 'mock ready' };
    },
    async executeStage<T = unknown>() {
      const out = {
        proposedDifficulty,
        dimensions: [
          { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'clean' },
          { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'clean' },
          { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'clean' },
          { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'clean' },
        ],
        findings: [],
      };
      return {
        externalSessionId: `${id}-mock`,
        structured: out as T,
        rawLastMessage: JSON.stringify(out),
        usage: { promptTokens: 100, completionTokens: 50, cachedTokens: 0, estimated: false },
      };
    },
  };
}

describe('Phase 3: Squash/Rebase Code Survival Patrol, Revert Backfill & latest_session_eval 3D Leaderboards', () => {
  const tempRoots: string[] = [];
  const origNavmarkHome = process.env.NAVMARK_HOME;
  const origAgentHome = process.env.NAVMARK_AGENT_HOME;

  afterEach(() => {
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
    const root = mkdtempSync(join(tmpdir(), 'navmark-p3-'));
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

  it('accurately tracks >64KB diff merged via PR Squash Merge via baseline-subtracted Context-3 shingles, and keeps low-distinctiveness unmerged edits NULL', async () => {
    const { repoDir, db } = setupEnv();
    try {
      // Create feature branch for large (>64KB) change + boilerplate-containing file
      git(repoDir, 'checkout', '-b', 'feat/squash-large');
      const preRunmark = captureWorkspaceRunmark(repoDir);

      // Generate >70KB file so frozen_diff_text truncates at 64KB, testing pre-truncation Context-3 extraction!
      const bigLines: string[] = [];
      for (let i = 1; i <= 1400; i += 1) {
        bigLines.push(
          `export function computeWidgetMetric_${i}(input: number): number { return input * ${i} + ${i % 17}; }`,
        );
      }
      writeFileSync(join(repoDir, 'src', 'largeModule.ts'), `${bigLines.join('\n')}\n`, 'utf8');
      writeFileSync(
        join(repoDir, 'src', 'base.ts'),
        [
          'export function guardBoilerplate(x: number | null): string | null {',
          '  if (x === null) {',
          '    return null;',
          '  }',
          '  if (x < 0) {',
          '    return null;',
          '  }',
          '  if (x > 999999) {',
          '    return "overflow_guarded";',
          '  }',
          '  return `val:${x}`;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repoDir, 'add', '.');
      git(repoDir, 'commit', '-m', 'feat: add large module and overflow guard');

      upsertAgentSession(db, {
        sessionId: 'sess-squash-large',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'feat/squash-large',
        title: 'Add large widget metrics module',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        turnCount: 2,
        preRunmark,
      });

      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-squash-large',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      const evalRec = commitStagedSessionEval(db, 'sess-squash-large', 'manual')!;
      expect(evalRec.frozenDiffText).toContain('[truncated at 65536 bytes]');
      expect(evalRec.linesAttributed).toBeGreaterThan(1000);

      // PR Squash Merge into main (creates a brand-new commit SHA, original SHA is NOT an ancestor of main!)
      git(repoDir, 'checkout', 'main');
      git(repoDir, 'merge', '--squash', 'feat/squash-large');
      git(repoDir, 'commit', '-m', 'feat: squash PR #42 large widget metrics');
      git(repoDir, 'branch', '-D', 'feat/squash-large');

      const t8d = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
      const survivalRes = inspectSessionCodeSurvival(db, evalRec.id, { now: t8d });
      expect(survivalRes.survivalMethod).toBe('patch_or_line_match');
      expect(survivalRes.survivalRate7d).not.toBeNull();
      expect(survivalRes.survivalRate7d!).toBeGreaterThanOrEqual(0.95);
      expect(survivalRes.reverted).toBe(false);

      // Low-distinctiveness trivial edit (lines_attributed === 0) with NO patch-id hit on main MUST remain NULL!
      const preTrivial = captureWorkspaceRunmark(repoDir);
      writeFileSync(join(repoDir, 'src', 'trivial.ts'), '// comment only\n', 'utf8');
      upsertAgentSession(db, {
        sessionId: 'sess-low-distinct',
        runtimePlugin: 'codex',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'feat/abandoned-trivial',
        title: 'Comment tweak',
        status: 'idle',
        model: 'gpt-5-codex',
        settled: true,
        turnCount: 1,
        preRunmark: preTrivial,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-low-distinct',
        runtimePlugin: 'codex',
        harvestSource: 'hook_events',
      });
      const trivialEval = commitStagedSessionEval(db, 'sess-low-distinct', 'manual')!;
      expect(trivialEval.linesAttributed).toBe(0);
      // Revert working tree back to clean main
      git(repoDir, 'checkout', '--', 'src/trivial.ts');

      const trivialSurvival = inspectSessionCodeSurvival(db, trivialEval.id, {
        ignoreAgeGate: true,
      });
      expect(trivialSurvival.survivalRate7d).toBeNull();
      expect(trivialSurvival.reverted).toBe(false);
    } finally {
      db.close();
    }
  });

  it('marks unmerged live feature branch as unmerged_pending with NULL survival and zero judge/memory penalties', async () => {
    const { repoDir, db } = setupEnv();
    try {
      git(repoDir, 'checkout', '-b', 'feat/long-running-pr');
      const preRunmark = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'feature.ts'),
        [
          'export function featureWorkflow(items: string[]): number {',
          '  const unique = new Set(items.map((s) => s.trim()).filter(Boolean));',
          '  return unique.size * 10;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repoDir, 'add', 'src/feature.ts');
      git(repoDir, 'commit', '-m', 'feat: add feature workflow');

      upsertAgentSession(db, {
        sessionId: 'sess-unmerged-1',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'feat/long-running-pr',
        title: 'Implement feature workflow',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        turnCount: 2,
        preRunmark,
      });

      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-unmerged-1',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });

      const detail = await runSessionEvaluation(db, 'sess-unmerged-1', {
        endReason: 'manual',
        evalConfigOverride: { enabled: true, cliCrossJudge: true, judges: [] },
        cliRuntimes: { codex: makeApprovingJudge('codex-cli') },
      });

      // Switch back to main without merging feat/long-running-pr
      git(repoDir, 'checkout', 'main');

      const res = inspectSessionCodeSurvival(db, detail.eval.id, { ignoreAgeGate: true });
      expect(res.survivalMethod).toBe('unmerged_pending');
      expect(res.survivalRate7d).toBeNull();
      expect(res.reverted).toBe(false);
      expect(res.fnPenalizedReviews).toBe(0);

      const refreshed = getSessionEvalDetail(db, 'sess-unmerged-1')!;
      expect(refreshed.reviews[0]!.fnPenalized).toBe(false);
    } finally {
      db.close();
    }
  });

  it('auto-backfills on git revert: revokes helped rule delta, marks approving judge fn_penalized=1, and downgrades problem_solving to 1★', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const rule = confirmRule(
        db,
        createRule(db, {
          projectKey: 'github.com/local/eval-p3',
          title: 'Validate parser inputs',
          cue: 'parser',
          cueGlobs: ['src/parser.ts'],
          mechanism: 'Invalid input crashes parser',
          action: 'Always validate input bounds',
        }).id,
        'human',
      );

      const preRunmark = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'parser.ts'),
        [
          'export function parseConfigLine(line: string): [string, string] | null {',
          '  const idx = line.indexOf("=");',
          '  if (idx <= 0) return null;',
          '  return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repoDir, 'add', 'src/parser.ts');
      git(repoDir, 'commit', '-m', 'feat: add config line parser');
      const committedSha = git(repoDir, 'rev-parse', 'HEAD');

      upsertAgentSession(db, {
        sessionId: 'sess-reverted-1',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'main',
        title: 'Add config parser',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        turnCount: 2,
        preRunmark,
      });

      recordRuleInjections(db, {
        sessionId: 'sess-reverted-1',
        inlineRules: [rule.id],
      });

      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-reverted-1',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
        commandsRan: [
          { cmd: 'npm test', matchedContract: 'test', corroborated: true, passed: true, exitCode: 0 },
        ],
      });

      const beforeRevert = await runSessionEvaluation(db, 'sess-reverted-1', {
        endReason: 'manual',
        evalConfigOverride: { enabled: true, cliCrossJudge: true, judges: [] },
        cliRuntimes: { codex: makeApprovingJudge('codex-cli') },
      });
      // Grant 'helped' credit to rule #1 before revert
      settleSessionMemoryVerdicts(db, {
        evalId: beforeRevert.eval.id,
        sessionId: 'sess-reverted-1',
        projectKey: 'github.com/local/eval-p3',
        entries: [
          {
            assetKind: 'rule',
            assetId: String(rule.id),
            mountMode: 'inline',
            scopeOverlapped: true,
            modelComplied: true,
            verdict: 'helped',
            evalSource: 'blind_judge',
            evidence: 'Initially helped',
          },
        ],
      });

      expect(listRules(db, { status: 'all' }).find((r) => r.id === rule.id)?.helpedCount).toBe(1);
      expect(beforeRevert.aggregatedDimensions.problem_solving.score).toBe(5);

      // Revert the commit on main!
      git(repoDir, 'revert', '--no-edit', committedSha);

      const patrol = runCodeSurvivalPatrol(db, {
        now: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000),
      });
      expect(patrol.reverted).toBe(1);
      expect(patrol.fnPenalizedReviews).toBe(1);

      // 1. Helped credit was automatically revoked via single session_memory_eval delta settlement!
      expect(listRules(db, { status: 'all' }).find((r) => r.id === rule.id)?.helpedCount).toBe(0);

      // 2. Approving judge marked fn_penalized=1 AND problem_solving downgraded to 1★!
      const afterRevert = getSessionEvalDetail(db, 'sess-reverted-1')!;
      expect(afterRevert.eval.reverted).toBe(true);
      expect(afterRevert.reviews[0]!.fnPenalized).toBe(true);
      expect(afterRevert.aggregatedDimensions.problem_solving.score).toBe(1);
    } finally {
      db.close();
    }
  });

  it('deduplicates multi-epoch sessions via latest_session_eval, tracks Rescue Wins, pre-hoc memory contrast, and serves GET /api/eval/leaderboard', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const { item } = createItem(db, {
        kind: 'bug',
        title: 'Complex race condition in checkout pipeline',
        projects: ['github.com/local/eval-p3'],
      });

      const rule = confirmRule(
        db,
        createRule(db, {
          projectKey: 'github.com/local/eval-p3',
          title: 'Serialize checkout mutations',
          cue: 'checkout',
          cueGlobs: ['src/base.ts'],
          mechanism: 'Concurrent writes race',
          action: 'Wrap mutations in transaction',
        }).id,
        'human',
      );

      // 1. Multi-epoch session (L2): epoch 1 then epoch 2 -> MUST only count ONCE in leaderboard!
      const pre1 = captureWorkspaceRunmark(repoDir);
      writeFileSync(join(repoDir, 'src', 'm1.ts'), 'export const a = 1;\n', 'utf8');
      writeFileSync(join(repoDir, 'src', 'm2.ts'), 'export const b = 2;\n', 'utf8');
      git(repoDir, 'add', '.');
      git(repoDir, 'commit', '-m', 'feat: epoch 1');

      upsertAgentSession(db, {
        sessionId: 'sess-multi-epoch',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'main',
        title: 'Routine multi-epoch task',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        turnCount: 1,
        preRunmark: pre1,
      });
      recordRuleInjections(db, { sessionId: 'sess-multi-epoch', inlineRules: [rule.id] });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-multi-epoch',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
        signals: { readsBeforeFirstEdit: 2 },
      });
      const ep1 = commitStagedSessionEval(db, 'sess-multi-epoch', 'idle_lease')!;

      // Second epoch on SAME session_id
      writeFileSync(join(repoDir, 'src', 'm2.ts'), 'export const b = 3;\n', 'utf8');
      git(repoDir, 'add', '.');
      git(repoDir, 'commit', '-m', 'feat: epoch 2');
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-multi-epoch',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
        signals: { readsBeforeFirstEdit: 3 },
      });
      const ep2 = commitStagedSessionEval(db, 'sess-multi-epoch', 'manual')!;
      expect(ep2.id).toBeGreaterThan(ep1.id);
      await updateSessionHumanOutcome(db, 'sess-multi-epoch', 'accepted');

      // 2. Prior failed L3 session + same-model retry (NOT a Rescue Win!) + cross-model Rescue Win (REAL difficulty fusion + REAL survival patrol!)
      upsertAgentSession(db, {
        sessionId: 'sess-hard-failed',
        runtimePlugin: 'codex',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'main',
        itemId: item.id,
        title: 'First attempt on race condition',
        status: 'idle',
        model: 'gpt-5-codex',
        settled: true,
        turnCount: 3,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-hard-failed',
        runtimePlugin: 'codex',
        harvestSource: 'hook_events',
      });
      await updateSessionHumanOutcome(db, 'sess-hard-failed', 'rolled_back');
      await runSessionEvaluation(db, 'sess-hard-failed', {
        endReason: 'manual',
        evalConfigOverride: { enabled: true, cliCrossJudge: true, judges: [] },
        cliRuntimes: { claude: makeApprovingJudge('claude-cli', 'L3') },
      });

      // Same-model retry (gpt-5-codex retrying gpt-5-codex) -> MUST NOT set rescuePrevSessionId!
      const preSameModel = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'sameModelAttempt.ts'),
        [
          'export function retryAttempt(n: number): number {',
          '  if (n <= 0) return 0;',
          '  return n * 2 + 1;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repoDir, 'add', '.');
      git(repoDir, 'commit', '-m', 'chore: same model retry');
      upsertAgentSession(db, {
        sessionId: 'sess-same-model-retry',
        runtimePlugin: 'codex',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'main',
        itemId: item.id,
        title: 'Same model retry',
        status: 'idle',
        model: 'gpt-5-codex',
        settled: true,
        turnCount: 2,
        preRunmark: preSameModel,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-same-model-retry',
        runtimePlugin: 'codex',
        harvestSource: 'hook_events',
        commandsRan: [
          { cmd: 'npm test', matchedContract: 'test', corroborated: true, passed: true, exitCode: 0 },
        ],
      });
      const sameModelDetail = await runSessionEvaluation(db, 'sess-same-model-retry', {
        endReason: 'manual',
        evalConfigOverride: { enabled: true, cliCrossJudge: true, judges: [] },
        cliRuntimes: { claude: makeApprovingJudge('claude-cli', 'L3') },
      });
      expect(sameModelDetail.eval.rescuePrevSessionId).toBeNull();
      await updateSessionHumanOutcome(db, 'sess-same-model-retry', 'accepted');

      // Cross-model Rescue session (claude-opus-4-6 succeeds after gpt-5-codex rolled back!)
      const preRescue = captureWorkspaceRunmark(repoDir);
      mkdirSync(join(repoDir, 'src', 'auth'), { recursive: true });
      writeFileSync(
        join(repoDir, 'src', 'auth', 'rescueLock.ts'),
        [
          'export class CheckoutMutex {',
          '  private locked = false;',
          '  acquire(): boolean {',
          '    if (this.locked) return false;',
          '    this.locked = true;',
          '    return true;',
          '  }',
          '  release(): void {',
          '    this.locked = false;',
          '  }',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(repoDir, 'src', 'rescue.ts'),
        'import { CheckoutMutex } from "./auth/rescueLock.js";\nexport const mutex = new CheckoutMutex();\nexport const fixedRace = true;\n',
        'utf8',
      );
      git(repoDir, 'add', '.');
      git(repoDir, 'commit', '-m', 'fix: resolve checkout race condition with mutex');

      upsertAgentSession(db, {
        sessionId: 'sess-hard-rescue',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'main',
        itemId: item.id,
        title: 'Rescue race condition fix',
        status: 'idle',
        model: 'claude-opus-4-6',
        settled: true,
        turnCount: 2,
        preRunmark: preRescue,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-hard-rescue',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
        commandsRan: [
          { cmd: 'npm test', matchedContract: 'test', corroborated: true, passed: true, exitCode: 0 },
        ],
      });
      const rescueDetail = await runSessionEvaluation(db, 'sess-hard-rescue', {
        endReason: 'manual',
        evalConfigOverride: { enabled: true, cliCrossJudge: true, judges: [] },
        cliRuntimes: { codex: makeApprovingJudge('codex-cli', 'L3') },
      });
      await updateSessionHumanOutcome(db, 'sess-hard-rescue', 'accepted');
      expect(rescueDetail.eval.rescuePrevSessionId).toBe('sess-hard-failed');
      // Real difficulty fusion produced L3 with ZERO manual SQL updates!
      expect(rescueDetail.eval.difficultyTier).toBe('L3');

      // BEFORE survival patrol (`survival_rate_7d === NULL`): Rescue Win MUST NOT be granted yet (#27)!
      const boardBeforeSurvival = computeEvalLeaderboard(db, { windowDays: 30 });
      expect(
        boardBeforeSurvival.hardBoard.find((r) => r.modelId === 'claude-opus-4-6')?.rescueWins,
      ).toBe(0);

      // Run REAL code survival patrol at T+8d (real age gate, NO ignoreAgeGate shortcut!) -> awards Rescue Win!
      const rescueSurv = inspectSessionCodeSurvival(db, rescueDetail.eval.id, {
        now: new Date(Date.parse(rescueDetail.eval.evaluatedAt) + 8 * 24 * 60 * 60 * 1000),
      });
      expect(rescueSurv.survivalRate7d).not.toBeNull();
      expect(rescueSurv.survivalRate7d!).toBeGreaterThanOrEqual(0.5);

      const board = computeEvalLeaderboard(db, { windowDays: 30 });
      // Strictly 4 unique sessions (NOT 5 despite 2 epochs on sess-multi-epoch!)
      expect(board.totalEvaluatedSessions).toBe(4);

      // Routine board has claude-sonnet-4-6 counted strictly ONCE with 100% confirmed 1st-pass
      const sonnetRoutine = board.routineBoard.find((r) => r.modelId === 'claude-sonnet-4-6');
      expect(sonnetRoutine?.confirmedCount).toBe(1);
      expect(sonnetRoutine?.firstPassCount).toBe(1);
      expect(sonnetRoutine?.firstPassRate).toBe(1);

      // Hard board shows claude-opus-4-6 with 1 Rescue Win, and gpt-5-codex with 0 Rescue Wins!
      const opusHard = board.hardBoard.find((r) => r.modelId === 'claude-opus-4-6');
      expect(opusHard?.rescueWins).toBe(1);
      expect(opusHard?.passedCount).toBe(1);
      const codexHard = board.hardBoard.find((r) => r.modelId === 'gpt-5-codex');
      expect(codexHard?.rescueWins).toBe(0);

      // Pre-hoc memory contrast reports sample sizes accurately with significant=false when N<5
      expect(board.memoryContrast.length).toBeGreaterThan(0);
      expect(board.memoryContrast.every((b) => b.significant === false)).toBe(true);

      // HTTP endpoint returns identical summary
      const app = createApp(db);
      const res = await app.request('/api/eval/leaderboard?windowDays=30');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { totalEvaluatedSessions: number };
      expect(json.totalEvaluatedSessions).toBe(4);
    } finally {
      db.close();
    }
  });

  it('fixes scheduler queue draining (#11), pre-session revert false positive on Squash Merge (#14), uncommitted-only main session (#15), frozen 7d survival at day-14 (#16), and scorecard vs leaderboard firstPassRate parity (#28)', async () => {
    const { root, repoDir, db } = setupEnv();
    try {
      // #14: Seed a PRE-SESSION historical `Revert "..."` commit on `src/base.ts` BEFORE the session starts!
      writeFileSync(join(repoDir, 'src', 'base.ts'), 'export const tempBad = 1;\n', 'utf8');
      git(repoDir, 'add', 'src/base.ts');
      git(repoDir, 'commit', '-m', 'feat: old temp change');
      const oldBadSha = git(repoDir, 'rev-parse', 'HEAD');
      git(repoDir, 'revert', '--no-edit', oldBadSha);

      // Now start a fresh feature branch session modifying `src/base.ts`, then Squash Merge into main
      git(repoDir, 'checkout', '-b', 'feat/squash-after-old-revert');
      const preSquash = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'base.ts'),
        [
          'export function guardBoilerplate(x: number | null): string | null {',
          '  if (x === null) return null;',
          '  if (x < 0) return null;',
          '  if (x > 1000) return "clamped_max";',
          '  const normalized = Math.floor(x * 10) / 10;',
          '  return `val:${normalized}`;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repoDir, 'add', 'src/base.ts');
      git(repoDir, 'commit', '-m', 'feat: normalize boilerplate value');

      upsertAgentSession(db, {
        sessionId: 'sess-squash-post-hist-revert',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'feat/squash-after-old-revert',
        title: 'Normalize boilerplate value',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        preRunmark: preSquash,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-squash-post-hist-revert',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      const squashEval = commitStagedSessionEval(db, 'sess-squash-post-hist-revert', 'manual')!;
      // Set evaluatedAt strictly AFTER the historical revert commit timestamp
      const futureEvalIso = new Date(Date.now() + 60_000).toISOString();
      db.prepare('UPDATE session_eval SET evaluated_at = ? WHERE id = ?').run(futureEvalIso, squashEval.id);

      git(repoDir, 'checkout', 'main');
      git(repoDir, 'merge', '--squash', 'feat/squash-after-old-revert');
      git(repoDir, 'commit', '-m', 'feat: squash normalize boilerplate');
      git(repoDir, 'branch', '-D', 'feat/squash-after-old-revert');

      // Day-7 patrol MUST NOT be fooled by the pre-session historical `Revert` commit!
      const day7Now = new Date(Date.parse(futureEvalIso) + 8 * 24 * 60 * 60 * 1000);
      const day7Res = inspectSessionCodeSurvival(db, squashEval.id, { now: day7Now });
      expect(day7Res.reverted).toBe(false);
      expect(day7Res.survivalRate7d).not.toBeNull();
      expect(day7Res.survivalRate7d!).toBeGreaterThanOrEqual(0.8);

      // #16: Modify file later and run Day-14 patrol -> `survival_rate_7d` MUST stay frozen while `survival_rate_14d` updates!
      writeFileSync(join(repoDir, 'src', 'base.ts'), 'export function completelyRewritten() { return 0; }\n', 'utf8');
      git(repoDir, 'add', 'src/base.ts');
      git(repoDir, 'commit', '-m', 'refactor: rewrite boilerplate completely');
      const day14Now = new Date(Date.parse(futureEvalIso) + 15 * 24 * 60 * 60 * 1000);
      const day14Res = inspectSessionCodeSurvival(db, squashEval.id, { now: day14Now });
      expect(day14Res.survivalRate7d).toBe(day7Res.survivalRate7d);
      expect(day14Res.survivalRate14d).not.toBeNull();
      expect(day14Res.survivalRate14d!).toBeLessThan(day7Res.survivalRate7d!);

      // #16 (first check at day >= 14 + consistent 14d problem_solving cap):
      // When the VERY FIRST patrol runs at day 15 (no prior 7d check), `survival_rate_7d` MUST stay NULL
      // (never fabricate a 7d measurement!), ONLY `survival_rate_14d` is written, AND if 14d < 0.25 without
      // explicit revert, contestant `problem_solving` is ALSO capped at 1★ consistently with judge/memory penalties!
      const preDay14Only = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'day14only.ts'),
        [
          'export function computeDay14Metric(v: number): number {',
          '  const clamped = Math.max(0, Math.min(1000, v));',
          '  return clamped * 7 + 3;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repoDir, 'add', 'src/day14only.ts');
      git(repoDir, 'commit', '-m', 'fix: lint');
      upsertAgentSession(db, {
        sessionId: 'sess-day14-first-check',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'main',
        title: 'Day 14 first check session',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        preRunmark: preDay14Only,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-day14-first-check',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
        commandsRan: [
          { cmd: 'npm test', matchedContract: 'test', corroborated: true, passed: true, exitCode: 0 },
        ],
      });
      const day14EvalDetail = await runSessionEvaluation(db, 'sess-day14-first-check', {
        endReason: 'manual',
        evalConfigOverride: { enabled: true, cliCrossJudge: true, judges: [] },
        cliRuntimes: { codex: makeApprovingJudge('codex-cli', 'L2') },
      });
      expect(day14EvalDetail.aggregatedDimensions.problem_solving.score).toBe(5);

      // #14: Another unrelated commit with the SAME short subject `"fix: lint"` gets reverted while
      // `src/day14only.ts` is 100% intact -> MUST NOT mark our session reverted!
      writeFileSync(join(repoDir, 'src', 'other.ts'), 'export const other = 1;\n', 'utf8');
      git(repoDir, 'add', 'src/other.ts');
      git(repoDir, 'commit', '-m', 'fix: lint');
      const otherSha = git(repoDir, 'rev-parse', 'HEAD');
      git(repoDir, 'revert', '--no-edit', otherSha);
      const unrelatedRevertRes = inspectSessionCodeSurvival(db, day14EvalDetail.eval.id, {
        now: new Date(Date.parse(day14EvalDetail.eval.evaluatedAt) + 8 * 24 * 60 * 60 * 1000),
      });
      expect(unrelatedRevertRes.reverted).toBe(false);
      expect(unrelatedRevertRes.survivalRate7d).toBeGreaterThanOrEqual(0.9);

      // Now reset survival_rate_7d to NULL to simulate first patrol occurring only on day 15 after full rewrite
      db.prepare('UPDATE session_eval SET survival_rate_7d = NULL, survival_rate_14d = NULL WHERE id = ?').run(
        day14EvalDetail.eval.id,
      );
      writeFileSync(join(repoDir, 'src', 'day14only.ts'), 'export const wiped = true;\n', 'utf8');
      git(repoDir, 'add', 'src/day14only.ts');
      git(repoDir, 'commit', '-m', 'refactor: replace day14only completely');
      const day15FirstRes = inspectSessionCodeSurvival(db, day14EvalDetail.eval.id, {
        now: new Date(Date.parse(day14EvalDetail.eval.evaluatedAt) + 15 * 24 * 60 * 60 * 1000),
      });
      expect(day15FirstRes.survivalRate7d).toBeNull();
      expect(day15FirstRes.survivalRate14d).toBe(0);
      expect(day15FirstRes.reverted).toBe(false);
      // Contestant problem_solving is capped at 1★ consistently with 14d rewrite backfill!
      expect(getSessionEvalDetail(db, 'sess-day14-first-check')?.aggregatedDimensions.problem_solving.score).toBe(1);

      // #15: Uncommitted-only session on `main` (commitCount=0, uncommittedDirtyCount=1) MUST be `unmerged_pending`, NOT 0% survival!
      const preDirtyMain = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'uncommitted.ts'),
        [
          'export function draftUncommitted(a: number, b: number): number {',
          '  const total = a + b + 42;',
          '  return total * 2;',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      upsertAgentSession(db, {
        sessionId: 'sess-uncommitted-main',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey: 'github.com/local/eval-p3',
        cwd: repoDir,
        branch: 'main',
        title: 'Uncommitted work on main',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        settled: true,
        preRunmark: preDirtyMain,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-uncommitted-main',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      const dirtyEvalDetail = await runSessionEvaluation(db, 'sess-uncommitted-main', {
        endReason: 'manual',
        evalConfigOverride: { enabled: true, cliCrossJudge: true, judges: [] },
        cliRuntimes: { codex: makeApprovingJudge('codex-cli', 'L2') },
      });
      expect(dirtyEvalDetail.eval.commitCount).toBe(0);
      expect(dirtyEvalDetail.eval.uncommittedDirtyCount).toBe(1);
      const dirtySurvival = inspectSessionCodeSurvival(db, dirtyEvalDetail.eval.id, { ignoreAgeGate: true });
      expect(dirtySurvival.survivalMethod).toBe('unmerged_pending');
      expect(dirtySurvival.survivalRate7d).toBeNull();
      expect(dirtySurvival.reverted).toBe(false);
      expect(dirtySurvival.fnPenalizedReviews).toBe(0);
      expect(getSessionEvalDetail(db, 'sess-uncommitted-main')?.reviews[0]?.fnPenalized).toBe(false);

      // Clean working tree before queue test
      rmSync(join(repoDir, 'src', 'uncommitted.ts'), { force: true });

      // #11: Decoupled scheduler queue drains 5 sessions (3 idle-flushed + 1 archived + 1 item_advanced) across 2 ticks!
      const queueIds = ['q-idle-1', 'q-idle-2', 'q-idle-3', 'q-archived-4', 'q-advanced-5'];
      for (const sid of queueIds) {
        upsertAgentSession(db, {
          sessionId: sid,
          runtimePlugin: 'claude-code',
          origin: 'hook_passive',
          projectKey: 'github.com/local/eval-p3',
          cwd: repoDir,
          branch: 'main',
          title: `Queued session ${sid}`,
          status: 'idle',
          model: 'claude-sonnet-4-6',
          settled: true,
        });
        await ingestSettledSessionTree(db, {
          mainSessionId: sid,
          runtimePlugin: 'claude-code',
          harvestSource: 'hook_events',
        });
      }
      // Commit 2 via non-idle gates BEFORE scheduler runs!
      commitStagedSessionEval(db, 'q-archived-4', 'archived');
      commitStagedSessionEval(db, 'q-advanced-5', 'item_advanced');

      const judgeMock = makeApprovingJudge('codex-cli', 'L2');
      // Tick 1 scans 3 oldest unreviewed evals: earlier drifted `squashEval` is cleanly skipped by
      // codex-cli drift isolation (#12) and marked terminal, while 2 live queued evals get reviewed.
      const tick1 = await drainPendingBlindEvaluations(db, {
        batchLimit: 3,
        now: new Date(Date.now() + 30 * 60_000),
        evalConfigOverride: { enabled: true, cliCrossJudge: true, minDifficultyForJudges: 'L1', judges: [] },
        cliRuntimes: { codex: judgeMock },
      });
      expect(tick1.flushedCount).toBe(3);
      expect(tick1.dispatchedCount).toBe(2);
      expect(getSessionEvalDetail(db, 'sess-squash-post-hist-revert')?.reviews.length).toBe(0);

      // Tick 2 drains the remaining 3 queued evals cleanly (zero spin-loop on skipped drifted eval!)
      const tick2 = await drainPendingBlindEvaluations(db, {
        batchLimit: 3,
        now: new Date(Date.now() + 35 * 60_000),
        evalConfigOverride: { enabled: true, cliCrossJudge: true, minDifficultyForJudges: 'L1', judges: [] },
        cliRuntimes: { codex: judgeMock },
      });
      expect(tick2.dispatchedCount).toBe(3);
      for (const sid of queueIds) {
        expect(getSessionEvalDetail(db, sid)?.reviews.length).toBe(1);
      }

      // Tick 3: queue is fully empty!
      const tick3 = await drainPendingBlindEvaluations(db, {
        batchLimit: 3,
        now: new Date(Date.now() + 40 * 60_000),
        evalConfigOverride: { enabled: true, cliCrossJudge: true, minDifficultyForJudges: 'L1', judges: [] },
        cliRuntimes: { codex: judgeMock },
      });
      expect(tick3.dispatchedCount).toBe(0);

      // #28: `evolutionScorecard` and `evalLeaderboard` agree on `firstPassRate` when review_verdict='block'
      const parityDb = openDb(join(root, 'parity.db'));
      try {
        upsertAgentSession(parityDb, {
          sessionId: 'p-pass',
          runtimePlugin: 'claude-code',
          cwd: repoDir,
          projectKey: 'github.com/local/eval-p3',
          title: 'Clean pass',
          status: 'idle',
          model: 'claude-sonnet-4-6',
          settled: true,
        });
        await ingestSettledSessionTree(parityDb, {
          mainSessionId: 'p-pass',
          runtimePlugin: 'claude-code',
          harvestSource: 'hook_events',
          reviewVerdict: 'pass',
        });
        commitStagedSessionEval(parityDb, 'p-pass', 'manual');
        await updateSessionHumanOutcome(parityDb, 'p-pass', 'accepted');

        upsertAgentSession(parityDb, {
          sessionId: 'p-blocked',
          runtimePlugin: 'claude-code',
          cwd: repoDir,
          projectKey: 'github.com/local/eval-p3',
          title: 'Blocked review',
          status: 'idle',
          model: 'claude-sonnet-4-6',
          settled: true,
        });
        await ingestSettledSessionTree(parityDb, {
          mainSessionId: 'p-blocked',
          runtimePlugin: 'claude-code',
          harvestSource: 'hook_events',
          reviewVerdict: 'block',
        });
        commitStagedSessionEval(parityDb, 'p-blocked', 'manual');
        await updateSessionHumanOutcome(parityDb, 'p-blocked', 'accepted');

        const scorecard = computeEvolutionScorecard(parityDb, { windowDays: 7 });
        const leaderboard = computeEvalLeaderboard(parityDb, { windowDays: 7 });
        expect(scorecard.execution.firstPassRate).toBe(0.5);
        expect(leaderboard.routineBoard[0]?.firstPassRate).toBe(0.5);
      } finally {
        parityDb.close();
      }
    } finally {
      db.close();
    }
  });

  it('serves lightweight GET /api/eval/sessions?view=summary, hardBoard breakdown, and POST /api/knowledge/topics/:id/recompile', async () => {
    const { root, repoDir, db } = setupEnv();
    try {
      const app = createApp(db);
      const now = new Date().toISOString();

      // Seed 2 hard L3 sessions (1 awaiting verification, 1 explicit rework) + 1 routine L1 session
      const seedSess = (
        sid: string,
        title: string,
        model: string,
        family: string,
        tier: 'L1' | 'L2' | 'L3' | 'L4',
        withHarvest: boolean,
        humanOutcome: 'pending' | 'accepted' | 'reworked' | 'rolled_back' | 'abandoned' = 'pending',
      ) => {
        upsertAgentSession(db, {
          sessionId: sid,
          runtimePlugin: 'codex-cli',
          cwd: repoDir,
          projectKey: 'github.com/local/eval-p3',
          title,
          status: 'idle',
          model,
          settled: true,
        });
        if (withHarvest) {
          db.prepare(
            `INSERT INTO session_harvest (
               session_id, project_key, harvest_source, human_outcome, created_at, updated_at
             ) VALUES (?, 'github.com/local/eval-p3', 'hook_events', ?, ?, ?)`,
          ).run(sid, humanOutcome, now, now);
        }
        const info = db
          .prepare(
            `INSERT INTO session_eval (
               session_id, eval_epoch, project_key, harness, model_id, model_family,
               end_reason, difficulty_tier, snapshot_mode, diff_files_count, evaluated_at
             ) VALUES (?, 'ep-1', 'github.com/local/eval-p3', 'codex-cli', ?, ?, 'idle_lease', ?, 'diff_only_snapshot', 1, ?)`,
          )
          .run(sid, model, family, tier, now);
        return Number(info.lastInsertRowid);
      };

      const evalAwait = seedSess('sum-hard-1', 'Fix retry jitter', 'gpt-6.1-terra', 'openai', 'L3', true, 'pending');
      seedSess('sum-hard-2', 'Refactor cache lock', 'gpt-6.1-terra', 'openai', 'L3', true, 'reworked');
      seedSess('sum-routine-1', 'Minor label tweak', 'claude-sonnet-5-5', 'anthropic', 'L1', false, 'pending');

      // Attach a cross-family blind review with 1 pending finding on evalAwait
      db.prepare(
        `INSERT INTO session_eval_review (
           eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
           same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
           dimensions_json, findings_json, filtered_no_triple_count, fn_penalized, created_at, updated_at
         ) VALUES (?, 'sum-hard-1', 'j-claude', 'api:openai-compatible', 'claude-sonnet-5-5', 'anthropic',
           0, 1, 'diff_only_snapshot', 'digest-1', 'L3', ?, ?, 0, 0, ?, ?)`,
      ).run(
        evalAwait,
        JSON.stringify([
          { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'clear' },
          { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'good' },
          { dimension: 'reasoning', baseAnchorScore: 3, penalizedByFindingIds: ['F1'], confidence: 'high', evidenceRefs: [], rationale: 'missed edge' },
          { dimension: 'problem_solving', baseAnchorScore: 3, penalizedByFindingIds: ['F1'], confidence: 'high', evidenceRefs: [], rationale: 'needs fix' },
        ]),
        JSON.stringify([
          {
            findingId: 'F1',
            severity: 'should_fix',
            filePath: 'src/base.ts',
            lineStart: 5,
            trigger: 'Negative timeout passed',
            consequence: 'Immediate abort loop',
          },
        ]),
        now,
        now,
      );

      // 1. Summary view returns unified counts + accurate per-filter results
      const sumRes = await app.request('/api/eval/sessions?view=summary&windowDays=30&filter=reviewed&limit=10');
      expect(sumRes.status).toBe(200);
      const sumJson = (await sumRes.json()) as {
        evals: Array<{
          sessionId: string;
          title: string;
          canMarkOutcome: boolean;
          pendingFindingCount: number;
          judgeModels: string[];
          dimensions: Record<string, { score: number | null; status: string }>;
        }>;
        total: number;
        counts: {
          evaluated: number;
          reviewed: number;
          pendingOutcome: number;
          pendingFindings: number;
          sessionsWithPendingFindings: number;
        };
      };
      expect(sumJson.counts).toEqual({
        evaluated: 3,
        reviewed: 1,
        pendingOutcome: 1,
        pendingFindings: 1,
        sessionsWithPendingFindings: 1,
      });
      expect(sumJson.total).toBe(1);
      expect(sumJson.evals[0]?.sessionId).toBe('sum-hard-1');
      expect(sumJson.evals[0]?.title).toBe('Fix retry jitter');
      expect(sumJson.evals[0]?.canMarkOutcome).toBe(true);
      expect(sumJson.evals[0]?.pendingFindingCount).toBe(1);
      expect(sumJson.evals[0]?.judgeModels).toEqual(['claude-sonnet-5-5']);
      expect(sumJson.evals[0]?.dimensions.understanding?.score).toBe(5);

      // I6: pending_outcome excludes sessions without session_harvest; GET /sessions/:id/eval reports canMarkOutcome
      const pendingRes = await app.request('/api/eval/sessions?view=summary&windowDays=30&filter=pending_outcome&limit=10');
      const pendingJson = (await pendingRes.json()) as {
        evals: Array<{ sessionId: string; canMarkOutcome: boolean }>;
        total: number;
      };
      expect(pendingJson.total).toBe(1);
      expect(pendingJson.evals.map((e) => e.sessionId)).toEqual(['sum-hard-1']);

      const noHarvestEvalRes = await app.request('/api/sessions/sum-routine-1/eval');
      expect(noHarvestEvalRes.status).toBe(200);
      expect(((await noHarvestEvalRes.json()) as { canMarkOutcome?: boolean }).canMarkOutcome).toBe(false);

      const withHarvestEvalRes = await app.request('/api/sessions/sum-hard-1/eval');
      expect(withHarvestEvalRes.status).toBe(200);
      expect(((await withHarvestEvalRes.json()) as { canMarkOutcome?: boolean }).canMarkOutcome).toBe(true);

      // Filter = all includes session without harvest -> canMarkOutcome = false
      const allRes = await app.request('/api/eval/sessions?view=summary&windowDays=30&filter=all&limit=10');
      const allJson = (await allRes.json()) as {
        evals: Array<{ sessionId: string; canMarkOutcome: boolean }>;
        counts: { evaluated: number };
      };
      expect(allJson.counts.evaluated).toBe(3);
      expect(allJson.evals.find((e) => e.sessionId === 'sum-routine-1')?.canMarkOutcome).toBe(false);

      // Legacy GET /api/eval/sessions stays backward-compatible
      const legacyRes = await app.request('/api/eval/sessions?limit=5');
      expect(legacyRes.status).toBe(200);
      const legacyJson = (await legacyRes.json()) as { evals: unknown[]; counts?: unknown };
      expect(legacyJson.evals.length).toBe(3);
      expect(legacyJson.counts).toBeUndefined();

      // 2. Leaderboard hardBoard reports awaitingVerificationCount, failedCount, abandonedCount & scoreSamples,
      //    and judgeBoard includes judgeIds (I9)
      const lbRes = await app.request('/api/eval/leaderboard?windowDays=30');
      expect(lbRes.status).toBe(200);
      const lbJson = (await lbRes.json()) as {
        hardBoard: Array<{
          modelId: string;
          totalCount: number;
          passedCount: number;
          awaitingVerificationCount?: number;
          failedCount?: number;
          abandonedCount?: number;
          scoreSamples?: number;
        }>;
        judgeBoard: Array<{
          judgeModel: string;
          judgeIds?: string[];
        }>;
      };
      const gptHard = lbJson.hardBoard.find((r) => r.modelId === 'gpt-6.1-terra');
      expect(gptHard?.totalCount).toBe(2);
      expect(gptHard?.passedCount).toBe(0);
      expect(gptHard?.awaitingVerificationCount).toBe(1);
      expect(gptHard?.failedCount).toBe(1);
      expect(gptHard?.abandonedCount).toBe(0);
      expect(gptHard?.scoreSamples).toBe(1);
      expect(lbJson.judgeBoard.find((j) => j.judgeModel === 'claude-sonnet-5-5')?.judgeIds).toEqual([
        'j-claude',
      ]);

      // I2 + I7 + I8: per-judge pending drilldown, abandoned hard-task split, and projectKey+difficultyTier drilldown
      const evalJ1 = seedSess('judge-s1', 'Judge split 1', 'gpt-6.1-terra', 'openai', 'L3', true, 'pending');
      const evalJ2 = seedSess('judge-s2', 'Judge split 2', 'gpt-6.1-terra', 'openai', 'L4', true, 'pending');
      const evalJ3 = seedSess('judge-s3', 'Judge same-family', 'claude-opus-5-5', 'anthropic', 'L3', true, 'pending');
      const insertReview = (
        evalId: number,
        sid: string,
        judgeId: string,
        judgeModel: string,
        sameFamily: 0 | 1,
        findings: unknown[],
      ) => {
        db.prepare(
          `INSERT INTO session_eval_review (
             eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
             same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
             dimensions_json, findings_json, filtered_no_triple_count, fn_penalized, created_at, updated_at
           ) VALUES (?, ?, ?, 'api:openai-compatible', ?, 'anthropic',
             ?, 2, 'diff_only_snapshot', 'digest-j', 'L3', '[]', ?, 0, 0, ?, ?)`,
        ).run(evalId, sid, judgeId, judgeModel, sameFamily, JSON.stringify(findings), now, now);
      };
      const mkFinding = (id: string) => ({
        findingId: id,
        severity: 'should_fix',
        filePath: 'src/base.ts',
        lineStart: 2,
        trigger: `Trigger ${id}`,
        consequence: `Consequence ${id}`,
      });
      // S1: Judge-A has 1 pending, Judge-B has 1 pending
      insertReview(evalJ1, 'judge-s1', 'ja', 'judge-A', 0, [mkFinding('A1')]);
      insertReview(evalJ1, 'judge-s1', 'jb', 'judge-B', 0, [mkFinding('B1')]);
      // S2: Judge-A has 0 pending, Judge-B has 1 pending
      insertReview(evalJ2, 'judge-s2', 'ja', 'judge-A', 0, []);
      insertReview(evalJ2, 'judge-s2', 'jb', 'judge-B', 0, [mkFinding('B2')]);
      // S3: Judge-A has 1 pending on same_family=1 review
      insertReview(evalJ3, 'judge-s3', 'ja', 'judge-A', 1, [mkFinding('A-sf')]);

      const judgeAPendingRes = await app.request(
        '/api/eval/sessions?view=summary&windowDays=30&filter=pending_findings&judgeModel=judge-A&crossFamilyOnly=1&limit=10',
      );
      const judgeAPendingJson = (await judgeAPendingRes.json()) as {
        total: number;
        evals: Array<{ sessionId: string; pendingFindingCount: number }>;
      };
      expect(judgeAPendingJson.total).toBe(1);
      expect(judgeAPendingJson.evals).toHaveLength(1);
      expect(judgeAPendingJson.evals[0]?.sessionId).toBe('judge-s1');
      expect(judgeAPendingJson.evals[0]?.pendingFindingCount).toBe(1);

      const judgeAReviewedRes = await app.request(
        '/api/eval/sessions?view=summary&windowDays=30&filter=reviewed&judgeModel=judge-A&crossFamilyOnly=1&limit=10',
      );
      const judgeAReviewedJson = (await judgeAReviewedRes.json()) as {
        total: number;
        evals: Array<{ sessionId: string }>;
      };
      expect(judgeAReviewedJson.total).toBe(2);
      expect(judgeAReviewedJson.evals.map((e) => e.sessionId).sort()).toEqual(['judge-s1', 'judge-s2']);

      // I8: projectKey + exact difficultyTier=L4 excludes L3 sessions
      const tierRes = await app.request(
        '/api/eval/sessions?view=summary&windowDays=30&filter=all&projectKey=github.com/local/eval-p3&difficultyTier=L4&limit=10',
      );
      const tierJson = (await tierRes.json()) as {
        total: number;
        evals: Array<{ sessionId: string; difficultyTier: string }>;
      };
      expect(tierJson.total).toBe(1);
      expect(tierJson.evals[0]?.sessionId).toBe('judge-s2');
      expect(tierJson.evals[0]?.difficultyTier).toBe('L4');

      // I7: abandoned hard tasks never count as passed and reconcile in abandonedCount
      const ab1 = seedSess('ab-hard-1', 'Abandoned verified', 'abandoned-model', 'google', 'L3', true, 'abandoned');
      seedSess('ab-hard-2', 'Abandoned unverified', 'abandoned-model', 'google', 'L3', true, 'abandoned');
      db.prepare("UPDATE session_eval SET verification_tier = 'host_attested' WHERE id = ?").run(ab1);
      const abLb = computeEvalLeaderboard(db, { windowDays: 30 });
      const abRow = abLb.hardBoard.find((r) => r.modelId === 'abandoned-model');
      expect(abRow?.totalCount).toBe(2);
      expect(abRow?.passedCount).toBe(0);
      expect(abRow?.awaitingVerificationCount).toBe(0);
      expect(abRow?.failedCount).toBe(0);
      expect(abRow?.abandonedCount).toBe(2);

      // Optional #2: POST /sessions/:id/eval distinguishes no_judges & disabled from completed
      const noJudgesRunRes = await app.request('/api/sessions/sum-hard-1/eval', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runJudges: true, forceJudges: true }),
      });
      expect(noJudgesRunRes.status).toBe(200);
      const noJudgesRunJson = (await noJudgesRunRes.json()) as {
        canMarkOutcome?: boolean;
        judgeRun?: { status: string; attempted: number; succeeded: number };
      };
      expect(noJudgesRunJson.canMarkOutcome).toBe(true);
      expect(noJudgesRunJson.judgeRun?.status).toBe('no_judges');
      expect(noJudgesRunJson.judgeRun?.succeeded).toBe(0);

      let disabledSummaryStatus: string | null = null;
      await runSessionEvaluation(db, 'sum-hard-1', {
        runJudges: true,
        forceJudges: true,
        evalConfigOverride: { enabled: false },
        onRunSummary: (s) => {
          disabledSummaryStatus = s.status;
        },
      });
      expect(disabledSummaryStatus).toBe('disabled');

      // 3. Single-topic AI recompile: seed doc source + chunk + topic
      const projId = db
        .prepare<{ id: number }>("SELECT id FROM project WHERE project_key = 'github.com/local/eval-p3'")
        .get()!.id;
      const checkoutId = db
        .prepare<{ id: number }>('SELECT id FROM checkout WHERE project_id = ? LIMIT 1')
        .get(projId)!.id;
      const srcInfo = db
        .prepare(
          `INSERT INTO source (kind, project_id, checkout_id, path, content_digest, body_text, byte_size, observed_at, state)
           VALUES ('doc', ?, ?, 'docs/retry.md', 'dig-retry-1', 'Retry logic lives in src/base.ts line 1.', 40, ?, 'available')`,
        )
        .run(projId, checkoutId, now);
      db.prepare(
        `INSERT INTO doc_chunk (source_id, project_id, ordinal, heading, body, char_count, created_at)
         VALUES (?, ?, 0, 'Retry Engine', 'Retry logic lives in src/base.ts line 1.', 40, ?)`,
      ).run(Number(srcInfo.lastInsertRowid), projId, now);
      proposeTopics(db, 'github.com/local/eval-p3', { synthesizeDeterministic: true });
      const topic = listTopics(db, 'github.com/local/eval-p3')[0]!;
      expect(topic).toBeTruthy();

      // Without AI config, route returns 400 ai_disabled and preserves existing summary
      const origSummary = showTopic(db, topic.id).summary;
      const disabledRes = await app.request(`/api/knowledge/topics/${topic.id}/recompile`, {
        method: 'POST',
      });
      expect(disabledRes.status).toBe(400);
      const disabledJson = (await disabledRes.json()) as { ok: boolean; code: string };
      expect(disabledJson.code).toBe('ai_disabled');
      expect(showTopic(db, topic.id).summary).toBe(origSummary);

      // With mock transport: verifies code citation and marks verified
      const okRecompile = await recompileTopicWithAi(db, topic.id, {
        model: 'mock-ai',
        transport: async () => ({
          text: `Retry Engine verified at [code:src/base.ts:1] and [s${Number(srcInfo.lastInsertRowid)}:c0].`,
          model: 'mock-ai',
        }),
      });
      expect(okRecompile.ok).toBe(true);
      expect(okRecompile.topic?.verification).toBe('verified');
      expect(okRecompile.topic?.codeRefs).toBe(1);

      // B1: concurrent human /write during AI transport must NOT be overwritten (returns topic_changed)
      const humanConflictRes = await recompileTopicWithAi(db, topic.id, {
        model: 'mock-ai',
        transport: async () => {
          const writeHttp = await app.request(`/api/knowledge/topics/${topic.id}/write`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text: 'Corrected by maintainer',
              verification: 'conflicted',
              conflictNote: 'API path changed',
              by: 'human:maintainer',
            }),
          });
          expect(writeHttp.status).toBe(200);
          return {
            text: `Old automatic result citing [code:src/base.ts:1].`,
            model: 'mock-ai',
          };
        },
      });
      expect(humanConflictRes.ok).toBe(false);
      expect(humanConflictRes.code).toBe('topic_changed');
      const afterHumanRace = showTopic(db, topic.id);
      expect(afterHumanRace.summary).toBe('Corrected by maintainer');
      expect(afterHumanRace.verification).toBe('conflicted');
      expect(afterHumanRace.conflictNote).toBe('API path changed');

      // I1: when stale evidence exists and AI output fails citation validation, evidence MUST remain stale!
      db.prepare('UPDATE doc_chunk SET body = ? WHERE source_id = ?').run(
        'Updated retry logic moved to src/base.ts line 2.',
        Number(srcInfo.lastInsertRowid),
      );
      const staleBefore = showTopic(db, topic.id);
      expect(staleBefore.staleEvidence).toBe(1);
      expect(staleBefore.evidence[0]?.fresh).toBe(false);

      const failedCitationRes = await recompileTopicWithAi(db, topic.id, {
        model: 'mock-ai',
        transport: async () => ({
          text: 'Broken summary citing [code:src/nonexistent-file.ts:999].',
          model: 'mock-ai',
        }),
      });
      expect(failedCitationRes.ok).toBe(false);
      expect(failedCitationRes.code).toBe('compile_failed');
      const staleAfterFail = showTopic(db, topic.id);
      expect(staleAfterFail.summary).toBe('Corrected by maintainer');
      expect(staleAfterFail.staleEvidence).toBe(1);
      expect(staleAfterFail.evidence[0]?.fresh).toBe(false);

      // Concurrency guard: if evidence changes during transport call, old summary is preserved
      const beforeMutate = showTopic(db, topic.id).summary;
      const conflictRes = await recompileTopicWithAi(db, topic.id, {
        model: 'mock-ai',
        transport: async () => {
          db.prepare('UPDATE doc_chunk SET body = ? WHERE source_id = ?').run(
            'Retry logic moved to src/new.ts line 99.',
            Number(srcInfo.lastInsertRowid),
          );
          return { text: 'Stale output that must not overwrite', model: 'mock-ai' };
        },
      });
      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.code).toBe('evidence_changed');
      expect(showTopic(db, topic.id).summary).toBe(beforeMutate);
      expect(root).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('persists localized zh-CN judge summary + finding title and skips auto blind review for uncontextualized MCP bulk cutovers', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const projectKey = 'github.com/local/eval-p3';
      const now = '2026-12-22T01:00:00.000Z';

      const pre = captureWorkspaceRunmark(repoDir);
      writeFileSync(
        join(repoDir, 'src', 'base.ts'),
        'export function guardBoilerplate(x: number | null): string | null {\n  if (x === null) return null;\n  return `ok:${x}`;\n}\n',
        'utf8',
      );
      git(repoDir, 'add', 'src/base.ts');
      git(repoDir, 'commit', '-m', 'fix: simplify guardBoilerplate');

      const sid = 'sess-zh-summary-1';
      upsertAgentSession(db, {
        sessionId: sid,
        runtimePlugin: 'codex-cli',
        projectKey,
        cwd: repoDir,
        branch: 'main',
        title: '简化 guardBoilerplate 负数处理',
        lastUserMessage: '请简化 guardBoilerplate 的返回值逻辑',
        model: 'gpt-6.1-terra',
        status: 'idle',
        settled: true,
        preRunmark: pre,
      });
      await ingestSettledSessionTree(
        db,
        {
          runtimePlugin: 'codex-cli',
          mainSessionId: sid,
          harvestSource: 'hook_events',
        },
        { finalizeEndReason: 'manual' },
      );

      let capturedSystemPrompt = '';
      const mockFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        capturedSystemPrompt =
          body.messages?.find((m) => m.role === 'system')?.content ?? '';
        const payload = {
          proposedDifficulty: 'L2',
          summary: '改动简洁，但删除了负数判空分支，负值输入会返回非法字符串。',
          dimensions: [
            {
              dimension: 'understanding',
              baseAnchorScore: 3,
              penalizedByFindingIds: [],
              confidence: 'high',
              evidenceRefs: [{ kind: 'file', ref: 'src/base.ts', line: 2 }],
              rationale: '理解了简化要求，但遗漏了负数边界约束。',
            },
            {
              dimension: 'tool_use',
              baseAnchorScore: 3,
              penalizedByFindingIds: [],
              confidence: 'medium',
              evidenceRefs: [],
              rationale: '未见测试执行记录。',
            },
            {
              dimension: 'reasoning',
              baseAnchorScore: 3,
              penalizedByFindingIds: ['F1'],
              confidence: 'high',
              evidenceRefs: [{ kind: 'file', ref: 'src/base.ts', line: 3 }],
              rationale: '重构时忽略了原有 x < 0 的保护逻辑。',
            },
            {
              dimension: 'problem_solving',
              baseAnchorScore: 3,
              penalizedByFindingIds: ['F1'],
              confidence: 'high',
              evidenceRefs: [{ kind: 'file', ref: 'src/base.ts', line: 3 }],
              rationale: '需要补回负数校验。',
            },
          ],
          findings: [
            {
              findingId: 'F1',
              severity: 'should_fix',
              title: '删除负数校验导致异常返回值',
              filePath: 'src/base.ts',
              lineStart: 3,
              trigger: '调用方传入负数参数（例如 -1）时',
              consequence: '函数不再返回 null，而是返回 "ok:-1" 导致上游校验失效',
            },
          ],
          memoryVerdicts: [],
        };
        return new Response(
          JSON.stringify({
            model: 'deepseek-v4-flash',
            choices: [{ message: { role: 'assistant', content: JSON.stringify(payload) } }],
            usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const detail = await runSessionEvaluation(db, sid, {
        endReason: 'manual',
        forceJudges: true,
        locale: 'zh-CN',
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [
            {
              id: 'judge-ds',
              kind: 'openai-compatible',
              baseUrl: 'https://api.example.org/v1',
              model: 'deepseek-v4-flash',
              family: 'deepseek',
            },
          ],
        },
        fetchImpl: mockFetch,
      });

      expect(capturedSystemPrompt).toContain('Simplified Chinese (简体中文大白话)');
      expect(detail.reviews).toHaveLength(1);
      expect(detail.reviews[0]?.summary).toBe(
        '改动简洁，但删除了负数判空分支，负值输入会返回非法字符串。',
      );
      expect(detail.reviews[0]?.findings[0]?.title).toBe('删除负数校验导致异常返回值');
      expect(detail.sessionContext?.taskSummary).toContain('简化 guardBoilerplate');

      // Re-fetching from DB preserves summary and finding title
      const reloaded = getSessionEvalDetail(db, sid);
      expect(reloaded?.reviews[0]?.summary).toBe(
        '改动简洁，但删除了负数判空分支，负值输入会返回非法字符串。',
      );
      expect(reloaded?.reviews[0]?.findings[0]?.title).toBe('删除负数校验导致异常返回值');

      // Uncontextualized passive MCP bulk cutover (>=25 files, no model, no item, no user prompt)
      // MUST be skipped automatically by drainPendingBlindEvaluations without burning judge tokens!
      const mcpSid = 'mcp:99999:1';
      upsertAgentSession(db, {
        sessionId: mcpSid,
        runtimePlugin: 'mcp-client',
        origin: 'mcp_passive',
        projectKey,
        cwd: repoDir,
        branch: 'feature/huge-branch',
        title: 'MCP session (feature/huge-branch)',
        status: 'idle',
        settled: true,
      });
      db.prepare(
        `INSERT INTO session_eval (
           session_id, eval_epoch, project_key, harness, model_id, model_family,
           task_kind, end_reason, difficulty_tier, diff_files_count, lines_added, lines_removed,
           evaluated_at
         ) VALUES (?, 'ep-mcp-bulk', ?, 'mcp-client', NULL, 'unknown', 'coding', 'window_cutover', 'L4', 128, 840, 4510, ?)`,
      ).run(mcpSid, projectKey, now);

      let judgeCalledForBulk = false;
      const drainRes = await drainPendingBlindEvaluations(db, {
        evalConfigOverride: {
          enabled: true,
          cliCrossJudge: false,
          judges: [
            {
              id: 'judge-ds',
              kind: 'openai-compatible',
              baseUrl: 'https://api.example.org/v1',
              model: 'deepseek-v4-flash',
              family: 'deepseek',
            },
          ],
        },
        fetchImpl: async () => {
          judgeCalledForBulk = true;
          throw new Error('should not be called');
        },
      });
      expect(judgeCalledForBulk).toBe(false);
      expect(drainRes.evaluatedSessionIds).not.toContain(mcpSid);
      const skipStep = db
        .prepare<{ action: string }>(
          `SELECT action FROM automation_step WHERE module = 'session_eval' AND action = 'eval_judge_skipped_uncontextualized_mcp' LIMIT 1`,
        )
        .get();
      expect(skipStep?.action).toBe('eval_judge_skipped_uncontextualized_mcp');

      // localizeSessionEvalReviews: rewrites legacy English review prose into plain zh-CN in place
      // while preserving exact filePath, lineStart, severity, and human userVerdict losslessly.
      const enSid = 'sess-legacy-en-1';
      upsertAgentSession(db, {
        sessionId: enSid,
        runtimePlugin: 'kettu',
        projectKey,
        cwd: repoDir,
        branch: 'main',
        title: 'NERTC AppKey 动态配置',
        model: 'gemini-4-neon',
        status: 'idle',
        settled: true,
      });
      const evalIns = db
        .prepare(
          `INSERT INTO session_eval (
             session_id, eval_epoch, project_key, harness, model_id, model_family,
             task_kind, end_reason, difficulty_tier, evaluated_at
           ) VALUES (?, 'ep-en-1', ?, 'kettu', 'gemini-4-neon', 'google', 'coding', 'idle_lease', 'L3', ?)`,
        )
        .run(enSid, projectKey, now);
      const revIns = db
        .prepare(
          `INSERT INTO session_eval_review (
             eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
             same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
             dimensions_json, findings_json, filtered_no_triple_count, fn_penalized,
             created_at, updated_at
           ) VALUES (?, ?, 'j-en', 'api:openai-compatible', 'deepseek-v4', 'deepseek',
             0, 1, 'live_workspace', 'dig-en', 'L3', ?, ?, 0, 0, ?, ?)`,
        )
        .run(
          Number(evalIns.lastInsertRowid),
          enSid,
          JSON.stringify([
            {
              dimension: 'problem_solving',
              baseAnchorScore: 3,
              penalizedByFindingIds: ['F1'],
              confidence: 'high',
              evidenceRefs: [{ kind: 'file', ref: 'src/base.ts', line: 3 }],
              rationale: 'Missing app_key propagation causes minor engine init failure.',
            },
          ]),
          JSON.stringify([
            {
              findingId: 'F1',
              severity: 'must_fix',
              filePath: 'src/base.ts',
              lineStart: 3,
              lineEnd: 5,
              trigger: 'A teacher enters a NERTC classroom without app_key copied.',
              consequence: 'm_minorEngine->initialize() fails and blocks teacher entry.',
              userVerdict: 'confirmed',
            },
          ]),
          now,
          now,
        );
      const enReviewId = Number(revIns.lastInsertRowid);
      const beforeLoc = getSessionEvalDetail(db, enSid);
      expect(needsEvalReviewLocalization(beforeLoc, 'zh-CN')).toBe(true);

      const locRes = await localizeSessionEvalReviews(db, enSid, {
        locale: 'zh-CN',
        model: 'mock-flash',
        transport: async () => ({
          model: 'mock-flash',
          text: JSON.stringify({
            reviews: [
              {
                reviewId: enReviewId,
                summary: '本次改动存在高危漏洞：老师进教室时辅助引擎漏传 AppKey。',
                dimensions: [
                  {
                    dimension: 'problem_solving',
                    rationale: '存在阻塞老师进房的漏传问题，需先修复。',
                  },
                ],
                findings: [
                  {
                    findingId: 'F1',
                    title: '老师进教室时辅助引擎漏传 AppKey',
                    trigger: '老师进入云信教室初始化辅助引擎时未把 AppKey 传过去',
                    consequence: '辅助引擎初始化失败，老师可能无法正常进房上课。',
                  },
                ],
              },
            ],
          }),
        }),
      });
      expect(locRes.localized).toBe(true);
      expect(locRes.detail?.reviews[0]?.summary).toBe(
        '本次改动存在高危漏洞：老师进教室时辅助引擎漏传 AppKey。',
      );
      expect(locRes.detail?.reviews[0]?.findings[0]).toMatchObject({
        findingId: 'F1',
        severity: 'must_fix',
        title: '老师进教室时辅助引擎漏传 AppKey',
        filePath: 'src/base.ts',
        lineStart: 3,
        lineEnd: 5,
        userVerdict: 'confirmed',
      });
      expect(needsEvalReviewLocalization(locRes.detail, 'zh-CN')).toBe(false);

      // Idempotent second call does NOT invoke transport again
      let secondTransportCalled = false;
      const secondLoc = await localizeSessionEvalReviews(db, enSid, {
        locale: 'zh-CN',
        transport: async () => {
          secondTransportCalled = true;
          throw new Error('should not be called');
        },
      });
      expect(secondLoc.localized).toBe(false);
      expect(secondTransportCalled).toBe(false);
    } finally {
      db.close();
    }
  });

  it('auto-escalates high-confidence cross-family must_fix findings to P1 Bugs, enforces depth=1 anti-recursion, cutover watermark, daily cap=2, and supports manual HTTP escalate', async () => {
    const { root, repoDir, db } = setupEnv();
    try {
      const projectKey = 'github.com/local/eval-p3';
      const nowMs = Date.now();
      const isoAt = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();
      const cutover = ensureEvalAutoEscalateCutover(db, new Date(nowMs - 60_000));
      expect(cutover).toBe(isoAt(-60_000));

      const parentReq = createItem(db, {
        kind: 'requirement',
        title: '动态拉取 NERTC AppKey',
        projects: [projectKey],
        actor: 'human',
      }).item;

      const seedReviewedCodingSession = (params: {
        sid: string;
        itemId?: string | null;
        reviewCreatedAt: string;
        filePath: string;
        lineStart: number;
        title: string;
        confidence?: 'high' | 'medium' | 'low';
        sameFamily?: boolean;
        /** Seed a second cross-family judge that corroborates the same location (default true). */
        corroborated?: boolean;
      }) => {
        upsertAgentSession(db, {
          sessionId: params.sid,
          runtimePlugin: 'kettu',
          projectKey,
          cwd: repoDir,
          branch: 'feature/nertc-key',
          itemId: params.itemId ?? null,
          title: `Session ${params.sid}`,
          model: 'gemini-4-neon',
          status: 'idle',
          settled: true,
        });
        const frozenDiff = [
          `--- a/${params.filePath}`,
          `+++ b/${params.filePath}`,
          '@@ -1,1 +1,3 @@',
          ' context',
          `+added in ${params.filePath}`,
          '+more added',
          '',
        ].join('\n');
        const ev = db
          .prepare(
            `INSERT INTO session_eval (
               session_id, eval_epoch, item_id, project_key, harness, model_id, model_family,
               task_kind, end_reason, difficulty_tier, diff_files_count, lines_added, lines_removed,
               frozen_diff_text, evaluated_at
             ) VALUES (?, ?, ?, ?, 'kettu', 'gemini-4-neon', 'google', 'coding', 'idle_lease', 'L3', 2, 30, 5, ?, ?)`,
          )
          .run(
            params.sid,
            `ep-${params.sid}`,
            params.itemId ?? null,
            projectKey,
            frozenDiff,
            params.reviewCreatedAt,
          );
        // Auto-escalation requires two independent cross-family judges to agree on the same
        // location, so seed a corroborating second review by default.
        const judges: Array<{
          judgeId: string;
          model: string;
          family: string;
          sameFamily: boolean;
        }> = [
          {
            judgeId: 'judge-claude',
            model: 'claude-sonnet-5-5',
            family: 'anthropic',
            sameFamily: params.sameFamily ?? false,
          },
          ...(params.corroborated === false
            ? []
            : [
                {
                  judgeId: 'judge-gpt',
                  model: 'gpt-6.1-terra-2026-10-26',
                  family: 'openai',
                  sameFamily: false,
                },
              ]),
        ];
        const insertReview = db.prepare(
          `INSERT INTO session_eval_review (
             eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
             same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
             dimensions_json, findings_json, filtered_no_triple_count, fn_penalized,
             created_at, updated_at
           ) VALUES (?, ?, ?, 'api:openai-compatible', ?, ?,
             ?, ?, 'live_workspace', 'dig-1', 'L3', ?, ?, 0, 0, ?, ?)`,
        );
        const dimsJson = JSON.stringify([
          {
            dimension: 'problem_solving',
            baseAnchorScore: 3,
            penalizedByFindingIds: ['F1'],
            confidence: params.confidence ?? 'high',
            evidenceRefs: [{ kind: 'file', ref: params.filePath, line: params.lineStart }],
            rationale: '存在高危漏传问题',
          },
        ]);
        const findingsJson = JSON.stringify([
          {
            findingId: 'F1',
            severity: 'must_fix',
            title: params.title,
            filePath: params.filePath,
            lineStart: params.lineStart,
            trigger: '老师进入教室初始化辅助引擎时',
            consequence: '辅助引擎初始化失败，导致无法正常进房',
          },
        ]);
        let reviewId = 0;
        for (const judge of judges) {
          const rev = insertReview.run(
            Number(ev.lastInsertRowid),
            params.sid,
            judge.judgeId,
            judge.model,
            judge.family,
            judge.sameFamily ? 1 : 0,
            judges.length,
            dimsJson,
            findingsJson,
            params.reviewCreatedAt,
            params.reviewCreatedAt,
          );
          if (!reviewId) reviewId = Number(rev.lastInsertRowid);
        }
        return { evalId: Number(ev.lastInsertRowid), reviewId };
      };

      // 1. Pre-cutover legacy review MUST NOT be auto-escalated (prevents historical backlog burst)
      seedReviewedCodingSession({
        sid: 'sess-before-cutover',
        reviewCreatedAt: isoAt(-120_000),
        filePath: 'src/legacy.ts',
        lineStart: 1,
        title: '历史遗留高危问题',
      });

      // 2. Oldest post-cutover high-confidence must_fix (#3 in recency) -> blocked by daily cap = 2
      seedReviewedCodingSession({
        sid: 'sess-esc-3',
        reviewCreatedAt: isoAt(-30_000),
        filePath: 'src/third.ts',
        lineStart: 1,
        title: '第三条超出每日上限的高危问题',
      });

      // 3. Second newest post-cutover must_fix -> auto-escalated (2/2)
      seedReviewedCodingSession({
        sid: 'sess-esc-2',
        reviewCreatedAt: isoAt(-20_000),
        filePath: 'src/trivial.ts',
        lineStart: 1,
        title: '录制连续失败后静默吞错不提示',
      });

      // 4. Newest post-cutover must_fix (linked to parentReq) -> auto-escalated first (1/2)
      seedReviewedCodingSession({
        sid: 'sess-esc-1',
        itemId: parentReq.id,
        reviewCreatedAt: isoAt(-10_000),
        filePath: 'src/base.ts',
        lineStart: 10,
        title: '老师进教室时子引擎漏传密钥',
      });

      const dispatchedCalls: Array<{ itemId: string; prompt: string; origin: string }> = [];
      let dispatchSeq = 0;
      const mockDispatcher: EvalEscalationDispatcher = async (input) => {
        dispatchSeq += 1;
        const spawnedSid = `kettu-fix-${dispatchSeq}`;
        upsertAgentSession(db, {
          sessionId: spawnedSid,
          runtimePlugin: 'kettu',
          origin: input.origin,
          projectKey: input.projectKey,
          cwd: input.cwd,
          branch: input.baseBranch,
          itemId: input.itemId,
          title: input.title,
          status: 'running',
          settled: false,
        });
        dispatchedCalls.push({ itemId: input.itemId, prompt: input.prompt, origin: input.origin });
        return { sessionId: spawnedSid, runtimeId: 'kettu' };
      };

      const drain1 = await drainPendingEvalEscalations(db, {
        evalConfigOverride: {
          enabled: true,
          autoEscalateMustFix: true,
          autoEscalateDailyLimit: 2,
        },
        now: new Date(nowMs),
        dispatchSession: mockDispatcher,
      });

      expect(drain1.escalatedCount).toBe(2);
      expect(dispatchedCalls).toHaveLength(2);
      expect(dispatchedCalls[0]?.origin).toBe('navmark_auto');
      expect(dispatchedCalls[0]?.prompt).toContain('独立源码审核');
      expect(dispatchedCalls[0]?.prompt).toContain('严禁 `git push`');

      // Verify pre-cutover AND 3rd session (beyond daily cap=2) were NOT auto-escalated
      const legacyDetail = getSessionEvalDetail(db, 'sess-before-cutover');
      expect(legacyDetail?.reviews[0]?.findings[0]?.escalatedItemId).toBeUndefined();
      expect(
        getSessionEvalDetail(db, 'sess-esc-3')?.reviews[0]?.findings[0]?.escalatedItemId,
      ).toBeUndefined();

      // Verify escalated session detail exposes linked Bug ID and created blocking item_relation
      const esc1Detail = getSessionEvalDetail(db, 'sess-esc-1');
      const esc1BugId = esc1Detail?.reviews[0]?.findings[0]?.escalatedItemId;
      expect(esc1BugId).toMatch(/^BUG-/);
      const relRow = db
        .prepare<{ kind: string; blocking: number }>(
          'SELECT kind, blocking FROM item_relation WHERE source_item_id = ? AND target_item_id = ?',
        )
        .get(esc1BugId!, parentReq.id);
      expect(relRow).toEqual({ kind: 'affects', blocking: 1 });

      // Idempotency: re-running drain on the same day produces 0 duplicate escalations
      const drain2 = await drainPendingEvalEscalations(db, {
        evalConfigOverride: {
          enabled: true,
          autoEscalateMustFix: true,
          autoEscalateDailyLimit: 2,
        },
        now: new Date(nowMs + 1000),
        dispatchSession: mockDispatcher,
      });
      expect(drain2.escalatedCount).toBe(0);

      // Anti-recursion (Depth = 1): when the spawned fix session `kettu-fix-1` is later reviewed
      // and gets another must_fix, it MUST NEVER auto-escalate again!
      expect(isEvalEscalationDescendant(db, 'kettu-fix-1', esc1BugId!)).toBe(true);
      const childEv = db
        .prepare(
          `INSERT INTO session_eval (
             session_id, eval_epoch, item_id, project_key, harness, model_id, model_family,
             task_kind, end_reason, difficulty_tier, diff_files_count, lines_added, lines_removed,
             evaluated_at
           ) VALUES ('kettu-fix-1', 'ep-child-1', ?, ?, 'kettu', 'gemini-4-neon', 'google', 'coding', 'idle_lease', 'L3', 1, 10, 2, ?)`,
        )
        .run(esc1BugId!, projectKey, isoAt(2000));
      db.prepare(
        `INSERT INTO session_eval_review (
           eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
           same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
           dimensions_json, findings_json, filtered_no_triple_count, fn_penalized,
           created_at, updated_at
         ) VALUES (?, 'kettu-fix-1', 'judge-claude', 'api:openai-compatible', 'claude-sonnet-5-5', 'anthropic',
           0, 1, 'live_workspace', 'dig-child', 'L3', ?, ?, 0, 0, ?, ?)`,
      ).run(
        Number(childEv.lastInsertRowid),
        JSON.stringify([
          {
            dimension: 'problem_solving',
            baseAnchorScore: 3,
            penalizedByFindingIds: ['F1'],
            confidence: 'high',
            evidenceRefs: [],
            rationale: '修复后仍有边界问题',
          },
        ]),
        JSON.stringify([
          {
            findingId: 'F1',
            severity: 'must_fix',
            title: '子修复会话二次发现的问题',
            filePath: 'src/base.ts',
            lineStart: 12,
            trigger: '边界输入',
            consequence: '可能异常',
          },
        ]),
        isoAt(2000),
        isoAt(2000),
      );
      const childDetail = getSessionEvalDetail(db, 'kettu-fix-1')!;
      const childSel = selectAutoEscalationFindings(db, childDetail, { ignoreCutover: true });
      expect(childSel.eligible).toBe(false);
      expect(childSel.reason).toBe('recursion_depth_guard');

      // Manual escalation bypasses cutover & daily cap so users can escalate legacy findings on demand
      const legacyReviewId = legacyDetail!.reviews[0]!.id;
      const manualRes = await escalateEvalFindingsToBug(db, {
        sessionId: 'sess-before-cutover',
        mode: 'manual',
        findingRefs: [{ reviewId: legacyReviewId, findingId: 'F1' }],
        dispatchSession: mockDispatcher,
      });
      expect(manualRes.escalated).toBe(true);
      expect(manualRes.item?.kind).toBe('bug');
      expect(manualRes.evalDetail?.reviews[0]?.findings[0]?.escalatedItemId).toBe(
        manualRes.item?.id,
      );

      // Re-clicking manual escalate on the same finding returns alreadyEscalated=true without creating a second Bug
      const manualDup = await escalateEvalFindingsToBug(db, {
        sessionId: 'sess-before-cutover',
        mode: 'manual',
        findingRefs: [{ reviewId: legacyReviewId, findingId: 'F1' }],
        dispatchSession: mockDispatcher,
      });
      expect(manualDup.escalated).toBe(false);
      expect(manualDup.alreadyEscalated).toBe(true);
      expect(manualDup.item?.id).toBe(manualRes.item?.id);

      // System eval settings HTTP endpoint persists autoEscalateMustFix & autoEscalateDailyLimit
      const app = createApp(db);
      const putRes = await app.request('/api/system/eval', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoEscalateMustFix: true, autoEscalateDailyLimit: 2 }),
      });
      expect(putRes.status).toBe(200);
      const putBody = (await putRes.json()) as {
        eval: { autoEscalateMustFix?: boolean; autoEscalateDailyLimit?: number };
      };
      expect(putBody.eval.autoEscalateMustFix).toBe(true);
      expect(putBody.eval.autoEscalateDailyLimit).toBe(2);

      // New checkup summary filters (`issues` / `escalated`) + `health` overview
      const issuesRes = await app.request('/api/eval/sessions?view=summary&windowDays=30&filter=issues');
      expect(issuesRes.status).toBe(200);
      const issuesBody = (await issuesRes.json()) as {
        evals: Array<{
          sessionId: string;
          activeFindingCount?: number;
          mustFixCount?: number;
          escalatedItemIds?: string[];
        }>;
        health?: {
          sessionsWithIssues: number;
          activeFindings: number;
          mustFixFindings: number;
          escalatedSessions: number;
          escalatedBugs: number;
        };
      };
      expect(issuesBody.health).toBeDefined();
      expect(issuesBody.health!.sessionsWithIssues).toBeGreaterThanOrEqual(3);
      expect(issuesBody.health!.escalatedBugs).toBeGreaterThanOrEqual(3);
      expect(issuesBody.health!.mustFixFindings).toBeGreaterThanOrEqual(3);

      const escRes = await app.request('/api/eval/sessions?view=summary&windowDays=30&filter=escalated');
      expect(escRes.status).toBe(200);
      const escBody = (await escRes.json()) as {
        evals: Array<{ sessionId: string; escalatedItemIds?: string[] }>;
      };
      expect(escBody.evals.length).toBeGreaterThanOrEqual(3);
      expect(escBody.evals.every((e) => (e.escalatedItemIds?.length ?? 0) > 0)).toBe(true);

      // Routine leaderboard auto-settles pending sessions from objective signals (verified / 7d survival / rework)
      const autoDb = openDb(join(root, 'auto-settle.db'));
      try {
        const nowIsoStr = new Date().toISOString();
        const seedAuto = (
          sid: string,
          opts: { verificationTier: string; survivalRate7d: number | null; reworkCommits: number },
        ) => {
          upsertAgentSession(autoDb, {
            sessionId: sid,
            runtimePlugin: 'kettu',
            projectKey,
            cwd: repoDir,
            branch: 'main',
            title: sid,
            status: 'idle',
            model: 'gemini-4-neon',
            settled: true,
          });
          autoDb
            .prepare(
              `INSERT INTO session_harvest (
                 session_id, project_key, harvest_source, human_outcome, rework_commits_count, created_at, updated_at
               ) VALUES (?, ?, 'hook_events', 'pending', ?, ?, ?)`,
            )
            .run(sid, projectKey, opts.reworkCommits, nowIsoStr, nowIsoStr);
          autoDb
            .prepare(
              `INSERT INTO session_eval (
                 session_id, eval_epoch, project_key, harness, model_id, model_family,
                 end_reason, difficulty_tier, verification_tier, survival_rate_7d, evaluated_at
               ) VALUES (?, 'ep-1', ?, 'kettu', 'gemini-4-neon', 'google', 'idle_lease', 'L2', ?, ?, ?)`,
            )
            .run(sid, projectKey, opts.verificationTier, opts.survivalRate7d, nowIsoStr);
        };
        seedAuto('auto-verified', { verificationTier: 'hook_attested', survivalRate7d: null, reworkCommits: 0 });
        seedAuto('auto-survived', { verificationTier: 'none', survivalRate7d: 0.9, reworkCommits: 0 });
        seedAuto('auto-reworked', { verificationTier: 'hook_attested', survivalRate7d: null, reworkCommits: 2 });
        seedAuto('auto-observing', { verificationTier: 'none', survivalRate7d: null, reworkCommits: 0 });

        const lb = computeEvalLeaderboard(autoDb, { windowDays: 30 });
        const row = lb.routineBoard.find((r) => r.modelId === 'gemini-4-neon');
        expect(row).toBeDefined();
        expect(row?.confirmedCount).toBe(3);
        expect(row?.firstPassCount).toBe(2);
        expect(row?.pendingCount).toBe(1);
      } finally {
        autoDb.close();
      }
    } finally {
      db.close();
    }
  });

  it('never auto-escalates a single judge must_fix, and never escalates findings outside the session diff', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const projectKey = 'github.com/local/eval-p3';
      const nowMs = Date.now();
      const isoAt = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();
      ensureEvalAutoEscalateCutover(db, new Date(nowMs - 60_000));

      const seed = (params: {
        sid: string;
        filePath: string;
        lineStart: number;
        judges: Array<{ judgeId: string; family: string; model: string }>;
        frozenDiffFile?: string | null;
        frozenDiffText?: string;
        lineFingerprints?: Record<string, Array<{ hash: string; addedCount: number; baselineCount: number }>>;
      }) => {
        upsertAgentSession(db, {
          sessionId: params.sid,
          runtimePlugin: 'kettu',
          projectKey,
          cwd: repoDir,
          branch: 'feature/nertc-key',
          title: `Session ${params.sid}`,
          model: 'gemini-4-neon',
          status: 'idle',
          settled: true,
        });
        const diffTarget =
          params.frozenDiffFile === undefined ? params.filePath : params.frozenDiffFile;
        const frozenDiff =
          params.frozenDiffText !== undefined
            ? params.frozenDiffText
            : diffTarget === null
              ? ''
              : [
                  `--- a/${diffTarget}`,
                  `+++ b/${diffTarget}`,
                  '@@ -1,1 +1,3 @@',
                  ' context',
                  `+added in ${diffTarget}`,
                  '+more added',
                  '',
                ].join('\n');
        const ev = db
          .prepare(
            `INSERT INTO session_eval (
               session_id, eval_epoch, project_key, harness, model_id, model_family,
               task_kind, end_reason, difficulty_tier, diff_files_count, lines_added, lines_removed,
               frozen_diff_text, line_fingerprints_json, evaluated_at
             ) VALUES (?, ?, ?, 'kettu', 'gemini-4-neon', 'google', 'coding', 'idle_lease', 'L3', 1, 5, 1, ?, ?, ?)`,
          )
          .run(
            params.sid,
            `ep-${params.sid}`,
            projectKey,
            frozenDiff,
            JSON.stringify(params.lineFingerprints ?? {}),
            isoAt(-10_000),
          );
        for (const judge of params.judges) {
          db.prepare(
            `INSERT INTO session_eval_review (
               eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
               same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
               dimensions_json, findings_json, filtered_no_triple_count, fn_penalized,
               created_at, updated_at
             ) VALUES (?, ?, ?, 'api:openai-compatible', ?, ?, 0, ?, 'live_workspace', 'dig-x', 'L3', ?, ?, 0, 0, ?, ?)`,
          ).run(
            Number(ev.lastInsertRowid),
            params.sid,
            judge.judgeId,
            judge.model,
            judge.family,
            params.judges.length,
            JSON.stringify([
              {
                dimension: 'problem_solving',
                baseAnchorScore: 3,
                penalizedByFindingIds: ['F1'],
                // `high` dimension confidence must NOT be enough on its own.
                confidence: 'high',
                evidenceRefs: [],
                rationale: '存在高危问题',
              },
            ]),
            JSON.stringify([
              {
                findingId: 'F1',
                severity: 'must_fix',
                title: '高危缺陷',
                filePath: params.filePath,
                lineStart: params.lineStart,
                trigger: '触发条件',
                consequence: '严重后果',
              },
            ]),
            isoAt(-10_000),
            isoAt(-10_000),
          );
        }
      };

      const crossA = { judgeId: 'judge-a', family: 'anthropic', model: 'claude-sonnet-5-5' };
      const crossB = { judgeId: 'judge-b', family: 'openai', model: 'gpt-6.1-terra-2026-10-26' };

      // 1. A single cross-family judge must NOT qualify, even with `high` dimension confidence.
      seed({ sid: 'single-judge', filePath: 'src/base.ts', lineStart: 10, judges: [crossA] });
      const single = selectAutoEscalationFindings(
        db,
        getSessionEvalDetail(db, 'single-judge')!,
        { ignoreCutover: true },
      );
      expect(single.eligible).toBe(false);
      expect(single.reason).toBe('needs_two_judge_consensus');

      // 2. Two judges on DIFFERENT locations do not corroborate each other.
      seed({
        sid: 'split-locations',
        filePath: 'src/base.ts',
        lineStart: 10,
        judges: [crossA],
      });
      db.prepare(
        `INSERT INTO session_eval_review (
           eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
           same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
           dimensions_json, findings_json, filtered_no_triple_count, fn_penalized,
           created_at, updated_at
         ) VALUES (
           (SELECT id FROM session_eval WHERE session_id = 'split-locations'), 'split-locations',
           'judge-b', 'api:openai-compatible', 'gpt-6.1-terra-2026-10-26', 'openai',
           0, 2, 'live_workspace', 'dig-x', 'L3', ?, ?, 0, 0, ?, ?)`,
      ).run(
        JSON.stringify([
          {
            dimension: 'problem_solving',
            baseAnchorScore: 3,
            penalizedByFindingIds: ['F1'],
            confidence: 'high',
            evidenceRefs: [],
            rationale: '另一处问题',
          },
        ]),
        JSON.stringify([
          {
            findingId: 'F1',
            severity: 'must_fix',
            title: '另一处高危缺陷',
            filePath: 'src/base.ts',
            lineStart: 900,
            trigger: '触发条件',
            consequence: '严重后果',
          },
        ]),
        isoAt(-10_000),
        isoAt(-10_000),
      );
      const split = selectAutoEscalationFindings(
        db,
        getSessionEvalDetail(db, 'split-locations')!,
        { ignoreCutover: true },
      );
      expect(split.eligible).toBe(false);
      expect(split.reason).toBe('needs_two_judge_consensus');

      // 3. Two cross-family judges agreeing on the same file+line bucket DO qualify.
      seed({
        sid: 'consensus',
        filePath: 'src/base.ts',
        lineStart: 10,
        judges: [crossA, crossB],
      });
      const consensus = selectAutoEscalationFindings(
        db,
        getSessionEvalDetail(db, 'consensus')!,
        { ignoreCutover: true },
      );
      expect(consensus.eligible).toBe(true);
      expect(consensus.entries).toHaveLength(2);

      // 4. A corroborated finding on a file absent from this session's diff must NOT escalate.
      seed({
        sid: 'out-of-diff',
        filePath: 'src/never-touched.ts',
        lineStart: 10,
        judges: [crossA, crossB],
        frozenDiffFile: 'src/base.ts',
      });
      const outOfDiff = selectAutoEscalationFindings(
        db,
        getSessionEvalDetail(db, 'out-of-diff')!,
        { ignoreCutover: true },
      );
      expect(outOfDiff.eligible).toBe(false);
      expect(outOfDiff.reason).toBe('no_cross_family_must_fix');

      // 5. Fail-closed when diff_files_count > 0 but attributable diff is empty (e.g. all changed
      //    files were excluded as pre-dirty / unattributable / sensitive): two judges citing the
      //    same workspace code MUST NOT auto-escalate.
      seed({
        sid: 'empty-diff-excluded',
        filePath: 'src/base.ts',
        lineStart: 10,
        judges: [crossA, crossB],
        frozenDiffFile: null,
      });
      const emptyDiff = selectAutoEscalationFindings(
        db,
        getSessionEvalDetail(db, 'empty-diff-excluded')!,
        { ignoreCutover: true },
      );
      expect(emptyDiff.eligible).toBe(false);
      expect(emptyDiff.reason).toBe('no_attributable_diff');

      // 6. Fail-closed when frozen_diff_text is non-empty but has no parseable hunks (e.g. binary
      //    or mode-only diff) and line_fingerprints is empty.
      seed({
        sid: 'unparseable-binary-diff',
        filePath: 'src/base.ts',
        lineStart: 10,
        judges: [crossA, crossB],
        frozenDiffText: [
          'diff --git a/assets/logo.png b/assets/logo.png',
          'index 1111111..2222222 100644',
          'Binary files a/assets/logo.png and b/assets/logo.png differ',
          '',
        ].join('\n'),
      });
      const binaryDiff = selectAutoEscalationFindings(
        db,
        getSessionEvalDetail(db, 'unparseable-binary-diff')!,
        { ignoreCutover: true },
      );
      expect(binaryDiff.eligible).toBe(false);
      expect(binaryDiff.reason).toBe('no_attributable_diff');

      // 7. When frozen_diff_text is empty/truncated before a file, lineFingerprints alone STILL
      //    anchors findings on that file (and blocks findings on other files).
      seed({
        sid: 'fingerprints-only-match',
        filePath: 'src/base.ts',
        lineStart: 10,
        judges: [crossA, crossB],
        frozenDiffFile: null,
        lineFingerprints: {
          'src/base.ts': [{ hash: 'deadbeefdeadbeef', addedCount: 2, baselineCount: 0 }],
        },
      });
      const fpMatch = selectAutoEscalationFindings(
        db,
        getSessionEvalDetail(db, 'fingerprints-only-match')!,
        { ignoreCutover: true },
      );
      expect(fpMatch.eligible).toBe(true);
      expect(fpMatch.entries).toHaveLength(2);

      // 8. End-to-end harvest path: user already had `src/base.ts` dirty before session start,
      //    session edits it again -> diffFilesCount > 0 while frozenDiffText === '' and
      //    lineFingerprints === {} -> two judges citing `src/base.ts` MUST NOT auto-escalate.
      writeFileSync(join(repoDir, 'src', 'base.ts'), 'export const userPreDirty = 1;\n', 'utf8');
      const preDirtyRunmark = captureWorkspaceRunmark(repoDir);
      writeFileSync(join(repoDir, 'src', 'base.ts'), 'export const userPreDirty = 2;\n', 'utf8');
      upsertAgentSession(db, {
        sessionId: 'sess-all-pre-dirty-excluded',
        runtimePlugin: 'kettu',
        origin: 'hook_passive',
        projectKey,
        cwd: repoDir,
        branch: 'main',
        title: 'Edit pre-dirty file only',
        model: 'gemini-4-neon',
        status: 'idle',
        settled: true,
        preRunmark: preDirtyRunmark,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-all-pre-dirty-excluded',
        runtimePlugin: 'kettu',
        harvestSource: 'hook_events',
      });
      const preDirtyEval = commitStagedSessionEval(db, 'sess-all-pre-dirty-excluded', 'manual')!;
      expect(preDirtyEval.diffFilesCount).toBeGreaterThan(0);
      expect(preDirtyEval.frozenDiffText).toBe('');
      expect(Object.keys(preDirtyEval.lineFingerprints)).toHaveLength(0);
      for (const judge of [crossA, crossB]) {
        db.prepare(
          `INSERT INTO session_eval_review (
             eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
             same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
             dimensions_json, findings_json, filtered_no_triple_count, fn_penalized,
             created_at, updated_at
           ) VALUES (?, 'sess-all-pre-dirty-excluded', ?, 'api:openai-compatible', ?, ?, 0, 2,
             'live_workspace', 'dig-pd', 'L2', ?, ?, 0, 0, ?, ?)`,
        ).run(
          preDirtyEval.id,
          judge.judgeId,
          judge.model,
          judge.family,
          JSON.stringify([
            {
              dimension: 'problem_solving',
              baseAnchorScore: 3,
              penalizedByFindingIds: ['F1'],
              confidence: 'high',
              evidenceRefs: [],
              rationale: '存在高危问题',
            },
          ]),
          JSON.stringify([
            {
              findingId: 'F1',
              severity: 'must_fix',
              title: '误报预脏文件',
              filePath: 'src/base.ts',
              lineStart: 1,
              trigger: '触发条件',
              consequence: '严重后果',
            },
          ]),
          isoAt(-5_000),
          isoAt(-5_000),
        );
      }
      const preDirtySel = selectAutoEscalationFindings(
        db,
        getSessionEvalDetail(db, 'sess-all-pre-dirty-excluded')!,
        { ignoreCutover: true },
      );
      expect(preDirtySel.eligible).toBe(false);
      expect(preDirtySel.reason).toBe('no_attributable_diff');
    } finally {
      db.close();
    }
  });

  it('writes a dispatched verification verdict back to the ledger, closes false-positive bugs, and blocks re-escalation', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const projectKey = 'github.com/local/eval-p3';
      const nowMs = Date.now();
      const isoAt = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();
      ensureEvalAutoEscalateCutover(db, new Date(nowMs - 60_000));

      upsertAgentSession(db, {
        sessionId: 'sess-verdict',
        runtimePlugin: 'kettu',
        projectKey,
        cwd: repoDir,
        branch: 'feature/nertc-key',
        title: 'Session sess-verdict',
        model: 'gemini-4-neon',
        status: 'idle',
        settled: true,
      });
      const ev = db
        .prepare(
          `INSERT INTO session_eval (
             session_id, eval_epoch, project_key, harness, model_id, model_family,
             task_kind, end_reason, difficulty_tier, diff_files_count, lines_added, lines_removed,
             frozen_diff_text, evaluated_at
           ) VALUES ('sess-verdict', 'ep-verdict', ?, 'kettu', 'gemini-4-neon', 'google',
             'coding', 'idle_lease', 'L3', 1, 5, 1, ?, ?)`,
        )
        .run(
          projectKey,
          ['--- a/src/base.ts', '+++ b/src/base.ts', '@@ -1,1 +1,2 @@', ' ctx', '+added', ''].join('\n'),
          isoAt(-10_000),
        );
      const evalId = Number(ev.lastInsertRowid);
      for (const judge of [
        { id: 'judge-a', family: 'anthropic', model: 'claude-sonnet-5-5' },
        { id: 'judge-b', family: 'openai', model: 'gpt-6.1-terra-2026-10-26' },
      ]) {
        db.prepare(
          `INSERT INTO session_eval_review (
             eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
             same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
             dimensions_json, findings_json, filtered_no_triple_count, fn_penalized,
             created_at, updated_at
           ) VALUES (?, 'sess-verdict', ?, 'api:openai-compatible', ?, ?, 0, 2, 'live_workspace',
             'dig-v', 'L3', ?, ?, 0, 0, ?, ?)`,
        ).run(
          evalId,
          judge.id,
          judge.model,
          judge.family,
          JSON.stringify([
            {
              dimension: 'problem_solving',
              baseAnchorScore: 3,
              penalizedByFindingIds: ['F1'],
              confidence: 'high',
              evidenceRefs: [],
              rationale: '存在高危问题',
            },
          ]),
          JSON.stringify([
            {
              findingId: 'F1',
              severity: 'must_fix',
              title: '高危缺陷',
              filePath: 'src/base.ts',
              lineStart: 10,
              trigger: '触发条件',
              consequence: '严重后果',
            },
          ]),
          isoAt(-10_000),
          isoAt(-10_000),
        );
      }

      const dispatched: Array<{ itemId: string }> = [];
      const dispatcher: EvalEscalationDispatcher = async (input) => {
        dispatched.push({ itemId: input.itemId });
        upsertAgentSession(db, {
          sessionId: 'verify-sess-1',
          runtimePlugin: 'kettu',
          origin: 'navmark_auto',
          projectKey,
          cwd: repoDir,
          itemId: input.itemId,
          title: 'verify',
          status: 'running',
          settled: false,
        });
        return { sessionId: 'verify-sess-1', runtimeId: 'kettu' };
      };

      const esc = await escalateEvalFindingsToBug(db, {
        sessionId: 'sess-verdict',
        mode: 'auto',
        dispatchSession: dispatcher,
        now: new Date(nowMs),
      });
      expect(esc.escalated).toBe(true);
      const bugId = esc.item!.id;
      expect(dispatched).toHaveLength(1);

      // Before any verdict: nothing reconciled, bug still open, finding has no userVerdict.
      expect(reconcileEscalationVerdicts(db).reconciled).toBe(0);
      expect(findItem(db, bugId)?.status).toBe('developing');

      // The verification session reports a judge false positive via item_checkpoint progress.
      db.prepare(
        `INSERT INTO item_revision (item_id, version, actor, source, field, old_value, new_value, at)
         VALUES (?, 1, 'ai', 'mcp', 'progress', NULL, ?, ?)`,
      ).run(
        bugId,
        `${EVAL_VERDICT_FALSE_POSITIVE_PREFIX}评审模型漏看了上游调用链，缺陷不成立`,
        isoAt(1000),
      );

      const res = reconcileEscalationVerdicts(db);
      expect(res.reconciled).toBe(1);
      expect(res.falsePositives).toBe(1);
      expect(res.itemIds).toContain(bugId);

      // Both corroborating findings are now marked false positive...
      const detail = getSessionEvalDetail(db, 'sess-verdict')!;
      expect(detail.reviews).toHaveLength(2);
      for (const rev of detail.reviews) {
        expect(rev.findings[0]?.userVerdict).toBe('false_positive');
      }
      // ...the bug is closed...
      expect(findItem(db, bugId)?.status).toBe('released');
      // ...and re-escalation is impossible.
      const again = selectAutoEscalationFindings(db, detail, { ignoreCutover: true });
      expect(again.eligible).toBe(false);
      expect(again.reason).toBe('no_cross_family_must_fix');

      // Idempotent: a second reconcile does nothing.
      expect(reconcileEscalationVerdicts(db).reconciled).toBe(0);
    } finally {
      db.close();
    }
  });

  it('enforces eval audit fixes #5/#8/#9/#10/#11/#12/#13/#14/#15 and #2/#4 tail guards', async () => {
    const { repoDir, db } = setupEnv();
    try {
      const projectKey = 'github.com/local/eval-p3';
      const nowMs = Date.now();
      const isoAt = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();

      // #8: Earlier session's `host_attested` item_verification on a DIFFERENT code_fingerprint
      // must NEVER bleed onto a later session on the same item.
      const { item } = createItem(db, {
        kind: 'bug',
        title: 'Scoped verification test',
        projects: [projectKey],
      });
      db.prepare(
        `INSERT INTO item_verification (
           item_id, check_name, environment, round, result, attestation_tier,
           code_fingerprint, actor, created_at, updated_at
         ) VALUES (?, 'npm test', 'host_attested', 'r1', 'passed', 'host_attested', 'old-fp-abc', 'cli', ?, ?)`,
      ).run(item.id, isoAt(-60_000), isoAt(-60_000));

      const pre1 = captureWorkspaceRunmark(repoDir);
      writeFileSync(join(repoDir, 'src', 'scoped.ts'), 'export const scopedVal = 42;\n', 'utf8');
      git(repoDir, 'add', 'src/scoped.ts');
      git(repoDir, 'commit', '-m', 'feat: add scoped value');

      upsertAgentSession(db, {
        sessionId: 'sess-scoped-ver',
        runtimePlugin: 'claude-code',
        origin: 'hook_passive',
        projectKey,
        cwd: repoDir,
        branch: 'main',
        itemId: item.id,
        title: 'Unverified follow-up edit',
        status: 'idle',
        model: 'claude-sonnet-5-5',
        settled: true,
        preRunmark: pre1,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-scoped-ver',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      const scopedEval = commitStagedSessionEval(db, 'sess-scoped-ver', 'manual')!;
      expect(scopedEval.verificationTier).toBe('none');

      // #10: `ignoreAgeGate: true` at ageDays < 7 runs preview-only and NEVER freezes survival_rate_7d in DB.
      const preview = inspectSessionCodeSurvival(db, scopedEval.id, {
        ignoreAgeGate: true,
        now: new Date(nowMs + 24 * 60 * 60 * 1000),
      });
      expect(preview.previewOnly).toBe(true);
      expect(preview.survivalRate7d).toBeNull();
      const reloadedAfterPreview = getSessionEvalDetail(db, 'sess-scoped-ver')!;
      expect(reloadedAfterPreview.eval.survivalRate7d).toBeNull();
      expect(reloadedAfterPreview.eval.survivalCheckedAt).toBeNull();

      // #9: Code reference drift (`codeRefFresh === false`) stays `pending`, does NOT increment
      // rule.hurt_count or auto-retire the rule, and appears in `staleNeedsReview` (NOT `staleMisleading`).
      const driftRule = confirmRule(
        db,
        createRule(db, {
          projectKey,
          title: 'Keep base exports stable',
          cue: 'base',
          cueGlobs: ['src/scoped.ts'],
          codeRefs: [{ path: 'src/scoped.ts', line: 1, fileDigest: 'stale-old-digest-0000' }],
          mechanism: 'Old digest drifted after refactor',
          action: 'Review rule before retiring',
        }).id,
        'human',
      );
      recordRuleInjections(db, {
        sessionId: 'sess-scoped-ver',
        inlineRules: [driftRule.id],
      });
      const mems = evaluateSessionMemoriesDeterministic(db, {
        evalId: scopedEval.id,
        sessionId: 'sess-scoped-ver',
        projectKey,
        itemId: item.id,
        changedFiles: ['src/scoped.ts'],
        preHeadSha: pre1.headSha,
      });
      const driftMem = mems.find((m) => m.assetKind === 'rule' && m.assetId === String(driftRule.id));
      expect(driftMem?.codeRefFresh).toBe(false);
      expect(driftMem?.verdict).toBe('pending');
      const driftRuleAfter = listRules(db, { status: 'all' }).find((r) => r.id === driftRule.id);
      expect(driftRuleAfter?.hurtCount).toBe(0);
      expect(driftRuleAfter?.status).toBe('active');

      const lbAfterDrift = computeEvalLeaderboard(db, { windowDays: 30 });
      expect(
        lbAfterDrift.memoryGovernance.staleMisleading.some((m) => m.assetId === String(driftRule.id)),
      ).toBe(false);
      expect(
        (lbAfterDrift.memoryGovernance.staleNeedsReview ?? []).some(
          (m) => m.assetId === String(driftRule.id),
        ),
      ).toBe(true);

      // #5 + #15: hardBoard passRate excludes awaitingVerificationCount (returns null when 0 settled,
      // not 0%), and avgScoreDelta is null when model has < 3 scored samples.
      upsertAgentSession(db, {
        sessionId: 'sess-hard-await',
        runtimePlugin: 'codex-cli',
        projectKey,
        cwd: repoDir,
        title: 'Hard pending session',
        status: 'idle',
        model: 'gpt-await-only',
        settled: true,
      });
      db.prepare(
        `INSERT INTO session_eval (
           session_id, eval_epoch, project_key, harness, model_id, model_family,
           end_reason, difficulty_tier, snapshot_mode, diff_files_count, evaluated_at
         ) VALUES ('sess-hard-await', 'ep-1', ?, 'codex-cli', 'gpt-await-only', 'openai',
           'manual', 'L3', 'diff_only_snapshot', 3, ?)`,
      ).run(projectKey, isoAt(0));
      const lbHard = computeEvalLeaderboard(db, { windowDays: 30 });
      const awaitRow = lbHard.hardBoard.find((r) => r.modelId === 'gpt-await-only');
      expect(awaitRow?.awaitingVerificationCount).toBe(1);
      expect(awaitRow?.passRate).toBeNull();
      expect(awaitRow?.avgScoreDelta).toBeNull();

      // #11: Escalation link bound by defect identity key — re-running review with a DIFFERENT
      // defect occupying `F1` must NOT inherit the old `F1`'s `escalatedItemId`.
      upsertAgentSession(db, {
        sessionId: 'sess-rerun-esc',
        runtimePlugin: 'claude-code',
        projectKey,
        cwd: repoDir,
        title: 'Rerun escalation isolation',
        status: 'idle',
        model: 'claude-sonnet-5-5',
        settled: true,
      });
      const rerunEvalId = Number(
        db
          .prepare(
            `INSERT INTO session_eval (
               session_id, eval_epoch, project_key, harness, model_id, model_family,
               end_reason, difficulty_tier, snapshot_mode, diff_files_count, frozen_diff_text, evaluated_at
             ) VALUES ('sess-rerun-esc', 'ep-1', ?, 'claude-code', 'claude-sonnet-5-5', 'anthropic',
               'manual', 'L2', 'diff_only_snapshot', 1, 'diff --git a/src/scoped.ts b/src/scoped.ts\n@@ -0,0 +1,1 @@\n+export const scopedVal = 42;\n', ?)`,
          )
          .run(projectKey, isoAt(0)).lastInsertRowid,
      );
      const revId = Number(
        db
          .prepare(
            `INSERT INTO session_eval_review (
               eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
               same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
               dimensions_json, findings_json, filtered_no_triple_count, fn_penalized, created_at, updated_at
             ) VALUES (?, 'sess-rerun-esc', 'j-1', 'api:openai-compatible', 'gpt-6.1-terra', 'openai',
               0, 1, 'diff_only_snapshot', 'd1', 'L2', ?, ?, 0, 0, ?, ?)`,
          )
          .run(
            rerunEvalId,
            JSON.stringify([
              { dimension: 'understanding', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
              { dimension: 'tool_use', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
              { dimension: 'reasoning', baseAnchorScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: 'ok' },
              { dimension: 'problem_solving', baseAnchorScore: 5, penalizedByFindingIds: ['F1'], confidence: 'high', evidenceRefs: [], rationale: 'bad' },
            ]),
            JSON.stringify([
              {
                findingId: 'F1',
                severity: 'must_fix',
                confidence: 'high',
                filePath: 'src/scoped.ts',
                lineStart: 1,
                trigger: 'Old defect trigger A',
                consequence: 'Old defect crash A',
              },
            ]),
            isoAt(0),
            isoAt(0),
          ).lastInsertRowid,
      );
      const manualEsc = await escalateEvalFindingsToBug(db, {
        sessionId: 'sess-rerun-esc',
        mode: 'manual',
        findingRefs: [{ reviewId: revId, findingId: 'F1' }],
      });
      expect(manualEsc.escalated).toBe(true);
      expect(getSessionEvalDetail(db, 'sess-rerun-esc')?.reviews[0]?.findings[0]?.escalatedItemId).toBe(
        manualEsc.item!.id,
      );
      // Simulate re-run replacing F1 with a completely different defect at line 1:
      db.prepare('UPDATE session_eval_review SET findings_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify([
          {
            findingId: 'F1',
            severity: 'must_fix',
            confidence: 'high',
            filePath: 'src/scoped.ts',
            lineStart: 1,
            trigger: 'Brand new unrelated trigger B',
            consequence: 'Brand new unrelated crash B',
          },
        ]),
        isoAt(5_000),
        revId,
      );
      const afterRerun = getSessionEvalDetail(db, 'sess-rerun-esc')!;
      expect(afterRerun.reviews[0]?.findings[0]?.escalatedItemId).toBeUndefined();
      // #5: rawJudgeScore vs derived score & adjustments exposed on aggregatedDimensions
      expect(afterRerun.aggregatedDimensions.problem_solving.rawJudgeScore).toBe(5);
      expect(afterRerun.aggregatedDimensions.problem_solving.score).toBe(1);
      expect(afterRerun.aggregatedDimensions.problem_solving.adjustments?.length).toBeGreaterThan(0);

      // #13: GET /api/sessions/:id/eval?locale=zh-CN stays read-only (reports needsLocalization, no DB mutation)
      const app = createApp(db);
      const getRes = await app.request('/api/sessions/sess-rerun-esc/eval?locale=zh-CN');
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as { localizing?: boolean };
      expect(getJson.localizing).toBeUndefined();

      // #14 + same-source counts: model filter scopes counts/health to that model
      const sumModel = listEvalSessionSummaries(db, {
        windowDays: 30,
        modelId: 'gpt-await-only',
        filter: 'all',
      });
      expect(sumModel.counts.evaluated).toBe(1);
      expect(sumModel.total).toBe(1);

      // #12: Anti-starvation — 22 ineligible single-judge evals ahead of 1 eligible consensus eval
      // must NOT starve the queue across ticks.
      for (let i = 0; i < 22; i += 1) {
        const sid = `sess-inelig-${i}`;
        upsertAgentSession(db, {
          sessionId: sid,
          runtimePlugin: 'claude-code',
          projectKey,
          cwd: repoDir,
          title: `Ineligible ${i}`,
          status: 'idle',
          model: 'claude-sonnet-5-5',
          settled: true,
        });
        const eid = Number(
          db
            .prepare(
              `INSERT INTO session_eval (
                 session_id, eval_epoch, project_key, harness, model_id, model_family,
                 end_reason, difficulty_tier, snapshot_mode, diff_files_count, frozen_diff_text, evaluated_at
               ) VALUES (?, 'ep-1', ?, 'claude-code', 'claude-sonnet-5-5', 'anthropic',
                 'manual', 'L2', 'diff_only_snapshot', 1, 'diff --git a/src/scoped.ts b/src/scoped.ts\n--- /dev/null\n+++ b/src/scoped.ts\n@@ -0,0 +1,1 @@\n+export const scopedVal = 42;\n', ?)`,
            )
            .run(sid, projectKey, isoAt(10_000 + i * 100)).lastInsertRowid,
        );
        db.prepare(
          `INSERT INTO session_eval_review (
             eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
             same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
             dimensions_json, findings_json, filtered_no_triple_count, fn_penalized, created_at, updated_at
           ) VALUES (?, ?, 'j-single', 'api:openai-compatible', 'gpt-6.1-terra', 'openai',
             0, 1, 'diff_only_snapshot', 'd-single', 'L2', '[]', ?, 0, 0, ?, ?)`,
        ).run(
          eid,
          sid,
          JSON.stringify([
            {
              findingId: 'F1',
              severity: 'must_fix',
              filePath: 'src/scoped.ts',
              lineStart: 1,
              trigger: 'single judge only',
              consequence: 'needs consensus',
            },
          ]),
          isoAt(10_000 + i * 100),
          isoAt(10_000 + i * 100),
        );
      }
      // Older eligible consensus eval behind the 22 ineligible ones:
      upsertAgentSession(db, {
        sessionId: 'sess-starved-eligible',
        runtimePlugin: 'claude-code',
        projectKey,
        cwd: repoDir,
        title: 'Eligible behind queue',
        status: 'idle',
        model: 'claude-sonnet-5-5',
        settled: true,
      });
      const eligEvalId = Number(
        db
          .prepare(
            `INSERT INTO session_eval (
               session_id, eval_epoch, project_key, harness, model_id, model_family,
               end_reason, difficulty_tier, snapshot_mode, diff_files_count, frozen_diff_text, evaluated_at
             ) VALUES ('sess-starved-eligible', 'ep-1', ?, 'claude-code', 'claude-sonnet-5-5', 'anthropic',
               'manual', 'L2', 'diff_only_snapshot', 1, 'diff --git a/src/starved.ts b/src/starved.ts\n--- /dev/null\n+++ b/src/starved.ts\n@@ -0,0 +1,1 @@\n+export const starvedVal = 99;\n', ?)`,
          )
          .run(projectKey, isoAt(-50_000)).lastInsertRowid,
      );
      for (const [jid, jmodel, jfam] of [
        ['j-oai', 'gpt-6.1-terra', 'openai'],
        ['j-gem', 'gemini-4-neon', 'google'],
      ] as const) {
        db.prepare(
          `INSERT INTO session_eval_review (
             eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
             same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
             dimensions_json, findings_json, filtered_no_triple_count, fn_penalized, created_at, updated_at
           ) VALUES (?, 'sess-starved-eligible', ?, 'api:openai-compatible', ?, ?,
             0, 2, 'diff_only_snapshot', 'd-elig', 'L2', '[]', ?, 0, 0, ?, ?)`,
        ).run(
          eligEvalId,
          jid,
          jmodel,
          jfam,
          JSON.stringify([
            {
              findingId: 'F1',
              severity: 'must_fix',
              confidence: 'high',
              filePath: 'src/starved.ts',
              lineStart: 1,
              trigger: 'Consensus real bug',
              consequence: 'Real outage',
            },
          ]),
          isoAt(5_000),
          isoAt(5_000),
        );
      }

      const tick1 = await drainPendingEvalEscalations(db, {
        ignoreCutover: true,
        evalConfigOverride: { enabled: true, autoEscalateMustFix: true, autoEscalateDailyLimit: 2 },
        now: new Date(nowMs + 20_000),
      });
      expect(tick1.scanned).toBe(20);
      // Tick 2 skips the 20 marked-ineligible rows and immediately reaches `sess-starved-eligible`!
      const tick2 = await drainPendingEvalEscalations(db, {
        ignoreCutover: true,
        evalConfigOverride: { enabled: true, autoEscalateMustFix: true, autoEscalateDailyLimit: 2 },
        now: new Date(nowMs + 21_000),
      });
      expect(tick2.escalatedCount).toBe(1);

      // #2: `item_advanced` requires an actual status transition (already-testing item does NOT auto-flush)
      const { item: testingItem } = createItem(db, {
        kind: 'bug',
        title: 'Already in testing',
        status: 'testing',
        projects: [projectKey],
      });
      upsertAgentSession(db, {
        sessionId: 'sess-already-testing',
        runtimePlugin: 'claude-code',
        projectKey,
        cwd: repoDir,
        itemId: testingItem.id,
        title: 'Edit on already testing item',
        status: 'running',
        model: 'claude-sonnet-5-5',
        settled: false,
      });
      await ingestSettledSessionTree(db, {
        mainSessionId: 'sess-already-testing',
        runtimePlugin: 'claude-code',
        harvestSource: 'hook_events',
      });
      const flushedAlreadyTesting = flushReadySessionEvalGates(db, { nowMs: nowMs + 1000 });
      expect(flushedAlreadyTesting.some((e) => e.sessionId === 'sess-already-testing')).toBe(false);

      // #4: Uncontextualized MCP window_cutover with >=25 files is refused pre-commit (returns null)
      upsertAgentSession(db, {
        sessionId: 'mcp:99999:1',
        runtimePlugin: 'mcp-client',
        projectKey,
        cwd: repoDir,
        title: 'MCP bulk cutover',
        status: 'idle',
        model: null,
        settled: true,
        changedFiles: Array.from({ length: 30 }, (_, idx) => `src/file-${idx}.ts`),
      });
      expect(commitStagedSessionEval(db, 'mcp:99999:1', 'window_cutover')).toBeNull();
    } finally {
      db.close();
    }
  });
});
