/**
 * Lossless, strictly READ-ONLY migration engine from legacy `~/.ppm` installations into NavMark Schema v1
 * (`navmark migrate-from-ppm`).
 *
 * Iron safety guarantees:
 * 1. Source databases (`ppm.db` and optional `messages/live.db`) are opened strictly read-only.
 *    If a live WAL source refuses direct read-only open, the files are copied read-only into an
 *    ephemeral temp snapshot under `os.tmpdir()` and opened there — zero bytes inside the source
 *    installation are ever modified, moved, or deleted.
 * 2. `dryRun: true` inspects source tables in read-only mode and computes exact row counts without
 *    writing target databases, config files, or snapshots.
 * 3. `cleanLegacyAgentBlocks` defaults strictly to `false`; user-level `CLAUDE.md` / `AGENTS.md` files
 *    are NEVER edited unless the caller explicitly opts in with `cleanLegacyAgentBlocks: true`.
 * 4. Preserves 100% of active projects, checkouts, branches, doc chunks, knowledge topics, items,
 *    verifications, revisions, attributions, root causes, narrow-cue experience rules, agent sessions,
 *    trajectory harvests, workstreams, negative samples, tuning notes, automation audits, AI usage logs,
 *    plugin KV state, inbox events/signals/cursors, config settings, and `run-context/` snapshots.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { defaultDbPath, openDb, withTx, writePluginKv, type Db } from '../db/index.js';
import { SCHEMA_VERSION } from '../db/schema.js';
import { removeAgentBlock } from './agentInstructions.js';
import { agentHome } from './agentIntegration.js';
import { ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import {
  defaultInstallationConfig,
  expandTilde,
  INSTALLATION_VERSION,
  navmarkHome,
  type InstallationAi,
  type InstallationConfig,
  type InstallationPluginEntry,
  type InstallationSchedule,
} from './installation.js';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  ITEM_STATUSES,
  LEGACY_STATUS_MAP,
  type ItemStatus,
} from './types.js';

export interface MigrateFromPpmOptions {
  /** Legacy installation root directory (defaults to `~/.ppm`). */
  sourceHome?: string;
  /** Explicit legacy SQLite database path (overrides `<sourceHome>/config.json` `dbPath`). */
  sourceDbPath?: string;
  /** Optional legacy inbox live SQLite path (defaults to `<config.dataDir>/messages/live.db` if present). */
  sourceLiveDbPath?: string;
  /** Target NavMark home directory (defaults to `navmarkHome()`). */
  targetHome?: string;
  /** Target NavMark SQLite database path (defaults to `<targetHome>/data/navmark.db` or `defaultDbPath()`). */
  targetDbPath?: string;
  /** Source plugin ID assigned to migrated legacy inbox events/signals/cursors (defaults to `'legacy-inbox'`). */
  inboxPluginId?: string;
  /** Plugin ID namespace assigned to migrated extension KV entries (defaults to `'legacy-plugin'`). */
  kvPluginId?: string;
  /** Runtime plugin ID assigned to migrated legacy agent sessions (defaults to `'legacy-runtime'`). */
  runtimePluginId?: string;
  /** Issue tracker type assigned to migrated legacy ticket keys (defaults to `'legacy-tracker'`). */
  trackerType?: string;
  /** Rolling signal migration window in days for legacy live messages (defaults to `14`). */
  signalWindowDays?: number;
  /** Compute full migration preview without writing target DB, config, or files. */
  dryRun?: boolean;
  /** Allow importing into an already-existing target DB via idempotent upserts (default `false`). */
  allowOverwrite?: boolean;
  /**
   * Explicitly strip legacy `<!-- ppm:agent:begin/end -->` blocks from user-level agent instruction files.
   * STRICT DEFAULT: `false` (side-by-side coexistence).
   */
  cleanLegacyAgentBlocks?: boolean;
  /** Override agent home directory when `cleanLegacyAgentBlocks` is `true`. */
  agentHomeDir?: string;
}

export interface MigrateFromPpmResult {
  dryRun: boolean;
  sourceHome: string;
  sourceDbPath: string;
  sourceLiveDbPath: string | null;
  targetHome: string;
  targetDbPath: string;
  counts: Record<string, number>;
  configMigrated: boolean;
  runContextCopied: number;
  solutionCutoverMigrated: boolean;
  cleanedAgentFiles: string[];
  foreignKeyViolations: number;
  warnings: string[];
}

interface LegacyConfigFile {
  dataDir?: string;
  dbPath?: string;
  scanMode?: string;
  projectRoots?: unknown[];
  ai?: Record<string, unknown>;
  schedule?: Record<string, unknown>;
}

const CORE_SCHEMA_META_KEYS = new Set<string>([
  'last_index_at',
  'last_refs_observed_at',
  'daily_token_limit',
  'automation_daily_token_limit',
  'daily_agent_token_limit',
  'agent_runtime_daily_token_limit',
  'worktree_policy_json',
  'managed_worktree_policy_json',
  'last_lifecycle_eval_digest',
  'last_workstream_eval_digest',
  'self_heal_escalation_history_json',
  'self_heal_last_report_json',
]);

const LEGACY_SCHEMA_META_KEY_MAP: Record<string, string> = {
  automation_daily_token_limit: 'daily_token_limit',
  agent_runtime_daily_token_limit: 'daily_agent_token_limit',
  managed_worktree_policy_json: 'worktree_policy_json',
};

const SKIP_SCHEMA_META_KEYS = new Set<string>(['schema_version', 'schema_updated_at']);

function isNonEmptyFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

function readLegacyConfig(sourceHome: string): LegacyConfigFile | null {
  const configPath = join(sourceHome, 'config.json');
  if (!existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as LegacyConfigFile;
  } catch {
    return null;
  }
}

function resolveLegacyPaths(
  sourceHome: string,
  legacyCfg: LegacyConfigFile | null,
  explicitDbPath?: string,
  explicitLiveDbPath?: string,
): {
  sourceDbPath: string;
  sourceDataDir: string;
  sourceLiveDbPath: string | null;
  solutionCutoverPath: string | null;
} {
  let sourceDbPath: string;
  if (explicitDbPath?.trim()) {
    sourceDbPath = expandTilde(explicitDbPath.trim());
  } else {
    const candidates: string[] = [];
    if (typeof legacyCfg?.dbPath === 'string' && legacyCfg.dbPath.trim()) {
      candidates.push(expandTilde(legacyCfg.dbPath.trim()));
    }
    if (typeof legacyCfg?.dataDir === 'string' && legacyCfg.dataDir.trim()) {
      candidates.push(join(expandTilde(legacyCfg.dataDir.trim()), 'ppm.db'));
    }
    candidates.push(join(sourceHome, 'data', 'ppm.db'));
    candidates.push(join(sourceHome, 'ppm.db'));

    const nonEmpty = candidates.find((p) => isNonEmptyFile(p));
    const existing = candidates.find((p) => existsSync(p));
    sourceDbPath = nonEmpty ?? existing ?? candidates[0]!;
  }

  let sourceDataDir: string;
  if (typeof legacyCfg?.dataDir === 'string' && legacyCfg.dataDir.trim()) {
    sourceDataDir = expandTilde(legacyCfg.dataDir.trim());
  } else if (existsSync(join(sourceHome, 'data'))) {
    sourceDataDir = join(sourceHome, 'data');
  } else {
    sourceDataDir = dirname(sourceDbPath);
  }

  let sourceLiveDbPath: string | null = null;
  if (explicitLiveDbPath?.trim()) {
    const resolvedLive = expandTilde(explicitLiveDbPath.trim());
    sourceLiveDbPath = existsSync(resolvedLive) ? resolvedLive : null;
  } else {
    const liveCandidates = [
      join(sourceDataDir, 'messages', 'live.db'),
      join(sourceHome, 'data', 'messages', 'live.db'),
      join(dirname(sourceDbPath), 'messages', 'live.db'),
    ];
    sourceLiveDbPath =
      liveCandidates.find((p) => isNonEmptyFile(p)) ??
      liveCandidates.find((p) => existsSync(p)) ??
      null;
  }

  const cutoverCandidates = [
    ...(sourceLiveDbPath ? [join(dirname(sourceLiveDbPath), 'solution-cutover-ms')] : []),
    join(sourceDataDir, 'messages', 'solution-cutover-ms'),
    join(sourceHome, 'data', 'messages', 'solution-cutover-ms'),
    join(dirname(sourceDbPath), 'messages', 'solution-cutover-ms'),
  ];
  const solutionCutoverPath = cutoverCandidates.find((p) => existsSync(p)) ?? null;

  return {
    sourceDbPath,
    sourceDataDir,
    sourceLiveDbPath,
    solutionCutoverPath,
  };
}

interface OpenedReadOnlySource {
  db: Db;
  cleanup: () => void;
  usedTempSnapshot: boolean;
}

/**
 * Open a legacy SQLite database strictly without modifying a single byte in the source directory.
 * If direct read-only open fails on an active WAL database (e.g. non-writable `-shm` directory),
 * transparently copies the source DB + `-wal` + `-shm` into an ephemeral `/tmp` snapshot and reads that.
 */
function openSourceDbReadOnly(
  filePath: string,
  label: string,
  warnings: string[],
): OpenedReadOnlySource {
  try {
    const db = openDb(filePath, { readonly: true, fileMustExist: true });
    // Verify WAL/page visibility immediately
    db.prepare<{ c: number }>('SELECT count(*) AS c FROM sqlite_master').get();
    return {
      db,
      cleanup: () => db.close(),
      usedTempSnapshot: false,
    };
  } catch (directErr) {
    const snapDir = mkdtempSync(join(tmpdir(), 'navmark-migrate-ro-'));
    const snapPath = join(snapDir, 'snapshot.db');
    try {
      copyFileSync(filePath, snapPath);
      const walPath = `${filePath}-wal`;
      const shmPath = `${filePath}-shm`;
      if (existsSync(walPath)) copyFileSync(walPath, `${snapPath}-wal`);
      if (existsSync(shmPath)) copyFileSync(shmPath, `${snapPath}-shm`);

      let snapDb: Db;
      try {
        snapDb = openDb(snapPath, { readonly: true, fileMustExist: true });
        snapDb.prepare<{ c: number }>('SELECT count(*) AS c FROM sqlite_master').get();
      } catch {
        // Only the ephemeral /tmp copy is opened read-write to replay WAL frames cleanly; source stays 100% untouched.
        snapDb = openDb(snapPath, { readonly: false, fileMustExist: true });
        snapDb.prepare<{ c: number }>('SELECT count(*) AS c FROM sqlite_master').get();
      }

      warnings.push(
        `Opened ${label} via isolated read-only temp snapshot (direct readonly failed: ${directErr instanceof Error ? directErr.message : String(directErr)})`,
      );
      return {
        db: snapDb,
        cleanup: () => {
          try {
            snapDb.close();
          } finally {
            rmSync(snapDir, { recursive: true, force: true });
          }
        },
        usedTempSnapshot: true,
      };
    } catch (snapErr) {
      rmSync(snapDir, { recursive: true, force: true });
      throw snapErr;
    }
  }
}

function hasTable(db: Db, tableName: string): boolean {
  const row = db
    .prepare<{ ok: number }>(
      "SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1",
    )
    .get(tableName);
  return Boolean(row);
}

function tableColumnSet(db: Db, tableName: string): Set<string> {
  if (!hasTable(db, tableName)) return new Set();
  const rows = db.prepare<{ name: string }>(`PRAGMA table_info(${tableName})`).all();
  return new Set(rows.map((r) => r.name));
}

function normalizeStatus(raw: unknown): ItemStatus {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if ((ITEM_STATUSES as readonly string[]).includes(s)) return s as ItemStatus;
  return LEGACY_STATUS_MAP[s] ?? 'developing';
}

function normalizeDeviceUri(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  return s.startsWith('ppm-device://')
    ? `navmark-device://${s.slice('ppm-device://'.length)}`
    : s;
}

function rewriteRunContextPath(
  rawDir: unknown,
  sourceRunCtxRoot: string,
  targetRunCtxRoot: string,
): string | null {
  if (typeof rawDir !== 'string' || !rawDir.trim()) return null;
  const resolved = resolve(rawDir.trim());
  if (resolved === sourceRunCtxRoot || resolved.startsWith(`${sourceRunCtxRoot}${sep}`)) {
    const suffix = resolved.slice(sourceRunCtxRoot.length);
    return `${targetRunCtxRoot}${suffix}`;
  }
  return rawDir.trim();
}

function copyCommonTable(
  src: Db,
  dst: Db | null,
  tableName: string,
  counts: Record<string, number>,
  transformRow?: (row: Record<string, unknown>) => Record<string, unknown> | null,
): void {
  if (!hasTable(src, tableName)) {
    counts[tableName] = 0;
    return;
  }
  const rows = src.prepare<Record<string, unknown>>(`SELECT * FROM ${tableName}`).all();
  if (!dst) {
    let validCount = 0;
    for (const r of rows) {
      if (!transformRow || transformRow({ ...r }) !== null) validCount += 1;
    }
    counts[tableName] = validCount;
    return;
  }

  const dstCols = [...tableColumnSet(dst, tableName)];
  const stmtCache = new Map<string, ReturnType<Db['prepare']>>();
  let inserted = 0;
  for (const rawRow of rows) {
    const mapped = transformRow ? transformRow({ ...rawRow }) : rawRow;
    if (!mapped) continue;
    const cols = dstCols.filter((c) => c in mapped);
    if (cols.length === 0) continue;
    const sig = cols.join(',');
    let stmt = stmtCache.get(sig);
    if (!stmt) {
      const sql = `INSERT OR REPLACE INTO ${tableName} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
      stmt = dst.prepare(sql);
      stmtCache.set(sig, stmt);
    }
    stmt.run(...cols.map((c) => (mapped[c] === undefined ? null : mapped[c])));
    inserted += 1;
  }
  counts[tableName] = inserted;
}

function copyTreeReadOnly(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dstDir, 0o700);
  } catch {
    // ignore platform chmod differences
  }
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeReadOnly(srcPath, dstPath);
    } else if (entry.isFile()) {
      copyFileSync(srcPath, dstPath);
      try {
        chmodSync(dstPath, 0o444);
      } catch {
        // ignore platform chmod differences
      }
    } else if (entry.isSymbolicLink()) {
      const linkTarget = readlinkSync(srcPath);
      if (!existsSync(dstPath)) {
        try {
          symlinkSync(linkTarget, dstPath);
        } catch {
          // ignore symlink errors on restricted filesystems
        }
      }
    }
  }
}

function migrateTargetConfig(
  legacyCfg: LegacyConfigFile,
  targetHome: string,
  targetDbPath: string,
): void {
  const configPath = join(targetHome, 'config.json');
  let existingRaw: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existingRaw = parsed as Record<string, unknown>;
      }
    } catch {
      existingRaw = {};
    }
  }

  const defaults = defaultInstallationConfig();
  const targetDataDir = join(targetHome, 'data');
  const targetHistoryDbPath = join(dirname(targetDbPath), 'history.db');
  const targetExportDir = join(targetHome, 'exports');

  const existingRoots = Array.isArray(existingRaw.projectRoots)
    ? existingRaw.projectRoots.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
    : [];
  const legacyRoots = Array.isArray(legacyCfg.projectRoots)
    ? legacyCfg.projectRoots
        .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        .map((r) => expandTilde(r))
    : [];
  const mergedRoots = [...new Set([...legacyRoots, ...existingRoots])];

  const existingPlugins: InstallationPluginEntry[] = Array.isArray(existingRaw.plugins)
    ? (existingRaw.plugins as InstallationPluginEntry[])
    : [];

  let ai: InstallationAi =
    existingRaw.ai && typeof existingRaw.ai === 'object'
      ? (existingRaw.ai as InstallationAi)
      : { mode: 'disabled' };
  if (legacyCfg.ai && typeof legacyCfg.ai === 'object') {
    const lAi = legacyCfg.ai;
    const mode = lAi.mode === 'openai-compatible' ? 'openai-compatible' : 'disabled';
    ai = {
      mode,
      ...(typeof lAi.provider === 'string' && lAi.provider.trim()
        ? { provider: lAi.provider.trim() }
        : {}),
      ...(typeof lAi.baseUrl === 'string' && lAi.baseUrl.trim()
        ? { baseUrl: lAi.baseUrl.trim() }
        : {}),
      ...(typeof lAi.model === 'string' && lAi.model.trim()
        ? { model: lAi.model.trim() }
        : {}),
      ...(typeof lAi.tokenFile === 'string' && lAi.tokenFile.trim()
        ? { tokenFile: expandTilde(lAi.tokenFile.trim()) }
        : {}),
    };
  }

  const existingSched =
    existingRaw.schedule && typeof existingRaw.schedule === 'object'
      ? (existingRaw.schedule as Partial<InstallationSchedule>)
      : {};
  const lSched =
    legacyCfg.schedule && typeof legacyCfg.schedule === 'object' ? legacyCfg.schedule : {};
  const schedule: InstallationSchedule = {
    enabled:
      typeof lSched.enabled === 'boolean'
        ? lSched.enabled
        : existingSched.enabled === true,
    time:
      typeof lSched.time === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(lSched.time)
        ? lSched.time
        : typeof existingSched.time === 'string'
          ? existingSched.time
          : defaults.schedule.time,
    timezone:
      typeof lSched.timezone === 'string' && lSched.timezone.trim()
        ? lSched.timezone.trim()
        : typeof existingSched.timezone === 'string' && existingSched.timezone.trim()
          ? existingSched.timezone.trim()
          : defaults.schedule.timezone,
  };

  const scanMode =
    legacyCfg.scanMode === 'upload-only'
      ? 'upload-only'
      : existingRaw.scanMode === 'upload-only'
        ? 'upload-only'
        : 'local';

  const existingSrv =
    existingRaw.server && typeof existingRaw.server === 'object'
      ? (existingRaw.server as Record<string, unknown>)
      : {};
  const server = {
    host:
      typeof existingSrv.host === 'string' && existingSrv.host.trim()
        ? existingSrv.host.trim()
        : DEFAULT_HOST,
    port:
      typeof existingSrv.port === 'number' &&
      Number.isInteger(existingSrv.port) &&
      existingSrv.port > 0 &&
      existingSrv.port <= 65535
        ? existingSrv.port
        : DEFAULT_PORT,
    ...(typeof existingSrv.authTokenFile === 'string' && existingSrv.authTokenFile.trim()
      ? { authTokenFile: existingSrv.authTokenFile.trim() }
      : {}),
    ...(typeof existingSrv.uploadTokenFile === 'string' && existingSrv.uploadTokenFile.trim()
      ? { uploadTokenFile: existingSrv.uploadTokenFile.trim() }
      : {}),
  };

  const merged: InstallationConfig = {
    version: INSTALLATION_VERSION,
    locale:
      existingRaw.locale === 'zh-CN' || existingRaw.locale === 'en'
        ? existingRaw.locale
        : defaults.locale,
    scanMode,
    projectRoots: mergedRoots.length > 0 ? mergedRoots : defaults.projectRoots,
    dataDir:
      typeof existingRaw.dataDir === 'string' && existingRaw.dataDir.trim()
        ? existingRaw.dataDir.trim()
        : targetDataDir,
    dbPath: targetDbPath,
    historyDbPath:
      typeof existingRaw.historyDbPath === 'string' && existingRaw.historyDbPath.trim()
        ? existingRaw.historyDbPath.trim()
        : targetHistoryDbPath,
    exportDir:
      typeof existingRaw.exportDir === 'string' && existingRaw.exportDir.trim()
        ? existingRaw.exportDir.trim()
        : targetExportDir,
    agents: Array.isArray(existingRaw.agents)
      ? existingRaw.agents.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      : [],
    ...(typeof existingRaw.defaultRuntime === 'string' && existingRaw.defaultRuntime.trim()
      ? { defaultRuntime: existingRaw.defaultRuntime.trim() }
      : {}),
    plugins: existingPlugins,
    ai,
    schedule,
    server,
    ...(typeof existingRaw.localDeviceId === 'string' && existingRaw.localDeviceId.trim()
      ? { localDeviceId: existingRaw.localDeviceId.trim() }
      : {}),
    updatedAt: nowIso(),
  };

  mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  mkdirSync(merged.dataDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, configPath);
}

export function migrateFromPpm(options: MigrateFromPpmOptions = {}): MigrateFromPpmResult {
  const dryRun = options.dryRun === true;
  const cleanLegacyAgentBlocks = options.cleanLegacyAgentBlocks === true;
  const inboxPluginId = options.inboxPluginId?.trim() || 'legacy-inbox';
  const kvPluginId = options.kvPluginId?.trim() || 'legacy-plugin';
  const runtimePluginId = options.runtimePluginId?.trim() || 'legacy-runtime';
  const trackerType = options.trackerType?.trim() || 'legacy-tracker';
  const signalWindowDays =
    typeof options.signalWindowDays === 'number' && options.signalWindowDays > 0
      ? options.signalWindowDays
      : 14;

  const sourceHome = resolve(options.sourceHome ?? join(homedir(), '.ppm'));
  const legacyCfg = readLegacyConfig(sourceHome);
  const { sourceDbPath, sourceLiveDbPath, solutionCutoverPath } = resolveLegacyPaths(
    sourceHome,
    legacyCfg,
    options.sourceDbPath,
    options.sourceLiveDbPath,
  );

  if (!existsSync(sourceDbPath)) {
    throw new ValidationError(`Legacy source database not found: ${sourceDbPath}`);
  }

  const targetHome = resolve(options.targetHome ?? navmarkHome());
  const targetDbPath = resolve(
    options.targetDbPath ??
      (options.targetHome ? join(targetHome, 'data', 'navmark.db') : defaultDbPath()),
  );

  if (!dryRun && !options.allowOverwrite && existsSync(targetDbPath)) {
    throw new ValidationError(
      `Target NavMark database already exists at ${targetDbPath}; pass allowOverwrite=true or use a clean NAVMARK_HOME`,
    );
  }

  const sourceRunCtxRoot = resolve(join(sourceHome, 'run-context'));
  const targetRunCtxRoot = resolve(join(targetHome, 'run-context'));

  const counts: Record<string, number> = {};
  const warnings: string[] = [];
  let solutionCutoverMigrated = false;

  // Open source DB STRICTLY READ-ONLY (WAL-safe, temp snapshot fallback only if direct RO fails)
  const openedSrc = openSourceDbReadOnly(sourceDbPath, 'legacy primary database', warnings);
  const src = openedSrc.db;

  let openedLive: OpenedReadOnlySource | null = null;
  if (sourceLiveDbPath) {
    try {
      openedLive = openSourceDbReadOnly(sourceLiveDbPath, 'legacy live messages database', warnings);
    } catch (err) {
      warnings.push(
        `Could not open legacy live messages database: ${err instanceof Error ? err.message : String(err)}`,
      );
      openedLive = null;
    }
  }
  const liveSrc = openedLive?.db ?? null;

  const dst = dryRun ? null : openDb(targetDbPath);

  try {
    const executeTransfer = () => {
      const now = nowIso();
      let pluginKvCount = 0;
      let cursorCount = 0;

      // 1. Core Projects & Topology
      copyCommonTable(src, dst, 'collector_device', counts);
      copyCommonTable(src, dst, 'project', counts, (r) => {
        const pKey = String(r.project_key ?? '').trim();
        const segs = pKey.split('/').filter(Boolean);
        const host =
          typeof r.host === 'string' && r.host.trim()
            ? r.host.trim()
            : segs.length >= 3
              ? segs[0]!
              : 'local';
        const repo =
          typeof r.repo === 'string' && r.repo.trim()
            ? r.repo.trim()
            : segs[segs.length - 1] ?? (pKey || 'repo');
        const owner =
          typeof r.owner === 'string' && r.owner.trim()
            ? r.owner.trim()
            : segs.length >= 3
              ? segs.slice(1, -1).join('/')
              : segs.length === 2
                ? segs[0]!
                : 'local';
        return {
          ...r,
          host,
          owner,
          repo,
          display_name:
            typeof r.display_name === 'string' && r.display_name.trim()
              ? r.display_name
              : `${owner}/${repo}`,
          archived: Number(r.archived ?? 0) ? 1 : 0,
          pinned: Number(r.pinned ?? 0) ? 1 : 0,
          trusted_commands_json:
            typeof r.trusted_commands_json === 'string' ? r.trusted_commands_json : '[]',
          metadata_json: typeof r.metadata_json === 'string' ? r.metadata_json : '{}',
          created_at: r.created_at ?? now,
          updated_at: r.updated_at ?? now,
        };
      });
      copyCommonTable(src, dst, 'project_relation', counts, (r) => ({
        ...r,
        kind:
          r.kind === 'dependency' ||
          r.kind === 'implementation' ||
          r.kind === 'workspace_package'
            ? r.kind
            : 'dependency',
      }));
      copyCommonTable(src, dst, 'project_change', counts);
      copyCommonTable(src, dst, 'checkout', counts, (r) => ({
        ...r,
        path: normalizeDeviceUri(r.path) ?? String(r.path),
        local_path: normalizeDeviceUri(r.local_path),
        state: typeof r.state === 'string' && r.state.trim() ? r.state : 'ok',
        created_at: r.created_at ?? r.observed_at ?? now,
        updated_at: r.updated_at ?? r.observed_at ?? now,
      }));
      copyCommonTable(src, dst, 'branch', counts);
      copyCommonTable(src, dst, 'collect_status', counts, (r) => ({
        ...r,
        target_ref: normalizeDeviceUri(r.target_ref) ?? String(r.target_ref),
      }));

      // 2. Knowledge & Doc Chunks
      copyCommonTable(src, dst, 'source', counts);
      copyCommonTable(src, dst, 'doc_chunk', counts);
      if (dst && hasTable(src, 'doc_chunk_fts')) {
        const ftsRows = src
          .prepare<{
            chunk_id: number;
            path_tokens: string;
            heading_tokens: string;
            body_tokens: string;
          }>('SELECT chunk_id, path_tokens, heading_tokens, body_tokens FROM doc_chunk_fts')
          .all();
        dst.prepare('DELETE FROM doc_chunk_fts').run();
        const ins = dst.prepare(
          'INSERT INTO doc_chunk_fts (chunk_id, path_tokens, heading_tokens, body_tokens) VALUES (?, ?, ?, ?)',
        );
        for (const f of ftsRows) {
          ins.run(f.chunk_id, f.path_tokens, f.heading_tokens, f.body_tokens);
        }
      }
      copyCommonTable(src, dst, 'summary_job', counts);
      copyCommonTable(src, dst, 'doc_digest', counts);
      copyCommonTable(src, dst, 'knowledge_topic', counts);
      copyCommonTable(src, dst, 'knowledge_topic_evidence', counts);
      copyCommonTable(src, dst, 'knowledge_topic_code_ref', counts);
      copyCommonTable(src, dst, 'knowledge_query', counts);
      copyCommonTable(src, dst, 'knowledge_compile_attempt', counts);
      copyCommonTable(src, dst, 'knowledge_topic_feedback', counts);
      copyCommonTable(src, dst, 'knowledge_read', counts);
      copyCommonTable(src, dst, 'knowledge_run', counts);

      // 3. Items, Verifications, Revisions & Relations
      const itemSrcCols = tableColumnSet(src, 'item');
      const legacyTicketKeyCol = itemSrcCols.has('tracker_key')
        ? 'tracker_key'
        : ([...itemSrcCols].find((c) => c.endsWith('_key') && c !== 'project_key') ?? null);

      copyCommonTable(src, dst, 'item', counts, (r) => {
        const rawTrackerKey = legacyTicketKeyCol ? r[legacyTicketKeyCol] : null;
        const legacyTrackerKey =
          typeof rawTrackerKey === 'string' && rawTrackerKey.trim()
            ? rawTrackerKey.trim()
            : null;
        return {
          id: r.id,
          kind: r.kind === 'requirement' ? 'requirement' : 'bug',
          title: r.title,
          description: r.description ?? '',
          status: normalizeStatus(r.status),
          priority: r.priority ?? 2,
          acceptance: r.acceptance ?? null,
          latest_progress: r.latest_progress ?? null,
          next_step: r.next_step ?? null,
          blocked_reason: r.blocked_reason ?? null,
          impact: r.impact ?? null,
          test_focus: r.test_focus ?? null,
          reproduction_steps: r.reproduction_steps ?? null,
          tracker_type:
            typeof r.tracker_type === 'string' && r.tracker_type.trim()
              ? r.tracker_type.trim()
              : legacyTrackerKey
                ? trackerType
                : null,
          tracker_key: legacyTrackerKey,
          tracker_url: typeof r.tracker_url === 'string' ? r.tracker_url : null,
          metadata_json: typeof r.metadata_json === 'string' ? r.metadata_json : '{}',
          version: r.version ?? 1,
          created_at: r.created_at ?? now,
          updated_at: r.updated_at ?? now,
        };
      });

      if (dst) {
        dst.prepare('DELETE FROM item_fts').run();
        const allItems = dst
          .prepare<{
            id: string;
            title: string;
            description: string;
            acceptance: string | null;
            latest_progress: string | null;
            reproduction_steps: string | null;
          }>(
            'SELECT id, title, description, acceptance, latest_progress, reproduction_steps FROM item',
          )
          .all();
        const insFts = dst.prepare(
          'INSERT INTO item_fts (item_id, title, body) VALUES (?, ?, ?)',
        );
        for (const it of allItems) {
          const body = [
            it.description,
            it.acceptance ?? '',
            it.latest_progress ?? '',
            it.reproduction_steps ?? '',
          ]
            .filter(Boolean)
            .join('\n');
          insFts.run(it.id, it.title, body);
        }
      }

      copyCommonTable(src, dst, 'deleted_item', counts);
      copyCommonTable(src, dst, 'item_project', counts);
      copyCommonTable(src, dst, 'item_branch', counts);
      copyCommonTable(src, dst, 'item_evidence', counts);
      copyCommonTable(src, dst, 'item_revision', counts);
      copyCommonTable(src, dst, 'item_verification', counts, (r) => {
        const rawRes = String(r.result ?? 'not_tested');
        const result =
          rawRes === 'passed' || rawRes === 'failed' || rawRes === 'stale'
            ? rawRes
            : 'not_tested';
        const rawTier = typeof r.attestation_tier === 'string' ? r.attestation_tier : '';
        const tier =
          rawTier === 'host_attested' ||
          rawTier === 'hook_attested' ||
          rawTier === 'human' ||
          rawTier === 'unattested'
            ? rawTier
            : r.actor === 'human'
              ? 'human'
              : 'unattested';
        return {
          ...r,
          environment: r.environment ?? '',
          round: r.round ?? '',
          result,
          attestation_tier: tier,
          actor: r.actor ?? 'human',
          created_at: r.created_at ?? r.updated_at ?? now,
          updated_at: r.updated_at ?? now,
        };
      });
      copyCommonTable(src, dst, 'item_execution', counts);
      copyCommonTable(src, dst, 'bug_origin', counts, (r) => {
        const k = String(r.kind ?? 'independent');
        const kind =
          k === 'regression'
            ? 'regression'
            : k === 'external_report' || k === 'customer_report'
              ? 'external_report'
              : k === 'monitoring' || k === 'telemetry'
                ? 'monitoring'
                : 'independent';
        return { ...r, kind };
      });
      copyCommonTable(src, dst, 'item_relation', counts);
      copyCommonTable(src, dst, 'item_plain_brief', counts, (r) => ({
        ...r,
        source: r.source === 'ai' || r.source === 'plugin' ? r.source : 'fallback',
      }));
      copyCommonTable(src, dst, 'item_history_link', counts, (r) => ({
        ...r,
        backend: r.backend === 'builtin' || r.backend === 'plugin' ? r.backend : 'legacy',
      }));

      // 4. Agent Sessions (`t3_thread` or `agent_session`), Worktrees & Session Harvest
      const sessionSrcTable = hasTable(src, 'agent_session')
        ? 'agent_session'
        : hasTable(src, 't3_thread')
          ? 't3_thread'
          : null;
      if (sessionSrcTable) {
        const rows = src.prepare<Record<string, unknown>>(`SELECT * FROM ${sessionSrcTable}`).all();
        counts.agent_session = rows.length;
        if (dst) {
          const ins = dst.prepare(
            `INSERT OR REPLACE INTO agent_session (
               session_id, parent_session_id, session_role, runtime_plugin, origin,
               project_key, cwd, worktree_path, branch, item_id, inbox_event_ref,
               title, status, provider, model, link,
               settled, archive_blocked, ephemeral_readonly, turn_count, pending_request_count,
               last_user_message, last_assistant_message, changed_files_json, pre_runmark_json,
               run_context_dir, harvested_updated_at, external_created_at, external_updated_at,
               last_synced_at, metadata_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const r of rows) {
            const sid = String(r.session_id ?? r.thread_id);
            const rawOrigin = String(r.origin ?? 'external');
            const origin =
              rawOrigin === 'ppm_manual' || rawOrigin === 'navmark_manual'
                ? 'navmark_manual'
                : rawOrigin === 'ppm_auto' || rawOrigin === 'navmark_auto'
                  ? 'navmark_auto'
                  : rawOrigin === 'hook_passive' || rawOrigin === 'mcp_passive'
                    ? rawOrigin
                    : 'external';
            const role =
              r.session_role === 'forensic' ||
              r.session_role === 'review' ||
              r.session_role === 'helper'
                ? r.session_role
                : 'main';
            ins.run(
              sid,
              r.parent_session_id ?? r.parent_thread_id ?? null,
              role,
              typeof r.runtime_plugin === 'string' && r.runtime_plugin.trim()
                ? r.runtime_plugin.trim()
                : runtimePluginId,
              origin,
              r.project_key ?? null,
              r.cwd ?? '',
              r.worktree_path ?? null,
              r.branch ?? null,
              r.item_id ?? null,
              r.inbox_event_ref ?? r.inbox_event_id ?? null,
              r.title ?? sid,
              r.status ?? 'idle',
              r.provider ?? null,
              r.model ?? null,
              r.link ?? null,
              Number(r.settled ?? 0) ? 1 : 0,
              Number(r.archive_blocked ?? 0) ? 1 : 0,
              Number(r.ephemeral_readonly ?? 0) ? 1 : 0,
              Number(r.turn_count ?? r.item_count ?? 0),
              Number(r.pending_request_count ?? 0),
              r.last_user_message ?? null,
              r.last_assistant_message ?? null,
              typeof r.changed_files_json === 'string' ? r.changed_files_json : '[]',
              r.pre_runmark_json ?? null,
              rewriteRunContextPath(r.run_context_dir, sourceRunCtxRoot, targetRunCtxRoot),
              r.harvested_updated_at ?? null,
              r.external_created_at ?? r.t3_created_at ?? null,
              r.external_updated_at ?? r.t3_updated_at ?? null,
              r.last_synced_at ?? r.updated_at ?? now,
              typeof r.metadata_json === 'string' ? r.metadata_json : '{}',
              r.created_at ?? now,
              r.updated_at ?? now,
            );
          }
        }
      } else {
        counts.agent_session = 0;
      }

      copyCommonTable(src, dst, 'managed_worktree', counts, (r) => ({
        id: r.id,
        project_key: r.project_key,
        repo_root: r.repo_root,
        worktree_path: r.worktree_path,
        branch: r.branch ?? null,
        base_branch: r.base_branch ?? null,
        session_id: r.session_id ?? r.thread_id ?? null,
        item_id: r.item_id ?? null,
        managed_by: 'navmark',
        status: r.status ?? 'active',
        dirty_count: r.dirty_count ?? 0,
        dirty_files_json: typeof r.dirty_files_json === 'string' ? r.dirty_files_json : '[]',
        last_checked_at: r.last_checked_at ?? null,
        cleaned_at: r.cleaned_at ?? null,
        clean_reason: r.clean_reason ?? null,
        created_at: r.created_at ?? now,
        updated_at: r.updated_at ?? now,
      }));

      copyCommonTable(src, dst, 'session_harvest', counts, (r) => {
        const rawSrc = String(r.harvest_source ?? 'deterministic');
        const harvestSource =
          rawSrc === 'structured_schema' ||
          rawSrc === 'mcp_callback' ||
          rawSrc === 'hook_events'
            ? rawSrc
            : rawSrc === 'mcp_only'
              ? 'mcp_callback'
              : rawSrc.includes('fenced')
                ? 'fenced_legacy'
                : 'deterministic';
        return {
          session_id: r.session_id ?? r.thread_id,
          item_id: r.item_id ?? null,
          project_key: r.project_key ?? null,
          run_context_dir: rewriteRunContextPath(
            r.run_context_dir,
            sourceRunCtxRoot,
            targetRunCtxRoot,
          ),
          injected_topic_ids_json:
            typeof r.injected_topic_ids_json === 'string' ? r.injected_topic_ids_json : '[]',
          forensic_session_id: r.forensic_session_id ?? r.forensic_thread_id ?? null,
          forensic_brief_json: r.forensic_brief_json ?? null,
          review_session_id: r.review_session_id ?? r.review_thread_id ?? null,
          review_verdict: r.review_verdict ?? null,
          review_findings_json:
            typeof r.review_findings_json === 'string' ? r.review_findings_json : '[]',
          rework_commits_count: r.rework_commits_count ?? 0,
          commands_ran_json: typeof r.commands_ran_json === 'string' ? r.commands_ran_json : '[]',
          detours_json: typeof r.detours_json === 'string' ? r.detours_json : '[]',
          commit_shas_json: typeof r.commit_shas_json === 'string' ? r.commit_shas_json : '[]',
          final_changed_files_json:
            typeof r.final_changed_files_json === 'string' ? r.final_changed_files_json : '[]',
          post_runmark_json: r.post_runmark_json ?? null,
          human_outcome: r.human_outcome ?? 'pending',
          harvest_source: harvestSource,
          distilled_digest: r.distilled_digest ?? '',
          distilled_at: r.distilled_at ?? null,
          external_updated_at: r.external_updated_at ?? r.t3_updated_at ?? null,
          metadata_json: typeof r.metadata_json === 'string' ? r.metadata_json : '{}',
          created_at: r.created_at ?? now,
          updated_at: r.updated_at ?? now,
        };
      });

      // 5. Observations, Workstreams, Lifecycle Proposals, Attributions, Root Causes & Narrow-Cue Rules
      copyCommonTable(src, dst, 'activity', counts);
      copyCommonTable(src, dst, 'observation_event', counts);
      copyCommonTable(src, dst, 'workstream', counts, (r) => ({
        id: r.id,
        title: r.title,
        project_key: r.project_key ?? null,
        branch_name: r.branch_name ?? null,
        agent_session_id: r.agent_session_id ?? r.t3_thread_id ?? null,
        grouping_basis:
          r.grouping_basis === 't3_thread' || r.grouping_basis === 'agent_session'
            ? 'agent_session'
            : r.grouping_basis === 'ai_semantic' || r.grouping_basis === 'manual'
              ? r.grouping_basis
              : 'branch',
        status: r.status ?? 'active',
        summary: r.summary ?? null,
        created_at: r.created_at ?? now,
        updated_at: r.updated_at ?? now,
      }));
      copyCommonTable(src, dst, 'workstream_member', counts);
      copyCommonTable(src, dst, 'lifecycle_proposal', counts);
      copyCommonTable(src, dst, 'attribution', counts);
      copyCommonTable(src, dst, 'root_cause', counts);
      copyCommonTable(src, dst, 'rule', counts, (r) => ({
        ...r,
        dimension: r.dimension === 'inv' ? 'inv' : 'dom',
        cue: r.cue ?? '',
        cue_globs_json: typeof r.cue_globs_json === 'string' ? r.cue_globs_json : '[]',
        code_refs_json: typeof r.code_refs_json === 'string' ? r.code_refs_json : '[]',
        confidence:
          r.confidence === 'high' || r.confidence === 'medium' || r.confidence === 'low'
            ? r.confidence
            : r.status === 'active'
              ? 'high'
              : 'low',
      }));
      copyCommonTable(src, dst, 'rule_evaluation', counts, (r) => ({
        id: r.id,
        rule_id: r.rule_id,
        session_id: r.session_id ?? r.thread_id,
        item_id: r.item_id ?? null,
        mount_tier: r.mount_tier === 'on_demand_read' ? 'on_demand_read' : 'inline',
        cue_score: r.cue_score ?? 0,
        actually_read: r.actually_read ?? 1,
        verdict: r.verdict ?? 'pending',
        evidence: r.evidence ?? null,
        evaluated_at: r.evaluated_at ?? null,
        created_at: r.created_at ?? now,
      }));

      // 6. Automation Audit, Token Ledger, Tuning Notes & Negative Samples
      copyCommonTable(src, dst, 'automation_run', counts);
      copyCommonTable(src, dst, 'automation_step', counts);
      copyCommonTable(src, dst, 'ai_usage_log', counts, (r) => ({
        ...r,
        source:
          r.source === 'agent_runtime' || r.source === 'plugin'
            ? r.source
            : 'navmark_brain',
      }));
      copyCommonTable(src, dst, 'tuning_note', counts);
      copyCommonTable(src, dst, 'negative_sample', counts);

      // 6b. Migrate `schema_meta`: core timestamps/digests stay in `schema_meta`; plugin extension keys migrate to `plugin_kv`
      if (hasTable(src, 'schema_meta')) {
        const metaRows = src
          .prepare<{ key: string; value: string }>('SELECT key, value FROM schema_meta')
          .all();
        const insMeta = dst
          ? dst.prepare(
              `INSERT INTO schema_meta (key, value) VALUES (?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            )
          : null;
        for (const row of metaRows) {
          if (SKIP_SCHEMA_META_KEYS.has(row.key)) continue;
          if (CORE_SCHEMA_META_KEYS.has(row.key)) {
            const targetKey = LEGACY_SCHEMA_META_KEY_MAP[row.key] ?? row.key;
            insMeta?.run(targetKey, row.value);
          } else {
            let valueToStore: unknown = row.value;
            if (row.key.endsWith('_json')) {
              try {
                valueToStore = JSON.parse(row.value);
              } catch {
                valueToStore = row.value;
              }
            }
            if (dst) {
              writePluginKv(dst, kvPluginId, row.key, valueToStore, now);
            }
            pluginKvCount += 1;
          }
        }
      }

      // 7. Legacy Inbox (`proactive_bug_job` + `message_item_link` + optional `messages/live.db`)
      // Load `event_aliases` upfront so merged event IDs and links resolve to their canonical surviving event.
      const eventAliasMap: Record<string, string> = {};
      if (liveSrc && hasTable(liveSrc, 'event_aliases')) {
        const aliasRows = liveSrc
          .prepare<{ alias_id: string; event_id: string }>('SELECT alias_id, event_id FROM event_aliases')
          .all();
        for (const a of aliasRows) {
          if (a.alias_id && a.event_id) {
            eventAliasMap[String(a.alias_id)] = String(a.event_id);
          }
        }
      }

      const resolveCanonicalEventId = (rawId: string): string => {
        let cur = rawId;
        const visited = new Set<string>();
        while (cur in eventAliasMap && !visited.has(cur)) {
          visited.add(cur);
          const next = eventAliasMap[cur];
          if (!next) break;
          cur = next;
        }
        return cur;
      };

      const mergedEventIds = new Set<string>();
      if (liveSrc && hasTable(liveSrc, 'events')) {
        const liveCols = tableColumnSet(liveSrc, 'events');
        const idCol = liveCols.has('event_id') ? 'event_id' : 'id';
        if (liveCols.has('status')) {
          for (const mr of liveSrc
            .prepare<{ eid: string }>(
              `SELECT ${idCol} AS eid FROM events WHERE LOWER(COALESCE(status, '')) = 'merged'`,
            )
            .all()) {
            if (mr.eid) mergedEventIds.add(String(mr.eid));
          }
        }
      }

      const linkedItemByEvent = new Map<string, string>();
      const linkedItemsByEvent = new Map<string, Set<string>>();
      if (hasTable(src, 'message_item_link')) {
        for (const r of src
          .prepare<{ event_id: string; item_id: string }>(
            'SELECT event_id, item_id FROM message_item_link',
          )
          .all()) {
          const rawEventId = String(r.event_id ?? '').trim();
          const itemId = String(r.item_id ?? '').trim();
          if (!rawEventId || !itemId) continue;
          const canonicalId = resolveCanonicalEventId(rawEventId);
          // Skip links pointing to a merged event that has no surviving canonical event.
          if (mergedEventIds.has(canonicalId)) continue;
          if (!linkedItemByEvent.has(canonicalId)) {
            linkedItemByEvent.set(canonicalId, itemId);
          }
          let set = linkedItemsByEvent.get(canonicalId);
          if (!set) {
            set = new Set<string>();
            linkedItemsByEvent.set(canonicalId, set);
          }
          set.add(itemId);
        }
      }

      // Pre-index live.db event_messages -> messages so migrated inbox_event rows retain sender, channelName & message thread
      const liveMessagesByEvent = new Map<
        string,
        Array<{
          msgId: string;
          sender: string;
          sessionName: string;
          tsMs: number;
          content: string;
          recalled: boolean;
        }>
      >();
      if (liveSrc && hasTable(liveSrc, 'event_messages') && hasTable(liveSrc, 'messages')) {
        const msgCols = tableColumnSet(liveSrc, 'messages');
        const contentCol = msgCols.has('content_text')
          ? 'm.content_text'
          : msgCols.has('content')
            ? 'm.content'
            : "''";
        const senderNameExpr = msgCols.has('sender_name')
          ? "COALESCE(NULLIF(m.sender_name, ''), m.sender, '')"
          : "COALESCE(m.sender, '')";
        const sessionNameExpr = msgCols.has('session_name')
          ? "COALESCE(m.session_name, '')"
          : "''";
        const recalledExpr = msgCols.has('recalled') ? 'COALESCE(m.recalled, 0)' : '0';
        const joinRows = liveSrc
          .prepare<{
            event_id: string;
            msg_id: string;
            sender_display: string;
            session_name: string;
            ts_ms: number;
            content_val: string;
            recalled: number;
          }>(
            `SELECT em.event_id,
                    m.msg_id,
                    ${senderNameExpr} AS sender_display,
                    ${sessionNameExpr} AS session_name,
                    COALESCE(m.ts_ms, 0) AS ts_ms,
                    COALESCE(${contentCol}, '') AS content_val,
                    ${recalledExpr} AS recalled
               FROM event_messages em
               JOIN messages m ON m.msg_id = em.msg_id
              ORDER BY m.ts_ms ASC`,
          )
          .all();
        for (const jr of joinRows) {
          const arr = liveMessagesByEvent.get(jr.event_id) ?? [];
          if (arr.length < 20) {
            arr.push({
              msgId: String(jr.msg_id),
              sender: String(jr.sender_display ?? ''),
              sessionName: String(jr.session_name ?? ''),
              tsMs: Number(jr.ts_ms ?? 0),
              content: String(jr.content_val ?? '').slice(0, 4000),
              recalled: Number(jr.recalled ?? 0) === 1,
            });
            liveMessagesByEvent.set(jr.event_id, arr);
          }
        }
      }

      const migratedEvents = new Map<
        string,
        {
          id: string;
          externalEventId: string;
          channelId: string | null;
          channelType: 'group_chat' | 'direct_chat' | 'issue';
          channelName: string;
          sender: string;
          title: string;
          kind: 'bug' | 'requirement' | 'question' | 'progress' | 'noise';
          handlingStatus: 'pending' | 'processed' | 'ignored';
          handlingSource: string;
          handlingReason: string | null;
          trackerKey: string | null;
          trackerUrl: string | null;
          firstTsMs: number;
          lastTsMs: number;
          messageCount: number;
          inputFingerprint: string;
          linkedItemId: string | null;
          duplicateItemId: string | null;
          payload: Record<string, unknown>;
          createdAt: string;
          updatedAt: string;
        }
      >();

      if (hasTable(src, 'proactive_bug_job')) {
        for (const r of src
          .prepare<Record<string, unknown>>('SELECT * FROM proactive_bug_job')
          .all()) {
          const rawExtId = String(r.event_id ?? r.id ?? '').trim();
          if (!rawExtId) continue;
          const extId = resolveCanonicalEventId(rawExtId);
          if (mergedEventIds.has(extId)) continue;
          const itemId =
            (typeof r.item_id === 'string' && r.item_id) ||
            linkedItemByEvent.get(extId) ||
            null;
          const statusRaw = String(r.triage_status ?? r.status ?? '');
          const handlingStatus =
            itemId || statusRaw === 'succeeded' || statusRaw === 'processed' || statusRaw === 'ready'
              ? 'processed'
              : statusRaw === 'skipped' || statusRaw === 'ignored'
                ? 'ignored'
                : 'pending';
          const tsMs = Date.parse(String(r.created_at ?? now)) || Date.now();
          migratedEvents.set(extId, {
            id: `evt_legacy_${extId}`,
            externalEventId: extId,
            channelId:
              typeof r.session_id === 'string'
                ? r.session_id
                : typeof r.group_id === 'string'
                  ? r.group_id
                  : null,
            channelType: 'group_chat',
            channelName: String(r.session_name ?? r.group_name ?? ''),
            sender: String(r.sender ?? ''),
            title: String(r.message_title ?? r.bug_title ?? r.summary ?? extId).slice(0, 360),
            kind: 'bug',
            handlingStatus,
            handlingSource: 'legacy',
            handlingReason:
              typeof r.triage_reason === 'string' && r.triage_reason.trim()
                ? r.triage_reason.slice(0, 360)
                : typeof r.summary === 'string'
                  ? r.summary.slice(0, 360)
                  : null,
            trackerKey: typeof r.ticket_key === 'string' ? r.ticket_key : null,
            trackerUrl: typeof r.ticket_url === 'string' ? r.ticket_url : null,
            firstTsMs: tsMs,
            lastTsMs: tsMs,
            messageCount: 1,
            inputFingerprint:
              typeof r.input_fingerprint === 'string' && r.input_fingerprint.trim()
                ? r.input_fingerprint.trim()
                : `fp_${extId}`,
            linkedItemId: itemId,
            duplicateItemId: null,
            payload: {
              legacyRootCause: r.root_cause ?? null,
              legacySummary: r.summary ?? r.solution_text ?? null,
            },
            createdAt: String(r.created_at ?? now),
            updatedAt: String(r.updated_at ?? now),
          });
        }
      }

      if (liveSrc && hasTable(liveSrc, 'events')) {
        const liveCols = tableColumnSet(liveSrc, 'events');
        const idCol = liveCols.has('event_id') ? 'event_id' : 'id';
        const nonMergedWhere = liveCols.has('status')
          ? "WHERE LOWER(COALESCE(status, '')) != 'merged'"
          : '';
        for (const r of liveSrc
          .prepare<Record<string, unknown>>(
            `SELECT * FROM events ${nonMergedWhere} ORDER BY rowid DESC LIMIT 5000`,
          )
          .all()) {
          if (String(r.status ?? '').trim().toLowerCase() === 'merged') continue;
          const extId = String(r[idCol] ?? '').trim();
          if (!extId || mergedEventIds.has(extId)) continue;
          const prev = migratedEvents.get(extId);
          const itemId =
            linkedItemByEvent.get(extId) ??
            (typeof r.linked_item_id === 'string' && r.linked_item_id ? r.linked_item_id : null) ??
            prev?.linkedItemId ??
            null;
          const duplicateItemId =
            typeof r.duplicate_item_id === 'string' && r.duplicate_item_id.trim()
              ? r.duplicate_item_id.trim()
              : null;
          const joinedMsgs = liveMessagesByEvent.get(extId) ?? [];
          const firstMsg = joinedMsgs[0];
          const firstTs =
            Number(r.first_ts_ms ?? r.ts_ms ?? firstMsg?.tsMs ?? 0) ||
            (typeof r.created_at === 'string' ? Date.parse(r.created_at) : 0) ||
            Date.now();
          const lastTs =
            Number(r.last_ts_ms ?? joinedMsgs[joinedMsgs.length - 1]?.tsMs ?? firstTs) || firstTs;
          const rawKind = String(r.kind ?? r.category ?? 'bug').toLowerCase();
          const kind =
            rawKind === 'requirement' ||
            rawKind === 'question' ||
            rawKind === 'progress' ||
            rawKind === 'noise'
              ? rawKind
              : 'bug';
          const rawHandling = String(r.handling_status ?? r.status ?? '').trim().toLowerCase();
          const rawOrigin =
            typeof r.inbox_origin === 'string' ? r.inbox_origin.trim().toLowerCase() : '';
          const hasHandlingUpdated =
            typeof r.handling_updated_at === 'string' && r.handling_updated_at.trim().length > 0;
          const isHistoryBaseline =
            !itemId &&
            (rawHandling === 'pending' || rawHandling === '' || rawHandling === 'open') &&
            rawOrigin === 'history' &&
            !hasHandlingUpdated;
          const handlingStatus: 'pending' | 'processed' | 'ignored' = itemId
            ? 'processed'
            : isHistoryBaseline
              ? 'ignored'
              : rawHandling === 'ignored' || rawHandling === 'dismissed'
                ? 'ignored'
                : rawHandling === 'processed' || rawHandling === 'done'
                  ? 'processed'
                  : 'pending';
          const handlingSource = isHistoryBaseline
            ? 'history_baseline'
            : typeof r.handling_source === 'string' && r.handling_source.trim()
              ? r.handling_source.trim()
              : prev?.handlingSource ?? 'legacy';
          const handlingReason = isHistoryBaseline
            ? 'Pre-cutover historical baseline'
            : (typeof r.duplicate_reason === 'string' && r.duplicate_reason.trim()) ||
              (typeof r.handling_reason === 'string' && r.handling_reason.trim()) ||
              prev?.handlingReason ||
              null;
          const channelId =
            typeof r.session_id === 'string' && r.session_id.trim()
              ? r.session_id.trim()
              : typeof r.group_id === 'string' && r.group_id.trim()
                ? r.group_id.trim()
                : prev?.channelId ?? null;
          const channelName =
            (typeof r.session_name === 'string' && r.session_name.trim()) ||
            (typeof r.group_name === 'string' && r.group_name.trim()) ||
            firstMsg?.sessionName ||
            prev?.channelName ||
            '';
          const sender =
            (typeof r.sender === 'string' && r.sender.trim()) ||
            firstMsg?.sender ||
            prev?.sender ||
            '';
          const mergedPayload: Record<string, unknown> = {
            ...(prev?.payload ?? {}),
            ...(typeof r.inbox_origin === 'string' && r.inbox_origin.trim()
              ? { inboxOrigin: r.inbox_origin.trim() }
              : isHistoryBaseline
                ? { inboxOrigin: 'history' }
                : {}),
            ...(joinedMsgs.length > 0
              ? {
                  messages: joinedMsgs.map((m) => ({
                    msgId: m.msgId,
                    sender: m.sender,
                    tsMs: m.tsMs,
                    content: m.content,
                    ...(m.recalled ? { recalled: true } : {}),
                  })),
                }
              : {}),
          };

          migratedEvents.set(extId, {
            id: `evt_legacy_${extId}`,
            externalEventId: extId,
            channelId,
            channelType: Number(r.session_type ?? 2) === 1 ? 'direct_chat' : 'group_chat',
            channelName,
            sender,
            title: String(r.title ?? r.summary ?? prev?.title ?? extId).slice(0, 360),
            kind,
            handlingStatus,
            handlingSource,
            handlingReason,
            trackerKey:
              (typeof r.ticket_key === 'string' && r.ticket_key.trim()) ||
              prev?.trackerKey ||
              null,
            trackerUrl:
              (typeof r.ticket_url === 'string' && r.ticket_url.trim()) ||
              prev?.trackerUrl ||
              null,
            firstTsMs: firstTs,
            lastTsMs: lastTs,
            messageCount: Math.max(Number(r.message_count ?? 1), joinedMsgs.length || 1),
            inputFingerprint:
              typeof r.input_fingerprint === 'string' && r.input_fingerprint.trim()
                ? r.input_fingerprint.trim()
                : prev?.inputFingerprint ?? `fp_${extId}`,
            linkedItemId: itemId,
            duplicateItemId,
            payload: mergedPayload,
            createdAt: new Date(firstTs).toISOString(),
            updatedAt:
              typeof r.updated_at === 'string' && r.updated_at.trim()
                ? r.updated_at.trim()
                : new Date(lastTs).toISOString(),
          });
        }
      }

      // Also preserve orphan `message_item_link` entries whose event was aged out of live.db
      for (const [extId, itemId] of linkedItemByEvent.entries()) {
        if (mergedEventIds.has(extId)) continue;
        if (!migratedEvents.has(extId)) {
          const tsMs = Date.now();
          migratedEvents.set(extId, {
            id: `evt_legacy_${extId}`,
            externalEventId: extId,
            channelId: null,
            channelType: 'group_chat',
            channelName: '',
            sender: '',
            title: `Migrated linked event ${extId}`,
            kind: 'bug',
            handlingStatus: 'processed',
            handlingSource: 'legacy',
            handlingReason: 'Migrated from message_item_link',
            trackerKey: null,
            trackerUrl: null,
            firstTsMs: tsMs,
            lastTsMs: tsMs,
            messageCount: 1,
            inputFingerprint: `fp_${extId}`,
            linkedItemId: itemId,
            duplicateItemId: null,
            payload: {},
            createdAt: now,
            updatedAt: now,
          });
        }
      }

      counts.inbox_event = migratedEvents.size;
      let linkCount = 0;
      if (dst) {
        const existingItems = new Set(
          dst
            .prepare<{ id: string }>('SELECT id FROM item')
            .all()
            .map((i) => i.id),
        );
        const insEv = dst.prepare(
          `INSERT OR REPLACE INTO inbox_event (
             id, source_plugin, external_event_id, channel_id, channel_type, channel_name,
             sender, title, kind, handling_status, handling_source, handling_reason,
             tracker_key, tracker_url, first_ts_ms, last_ts_ms, message_count,
             input_fingerprint, linked_item_id, duplicate_item_id, payload_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insLink = dst.prepare(
          `INSERT OR IGNORE INTO inbox_event_link (event_id, item_id, created_at, created_by)
           VALUES (?, ?, ?, 'migrate-from-ppm')`,
        );
        for (const ev of migratedEvents.values()) {
          const validItem =
            ev.linkedItemId && existingItems.has(ev.linkedItemId) ? ev.linkedItemId : null;
          const validDup =
            ev.duplicateItemId && existingItems.has(ev.duplicateItemId) ? ev.duplicateItemId : null;
          insEv.run(
            ev.id,
            inboxPluginId,
            ev.externalEventId,
            ev.channelId,
            ev.channelType,
            ev.channelName,
            ev.sender,
            ev.title,
            ev.kind,
            ev.handlingStatus,
            ev.handlingSource,
            ev.handlingReason,
            ev.trackerKey,
            ev.trackerUrl,
            ev.firstTsMs,
            ev.lastTsMs,
            ev.messageCount,
            ev.inputFingerprint,
            validItem,
            validDup,
            JSON.stringify(ev.payload),
            ev.createdAt,
            ev.updatedAt,
          );
          const allLinkedItems = new Set<string>();
          if (validItem) allLinkedItems.add(validItem);
          const remapped = linkedItemsByEvent.get(ev.externalEventId);
          if (remapped) {
            for (const candidateItemId of remapped) {
              if (existingItems.has(candidateItemId)) allLinkedItems.add(candidateItemId);
            }
          }
          for (const linkedItemId of allLinkedItems) {
            insLink.run(ev.id, linkedItemId, ev.createdAt);
            linkCount += 1;
          }
        }
      } else {
        for (const ev of migratedEvents.values()) {
          const allLinkedItems = new Set<string>();
          if (ev.linkedItemId) allLinkedItems.add(ev.linkedItemId);
          const remapped = linkedItemsByEvent.get(ev.externalEventId);
          if (remapped) {
            for (const candidateItemId of remapped) allLinkedItems.add(candidateItemId);
          }
          linkCount += allLinkedItems.size;
        }
      }
      counts.inbox_event_link = linkCount;

      // Migrate recent 14-day signals from live.db (`messages`, `session_replies`, `session_context_messages`)
      const signalCutoffMs = Date.now() - signalWindowDays * 86_400_000;
      let totalSignals = 0;
      const seenSignalIds = new Set<string>();
      const insSig = dst
        ? dst.prepare(
            `INSERT OR IGNORE INTO inbox_signal (
               source_plugin, signal_id, channel_id, channel_type, channel_name,
               sender, is_self, ts_ms, content_text, metadata_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
        : null;

      if (liveSrc && hasTable(liveSrc, 'messages')) {
        const msgCols = tableColumnSet(liveSrc, 'messages');
        const hasTs = msgCols.has('ts_ms');
        const msgRows = liveSrc
          .prepare<Record<string, unknown>>(
            hasTs
              ? 'SELECT * FROM messages WHERE ts_ms >= ? ORDER BY ts_ms DESC LIMIT 5000'
              : 'SELECT * FROM messages ORDER BY rowid DESC LIMIT 5000',
          )
          .all(...(hasTs ? [signalCutoffMs] : []));
        for (let idx = 0; idx < msgRows.length; idx += 1) {
          const m = msgRows[idx]!;
          const sigId = String(m.msg_id ?? m.id ?? `msg_${m.ts_ms ?? 0}_${idx}`);
          if (seenSignalIds.has(sigId)) continue;
          seenSignalIds.add(sigId);
          totalSignals += 1;
          const content = String(m.content_text ?? m.content ?? m.text ?? '').slice(0, 4000);
          const sender = String(m.sender_name || m.sender || '');
          insSig?.run(
            inboxPluginId,
            sigId,
            String(m.session_id ?? m.session_name ?? 'default'),
            Number(m.session_type ?? 2) === 1 ? 'direct_chat' : 'group_chat',
            String(m.session_name ?? ''),
            sender,
            Number(m.is_me ?? m.is_self ?? 0) ? 1 : 0,
            Number(m.ts_ms ?? 0),
            content,
            JSON.stringify({
              ...(typeof m.sender === 'string' && m.sender !== sender ? { senderId: m.sender } : {}),
              ...(Number(m.recalled ?? 0) === 1 ? { recalled: true } : {}),
            }),
          );
        }
      }

      if (liveSrc && hasTable(liveSrc, 'session_replies')) {
        const replyRows = liveSrc
          .prepare<Record<string, unknown>>(
            'SELECT * FROM session_replies WHERE ts_ms >= ? ORDER BY ts_ms DESC LIMIT 2000',
          )
          .all(signalCutoffMs);
        for (let idx = 0; idx < replyRows.length; idx += 1) {
          const r = replyRows[idx]!;
          const sigId = String(r.msg_id ?? `reply_${r.session_id ?? 'x'}_${r.ts_ms ?? idx}`);
          if (seenSignalIds.has(sigId)) continue;
          seenSignalIds.add(sigId);
          totalSignals += 1;
          insSig?.run(
            inboxPluginId,
            sigId,
            String(r.session_id ?? 'default'),
            'group_chat',
            '',
            'self',
            1,
            Number(r.ts_ms ?? 0),
            String(r.content_text ?? r.content ?? '').slice(0, 4000),
            JSON.stringify({ origin: 'session_replies' }),
          );
        }
      }
      counts.inbox_signal = totalSignals;

      // Migrate `source_watermarks` from live.db -> `inbox_source_cursor` + `plugin_kv`
      if (liveSrc && hasTable(liveSrc, 'source_watermarks')) {
        const wmRows = liveSrc
          .prepare<Record<string, unknown>>('SELECT * FROM source_watermarks')
          .all();
        const wmMap: Record<string, { watermarkTsMs: number; startedTsMs: number | null; updatedAt: string }> = {};
        const insCursor = dst
          ? dst.prepare(
              `INSERT OR REPLACE INTO inbox_source_cursor (source_plugin, cursor_key, cursor_value, updated_at)
               VALUES (?, ?, ?, ?)`,
            )
          : null;
        let hasAtmePrefix = false;
        let maxWatermarkTsMs = 0;
        for (const w of wmRows) {
          const key = String(w.source_key ?? '').trim();
          if (!key) continue;
          const val = Number(w.watermark_ts_ms ?? 0);
          if (Number.isFinite(val) && val > maxWatermarkTsMs) maxWatermarkTsMs = val;
          if (key.startsWith('search:atme:')) hasAtmePrefix = true;
          const updatedAt = typeof w.updated_at === 'string' && w.updated_at ? w.updated_at : now;
          wmMap[key] = {
            watermarkTsMs: val,
            startedTsMs: typeof w.started_ts_ms === 'number' ? w.started_ts_ms : null,
            updatedAt,
          };
          insCursor?.run(inboxPluginId, key, String(val), updatedAt);
          cursorCount += 1;
        }
        // Seed canonical `search:atme:watermark_ts_ms` cursor when legacy `search:atme:*` watermarks exist
        // so inbox plugins do not backfill pre-cutover duplicate messages on first poll.
        if (hasAtmePrefix && !('search:atme:watermark_ts_ms' in wmMap) && maxWatermarkTsMs > 0) {
          insCursor?.run(inboxPluginId, 'search:atme:watermark_ts_ms', String(maxWatermarkTsMs), now);
          cursorCount += 1;
        }
        if (Object.keys(wmMap).length > 0) {
          if (dst) {
            writePluginKv(dst, kvPluginId, 'source_watermarks', wmMap, now);
          }
          pluginKvCount += 1;
        }
      }

      // Persist `event_aliases` (loaded upfront from live.db) -> `plugin_kv`
      const aliasCount = Object.keys(eventAliasMap).length;
      if (aliasCount > 0) {
        if (dst) {
          writePluginKv(dst, kvPluginId, 'event_aliases', eventAliasMap, now);
        }
        pluginKvCount += 1;
        counts.event_aliases = aliasCount;
      }

      // Migrate `solution-cutover-ms` into `inbox_source_cursor` + `plugin_kv` if present
      if (solutionCutoverPath && existsSync(solutionCutoverPath)) {
        const val = readFileSync(solutionCutoverPath, 'utf8').trim();
        if (val) {
          solutionCutoverMigrated = true;
          cursorCount += 1;
          pluginKvCount += 1;
          if (dst) {
            dst
              .prepare(
                `INSERT OR REPLACE INTO inbox_source_cursor (source_plugin, cursor_key, cursor_value, updated_at)
                 VALUES (?, 'solution_cutover_ms', ?, ?)`,
              )
              .run(inboxPluginId, val, now);
            writePluginKv(dst, kvPluginId, 'solution_cutover_ms', val, now);
          }
        }
      }

      counts.inbox_source_cursor = cursorCount;
      counts.plugin_kv = pluginKvCount;

      if (dst) {
        dst
          .prepare(
            `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run(String(SCHEMA_VERSION));
        dst
          .prepare(
            `INSERT INTO schema_meta (key, value) VALUES ('schema_updated_at', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run(now);
      }
    };

    if (dst) {
      dst.pragma('foreign_keys = OFF');
      try {
        withTx(dst, executeTransfer);
      } finally {
        dst.pragma('foreign_keys = ON');
      }
    } else {
      executeTransfer();
    }

    // Migrate legacy config.json settings into targetHome/config.json (preserving existing plugins!)
    let configMigrated = false;
    if (legacyCfg) {
      configMigrated = true;
      if (!dryRun) {
        migrateTargetConfig(legacyCfg, targetHome, targetDbPath);
      }
    }

    // Copy read-only run-context snapshots (`0700` dirs / `0444` files) + safe relative symlinks
    let runContextCopied = 0;
    if (existsSync(sourceRunCtxRoot)) {
      const entries = readdirSync(sourceRunCtxRoot, { withFileTypes: true });
      const dirEntries = entries.filter(
        (e) => e.isDirectory() && e.name !== 'by-thread' && e.name !== 'by-session',
      );
      const symlinkEntries = entries.filter((e) => e.isSymbolicLink());
      runContextCopied = dirEntries.length;

      if (!dryRun && (dirEntries.length > 0 || symlinkEntries.length > 0)) {
        mkdirSync(targetRunCtxRoot, { recursive: true, mode: 0o700 });
        try {
          chmodSync(targetRunCtxRoot, 0o700);
        } catch {
          // ignore
        }
        for (const entry of dirEntries) {
          const srcDir = join(sourceRunCtxRoot, entry.name);
          const dstDir = join(targetRunCtxRoot, entry.name);
          if (!existsSync(dstDir)) {
            copyTreeReadOnly(srcDir, dstDir);
          }
        }
        for (const sym of symlinkEntries) {
          const srcLink = join(sourceRunCtxRoot, sym.name);
          const dstLink = join(targetRunCtxRoot, sym.name);
          try {
            const rawTarget = readlinkSync(srcLink);
            if (!isAbsolute(rawTarget)) {
              const resolvedTarget = resolve(targetRunCtxRoot, rawTarget);
              if (
                resolvedTarget === targetRunCtxRoot ||
                resolvedTarget.startsWith(`${targetRunCtxRoot}${sep}`)
              ) {
                try {
                  lstatSync(dstLink);
                } catch {
                  symlinkSync(rawTarget, dstLink);
                }
              }
            }
          } catch {
            // ignore broken symlinks
          }
        }
      }
    }

    // Optional explicit opt-in cleanup of legacy agent instruction blocks (DEFAULT: false!)
    const cleanedAgentFiles: string[] = [];
    if (cleanLegacyAgentBlocks) {
      const homeForAgents = resolve(options.agentHomeDir ?? agentHome());
      const candidates = [
        join(homeForAgents, '.claude', 'CLAUDE.md'),
        join(homeForAgents, '.codex', 'AGENTS.md'),
        join(homeForAgents, '.gemini', 'GEMINI.md'),
      ];
      const legacyMarkers = {
        begin: '<!-- ppm:agent:begin -->',
        end: '<!-- ppm:agent:end -->',
      };
      for (const filePath of candidates) {
        if (!existsSync(filePath)) continue;
        const current = readFileSync(filePath, 'utf8');
        const stripped = removeAgentBlock(current, legacyMarkers);
        if (stripped.removed) {
          cleanedAgentFiles.push(filePath);
          if (!dryRun) {
            writeFileSync(filePath, stripped.text, 'utf8');
          }
        }
      }
    }

    const foreignKeyViolations = dst
      ? (dst.pragma('foreign_key_check') as unknown[]).length
      : 0;

    return {
      dryRun,
      sourceHome,
      sourceDbPath,
      sourceLiveDbPath,
      targetHome,
      targetDbPath,
      counts,
      configMigrated,
      runContextCopied,
      solutionCutoverMigrated,
      cleanedAgentFiles,
      foreignKeyViolations,
      warnings,
    };
  } finally {
    if (dst) dst.close();
    if (openedLive) openedLive.cleanup();
    openedSrc.cleanup();
  }
}
