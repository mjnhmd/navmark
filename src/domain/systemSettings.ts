/**
 * System Settings UX domain services (`src/domain/systemSettings.ts`):
 * - Real per-agent MCP + Hook status inspection & atomic 1-click connect/disconnect
 * - Resilient local directory browser (`EACCES` / broken symlink safe) & smart workspace suggestions
 * - Tracked workspace root repository counts & AI Autopilot CLI metadata
 */

import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

import type { Db } from '../db/index.js';
import {
  AGENT_ADAPTER_REGISTRY,
  CONNECTABLE_AGENTS,
  connectAgentHooks,
  defaultCliEntryPath,
  disconnectAgentHooks,
  type ConnectableAgent,
  type InstallChannel,
} from '../hooks/index.js';
import { readJsoncObjectSafe } from '../hooks/jsonc.js';
import type { LocalizedText } from '../shared/types.js';
import { agentTargets, type SupportedAgent } from './agentIntegration.js';
import { removeAgentBlock } from './agentInstructions.js';
import { ValidationError } from './errors.js';
import {
  agentHomeDir,
  expandTilde,
  installationHome,
  writeInstallation,
} from './installation.js';

export interface AgentConnectorStatus {
  id: ConnectableAgent;
  label: string;
  detectedOnMachine: boolean;
  connected: boolean;
  configPaths: string[];
  mcpWired: boolean;
  hooksWired: boolean;
  hooksSupported: boolean;
  installChannel: InstallChannel;
  nativePluginHealthy: boolean;
  nativePluginReason?: string;
  mechanism: LocalizedText;
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> | null {
  return readJsoncObjectSafe(filePath);
}

function hasJsonMcpNavmark(filePath: string): boolean {
  const doc = readJsonRecordSafe(filePath);
  if (!doc) return false;
  const servers = doc.mcpServers;
  return Boolean(
    servers &&
      typeof servers === 'object' &&
      !Array.isArray(servers) &&
      'navmark' in (servers as Record<string, unknown>),
  );
}

function hasJsonHookNavmark(filePath: string): boolean {
  const doc = readJsonRecordSafe(filePath);
  if (!doc || !doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) {
    return false;
  }
  for (const list of Object.values(doc.hooks as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    for (const group of list) {
      if (!group || typeof group !== 'object') continue;
      const hooks = (group as { hooks?: unknown }).hooks;
      if (!Array.isArray(hooks)) continue;
      if (
        hooks.some(
          (h) =>
            h &&
            typeof h === 'object' &&
            typeof (h as { command?: unknown }).command === 'string' &&
            String((h as { command: string }).command).includes('hook-entry.mjs'),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasAntigravityHookNavmark(filePath: string): boolean {
  const doc = readJsonRecordSafe(filePath);
  if (!doc) return false;
  for (const entry of Object.values(doc)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    if (obj.enabled === false) continue;
    for (const ev of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
      const list = obj[ev];
      if (!Array.isArray(list)) continue;
      if (
        list.some(
          (h) =>
            h &&
            typeof h === 'object' &&
            typeof (h as { command?: unknown }).command === 'string' &&
            String((h as { command: string }).command).includes('hook-entry.mjs'),
        )
      ) {
        return true;
      }
    }
    for (const ev of ['PreToolUse', 'PostToolUse']) {
      const groups = obj[ev];
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!group || typeof group !== 'object') continue;
        const hooks = (group as { hooks?: unknown }).hooks;
        if (!Array.isArray(hooks)) continue;
        if (
          hooks.some(
            (h) =>
              h &&
              typeof h === 'object' &&
              typeof (h as { command?: unknown }).command === 'string' &&
              String((h as { command: string }).command).includes('hook-entry.mjs'),
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasCodexTomlMcpNavmark(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const text = readFileSync(filePath, 'utf8');
    return /^\s*\[mcp_servers\.navmark\]\s*$/m.test(text);
  } catch {
    return false;
  }
}

export function inspectAgentConnectors(
  userHome: string = homedir(),
  options: { resolveEnv?: boolean } = {},
): AgentConnectorStatus[] {
  const aHome = options.resolveEnv === false ? resolve(userHome) : agentHomeDir(userHome);

  return CONNECTABLE_AGENTS.map((id): AgentConnectorStatus => {
    const adapter = AGENT_ADAPTER_REGISTRY[id];
    const mcpPath = adapter.mcpConfigPath(aHome);
    const hooksPath = adapter.hooksConfigPath(aHome);
    const configPaths = hooksPath && hooksPath !== mcpPath ? [mcpPath, hooksPath] : [mcpPath];

    const directMcpWired =
      id === 'codex' ? hasCodexTomlMcpNavmark(mcpPath) : hasJsonMcpNavmark(mcpPath);
    const directHooksWired = hooksPath
      ? id === 'antigravity'
        ? hasAntigravityHookNavmark(hooksPath)
        : hasJsonHookNavmark(hooksPath)
      : false;
    const directConfigured = adapter.hooksSupported
      ? directMcpWired && directHooksWired
      : directMcpWired;

    const native = adapter.detectNativePlugin(aHome);
    const installChannel: InstallChannel =
      native.installed && directConfigured
        ? 'both'
        : native.installed
          ? 'native_plugin'
          : directConfigured
            ? 'direct_config'
            : 'none';

    const mcpWired = native.healthy || directMcpWired;
    const hooksWired = adapter.hooksSupported ? native.healthy || directHooksWired : false;
    const connected = native.healthy || directConfigured;

    return {
      id,
      label: adapter.label,
      detectedOnMachine: adapter.isDetected(aHome) || native.installed,
      connected,
      configPaths,
      mcpWired,
      hooksWired,
      hooksSupported: adapter.hooksSupported,
      installChannel,
      nativePluginHealthy: native.healthy,
      ...(native.reason ? { nativePluginReason: native.reason } : {}),
      mechanism: adapter.mechanism,
    };
  });
}

function cleanLegacyAgentInstructionFiles(
  aHome: string,
  targets: readonly ConnectableAgent[],
): void {
  const legacyTargets = agentTargets(aHome, targets as readonly SupportedAgent[]);
  for (const target of legacyTargets) {
    if (existsSync(target.agentsPath)) {
      try {
        const before = readFileSync(target.agentsPath, 'utf8');
        const stripped = removeAgentBlock(before);
        if (stripped.removed) {
          // Use atomic write via disconnect or direct safe replacement
          const { renameSync, writeFileSync } = requireFsWrite();
          const tmp = `${target.agentsPath}.${process.pid}.tmp`;
          writeFileSync(tmp, stripped.text, { mode: 0o600 });
          renameSync(tmp, target.agentsPath);
        }
      } catch {
        // ignore read-only legacy errors
      }
    }
    if (target.skillPath && existsSync(target.skillPath)) {
      try {
        rmSync(target.skillPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

import { renameSync as fsRenameSync, writeFileSync as fsWriteFileSync } from 'node:fs';
function requireFsWrite() {
  return { renameSync: fsRenameSync, writeFileSync: fsWriteFileSync };
}

export function toggleAgentConnector(
  input: { agentId: string; enabled: boolean },
  userHome: string = homedir(),
): {
  agents: AgentConnectorStatus[];
  connectedIds: ConnectableAgent[];
} {
  const rawId = input.agentId.trim();
  const isAll = rawId === 'all';
  if (!isAll && !(CONNECTABLE_AGENTS as readonly string[]).includes(rawId)) {
    throw new ValidationError(
      `Invalid agentId '${rawId}' (expected one of: ${CONNECTABLE_AGENTS.join(', ')}, all)`,
    );
  }

  const aHome = agentHomeDir(userHome);
  const current = inspectAgentConnectors(userHome);

  let targets: ConnectableAgent[];
  if (isAll) {
    if (input.enabled) {
      const detected = current.filter((a) => a.detectedOnMachine).map((a) => a.id);
      targets = detected.length > 0 ? detected : [...CONNECTABLE_AGENTS];
    } else {
      targets = [...CONNECTABLE_AGENTS];
    }
  } else {
    targets = [rawId as ConnectableAgent];
  }

  if (input.enabled) {
    connectAgentHooks({
      agentHome: aHome,
      targets,
      onlyDetected: false,
    });
  } else {
    disconnectAgentHooks({
      agentHome: aHome,
      targets,
    });
    cleanLegacyAgentInstructionFiles(aHome, targets);
  }

  const updated = inspectAgentConnectors(userHome);
  const connectedIds = updated.filter((a) => a.connected).map((a) => a.id);
  writeInstallation({ agents: connectedIds }, userHome);

  return {
    agents: updated,
    connectedIds,
  };
}

// ------------------------------------------------------------------ Local Folder Browser & Suggestions

const IGNORED_BROWSE_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '__pycache__',
  '.git',
  '.hg',
  '.svn',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  'Library',
  'Applications',
  'Trash',
  '.Trash',
]);

const SUGGESTED_CANDIDATE_RELATIVES = [
  '~/code',
  '~/Projects',
  '~/projects',
  '~/workspace',
  '~/Developer',
  '~/github',
  '~/repos',
  '~/dev',
] as const;

export interface DirectoryBreadcrumb {
  label: string;
  path: string;
}

export interface DirectoryBrowserEntry {
  name: string;
  path: string;
  displayPath: string;
  isGitRepo: boolean;
  childGitRepoCount: number;
  alreadyAdded: boolean;
  isSymlink: boolean;
}

export interface SuggestedWorkspaceRoot {
  name: string;
  path: string;
  displayPath: string;
  isGitRepo: boolean;
  childGitRepoCount: number;
}

export interface DirectoryBrowserResponse {
  path: string;
  displayPath: string;
  parentPath: string | null;
  exists: boolean;
  readable: boolean;
  isGitRepo: boolean;
  childGitRepoCount: number;
  alreadyAdded: boolean;
  breadcrumbs: DirectoryBreadcrumb[];
  entries: DirectoryBrowserEntry[];
  suggestedRoots: SuggestedWorkspaceRoot[];
  warning?: string;
}

export function formatHomeDisplayPath(absPath: string, baseHome: string): string {
  const resolvedHome = resolve(baseHome);
  const resolvedTarget = resolve(absPath);
  if (resolvedTarget === resolvedHome) return '~';
  if (resolvedTarget.startsWith(`${resolvedHome}${sep}`)) {
    return `~/${resolvedTarget.slice(resolvedHome.length + 1)}`;
  }
  return resolvedTarget;
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function safeIsGitRepo(dirPath: string): boolean {
  try {
    return existsSync(join(dirPath, '.git'));
  } catch {
    return false;
  }
}

function safeCountChildGitRepos(dirPath: string, maxInspect = 80): number {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  let inspected = 0;
  for (const entry of entries) {
    if (inspected >= maxInspect) break;
    if (entry.name.startsWith('.') || IGNORED_BROWSE_DIRS.has(entry.name)) continue;
    const childPath = join(dirPath, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(childPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    inspected += 1;
    if (safeIsGitRepo(childPath)) {
      count += 1;
    }
  }
  return count;
}

function buildBreadcrumbs(resolvedPath: string, baseHome: string): DirectoryBreadcrumb[] {
  const resolvedHome = resolve(baseHome);
  if (resolvedPath === resolvedHome || resolvedPath.startsWith(`${resolvedHome}${sep}`)) {
    const crumbs: DirectoryBreadcrumb[] = [{ label: '~', path: resolvedHome }];
    const rel = resolvedPath.slice(resolvedHome.length).replace(/^[/\\]+/, '');
    if (!rel) return crumbs;
    let acc = resolvedHome;
    for (const part of rel.split(sep).filter(Boolean)) {
      acc = join(acc, part);
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const rootPrefix = resolvedPath.startsWith('/') ? '/' : `${resolvedPath.split(sep)[0] ?? ''}${sep}`;
  const crumbs: DirectoryBreadcrumb[] = [{ label: rootPrefix, path: rootPrefix }];
  const rest = resolvedPath.slice(rootPrefix.length);
  if (!rest) return crumbs;
  let acc = rootPrefix;
  for (const part of rest.split(sep).filter(Boolean)) {
    acc = join(acc, part);
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

export function computeSuggestedWorkspaceRoots(
  configuredRoots: readonly string[],
  baseHome: string,
): SuggestedWorkspaceRoot[] {
  const configuredSet = new Set(configuredRoots.map((r) => safeRealpath(expandTilde(r, baseHome))));
  const seenReal = new Set<string>();
  const suggestions: SuggestedWorkspaceRoot[] = [];

  for (const candidate of SUGGESTED_CANDIDATE_RELATIVES) {
    const abs = expandTilde(candidate, baseHome);
    try {
      if (!existsSync(abs)) continue;
      const st = statSync(abs);
      if (!st.isDirectory()) continue;
      const real = safeRealpath(abs);
      if (seenReal.has(real) || configuredSet.has(real)) continue;
      seenReal.add(real);

      const isGitRepo = safeIsGitRepo(abs);
      const childGitRepoCount = isGitRepo ? 0 : safeCountChildGitRepos(abs, 100);
      if (!isGitRepo && childGitRepoCount === 0) continue;

      suggestions.push({
        name: basename(abs) || candidate,
        path: abs,
        displayPath: formatHomeDisplayPath(abs, baseHome),
        isGitRepo,
        childGitRepoCount,
      });
    } catch {
      // skip inaccessible candidate
    }
  }

  return suggestions;
}

export function browseLocalDirectories(options: {
  path?: string;
  configuredRoots?: readonly string[];
  userHome?: string;
  maxEntries?: number;
} = {}): DirectoryBrowserResponse {
  if (typeof options.path === 'string' && options.path.includes('\0')) {
    throw new ValidationError('Directory path must not contain null bytes');
  }

  const baseHome = agentHomeDir(options.userHome ?? homedir());
  const configuredRoots = options.configuredRoots ?? [];
  const configuredSet = new Set(configuredRoots.map((r) => safeRealpath(expandTilde(r, baseHome))));

  const rawTarget = options.path?.trim() ? options.path.trim() : baseHome;
  const resolvedPath = expandTilde(rawTarget, baseHome);
  const displayPath = formatHomeDisplayPath(resolvedPath, baseHome);
  const parentCandidate = dirname(resolvedPath);
  const parentPath = parentCandidate !== resolvedPath ? parentCandidate : null;
  const breadcrumbs = buildBreadcrumbs(resolvedPath, baseHome);
  const suggestedRoots = computeSuggestedWorkspaceRoots(configuredRoots, baseHome);
  const alreadyAdded = configuredSet.has(safeRealpath(resolvedPath));

  let st;
  try {
    st = statSync(resolvedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const isPerm = code === 'EACCES' || code === 'EPERM';
    return {
      path: resolvedPath,
      displayPath,
      parentPath,
      exists: isPerm,
      readable: false,
      isGitRepo: false,
      childGitRepoCount: 0,
      alreadyAdded,
      breadcrumbs,
      entries: [],
      suggestedRoots,
      warning: isPerm
        ? 'Permission denied reading directory'
        : 'Directory does not exist on disk',
    };
  }

  if (!st.isDirectory()) {
    return {
      path: resolvedPath,
      displayPath,
      parentPath,
      exists: false,
      readable: false,
      isGitRepo: false,
      childGitRepoCount: 0,
      alreadyAdded,
      breadcrumbs,
      entries: [],
      suggestedRoots,
      warning: 'Target path is not a directory',
    };
  }

  const isGitRepo = safeIsGitRepo(resolvedPath);
  let dirents;
  try {
    dirents = readdirSync(resolvedPath, { withFileTypes: true });
  } catch {
    return {
      path: resolvedPath,
      displayPath,
      parentPath,
      exists: true,
      readable: false,
      isGitRepo,
      childGitRepoCount: 0,
      alreadyAdded,
      breadcrumbs,
      entries: [],
      suggestedRoots,
      warning: 'Permission denied listing subdirectories',
    };
  }

  const maxEntries = Math.min(Math.max(options.maxEntries ?? 120, 10), 300);
  const subdirCandidates: Array<{ name: string; fullPath: string; isSymlink: boolean }> = [];

  for (const dirent of dirents) {
    if (dirent.name.startsWith('.') || IGNORED_BROWSE_DIRS.has(dirent.name)) continue;
    const fullPath = join(resolvedPath, dirent.name);
    const isSymlink = dirent.isSymbolicLink();
    let isDir = dirent.isDirectory();
    if (!isDir && isSymlink) {
      try {
        isDir = statSync(fullPath).isDirectory();
      } catch {
        // Broken or cyclic symlink or EACCES — skip gracefully
        isDir = false;
      }
    }
    if (isDir) {
      subdirCandidates.push({ name: dirent.name, fullPath, isSymlink });
    }
  }

  subdirCandidates.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  let directChildGitCount = 0;
  const entries: DirectoryBrowserEntry[] = subdirCandidates
    .slice(0, maxEntries)
    .map((candidate) => {
      const childIsGit = safeIsGitRepo(candidate.fullPath);
      if (childIsGit) directChildGitCount += 1;
      const nestedCount = childIsGit ? 0 : safeCountChildGitRepos(candidate.fullPath, 60);
      return {
        name: candidate.name,
        path: candidate.fullPath,
        displayPath: formatHomeDisplayPath(candidate.fullPath, baseHome),
        isGitRepo: childIsGit,
        childGitRepoCount: nestedCount,
        alreadyAdded: configuredSet.has(safeRealpath(candidate.fullPath)),
        isSymlink: candidate.isSymlink,
      };
    });

  return {
    path: resolvedPath,
    displayPath,
    parentPath,
    exists: true,
    readable: true,
    isGitRepo,
    childGitRepoCount: directChildGitCount,
    alreadyAdded,
    breadcrumbs,
    entries,
    suggestedRoots,
  };
}

// ------------------------------------------------------------------ Workspace Roots & Autopilot Metadata

export interface WorkspaceRootSummary {
  path: string;
  displayPath: string;
  exists: boolean;
  indexedRepoCount: number;
  diskRepoCount: number;
}

const WORKSPACE_ROOT_SCAN_TTL_MS = 30_000;
const childGitRepoCountCache = new Map<string, { mtimeMs: number; atMs: number; count: number }>();

function countChildGitReposCached(absRoot: string, dirMtimeMs: number, maxInspect = 120): number {
  const isTest = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  const now = Date.now();
  if (!isTest) {
    const cached = childGitRepoCountCache.get(absRoot);
    if (cached && cached.mtimeMs === dirMtimeMs && now - cached.atMs < WORKSPACE_ROOT_SCAN_TTL_MS) {
      return cached.count;
    }
  }
  const count = safeCountChildGitRepos(absRoot, maxInspect);
  if (!isTest) {
    if (childGitRepoCountCache.size >= 64 && !childGitRepoCountCache.has(absRoot)) {
      childGitRepoCountCache.clear();
    }
    childGitRepoCountCache.set(absRoot, { mtimeMs: dirMtimeMs, atMs: now, count });
  }
  return count;
}

export function inspectWorkspaceRoots(
  db: Db,
  roots: readonly string[],
  userHome: string = homedir(),
): WorkspaceRootSummary[] {
  const baseHome = agentHomeDir(userHome);
  const checkouts = db
    .prepare<{ project_id: number; path: string }>('SELECT project_id, path FROM checkout')
    .all();

  const resolvedCheckouts = checkouts
    .filter((row) => Boolean(row.path))
    .map((row) => {
      const rowAbs = resolve(row.path);
      return {
        projectId: row.project_id,
        rowAbs,
        rowReal: safeRealpath(rowAbs),
      };
    });

  return roots.map((rawRoot) => {
    const absRoot = expandTilde(rawRoot, baseHome);
    const realRoot = safeRealpath(absRoot);
    let exists = false;
    let dirMtimeMs = 0;
    try {
      const st = statSync(absRoot);
      exists = st.isDirectory();
      dirMtimeMs = st.mtimeMs;
    } catch {
      exists = false;
    }

    const matchedProjects = new Set<number>();
    for (const row of resolvedCheckouts) {
      if (
        row.rowAbs === absRoot ||
        row.rowAbs.startsWith(`${absRoot}${sep}`) ||
        row.rowReal === realRoot ||
        row.rowReal.startsWith(`${realRoot}${sep}`)
      ) {
        matchedProjects.add(row.projectId);
      }
    }

    const diskRepoCount = exists
      ? safeIsGitRepo(absRoot)
        ? 1
        : countChildGitReposCached(absRoot, dirMtimeMs, 120)
      : 0;

    return {
      path: absRoot,
      displayPath: formatHomeDisplayPath(absRoot, baseHome),
      exists,
      indexedRepoCount: matchedProjects.size,
      diskRepoCount,
    };
  });
}

export interface AutopilotRuntimeMeta {
  navmarkHome: string;
  agentHome: string;
  cliEntryPath: string;
  nodeExecutable: string;
  isCustomNavmarkHome: boolean;
  isCustomAgentHome: boolean;
  pluginSdkPath?: string | null;
  pluginSpecPath?: string | null;
  pluginSpecZhPath?: string | null;
}

export function buildAutopilotRuntimeMeta(userHome: string = homedir()): AutopilotRuntimeMeta {
  const cliEntryPath = defaultCliEntryPath();
  const pkgRoot = resolve(dirname(cliEntryPath), '..', '..');
  const srcSdk = resolve(pkgRoot, 'src', 'shared', 'pluginSdk.ts');
  const distSdk = resolve(pkgRoot, 'dist', 'shared', 'pluginSdk.d.ts');
  const specEn = resolve(pkgRoot, 'docs', 'PLUGIN_SPEC.md');
  const specZh = resolve(pkgRoot, 'docs', 'PLUGIN_SPEC.zh-CN.md');

  return {
    navmarkHome: installationHome(userHome),
    agentHome: agentHomeDir(userHome),
    cliEntryPath,
    nodeExecutable: process.execPath,
    isCustomNavmarkHome: Boolean(process.env.NAVMARK_HOME?.trim()),
    isCustomAgentHome: Boolean(process.env.NAVMARK_AGENT_HOME?.trim()),
    pluginSdkPath: existsSync(srcSdk) ? srcSdk : existsSync(distSdk) ? distSdk : null,
    pluginSpecPath: existsSync(specEn) ? specEn : null,
    pluginSpecZhPath: existsSync(specZh) ? specZh : null,
  };
}
