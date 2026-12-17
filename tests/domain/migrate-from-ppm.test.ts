import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli/main.js';
import { openSqliteDatabase } from '../../src/db/driver.js';
import { openDb, readMeta, readPluginKv } from '../../src/db/index.js';
import { migrateFromPpm } from '../../src/domain/migrateFromPpm.js';

function createCapturedIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
    },
    stdoutText: () => out.join('\n'),
    stderrText: () => err.join('\n'),
  };
}

describe('Hardened Read-Only migrateFromPpm Engine', () => {
  let rootTmp = '';
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    rootTmp = mkdtempSync(join(tmpdir(), 'navmark-migrate-hardened-'));
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(rootTmp, 'default-navmark');
    process.env.NAVMARK_AGENT_HOME = join(rootTmp, 'agent-home');
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (rootTmp && existsSync(rootTmp)) {
      // Restore write perms on any read-only dirs created for snapshot fallback testing
      const roDir = join(rootTmp, 'ro-db-dir');
      if (existsSync(roDir)) {
        try {
          chmodSync(roDir, 0o700);
        } catch {
          // ignore
        }
      }
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it('resolves external config.dbPath over 0-byte data/ppm.db, reads active WAL safely, migrates config/KV/live.db/run-context, and preserves existing plugins', async () => {
    const sourceHome = join(rootTmp, 'legacy-home');
    const sourceDataDir = join(sourceHome, 'data');
    const sourceMsgDir = join(sourceDataDir, 'messages');
    const externalRepoData = join(rootTmp, 'external-repo-data');
    const realLegacyDbPath = join(externalRepoData, 'ppm.db');
    const emptyStubDbPath = join(sourceDataDir, 'ppm.db');
    const sourceRunCtxDir = join(sourceHome, 'run-context', 'acme-core-1234');
    const targetHome = join(rootTmp, 'target-navmark');
    const targetDbPath = join(targetHome, 'data', 'navmark.db');

    mkdirSync(sourceMsgDir, { recursive: true });
    mkdirSync(externalRepoData, { recursive: true });
    mkdirSync(sourceRunCtxDir, { recursive: true });
    mkdirSync(targetHome, { recursive: true });

    // 0-byte decoy ppm.db inside dataDir while config.dbPath points to the real DB
    writeFileSync(emptyStubDbPath, '');
    writeFileSync(join(sourceMsgDir, 'solution-cutover-ms'), '1795000000123\n', 'utf8');
    writeFileSync(join(sourceRunCtxDir, 'TASK.md'), '# Snapshot Task\n', 'utf8');
    symlinkSync('acme-core-1234', join(sourceHome, 'run-context', 'session-abc-1'));

    // Legacy config.json with external dbPath, dataDir, projectRoots, ai, schedule
    writeFileSync(
      join(sourceHome, 'config.json'),
      JSON.stringify(
        {
          version: 1,
          dataDir: sourceDataDir,
          dbPath: realLegacyDbPath,
          scanMode: 'local',
          projectRoots: [join(rootTmp, 'repos-a'), join(rootTmp, 'repos-b')],
          ai: {
            mode: 'openai-compatible',
            baseUrl: 'https://llm.example.org/v1',
            model: 'acme-fast-model',
            tokenFile: join(sourceHome, 'ai-token'),
          },
          schedule: {
            enabled: true,
            time: '04:15',
            timezone: 'Asia/Shanghai',
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    // Pre-existing target config.json with a registered plugin that MUST be preserved!
    writeFileSync(
      join(targetHome, 'config.json'),
      JSON.stringify(
        {
          version: 1,
          locale: 'zh-CN',
          plugins: [
            {
              package: '/tmp/custom-ext-plugin',
              options: { shadowMode: true },
            },
          ],
          defaultRuntime: 'acme-runtime',
        },
        null,
        2,
      ),
      'utf8',
    );

    // Create active WAL legacy ppm.db AND keep a live writer connection open during migration!
    const nowIso = '2026-12-16T10:00:00.000Z';
    const liveWriterDb = openSqliteDatabase(realLegacyDbPath, { enableWal: true });
    liveWriterDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE project (
        id INTEGER PRIMARY KEY,
        project_key TEXT NOT NULL UNIQUE,
        host TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE item (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL,
        external_ticket_key TEXT,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE t3_thread (
        thread_id TEXT PRIMARY KEY,
        parent_thread_id TEXT,
        session_role TEXT NOT NULL,
        origin TEXT NOT NULL,
        project_key TEXT,
        cwd TEXT NOT NULL,
        item_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        settled INTEGER NOT NULL DEFAULT 1,
        run_context_dir TEXT,
        last_synced_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE session_harvest (
        thread_id TEXT PRIMARY KEY,
        item_id TEXT,
        project_key TEXT,
        run_context_dir TEXT,
        harvest_source TEXT NOT NULL,
        human_outcome TEXT NOT NULL,
        distilled_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE message_item_link (
        event_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL
      );
    `);

    liveWriterDb
      .prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
      .run('schema_version', '53');
    liveWriterDb
      .prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
      .run('last_index_at', nowIso);
    liveWriterDb
      .prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
      .run('tracker_comment_cutover_at', '2026-12-14T08:51:23.857Z');
    liveWriterDb
      .prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
      .run('tracker_comment_eval_cache_json', '{"BUG-0001":{"decision":"skipped"}}');

    liveWriterDb
      .prepare(
        `INSERT INTO project (id, project_key, host, owner, repo, display_name, created_at, updated_at)
         VALUES (1, 'github.com/acme/engine', 'github.com', 'acme', 'engine', 'Acme Engine', ?, ?)`,
      )
      .run(nowIso, nowIso);
    liveWriterDb
      .prepare(
        `INSERT INTO item (id, kind, title, description, status, priority, external_ticket_key, version, created_at, updated_at)
         VALUES ('BUG-0001', 'bug', 'WAL migration verification', 'Desc body', 'pending_test', 1, 'ENG-42', 3, ?, ?)`,
      )
      .run(nowIso, nowIso);
    liveWriterDb
      .prepare(
        `INSERT INTO t3_thread (thread_id, session_role, origin, project_key, cwd, item_id, title, status, settled, run_context_dir, last_synced_at, created_at, updated_at)
         VALUES ('sess-1', 'main', 'ppm_manual', 'github.com/acme/engine', '/tmp/engine', 'BUG-0001', 'Fix WAL bug', 'ready', 1, ?, ?, ?, ?)`,
      )
      .run(sourceRunCtxDir, nowIso, nowIso, nowIso);
    liveWriterDb
      .prepare(
        `INSERT INTO session_harvest (thread_id, item_id, project_key, run_context_dir, harvest_source, human_outcome, distilled_digest, created_at, updated_at)
         VALUES ('sess-1', 'BUG-0001', 'github.com/acme/engine', ?, 'mcp_only', 'pending', 'dig-1', ?, ?)`,
      )
      .run(sourceRunCtxDir, nowIso, nowIso);
    liveWriterDb
      .prepare(
        `INSERT INTO message_item_link (event_id, item_id, created_at, created_by)
         VALUES ('ev-live-1', 'BUG-0001', ?, 'web:inbox')`,
      )
      .run(nowIso);

    // Create messages/live.db in WAL mode with realistic schema (`events`, `event_messages`, `messages`, `session_replies`, `source_watermarks`, `event_aliases`)
    const liveDbPath = join(sourceMsgDir, 'live.db');
    const liveMsgDb = openSqliteDatabase(liveDbPath, { enableWal: true });
    const nowMs = Date.now();
    const recentTs = nowMs - 2 * 3_600_000;
    const oldTs = nowMs - 30 * 86_400_000;
    liveMsgDb.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        title TEXT,
        kind TEXT,
        session_id TEXT,
        session_type INTEGER,
        ticket_key TEXT,
        first_ts_ms INTEGER,
        last_ts_ms INTEGER,
        message_count INTEGER,
        status TEXT,
        input_fingerprint TEXT,
        updated_at TEXT,
        handling_status TEXT,
        handling_source TEXT,
        duplicate_item_id TEXT,
        duplicate_reason TEXT
      );
      CREATE TABLE messages (
        msg_id TEXT PRIMARY KEY,
        version INTEGER,
        session_id TEXT,
        session_type INTEGER,
        session_name TEXT,
        sender TEXT,
        sender_name TEXT,
        ts_ms INTEGER,
        content_text TEXT,
        recalled INTEGER DEFAULT 0
      );
      CREATE TABLE event_messages (
        event_id TEXT,
        msg_id TEXT,
        version INTEGER
      );
      CREATE TABLE session_replies (
        session_id TEXT,
        msg_id TEXT,
        ts_ms INTEGER,
        content_text TEXT,
        observed_at TEXT
      );
      CREATE TABLE source_watermarks (
        source_key TEXT PRIMARY KEY,
        watermark_ts_ms INTEGER,
        updated_at TEXT,
        started_ts_ms INTEGER
      );
      CREATE TABLE event_aliases (
        alias_id TEXT PRIMARY KEY,
        event_id TEXT
      );
    `);

    liveMsgDb
      .prepare(
        `INSERT INTO events (id, title, kind, session_id, session_type, ticket_key, first_ts_ms, last_ts_ms, message_count, status, input_fingerprint, updated_at, handling_status, handling_source)
         VALUES ('ev-live-1', 'Mobile crash report', 'bug', 'grp-99', 3, 'ENG-42', ?, ?, 1, 'open', 'fp-real-1', ?, 'processed', 'manual')`,
      )
      .run(recentTs, recentTs, nowIso);
    liveMsgDb
      .prepare(
        `INSERT INTO messages (msg_id, version, session_id, session_type, session_name, sender, sender_name, ts_ms, content_text)
         VALUES ('m-recent-1', 1, 'grp-99', 3, 'Engineering Support', 'alice@example.org', 'Alice', ?, 'ENG-42 crash reproducible on startup')`,
      )
      .run(recentTs);
    liveMsgDb
      .prepare(
        `INSERT INTO messages (msg_id, version, session_id, session_type, session_name, sender, sender_name, ts_ms, content_text)
         VALUES ('m-old-1', 1, 'grp-99', 3, 'Engineering Support', 'bob@example.org', 'Bob', ?, '30 days old message')`,
      )
      .run(oldTs);
    liveMsgDb
      .prepare('INSERT INTO event_messages (event_id, msg_id, version) VALUES (?, ?, 1)')
      .run('ev-live-1', 'm-recent-1');
    liveMsgDb
      .prepare(
        `INSERT INTO session_replies (session_id, msg_id, ts_ms, content_text, observed_at)
         VALUES ('grp-99', 'reply-self-1', ?, 'Fixed and verified in staging', ?)`,
      )
      .run(recentTs + 1000, nowIso);
    liveMsgDb
      .prepare(
        `INSERT INTO source_watermarks (source_key, watermark_ts_ms, updated_at, started_ts_ms)
         VALUES ('inbox:incoming:v1', ?, ?, ?)`,
      )
      .run(recentTs + 2000, nowIso, oldTs);
    liveMsgDb
      .prepare('INSERT INTO event_aliases (alias_id, event_id) VALUES (?, ?)')
      .run('alias-1', 'ev-live-1');

    // Note: intentionally keep liveWriterDb & liveMsgDb OPEN with uncheckpointed WAL frames!
    try {
      // 1. Dry run must not write target DB or modify target config.json
      const dryConfigBefore = readFileSync(join(targetHome, 'config.json'), 'utf8');
      const preview = migrateFromPpm({
        sourceHome,
        targetHome,
        targetDbPath,
        inboxPluginId: 'acme-chat',
        kvPluginId: 'acme-suite',
        runtimePluginId: 'acme-runtime',
        dryRun: true,
      });

      expect(preview.dryRun).toBe(true);
      expect(preview.sourceDbPath).toBe(realLegacyDbPath);
      expect(preview.sourceLiveDbPath).toBe(liveDbPath);
      expect(preview.configMigrated).toBe(true);
      expect(preview.counts.item).toBe(1);
      expect(preview.counts.inbox_event).toBe(1);
      expect(preview.counts.inbox_signal).toBe(2); // recent msg + self reply; 30d old msg excluded!
      expect(preview.counts.inbox_source_cursor).toBe(2); // watermark + solution-cutover-ms
      expect(existsSync(targetDbPath)).toBe(false);
      expect(readFileSync(join(targetHome, 'config.json'), 'utf8')).toBe(dryConfigBefore);

      // 2. Real migration via CLI flags while WAL writers remain open
      const cap = createCapturedIo();
      const exitCode = await runCli(
        [
          'migrate-from-ppm',
          '--source-home',
          sourceHome,
          '--target-home',
          targetHome,
          '--target-db',
          targetDbPath,
          '--inbox-plugin',
          'acme-chat',
          '--kv-plugin',
          'acme-suite',
          '--runtime-plugin',
          'acme-runtime',
          '--json',
        ],
        cap.io,
      );
      expect(exitCode).toBe(0);
      const result = JSON.parse(cap.stdoutText()) as ReturnType<typeof migrateFromPpm>;
      expect(result.foreignKeyViolations).toBe(0);
      expect(result.configMigrated).toBe(true);
      expect(result.runContextCopied).toBe(1);
      expect(result.solutionCutoverMigrated).toBe(true);

      // Verify target config.json migrated fields AND preserved existing plugins
      const targetCfg = JSON.parse(
        readFileSync(join(targetHome, 'config.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(targetCfg.projectRoots).toContain(join(rootTmp, 'repos-a'));
      expect(targetCfg.projectRoots).toContain(join(rootTmp, 'repos-b'));
      expect((targetCfg.ai as Record<string, unknown>).model).toBe('acme-fast-model');
      expect((targetCfg.schedule as Record<string, unknown>).time).toBe('04:15');
      expect(targetCfg.plugins).toEqual([
        { package: '/tmp/custom-ext-plugin', options: { shadowMode: true } },
      ]);
      expect(targetCfg.defaultRuntime).toBe('acme-runtime');

      // Verify run-context copied with 0444 file mode + relative symlink preserved
      const copiedTask = join(targetHome, 'run-context', 'acme-core-1234', 'TASK.md');
      expect(existsSync(copiedTask)).toBe(true);
      expect(statSync(copiedTask).mode & 0o777).toBe(0o444);
      const copiedSym = join(targetHome, 'run-context', 'session-abc-1');
      expect(lstatSync(copiedSym).isSymbolicLink()).toBe(true);
      expect(readlinkSync(copiedSym)).toBe('acme-core-1234');

      // Verify target SQLite contents
      const dst = openDb(targetDbPath, { readonly: true });
      try {
        expect(readMeta(dst, 'last_index_at')).toBe(nowIso);
        expect(readPluginKv<string>(dst, 'acme-suite', 'tracker_comment_cutover_at')).toBe(
          '2026-12-14T08:51:23.857Z',
        );
        expect(
          readPluginKv<Record<string, unknown>>(dst, 'acme-suite', 'tracker_comment_eval_cache_json'),
        ).toEqual({ 'BUG-0001': { decision: 'skipped' } });
        expect(
          readPluginKv<Record<string, string>>(dst, 'acme-suite', 'event_aliases'),
        ).toEqual({ 'alias-1': 'ev-live-1' });
        expect(readPluginKv<string>(dst, 'acme-suite', 'solution_cutover_ms')).toBe(
          '1795000000123',
        );

        const sess = dst
          .prepare<{ runtime_plugin: string; run_context_dir: string }>(
            "SELECT runtime_plugin, run_context_dir FROM agent_session WHERE session_id = 'sess-1'",
          )
          .get();
        expect(sess?.runtime_plugin).toBe('acme-runtime');
        expect(sess?.run_context_dir).toBe(join(targetHome, 'run-context', 'acme-core-1234'));

        const harvest = dst
          .prepare<{ harvest_source: string; run_context_dir: string }>(
            "SELECT harvest_source, run_context_dir FROM session_harvest WHERE session_id = 'sess-1'",
          )
          .get();
        expect(harvest?.harvest_source).toBe('mcp_callback');
        expect(harvest?.run_context_dir).toBe(join(targetHome, 'run-context', 'acme-core-1234'));

        const ev = dst
          .prepare<{
            source_plugin: string;
            channel_name: string;
            sender: string;
            payload_json: string;
            linked_item_id: string | null;
          }>(
            "SELECT source_plugin, channel_name, sender, payload_json, linked_item_id FROM inbox_event WHERE external_event_id = 'ev-live-1'",
          )
          .get();
        expect(ev?.source_plugin).toBe('acme-chat');
        expect(ev?.channel_name).toBe('Engineering Support');
        expect(ev?.sender).toBe('Alice');
        expect(ev?.linked_item_id).toBe('BUG-0001');
        const evPayload = JSON.parse(ev?.payload_json ?? '{}') as {
          messages?: Array<{ content: string }>;
        };
        expect(evPayload.messages?.[0]?.content).toContain('ENG-42 crash reproducible');

        const signals = dst
          .prepare<{ signal_id: string; is_self: number; content_text: string }>(
            'SELECT signal_id, is_self, content_text FROM inbox_signal ORDER BY signal_id ASC',
          )
          .all();
        expect(signals.map((s) => s.signal_id)).toEqual(['m-recent-1', 'reply-self-1']);
        expect(signals[0]?.content_text).toBe('ENG-42 crash reproducible on startup');
        expect(signals[1]?.is_self).toBe(1);
        expect(signals[1]?.content_text).toBe('Fixed and verified in staging');

        const cursors = dst
          .prepare<{ cursor_key: string; cursor_value: string }>(
            "SELECT cursor_key, cursor_value FROM inbox_source_cursor WHERE source_plugin = 'acme-chat' ORDER BY cursor_key ASC",
          )
          .all();
        expect(cursors.map((c) => c.cursor_key)).toEqual([
          'inbox:incoming:v1',
          'solution_cutover_ms',
        ]);
      } finally {
        dst.close();
      }
    } finally {
      liveWriterDb.close();
      liveMsgDb.close();
    }
  });

  it('falls back safely to an isolated temp snapshot when source WAL directory is non-writable', () => {
    const roDir = join(rootTmp, 'ro-db-dir');
    const sourceHome = join(rootTmp, 'ro-home');
    const targetHome = join(rootTmp, 'ro-target');
    mkdirSync(roDir, { recursive: true });
    mkdirSync(sourceHome, { recursive: true });

    const roDbPath = join(roDir, 'ppm.db');
    const initDb = openSqliteDatabase(roDbPath, { enableWal: true });
    initDb.exec(`
      CREATE TABLE item (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO item VALUES ('BUG-0099', 'bug', 'Read-only WAL dir test', 'Body', 'developing', 2, 1, '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
    `);
    initDb.close();

    writeFileSync(
      join(sourceHome, 'config.json'),
      JSON.stringify({ dbPath: roDbPath }),
      'utf8',
    );

    const hashBefore = createHash('sha256').update(readFileSync(roDbPath)).digest('hex');
    // Lock directory read-only so SQLite cannot create/write -shm in source directory
    chmodSync(roDir, 0o555);
    try {
      const res = migrateFromPpm({
        sourceHome,
        targetHome,
      });
      expect(res.counts.item).toBe(1);
      expect(res.foreignKeyViolations).toBe(0);
      const hashAfter = createHash('sha256').update(readFileSync(roDbPath)).digest('hex');
      expect(hashAfter).toBe(hashBefore);
    } finally {
      chmodSync(roDir, 0o700);
    }
  });

  it('excludes merged events, remaps links via multi-hop event_aliases, demotes history baseline rows out of pending, and seeds search:atme watermark', () => {
    const sourceHome = join(rootTmp, 'inbox-fidelity-home');
    const sourceDataDir = join(sourceHome, 'data');
    const sourceMsgDir = join(sourceDataDir, 'messages');
    const targetHome = join(rootTmp, 'inbox-fidelity-target');
    const targetDbPath = join(targetHome, 'data', 'navmark.db');
    mkdirSync(sourceMsgDir, { recursive: true });

    const nowIso = '2026-12-16T12:00:00.000Z';
    const srcDbPath = join(sourceDataDir, 'ppm.db');
    const srcDb = openSqliteDatabase(srcDbPath, { enableWal: true });
    srcDb.exec(`
      CREATE TABLE item (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE message_item_link (
        event_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL
      );
    `);
    srcDb
      .prepare(
        `INSERT INTO item (id, kind, title, description, status, priority, version, created_at, updated_at)
         VALUES ('BUG-0101', 'bug', 'Canonical linked bug', 'Desc', 'developing', 1, 1, ?, ?)`,
      )
      .run(nowIso, nowIso);
    srcDb
      .prepare(
        `INSERT INTO item (id, kind, title, description, status, priority, version, created_at, updated_at)
         VALUES ('BUG-0102', 'bug', 'Secondary linked bug', 'Desc', 'developing', 2, 1, ?, ?)`,
      )
      .run(nowIso, nowIso);
    // Link on a 2-hop merged event (`ev-merged-1 -> ev-merged-2 -> ev-canonical`)
    srcDb
      .prepare(
        `INSERT INTO message_item_link (event_id, item_id, created_at, created_by)
         VALUES ('ev-merged-1', 'BUG-0101', ?, 'web:inbox')`,
      )
      .run(nowIso);
    // Second link on the canonical event itself (both links must survive on canonical!)
    srcDb
      .prepare(
        `INSERT INTO message_item_link (event_id, item_id, created_at, created_by)
         VALUES ('ev-canonical', 'BUG-0102', ?, 'web:inbox')`,
      )
      .run(nowIso);
    // Link on an unmapped merged event (no surviving alias) — must NOT create a merged event or FK violation
    srcDb
      .prepare(
        `INSERT INTO message_item_link (event_id, item_id, created_at, created_by)
         VALUES ('ev-merged-orphan', 'BUG-0101', ?, 'web:inbox')`,
      )
      .run(nowIso);
    srcDb.close();

    const liveDbPath = join(sourceMsgDir, 'live.db');
    const liveDb = openSqliteDatabase(liveDbPath, { enableWal: true });
    const nowMs = Date.now();
    liveDb.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        title TEXT,
        kind TEXT,
        session_id TEXT,
        session_type INTEGER,
        first_ts_ms INTEGER,
        last_ts_ms INTEGER,
        message_count INTEGER,
        status TEXT,
        input_fingerprint TEXT,
        updated_at TEXT,
        handling_status TEXT,
        inbox_origin TEXT,
        handling_updated_at TEXT,
        handling_source TEXT
      );
      CREATE TABLE event_aliases (
        alias_id TEXT PRIMARY KEY,
        event_id TEXT
      );
      CREATE TABLE source_watermarks (
        source_key TEXT PRIMARY KEY,
        watermark_ts_ms INTEGER,
        updated_at TEXT,
        started_ts_ms INTEGER
      );
    `);

    const insEv = liveDb.prepare(
      `INSERT INTO events (
         id, title, kind, session_id, session_type, first_ts_ms, last_ts_ms,
         message_count, status, input_fingerprint, updated_at,
         handling_status, inbox_origin, handling_updated_at, handling_source
       ) VALUES (?, ?, 'bug', 'grp-1', 3, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // 1. Merged rows with handling_status='pending' — MUST be excluded from inbox_event
    insEv.run('ev-merged-1', 'Merged event hop 1', nowMs - 5000, nowMs - 5000, 'merged', 'fp-m1', nowIso, 'pending', 'live', null, 'manual');
    insEv.run('ev-merged-2', 'Merged event hop 2', nowMs - 4000, nowMs - 4000, 'merged', 'fp-m2', nowIso, 'pending', 'live', null, 'manual');
    insEv.run('ev-merged-orphan', 'Merged event without alias', nowMs - 3000, nowMs - 3000, 'merged', 'fp-mo', nowIso, 'pending', 'live', null, 'manual');
    // 2. Canonical surviving event
    insEv.run('ev-canonical', 'Canonical surviving event', nowMs - 2000, nowMs - 2000, 'open', 'fp-can', nowIso, 'processed', 'live', nowIso, 'manual');
    // 3. Pre-cutover historical baseline row (`inbox_origin='history'`, `handling_status='pending'`, `handling_updated_at IS NULL`) -> ignored/history_baseline
    insEv.run('ev-history-base', 'Historical baseline message', nowMs - 9000, nowMs - 9000, 'open', 'fp-hb', nowIso, 'pending', 'history', null, 'manual');
    // 4. Genuine live pending row -> MUST stay pending
    insEv.run('ev-live-pending', 'Real live pending message', nowMs - 1000, nowMs - 1000, 'open', 'fp-lp', nowIso, 'pending', 'live', null, 'manual');
    // 5. Reopened history row (`handling_updated_at IS NOT NULL`) -> MUST stay pending
    insEv.run('ev-history-reopened', 'Reopened historical message', nowMs - 8000, nowMs - 8000, 'open', 'fp-hr', nowIso, 'pending', 'history', nowIso, 'auto_reopen');

    liveDb.prepare('INSERT INTO event_aliases (alias_id, event_id) VALUES (?, ?)').run('ev-merged-1', 'ev-merged-2');
    liveDb.prepare('INSERT INTO event_aliases (alias_id, event_id) VALUES (?, ?)').run('ev-merged-2', 'ev-canonical');
    liveDb
      .prepare('INSERT INTO source_watermarks (source_key, watermark_ts_ms, updated_at, started_ts_ms) VALUES (?, ?, ?, ?)')
      .run('search:atme:-:sample', nowMs - 500, nowIso, nowMs - 50000);
    liveDb
      .prepare('INSERT INTO source_watermarks (source_key, watermark_ts_ms, updated_at, started_ts_ms) VALUES (?, ?, ?, ?)')
      .run('inbox:incoming:server-v1', nowMs - 100, nowIso, nowMs - 50000);
    liveDb.close();

    const res = migrateFromPpm({
      sourceHome,
      targetHome,
      targetDbPath,
      inboxPluginId: 'acme-chat',
      kvPluginId: 'acme-suite',
    });

    expect(res.foreignKeyViolations).toBe(0);
    expect(res.counts.inbox_event).toBe(4); // 3 merged rows excluded!
    expect(res.counts.event_aliases).toBe(2);

    const dst = openDb(targetDbPath, { readonly: true });
    try {
      const allEvents = dst
        .prepare<{
          id: string;
          external_event_id: string;
          handling_status: string;
          handling_source: string | null;
          handling_reason: string | null;
          linked_item_id: string | null;
          payload_json: string;
        }>(
          'SELECT id, external_event_id, handling_status, handling_source, handling_reason, linked_item_id, payload_json FROM inbox_event ORDER BY external_event_id ASC',
        )
        .all();

      const byExt = new Map(allEvents.map((e) => [e.external_event_id, e]));
      expect([...byExt.keys()]).toEqual([
        'ev-canonical',
        'ev-history-base',
        'ev-history-reopened',
        'ev-live-pending',
      ]);

      // Merged rows MUST NOT exist in inbox_event
      expect(byExt.has('ev-merged-1')).toBe(false);
      expect(byExt.has('ev-merged-2')).toBe(false);
      expect(byExt.has('ev-merged-orphan')).toBe(false);

      // History baseline row demoted out of pending with metadata preserved
      const hb = byExt.get('ev-history-base');
      expect(hb?.handling_status).toBe('ignored');
      expect(hb?.handling_source).toBe('history_baseline');
      expect(hb?.handling_reason).toBe('Pre-cutover historical baseline');
      expect(JSON.parse(hb?.payload_json ?? '{}')).toMatchObject({ inboxOrigin: 'history' });

      // Real pending rows stay pending
      expect(byExt.get('ev-live-pending')?.handling_status).toBe('pending');
      expect(byExt.get('ev-history-reopened')?.handling_status).toBe('pending');

      // Multi-hop remapped link + direct link both exist on canonical surviving event
      const links = dst
        .prepare<{ event_id: string; item_id: string }>(
          'SELECT event_id, item_id FROM inbox_event_link ORDER BY item_id ASC',
        )
        .all();
      expect(links).toEqual([
        { event_id: 'evt_legacy_ev-canonical', item_id: 'BUG-0101' },
        { event_id: 'evt_legacy_ev-canonical', item_id: 'BUG-0102' },
      ]);

      // event_aliases still preserved in plugin_kv
      expect(readPluginKv<Record<string, string>>(dst, 'acme-suite', 'event_aliases')).toEqual({
        'ev-merged-1': 'ev-merged-2',
        'ev-merged-2': 'ev-canonical',
      });

      // search:atme:watermark_ts_ms cursor seeded to max watermark
      const seededCursor = dst
        .prepare<{ cursor_value: string }>(
          "SELECT cursor_value FROM inbox_source_cursor WHERE source_plugin = 'acme-chat' AND cursor_key = 'search:atme:watermark_ts_ms'",
        )
        .get();
      expect(seededCursor?.cursor_value).toBe(String(nowMs - 100));
    } finally {
      dst.close();
    }
  });
});
