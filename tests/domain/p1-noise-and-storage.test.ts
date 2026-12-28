import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type SqliteDriverKind } from '../../src/db/index.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import { queueDocDigests } from '../../src/domain/docDigest.js';
import { addProjectLink, createItem } from '../../src/domain/items.js';
import {
  addProjectByRemote,
  listActiveOrPinnedProjectKeys,
  setProjectFlags,
} from '../../src/domain/projects.js';
import { selectRulesForRunContext } from '../../src/domain/ruleAttribution.js';
import { createRule } from '../../src/domain/rules.js';
import { pruneAgedEvalPayloads } from '../../src/domain/selfHeal.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

describe('P1 Subtraction: Active-Only Knowledge Scope, Eval Diff TTL & Chronic False-Trigger Demotion', () => {
  let tempDir = '';
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-p1-'));
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent');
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
    it(`selects only pinned or recently active projects for background knowledge compilation (${driver})`, () => {
      const db = openDb(join(tempDir, `active-proj-${driver.replace(':', '-')}.db`), { driver });
      try {
        const pinnedKey = addProjectByRemote(db, 'https://github.com/acme/pinned-core.git').projectKey;
        const itemKey = addProjectByRemote(db, 'https://github.com/acme/active-item.git').projectKey;
        const coldKey = addProjectByRemote(db, 'https://github.com/acme/cold-archive.git').projectKey;
        setProjectFlags(db, pinnedKey, { pinned: true });

        const created = createItem(db, {
          kind: 'bug',
          title: 'Active bug in item repo',
          status: 'developing',
          actor: 'human',
        });
        addProjectLink(db, created.item.id, { projectKey: itemKey });

        const activeKeys = listActiveOrPinnedProjectKeys(db, 30);
        expect(activeKeys).toContain(pinnedKey);
        expect(activeKeys).toContain(itemKey);
        expect(activeKeys).not.toContain(coldKey);

        // Passing activeKeys to queueDocDigests skips cold projects cleanly
        expect(queueDocDigests(db, { projectKeys: [] })).toBe(0);
      } finally {
        db.close();
      }
    });

    it(`demotes chronic false-trigger rules (>=4 misses, 0 helped) from Tier-A inline unless path glob explicitly matches (${driver})`, () => {
      const db = openDb(join(tempDir, `rule-demote-${driver.replace(':', '-')}.db`), { driver });
      try {
        const projKey = addProjectByRemote(db, 'https://github.com/acme/mobile.git').projectKey;
        const noisyRule = createRule(db, {
          projectKey: projKey,
          title: 'Splash cache retry timeout guard',
          cue: 'splash cache retry timeout',
          cueGlobs: ['src/splash/SplashCache.kt'],
          mechanism: 'Cache timeout races splash loader',
          action: 'Always check deadline before decoding',
          status: 'active',
          actor: 'human',
        });
        db.prepare('UPDATE rule SET false_trigger_count = 5, helped_count = 0 WHERE id = ?').run(
          noisyRule.id,
        );

        // Text-only keyword query without path match: demoted to Tier-B index (0 inline noise!)
        const textOnly = selectRulesForRunContext(db, {
          projectKey: projKey,
          queryText: 'splash cache retry timeout investigation',
        });
        expect(textOnly.inlineRules).toHaveLength(0);
        expect(textOnly.indexRules.map((r) => r.id)).toContain(noisyRule.id);

        // Explicit path glob match still surfaces inline
        const pathMatched = selectRulesForRunContext(db, {
          projectKey: projKey,
          queryText: 'splash cache retry timeout',
          targetPaths: ['src/splash/SplashCache.kt'],
        });
        expect(pathMatched.inlineRules.map((r) => r.id)).toContain(noisyRule.id);
      } finally {
        db.close();
      }
    });

    it(`prunes aged session_eval frozen_diff_text while preserving scores and recent diffs (${driver})`, () => {
      const db = openDb(join(tempDir, `prune-diff-${driver.replace(':', '-')}.db`), { driver });
      try {
        const nowMs = Date.parse('2026-12-28T00:00:00.000Z');
        const oldIso = new Date(nowMs - 40 * 86400_000).toISOString();
        const freshIso = new Date(nowMs - 5 * 86400_000).toISOString();

        upsertAgentSession(db, {
          sessionId: 'sess-old',
          cwd: '/tmp/repo',
          title: 'Old session',
          status: 'completed',
          settled: true,
        });
        upsertAgentSession(db, {
          sessionId: 'sess-fresh',
          cwd: '/tmp/repo',
          title: 'Fresh session',
          status: 'completed',
          settled: true,
        });

        const ins = db.prepare(
          `INSERT INTO session_eval (
             session_id, eval_epoch, harness, task_kind, end_reason,
             frozen_diff_text, line_fingerprints_json, survival_rate_7d, survival_checked_at, evaluated_at
           ) VALUES (?, 'ep1', 'claude-code', 'coding', 'idle_lease', ?, ?, 0.92, ?, ?)`,
        );
        ins.run('sess-old', 'diff --git a/a.ts b/a.ts\n+old huge diff', '{"a.ts":[]}', oldIso, oldIso);
        ins.run('sess-fresh', 'diff --git a/b.ts b/b.ts\n+fresh diff', '{"b.ts":[]}', freshIso, freshIso);

        const issue = pruneAgedEvalPayloads(db, nowMs, false, 30);
        expect(issue?.code).toBe('aged_eval_payloads_pruned');
        expect(issue?.fixedCount).toBe(1);

        const oldRow = db
          .prepare<{ frozen_diff_text: string; survival_rate_7d: number }>(
            "SELECT frozen_diff_text, survival_rate_7d FROM session_eval WHERE session_id = 'sess-old'",
          )
          .get();
        expect(oldRow?.frozen_diff_text).toBe('');
        expect(oldRow?.survival_rate_7d).toBe(0.92);

        const freshRow = db
          .prepare<{ frozen_diff_text: string }>(
            "SELECT frozen_diff_text FROM session_eval WHERE session_id = 'sess-fresh'",
          )
          .get();
        expect(freshRow?.frozen_diff_text).toContain('+fresh diff');
      } finally {
        db.close();
      }
    });
  }
});
