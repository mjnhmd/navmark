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
import { computeEvalLeaderboard } from '../../src/domain/evalLeaderboard.js';
import { computeEvolutionScorecard } from '../../src/domain/evolutionScorecard.js';
import { createItem } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { recordRuleInjections } from '../../src/domain/ruleAttribution.js';
import { confirmRule, createRule, listRules } from '../../src/domain/rules.js';
import {
  drainPendingBlindEvaluations,
  getSessionEvalDetail,
  runSessionEvaluation,
} from '../../src/domain/sessionEval.js';
import {
  commitStagedSessionEval,
  ingestSettledSessionTree,
  updateSessionHumanOutcome,
} from '../../src/domain/sessionHarvest.js';
import { settleSessionMemoryVerdicts } from '../../src/domain/sessionMemoryEval.js';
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

      const survivalRes = inspectSessionCodeSurvival(db, evalRec.id, { ignoreAgeGate: true });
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

      const patrol = runCodeSurvivalPatrol(db, { ignoreAgeGate: true });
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
});
