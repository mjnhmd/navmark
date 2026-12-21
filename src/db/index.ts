import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  openSqliteDatabase,
  type OpenSqliteOptions,
  type SqliteDatabase,
  type SqliteDriverKind,
} from './driver.js';
import {
  HISTORY_SCHEMA_SQL,
  HISTORY_SCHEMA_VERSION,
  MIGRATIONS,
  SCHEMA_SQL,
  SCHEMA_VERSION,
  type Migration,
} from './schema.js';
import { configuredDbPath, configuredHistoryDbPath } from '../domain/installation.js';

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
  const fresh = !tableExists(db, 'schema_meta');
  if (fresh) {
    db.exec(SCHEMA_SQL);
    writeMeta(db, 'schema_version', String(SCHEMA_VERSION));
    writeMeta(db, 'schema_updated_at', new Date().toISOString());
    return;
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
  }
  if (pending.length > 0) writeMeta(db, 'schema_updated_at', new Date().toISOString());
  if (current !== SCHEMA_VERSION) writeMeta(db, 'schema_version', String(SCHEMA_VERSION));

  retrofitTuningNoteCategories(db);
  retrofitNegativeSampleSourceKinds(db);
  ensureNegativeSampleConsolidationTable(db);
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

export function migrateHistoryDb(db: Db): void {
  const fresh = !tableExists(db, 'history_meta');
  if (fresh) {
    db.exec(HISTORY_SCHEMA_SQL);
    db.prepare(
      'INSERT INTO history_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run('schema_version', String(HISTORY_SCHEMA_VERSION));
    db.prepare(
      'INSERT INTO history_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run('schema_updated_at', new Date().toISOString());
    return;
  }
  db.exec(HISTORY_SCHEMA_SQL);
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
  if (migration.guard) {
    const { table, column } = migration.guard;
    if (!tableExists(db, table) || hasColumn(db, table, column)) {
      if (commitVersion) writeMeta(db, 'schema_version', String(migration.version));
      return;
    }
  }
  if (migration.requiresTable && !tableExists(db, migration.requiresTable)) {
    if (commitVersion) writeMeta(db, 'schema_version', String(migration.version));
    return;
  }
  if (migration.guardIndex && hasIndex(db, migration.guardIndex)) {
    if (commitVersion) writeMeta(db, 'schema_version', String(migration.version));
    return;
  }

  if (migration.retrofit) {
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

  withTx(db, () => {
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
