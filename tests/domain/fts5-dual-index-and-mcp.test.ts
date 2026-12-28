import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  openDb,
  openHistoryDb,
  PROJECT_ROOT,
  readMeta,
} from '../../src/db/index.js';
import { openSqliteDatabase } from '../../src/db/driver.js';
import { HISTORY_SCHEMA_VERSION, SCHEMA_VERSION } from '../../src/db/schema.js';
import { replaceSourceChunks, searchKnowledge } from '../../src/domain/knowledge.js';
import { migrateFromPpm } from '../../src/domain/migrateFromPpm.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { historyInsight, searchHistory } from '../../src/history/query.js';
import { logHookError } from '../../src/hooks/hookErrorLog.js';
import { tokenizeHistoryForIndex, tokenizeHistoryQuery } from '../../src/indexer/chunks.js';
import {
  NAVMARK_MCP_INSTRUCTIONS,
  NAVMARK_MCP_TOOLS,
  NavmarkMcpServer,
} from '../../src/mcp/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Batch 2: FTS5 dual index (Porter + Trigram + RRF + Fuzzy), PPM migration, and MCP catalog', () => {
  it('supports Porter stemming, Trigram substring, CJK phrases, and Damerau-Levenshtein-1 fuzzy fallback in knowledge search', () => {
    const dir = makeTempDir('navmark-b2-know-');
    const db = openDb(join(dir, 'navmark.db'));
    try {
      expect(readMeta(db, 'schema_version')).toBe(String(SCHEMA_VERSION));
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(5);

      const proj = addProjectByRemote(db, 'github.com/acme/fts-demo');
      const now = new Date().toISOString();

      const insertSource = (path: string, state: 'available' | 'stale' = 'available'): number => {
        const res = db
          .prepare(
            `INSERT INTO source (project_id, kind, path, state, observed_at)
             VALUES (?, 'doc', ?, ?, ?)`,
          )
          .run(proj.id, path, state, now);
        return Number(res.lastInsertRowid);
      };

      const s1 = insertSource('docs/auth/oauth-flow.md');
      replaceSourceChunks(db, {
        sourceId: s1,
        projectId: proj.id,
        path: 'docs/auth/oauth-flow.md',
        body: [
          '# Token Authentication Guide',
          'Clients must authenticate against the OAuth endpoint before issuing RPC calls.',
          'When socket drops occur, inspect ERR_CONN_RESET_TIMEOUT in src/net/retry/backoff.ts.',
        ].join('\n'),
        now,
      });

      const s2 = insertSource('docs/distributed-lock.md');
      replaceSourceChunks(db, {
        sourceId: s2,
        projectId: proj.id,
        path: 'docs/distributed-lock.md',
        body: [
          '# 分布式锁设计',
          '采用租约心跳与 fencing token 防止脑裂写入。',
        ].join('\n'),
        now,
      });

      const s3 = insertSource('docs/stale-auth.md', 'stale');
      replaceSourceChunks(db, {
        sourceId: s3,
        projectId: proj.id,
        path: 'docs/stale-auth.md',
        body: '# Deprecated Authentication\nLegacy authenticate path.',
        now,
      });

      // 1. Porter stemming: "authenticating" matches "authenticate"
      const stemRes = searchKnowledge(db, {
        query: 'authenticating',
        projectKey: proj.projectKey,
      });
      expect(stemRes.hits.length).toBeGreaterThan(0);
      expect(stemRes.hits[0]!.path).toBe('docs/auth/oauth-flow.md');
      expect(stemRes.staleSkipped).toBe(1);

      // 2. Trigram substring: partial error code & file path substring
      const errRes = searchKnowledge(db, {
        query: 'conn_reset_time',
        projectKey: proj.projectKey,
      });
      expect(errRes.hits.length).toBe(1);
      expect(errRes.hits[0]!.path).toBe('docs/auth/oauth-flow.md');

      const pathRes = searchKnowledge(db, {
        query: 'retry/backoff.ts',
        projectKey: proj.projectKey,
      });
      expect(pathRes.hits.length).toBe(1);
      expect(pathRes.hits[0]!.path).toBe('docs/auth/oauth-flow.md');

      // 3. CJK 3+ char phrase via Porter + Trigram
      const cjkRes = searchKnowledge(db, {
        query: '分布式锁',
        projectKey: proj.projectKey,
      });
      expect(cjkRes.hits.length).toBe(1);
      expect(cjkRes.hits[0]!.path).toBe('docs/distributed-lock.md');

      // 4. Damerau-Levenshtein-1 fuzzy fallback on typo ("authentcation" -> "authentication")
      const fuzzyRes = searchKnowledge(db, {
        query: 'authentcation',
        projectKey: proj.projectKey,
      });
      expect(fuzzyRes.hits.length).toBe(1);
      expect(fuzzyRes.hits[0]!.path).toBe('docs/auth/oauth-flow.md');
      expect(fuzzyRes.fuzzyCorrectedQuery?.toLowerCase()).toBe('authentication');
    } finally {
      db.close();
    }
  });

  it('rebuilds doc_chunk_fts and doc_chunk_fts_trigram with exact non-contiguous chunk_id = 42 during migrateFromPpm', () => {
    const dir = makeTempDir('navmark-b2-ppm-');
    const legacyHome = join(dir, 'legacy-ppm');
    const targetHome = join(dir, 'target-navmark');
    mkdirSync(legacyHome, { recursive: true });
    mkdirSync(targetHome, { recursive: true });

    const srcDbPath = join(legacyHome, 'ppm.db');
    const srcDb = openSqliteDatabase(srcDbPath);
    try {
      const now = '2026-12-01T00:00:00.000Z';
      srcDb.exec(`
        CREATE TABLE project (
          id INTEGER PRIMARY KEY,
          project_key TEXT UNIQUE NOT NULL,
          host TEXT NOT NULL,
          owner TEXT NOT NULL,
          repo TEXT NOT NULL,
          display_name TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          trusted_commands_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE source (
          id INTEGER PRIMARY KEY,
          project_id INTEGER,
          kind TEXT NOT NULL,
          path TEXT,
          state TEXT NOT NULL DEFAULT 'available',
          source_version TEXT,
          byte_size INTEGER,
          body_text TEXT,
          observed_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE doc_chunk (
          id INTEGER PRIMARY KEY,
          source_id INTEGER NOT NULL,
          project_id INTEGER,
          ordinal INTEGER NOT NULL,
          heading TEXT NOT NULL,
          body TEXT NOT NULL,
          char_count INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE doc_chunk_fts USING fts5 (
          chunk_id UNINDEXED,
          path_tokens,
          heading_tokens,
          body_tokens
        );
      `);

      srcDb
        .prepare(
          `INSERT INTO project (id, project_key, host, owner, repo, display_name, created_at, updated_at)
           VALUES (1, 'github.com/acme/legacy-repo', 'github.com', 'acme', 'legacy-repo', 'acme/legacy-repo', ?, ?)`,
        )
        .run(now, now);
      srcDb
        .prepare(
          `INSERT INTO source (id, project_id, kind, path, state, observed_at, created_at, updated_at)
           VALUES (10, 1, 'doc', 'docs/retry.md', 'available', ?, ?, ?)`,
        )
        .run(now, now, now);
      // Intentionally non-contiguous doc_chunk.id = 42
      srcDb
        .prepare(
          `INSERT INTO doc_chunk (id, source_id, project_id, ordinal, heading, body, char_count, created_at)
           VALUES (42, 10, 1, 0, 'Retry Engine', 'Authenticate callers and recover from ERR_CONN_RESET_LEGACY cleanly.', 72, ?)`,
        )
        .run(now);
      // Intentionally misaligned legacy FTS rowid (rowid=1, chunk_id=42)
      srcDb
        .prepare(
          `INSERT INTO doc_chunk_fts (chunk_id, path_tokens, heading_tokens, body_tokens)
           VALUES (42, 'docs retry', 'retry engine', 'authenticate err_conn_reset_legacy')`,
        )
        .run();
    } finally {
      srcDb.close();
    }

    const targetDbPath = join(targetHome, 'data', 'navmark.db');
    const mig = migrateFromPpm({
      sourceHome: legacyHome,
      sourceDbPath: srcDbPath,
      targetHome,
      targetDbPath,
    });
    expect(mig.counts.doc_chunk).toBe(1);

    const dst = openDb(targetDbPath);
    try {
      const porterRow = dst
        .prepare<{ rowid: number; chunk_id: number }>('SELECT rowid, chunk_id FROM doc_chunk_fts')
        .get();
      const trigramRow = dst
        .prepare<{ rowid: number; chunk_id: number }>(
          'SELECT rowid, chunk_id FROM doc_chunk_fts_trigram',
        )
        .get();
      expect(porterRow).toEqual({ rowid: 42, chunk_id: 42 });
      expect(trigramRow).toEqual({ rowid: 42, chunk_id: 42 });

      const stemHit = searchKnowledge(dst, { query: 'authenticating' });
      expect(stemHit.hits.length).toBe(1);
      expect(stemHit.hits[0]!.id).toBe(42);

      const triHit = searchKnowledge(dst, { query: 'conn_reset_legacy' });
      expect(triHit.hits.length).toBe(1);
      expect(triHit.hits[0]!.id).toBe(42);
    } finally {
      dst.close();
    }
  });

  it('upgrades history.db v1 -> v2 via batched backfill without JSONL files, supports symbols/short/CJK/fuzzy queries, and records metric_event', async () => {
    const dir = makeTempDir('navmark-b2-hist-');
    const mainDb = openDb(join(dir, 'navmark.db'));
    const histPath = join(dir, 'history.db');

    // Construct a legacy v1 history.db with non-contiguous message IDs and NO JSONL files on disk
    const rawV1 = openSqliteDatabase(histPath);
    try {
      rawV1.exec(`
        CREATE TABLE history_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO history_meta (key, value) VALUES ('schema_version', '1');
        INSERT INTO history_meta (key, value) VALUES ('last_indexed_at', '2026-12-01T00:00:00.000Z');
        CREATE TABLE history_source_cursor (
          file_path TEXT PRIMARY KEY, harness TEXT NOT NULL, inode TEXT NOT NULL,
          size_bytes INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, byte_offset INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'complete', session_id TEXT, last_indexed_at TEXT NOT NULL, error TEXT
        );
        CREATE TABLE history_session (
          harness TEXT NOT NULL, session_id TEXT NOT NULL, device_id TEXT NOT NULL DEFAULT 'local',
          cwd TEXT, project_key TEXT, history_project TEXT, git_branch TEXT,
          title TEXT NOT NULL DEFAULT '', model TEXT, started_at TEXT, updated_at TEXT,
          message_count INTEGER NOT NULL DEFAULT 0, command_count INTEGER NOT NULL DEFAULT 0,
          word_count INTEGER NOT NULL DEFAULT 0, is_review_replay INTEGER NOT NULL DEFAULT 0,
          file_path TEXT, PRIMARY KEY (harness, session_id)
        );
        CREATE TABLE history_message (
          id INTEGER PRIMARY KEY, harness TEXT NOT NULL, session_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL,
          content_redacted TEXT NOT NULL DEFAULT '', command_text TEXT, exit_code INTEGER,
          touched_files_json TEXT NOT NULL DEFAULT '[]', timestamp TEXT, truncated INTEGER NOT NULL DEFAULT 0
        );
        CREATE VIRTUAL TABLE history_message_fts USING fts5 (
          message_id UNINDEXED, harness UNINDEXED, session_id UNINDEXED,
          project_key UNINDEXED, title_tokens, body_tokens, command_tokens
        );
      `);

      const sessions = [
        {
          id: 'sess-csharp',
          title: 'Fix C# async stream disposal and .NET retryQueue',
          msgId: 55,
          body: 'Fixed C# IAsyncEnumerable disposal on .NET runtime; retryQueue failed with TS2322 and ERR_CONN_RESET_42.',
          cmd: 'dotnet test --filter 42',
        },
        {
          id: 'sess-cpp',
          title: 'Audit C++ allocator and R script',
          msgId: 77,
          body: 'Refactored C++ RAII buffer and verified R statistics script for authenticating clients.',
          cmd: 'ctest -R buffer',
        },
        {
          id: 'sess-cjk',
          title: '如何排查内存泄漏',
          msgId: 91,
          body: '记录如何通过堆快照定位长连接内存泄漏，并验证 42 个并发连接正常回收。',
          cmd: null,
        },
      ];

      for (const s of sessions) {
        rawV1
          .prepare(
            `INSERT INTO history_session (
               harness, session_id, project_key, title, started_at, updated_at, message_count
             ) VALUES ('codex', ?, 'github.com/acme/polyglot', ?, '2026-12-01T10:00:00Z', '2026-12-01T10:05:00Z', 2)`,
          )
          .run(s.id, s.title);
        rawV1
          .prepare(
            `INSERT INTO history_message (
               id, harness, session_id, ordinal, role, kind, content_redacted, command_text, timestamp
             ) VALUES (?, 'codex', ?, 1, 'user', 'error_fix', ?, ?, '2026-12-01T10:01:00Z')`,
          )
          .run(s.msgId, s.id, s.body, s.cmd);
        rawV1
          .prepare(
            `INSERT INTO history_message (
               id, harness, session_id, ordinal, role, kind, content_redacted, timestamp
             ) VALUES (?, 'codex', ?, 2, 'assistant', 'message', ?, '2026-12-01T10:02:00Z')`,
          )
          .run(s.msgId + 1, s.id, `Resolved ${s.id} cleanly.`);
      }
    } finally {
      rawV1.close();
    }

    // Reopen through openHistoryDb -> triggers v1 -> v2 migration + resumable backfill
    const historyDb = openHistoryDb(histPath);
    try {
      const ver = historyDb
        .prepare<{ value: string }>("SELECT value FROM history_meta WHERE key = 'schema_version'")
        .get()?.value;
      const done = historyDb
        .prepare<{ value: string }>("SELECT value FROM history_meta WHERE key = 'fts_v2_backfilled'")
        .get()?.value;
      expect(ver).toBe(String(HISTORY_SCHEMA_VERSION));
      expect(HISTORY_SCHEMA_VERSION).toBe(2);
      expect(done).toBe('1');

      // Tokenizer invariants
      expect(tokenizeHistoryForIndex('Fix C# and C++ on .NET')).toEqual(
        expect.arrayContaining(['symcsharp', 'symcpp', 'symdotnet']),
      );
      expect(tokenizeHistoryQuery('C#')).toEqual(['symcsharp']);
      expect(tokenizeHistoryQuery('R')).toEqual(['r']);
      expect(tokenizeHistoryQuery('如何')).toContain('如何');

      // 1. Symbol isolation: C# hits sess-csharp only; C++ hits sess-cpp only
      const csharpRes = await searchHistory(mainDb, historyDb, { query: 'C#', autoSync: false });
      expect(csharpRes.hits.map((h) => h.session.id)).toEqual(['sess-csharp']);

      // I8 regression: CJK-adjacent tech tokens (`编写C#代码`, `使用C++开发`, `用R做分析`)
      expect(tokenizeHistoryForIndex('编写C#代码和使用C++以及.NET还有用R做分析')).toEqual(
        expect.arrayContaining(['symcsharp', 'symcpp', 'symdotnet', 'r']),
      );
      historyDb
        .prepare(
          `INSERT INTO history_session (harness, session_id, project_key, title, started_at, updated_at, message_count)
           VALUES ('codex', 'sess-cjk-csharp', 'github.com/acme/polyglot', '中文会话', '2026-12-02T10:00:00Z', '2026-12-02T10:05:00Z', 1)`,
        )
        .run();
      const cjkMsgId = Number(
        historyDb
          .prepare(
            `INSERT INTO history_message (harness, session_id, ordinal, role, kind, content_redacted, timestamp)
             VALUES ('codex', 'sess-cjk-csharp', 1, 'user', 'message', '帮忙编写C#代码处理异步流', '2026-12-02T10:01:00Z')`,
          )
          .run().lastInsertRowid,
      );
      historyDb
        .prepare(
          `INSERT INTO history_message_fts (rowid, message_id, harness, session_id, project_key, title_tokens, body_tokens, command_tokens)
           VALUES (?, ?, 'codex', 'sess-cjk-csharp', 'github.com/acme/polyglot', ?, ?, '')`,
        )
        .run(
          cjkMsgId,
          String(cjkMsgId),
          tokenizeHistoryForIndex('中文会话').join(' '),
          tokenizeHistoryForIndex('帮忙编写C#代码处理异步流').join(' '),
        );
      const cjkCsharpRes = await searchHistory(mainDb, historyDb, { query: 'C#', autoSync: false });
      expect(cjkCsharpRes.hits.map((h) => h.session.id)).toContain('sess-cjk-csharp');

      const cppRes = await searchHistory(mainDb, historyDb, { query: 'C++', autoSync: false });
      expect(cppRes.hits.map((h) => h.session.id)).toEqual(['sess-cpp']);

      // 2. Single-char identifier "R" & 2-digit number "42" & camelCase/code "retryQueue", "TS2322"
      const rRes = await searchHistory(mainDb, historyDb, { query: 'R', autoSync: false });
      expect(rRes.hits.map((h) => h.session.id)).toEqual(['sess-cpp']);

      const numRes = await searchHistory(mainDb, historyDb, { query: '42', autoSync: false });
      expect(numRes.hits.length).toBeGreaterThanOrEqual(2);

      const camelRes = await searchHistory(mainDb, historyDb, {
        query: 'retryQueue TS2322',
        autoSync: false,
      });
      expect(camelRes.hits[0]!.session.id).toBe('sess-csharp');

      // 3. CJK stopword preservation ("如何")
      const cjkRes = await searchHistory(mainDb, historyDb, { query: '如何', autoSync: false });
      expect(cjkRes.hits.map((h) => h.session.id)).toContain('sess-cjk');

      // 4. Trigram substring match
      const triRes = await searchHistory(mainDb, historyDb, {
        query: 'conn_reset_42',
        autoSync: false,
      });
      expect(triRes.hits[0]!.session.id).toBe('sess-csharp');

      // 5. Fuzzy Damerau-Levenshtein-1 fallback on session title typo ("allocatr" -> "allocator")
      const fuzzyRes = await searchHistory(mainDb, historyDb, {
        query: 'allocatr',
        autoSync: false,
      });
      expect(fuzzyRes.hits.length).toBe(1);
      expect(fuzzyRes.hits[0]!.session.id).toBe('sess-cpp');
      expect(fuzzyRes.fuzzyCorrectedQuery?.toLowerCase()).toBe('allocator');

      // 6. historyInsight(mode: 'fix') uses m.id = f.rowid and returns adjacent assistant reply
      const fixRes = await historyInsight(mainDb, historyDb, {
        mode: 'fix',
        query: 'ERR_CONN_RESET_42',
        autoSync: false,
      });
      const fixes = (fixRes.data as { fixes: Array<{ sessionId: string; resolutionExcerpt: string | null }> })
        .fixes;
      expect(fixes.length).toBe(1);
      expect(fixes[0]!.sessionId).toBe('sess-csharp');
      expect(fixes[0]!.resolutionExcerpt).toContain('Resolved sess-csharp cleanly.');

      // 7. metric_event(kind='history_query') was recorded in mainDb
      const metricCount =
        mainDb
          .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM metric_event WHERE kind = 'history_query'")
          .get()?.n ?? 0;
      expect(metricCount).toBeGreaterThanOrEqual(7);
    } finally {
      historyDb.close();
      mainDb.close();
    }
  });

  it('enforces self-contained MCP catalog invariants, serves doctor diagnostics via drilldown & resource, and ships pure command skills', async () => {
    // 1. Exact 6 tools in fixed order + strict token budget + no aggressive caps
    expect(NAVMARK_MCP_TOOLS.map((t) => t.name)).toEqual([
      'navmark_context',
      'navmark_drilldown',
      'navmark_item_claim',
      'navmark_item_checkpoint',
      'navmark_verify_run',
      'navmark_feedback',
    ]);
    const serializedTools = JSON.stringify(NAVMARK_MCP_TOOLS);
    expect(serializedTools.length).toBeLessThan(7000);
    for (const tool of NAVMARK_MCP_TOOLS) {
      expect(tool.description.length).toBeLessThanOrEqual(420);
      expect(tool.description).not.toMatch(/\b(MANDATORY|BLOCKED)\b/);
    }
    expect(NAVMARK_MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(380);
    expect(NAVMARK_MCP_INSTRUCTIONS).toMatch(/Skip NavMark/i);

    // 2. Pure command skills exist with valid YAML frontmatter and compact body
    for (const skillName of ['navmark-doctor', 'navmark-stats']) {
      const skillPath = join(PROJECT_ROOT, 'skills', skillName, 'SKILL.md');
      expect(existsSync(skillPath)).toBe(true);
      const raw = readFileSync(skillPath, 'utf8');
      expect(raw).toMatch(/^---\nname:\s+/);
      expect(raw).toContain(`name: ${skillName}`);
      expect(raw).toContain('description:');
      expect(raw.length).toBeLessThan(1500);
    }

    // 3. MCP drilldown(ref: "doctor") & resources/read("navmark://doctor") return read-only redacted diagnostics
    const dir = makeTempDir('navmark-b2-mcp-');
    const navHome = join(dir, '.navmark');
    const userHome = join(dir, 'home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    const db = openDb(join(navHome, 'data', 'navmark.db'));
    const historyDb = openHistoryDb(join(navHome, 'data', 'history.db'));

    const fakeSecret = 'sk-proj-secret1234567890abcdef123456';
    logHookError(navHome, {
      event: 'PostToolUse',
      stage: 'spool',
      error: new Error(`Failed with token ${fakeSecret}`),
    });

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: dir,
      navmarkHome: navHome,
      userHome,
    });
    try {
      const drillResp = await server.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'navmark_drilldown', arguments: { ref: 'doctor' } },
      });
      const drillContent = (
        drillResp?.result as { structuredContent: Record<string, unknown>; isError: boolean }
      );
      expect(drillContent.isError).toBe(false);
      expect(drillContent.structuredContent.ref).toBe('doctor');
      expect(drillContent.structuredContent.readOnly).toBe(true);
      expect(drillContent.structuredContent.schemaVersion).toBe(SCHEMA_VERSION);
      expect(drillContent.structuredContent.historySchemaVersion).toBe(HISTORY_SCHEMA_VERSION);
      expect(JSON.stringify(drillContent.structuredContent)).not.toContain(fakeSecret);
      expect(
        (drillContent.structuredContent.hookErrors as { recent24hCount: number }).recent24hCount,
      ).toBe(1);

      const listRes = await server.handleMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/list',
        params: {},
      });
      const uris = (
        (listRes?.result as { resources: Array<{ uri: string }> }).resources ?? []
      ).map((r) => r.uri);
      expect(uris).toContain('navmark://doctor');

      const readRes = await server.handleMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'navmark://doctor' },
      });
      const text = (readRes?.result as { contents: Array<{ text: string }> }).contents[0]!.text;
      expect(text).not.toContain(fakeSecret);
      const parsed = JSON.parse(text) as { readOnly: boolean; schemaVersion: number };
      expect(parsed.readOnly).toBe(true);
      expect(parsed.schemaVersion).toBe(SCHEMA_VERSION);
    } finally {
      await server.close();
      historyDb.close();
      db.close();
    }
  });
});
