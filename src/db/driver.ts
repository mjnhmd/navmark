/**
 * Dual-driver synchronous SQLite engine for NavMark.
 *
 * Primary driver: `better-sqlite3@^13.0.3` (prebuilt N-API binaries across 8 OS/arch targets).
 * Fallback driver: Node >= 22.13 built-in `node:sqlite` (`DatabaseSync`), selectable via
 * `NAVMARK_SQLITE_DRIVER=node` (used in CI to enforce `SQLITE_DQS=0` compliance).
 *
 * Hardening guarantees on `node:sqlite`:
 * 1) Targeted suppression of `ExperimentalWarning: SQLite` before lazy module load so stdio MCP
 *    `stderr` receives zero bytes of noise.
 * 2) Per-connection `txDepth` nested transaction emulation via `BEGIN IMMEDIATE` + `SAVEPOINT`.
 * 3) Null-prototype row normalization (`Object.assign({}, row)`) on `.get()` / `.all()`.
 * 4) Positional `undefined -> null` and single-array parameter unwrapping parity with `better-sqlite3`.
 */

import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

export type SqliteDriverKind = 'better-sqlite3' | 'node:sqlite';

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqliteStatement<TRow = unknown> {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): TRow | undefined;
  all(...params: unknown[]): TRow[];
}

export interface SqliteDatabase {
  readonly name: string;
  readonly driverKind: SqliteDriverKind;
  readonly open: boolean;
  readonly inTransaction: boolean;
  prepare<TRow = unknown>(sql: string): SqliteStatement<TRow>;
  exec(sql: string): this;
  pragma(source: string, options?: { simple?: boolean }): unknown;
  transaction<TFn extends (...args: never[]) => unknown>(fn: TFn): TFn;
  backupTo(destinationPath: string): void;
  close(): void;
}

export interface OpenSqliteOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  driver?: SqliteDriverKind;
  busyTimeoutMs?: number;
  enableWal?: boolean;
  foreignKeys?: boolean;
}

const requireEsm = createRequire(import.meta.url);
let sqliteWarningPatchInstalled = false;

function suppressNodeSqliteExperimentalWarning(): void {
  if (sqliteWarningPatchInstalled) return;
  sqliteWarningPatchInstalled = true;
  const origEmit = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
    const firstArg = rest[0];
    const warnType =
      typeof firstArg === 'string'
        ? firstArg
        : firstArg && typeof firstArg === 'object' && 'type' in firstArg
          ? String((firstArg as { type?: unknown }).type ?? '')
          : typeof warning === 'object' && warning?.name
            ? warning.name
            : '';
    if (warnType === 'ExperimentalWarning' && /SQLite/i.test(msg)) {
      return;
    }
    return (origEmit as (...args: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

function normalizeBindValue(val: unknown): unknown {
  if (val === undefined) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  return val;
}

function normalizeBindArgs(params: unknown[]): unknown[] {
  if (params.length === 1 && Array.isArray(params[0])) {
    return (params[0] as unknown[]).map(normalizeBindValue);
  }
  if (
    params.length === 1 &&
    params[0] !== null &&
    typeof params[0] === 'object' &&
    !Buffer.isBuffer(params[0]) &&
    !(params[0] instanceof Uint8Array)
  ) {
    const rec = params[0] as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      normalized[k] = normalizeBindValue(v);
    }
    return [normalized];
  }
  return params.map(normalizeBindValue);
}

function normalizeRow<TRow>(row: unknown): TRow | undefined {
  if (row === undefined || row === null) return undefined;
  if (typeof row === 'object') {
    return Object.assign({}, row) as TRow;
  }
  return row as TRow;
}

interface RawNodeSqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface RawNodeSqliteDb {
  prepare(sql: string): RawNodeSqliteStatement;
  exec(sql: string): void;
  close(): void;
}

class NodeSqliteAdapter implements SqliteDatabase {
  readonly name: string;
  readonly driverKind: SqliteDriverKind = 'node:sqlite';
  private readonly raw: RawNodeSqliteDb;
  private isOpen = true;
  private txDepth = 0;
  private spCounter = 0;

  constructor(filename: string, options: OpenSqliteOptions) {
    suppressNodeSqliteExperimentalWarning();
    const mod = requireEsm('node:sqlite') as {
      DatabaseSync: new (
        location: string,
        opts?: { open?: boolean; readOnly?: boolean; allowExtension?: boolean },
      ) => RawNodeSqliteDb;
    };
    this.name = filename;
    this.raw = new mod.DatabaseSync(filename, {
      open: true,
      readOnly: options.readonly === true,
    });
  }

  get open(): boolean {
    return this.isOpen;
  }

  get inTransaction(): boolean {
    return this.txDepth > 0;
  }

  prepare<TRow = unknown>(sql: string): SqliteStatement<TRow> {
    const stmt = this.raw.prepare(sql);
    return {
      run: (...params: unknown[]): SqliteRunResult => {
        const res = stmt.run(...normalizeBindArgs(params));
        return {
          changes: Number(res.changes),
          lastInsertRowid:
            typeof res.lastInsertRowid === 'bigint' &&
            res.lastInsertRowid <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(res.lastInsertRowid)
              : res.lastInsertRowid,
        };
      },
      get: (...params: unknown[]): TRow | undefined => {
        const row = stmt.get(...normalizeBindArgs(params));
        return normalizeRow<TRow>(row);
      },
      all: (...params: unknown[]): TRow[] => {
        const rows = stmt.all(...normalizeBindArgs(params));
        return rows.map((r) => Object.assign({}, r as object) as TRow);
      },
    };
  }

  exec(sql: string): this {
    this.raw.exec(sql);
    return this;
  }

  pragma(source: string, options?: { simple?: boolean }): unknown {
    const sql = `PRAGMA ${source}`;
    if (source.includes('=')) {
      try {
        const rows = this.prepare<Record<string, unknown>>(sql).all();
        if (options?.simple) {
          return rows[0] ? Object.values(rows[0])[0] : undefined;
        }
        return rows;
      } catch {
        this.raw.exec(sql);
        return undefined;
      }
    }
    const rows = this.prepare<Record<string, unknown>>(sql).all();
    if (options?.simple) {
      return rows[0] ? Object.values(rows[0])[0] : undefined;
    }
    return rows;
  }

  transaction<TFn extends (...args: never[]) => unknown>(fn: TFn): TFn {
    const wrapped = ((...args: Parameters<TFn>): ReturnType<TFn> => {
      if (this.txDepth === 0) {
        this.raw.exec('BEGIN IMMEDIATE');
        this.txDepth += 1;
        try {
          const result = fn(...args) as ReturnType<TFn>;
          this.txDepth -= 1;
          this.raw.exec('COMMIT');
          return result;
        } catch (err) {
          this.txDepth = 0;
          try {
            this.raw.exec('ROLLBACK');
          } catch {
            // ignore rollback error after fatal engine error
          }
          throw err;
        }
      }

      this.spCounter += 1;
      const spName = `navmark_sp_${this.txDepth}_${this.spCounter}`;
      this.raw.exec(`SAVEPOINT ${spName}`);
      this.txDepth += 1;
      try {
        const result = fn(...args) as ReturnType<TFn>;
        this.txDepth -= 1;
        this.raw.exec(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (err) {
        this.txDepth -= 1;
        try {
          this.raw.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          this.raw.exec(`RELEASE SAVEPOINT ${spName}`);
        } catch {
          // ignore secondary error
        }
        throw err;
      }
    }) as TFn;
    return wrapped;
  }

  backupTo(destinationPath: string): void {
    mkdirSync(dirname(destinationPath), { recursive: true });
    const escaped = destinationPath.replace(/'/g, "''");
    this.raw.exec(`VACUUM INTO '${escaped}'`);
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.raw.close();
  }
}

interface RawBetterSqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface RawBetterSqliteDb {
  readonly name: string;
  readonly open: boolean;
  readonly inTransaction: boolean;
  prepare(sql: string): RawBetterSqliteStatement;
  exec(sql: string): unknown;
  pragma(source: string, options?: { simple?: boolean }): unknown;
  transaction<TFn extends (...args: never[]) => unknown>(fn: TFn): TFn & {
    /** Runs the transaction with `BEGIN IMMEDIATE` instead of the default `BEGIN` (DEFERRED). */
    immediate: TFn;
  };
  close(): void;
}

class BetterSqliteAdapter implements SqliteDatabase {
  readonly driverKind: SqliteDriverKind = 'better-sqlite3';
  private readonly raw: RawBetterSqliteDb;

  constructor(
    BetterDatabase: new (
      filename: string,
      opts?: { readonly?: boolean; fileMustExist?: boolean },
    ) => RawBetterSqliteDb,
    filename: string,
    options: OpenSqliteOptions,
  ) {
    this.raw = new BetterDatabase(filename, {
      readonly: options.readonly === true,
      fileMustExist: options.fileMustExist === true || options.readonly === true,
    });
  }

  get name(): string {
    return this.raw.name;
  }

  get open(): boolean {
    return this.raw.open;
  }

  get inTransaction(): boolean {
    return this.raw.inTransaction;
  }

  prepare<TRow = unknown>(sql: string): SqliteStatement<TRow> {
    const stmt = this.raw.prepare(sql);
    return {
      run: (...params: unknown[]) => stmt.run(...normalizeBindArgs(params)),
      get: (...params: unknown[]) => stmt.get(...normalizeBindArgs(params)) as TRow | undefined,
      all: (...params: unknown[]) => stmt.all(...normalizeBindArgs(params)) as TRow[],
    };
  }

  exec(sql: string): this {
    this.raw.exec(sql);
    return this;
  }

  pragma(source: string, options?: { simple?: boolean }): unknown {
    return this.raw.pragma(source, options);
  }

  transaction<TFn extends (...args: never[]) => unknown>(fn: TFn): TFn {
    const tx = this.raw.transaction(fn);
    // `better-sqlite3`'s bare `transaction(fn)` issues a DEFERRED `BEGIN`, whose read->write
    // upgrade does not honour `busy_timeout` (SQLite returns SQLITE_BUSY immediately). Use
    // `BEGIN IMMEDIATE` so writers queue on the 5s busy timeout instead of failing — this matches
    // the node:sqlite adapter. `tx.immediate` still handles nesting via SAVEPOINT.
    return tx.immediate as TFn;
  }

  backupTo(destinationPath: string): void {
    mkdirSync(dirname(destinationPath), { recursive: true });
    const escaped = destinationPath.replace(/'/g, "''");
    this.raw.exec(`VACUUM INTO '${escaped}'`);
  }

  close(): void {
    if (this.raw.open) {
      this.raw.close();
    }
  }
}

let cachedBetterSqliteCtor:
  | (new (
      filename: string,
      opts?: { readonly?: boolean; fileMustExist?: boolean },
    ) => RawBetterSqliteDb)
  | null
  | undefined;

function loadBetterSqliteCtor() {
  if (cachedBetterSqliteCtor !== undefined) return cachedBetterSqliteCtor;
  try {
    const mod = requireEsm('better-sqlite3') as
      | (new (
          filename: string,
          opts?: { readonly?: boolean; fileMustExist?: boolean },
        ) => RawBetterSqliteDb)
      | {
          default: new (
            filename: string,
            opts?: { readonly?: boolean; fileMustExist?: boolean },
          ) => RawBetterSqliteDb;
        };
    const ctor = typeof mod === 'function' ? mod : mod.default;
    // Smoke probe native addon binding once
    const probe = new ctor(':memory:');
    probe.close();
    cachedBetterSqliteCtor = ctor;
  } catch {
    cachedBetterSqliteCtor = null;
  }
  return cachedBetterSqliteCtor;
}

export function preferredSqliteDriver(override?: SqliteDriverKind): SqliteDriverKind {
  if (override) return override;
  const envPref = process.env.NAVMARK_SQLITE_DRIVER?.trim().toLowerCase();
  if (envPref === 'node' || envPref === 'node:sqlite') return 'node:sqlite';
  if (envPref === 'better-sqlite3' || envPref === 'better') return 'better-sqlite3';
  return loadBetterSqliteCtor() ? 'better-sqlite3' : 'node:sqlite';
}

export function openSqliteDatabase(
  filename: string,
  options: OpenSqliteOptions = {},
): SqliteDatabase {
  if (filename !== ':memory:' && !options.readonly) {
    mkdirSync(dirname(filename), { recursive: true });
  }

  const wanted = preferredSqliteDriver(options.driver);
  let db: SqliteDatabase;

  if (wanted === 'better-sqlite3') {
    const ctor = loadBetterSqliteCtor();
    if (ctor) {
      db = new BetterSqliteAdapter(ctor, filename, options);
    } else {
      db = new NodeSqliteAdapter(filename, options);
    }
  } else {
    db = new NodeSqliteAdapter(filename, options);
  }

  const busyTimeout = options.busyTimeoutMs ?? 5000;
  db.pragma(`busy_timeout = ${Math.max(0, Math.trunc(busyTimeout))}`);

  if (!options.readonly) {
    if (options.enableWal !== false && filename !== ':memory:') {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
    }
    if (options.foreignKeys !== false) {
      db.pragma('foreign_keys = ON');
    }
  }

  return db;
}
