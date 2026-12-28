/**
 * NavMark user-level installation & configuration (`~/.navmark/config.json`).
 *
 * Strict isolation invariants:
 * - Default port: `4790` (`127.0.0.1:4790`), never `4780`.
 * - Respects `NAVMARK_HOME` (for `~/.navmark` override), `NAVMARK_AGENT_HOME` (for isolated
 *   test harnesses targeting `~/.claude` / `~/.codex` / `~/.gemini`), `NAVMARK_DATA_DIR`,
 *   `NAVMARK_DB`, `NAVMARK_HISTORY_DB`, `NAVMARK_EXPORT_DIR`, `NAVMARK_ROOTS`.
 * - Zero hardcoded company project directories; auto-detects existing standard developer roots
 *   (`~/code`, `~/projects`, `~/repos`, `~/workspace`, `~/dev`) or current working repo parent.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { findAiPreset } from '../shared/aiPresets.js';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  EVAL_DIFFICULTY_TIERS,
  EVAL_MODEL_FAMILIES,
  type EvalDifficultyTier,
  type EvalJudgeConfig,
  type EvalModelFamily,
  type InstallationEvalConfig,
  type InstallationOutboxConfig,
  type LocaleCode,
} from './types.js';

export const INSTALLATION_VERSION = 1;
export const DEFAULT_EVAL_DAILY_TOKEN_LIMIT = 1_500_000;
export const DEFAULT_EVAL_IDLE_MINUTES = 20;
export const DEFAULT_EVAL_AUTO_ESCALATE_DAILY_LIMIT = 2;
export const DEFAULT_OUTBOX_MAX_L2_PER_HOUR = 3;

export const DEFAULT_CANDIDATE_ROOTS = [
  '~/code',
  '~/projects',
  '~/repos',
  '~/workspace',
  '~/dev',
] as const;

export const DEFAULT_LAUNCH_TARGETS = ['claude', 'codex', 'cursor', 'windsurf'] as const;
export type AgentTarget = 'claude' | 'codex' | 'gemini' | 'cursor' | 'windsurf';

export interface InstallationProactive {
  enabled: boolean;
}

export type InstallationScanMode = 'local' | 'upload-only';
export type InstallationAiMode = 'disabled' | 'openai-compatible';

export interface InstallationAi {
  mode: InstallationAiMode;
  provider?: string;
  baseUrl?: string;
  model?: string;
  tokenFile?: string;
}

export interface InstallationSchedule {
  enabled: boolean;
  time: string;
  timezone: string;
}

export interface InstallationServer {
  host: string;
  port: number;
  authTokenFile?: string;
  uploadTokenFile?: string;
}

export interface InstallationOrcaConfig {
  binary?: string;
  defaultAgent?: string;
  defaultModel?: string;
  defaultEffort?: string;
  reviewAgent?: string;
  reviewModel?: string;
  reviewEffort?: string;
  surface?: 'chat' | 'terminal';
}

export interface InstallationPluginEntry {
  package: string;
  options?: Record<string, unknown>;
}

export interface InstallationConfig {
  version: number;
  locale: LocaleCode;
  scanMode: InstallationScanMode;
  projectRoots: string[];
  dataDir: string;
  dbPath: string;
  historyDbPath: string;
  exportDir: string;
  agents: string[];
  defaultRuntime?: string;
  orca?: InstallationOrcaConfig;
  plugins: InstallationPluginEntry[];
  ai: InstallationAi;
  eval?: InstallationEvalConfig;
  outbox?: InstallationOutboxConfig;
  schedule: InstallationSchedule;
  server: InstallationServer;
  localDeviceId?: string;
  updatedAt: string;
}

export interface InstallationView {
  initialized: boolean;
  home: string;
  configPath: string;
  config: InstallationConfig | null;
}

export function expandTilde(rawPath: string, home: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return resolve(home);
  if (trimmed.startsWith('~/')) return resolve(home, trimmed.slice(2));
  return resolve(trimmed);
}

function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    if (existsSync(cur)) {
      try {
        const realBase = realpathSync(cur);
        return tail.length > 0 ? join(realBase, ...tail) : realBase;
      } catch {
        return abs;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(basename(cur));
    cur = parent;
  }
}

/**
 * When `NAVMARK_HOME` is explicitly overridden to a directory other than `~/.navmark`,
 * rebase any config path residing under the default `~/.navmark` prefix onto the active
 * `NAVMARK_HOME`, while preserving explicit non-default custom paths.
 */
function rebaseHomePath(rawPath: string, userHome: string = homedir()): string {
  const resolved = expandTilde(rawPath, userHome);
  const envHome = process.env.NAVMARK_HOME?.trim();
  if (!envHome) return resolved;

  const activeHome = installationHome(userHome);
  const canonicalActiveHome = canonicalizePath(activeHome);
  const canonicalResolved = canonicalizePath(resolved);

  const prefixes = [resolve(userHome, '.navmark')];
  const osDefault = resolve(homedir(), '.navmark');
  if (osDefault !== prefixes[0]) {
    prefixes.push(osDefault);
  }

  for (const defaultHome of prefixes) {
    const canonicalDefaultHome = canonicalizePath(defaultHome);
    if (activeHome === defaultHome || canonicalActiveHome === canonicalDefaultHome) {
      continue;
    }
    if (resolved === defaultHome || canonicalResolved === canonicalDefaultHome) {
      return activeHome;
    }
    if (resolved.startsWith(`${defaultHome}${sep}`)) {
      return join(activeHome, resolved.slice(defaultHome.length + 1));
    }
    if (canonicalResolved.startsWith(`${canonicalDefaultHome}${sep}`)) {
      return join(activeHome, canonicalResolved.slice(canonicalDefaultHome.length + 1));
    }
  }
  return resolved;
}

export function installationHome(userHome: string = homedir()): string {
  const envHome = process.env.NAVMARK_HOME?.trim();
  if (envHome) return expandTilde(envHome, userHome);
  return resolve(userHome, '.navmark');
}

export function agentHomeDir(userHome: string = homedir()): string {
  const envAgentHome = process.env.NAVMARK_AGENT_HOME?.trim();
  if (envAgentHome) return expandTilde(envAgentHome, userHome);
  return resolve(userHome);
}

export const navmarkHome = installationHome;
export const navmarkAgentHome = agentHomeDir;

export function installationConfigPath(userHome: string = homedir()): string {
  return join(installationHome(userHome), 'config.json');
}

export function fastProjectCacheDir(userHome: string = homedir()): string {
  return join(installationHome(userHome), 'cache', 'projects');
}

export function fastProjectCachePath(cwd: string, userHome: string = homedir()): string {
  const digest = createHash('sha256').update(resolve(cwd)).digest('hex').slice(0, 24);
  return join(fastProjectCacheDir(userHome), `${digest}.json`);
}

export function detectDefaultProjectRoots(
  userHome: string = homedir(),
  cwd: string = process.cwd(),
): string[] {
  const roots = new Set<string>();
  for (const candidate of DEFAULT_CANDIDATE_ROOTS) {
    const abs = expandTilde(candidate, userHome);
    if (existsSync(abs)) roots.add(abs);
  }

  // If running inside a Git repo whose parent directory exists, include the parent or repo root
  let cur = resolve(cwd);
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(cur, '.git'))) {
      const parent = dirname(cur);
      if (parent && parent !== '/' && parent !== resolve(userHome)) {
        roots.add(parent);
      } else {
        roots.add(cur);
      }
      break;
    }
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }

  if (roots.size === 0) {
    roots.add(expandTilde('~/code', userHome));
  }
  return [...roots];
}

export function detectSystemLocale(): LocaleCode {
  const envLocale = (
    process.env.NAVMARK_LOCALE ??
    process.env.LC_ALL ??
    process.env.LC_MESSAGES ??
    process.env.LANG ??
    ''
  ).toLowerCase();
  if (envLocale.startsWith('zh')) return 'zh-CN';
  return 'en';
}

export function defaultEvalConfig(): InstallationEvalConfig {
  return {
    enabled: true,
    idleMinutes: DEFAULT_EVAL_IDLE_MINUTES,
    minDifficultyForJudges: 'L2',
    dailyTokenLimit: DEFAULT_EVAL_DAILY_TOKEN_LIMIT,
    cliCrossJudge: false,
    judges: [],
    autoEscalateMustFix: false,
    autoEscalateDailyLimit: DEFAULT_EVAL_AUTO_ESCALATE_DAILY_LIMIT,
  };
}

export function normalizeEvalConfig(
  raw: unknown,
  userHome: string = homedir(),
): InstallationEvalConfig {
  const base = defaultEvalConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled;
  const idleMinutes =
    typeof obj.idleMinutes === 'number' &&
    Number.isFinite(obj.idleMinutes) &&
    obj.idleMinutes >= 1 &&
    obj.idleMinutes <= 240
      ? Math.round(obj.idleMinutes)
      : base.idleMinutes;
  const minDifficultyForJudges: EvalDifficultyTier =
    typeof obj.minDifficultyForJudges === 'string' &&
    (EVAL_DIFFICULTY_TIERS as readonly string[]).includes(obj.minDifficultyForJudges)
      ? (obj.minDifficultyForJudges as EvalDifficultyTier)
      : base.minDifficultyForJudges;
  const dailyTokenLimit =
    typeof obj.dailyTokenLimit === 'number' &&
    Number.isSafeInteger(obj.dailyTokenLimit) &&
    obj.dailyTokenLimit >= 0
      ? obj.dailyTokenLimit
      : base.dailyTokenLimit;
  const cliCrossJudge = obj.cliCrossJudge === true;
  const autoEscalateMustFix =
    typeof obj.autoEscalateMustFix === 'boolean'
      ? obj.autoEscalateMustFix
      : (base.autoEscalateMustFix ?? false);
  const autoEscalateDailyLimit =
    typeof obj.autoEscalateDailyLimit === 'number' &&
    Number.isSafeInteger(obj.autoEscalateDailyLimit) &&
    obj.autoEscalateDailyLimit >= 0 &&
    obj.autoEscalateDailyLimit <= 20
      ? obj.autoEscalateDailyLimit
      : (base.autoEscalateDailyLimit ?? DEFAULT_EVAL_AUTO_ESCALATE_DAILY_LIMIT);

  const judges: EvalJudgeConfig[] = [];
  if (Array.isArray(obj.judges)) {
    const seenIds = new Set<string>();
    for (const item of obj.judges.slice(0, 16)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const kind =
        rec.kind === 'openai-compatible' ||
        rec.kind === 'claude-cli' ||
        rec.kind === 'codex-cli'
          ? rec.kind
          : 'openai-compatible';
      const model = typeof rec.model === 'string' ? rec.model.trim() : '';
      if (!model) continue;
      const id =
        typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim().slice(0, 80)
          : `${kind}:${model}`.slice(0, 80);
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const presetId =
        typeof rec.preset === 'string' && rec.preset.trim() ? rec.preset.trim() : undefined;
      const preset = findAiPreset(presetId);
      const baseUrl =
        typeof rec.baseUrl === 'string' && rec.baseUrl.trim()
          ? rec.baseUrl.trim()
          : preset?.baseUrl || undefined;
      const envVar =
        typeof rec.envVar === 'string' && rec.envVar.trim()
          ? rec.envVar.trim()
          : preset?.envVar || undefined;
      const tokenFile =
        typeof rec.tokenFile === 'string' && rec.tokenFile.trim()
          ? rebaseHomePath(rec.tokenFile.trim(), userHome)
          : undefined;
      const family =
        typeof rec.family === 'string' &&
        (EVAL_MODEL_FAMILIES as readonly string[]).includes(rec.family)
          ? (rec.family as EvalModelFamily)
          : undefined;

      judges.push({
        id,
        kind,
        model,
        ...(presetId ? { preset: presetId } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(envVar ? { envVar } : {}),
        ...(tokenFile ? { tokenFile } : {}),
        ...(family ? { family } : {}),
      });
    }
  }

  return {
    enabled,
    idleMinutes,
    minDifficultyForJudges,
    dailyTokenLimit,
    cliCrossJudge,
    judges,
    autoEscalateMustFix,
    autoEscalateDailyLimit,
  };
}

export function defaultOutboxConfig(): InstallationOutboxConfig {
  return {
    desktopNotify: true,
    maxL2PerHour: DEFAULT_OUTBOX_MAX_L2_PER_HOUR,
  };
}

export function normalizeOutboxConfig(raw: unknown): InstallationOutboxConfig {
  const base = defaultOutboxConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  const desktopNotify =
    typeof obj.desktopNotify === 'boolean' ? obj.desktopNotify : base.desktopNotify;
  const maxL2PerHour =
    typeof obj.maxL2PerHour === 'number' &&
    Number.isSafeInteger(obj.maxL2PerHour) &&
    obj.maxL2PerHour >= 0 &&
    obj.maxL2PerHour <= 60
      ? obj.maxL2PerHour
      : base.maxL2PerHour;
  return { desktopNotify, maxL2PerHour };
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function defaultInstallationConfig(userHome: string = homedir()): InstallationConfig {
  const navHome = installationHome(userHome);
  const envDataDir = process.env.NAVMARK_DATA_DIR?.trim();
  const dataDir = envDataDir ? expandTilde(envDataDir, userHome) : join(navHome, 'data');
  const envExportDir = process.env.NAVMARK_EXPORT_DIR?.trim();
  const exportDir = envExportDir ? expandTilde(envExportDir, userHome) : join(navHome, 'exports');
  let tz = 'UTC';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    tz = 'UTC';
  }
  return {
    version: INSTALLATION_VERSION,
    locale: detectSystemLocale(),
    scanMode: 'local',
    projectRoots: detectDefaultProjectRoots(userHome),
    dataDir,
    dbPath: join(dataDir, 'navmark.db'),
    historyDbPath: join(dataDir, 'history.db'),
    exportDir,
    agents: [],
    plugins: [],
    ai: { mode: 'disabled' },
    eval: defaultEvalConfig(),
    outbox: defaultOutboxConfig(),
    schedule: {
      enabled: false,
      time: '03:30',
      timezone: tz,
    },
    server: {
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
    },
    updatedAt: new Date().toISOString(),
  };
}

function normalizeConfig(raw: Record<string, unknown>, userHome: string): InstallationConfig {
  const base = defaultInstallationConfig(userHome);
  const locale: LocaleCode = raw.locale === 'zh-CN' || raw.locale === 'en' ? raw.locale : base.locale;
  const scanMode: InstallationScanMode =
    raw.scanMode === 'upload-only' ? 'upload-only' : 'local';

  const projectRoots = Array.isArray(raw.projectRoots)
    ? raw.projectRoots
        .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        .map((r) => expandTilde(r, userHome))
    : base.projectRoots;

  const envDataDir = process.env.NAVMARK_DATA_DIR?.trim();
  const envDb = process.env.NAVMARK_DB?.trim();
  const envHistDb = process.env.NAVMARK_HISTORY_DB?.trim();
  const envExportDir = process.env.NAVMARK_EXPORT_DIR?.trim();

  const dataDir = envDataDir
    ? expandTilde(envDataDir, userHome)
    : typeof raw.dataDir === 'string' && raw.dataDir.trim()
      ? rebaseHomePath(raw.dataDir, userHome)
      : base.dataDir;
  const dbPath = envDb
    ? envDb === ':memory:'
      ? ':memory:'
      : expandTilde(envDb, userHome)
    : envDataDir
      ? join(dataDir, 'navmark.db')
      : typeof raw.dbPath === 'string' && raw.dbPath.trim()
        ? rebaseHomePath(raw.dbPath, userHome)
        : join(dataDir, 'navmark.db');
  const historyDbPath = envHistDb
    ? envHistDb === ':memory:'
      ? ':memory:'
      : expandTilde(envHistDb, userHome)
    : envDataDir
      ? join(dataDir, 'history.db')
      : typeof raw.historyDbPath === 'string' && raw.historyDbPath.trim()
        ? rebaseHomePath(raw.historyDbPath, userHome)
        : dbPath === ':memory:'
          ? join(dataDir, 'history.db')
          : join(dirname(dbPath), 'history.db');
  const exportDir = envExportDir
    ? expandTilde(envExportDir, userHome)
    : typeof raw.exportDir === 'string' && raw.exportDir.trim()
      ? rebaseHomePath(raw.exportDir, userHome)
      : base.exportDir;

  const agents = Array.isArray(raw.agents)
    ? raw.agents.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
    : [];

  const plugins: InstallationPluginEntry[] = Array.isArray(raw.plugins)
    ? raw.plugins.flatMap((entry) => {
        if (typeof entry === 'string' && entry.trim()) {
          return [{ package: entry.trim() }];
        }
        if (entry && typeof entry === 'object' && typeof (entry as { package?: unknown }).package === 'string') {
          const pkg = ((entry as { package: string }).package).trim();
          if (!pkg) return [];
          const opts = (entry as { options?: unknown }).options;
          return [
            {
              package: pkg,
              ...(opts && typeof opts === 'object' && !Array.isArray(opts)
                ? { options: opts as Record<string, unknown> }
                : {}),
            },
          ];
        }
        return [];
      })
    : [];

  const rawAi = raw.ai && typeof raw.ai === 'object' ? (raw.ai as Record<string, unknown>) : {};
  const ai: InstallationAi = {
    mode: rawAi.mode === 'openai-compatible' ? 'openai-compatible' : 'disabled',
    ...(typeof rawAi.provider === 'string' && rawAi.provider.trim()
      ? { provider: rawAi.provider.trim() }
      : {}),
    ...(typeof rawAi.baseUrl === 'string' && rawAi.baseUrl.trim() ? { baseUrl: rawAi.baseUrl.trim() } : {}),
    ...(typeof rawAi.model === 'string' && rawAi.model.trim() ? { model: rawAi.model.trim() } : {}),
    ...(typeof rawAi.tokenFile === 'string' && rawAi.tokenFile.trim()
      ? { tokenFile: rebaseHomePath(rawAi.tokenFile, userHome) }
      : {}),
  };

  const rawSched =
    raw.schedule && typeof raw.schedule === 'object'
      ? (raw.schedule as Record<string, unknown>)
      : {};
  const schedule: InstallationSchedule = {
    enabled: rawSched.enabled === true,
    time:
      typeof rawSched.time === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(rawSched.time)
        ? rawSched.time
        : base.schedule.time,
    timezone:
      typeof rawSched.timezone === 'string' && isValidTimeZone(rawSched.timezone)
        ? rawSched.timezone.trim()
        : base.schedule.timezone,
  };

  const rawSrv =
    raw.server && typeof raw.server === 'object' ? (raw.server as Record<string, unknown>) : {};
  const portNum =
    typeof rawSrv.port === 'number' && Number.isInteger(rawSrv.port) && rawSrv.port > 0 && rawSrv.port <= 65535
      ? rawSrv.port
      : DEFAULT_PORT;
  const server: InstallationServer = {
    host: typeof rawSrv.host === 'string' && rawSrv.host.trim() ? rawSrv.host.trim() : DEFAULT_HOST,
    port: portNum,
    ...(typeof rawSrv.authTokenFile === 'string' && rawSrv.authTokenFile.trim()
      ? { authTokenFile: rebaseHomePath(rawSrv.authTokenFile, userHome) }
      : {}),
    ...(typeof rawSrv.uploadTokenFile === 'string' && rawSrv.uploadTokenFile.trim()
      ? { uploadTokenFile: rebaseHomePath(rawSrv.uploadTokenFile, userHome) }
      : {}),
  };

  const evalCfg = normalizeEvalConfig(raw.eval, userHome);
  const outboxCfg = normalizeOutboxConfig(raw.outbox);

  let orca: InstallationOrcaConfig | undefined;
  if (raw.orca && typeof raw.orca === 'object' && !Array.isArray(raw.orca)) {
    const o = raw.orca as Record<string, unknown>;
    const normalizedOrca: InstallationOrcaConfig = {};
    if (typeof o.binary === 'string' && o.binary.trim()) normalizedOrca.binary = o.binary.trim();
    if (typeof o.defaultAgent === 'string' && o.defaultAgent.trim()) {
      normalizedOrca.defaultAgent = o.defaultAgent.trim();
    }
    if (typeof o.defaultModel === 'string' && o.defaultModel.trim()) {
      normalizedOrca.defaultModel = o.defaultModel.trim();
    }
    if (typeof o.defaultEffort === 'string' && o.defaultEffort.trim()) {
      normalizedOrca.defaultEffort = o.defaultEffort.trim();
    }
    if (typeof o.reviewAgent === 'string' && o.reviewAgent.trim()) {
      normalizedOrca.reviewAgent = o.reviewAgent.trim();
    }
    if (typeof o.reviewModel === 'string' && o.reviewModel.trim()) {
      normalizedOrca.reviewModel = o.reviewModel.trim();
    }
    if (typeof o.reviewEffort === 'string' && o.reviewEffort.trim()) {
      normalizedOrca.reviewEffort = o.reviewEffort.trim();
    }
    if (o.surface === 'chat' || o.surface === 'terminal') {
      normalizedOrca.surface = o.surface;
    }
    if (Object.keys(normalizedOrca).length > 0) {
      orca = normalizedOrca;
    }
  }

  return {
    version: INSTALLATION_VERSION,
    locale,
    scanMode,
    projectRoots,
    dataDir,
    dbPath,
    historyDbPath,
    exportDir,
    agents,
    ...(typeof raw.defaultRuntime === 'string' && raw.defaultRuntime.trim()
      ? { defaultRuntime: raw.defaultRuntime.trim() }
      : {}),
    ...(orca ? { orca } : {}),
    plugins,
    ai,
    eval: evalCfg,
    outbox: outboxCfg,
    schedule,
    server,
    ...(typeof raw.localDeviceId === 'string' && raw.localDeviceId.trim()
      ? { localDeviceId: raw.localDeviceId.trim() }
      : {}),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
  };
}

export function readInstallation(userHome: string = homedir()): InstallationView {
  const home = installationHome(userHome);
  const configPath = join(home, 'config.json');
  if (!existsSync(configPath)) {
    return { initialized: false, home, configPath, config: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { initialized: false, home, configPath, config: null };
    }
    return {
      initialized: true,
      home,
      configPath,
      config: normalizeConfig(parsed as Record<string, unknown>, userHome),
    };
  } catch {
    return { initialized: false, home, configPath, config: null };
  }
}

export function writeInstallation(
  patch: Partial<InstallationConfig>,
  userHome: string = homedir(),
): InstallationConfig {
  const existing = readInstallation(userHome).config ?? defaultInstallationConfig(userHome);
  const merged = normalizeConfig(
    {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    } as unknown as Record<string, unknown>,
    userHome,
  );

  const home = installationHome(userHome);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(merged.dataDir, { recursive: true, mode: 0o700 });

  const configPath = join(home, 'config.json');
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, configPath);
  return merged;
}

export const initializeInstallation = writeInstallation;

export function configuredClientDir(userHome: string = homedir()): string {
  return join(installationHome(userHome), 'client');
}

export function writeSecretFile(filePath: string, secret: string): void {
  const abs = resolve(filePath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore Windows chmod differences
  }
  const tmp = `${abs}.${process.pid}.tmp`;
  writeFileSync(tmp, `${secret.trim()}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, abs);
  chmodSync(abs, 0o600);
}

export function managedAiSecretsDir(userHome: string = homedir()): string {
  return join(installationHome(userHome), 'secrets');
}

export function managedAiTokenPath(userHome: string = homedir()): string {
  return join(managedAiSecretsDir(userHome), 'ai.token');
}

export function isManagedAiTokenPath(filePath: string, userHome: string = homedir()): boolean {
  const secretsDir = resolve(managedAiSecretsDir(userHome));
  const resolved = resolve(expandTilde(filePath, userHome));
  return resolved === join(secretsDir, 'ai.token') || resolved.startsWith(`${secretsDir}${sep}`);
}

export function writeManagedAiKey(secret: string, userHome: string = homedir()): string {
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new Error('API key cannot be empty');
  }
  const target = managedAiTokenPath(userHome);
  writeSecretFile(target, trimmed);
  return target;
}

export function clearManagedAiKey(
  currentTokenFile?: string,
  userHome: string = homedir(),
): boolean {
  let deleted = false;
  const managedPath = managedAiTokenPath(userHome);
  if (existsSync(managedPath)) {
    unlinkSync(managedPath);
    deleted = true;
  }
  if (
    currentTokenFile &&
    isManagedAiTokenPath(currentTokenFile, userHome) &&
    resolve(expandTilde(currentTokenFile, userHome)) !== resolve(managedPath)
  ) {
    const extraPath = resolve(expandTilde(currentTokenFile, userHome));
    if (existsSync(extraPath)) {
      unlinkSync(extraPath);
      deleted = true;
    }
  }
  return deleted;
}

export function configuredDbPath(_fallbackRoot?: string, userHome: string = homedir()): string {
  const envDb = process.env.NAVMARK_DB?.trim();
  if (envDb) return envDb === ':memory:' ? ':memory:' : expandTilde(envDb, userHome);
  const envDataDir = process.env.NAVMARK_DATA_DIR?.trim();
  if (envDataDir) return join(expandTilde(envDataDir, userHome), 'navmark.db');
  const inst = readInstallation(userHome);
  if (inst.config?.dbPath) return inst.config.dbPath;
  return join(installationHome(userHome), 'data', 'navmark.db');
}

export function configuredHistoryDbPath(_fallbackRoot?: string, userHome: string = homedir()): string {
  const envHistDb = process.env.NAVMARK_HISTORY_DB?.trim();
  if (envHistDb) return envHistDb === ':memory:' ? ':memory:' : expandTilde(envHistDb, userHome);
  const envDataDir = process.env.NAVMARK_DATA_DIR?.trim();
  if (envDataDir) return join(expandTilde(envDataDir, userHome), 'history.db');
  const inst = readInstallation(userHome);
  if (inst.config?.historyDbPath) return inst.config.historyDbPath;
  const mainDb = configuredDbPath(_fallbackRoot, userHome);
  if (mainDb === ':memory:') return ':memory:';
  return join(dirname(mainDb), 'history.db');
}

export function configuredExportDir(userHome: string = homedir()): string {
  const envExportDir = process.env.NAVMARK_EXPORT_DIR?.trim();
  if (envExportDir) return expandTilde(envExportDir, userHome);
  const inst = readInstallation(userHome);
  if (inst.config?.exportDir) return inst.config.exportDir;
  return join(installationHome(userHome), 'exports');
}

export function configuredProjectRoots(userHome: string = homedir()): string[] {
  const envRoots = process.env.NAVMARK_ROOTS?.trim();
  if (envRoots) {
    return envRoots
      .split(/[,:]/)
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => expandTilde(r, userHome));
  }
  const inst = readInstallation(userHome);
  if (inst.config?.projectRoots.length) return inst.config.projectRoots;
  return detectDefaultProjectRoots(userHome);
}

export function resolveServerLocalDeviceId(userHome: string = homedir()): string | null {
  const inst = readInstallation(userHome);
  if (inst.config && inst.config.scanMode !== 'local') return null;
  if (inst.config?.localDeviceId) return inst.config.localDeviceId;
  const deviceFile = join(installationHome(userHome), 'device-id');
  if (existsSync(deviceFile)) {
    try {
      const val = readFileSync(deviceFile, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{8,128}$/.test(val)) return val;
    } catch {
      // regenerate below
    }
  }
  const generated = `dev_${randomBytes(12).toString('hex')}`;
  try {
    mkdirSync(installationHome(userHome), { recursive: true, mode: 0o700 });
    writeFileSync(deviceFile, `${generated}\n`, { mode: 0o600 });
  } catch {
    // read-only environment fallback
  }
  return generated;
}
