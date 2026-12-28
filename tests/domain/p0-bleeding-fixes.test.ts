import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  openDb,
  openHistoryDb,
  readMeta,
  rebuildAllDocChunkFts,
  type SqliteDriverKind,
} from '../../src/db/index.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import {
  createAiTransport,
  resetUpstreamQuotaCooldownsForTest,
  UpstreamQuotaExceededError,
} from '../../src/domain/aiProvider.js';
import {
  clearUpstreamQuotaCooldowns,
  createDatabaseTelemetrySink,
  isUpstreamQuotaTripped,
  setDailyTokenLimit,
} from '../../src/domain/automationAudit.js';
import { evolveBoardIntelligence } from '../../src/domain/boardIntelligence.js';
import { reconcileEscalationVerdicts } from '../../src/domain/evalEscalation.js';
import { distillExperienceBatch } from '../../src/domain/experienceDistill.js';
import { ingestInboxBatch } from '../../src/domain/inbox.js';
import { defaultEvalConfig } from '../../src/domain/installation.js';
import { createItem, findItem, updateItem } from '../../src/domain/items.js';
import { resolveTrustedExecutable } from '../../src/domain/projects.js';
import { createRule } from '../../src/domain/rules.js';
import { rebuildItemFtsIndex, runSelfHealPatrol } from '../../src/domain/selfHeal.js';
import { geminiAntigravityHistoryAdapter } from '../../src/history/adapters/geminiAntigravity.js';
import { syncHistoryIncremental } from '../../src/history/indexer.js';
import { searchHistory } from '../../src/history/query.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

describe('P0 Bleeding Fixes: Quota Breaker, Diff Gates, Self-Heal FTS, Antigravity Adapter & Trusted Exec', () => {
  let tempDir = '';
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-p0-'));
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent');
    resetUpstreamQuotaCooldownsForTest();
  });

  afterEach(() => {
    resetUpstreamQuotaCooldownsForTest();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('defaults eval autoEscalateMustFix to opt-in false', () => {
    expect(defaultEvalConfig().autoEscalateMustFix).toBe(false);
  });

  it('resolves relative trusted executables against executedCwd instead of process.cwd()', () => {
    const repoDir = join(tempDir, 'android-repo');
    mkdirSync(repoDir, { recursive: true });
    const wrapper = join(repoDir, 'gradlew');
    writeFileSync(wrapper, '#!/bin/sh\necho ok\n', 'utf8');
    chmodSync(wrapper, 0o755);

    const ok = resolveTrustedExecutable('./gradlew', repoDir);
    expect(ok.isExplicitPath).toBe(true);
    expect(ok.missing).toBe(false);
    expect(ok.resolvedPath).toBe(wrapper);

    const missing = resolveTrustedExecutable('./gradlew', join(tempDir, 'empty-dir'));
    expect(missing.isExplicitPath).toBe(true);
    expect(missing.missing).toBe(true);

    const bare = resolveTrustedExecutable('flutter', repoDir);
    expect(bare.isExplicitPath).toBe(false);
    expect(bare.missing).toBe(false);
    expect(bare.resolvedPath).toBe('flutter');
  });

  for (const driver of DRIVERS) {
    it(`trips persistent upstream quota cooldown on HTTP 403 quota_exceeded and short-circuits with 0 HTTP calls (${driver})`, async () => {
      const db = openDb(join(tempDir, `quota-${driver.replace(':', '-')}.db`), { driver });
      try {
        const sink = createDatabaseTelemetrySink(db);
        let httpCalls = 0;
        const fakeFetch: typeof fetch = async () => {
          httpCalls += 1;
          return new Response(
            JSON.stringify({
              error: {
                code: 'aigw_group_daily_quota_exceeded',
                message: 'Daily quota for model group exceeded',
              },
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        };

        const transport = createAiTransport({
          baseUrl: 'https://aigw.example.test/v1',
          model: 'deepseek-flash',
          fetchImpl: fakeFetch,
          telemetry: { source: 'navmark_brain', feature: 'session_eval', sink },
        });

        await expect(
          transport({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
        ).rejects.toBeInstanceOf(UpstreamQuotaExceededError);
        expect(httpCalls).toBe(1);
        expect(isUpstreamQuotaTripped(db, { baseUrl: 'https://aigw.example.test/v1', model: 'deepseek-flash' })).toBe(true);

        // Clear in-process cache to prove SQLite persistence also blocks 2nd call with 0 HTTP traffic
        resetUpstreamQuotaCooldownsForTest();
        await expect(
          transport({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi again' }] }),
        ).rejects.toBeInstanceOf(UpstreamQuotaExceededError);
        expect(httpCalls).toBe(1);

        clearUpstreamQuotaCooldowns(db);
        expect(isUpstreamQuotaTripped(db)).toBe(false);
      } finally {
        db.close();
      }
    });

    it(`reserves 20% daily brain budget for inbox_triage over low-priority background patrols (${driver})`, () => {
      const db = openDb(join(tempDir, `reserve-${driver.replace(':', '-')}.db`), { driver });
      try {
        setDailyTokenLimit(db, 1000);
        const sink = createDatabaseTelemetrySink(db);
        sink.record({
          source: 'navmark_brain',
          feature: 'board_lifecycle',
          model: 'deepseek-flash',
          promptTokens: 600,
          completionTokens: 210,
          cachedTokens: 0,
          totalTokens: 810,
          estimated: false,
          latencyMs: 100,
          status: 'ok',
          errorText: null,
          runId: null,
          stepId: null,
          targetRef: null,
        });

        expect(sink.checkBudget?.('board_lifecycle', 'navmark_brain').allowed).toBe(false);
        expect(sink.checkBudget?.('experience_distill', 'navmark_brain').allowed).toBe(false);
        expect(sink.checkBudget?.('knowledge_topic', 'navmark_brain').allowed).toBe(false);
        // Foreground/high-priority inbox_triage still has the 20% reserve
        expect(sink.checkBudget?.('inbox_triage', 'navmark_brain').allowed).toBe(true);
      } finally {
        db.close();
      }
    });

    it(`ignores raw chitchat inbox signals in board_lifecycle poll digest and skips redundant LLM runs (${driver})`, async () => {
      const db = openDb(join(tempDir, `board-diff-${driver.replace(':', '-')}.db`), { driver });
      try {
        createItem(db, {
          kind: 'bug',
          title: 'Fix audio reconnect race',
          status: 'developing',
          actor: 'human',
        });

        let llmCalls = 0;
        const transport = async () => {
          llmCalls += 1;
          return { text: '{"transitions":[]}', model: 'test-model' };
        };

        await evolveBoardIntelligence(db, {
          triggerSource: 'poll',
          gitSignals: [],
          transport,
        });
        expect(llmCalls).toBe(1);

        // Inject pure chitchat signal unrelated to open items or release cues
        ingestInboxBatch(db, 'popo', {
          events: [],
          signals: [
            {
              signalId: 'sig-chat-1',
              channelId: 'group-1',
              channelType: 'group_chat',
              channelName: 'daily',
              sender: 'alice',
              isSelf: false,
              tsMs: Date.now(),
              contentText: '中午吃啥呀哈哈',
            },
          ],
        });

        const second = await evolveBoardIntelligence(db, {
          triggerSource: 'poll',
          gitSignals: [],
          transport,
        });
        expect(llmCalls).toBe(1);
        expect(second.runId).toBe('');

        // Inject a lifecycle-relevant signal mentioning release/merge cue -> triggers re-eval
        ingestInboxBatch(db, 'popo', {
          events: [],
          signals: [
            {
              signalId: 'sig-rel-2',
              channelId: 'group-1',
              channelType: 'group_chat',
              channelName: 'release',
              sender: 'bob',
              isSelf: false,
              tsMs: Date.now() + 1000,
              contentText: 'BUG-0001 已合入主干并提测通过',
            },
          ],
        });

        await evolveBoardIntelligence(db, {
          triggerSource: 'poll',
          gitSignals: [],
          transport,
        });
        expect(llmCalls).toBe(2);
      } finally {
        db.close();
      }
    });

    it(`skips empty experience_distill polls via watermark and rebuilds item_fts cleanly (${driver})`, async () => {
      const db = openDb(join(tempDir, `exp-fts-${driver.replace(':', '-')}.db`), { driver });
      try {
        const res = await distillExperienceBatch(db, { triggerSource: 'poll' });
        expect(res.runId).toBe('');

        createItem(db, { kind: 'bug', title: 'Alpha crash on resume', status: 'developing', actor: 'human' });
        createItem(db, { kind: 'requirement', title: 'Beta streaming audio', status: 'developing', actor: 'human' });
        // Simulate FTS drift & verify rebuild + selfHeal
        db.prepare('DELETE FROM item_fts').run();
        const report = await runSelfHealPatrol(db, { trigger: 'manual', dryRun: false });
        expect(report.issues.some((i) => i.code === 'item_fts_drift' && i.action === 'auto_fixed')).toBe(true);
        const ftsRows = db.prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM item_fts').get()?.cnt;
        expect(ftsRows).toBe(2);

        expect(rebuildItemFtsIndex(db)).toBe(2);
      } finally {
        db.close();
      }
    });

    it(`parses real Antigravity USER_INPUT / PLANNER_RESPONSE transcripts including Kettu brain dir (${driver})`, async () => {
      const fakeHome = join(tempDir, `ag-home-${driver.replace(':', '-')}`);
      const kettuLogsDir = join(
        fakeHome,
        '.kettu',
        'agents',
        'antigravity~only',
        '.gemini',
        'antigravity-cli',
        'brain',
        'conv-real-001',
        '.system_generated',
        'logs',
      );
      mkdirSync(kettuLogsDir, { recursive: true });
      const transcriptPath = join(kettuLogsDir, 'transcript_full.jsonl');
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-27T08:00:00Z',
            content:
              '<USER_REQUEST>\n排查 splash 闪屏广告冷启动曝光率下降原因\nWorking directory: /Users/dev/course-android\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-27T08:00:05Z',
            model: 'gemini-4-neon-xhigh',
            tool_calls: [
              {
                name: 'run_command',
                args: { CommandLine: './gradlew testDebugUnitTest', Cwd: '/Users/dev/course-android' },
              },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-12-27T08:00:08Z',
            content: 'raw tool stdout noise',
          }),
          JSON.stringify({
            step_index: 3,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-27T08:00:12Z',
            model: 'gemini-4-neon-xhigh',
            content: '已定位到冷启动缓存命中路径存在过期时间校验偏移，并补了单测。',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const discovered = await geminiAntigravityHistoryAdapter.discoverFiles(fakeHome);
      expect(discovered).toContain(transcriptPath);

      const db = openDb(join(tempDir, `ag-main-${driver.replace(':', '-')}.db`), { driver });
      const hdb = openHistoryDb(join(tempDir, `ag-hist-${driver.replace(':', '-')}.db`), { driver });
      try {
        const stats = await syncHistoryIncremental(db, hdb, { homeDir: fakeHome });
        expect(stats.sessionsIndexed).toBeGreaterThanOrEqual(1);

        const sess = hdb
          .prepare<{ title: string; cwd: string | null; message_count: number; command_count: number }>(
            "SELECT title, cwd, message_count, command_count FROM history_session WHERE harness = 'gemini-antigravity' AND session_id = 'conv-real-001'",
          )
          .get();
        expect(sess).toBeTruthy();
        expect(sess!.title).toContain('排查 splash 闪屏广告冷启动曝光率下降原因');
        expect(sess!.cwd).toBe('/Users/dev/course-android');
        expect(sess!.message_count).toBe(2);
        expect(sess!.command_count).toBe(1);

        const searchRes = await searchHistory(db, hdb, { query: '闪屏广告', autoSync: false });
        expect(searchRes.hits.length).toBeGreaterThanOrEqual(1);
        expect(searchRes.hits[0]!.session.id).toBe('conv-real-001');
      } finally {
        hdb.close();
        db.close();
      }
    });

    it(`does not misclassify negated false-positive phrases as false positives (${driver})`, () => {
      const db = openDb(join(tempDir, `neg-fp-${driver.replace(':', '-')}.db`), { driver });
      try {
        const realBug = createItem(db, {
          kind: 'bug',
          title: 'Real null deref escalated from review',
          status: 'developing',
          actor: 'ai',
        }).item;
        const fpBug = createItem(db, {
          kind: 'bug',
          title: 'Genuine false positive escalated from review',
          status: 'developing',
          actor: 'ai',
        }).item;

        const now = '2026-12-28T08:00:00.000Z';
        upsertAgentSession(db, {
          sessionId: 'sess-verify-real',
          sessionRole: 'main',
          runtimePlugin: 'codex-cli',
          origin: 'navmark_auto',
          cwd: '/tmp/repo',
          status: 'completed',
          metadata: {
            evalEscalation: 1,
            evalEscalationItemId: realBug.id,
            evalEscalationSourceEvalId: 101,
          },
        });
        updateItem(
          db,
          realBug.id,
          {
            latestProgress:
              '经核查，该问题不属于误报，确为真实缺陷。本轮仅做验证，未修改任何代码。',
          },
          { actor: 'ai', source: 'test' },
        );

        upsertAgentSession(db, {
          sessionId: 'sess-verify-fp',
          sessionRole: 'main',
          runtimePlugin: 'codex-cli',
          origin: 'navmark_auto',
          cwd: '/tmp/repo',
          status: 'completed',
          metadata: {
            evalEscalation: 1,
            evalEscalationItemId: fpBug.id,
            evalEscalationSourceEvalId: 102,
          },
        });
        updateItem(
          db,
          fpBug.id,
          {
            latestProgress: '经核查，确认为评委漏看上下文导致的误报，未修改任何代码。',
          },
          { actor: 'ai', source: 'test' },
        );

        const res = reconcileEscalationVerdicts(db, { now: new Date(now) });
        expect(res.falsePositives).toBe(1);
        expect(findItem(db, realBug.id)?.status).toBe('developing');
        expect(findItem(db, fpBug.id)?.status).toBe('released');
      } finally {
        db.close();
      }
    });

    it(`does not latch experience_distill watermark when candidate review fails (${driver})`, async () => {
      const db = openDb(join(tempDir, `distill-latch-${driver.replace(':', '-')}.db`), { driver });
      try {
        createRule(db, {
          title: 'Candidate rule waiting for review',
          cue: 'AudioQueueRenderer',
          cueGlobs: ['AudioQueueRenderer'],
          mechanism: 'Renderer race on pause',
          action: 'Guard pause callback against stale session',
          status: 'candidate',
          actor: 'ai',
        });

        let calls = 0;
        const failingTransport = async () => {
          calls += 1;
          throw new Error('returned non-JSON output');
        };
        const first = await distillExperienceBatch(db, {
          triggerSource: 'poll',
          transport: failingTransport,
        });
        expect(first.failed).toBeGreaterThanOrEqual(1);
        expect(readMeta(db, 'experience_distill_last_digest')).toBeNull();

        // Next poll MUST retry instead of latching on the failed digest
        const succeedingTransport = async () => {
          calls += 1;
          return {
            text: JSON.stringify({
              decisions: [{ id: 1, decision: 'activate', reason: 'clear concrete rule' }],
            }),
            model: 'test-model',
          };
        };
        const second = await distillExperienceBatch(db, {
          triggerSource: 'poll',
          transport: succeedingTransport,
        });
        expect(second.runId).not.toBe('');
        expect(calls).toBeGreaterThanOrEqual(2);
      } finally {
        db.close();
      }
    });

    it(`recovers corrupted doc_chunk_fts shadow tables via DROP+CREATE fallback (${driver})`, () => {
      const dbFile = join(tempDir, `doc-fts-corrupt-${driver.replace(':', '-')}.db`);
      let db = openDb(dbFile, { driver });
      try {
        const now = '2026-12-28T08:00:00.000Z';
        const srcId = Number(
          db
            .prepare(
              `INSERT INTO source (kind, path, content_digest, observed_at)
               VALUES ('doc', 'docs/guide.md', 'hash-1', ?)`,
            )
            .run(now).lastInsertRowid,
        );
        db.prepare(
          `INSERT INTO doc_chunk (source_id, ordinal, heading, body, char_count, created_at)
           VALUES (?, 0, 'FTS Recovery', 'Verify corrupted FTS5 rebuild fallback works cleanly', 52, ?)`,
        ).run(srcId, now);
        expect(rebuildAllDocChunkFts(db)).toBe(1);

        // Corrupt an actual FTS5 shadow data block (via node:sqlite where DEFENSIVE mode is off)
        db.close();
        const corrupter = openDb(dbFile, { driver: 'node:sqlite' });
        try {
          corrupter
            .prepare(`UPDATE doc_chunk_fts_data SET block = X'deadbeefcafebabe' WHERE id > 1`)
            .run();
        } finally {
          corrupter.close();
        }

        db = openDb(dbFile, { driver });
        const beforeQc = db
          .prepare<{ quick_check: string }>('PRAGMA quick_check')
          .all()
          .map((r) => r.quick_check);
        expect(beforeQc.some((m) => /fts5:/i.test(m))).toBe(true);

        const rebuilt = rebuildAllDocChunkFts(db);
        expect(rebuilt).toBe(1);
        const qc = db.prepare<{ quick_check: string }>('PRAGMA quick_check').all();
        expect(qc.map((r) => r.quick_check)).toEqual(['ok']);
        expect(
          db.prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM doc_chunk_fts').get()?.cnt,
        ).toBe(1);
        expect(
          db
            .prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM doc_chunk_fts_trigram')
            .get()?.cnt,
        ).toBe(1);
      } finally {
        db.close();
      }
    });
  }
});
