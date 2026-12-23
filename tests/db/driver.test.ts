import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  deletePluginKv,
  listPluginKv,
  openDb,
  openHistoryDb,
  PROJECT_ROOT,
  readMeta,
  readPluginKv,
  tableExists,
  withTx,
  writePluginKv,
  type SqliteDriverKind,
} from '../../src/db/index.js';
import { HISTORY_SCHEMA_VERSION, SCHEMA_VERSION } from '../../src/db/schema.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

describe('Dual-Driver SQLite & Clean Schema v1', () => {
  let tempDir = '';
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-db-test-'));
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
    describe(`driver: ${driver}`, () => {
      it('bootstraps Clean Schema v1 and History Schema v1 with zero FK violations', () => {
        const dbPath = join(tempDir, `navmark-${driver.replace(':', '-')}.db`);
        const histPath = join(tempDir, `history-${driver.replace(':', '-')}.db`);

        const db = openDb(dbPath, { driver });
        const historyDb = openHistoryDb(histPath, { driver });
        try {
          expect(db.driverKind).toBe(driver);
          expect(historyDb.driverKind).toBe(driver);
          expect(readMeta(db, 'schema_version')).toBe(String(SCHEMA_VERSION));

          // Verify core v1 tables exist and dropped legacy tables do not exist
          expect(tableExists(db, 'project')).toBe(true);
          expect(tableExists(db, 'item')).toBe(true);
          expect(tableExists(db, 'item_verification')).toBe(true);
          expect(tableExists(db, 'agent_session')).toBe(true);
          expect(tableExists(db, 'session_harvest')).toBe(true);
          expect(tableExists(db, 'rule')).toBe(true);
          expect(tableExists(db, 'rule_evaluation')).toBe(true);
          expect(tableExists(db, 'inbox_event')).toBe(true);
          expect(tableExists(db, 'plugin_kv')).toBe(true);
          expect(tableExists(db, 't3_thread')).toBe(false);
          expect(tableExists(db, 'studio_session')).toBe(false);

          const histVer = historyDb
            .prepare<{ value: string }>(`SELECT value FROM history_meta WHERE key = 'schema_version'`)
            .get();
          expect(histVer?.value).toBe(String(HISTORY_SCHEMA_VERSION));
          expect(tableExists(historyDb, 'history_session')).toBe(true);
          expect(tableExists(historyDb, 'history_message')).toBe(true);

          const fkViolations = db.pragma('foreign_key_check') as unknown[];
          expect(fkViolations).toEqual([]);
        } finally {
          db.close();
          historyDb.close();
        }
      });

      it('normalizes prototype on returned rows and supports SAVEPOINT nested transactions', () => {
        const dbPath = join(tempDir, `tx-${driver.replace(':', '-')}.db`);
        const db = openDb(dbPath, { driver });
        try {
          writePluginKv(db, 'demo-plugin', 'cursor:alpha', { seq: 42 }, '2026-12-16T00:00:00.000Z');
          writePluginKv(db, 'demo-plugin', 'cursor:beta', { seq: 99 }, '2026-12-16T00:00:01.000Z');
          writePluginKv(db, 'demo-plugin', 'other:key', 'plain', '2026-12-16T00:00:02.000Z');

          const rawRow = db
            .prepare<{ key: string; value_json: string }>(
              `SELECT key, value_json FROM plugin_kv WHERE plugin_id = ? AND key = ?`,
            )
            .get('demo-plugin', 'cursor:alpha');
          expect(rawRow).toBeDefined();
          // node:sqlite returns null-prototype objects natively; driver must normalize Object.prototype
          expect(typeof (rawRow as Record<string, unknown>).hasOwnProperty).toBe('function');
          expect((rawRow as Record<string, unknown>).hasOwnProperty('key')).toBe(true);

          expect(readPluginKv<{ seq: number }>(db, 'demo-plugin', 'cursor:alpha')).toEqual({ seq: 42 });
          const cursorEntries = listPluginKv(db, 'demo-plugin', 'cursor:');
          expect(cursorEntries.map((e) => e.key)).toEqual(['cursor:alpha', 'cursor:beta']);
          deletePluginKv(db, 'demo-plugin', 'cursor:beta');
          expect(readPluginKv(db, 'demo-plugin', 'cursor:beta')).toBeNull();

          // Nested transaction: inner throws and rolls back its SAVEPOINT while outer commits cleanly
          withTx(db, () => {
            writePluginKv(db, 'tx-plugin', 'outer-kept', { ok: true });
            expect(() =>
              withTx(db, () => {
                writePluginKv(db, 'tx-plugin', 'inner-rolled-back', { ok: false });
                throw new Error('simulated inner failure');
              }),
            ).toThrow('simulated inner failure');
          });

          expect(readPluginKv(db, 'tx-plugin', 'outer-kept')).toEqual({ ok: true });
          expect(readPluginKv(db, 'tx-plugin', 'inner-rolled-back')).toBeNull();

          // Outer rollback rolls back committed inner SAVEPOINT too
          expect(() =>
            withTx(db, () => {
              withTx(db, () => {
                writePluginKv(db, 'tx-plugin', 'nested-committed-then-aborted', 123);
              });
              throw new Error('simulated outer failure');
            }),
          ).toThrow('simulated outer failure');
          expect(readPluginKv(db, 'tx-plugin', 'nested-committed-then-aborted')).toBeNull();
        } finally {
          db.close();
        }
      });

      it('supports FTS5 trigram + unicode61 queries and online VACUUM INTO backup', async () => {
        const dbPath = join(tempDir, `fts-${driver.replace(':', '-')}.db`);
        const backupPath = join(tempDir, `backup-${driver.replace(':', '-')}.db`);
        const histPath = join(tempDir, `hist-fts-${driver.replace(':', '-')}.db`);

        const db = openDb(dbPath, { driver });
        const historyDb = openHistoryDb(histPath, { driver });
        try {
          const now = '2026-12-16T00:00:00.000Z';
          db.prepare(
            `INSERT INTO item (id, kind, title, description, status, priority, created_at, updated_at)
             VALUES (?, 'bug', ?, ?, 'developing', 1, ?, ?)`,
          ).run('BUG-0001', 'WebSocket reconnect race condition', ' drop on network handoff ', now, now);

          db.prepare(
            `INSERT INTO item_fts (item_id, title, body)
             VALUES (?, ?, ?)`,
          ).run('BUG-0001', 'WebSocket reconnect race condition', 'drop on network handoff');

          const ftsHit = db
            .prepare<{ item_id: string }>(`SELECT item_id FROM item_fts WHERE item_fts MATCH ?`)
            .get('"reconnect"');
          expect(ftsHit?.item_id).toBe('BUG-0001');

          historyDb
            .prepare(
              `INSERT INTO history_session (
                 harness, session_id, title, message_count, started_at, updated_at
               ) VALUES ('claude-code', 's1', 'Debug savepoint', 1, ?, ?)`,
            )
            .run(now, now);
          const msgInsert = historyDb
            .prepare(
              `INSERT INTO history_message (
                 harness, session_id, ordinal, role, kind, content_redacted
               ) VALUES ('claude-code', 's1', 0, 'user', 'message', ?)`,
            )
            .run('Investigate sqlite savepoint deadlock in transaction wrapper');
          historyDb
            .prepare(
              `INSERT INTO history_message_fts (
                 message_id, harness, session_id, project_key, title_tokens, body_tokens, command_tokens
               ) VALUES (?, 'claude-code', 's1', '', 'debug savepoint', ?, '')`,
            )
            .run(
              Number(msgInsert.lastInsertRowid),
              'investigate sqlite savepoint deadlock in transaction wrapper',
            );

          const histHit = historyDb
            .prepare<{ message_id: number }>(
              `SELECT message_id FROM history_message_fts WHERE history_message_fts MATCH ?`,
            )
            .get('"savepoint"');
          expect(Number(histHit?.message_id)).toBe(Number(msgInsert.lastInsertRowid));

          await db.backupTo(backupPath);
          expect(existsSync(backupPath)).toBe(true);

          const restored = openDb(backupPath, { driver, readonly: true });
          try {
            const itemRow = restored
              .prepare<{ title: string }>(`SELECT title FROM item WHERE id = 'BUG-0001'`)
              .get();
            expect(itemRow?.title).toBe('WebSocket reconnect race condition');
          } finally {
            restored.close();
          }
        } finally {
          db.close();
          historyDb.close();
        }
      });

      it('initializes fresh schemas atomically and stays idempotent on concurrent re-open (A2)', () => {
        const dbPath = join(tempDir, `atomic-${driver.replace(':', '-')}.db`);
        const histPath = join(tempDir, `atomic-hist-${driver.replace(':', '-')}.db`);
        const db1 = openDb(dbPath, { driver });
        const db2 = openDb(dbPath, { driver });
        const h1 = openHistoryDb(histPath, { driver });
        const h2 = openHistoryDb(histPath, { driver });
        try {
          expect(readMeta(db1, 'schema_version')).toBe(String(SCHEMA_VERSION));
          expect(readMeta(db2, 'schema_version')).toBe(String(SCHEMA_VERSION));
          expect(readMeta(db1, 'doc_fts_v4_backfilled')).toBe('1');
          const hv1 = h1
            .prepare<{ value: string }>(
              `SELECT value FROM history_meta WHERE key = 'schema_version'`,
            )
            .get();
          const hv2 = h2
            .prepare<{ value: string }>(
              `SELECT value FROM history_meta WHERE key = 'schema_version'`,
            )
            .get();
          expect(hv1?.value).toBe(String(HISTORY_SCHEMA_VERSION));
          expect(hv2?.value).toBe(String(HISTORY_SCHEMA_VERSION));
        } finally {
          h2.close();
          h1.close();
          db2.close();
          db1.close();
        }
      });
    });
  }

  it('suppresses Node.js ExperimentalWarning on stderr when NAVMARK_SQLITE_DRIVER=node', () => {
    const childDbPath = join(tempDir, 'child-node-sqlite.db');
    const distDbEntry = join(PROJECT_ROOT, 'dist', 'db', 'index.js');
    const script = `
      import { openDb } from ${JSON.stringify(distDbEntry)};
      const db = openDb(${JSON.stringify(childDbPath)});
      console.log('DRIVER=' + db.driverKind);
      db.close();
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        NAVMARK_SQLITE_DRIVER: 'node',
        NAVMARK_HOME: join(tempDir, 'child-home'),
        NAVMARK_AGENT_HOME: join(tempDir, 'child-agent'),
      },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('DRIVER=node:sqlite');
    expect(res.stderr).not.toContain('ExperimentalWarning');
  });
});
