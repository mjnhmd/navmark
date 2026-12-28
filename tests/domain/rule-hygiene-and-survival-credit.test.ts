import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type SqliteDriverKind } from '../../src/db/index.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import { fastProjectCachePath } from '../../src/domain/installation.js';
import { addProjectLink, createItem } from '../../src/domain/items.js';
import { addProjectByRemote, syncFastProjectCache } from '../../src/domain/projects.js';
import {
  evaluateRuleCueMatch,
  INLINE_CUE_SCORE_THRESHOLD,
  recordRuleInjections,
} from '../../src/domain/ruleAttribution.js';
import {
  createRule,
  extractNarrowTokensFromScope,
  isNoiseCueGlob,
  listRules,
  sanitizeCueGlobs,
} from '../../src/domain/rules.js';
import { healDirtyRuleCues } from '../../src/domain/selfHeal.js';
import {
  backfillMemoryVerdictsOnHighSurvival,
  settleSessionMemoryVerdicts,
} from '../../src/domain/sessionMemoryEval.js';
import { tokenizeSearchText } from '../../src/indexer/chunks.js';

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
          inlineRules: [inScopeRule.id, staleRefRule.id, outOfScopeRule.id],
        });

        const evalRow = db
          .prepare(
            `INSERT INTO session_eval (
               session_id, eval_epoch, project_key, harness, task_kind, end_reason, evaluated_at
             ) VALUES (?, 'epoch-1', ?, 'codex', 'coding', 'manual', ?)`,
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
        expect(credited).toBe(1);

        const refreshed = listRules(db, { status: 'active' });
        expect(refreshed.find((r) => r.id === inScopeRule.id)?.helpedCount).toBe(1);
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
  }
});
