import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  openSqliteDatabase,
  type OpenSqliteOptions,
  type SqliteDatabase,
  type SqliteDriverKind,
} from './driver.js';
import {
  DOC_FTS_V4_TABLES_SQL,
  HISTORY_MIGRATIONS,
  HISTORY_SCHEMA_SQL,
  HISTORY_SCHEMA_VERSION,
  MIGRATIONS,
  SCHEMA_SQL,
  SCHEMA_VERSION,
  type Migration,
} from './schema.js';
import { configuredDbPath, configuredHistoryDbPath } from '../domain/installation.js';
import { tokenizeForIndex, tokenizeHistoryForIndex } from '../indexer/chunks.js';

export type Db = SqliteDatabase;
export type { SqliteDatabase, SqliteDriverKind, OpenSqliteOptions };

/** Repository root: both `src/db/index.ts` and `dist/db/index.js` live under `<root>/<layer>/db/`. */
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function defaultDbPath(root: string = PROJECT_ROOT): string {
  return configuredDbPath(root);
}

export function defaultHistoryDbPath(root: string = PROJECT_ROOT): string {
  return configuredHistoryDbPath(root);
}

export function openDb(file: string = defaultDbPath(), options: OpenSqliteOptions = {}): Db {
  const db = openSqliteDatabase(file, options);
  if (!options.readonly) {
    migrate(db);
  }
  return db;
}

export function openHistoryDb(
  file: string = defaultHistoryDbPath(),
  options: OpenSqliteOptions = {},
): Db {
  const db = openSqliteDatabase(file, options);
  if (!options.readonly) {
    migrateHistoryDb(db);
  }
  return db;
}

export function migrate(db: Db): void {
  if (!tableExists(db, 'schema_meta')) {
    let initialized = false;
    withTx(db, () => {
      if (tableExists(db, 'schema_meta')) return;
      db.exec(SCHEMA_SQL);
      writeMeta(db, 'schema_version', String(SCHEMA_VERSION));
      writeMeta(db, 'doc_fts_v4_backfilled', '1');
      writeMeta(db, 'schema_updated_at', new Date().toISOString());
      initialized = true;
    });
    if (initialized) return;
  }

  const current = Number(readMeta(db, 'schema_version') ?? 1);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${current} is newer than supported version ${SCHEMA_VERSION}. Please upgrade navmark.`,
    );
  }
  const pending = MIGRATIONS.filter((migration) => migration.version > current).sort(
    (a, b) => a.version - b.version,
  );
  for (let i = 0; i < pending.length; i += 1) {
    const migration = pending[i]!;
    const isLastOfVersion = pending[i + 1]?.version !== migration.version;
    runMigration(db, migration, isLastOfVersion);
    if (migration.version === 4) {
      writeMeta(db, 'doc_fts_v4_backfilled', '0');
    }
  }
  if (pending.length > 0) writeMeta(db, 'schema_updated_at', new Date().toISOString());
  if (current !== SCHEMA_VERSION) writeMeta(db, 'schema_version', String(SCHEMA_VERSION));

  // Self-healing FTS v4 dual-index backfill (guarded so minimal v1 test fixtures upgrade cleanly)
  if (
    readMeta(db, 'doc_fts_v4_backfilled') !== '1' &&
    tableExists(db, 'doc_chunk') &&
    tableExists(db, 'source') &&
    tableExists(db, 'doc_chunk_fts') &&
    tableExists(db, 'doc_chunk_fts_trigram')
  ) {
    rebuildAllDocChunkFts(db);
  }

  retrofitTuningNoteCategories(db);
  retrofitNegativeSampleSourceKinds(db);
  ensureNegativeSampleConsolidationTable(db);
}

/**
 * Rebuild both `doc_chunk_fts` (Porter) and `doc_chunk_fts_trigram` (Trigram) from `doc_chunk`
 * + `source` with explicit `rowid = doc_chunk.id`, then mark `doc_fts_v4_backfilled = '1'`.
 */
export function rebuildAllDocChunkFts(db: Db): number {
  if (
    !tableExists(db, 'doc_chunk') ||
    !tableExists(db, 'source') ||
    !tableExists(db, 'doc_chunk_fts')
  ) {
    return 0;
  }
  const hasTrigram = tableExists(db, 'doc_chunk_fts_trigram');
  const rows = db
    .prepare<{ id: number; path: string; heading: string; body: string }>(
      `SELECT c.id, COALESCE(s.path, '') AS path, c.heading, c.body
         FROM doc_chunk c
         LEFT JOIN source s ON s.id = c.source_id
        ORDER BY c.id ASC`,
    )
    .all();

  const populate = (includeTrigram: boolean) => {
    const insPorter = db.prepare(
      `INSERT INTO doc_chunk_fts (rowid, chunk_id, path_tokens, heading_tokens, body_tokens)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insTrigram = includeTrigram
      ? db.prepare(
          `INSERT INTO doc_chunk_fts_trigram (rowid, chunk_id, path, heading, body)
           VALUES (?, ?, ?, ?, ?)`,
        )
      : null;

    for (const row of rows) {
      insPorter.run(
        row.id,
        row.id,
        tokenizeForIndex(row.path).join(' '),
        tokenizeForIndex(row.heading).join(' '),
        tokenizeForIndex(row.body).join(' '),
      );
      if (insTrigram) {
        insTrigram.run(row.id, row.id, row.path, row.heading, row.body);
      }
    }
    writeMeta(db, 'doc_fts_v4_backfilled', '1');
  };

  try {
    withTx(db, () => {
      db.prepare('DELETE FROM doc_chunk_fts').run();
      if (hasTrigram) {
        db.prepare('DELETE FROM doc_chunk_fts_trigram').run();
      }
      populate(hasTrigram);
    });
  } catch {
    // Corrupted FTS5 shadow tables (e.g. checksum mismatch) can fail DELETE; recreate cleanly.
    withTx(db, () => {
      db.exec(DOC_FTS_V4_TABLES_SQL);
      populate(true);
    });
  }

  return rows.length;
}

function ensureNegativeSampleConsolidationTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS negative_sample_consolidation (
      sample_id   INTEGER NOT NULL REFERENCES negative_sample(id) ON DELETE CASCADE,
      policy_slug TEXT NOT NULL,
      note_id     INTEGER NOT NULL REFERENCES tuning_note(id) ON DELETE CASCADE,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (sample_id, policy_slug)
    );
    CREATE INDEX IF NOT EXISTS negative_sample_consolidation_note_idx
      ON negative_sample_consolidation(note_id);
  `);
}

function retrofitNegativeSampleSourceKinds(db: Db): void {
  const row = db
    .prepare<{ sql: string | null }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'negative_sample'",
    )
    .get();
  if (!row?.sql || row.sql.includes("'plugin_learning'")) return;

  db.pragma('foreign_keys = OFF');
  try {
    withTx(db, () => {
      db.exec(`
        CREATE TABLE negative_sample_v2 (
          id                   INTEGER PRIMARY KEY,
          module               TEXT NOT NULL CHECK (module IN ('inbox','board_lifecycle','board_workstream','experience','knowledge','agent_execution')),
          project_key          TEXT,
          source_kind          TEXT NOT NULL CHECK (source_kind IN ('step_undo','manual_status_rollback','manual_inbox_override','wrong_repo_reroute','manual_project_reassign','plugin_learning','rule_retire','workstream_ungroup','session_rollback','review_block','topic_thumbs_down')),
          source_ref           TEXT NOT NULL,
          target_kind          TEXT NOT NULL,
          target_id            TEXT NOT NULL,
          ai_wrong_action      TEXT NOT NULL,
          human_right_action   TEXT NOT NULL,
          feature_signature    TEXT NOT NULL,
          signal_digest        TEXT,
          context_snapshot     TEXT NOT NULL DEFAULT '{}',
          counter_example      TEXT NOT NULL,
          user_tag             TEXT,
          active               INTEGER NOT NULL DEFAULT 1,
          hit_count            INTEGER NOT NULL DEFAULT 0,
          consolidated_note_id INTEGER REFERENCES tuning_note(id) ON DELETE SET NULL,
          created_at           TEXT NOT NULL,
          updated_at           TEXT NOT NULL,
          UNIQUE (source_kind, source_ref)
        );
        INSERT INTO negative_sample_v2 SELECT * FROM negative_sample;
        DROP TABLE negative_sample;
        ALTER TABLE negative_sample_v2 RENAME TO negative_sample;
        CREATE INDEX IF NOT EXISTS negative_sample_lookup_idx
          ON negative_sample(module, active, project_key, created_at DESC);
        CREATE INDEX IF NOT EXISTS negative_sample_sig_idx
          ON negative_sample(module, feature_signature) WHERE active = 1;
      `);
    });
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function retrofitTuningNoteCategories(db: Db): void {
  const row = db
    .prepare<{ sql: string | null }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tuning_note'",
    )
    .get();
  if (!row?.sql || row.sql.includes("'triage_rule'")) return;

  db.pragma('foreign_keys = OFF');
  try {
    withTx(db, () => {
      db.exec(`
        CREATE TABLE tuning_note_v2 (
          id                     INTEGER PRIMARY KEY,
          slug                   TEXT UNIQUE,
          category               TEXT NOT NULL CHECK (category IN ('decision_blocker','workbench_issue','improvement','release_rule','worktree_policy','triage_rule','lifecycle_rule','project_mapping','noise_filter','prompt_hint')),
          module                 TEXT NOT NULL,
          priority               TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high','normal','low')),
          title                  TEXT NOT NULL,
          context_text           TEXT NOT NULL,
          question               TEXT NOT NULL,
          suggested_options_json TEXT NOT NULL DEFAULT '[]',
          evidence_json          TEXT NOT NULL DEFAULT '[]',
          status                 TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','applied','dismissed')),
          user_answer            TEXT,
          inject_to_ai           INTEGER NOT NULL DEFAULT 1,
          answered_at            TEXT,
          created_at             TEXT NOT NULL,
          updated_at             TEXT NOT NULL
        );
        INSERT INTO tuning_note_v2 SELECT * FROM tuning_note;
        DROP TABLE tuning_note;
        ALTER TABLE tuning_note_v2 RENAME TO tuning_note;
        CREATE INDEX IF NOT EXISTS tuning_note_status_idx ON tuning_note(status, priority, updated_at DESC);
      `);
    });
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function readHistoryMeta(db: Db, key: string): string | null {
  const row = db.prepare<{ value: string }>('SELECT value FROM history_meta WHERE key = ?').get(key);
  return row?.value ?? null;
}

function writeHistoryMeta(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO history_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

/**
 * Resumable 500-row batched backfill from `history_message JOIN history_session`
 * populating both `history_message_fts` (Porter) and `history_message_fts_trigram` (Trigram)
 * with explicit `rowid = history_message.id`.
 */
export function backfillHistoryFtsV2(historyDb: Db, batchSize = 500): number {
  if (
    !tableExists(historyDb, 'history_message') ||
    !tableExists(historyDb, 'history_session') ||
    !tableExists(historyDb, 'history_message_fts') ||
    !tableExists(historyDb, 'history_message_fts_trigram')
  ) {
    return 0;
  }
  if (readHistoryMeta(historyDb, 'fts_v2_backfilled') === '1') {
    return 0;
  }

  let lastMsgId = Number(readHistoryMeta(historyDb, 'fts_v2_last_msg_id') ?? 0);
  if (!Number.isFinite(lastMsgId) || lastMsgId < 0) lastMsgId = 0;

  let total = 0;
  const selectBatch = historyDb.prepare<{
    id: number;
    harness: string;
    session_id: string;
    ordinal: number;
    content_redacted: string;
    command_text: string | null;
    project_key: string;
    title: string;
  }>(
    `SELECT m.id, m.harness, m.session_id, m.ordinal, m.content_redacted, m.command_text,
            COALESCE(s.project_key, '') AS project_key,
            COALESCE(s.title, '') AS title
       FROM history_message m
       JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
      WHERE m.id > ?
      ORDER BY m.id ASC
      LIMIT ?`,
  );

  while (true) {
    const batch = selectBatch.all(lastMsgId, batchSize);
    if (batch.length === 0) {
      writeHistoryMeta(historyDb, 'fts_v2_backfilled', '1');
      break;
    }

    withTx(historyDb, () => {
      const delPorter = historyDb.prepare('DELETE FROM history_message_fts WHERE rowid = ?');
      const delTrigram = historyDb.prepare('DELETE FROM history_message_fts_trigram WHERE rowid = ?');
      const insPorter = historyDb.prepare(
        `INSERT INTO history_message_fts (
           rowid, message_id, harness, session_id, project_key, title_tokens, body_tokens, command_tokens
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insTrigram = historyDb.prepare(
        `INSERT INTO history_message_fts_trigram (
           rowid, message_id, harness, session_id, project_key, title, body, command
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const row of batch) {
        const titleRaw = row.ordinal === 1 ? row.title : '';
        const cmdRaw = row.command_text ?? '';
        delPorter.run(row.id);
        delTrigram.run(row.id);
        insPorter.run(
          row.id,
          String(row.id),
          row.harness,
          row.session_id,
          row.project_key,
          tokenizeHistoryForIndex(titleRaw).join(' '),
          tokenizeHistoryForIndex(row.content_redacted).join(' '),
          tokenizeHistoryForIndex(cmdRaw).join(' '),
        );
        insTrigram.run(
          row.id,
          String(row.id),
          row.harness,
          row.session_id,
          row.project_key,
          titleRaw,
          row.content_redacted,
          cmdRaw,
        );
        lastMsgId = row.id;
      }

      writeHistoryMeta(historyDb, 'fts_v2_last_msg_id', String(lastMsgId));
      if (batch.length < batchSize) {
        writeHistoryMeta(historyDb, 'fts_v2_backfilled', '1');
      }
    });

    total += batch.length;
    if (batch.length < batchSize) break;
  }

  return total;
}

export function migrateHistoryDb(db: Db): void {
  if (!tableExists(db, 'history_meta')) {
    let initialized = false;
    withTx(db, () => {
      if (tableExists(db, 'history_meta')) return;
      db.exec(HISTORY_SCHEMA_SQL);
      writeHistoryMeta(db, 'schema_version', String(HISTORY_SCHEMA_VERSION));
      writeHistoryMeta(db, 'fts_v2_backfilled', '1');
      writeHistoryMeta(db, 'schema_updated_at', new Date().toISOString());
      initialized = true;
    });
    if (initialized) return;
  }

  const current = Number(readHistoryMeta(db, 'schema_version') ?? 1);
  if (current > HISTORY_SCHEMA_VERSION) {
    throw new Error(
      `History database schema version ${current} is newer than supported version ${HISTORY_SCHEMA_VERSION}. Please upgrade navmark.`,
    );
  }

  // Ensure base tables exist before applying versioned migrations
  db.exec(HISTORY_SCHEMA_SQL);

  const pending = HISTORY_MIGRATIONS.filter((m) => m.version > current).sort(
    (a, b) => a.version - b.version,
  );
  for (const migration of pending) {
    withTx(db, () => {
      db.exec(migration.sql);
      writeHistoryMeta(db, 'schema_version', String(migration.version));
      if (migration.version === 2) {
        writeHistoryMeta(db, 'fts_v2_backfilled', '0');
        writeHistoryMeta(db, 'fts_v2_last_msg_id', '0');
      }
    });
  }
  if (pending.length > 0) {
    writeHistoryMeta(db, 'schema_updated_at', new Date().toISOString());
  }
  if (current !== HISTORY_SCHEMA_VERSION) {
    writeHistoryMeta(db, 'schema_version', String(HISTORY_SCHEMA_VERSION));
  }

  if (readHistoryMeta(db, 'fts_v2_backfilled') !== '1') {
    backfillHistoryFtsV2(db);
  }
}

export function tableExists(db: Db, name: string): boolean {
  const row = db
    .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return Boolean(row);
}

function hasColumn(db: Db, table: string, column: string): boolean {
  const rows = db.prepare<{ name: string }>(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => row.name === column);
}

function hasIndex(db: Db, name: string): boolean {
  const row = db
    .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name);
  return Boolean(row);
}

function runMigration(db: Db, migration: Migration, commitVersion = true): void {
  const shouldSkip = (): boolean => {
    if (migration.guard) {
      const { table, column } = migration.guard;
      if (!tableExists(db, table) || hasColumn(db, table, column)) {
        return true;
      }
    }
    if (migration.requiresTable && !tableExists(db, migration.requiresTable)) {
      return true;
    }
    if (migration.guardIndex && hasIndex(db, migration.guardIndex)) {
      return true;
    }
    return false;
  };

  if (migration.retrofit) {
    if (shouldSkip()) {
      if (commitVersion) writeMeta(db, 'schema_version', String(migration.version));
      return;
    }
    db.pragma('foreign_keys = OFF');
    try {
      db.exec(migration.sql);
      if (commitVersion) writeMeta(db, 'schema_version', String(migration.version));
    } finally {
      db.pragma('foreign_keys = ON');
    }
    const violations = db.pragma('foreign_key_check') as unknown[];
    if (violations.length > 0) {
      throw new Error(
        `Migration ${migration.version} produced ${violations.length} foreign key violation(s).`,
      );
    }
    return;
  }

  // Evaluate guards inside `withTx` (`BEGIN IMMEDIATE`) so concurrent processes upgrading
  // the same SQLite DB serialize cleanly instead of racing on `ALTER TABLE ADD COLUMN`.
  withTx(db, () => {
    const currentInTx = Number(readMeta(db, 'schema_version') ?? 1);
    if (currentInTx >= migration.version) return;
    if (shouldSkip()) {
      if (commitVersion) writeMeta(db, 'schema_version', String(migration.version));
      return;
    }
    db.exec(migration.sql);
    if (commitVersion) writeMeta(db, 'schema_version', String(migration.version));
  });
}

export function readMeta(db: Db, key: string): string | null {
  const row = db.prepare<{ value: string }>('SELECT value FROM schema_meta WHERE key = ?').get(key);
  return row?.value ?? null;
}

export function writeMeta(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export function readPluginKv<T = unknown>(db: Db, pluginId: string, key: string): T | null {
  const row = db
    .prepare<{ value_json: string }>(
      'SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ?',
    )
    .get(pluginId, key);
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return null;
  }
}

export function writePluginKv(
  db: Db,
  pluginId: string,
  key: string,
  value: unknown,
  nowIso: string = new Date().toISOString(),
): void {
  db.prepare(
    `INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(plugin_id, key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
  ).run(pluginId, key, JSON.stringify(value ?? null), nowIso);
}

export function deletePluginKv(db: Db, pluginId: string, key: string): void {
  db.prepare('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?').run(pluginId, key);
}

export function listPluginKv(
  db: Db,
  pluginId: string,
  prefix?: string,
): Array<{ key: string; value: unknown; updatedAt: string }> {
  const rows = prefix
    ? db
        .prepare<{ key: string; value_json: string; updated_at: string }>(
          'SELECT key, value_json, updated_at FROM plugin_kv WHERE plugin_id = ? AND key LIKE ? ORDER BY key ASC',
        )
        .all(pluginId, `${prefix}%`)
    : db
        .prepare<{ key: string; value_json: string; updated_at: string }>(
          'SELECT key, value_json, updated_at FROM plugin_kv WHERE plugin_id = ? ORDER BY key ASC',
        )
        .all(pluginId);

  return rows.map((r) => {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(r.value_json);
    } catch {
      parsed = r.value_json;
    }
    return { key: r.key, value: parsed, updatedAt: r.updated_at };
  });
}

export function withTx<T>(db: Db, fn: () => T): T {
  const run = db.transaction(fn);
  return run();
}
