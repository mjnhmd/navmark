import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openSqliteDatabase } from '../../src/db/driver.js';
import { migrate, openDb, openHistoryDb, readMeta, type SqliteDriverKind } from '../../src/db/index.js';
import { SCHEMA_VERSION } from '../../src/db/schema.js';
import {
  createTuningNote,
  tripStoredUpstreamQuotaCooldown,
} from '../../src/domain/automationAudit.js';
import { defaultOutboxConfig } from '../../src/domain/installation.js';
import { createItem } from '../../src/domain/items.js';
import {
  ackOutboxMessage,
  ackOutboxUpToCursor,
  dispatchPendingOutbox,
  drainAndDeliverOutbox,
  enqueueOutboxMessage,
  getOutboxUnreadSummary,
  listOutboxMessages,
  listRecentPastMessages,
  OUTBOX_DEFAULT_L2_HOURLY_CAP,
  OUTBOX_L2_MAX_CHARS,
} from '../../src/domain/outbox.js';
import { getItemPlainBrief } from '../../src/domain/plainBrief.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { createRootCause, createRule } from '../../src/domain/rules.js';
import { buildRunContextTree } from '../../src/domain/runContext.js';
import { searchHistory } from '../../src/history/query.js';
import { createApp } from '../../src/server/app.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

describe('P2 Minimal High-Value Upgrades: History Turn Window, Decisions/30% Floor & Outbox L0/L1/L2 Gate', () => {
  let tempDir = '';
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-p2-'));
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
    it(`upgrades legacy v5 database losslessly and idempotently to v6 (${driver})`, () => {
      const dbPath = join(tempDir, `v5-to-v6-${driver.replace(':', '-')}.db`);
      const now = '2026-12-26T00:00:00.000Z';
      const raw = openSqliteDatabase(dbPath, { driver });
      raw.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '5');
        INSERT INTO schema_meta (key, value) VALUES ('doc_fts_v4_backfilled', '1');
        CREATE TABLE item (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 2, version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE item_plain_brief (
          item_id TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
          source_digest TEXT NOT NULL, situation TEXT NOT NULL DEFAULT '',
          symptom TEXT NOT NULL DEFAULT '', cause TEXT NOT NULL DEFAULT '',
          fix TEXT NOT NULL DEFAULT '', key_facts_json TEXT NOT NULL DEFAULT '[]',
          source TEXT NOT NULL DEFAULT 'fallback', model TEXT, generated_at TEXT NOT NULL
        );
        INSERT INTO item VALUES ('BUG-0001','bug','Demo','desc','developing',2,1,'${now}','${now}');
        INSERT INTO item_plain_brief VALUES ('BUG-0001','dig1','sit','sym','cause','fix','[]','fallback',NULL,'${now}');
      `);
      raw.close();

      const db = openDb(dbPath, { driver });
      try {
        expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
        expect(readMeta(db, 'schema_version')).toBe(String(SCHEMA_VERSION));
        const cols = db
          .prepare<{ name: string }>('PRAGMA table_info(item_plain_brief)')
          .all()
          .map((c) => c.name);
        expect(cols).toContain('confirmed_decisions_json');
        expect(cols).toContain('explored_options_json');

        const tables = db
          .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((t) => t.name);
        expect(tables).toContain('outbox_message');
        expect(tables).toContain('outbox_past_message');

        // Strictly idempotent
        migrate(db);
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        db.close();
      }
    });

    it(`returns [ordinal-1, ordinal+1] surrounding turns in history search so immediate vetoes are never missed (${driver})`, async () => {
      const db = openDb(join(tempDir, `hist-win-main-${driver.replace(':', '-')}.db`), { driver });
      const hdb = openHistoryDb(join(tempDir, `hist-win-${driver.replace(':', '-')}.db`), { driver });
      try {
        const ts = '2026-12-27T10:00:00.000Z';
        hdb
          .prepare(
            `INSERT INTO history_session (harness, session_id, title, message_count, command_count, word_count, started_at, updated_at)
             VALUES ('codex', 'sess-veto-1', 'Caching strategy discussion', 3, 0, 40, ?, ?)`,
          )
          .run(ts, ts);

        const insMsg = hdb.prepare(
          `INSERT INTO history_message (harness, session_id, ordinal, role, kind, content_redacted, timestamp)
           VALUES ('codex', 'sess-veto-1', ?, ?, 'message', ?, ?)`,
        );
        const insPorter = hdb.prepare(
          `INSERT INTO history_message_fts (rowid, message_id, harness, session_id, project_key, title_tokens, body_tokens, command_tokens)
           VALUES (?, ?, 'codex', 'sess-veto-1', '', '', ?, '')`,
        );
        const insTrigram = hdb.prepare(
          `INSERT INTO history_message_fts_trigram (rowid, message_id, harness, session_id, project_key, title, body, command)
           VALUES (?, ?, 'codex', 'sess-veto-1', '', '', ?, '')`,
        );

        const turns = [
          { ord: 1, role: 'user', text: 'Should we cache splash payloads in Redis?' },
          { ord: 2, role: 'assistant', text: 'Proposal: store splash_payload_v2 directly in local SQLite cache.' },
          { ord: 3, role: 'user', text: 'No, veto that SQLite cache proposal — keep splash config in memory only.' },
        ];
        for (const t of turns) {
          const info = insMsg.run(t.ord, t.role, t.text, ts);
          const id = Number(info.lastInsertRowid);
          insPorter.run(id, String(id), t.text.toLowerCase());
          insTrigram.run(id, String(id), t.text);
        }

        const res = await searchHistory(db, hdb, {
          query: 'splash_payload_v2',
          contextTurns: 1,
          autoSync: false,
        });
        expect(res.hits).toHaveLength(1);
        const surrounding = res.hits[0]!.surroundingTurns ?? [];
        expect(surrounding.map((t) => t.ordinal)).toEqual([1, 2, 3]);
        expect(surrounding[1]!.isMatch).toBe(true);
        // The critical adjacent veto turn (ordinal 3) is returned right alongside the matched proposal!
        expect(surrounding[2]!.excerpt).toContain('veto that SQLite cache proposal');
      } finally {
        hdb.close();
        db.close();
      }
    });

    it(`separates confirmedDecisions vs exploredOptions in plainBrief and reserves open-questions floor in runContext (${driver})`, async () => {
      const db = openDb(join(tempDir, `decisions-${driver.replace(':', '-')}.db`), { driver });
      try {
        const projKey = addProjectByRemote(db, 'https://github.com/acme/app.git').projectKey;
        const created = createItem(db, {
          kind: 'bug',
          title: 'Fix login redirect loop',
          acceptance: 'Redirect completes in 1 hop with valid session cookie',
          blockedReason: 'Need confirmation on whether legacy OAuth1 clients are still supported',
          status: 'developing',
          actor: 'human',
        });
        createRootCause(db, {
          bugItemId: created.item.id,
          category: 'auth',
          mechanism: 'Expired CSRF nonce loops /login',
          state: 'auto_verified',
          actor: 'human',
        });
        createRootCause(db, {
          bugItemId: created.item.id,
          category: 'cache',
          mechanism: 'Unverified hypothesis: stale CDN cookie header',
          state: 'draft',
          actor: 'ai',
        });
        createTuningNote(db, {
          slug: 'open-oauth-decision',
          category: 'decision_blocker',
          module: 'board',
          priority: 'high',
          title: 'Keep or drop OAuth1 fallback?',
          contextText: 'Legacy mobile build 5.x still hits /oauth1',
          question: 'Can we sunset OAuth1 this sprint?',
        });
        for (let i = 1; i <= 3; i += 1) {
          createRule(db, {
            projectKey: projKey,
            title: `Login redirect csrf rule ${i}`,
            cue: 'login redirect csrf loop auth cookie',
            mechanism: `Repeated auth redirect failure pattern #${i}`,
            action: `Enforce strict CSRF nonce validation check number ${i} on every callback handler`,
            status: 'active',
            actor: 'human',
          });
        }

        const brief = getItemPlainBrief(db, created.item.id);
        expect(brief.confirmedDecisions?.some((d) => d.includes('Redirect completes in 1 hop'))).toBe(true);
        expect(brief.confirmedDecisions?.some((d) => d.includes('Expired CSRF nonce'))).toBe(true);
        expect(brief.exploredOptions?.some((o) => o.includes('legacy OAuth1'))).toBe(true);

        const repoDir = join(tempDir, `repo-${driver.replace(':', '-')}`);
        mkdirSync(repoDir, { recursive: true });
        writeFileSync(join(repoDir, 'README.md'), '# app\n', 'utf8');

        const ctx = await buildRunContextTree(db, {
          itemId: created.item.id,
          projectKey: projKey,
          cwd: repoDir,
          rawPrompt: 'Fix login redirect csrf loop auth cookie',
        });
        expect(ctx.missionPrompt).toContain('Open Questions / Blockers');
        expect(ctx.missionPrompt).toContain('legacy OAuth1');
        expect(ctx.missionPrompt.length).toBeLessThanOrEqual(1400);
      } finally {
        db.close();
      }
    });

    it(`enforces Outbox L0 silent, L2 <=450-char pyramid, Past-Message dedup, pacing & cross-device ack API (${driver})`, async () => {
      const db = openDb(join(tempDir, `outbox-${driver.replace(':', '-')}.db`), { driver });
      try {
        // L0 is immediately suppressed (0 cursor, 0 unread)
        const l0 = enqueueOutboxMessage(db, {
          tier: 'L0',
          category: 'internal',
          title: 'Silent rework retry',
          body: 'Retrying edit stage silently',
        });
        expect(l0.suppressed).toBe(true);
        expect(l0.message.deliveryCursor).toBe(0);

        // L2 enforces <=450-char pyramid truncation & preserves drilldown handle
        const hugeBody = 'Conclusion: PR passed checks. '.repeat(30);
        const l2 = enqueueOutboxMessage(db, {
          dedupKey: 'delivery:BUG-1',
          tier: 'L2',
          category: 'delivery_ready',
          title: 'BUG-1 ready for merge',
          body: hugeBody,
          drilldownRef: 'item:BUG-1',
          topicFingerprint: 'delivery:BUG-1',
        });
        expect(l2.message.body.length).toBeLessThanOrEqual(OUTBOX_L2_MAX_CHARS);
        expect(l2.message.body).toContain('[item:BUG-1]');
        expect(l2.message.deliveryCursor).toBe(1);

        // Idempotent dedupKey returns existing message
        const dup = enqueueOutboxMessage(db, {
          dedupKey: 'delivery:BUG-1',
          tier: 'L2',
          category: 'delivery_ready',
          title: 'BUG-1 ready for merge',
          body: hugeBody,
        });
        expect(dup.deduplicated).toBe(true);
        expect(dup.message.id).toBe(l2.message.id);

        // Dispatch records Past Message -> subsequent identical message (different dedupKey) is suppressed
        const dispatched = dispatchPendingOutbox(db, { maxL2PerHour: 1 });
        expect(dispatched.dispatchedL2).toBe(1);
        expect(listRecentPastMessages(db, { topicFingerprint: 'delivery:BUG-1' })).toHaveLength(1);

        const repeat = enqueueOutboxMessage(db, {
          tier: 'L2',
          category: 'delivery_ready',
          title: 'BUG-1 ready for merge',
          body: hugeBody,
          drilldownRef: 'item:BUG-1',
          topicFingerprint: 'delivery:BUG-1',
        });
        expect(repeat.suppressed).toBe(true);
        expect(repeat.message.suppressedReason).toBe('duplicate_past_message');

        // Pacing defers non-approval L2 over hourly cap, while approval_request bypasses cap
        enqueueOutboxMessage(db, {
          tier: 'L2',
          category: 'patrol_alert',
          title: 'Non-urgent alert',
          body: 'Should be paced',
        });
        enqueueOutboxMessage(db, {
          tier: 'L2',
          category: 'approval_request',
          title: 'Approve deploy?',
          body: 'Waiting for sign-off',
        });
        const paced = dispatchPendingOutbox(db, { maxL2PerHour: 1 });
        expect(paced.dispatchedL2).toBe(1); // approval_request passed
        expect(paced.deferredByPacingCount).toBe(1); // patrol_alert deferred

        // Cross-device ack cursor clears unread counts
        const beforeSummary = getOutboxUnreadSummary(db);
        expect(beforeSummary.unreadL2).toBeGreaterThanOrEqual(2);
        ackOutboxMessage(db, l2.message.id, { device: 'phone' });
        const ackAll = ackOutboxUpToCursor(db, beforeSummary.latestCursor, { device: 'laptop' });
        expect(ackAll.ackedCount).toBeGreaterThanOrEqual(1);
        expect(getOutboxUnreadSummary(db).unreadL2).toBe(0);

        // HTTP API check
        const app = createApp(db);
        const resp = await app.request('/api/outbox');
        expect(resp.status).toBe(200);
        const json = (await resp.json()) as { messages: unknown[]; summary: { latestCursor: number } };
        expect(json.messages.length).toBe(listOutboxMessages(db).length);
        expect(json.summary.latestCursor).toBe(beforeSummary.latestCursor);
      } finally {
        db.close();
      }
    });

    it(`delivers L2 via safe osascript argv + sinks, skips desktop on L1, and emits L2 once on quota trip (${driver})`, async () => {
      expect(OUTBOX_DEFAULT_L2_HOURLY_CAP).toBe(3);
      expect(defaultOutboxConfig()).toEqual({ desktopNotify: true, maxL2PerHour: 3 });

      const db = openDb(join(tempDir, `outbox-deliver-${driver.replace(':', '-')}.db`), { driver });
      try {
        // Upstream quota trip enqueues exactly one L2 alert per model/day
        const untilIso = new Date(Date.now() + 3600_000).toISOString();
        tripStoredUpstreamQuotaCooldown(db, {
          baseUrl: 'https://aigw.example.com/v1',
          model: 'deepseek-flash',
          untilIso,
          reason: '403 aigw_group_daily_quota_exceeded',
        });
        tripStoredUpstreamQuotaCooldown(db, {
          baseUrl: 'https://aigw.example.com/v1',
          model: 'deepseek-flash',
          untilIso,
          reason: '403 aigw_group_daily_quota_exceeded',
        });
        const quotaMsgs = listOutboxMessages(db, { tier: 'L2' });
        expect(quotaMsgs).toHaveLength(1);
        expect(quotaMsgs[0]!.drilldownRef).toBe('system');

        // Also enqueue an L1 update (must NOT trigger desktop notification)
        const createdItem = createItem(db, { kind: 'bug', title: 'Sample completed bug' });
        enqueueOutboxMessage(db, {
          dedupKey: 'delivery:l1-test',
          tier: 'L1',
          category: 'delivery_ready',
          title: `${createdItem.item.id} completed`,
          body: 'All checks green',
          itemId: createdItem.item.id,
        });

        const osascriptCalls: Array<{ file: string; args: readonly string[] }> = [];
        const sinkCalls: string[] = [];
        const res = await drainAndDeliverOutbox(db, {
          platform: 'darwin',
          desktopNotify: true,
          execFileImpl: async (file, args) => {
            osascriptCalls.push({ file, args });
            return { stdout: '', stderr: '' };
          },
          deliverToSinks: async (msg) => {
            if (msg.tier === 'L2') {
              sinkCalls.push(msg.id);
              return 1;
            }
            return 0;
          },
        });

        expect(res.dispatchedL2).toBe(1);
        expect(res.dispatchedL1).toBe(1);
        expect(res.desktopDeliveredCount).toBe(1);
        expect(res.sinkDeliveredCount).toBe(1);
        expect(res.errors).toEqual([]);
        expect(osascriptCalls).toHaveLength(1);
        expect(osascriptCalls[0]!.file).toBe('osascript');
        expect(osascriptCalls[0]!.args[0]).toBe('-e');
        expect(osascriptCalls[0]!.args[2]).toBe('NavMark');
        expect(osascriptCalls[0]!.args[3]).toContain('deepseek-flash');
        expect(sinkCalls).toEqual([quotaMsgs[0]!.id]);

        // Re-running drain does NOT re-deliver already dispatched alerts
        const second = await drainAndDeliverOutbox(db, {
          platform: 'darwin',
          desktopNotify: true,
          execFileImpl: async (file, args) => {
            osascriptCalls.push({ file, args });
            return { stdout: '', stderr: '' };
          },
          deliverToSinks: async (msg) => {
            sinkCalls.push(msg.id);
            return 1;
          },
        });
        expect(second.dispatchedCount).toBe(0);
        expect(second.desktopDeliveredCount).toBe(0);
        expect(osascriptCalls).toHaveLength(1);
        expect(sinkCalls).toHaveLength(1);
      } finally {
        db.close();
      }
    });

    it(`prevents paced L2 backlog from starving approval_request or L1, and keeps pending L2 intact on L1-scoped ack (${driver})`, () => {
      const db = openDb(join(tempDir, `outbox-starve-${driver.replace(':', '-')}.db`), { driver });
      try {
        // Exhaust hourly L2 cap of 3
        for (let i = 0; i < 3; i += 1) {
          enqueueOutboxMessage(db, {
            dedupKey: `seed-l2-${i}`,
            tier: 'L2',
            category: 'patrol_alert',
            title: `Seed alert ${i}`,
            body: `Seed body ${i}`,
          });
        }
        const seeded = dispatchPendingOutbox(db, { maxL2PerHour: 3, limit: 30 });
        expect(seeded.dispatchedL2).toBe(3);

        // Flood 30 non-approval L2 rows, then enqueue 1 exempt approval_request + 1 L1 update
        for (let i = 0; i < 30; i += 1) {
          enqueueOutboxMessage(db, {
            dedupKey: `flood-l2-${i}`,
            tier: 'L2',
            category: 'patrol_alert',
            title: `Flood alert ${i}`,
            body: `Flood body ${i}`,
          });
        }
        const approval = enqueueOutboxMessage(db, {
          dedupKey: 'urgent-approval',
          tier: 'L2',
          category: 'approval_request',
          title: 'Urgent sign-off',
          body: 'Approve release cutover',
        });
        const l1 = enqueueOutboxMessage(db, {
          dedupKey: 'quiet-l1',
          tier: 'L1',
          category: 'delivery_ready',
          title: 'Background delivery ready',
          body: 'Checks passed',
        });

        // L1-scoped cursor ack MUST NOT swallow pending L2 rows
        const l1AckCheck = enqueueOutboxMessage(db, {
          dedupKey: 'quiet-l1-read',
          tier: 'L1',
          category: 'progress_card',
          title: 'Proposal pending',
          body: 'Review board proposal',
        });
        const l1Ack = ackOutboxUpToCursor(db, l1AckCheck.message.deliveryCursor, {
          tier: 'L1',
          device: 'web',
        });
        expect(l1Ack.ackedCount).toBe(2); // both L1 rows acked

        // Re-enqueue a fresh L1 to verify anti-starvation dispatch alongside approval_request
        const freshL1 = enqueueOutboxMessage(db, {
          dedupKey: 'fresh-l1',
          tier: 'L1',
          category: 'delivery_ready',
          title: 'Fresh L1 update',
          body: 'Should not be starved by 30 paced L2 rows',
        });

        const drained = dispatchPendingOutbox(db, { maxL2PerHour: 3, limit: 30 });
        expect(drained.dispatchedL2).toBe(1);
        expect(drained.dispatchedL1).toBe(1);
        expect(drained.deferredByPacingCount).toBe(29);
        expect((drained.dispatchedMessages ?? []).map((m) => m.id)).toEqual([
          approval.message.id,
          freshL1.message.id,
        ]);
        expect(l1.message.id).toBeTruthy();
      } finally {
        db.close();
      }
    });
  }
});
