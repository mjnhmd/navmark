import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { Db } from '../db/index.js';
import { AppError, NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { fastProjectCacheDir, fastProjectCachePath } from './installation.js';
import { parseRepoRef, projectKeyFromRemote, redactText, stripPromptControlChars, type RepoRef } from './projectKey.js';
import { repoBaseOf } from './remoteLinks.js';
import { computeRuleUtility } from './rules.js';
import {
  TRUSTED_COMMAND_KINDS,
  type Actor,
  type CheckoutSummary,
  type Project,
  type ProjectSummary,
  type TrustedCommandKind,
  type TrustedCommandSpec,
} from './types.js';

interface ProjectRow {
  id: number;
  project_key: string;
  host: string;
  owner: string;
  repo: string;
  display_name: string;
  alias: string | null;
  archived: number;
  pinned: number;
  lifecycle_profile: string | null;
  trusted_commands_json: string;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    projectKey: row.project_key,
    host: row.host,
    owner: row.owner,
    repo: row.repo,
    displayName: row.display_name,
    alias: row.alias,
    archived: row.archived === 1,
    pinned: row.pinned === 1,
    lifecycleProfile: row.lifecycle_profile,
    metadata: parseJsonSafe<Record<string, unknown>>(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function upsertProject(db: Db, ref: RepoRef, now: string = nowIso()): Project {
  const existing = db
    .prepare<ProjectRow>('SELECT * FROM project WHERE project_key = ?')
    .get(ref.projectKey);
  if (existing) {
    db.prepare('UPDATE project SET updated_at = ? WHERE id = ?').run(now, existing.id);
    return mapProject({ ...existing, updated_at: now });
  }
  const displayName = `${ref.owner}/${ref.repo}`;
  db.prepare(
    `INSERT INTO project (project_key, host, owner, repo, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(ref.projectKey, ref.host, ref.owner, ref.repo, displayName, now, now);
  const row = db
    .prepare<ProjectRow>('SELECT * FROM project WHERE project_key = ?')
    .get(ref.projectKey)!;
  return mapProject(row);
}

export function resolveProject(db: Db, keyOrAlias: string): Project | null {
  const raw = keyOrAlias.trim().replace(/\.git$/i, '');
  if (!raw) return null;
  const direct = db
    .prepare<ProjectRow>('SELECT * FROM project WHERE project_key = ?')
    .get(raw.toLowerCase());
  if (direct) return mapProject(direct);

  const byAlias = db
    .prepare<ProjectRow>('SELECT * FROM project WHERE lower(alias) = ? AND archived = 0')
    .all(raw.toLowerCase());
  if (byAlias.length === 1 && byAlias[0]) return mapProject(byAlias[0]);

  const rows = db.prepare<ProjectRow>('SELECT * FROM project').all();
  const q = raw.toLowerCase();
  const matches = rows.filter((r) => {
    const full = r.project_key;
    const short = `${r.owner}/${r.repo}`;
    const name = r.repo;
    return full === q || short === q || name === q;
  });
  if (matches.length === 1 && matches[0]) return mapProject(matches[0]);
  return null;
}

export function requireProject(db: Db, keyOrAlias: string): Project {
  const project = resolveProject(db, keyOrAlias);
  if (!project) {
    throw new NotFoundError(
      `Project not found: ${keyOrAlias} (run 'navmark sync' or 'navmark project add' first)`,
    );
  }
  return project;
}

export function requireProjectId(db: Db, keyOrAlias: string): number {
  return requireProject(db, keyOrAlias).id;
}

export function addProjectByRemote(db: Db, remoteUrlOrKey: string): Project {
  const ref = parseRepoRef(remoteUrlOrKey);
  if (!ref) {
    throw new ValidationError(
      `Unrecognized project identifier: ${remoteUrlOrKey} (expected host/owner/repo or git remote URL)`,
    );
  }
  return upsertProject(db, ref);
}

export function listCheckouts(db: Db, projectId: number): CheckoutSummary[] {
  const rows = db
    .prepare<{
      id: number;
      kind: CheckoutSummary['kind'];
      path: string;
      device_id: string | null;
      state: string;
      default_branch: string | null;
      last_fetch_at: string | null;
      refs_observed_at: string | null;
    }>(
      `SELECT id, kind, COALESCE(local_path, path) AS path, device_id, state,
              default_branch, last_fetch_at, refs_observed_at
         FROM checkout WHERE project_id = ? ORDER BY kind, path`,
    )
    .all(projectId);

  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    path: r.path,
    deviceId: r.device_id,
    exists: existsSync(r.path),
    state: r.state,
    defaultBranch: r.default_branch,
    lastFetchAt: r.last_fetch_at,
    refsObservedAt: r.refs_observed_at,
  }));
}

export function projectRepoUrl(db: Db, project: Project): string | null {
  const rows = db
    .prepare<{ remote_url: string }>(
      `SELECT remote_url FROM checkout
        WHERE project_id = ? AND remote_url IS NOT NULL AND trim(remote_url) <> ''
        ORDER BY CASE WHEN state = 'ok' THEN 0 ELSE 1 END,
                 CASE WHEN kind = 'clone' THEN 0 ELSE 1 END,
                 observed_at DESC, id`,
    )
    .all(project.id);
  for (const row of rows) {
    const url = repoBaseOf(row.remote_url);
    if (url && projectKeyFromRemote(url) === project.projectKey) return url;
  }
  return null;
}

export function projectSummary(db: Db, project: Project): ProjectSummary {
  const counts = db
    .prepare<{ total: number; open: number | null; blocked: number | null }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN i.status IN ('developing','pending_test','testing','pending_release') THEN 1 ELSE 0 END) AS open,
              SUM(CASE WHEN i.blocked_reason IS NOT NULL AND trim(i.blocked_reason) <> '' THEN 1 ELSE 0 END) AS blocked
         FROM item_project ip JOIN item i ON i.id = ip.item_id
        WHERE ip.project_id = ?`,
    )
    .get(project.id) ?? { total: 0, open: 0, blocked: 0 };

  const checkouts = listCheckouts(db, project.id);
  const lastFetchAt =
    checkouts
      .map((c) => c.lastFetchAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? null;
  const refsObservedAt =
    checkouts
      .map((c) => c.refsObservedAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? null;

  return {
    ...project,
    itemTotal: counts.total ?? 0,
    itemOpen: counts.open ?? 0,
    itemBlocked: counts.blocked ?? 0,
    checkoutCount: checkouts.length,
    checkouts,
    lastFetchAt,
    refsObservedAt,
  };
}

export function listProjects(db: Db, opts: { includeArchived?: boolean } = {}): ProjectSummary[] {
  const rows = db
    .prepare<ProjectRow>(
      `SELECT * FROM project ${opts.includeArchived ? '' : 'WHERE archived = 0'}
        ORDER BY pinned DESC, updated_at DESC, project_key ASC`,
    )
    .all();
  return rows.map((row) => projectSummary(db, mapProject(row)));
}

/**
 * Return non-archived project keys that are either explicitly `pinned` or showed recent
 * engineering activity (open/recent items, agent sessions, or knowledge queries) within `lookbackDays`.
 * Keeps background AI digest/topic compilation from burning tokens on cold repositories.
 */
export function listActiveOrPinnedProjectKeys(
  db: Db,
  lookbackDays = 30,
  now = new Date(),
): string[] {
  const cutoffIso = new Date(now.getTime() - Math.max(1, lookbackDays) * 86400_000).toISOString();
  const rows = db
    .prepare<{ project_key: string }>(
      `SELECT DISTINCT p.project_key
         FROM project p
        WHERE p.archived = 0
          AND (
            p.pinned = 1
            OR EXISTS (
              SELECT 1
                FROM item_project ip
                JOIN item i ON i.id = ip.item_id
               WHERE ip.project_id = p.id
                 AND (i.status <> 'released' OR i.updated_at >= ?)
            )
            OR EXISTS (
              SELECT 1
                FROM agent_session s
               WHERE s.project_key = p.project_key
                 AND COALESCE(s.external_updated_at, s.updated_at) >= ?
            )
            OR EXISTS (
              SELECT 1
                FROM knowledge_query kq
               WHERE kq.project_key = p.project_key
                 AND kq.created_at >= ?
            )
          )
        ORDER BY p.pinned DESC, p.updated_at DESC`,
    )
    .all(cutoffIso, cutoffIso, cutoffIso);
  return rows.map((r) => r.project_key);
}

export function setProjectFlags(
  db: Db,
  keyOrAlias: string,
  patch: {
    pinned?: boolean;
    archived?: boolean;
    alias?: string | null;
    displayName?: string;
    lifecycleProfile?: string | null;
    metadata?: Record<string, unknown>;
  },
): Project {
  const project = requireProject(db, keyOrAlias);
  const now = new Date(
    Math.max(Date.now(), (new Date(project.updatedAt).getTime() || 0) + 1),
  ).toISOString();

  if (patch.pinned !== undefined) {
    db.prepare('UPDATE project SET pinned = ?, updated_at = ? WHERE id = ?').run(
      patch.pinned ? 1 : 0,
      now,
      project.id,
    );
  }
  if (patch.archived !== undefined) {
    db.prepare('UPDATE project SET archived = ?, updated_at = ? WHERE id = ?').run(
      patch.archived ? 1 : 0,
      now,
      project.id,
    );
  }
  if (patch.alias !== undefined) {
    db.prepare('UPDATE project SET alias = ?, updated_at = ? WHERE id = ?').run(
      patch.alias,
      now,
      project.id,
    );
  }
  if (patch.displayName !== undefined) {
    db.prepare('UPDATE project SET display_name = ?, updated_at = ? WHERE id = ?').run(
      patch.displayName,
      now,
      project.id,
    );
  }
  if (patch.lifecycleProfile !== undefined) {
    db.prepare('UPDATE project SET lifecycle_profile = ?, updated_at = ? WHERE id = ?').run(
      patch.lifecycleProfile,
      now,
      project.id,
    );
  }
  if (patch.metadata !== undefined) {
    db.prepare('UPDATE project SET metadata_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(patch.metadata),
      now,
      project.id,
    );
  }

  return requireProject(db, project.projectKey);
}

// ------------------------------------------------------------------ Trusted Commands Contract

export const ALLOWED_TRUSTED_EXECUTABLES = new Set<string>([
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'node',
  'flutter',
  'dart',
  './gradlew',
  'gradlew',
  'gradle',
  'mvn',
  './mvnw',
  'xcodebuild',
  'swift',
  'cargo',
  'go',
  'pytest',
  'python3',
  'uv',
  'poetry',
  'hvigorw',
  './hvigorw',
  'make',
]);

const SHELL_METACHAR_RE = /[;&|`$<>\\\r\n\0]/;
const INLINE_CODE_EXEC_FLAGS = new Set(['-e', '--eval', '-c', '--print', '-p']);

export function normalizeSafeRelPath(rel: string | null | undefined): string | null {
  if (rel === undefined || rel === null) return null;
  const trimmed = String(rel).trim().replace(/\\/g, '/');
  if (!trimmed || trimmed === '.') return null;
  if (trimmed.startsWith('/') || trimmed.includes('\0')) {
    throw new ValidationError(`Subdirectory path must be relative: ${trimmed}`);
  }
  const clean = trimmed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  const parts = clean.split('/');
  if (parts.some((p) => !p || p === '..' || p === '.git')) {
    throw new ValidationError(`Subdirectory path contains forbidden traversal segment: ${trimmed}`);
  }
  return clean || null;
}

export function validateTrustedCommandSpec(raw: unknown, index = 0): TrustedCommandSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError(`Trusted command #${index + 1} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === 'string' ? obj.kind.trim() : '';
  if (!(TRUSTED_COMMAND_KINDS as readonly string[]).includes(kind)) {
    throw new ValidationError(`Trusted command #${index + 1} kind must be setup / check / test`);
  }
  const executable = typeof obj.executable === 'string' ? obj.executable.trim() : '';
  if (!executable || !ALLOWED_TRUSTED_EXECUTABLES.has(executable)) {
    throw new ValidationError(
      `Trusted command #${index + 1} executable is not in the allowlist: ${executable || '(empty)'}`,
    );
  }
  if (!Array.isArray(obj.args) || obj.args.length > 32) {
    throw new ValidationError(`Trusted command #${index + 1} args must be a string array (<= 32 items)`);
  }
  const args: string[] = [];
  for (const item of obj.args) {
    if (typeof item !== 'string') {
      throw new ValidationError(`Trusted command #${index + 1} arguments must be strings`);
    }
    const arg = item.trim();
    if (!arg || arg.length > 200) {
      throw new ValidationError(`Trusted command #${index + 1} has empty or oversized argument`);
    }
    if (SHELL_METACHAR_RE.test(arg)) {
      throw new ValidationError(`Trusted command #${index + 1} argument contains shell metacharacter: ${arg}`);
    }
    if (
      (executable === 'node' || executable === 'python3' || executable === 'bun') &&
      INLINE_CODE_EXEC_FLAGS.has(arg)
    ) {
      throw new ValidationError(`Trusted command #${index + 1} forbids inline code flag ${arg}`);
    }
    args.push(arg);
  }
  const defaultLabel = `${executable}${args.length ? ` ${args.join(' ')}` : ''}`.slice(0, 80);
  const label =
    typeof obj.label === 'string' && obj.label.trim()
      ? obj.label.trim().slice(0, 80)
      : defaultLabel;
  if (SHELL_METACHAR_RE.test(label)) {
    throw new ValidationError(`Trusted command #${index + 1} label contains forbidden control characters`);
  }
  const cwdRel = normalizeSafeRelPath(typeof obj.cwdRel === 'string' ? obj.cwdRel : null);
  return {
    label,
    kind: kind as TrustedCommandKind,
    executable,
    args,
    ...(cwdRel ? { cwdRel } : {}),
  };
}

export function formatTrustedCommandLine(spec: TrustedCommandSpec): string {
  const cmd = [spec.executable, ...spec.args].join(' ');
  return spec.cwdRel ? `(cd ${spec.cwdRel} && ${cmd})` : cmd;
}

/**
 * Resolve relative trusted executables (such as `./gradlew`) against `executedCwd`.
 * POSIX `execFile('./gradlew', ..., { cwd, shell: false })` resolves relative paths against the
 * parent server process's working directory instead of `cwd`, causing spurious `ENOENT` failures.
 */
export function resolveTrustedExecutable(
  executable: string,
  executedCwd: string,
): { resolvedPath: string; isExplicitPath: boolean; missing: boolean } {
  const trimmed = executable.trim();
  const isExplicitPath =
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.includes('/') ||
    trimmed.includes('\\');
  if (!isExplicitPath) {
    return { resolvedPath: trimmed, isExplicitPath: false, missing: false };
  }
  const resolvedPath = resolve(executedCwd, trimmed);
  return {
    resolvedPath,
    isExplicitPath: true,
    missing: !existsSync(resolvedPath),
  };
}

export function getProjectTrustedCommands(db: Db, keyOrAlias: string): TrustedCommandSpec[] {
  const project = requireProject(db, keyOrAlias);
  const row = db
    .prepare<{ trusted_commands_json: string }>(
      'SELECT trusted_commands_json FROM project WHERE id = ?',
    )
    .get(project.id);
  if (!row?.trusted_commands_json) return [];
  try {
    const parsed = JSON.parse(row.trusted_commands_json) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: TrustedCommandSpec[] = [];
    for (let i = 0; i < parsed.length; i += 1) {
      try {
        valid.push(validateTrustedCommandSpec(parsed[i], i));
      } catch {
        // skip corrupted spec
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export class ForbiddenActorError extends AppError {
  override readonly status = 403;
  constructor(message: string) {
    super('forbidden_actor', message);
    this.name = 'ForbiddenActorError';
  }
}

const FAST_CACHE_MAX_RULES = 24;
const FAST_CACHE_RULES_MAX_BYTES = 6_500;
const FAST_CACHE_TOTAL_MAX_BYTES = 12_288;

function clipCacheField(raw: string | null | undefined, maxChars: number): string {
  const clean = stripPromptControlChars(redactText(raw ?? '')).replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function parseRuleCueGlobs(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim().slice(0, 80))
      .slice(0, 8);
  } catch {
    return [];
  }
}

/**
 * Write per-checkout fast-read JSON snapshot (`~/.navmark/cache/projects/<sha256(cwd)>.json`)
 * so Wave 2 `hook-entry.mjs` can read `projectKey`, `activeItemId`, `trustedCommands`, and
 * `inlineRules` in `<10ms` without loading SQLite on every shell hook invocation.
 */
export function syncFastProjectCache(db: Db, projectKey: string): void {
  const project = resolveProject(db, projectKey);
  if (!project) return;
  const checkouts = listCheckouts(db, project.id).filter((c) => !c.deviceId);
  const trustedCommands = getProjectTrustedCommands(db, project.projectKey);
  const openItems = db
    .prepare<{
      id: string;
      kind: string;
      title: string;
      status: string;
      tracker_type: string | null;
      latest_progress: string | null;
      next_step: string | null;
      blocked_reason: string | null;
    }>(
      `SELECT i.id, i.kind, i.title, i.status, i.tracker_type, i.latest_progress, i.next_step, i.blocked_reason
         FROM item_project ip JOIN item i ON i.id = ip.item_id
        WHERE ip.project_id = ? AND i.status <> 'released'
        ORDER BY i.updated_at DESC
        LIMIT 25`,
    )
    .all(project.id);

  // B1-2: Identify externally sourced items (promoted from Inbox or external tracker) so raw
  // untrusted external titles NEVER leak into fast project caches or passive session/compaction hooks.
  const externalItemIds = new Set<string>();
  for (const row of openItems) {
    if (row.tracker_type?.trim()) externalItemIds.add(row.id);
  }
  if (openItems.length > 0) {
    try {
      const placeholders = openItems.map(() => '?').join(',');
      const ids = openItems.map((i) => i.id);
      const extRows = db
        .prepare<{ item_id: string }>(
          `SELECT linked_item_id AS item_id FROM inbox_event WHERE linked_item_id IN (${placeholders})
           UNION
           SELECT item_id FROM inbox_event_link WHERE item_id IN (${placeholders})`,
        )
        .all(...ids, ...ids);
      for (const r of extRows) externalItemIds.add(r.item_id);
    } catch {
      // ignore on minimal fixtures without inbox tables
    }
  }

  const safeCacheTitle = (row: (typeof openItems)[number]): string =>
    externalItemIds.has(row.id)
      ? `[external ${row.kind || 'item'}]`
      : clipCacheField(row.title, 100);

  const staleChecksByItem = new Map<string, string[]>();
  if (openItems.length > 0) {
    try {
      const placeholders = openItems.map(() => '?').join(',');
      const checkRows = db
        .prepare<{ item_id: string; check_name: string; result: string }>(
          `SELECT item_id, check_name, result
             FROM item_verification
            WHERE item_id IN (${placeholders})
              AND result IN ('stale', 'failed')
            ORDER BY updated_at DESC`,
        )
        .all(...openItems.map((i) => i.id));
      for (const row of checkRows) {
        const list = staleChecksByItem.get(row.item_id) ?? [];
        if (list.length < 5) {
          list.push(clipCacheField(`${row.check_name}:${row.result}`, 64));
          staleChecksByItem.set(row.item_id, list);
        }
      }
    } catch {
      // ignore on minimal fixtures
    }
  }

  const toItemSummary = (row: (typeof openItems)[number]) => ({
    id: row.id,
    title: safeCacheTitle(row),
    status: row.status,
    latestProgress: row.latest_progress ? clipCacheField(row.latest_progress, 120) : null,
    nextStep: row.next_step ? clipCacheField(row.next_step, 120) : null,
    blockedReason: row.blocked_reason ? clipCacheField(row.blocked_reason, 100) : null,
    staleOrFailedChecks: staleChecksByItem.get(row.id) ?? [],
  });

  const activeItem = openItems[0] ?? null;
  const activeItemSummary = activeItem ? toItemSummary(activeItem) : null;

  // Unique branch-to-item index: only emit branchItems[branch] when EXACTLY 1 open item maps to it.
  const branchItems: Record<string, ReturnType<typeof toItemSummary>> = {};
  if (openItems.length > 0) {
    try {
      const openById = new Map(openItems.map((row) => [row.id, row]));
      const branchRows = db
        .prepare<{ branch_name: string; item_id: string }>(
          `SELECT ib.branch_name, ib.item_id
             FROM item_branch ib
             JOIN item i ON i.id = ib.item_id
            WHERE ib.project_id = ?
              AND i.status <> 'released'
            ORDER BY i.updated_at DESC`,
        )
        .all(project.id);
      const itemsPerBranch = new Map<string, Set<string>>();
      for (const row of branchRows) {
        const b = row.branch_name.trim();
        if (!b || b === 'main' || b === 'master') continue;
        let set = itemsPerBranch.get(b);
        if (!set) {
          set = new Set<string>();
          itemsPerBranch.set(b, set);
        }
        set.add(row.item_id);
      }
      for (const [branchName, itemIds] of itemsPerBranch.entries()) {
        if (itemIds.size !== 1) continue;
        const onlyId = [...itemIds][0]!;
        const found = openById.get(onlyId);
        if (!found) continue;
        branchItems[clipCacheField(branchName, 80)] = toItemSummary(found);
        if (Object.keys(branchItems).length >= 6) break;
      }
    } catch {
      // ignore on minimal fixtures
    }
  }

  const rawRuleRows = db
    .prepare<{
      id: number;
      project_key: string | null;
      title: string;
      cue: string | null;
      cue_globs_json: string | null;
      action: string;
      dimension: string;
      helped_count: number;
      hurt_count: number;
      in_scope_no_effect_count: number;
    }>(
      `SELECT id, project_key, title, cue, cue_globs_json, action, dimension,
              helped_count, hurt_count, in_scope_no_effect_count
         FROM rule
        WHERE status = 'active' AND (project_key = ? OR project_key = 'GLOBAL')
        ORDER BY CASE WHEN project_key = ? THEN 0 ELSE 1 END, helped_count DESC, id ASC`,
    )
    .all(project.projectKey, project.projectKey);

  const rankedRules = rawRuleRows
    .map((row) => ({
      row,
      utility: computeRuleUtility({
        helpedCount: Number(row.helped_count ?? 0),
        hurtCount: Number(row.hurt_count ?? 0),
        inScopeNoEffectCount: Number(row.in_scope_no_effect_count ?? 0),
      }),
      isExactProject: row.project_key === project.projectKey ? 1 : 0,
    }))
    .filter((entry) => entry.utility > 0)
    .sort(
      (a, b) =>
        b.isExactProject - a.isExactProject ||
        b.utility - a.utility ||
        Number(b.row.helped_count ?? 0) - Number(a.row.helped_count ?? 0) ||
        a.row.id - b.row.id,
    );

  const activeRules: Array<{
    id: number;
    title: string;
    cue: string;
    cueGlobs: string[];
    action: string;
    dimension: string;
  }> = [];

  for (const { row } of rankedRules) {
    if (activeRules.length >= FAST_CACHE_MAX_RULES) break;
    const candidate = {
      id: row.id,
      title: clipCacheField(row.title, 80),
      cue: clipCacheField(row.cue, 56),
      cueGlobs: parseRuleCueGlobs(row.cue_globs_json),
      action: clipCacheField(row.action, 92),
      dimension: row.dimension,
    };
    const nextList = [...activeRules, candidate];
    if (Buffer.byteLength(JSON.stringify(nextList), 'utf8') > FAST_CACHE_RULES_MAX_BYTES) {
      break;
    }
    activeRules.push(candidate);
  }

  try {
    const dir = fastProjectCacheDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const co of checkouts) {
      const targetFile = fastProjectCachePath(resolve(co.path));
      const tmp = `${targetFile}.${process.pid}.tmp`;
      const boundedRules = [...activeRules];
      const boundedBranchEntries = Object.entries(branchItems);
      const buildSerialized = () =>
        `${JSON.stringify({
          projectKey: project.projectKey,
          cwd: resolve(co.path),
          activeItemId: activeItem?.id ?? null,
          activeItemTitle: activeItem ? safeCacheTitle(activeItem) : null,
          ...(activeItemSummary ? { activeItemSummary } : {}),
          ...(boundedBranchEntries.length > 0
            ? { branchItems: Object.fromEntries(boundedBranchEntries) }
            : {}),
          trustedCommands,
          inlineRules: boundedRules,
          updatedAt: nowIso(),
        })}\n`;
      let serialized = buildSerialized();
      while (
        boundedBranchEntries.length > 0 &&
        Buffer.byteLength(serialized, 'utf8') > FAST_CACHE_TOTAL_MAX_BYTES
      ) {
        boundedBranchEntries.pop();
        serialized = buildSerialized();
      }
      while (
        boundedRules.length > 0 &&
        Buffer.byteLength(serialized, 'utf8') > FAST_CACHE_TOTAL_MAX_BYTES
      ) {
        boundedRules.pop();
        serialized = buildSerialized();
      }
      writeFileSync(tmp, serialized, { mode: 0o600 });
      renameSync(tmp, targetFile);
    }
  } catch {
    // non-fatal cache update
  }
}

export function setProjectTrustedCommands(
  db: Db,
  keyOrAlias: string,
  commands: readonly unknown[],
  options: { actor: Actor; source?: string },
): TrustedCommandSpec[] {
  if (options.actor !== 'human') {
    throw new ForbiddenActorError(
      'Repository trusted commands may only be configured by a local human actor (never AI or automated tasks)',
    );
  }
  if (!Array.isArray(commands) || commands.length > 20) {
    throw new ValidationError('Trusted commands list must contain 0 to 20 entries');
  }
  const project = requireProject(db, keyOrAlias);
  const validated = commands.map((entry, idx) => validateTrustedCommandSpec(entry, idx));
  const before = getProjectTrustedCommands(db, project.projectKey);
  const now = nowIso();
  const afterJson = JSON.stringify(validated);

  db.prepare('UPDATE project SET trusted_commands_json = ?, updated_at = ? WHERE id = ?').run(
    afterJson,
    now,
    project.id,
  );
  db.prepare(
    `INSERT INTO project_change (project_id, action, before_json, after_json, actor, source, created_at)
     VALUES (?, 'project.trusted_commands', ?, ?, 'human', ?, ?)`,
  ).run(
    project.id,
    JSON.stringify(before),
    afterJson,
    options.source ?? 'local:trusted-commands',
    now,
  );
  syncFastProjectCache(db, project.projectKey);
  return validated;
}

export function probeProjectCandidateCommands(db: Db, keyOrAlias: string): TrustedCommandSpec[] {
  const project = requireProject(db, keyOrAlias);
  const checkout = listCheckouts(db, project.id).find(
    (c) => c.exists && !c.deviceId && c.kind !== 'folder',
  );
  if (!checkout) return [];
  const root = checkout.path;
  const suggestions: TrustedCommandSpec[] = [];

  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, unknown>;
      };
      const scripts = pkg.scripts ?? {};
      const runner = existsSync(join(root, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : existsSync(join(root, 'yarn.lock'))
          ? 'yarn'
          : existsSync(join(root, 'bun.lockb'))
            ? 'bun'
            : 'npm';
      const runArgs = (name: string) => (runner === 'yarn' ? [name] : ['run', name]);
      for (const checkName of ['typecheck', 'check', 'lint']) {
        if (typeof scripts[checkName] === 'string') {
          suggestions.push({
            label: `${runner} ${checkName}`,
            kind: 'check',
            executable: runner,
            args: runArgs(checkName),
          });
        }
      }
      if (typeof scripts.test === 'string') {
        suggestions.push({
          label: `${runner} test`,
          kind: 'test',
          executable: runner,
          args: runner === 'npm' ? ['test'] : runArgs('test'),
        });
      }
    } catch {
      // ignore malformed package.json
    }
  }

  if (existsSync(join(root, 'go.mod'))) {
    suggestions.push(
      { label: 'go vet', kind: 'check', executable: 'go', args: ['vet', './...'] },
      { label: 'go test', kind: 'test', executable: 'go', args: ['test', './...'] },
    );
  }
  if (existsSync(join(root, 'Cargo.toml'))) {
    suggestions.push(
      { label: 'cargo check', kind: 'check', executable: 'cargo', args: ['check'] },
      { label: 'cargo test', kind: 'test', executable: 'cargo', args: ['test'] },
    );
  }
  if (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'pytest.ini'))) {
    suggestions.push({ label: 'pytest', kind: 'test', executable: 'pytest', args: ['-q'] });
  }
  if (existsSync(join(root, 'pubspec.yaml'))) {
    suggestions.push(
      { label: 'flutter pub get', kind: 'setup', executable: 'flutter', args: ['pub', 'get'] },
      { label: 'flutter analyze', kind: 'check', executable: 'flutter', args: ['analyze'] },
      { label: 'flutter test', kind: 'test', executable: 'flutter', args: ['test'] },
    );
  }
  if (existsSync(join(root, 'gradlew'))) {
    suggestions.push(
      { label: 'Gradle Check', kind: 'check', executable: './gradlew', args: ['check'] },
      { label: 'Gradle Unit Test', kind: 'test', executable: './gradlew', args: ['test'] },
    );
  }
  return suggestions.slice(0, 12);
}
