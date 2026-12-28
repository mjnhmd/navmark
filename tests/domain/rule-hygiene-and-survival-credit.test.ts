import { execFileSync } from 'node:child_process';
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
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type SqliteDriverKind } from '../../src/db/index.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import {
  clearUpstreamQuotaCooldowns,
  recordAutomationStep,
  tripStoredUpstreamQuotaCooldown,
} from '../../src/domain/automationAudit.js';
import { parseCodeCitations } from '../../src/domain/codeProbe.js';
import { fastProjectCachePath } from '../../src/domain/installation.js';
import { addProjectLink, createItem } from '../../src/domain/items.js';
import { addProjectByRemote, syncFastProjectCache } from '../../src/domain/projects.js';
import {
  enforceRuleDarwinism,
  evaluateRuleCueMatch,
  INLINE_CUE_SCORE_THRESHOLD,
  listRuleEvaluationsForSession,
  recordRuleInjections,
} from '../../src/domain/ruleAttribution.js';
import {
  createRule,
  extractNarrowTokensFromScope,
  isNoiseCueGlob,
  listRules,
  sanitizeCueGlobs,
} from '../../src/domain/rules.js';
import {
  backfillRuleCodeRefs,
  healDirtyRuleCues,
  requeueQuotaFailedEvalDispatches,
  runSelfHealPatrol,
} from '../../src/domain/selfHeal.js';
import {
  backfillMemoryVerdictsOnHighSurvival,
  settleSessionMemoryVerdicts,
} from '../../src/domain/sessionMemoryEval.js';
import { processHookEvent } from '../../src/hooks/hookEntry.js';
import { drainSpoolEvents } from '../../src/hooks/spoolDrainer.js';
import { tokenizeSearchText } from '../../src/indexer/chunks.js';
import { tryParseJsonObject } from '../../src/runtime/schemas.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

describe('Rule Hygiene, Anti-Noise Matching & T+7d Survival Positive Attribution', () => {
  let tempDir = '';
  let prevHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-rule-fix-'));
    prevHome = process.env.NAVMARK_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'home');
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('strips OS/lockfile/build/generic bare filenames while preserving real code paths & symbols', () => {
    expect(isNoiseCueGlob('src/YoudaoClass/.DS_Store')).toBe(true);
    expect(isNoiseCueGlob('package-lock.json')).toBe(true);
    expect(isNoiseCueGlob('dist/cli/main.js')).toBe(true);
    expect(isNoiseCueGlob('node_modules/foo/bar.ts')).toBe(true);
    expect(isNoiseCueGlob('index.ts')).toBe(true);
    expect(isNoiseCueGlob('main.dart')).toBe(true);

    expect(isNoiseCueGlob('src/cli/main.ts')).toBe(false);
    expect(isNoiseCueGlob('AudioRenderer')).toBe(false);
    expect(isNoiseCueGlob('ClueDataMapper.xml')).toBe(false);
    expect(isNoiseCueGlob('qinghe_core')).toBe(false);

    const cleaned = sanitizeCueGlobs([
      'src/YoudaoClass/.DS_Store',
      'package-lock.json',
      'AudioRenderer',
      'audiorenderer',
      'src/db/driver.ts',
      'index.ts',
    ]);
    expect(cleaned).toEqual(['AudioRenderer', 'src/db/driver.ts']);

    const extracted = extractNarrowTokensFromScope(
      'xiaobanke-android · xbkLive 准备页 + XbkLiveRoomPresenter + XBKSodaSDK.init + repeatable_pager_bar.dart',
    );
    expect(extracted).toContain('repeatable_pager_bar.dart');
    expect(extracted).toContain('XbkLiveRoomPresenter');
    expect(extracted).toContain('XBKSodaSDK');
  });

  it('prevents generic stopwords alone from crossing the inline trigger threshold', () => {
    const rule = {
      id: 99,
      projectKey: 'github.com/acme/app',
      dimension: 'dom' as const,
      propagation: 'local' as const,
      title: '超时/关窗页面状态异常修复问题',
      cue: '页面状态加载失败处理日志配置',
      cueGlobs: ['src/YoudaoClass/.DS_Store'],
      mechanism: 'generic mechanism',
      scope: null,
      action: 'generic action',
      confidence: 'high' as const,
      status: 'active' as const,
      supersededBy: null,
      sourceBugs: [],
      evidence: null,
      confirmedBy: 'human' as const,
      confirmedAt: '2026-12-01T00:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const noisyQuery = '修复 页面 状态 异常 错误 失败 日志 配置 问题 src/YoudaoClass/.DS_Store';
    const tokens = [...new Set(tokenizeSearchText(noisyQuery))];
    const match = evaluateRuleCueMatch(rule, tokens, noisyQuery.toLowerCase(), [
      'src/youdaoclass/.ds_store',
    ]);
    expect(match.globMatched).toBe(false);
    expect(match.hasStrongAnchor).toBe(false);
    expect(match.score).toBeLessThan(INLINE_CUE_SCORE_THRESHOLD);
  });

  it('enforces identical stopwords between hook fast-path and server rule attribution', () => {
    const repoDir = join(tempDir, 'hook-stopword-repo');
    mkdirSync(repoDir, { recursive: true });
    const cachePath = fastProjectCachePath(repoDir);
    mkdirSync(join(cachePath, '..'), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 1,
        projectKey: 'github.com/acme/stopword-parity',
        updatedAt: '2026-12-28T08:00:00.000Z',
        inlineRules: [
          {
            id: 777,
            title: '需要必须导致排查确认修改',
            cue: '需要 必须 导致 排查 确认 修改 新增 删除 避免 禁止 init load open close start stop',
            cueGlobs: ['index.ts'],
            action: '避免错误导致问题',
          },
        ],
      }),
      'utf8',
    );

    const prompt = '需要 必须 导致 排查 确认 修改 新增 删除 避免 禁止 init load open close start stop index.ts';
    const hookOut = processHookEvent(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-hook-stop-1',
        cwd: repoDir,
        prompt,
      }),
      { navmarkHome: process.env.NAVMARK_HOME },
    );
    expect(hookOut.event?.injectedRuleIds).toBeUndefined();
    expect(hookOut.stdoutJson).toBeNull();
  });

  it('extracts valid JSON from judge outputs containing <think> blocks, inline code braces, or fenced JSON', () => {
    const withThinkAndBraces = [
      '<think>Inspecting { foo: 1 } in diff... looks clean.</think>',
      'Checked handler `{ req, res }` and found zero blocking issues:',
      '```json',
      '{"summary":"Clean patch","dimensions":[],"findings":[]}',
      '```',
    ].join('\n');
    expect(tryParseJsonObject(withThinkAndBraces)).toEqual({
      summary: 'Clean patch',
      dimensions: [],
      findings: [],
    });

    const withProseBracesAndTrailingJson =
      'Notice the map literal `{a: b}` in line 12.\n{"verdict":"pass","findings":[]}';
    expect(tryParseJsonObject(withProseBracesAndTrailingJson)).toEqual({
      verdict: 'pass',
      findings: [],
    });
  });

  for (const driver of DRIVERS) {
    it(`heals dirty .DS_Store globs & unbound project keys idempotently and filters fast cache (${driver})`, () => {
      const db = openDb(join(tempDir, `heal-${driver.replace(':', '-')}.db`), { driver });
      try {
        const repoDir = join(tempDir, `repo-${driver.replace(':', '-')}`);
        mkdirSync(repoDir, { recursive: true });
        const proj = addProjectByRemote(db, 'gitlab.corp.youdao.com/xiaobanke/xiaobanke-pc');
        db.prepare(
          `INSERT INTO checkout (project_id, path, local_path, kind, state, created_at, updated_at)
           VALUES (?, ?, ?, 'clone', 'ok', ?, ?)`,
        ).run(proj.id, repoDir, repoDir, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');

        const bug = createItem(db, { kind: 'bug', title: 'PC bridge stall' });
        addProjectLink(db, bug.item.id, { projectKey: proj.projectKey });

        // Insert a legacy rule with NULL project_key, empty cue, and dirty .DS_Store glob directly
        const created = createRule(db, {
          title: 'bridge 注入日志区间不可当作 JS 执行耗时',
          mechanism: 'Flutter bridge injection log includes idle wait',
          action: 'Measure JS execution separately from bridge injection timestamp',
          scope: 'xiaobanke-pc · Qt 教师端 Flutter bridge (ReplayMediaDownloader / fillSampleQueue)',
          sourceBugs: [bug.item.id],
          status: 'active',
          actor: 'human',
        });
        db.prepare(
          `UPDATE rule SET cue_globs_json = '["src/YoudaoClass/.DS_Store"]', false_trigger_count = 8 WHERE id = ?`,
        ).run(created.id);

        // Also add a chronic false-trigger rule with no globs and no scope symbols
        const noisyRule = createRule(db, {
          projectKey: proj.projectKey,
          title: 'Vague noisy rule',
          cue: 'something vague',
          mechanism: 'Vague mechanism',
          action: 'Do something vague',
          status: 'active',
          actor: 'human',
        });
        db.prepare('UPDATE rule SET false_trigger_count = 6 WHERE id = ?').run(noisyRule.id);

        const report = healDirtyRuleCues(db, false);
        expect(report?.code).toBe('dirty_rule_cues_healed');
        expect(report?.fixedCount).toBe(1);

        const healed = listRules(db, { status: 'active' }).find((r) => r.id === created.id)!;
        expect(healed.projectKey).toBe(proj.projectKey);
        expect(healed.cue).toContain('ReplayMediaDownloader');
        expect(healed.cueGlobs).not.toContain('src/YoudaoClass/.DS_Store');
        expect(healed.cueGlobs).toContain('ReplayMediaDownloader');
        expect(healed.cueGlobs).toContain('fillSampleQueue');
        expect(healed.falseTriggerCount).toBe(0);

        // Idempotent second run
        expect(healDirtyRuleCues(db, false)).toBeNull();

        // Fast cache includes healed rule and excludes chronic false-trigger rule without globs
        syncFastProjectCache(db, proj.projectKey);
        const cachePath = fastProjectCachePath(repoDir);
        const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as {
          inlineRules: Array<{ id: number; cueGlobs: string[] }>;
        };
        const ids = cached.inlineRules.map((r) => r.id);
        expect(ids).toContain(created.id);
        expect(ids).not.toContain(noisyRule.id);
      } finally {
        db.close();
      }
    });

    it(`credits helped on T+7d high survival only for in-scope pending rules (${driver})`, () => {
      const db = openDb(join(tempDir, `survival-credit-${driver.replace(':', '-')}.db`), { driver });
      try {
        const proj = addProjectByRemote(db, 'github.com/acme/demo');
        const inScopeRule = createRule(db, {
          projectKey: proj.projectKey,
          title: 'Use CSRF nonce verification',
          cue: 'AuthCallbackHandler csrf token',
          cueGlobs: ['AuthCallbackHandler'],
          mechanism: 'Missing nonce causes replay',
          action: 'Validate CSRF nonce before issuing session cookie',
          status: 'active',
          actor: 'human',
        });
        const staleRefRule = createRule(db, {
          projectKey: proj.projectKey,
          title: 'Drifted code ref rule',
          cue: 'LegacyRouter',
          cueGlobs: ['LegacyRouter'],
          mechanism: 'Old router race',
          action: 'Check old router',
          status: 'active',
          actor: 'human',
        });
        const outOfScopeRule = createRule(db, {
          projectKey: proj.projectKey,
          title: 'Unrelated billing rule',
          cue: 'InvoiceExporter',
          cueGlobs: ['InvoiceExporter'],
          mechanism: 'Invoice rounding',
          action: 'Use integer cents',
          status: 'active',
          actor: 'human',
        });
        const vagueInlineRule = createRule(db, {
          projectKey: proj.projectKey,
          title: 'Vague inline rule with no concrete glob',
          cue: 'auth session token',
          mechanism: 'Generic auth note',
          action: 'Be careful with auth',
          status: 'active',
          actor: 'human',
        });
        const onDemandRule = createRule(db, {
          projectKey: proj.projectKey,
          title: 'Explicitly opened rule',
          cue: 'cookie policy',
          mechanism: 'SameSite cookie issue',
          action: 'Set SameSite=Lax explicitly',
          status: 'active',
          actor: 'human',
        });

        const sessionId = 'sess-survival-ok-1';
        const now = '2026-12-20T00:00:00.000Z';
        upsertAgentSession(db, {
          sessionId,
          sessionRole: 'main',
          runtimePlugin: 'codex-cli',
          origin: 'hook_passive',
          projectKey: proj.projectKey,
          cwd: '/tmp/demo',
          status: 'completed',
        });
        recordRuleInjections(db, {
          sessionId,
          inlineRules: [inScopeRule.id, staleRefRule.id, outOfScopeRule.id, vagueInlineRule.id],
          onDemandReadRuleIds: [onDemandRule.id],
        });

        const evalRow = db
          .prepare(
            `INSERT INTO session_eval (
               session_id, eval_epoch, project_key, harness, task_kind, end_reason, line_fingerprints_json, evaluated_at
             ) VALUES (?, 'epoch-1', ?, 'codex', 'coding', 'manual', '{"src/auth/AuthCallbackHandler.ts":[]}', ?)`,
          )
          .run(sessionId, proj.projectKey, now);
        const evalId = Number(evalRow.lastInsertRowid);

        settleSessionMemoryVerdicts(db, {
          evalId,
          sessionId,
          projectKey: proj.projectKey,
          enforceDarwinism: false,
          entries: [
            {
              assetKind: 'rule',
              assetId: String(inScopeRule.id),
              mountMode: 'inline',
              codeRefFresh: true,
              scopeOverlapped: true,
              modelComplied: null,
              verdict: 'pending',
              evalSource: 'deterministic',
              evidence: 'In-scope rule touched',
            },
            {
              assetKind: 'rule',
              assetId: String(vagueInlineRule.id),
              mountMode: 'inline',
              codeRefFresh: true,
              scopeOverlapped: true,
              modelComplied: null,
              verdict: 'pending',
              evalSource: 'deterministic',
              evidence: 'Vague inline rule overlapped only by keyword',
            },
            {
              assetKind: 'rule',
              assetId: String(onDemandRule.id),
              mountMode: 'on_demand',
              codeRefFresh: true,
              scopeOverlapped: true,
              modelComplied: null,
              verdict: 'pending',
              evalSource: 'deterministic',
              evidence: 'Model explicitly opened rule',
            },
            {
              assetKind: 'rule',
              assetId: String(staleRefRule.id),
              mountMode: 'inline',
              codeRefFresh: false,
              scopeOverlapped: true,
              modelComplied: null,
              verdict: 'pending',
              evalSource: 'deterministic',
              evidence: 'Code ref drifted',
            },
            {
              assetKind: 'rule',
              assetId: String(outOfScopeRule.id),
              mountMode: 'inline',
              codeRefFresh: true,
              scopeOverlapped: false,
              modelComplied: null,
              verdict: 'false_trigger',
              evalSource: 'deterministic',
              evidence: 'Zero overlap',
            },
          ],
        });

        const credited = backfillMemoryVerdictsOnHighSurvival(db, {
          sessionId,
          survivalRate: 0.92,
          defaultBranch: 'main',
        });
        expect(credited).toBe(2);

        const refreshed = listRules(db, { status: 'active' });
        expect(refreshed.find((r) => r.id === inScopeRule.id)?.helpedCount).toBe(1);
        expect(refreshed.find((r) => r.id === onDemandRule.id)?.helpedCount).toBe(1);
        // Vague inline rule with no matching cueGlob MUST NOT earn an unearned helped shield
        expect(refreshed.find((r) => r.id === vagueInlineRule.id)?.helpedCount).toBe(0);
        expect(refreshed.find((r) => r.id === staleRefRule.id)?.helpedCount).toBe(0);
        expect(refreshed.find((r) => r.id === outOfScopeRule.id)?.helpedCount).toBe(0);

        const evalVerdict = db
          .prepare<{ verdict: string }>(
            'SELECT verdict FROM rule_evaluation WHERE rule_id = ? AND session_id = ?',
          )
          .get(inScopeRule.id, sessionId)?.verdict;
        expect(evalVerdict).toBe('helped');

        // Re-running high-survival backfill is idempotent (no double credit)
        expect(
          backfillMemoryVerdictsOnHighSurvival(db, {
            sessionId,
            survivalRate: 0.92,
            defaultBranch: 'main',
          }),
        ).toBe(0);
        expect(
          listRules(db, { status: 'active' }).find((r) => r.id === inScopeRule.id)?.helpedCount,
        ).toBe(1);
      } finally {
        db.close();
      }
    });

    it(`records Hook-injected rules via spoolDrainer, parses relaxed [code:...] citations & requeues 403-deadlocked evals (${driver})`, async () => {
      // 1. Relaxed [code:...] parsing: ~line, line range, file-only; rejects prose/CJK
      const parsed = parseCodeCitations(
        'Check [code:src/Logic/Config/config.cpp:~894], [code:src/Logic/Config/config.cpp], [code:StageLayoutEngine.cpp:347-360], and ignore [code:打包脚本 _generate_thumbnails]',
      );
      expect(parsed).toEqual([
        { path: 'src/Logic/Config/config.cpp', line: 894 },
        { path: 'src/Logic/Config/config.cpp', line: 1 },
        { path: 'StageLayoutEngine.cpp', line: 347 },
      ]);

      const db = openDb(join(tempDir, `hook-rule-log-${driver.replace(':', '-')}.db`), { driver });
      try {
        const rawRepoDir = join(tempDir, `git-repo-${driver.replace(':', '-')}`);
        mkdirSync(join(rawRepoDir, 'src', 'Logic', 'Config'), { recursive: true });
        mkdirSync(join(rawRepoDir, 'packages', 'ui'), { recursive: true });
        const repoDir = realpathSync(rawRepoDir);
        writeFileSync(join(repoDir, 'src', 'Logic', 'Config', 'config.cpp'), 'int ok = 1;\n', 'utf8');
        writeFileSync(join(repoDir, 'packages', 'ui', 'video_renderer.dart'), 'class VideoRenderer {}\n', 'utf8');
        execFileSync('git', ['init', '-q'], { cwd: repoDir });
        execFileSync('git', ['add', '.'], { cwd: repoDir });

        const proj = addProjectByRemote(db, 'gitlab.corp.youdao.com/demo/app');
        db.prepare(
          `INSERT INTO checkout (project_id, path, local_path, kind, state, created_at, updated_at)
           VALUES (?, ?, ?, 'clone', 'ok', ?, ?)`,
        ).run(proj.id, repoDir, repoDir, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');

        const rule = createRule(db, {
          projectKey: proj.projectKey,
          title: 'VideoRenderer overlay must win hit-test',
          cue: 'VideoRenderer overlay pause seek',
          cueGlobs: ['video_renderer.dart', 'VideoRenderer'],
          mechanism: 'Overlay loses pointer hit-test [code:src/Logic/Config/config.cpp:~1]',
          action: 'Bind pause/seek on top overlay [code:video_renderer.dart]',
          status: 'active',
          actor: 'human',
        });

        // 2. Backfill verified code_refs (both direct path and unique basename via git index)
        const refReport = backfillRuleCodeRefs(db, false);
        expect(refReport?.fixedCount).toBe(1);
        const healedRule = listRules(db, { status: 'active' }).find((r) => r.id === rule.id)!;
        expect(healedRule.codeRefs?.map((c) => c.path)).toEqual([
          'src/Logic/Config/config.cpp',
          'packages/ui/video_renderer.dart',
        ]);
        expect(backfillRuleCodeRefs(db, false)).toBeNull();

        // Multi-checkout guard: adding an empty primary checkout must NOT retire a rule whose code_refs exist in a sibling worktree
        const emptyPrimaryDir = join(tempDir, `empty-primary-${driver.replace(':', '-')}`);
        mkdirSync(emptyPrimaryDir, { recursive: true });
        db.prepare(
          `INSERT INTO checkout (project_id, path, local_path, kind, state, created_at, updated_at)
           VALUES (?, ?, ?, 'clone', 'ok', ?, ?)`,
        ).run(proj.id, emptyPrimaryDir, emptyPrimaryDir, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
        const darwin = enforceRuleDarwinism(db);
        expect(darwin.autoRetired.map((r) => r.id)).not.toContain(rule.id);

        // 3. Hook injects rule -> SpooledHookEvent carries injectedRuleIds -> drainSpoolEvents writes rule_evaluation
        syncFastProjectCache(db, proj.projectKey);
        const hookRes = processHookEvent(
          JSON.stringify({
            hook_event_name: 'UserPromptSubmit',
            session_id: 'hook-sess-rule-1',
            cwd: repoDir,
            prompt: 'Fix VideoRenderer overlay pause seek in video_renderer.dart',
          }),
          { navmarkHome: process.env.NAVMARK_HOME },
        );
        expect(hookRes.event?.injectedRuleIds).toEqual([rule.id]);
        expect(hookRes.stdoutJson).toContain(`RULE-${rule.id}`);

        await drainSpoolEvents(db, { navmarkHome: process.env.NAVMARK_HOME });
        const evals = listRuleEvaluationsForSession(db, 'hook-sess-rule-1');
        expect(evals).toHaveLength(1);
        expect(evals[0]!.ruleId).toBe(rule.id);
        expect(evals[0]!.mountTier).toBe('inline');
        expect(listRules(db, { status: 'active' }).find((r) => r.id === rule.id)?.injectedCount).toBe(1);

        // 4. Requeue only 403 quota-deadlocked evals (never touch non-quota timeout failures)
        const now = '2026-12-26T00:00:00.000Z';
        upsertAgentSession(db, {
          sessionId: 'sess-403-dead',
          runtimePlugin: 'codex-cli',
          origin: 'hook_passive',
          projectKey: proj.projectKey,
          cwd: repoDir,
          status: 'completed',
        });
        upsertAgentSession(db, {
          sessionId: 'sess-timeout-dead',
          runtimePlugin: 'codex-cli',
          origin: 'hook_passive',
          projectKey: proj.projectKey,
          cwd: repoDir,
          status: 'completed',
        });
        const e1 = Number(
          db
            .prepare(
              `INSERT INTO session_eval (session_id, eval_epoch, project_key, harness, task_kind, end_reason, difficulty_tier, evaluated_at)
               VALUES ('sess-403-dead', 'ep1', ?, 'codex', 'coding', 'manual', 'L3', ?)`,
            )
            .run(proj.projectKey, now).lastInsertRowid,
        );
        const e2 = Number(
          db
            .prepare(
              `INSERT INTO session_eval (session_id, eval_epoch, project_key, harness, task_kind, end_reason, difficulty_tier, evaluated_at)
               VALUES ('sess-timeout-dead', 'ep1', ?, 'codex', 'coding', 'manual', 'L3', ?)`,
            )
            .run(proj.projectKey, now).lastInsertRowid,
        );
        recordAutomationStep(db, {
          stage: 'guard',
          module: 'session_eval',
          action: 'judge_failed',
          targetKind: 'agent_session',
          targetId: 'sess-403-dead',
          title: '403 quota',
          reason: 'HTTP 403 aigw_group_daily_quota_exceeded',
          status: 'warning',
        });
        recordAutomationStep(db, {
          stage: 'dispatch',
          module: 'session_eval',
          action: 'eval_judge_dispatched',
          targetKind: 'session_eval',
          targetId: `eval:${e1}`,
          title: 'Exhausted',
          status: 'failed',
        });
        recordAutomationStep(db, {
          stage: 'guard',
          module: 'session_eval',
          action: 'judge_failed',
          targetKind: 'agent_session',
          targetId: 'sess-timeout-dead',
          title: 'Timeout',
          reason: 'socket hang up timeout',
          status: 'warning',
        });
        recordAutomationStep(db, {
          stage: 'dispatch',
          module: 'session_eval',
          action: 'eval_judge_dispatched',
          targetKind: 'session_eval',
          targetId: `eval:${e2}`,
          title: 'Exhausted',
          status: 'failed',
        });

        // While upstream quota is still tripped, self-heal MUST NOT unfreeze 403-deadlocked evals
        tripStoredUpstreamQuotaCooldown(db, {
          baseUrl: 'https://aigw.example.com/v1',
          model: 'deepseek-flash',
          untilIso: new Date(Date.now() + 3600_000).toISOString(),
          reason: '403 aigw_group_daily_quota_exceeded',
        });
        const whileTripped = await runSelfHealPatrol(db, { trigger: 'manual' });
        expect(whileTripped.issues.some((i) => i.code === 'quota_failed_evals_requeued')).toBe(false);
        expect(requeueQuotaFailedEvalDispatches(db, true).eligibleEvalIds).toEqual([e1]);

        // Once quota recovers, runSelfHealPatrol automatically releases e1 (never touching timeout e2)
        clearUpstreamQuotaCooldowns(db);
        const afterRecovery = await runSelfHealPatrol(db, { trigger: 'manual' });
        const reqIssue = afterRecovery.issues.find((i) => i.code === 'quota_failed_evals_requeued');
        expect(reqIssue?.fixedCount).toBe(1);
        expect(requeueQuotaFailedEvalDispatches(db, true).eligibleEvalIds).toEqual([]);
      } finally {
        db.close();
      }
    });
  }
});
