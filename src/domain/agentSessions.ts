/**
 * Vendor-neutral agent session ledger (`agent_session`) and managed Git worktree lifecycle (`managed_worktree`).
 *
 * Works seamlessly in passive mode (Claude Code / Codex hooks + MCP) and active mode
 * (`AgentRuntimePlugin` orchestrator).
 */

import { execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

import { readMeta, writeMeta, type Db } from '../db/index.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import type {
  AgentSessionOrigin,
  AgentSessionRecord,
  AgentSessionRole,
  ManagedWorktreeRecord,
  ManagedWorktreeStatus,
  WorkspaceRunmark,
  WorktreeQuotaSummary,
} from './types.js';
import { parseStoredRunmark } from './workspaceRunmark.js';

export type WorktreeMode = 'auto' | 'always' | 'never';

export interface WorktreePolicy {
  maxPerRepo: number;
  maxGlobal: number;
  staleDays: number;
  autoCleanCleanFinished: boolean;
}

export const DEFAULT_WORKTREE_POLICY: WorktreePolicy = {
  maxPerRepo: 2,
  maxGlobal: 4,
  staleDays: 3,
  autoCleanCleanFinished: true,
};

const WORKTREE_POLICY_META_KEY = 'worktree_policy_json';

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseMetadata(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapAgentSessionRow(row: Record<string, unknown>): AgentSessionRecord {
  return {
    sessionId: String(row.session_id),
    parentSessionId: row.parent_session_id === null ? null : String(row.parent_session_id),
    sessionRole: (row.session_role as AgentSessionRole) ?? 'main',
    runtimePlugin: String(row.runtime_plugin ?? 'passive'),
    origin: (row.origin as AgentSessionOrigin) ?? 'external',
    projectKey: row.project_key === null ? null : String(row.project_key),
    cwd: String(row.cwd),
    worktreePath: row.worktree_path === null ? null : String(row.worktree_path),
    branch: row.branch === null ? null : String(row.branch),
    itemId: row.item_id === null ? null : String(row.item_id),
    inboxEventRef: row.inbox_event_ref === null ? null : String(row.inbox_event_ref),
    title: String(row.title),
    status: String(row.status),
    provider: row.provider === null ? null : String(row.provider),
    model: row.model === null ? null : String(row.model),
    link: row.link === null ? null : String(row.link),
    settled: Number(row.settled ?? 0) === 1,
    archiveBlocked: Number(row.archive_blocked ?? 0) === 1,
    ephemeralReadonly: Number(row.ephemeral_readonly ?? 0) === 1,
    turnCount: Number(row.turn_count ?? 0),
    pendingRequestCount: Number(row.pending_request_count ?? 0),
    lastUserMessage: row.last_user_message === null ? null : String(row.last_user_message),
    lastAssistantMessage:
      row.last_assistant_message === null ? null : String(row.last_assistant_message),
    changedFiles: parseStringArray(row.changed_files_json),
    preRunmark: parseStoredRunmark(
      typeof row.pre_runmark_json === 'string' ? row.pre_runmark_json : null,
    ),
    runContextDir: row.run_context_dir === null ? null : String(row.run_context_dir),
    harvestedUpdatedAt:
      row.harvested_updated_at === null ? null : String(row.harvested_updated_at),
    externalCreatedAt:
      row.external_created_at === null ? null : String(row.external_created_at),
    externalUpdatedAt:
      row.external_updated_at === null ? null : String(row.external_updated_at),
    lastSyncedAt: String(row.last_synced_at),
    metadata: parseMetadata(row.metadata_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export interface UpsertAgentSessionInput {
  sessionId: string;
  parentSessionId?: string | null;
  sessionRole?: AgentSessionRole;
  runtimePlugin?: string;
  origin?: AgentSessionOrigin;
  projectKey?: string | null;
  cwd: string;
  worktreePath?: string | null;
  branch?: string | null;
  itemId?: string | null;
  inboxEventRef?: string | null;
  title?: string;
  status?: string;
  provider?: string | null;
  model?: string | null;
  link?: string | null;
  settled?: boolean;
  archiveBlocked?: boolean;
  clearArchiveBlocked?: boolean;
  ephemeralReadonly?: boolean;
  turnCount?: number;
  pendingRequestCount?: number;
  lastUserMessage?: string | null;
  lastAssistantMessage?: string | null;
  changedFiles?: string[];
  preRunmark?: WorkspaceRunmark | null;
  runContextDir?: string | null;
  externalCreatedAt?: string | null;
  externalUpdatedAt?: string | null;
  metadata?: Record<string, unknown>;
}

export function upsertAgentSession(db: Db, input: UpsertAgentSessionInput): AgentSessionRecord {
  const sessionId = input.sessionId.trim();
  if (!sessionId) throw new ValidationError('sessionId cannot be empty');
  const now = nowIso();
  const title = redactText(input.title?.trim() || sessionId).slice(0, 300);

  db.prepare(
    `INSERT INTO agent_session (
       session_id, parent_session_id, session_role, runtime_plugin, origin,
       project_key, cwd, worktree_path, branch, item_id, inbox_event_ref,
       title, status, provider, model, link,
       settled, archive_blocked, ephemeral_readonly, turn_count, pending_request_count,
       last_user_message, last_assistant_message, changed_files_json, pre_runmark_json, run_context_dir,
       external_created_at, external_updated_at, last_synced_at, metadata_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       parent_session_id = COALESCE(excluded.parent_session_id, agent_session.parent_session_id),
       session_role = COALESCE(excluded.session_role, agent_session.session_role),
       runtime_plugin = CASE WHEN excluded.runtime_plugin <> 'passive' THEN excluded.runtime_plugin ELSE agent_session.runtime_plugin END,
       project_key = COALESCE(excluded.project_key, agent_session.project_key),
       cwd = excluded.cwd,
       worktree_path = COALESCE(excluded.worktree_path, agent_session.worktree_path),
       branch = COALESCE(excluded.branch, agent_session.branch),
       item_id = COALESCE(excluded.item_id, agent_session.item_id),
       inbox_event_ref = COALESCE(excluded.inbox_event_ref, agent_session.inbox_event_ref),
       title = CASE WHEN excluded.title <> excluded.session_id THEN excluded.title ELSE agent_session.title END,
       status = excluded.status,
       provider = COALESCE(excluded.provider, agent_session.provider),
       model = COALESCE(excluded.model, agent_session.model),
       link = COALESCE(excluded.link, agent_session.link),
       settled = excluded.settled,
       archive_blocked = CASE WHEN ? = 1 THEN 0 ELSE MAX(agent_session.archive_blocked, excluded.archive_blocked) END,
       ephemeral_readonly = CASE WHEN ? = 1 THEN excluded.ephemeral_readonly ELSE agent_session.ephemeral_readonly END,
       turn_count = MAX(agent_session.turn_count, excluded.turn_count),
       pending_request_count = excluded.pending_request_count,
       last_user_message = COALESCE(excluded.last_user_message, agent_session.last_user_message),
       last_assistant_message = COALESCE(excluded.last_assistant_message, agent_session.last_assistant_message),
       changed_files_json = CASE WHEN excluded.changed_files_json <> '[]' THEN excluded.changed_files_json ELSE agent_session.changed_files_json END,
       pre_runmark_json = COALESCE(agent_session.pre_runmark_json, excluded.pre_runmark_json),
       run_context_dir = COALESCE(excluded.run_context_dir, agent_session.run_context_dir),
       external_created_at = COALESCE(excluded.external_created_at, agent_session.external_created_at),
       external_updated_at = COALESCE(excluded.external_updated_at, agent_session.external_updated_at),
       last_synced_at = excluded.last_synced_at,
       metadata_json = CASE WHEN excluded.metadata_json <> '{}' THEN excluded.metadata_json ELSE agent_session.metadata_json END,
       updated_at = excluded.updated_at`,
  ).run(
    sessionId,
    input.parentSessionId ?? null,
    input.sessionRole ?? 'main',
    input.runtimePlugin ?? 'passive',
    input.origin ?? 'external',
    input.projectKey ?? null,
    input.cwd,
    input.worktreePath ?? null,
    input.branch ?? null,
    input.itemId ?? null,
    input.inboxEventRef ?? null,
    title,
    input.status ?? 'idle',
    input.provider ?? null,
    input.model ?? null,
    input.link ?? null,
    input.settled ? 1 : 0,
    input.clearArchiveBlocked ? 0 : input.archiveBlocked ? 1 : 0,
    input.ephemeralReadonly ? 1 : 0,
    input.turnCount ?? 0,
    input.pendingRequestCount ?? 0,
    input.lastUserMessage ? redactText(input.lastUserMessage).slice(0, 2000) : null,
    input.lastAssistantMessage ? redactText(input.lastAssistantMessage).slice(0, 4000) : null,
    JSON.stringify(input.changedFiles ?? []),
    input.preRunmark ? JSON.stringify(input.preRunmark) : null,
    input.runContextDir ?? null,
    input.externalCreatedAt ?? null,
    input.externalUpdatedAt ?? null,
    now,
    JSON.stringify(input.metadata ?? {}),
    now,
    now,
    input.clearArchiveBlocked ? 1 : 0,
    input.ephemeralReadonly !== undefined ? 1 : 0,
  );

  return getAgentSession(db, sessionId)!;
}

export function getAgentSession(db: Db, sessionId: string): AgentSessionRecord | null {
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM agent_session WHERE session_id = ?')
    .get(sessionId);
  return row ? mapAgentSessionRow(row) : null;
}

export function listAgentSessions(
  db: Db,
  opts: {
    itemId?: string;
    projectKey?: string;
    runtimePlugin?: string;
    includeChildren?: boolean;
    includeEphemeral?: boolean;
    limit?: number;
  } = {},
): AgentSessionRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.itemId) {
    clauses.push('item_id = ?');
    params.push(opts.itemId);
  }
  if (opts.projectKey) {
    clauses.push('project_key = ?');
    params.push(opts.projectKey);
  }
  if (opts.runtimePlugin) {
    clauses.push('runtime_plugin = ?');
    params.push(opts.runtimePlugin);
  }
  if (opts.includeChildren === false) {
    clauses.push('parent_session_id IS NULL');
  }
  if (opts.includeEphemeral === false) {
    clauses.push('ephemeral_readonly = 0');
  }
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 300);
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM agent_session ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY COALESCE(external_updated_at, updated_at) DESC, session_id ASC
        LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(mapAgentSessionRow);
}

export function linkAgentSessionToItem(
  db: Db,
  sessionId: string,
  itemId: string | null,
): AgentSessionRecord {
  const existing = getAgentSession(db, sessionId);
  if (!existing) throw new NotFoundError(`Agent session ${sessionId} not found`);
  const now = nowIso();
  db.prepare('UPDATE agent_session SET item_id = ?, updated_at = ? WHERE session_id = ?').run(
    itemId,
    now,
    sessionId,
  );
  return getAgentSession(db, sessionId)!;
}

export function updateAgentSessionStatus(
  db: Db,
  sessionId: string,
  patch: { status: string; settled?: boolean; lastAssistantMessage?: string | null },
): AgentSessionRecord {
  const existing = getAgentSession(db, sessionId);
  if (!existing) throw new NotFoundError(`Agent session ${sessionId} not found`);
  const now = nowIso();
  db.prepare(
    `UPDATE agent_session
        SET status = ?,
            settled = COALESCE(?, settled),
            last_assistant_message = COALESCE(?, last_assistant_message),
            updated_at = ?
      WHERE session_id = ?`,
  ).run(
    patch.status,
    patch.settled === undefined ? null : patch.settled ? 1 : 0,
    patch.lastAssistantMessage
      ? redactText(patch.lastAssistantMessage).slice(0, 4000)
      : null,
    now,
    sessionId,
  );
  return getAgentSession(db, sessionId)!;
}

function mapManagedWorktreeRow(row: Record<string, unknown>): ManagedWorktreeRecord {
  return {
    id: Number(row.id),
    projectKey: String(row.project_key),
    repoRoot: String(row.repo_root),
    worktreePath: String(row.worktree_path),
    branch: row.branch === null ? null : String(row.branch),
    baseBranch: row.base_branch === null ? null : String(row.base_branch),
    sessionId: row.session_id === null ? null : String(row.session_id),
    itemId: row.item_id === null ? null : String(row.item_id),
    managedBy: String(row.managed_by ?? 'navmark'),
    status: (row.status as ManagedWorktreeStatus) ?? 'active',
    dirtyCount: Number(row.dirty_count ?? 0),
    dirtyFiles: parseStringArray(row.dirty_files_json),
    lastCheckedAt: row.last_checked_at === null ? null : String(row.last_checked_at),
    cleanedAt: row.cleaned_at === null ? null : String(row.cleaned_at),
    cleanReason: row.clean_reason === null ? null : String(row.clean_reason),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function getWorktreePolicy(db: Db): WorktreePolicy {
  const raw = readMeta(db, WORKTREE_POLICY_META_KEY);
  if (!raw) return { ...DEFAULT_WORKTREE_POLICY };
  try {
    const parsed = JSON.parse(raw) as Partial<WorktreePolicy>;
    return {
      maxPerRepo: Math.min(Math.max(Number(parsed.maxPerRepo ?? 2), 1), 16),
      maxGlobal: Math.min(Math.max(Number(parsed.maxGlobal ?? 4), 1), 32),
      staleDays: Math.min(Math.max(Number(parsed.staleDays ?? 3), 1), 90),
      autoCleanCleanFinished:
        typeof parsed.autoCleanCleanFinished === 'boolean'
          ? parsed.autoCleanCleanFinished
          : true,
    };
  } catch {
    return { ...DEFAULT_WORKTREE_POLICY };
  }
}

export function setWorktreePolicy(db: Db, patch: Partial<WorktreePolicy>): WorktreePolicy {
  const current = getWorktreePolicy(db);
  const next: WorktreePolicy = {
    maxPerRepo:
      patch.maxPerRepo !== undefined
        ? Math.min(Math.max(Math.round(patch.maxPerRepo), 1), 16)
        : current.maxPerRepo,
    maxGlobal:
      patch.maxGlobal !== undefined
        ? Math.min(Math.max(Math.round(patch.maxGlobal), 1), 32)
        : current.maxGlobal,
    staleDays:
      patch.staleDays !== undefined
        ? Math.min(Math.max(Math.round(patch.staleDays), 1), 90)
        : current.staleDays,
    autoCleanCleanFinished:
      patch.autoCleanCleanFinished !== undefined
        ? Boolean(patch.autoCleanCleanFinished)
        : current.autoCleanCleanFinished,
  };
  writeMeta(db, WORKTREE_POLICY_META_KEY, JSON.stringify(next));
  return next;
}

export function registerManagedWorktree(
  db: Db,
  input: {
    projectKey: string;
    repoRoot: string;
    worktreePath: string;
    branch?: string | null;
    baseBranch?: string | null;
    sessionId?: string | null;
    itemId?: string | null;
    managedBy?: string;
  },
): ManagedWorktreeRecord {
  const now = nowIso();
  const wtPath = resolve(input.worktreePath);
  db.prepare(
    `INSERT INTO managed_worktree (
       project_key, repo_root, worktree_path, branch, base_branch,
       session_id, item_id, managed_by, status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
     ON CONFLICT(worktree_path) DO UPDATE SET
       branch = COALESCE(excluded.branch, managed_worktree.branch),
       session_id = COALESCE(excluded.session_id, managed_worktree.session_id),
       item_id = COALESCE(excluded.item_id, managed_worktree.item_id),
       status = 'active',
       updated_at = excluded.updated_at`,
  ).run(
    input.projectKey,
    resolve(input.repoRoot),
    wtPath,
    input.branch ?? null,
    input.baseBranch ?? null,
    input.sessionId ?? null,
    input.itemId ?? null,
    input.managedBy ?? 'navmark',
    now,
    now,
  );
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM managed_worktree WHERE worktree_path = ?')
    .get(wtPath)!;
  return mapManagedWorktreeRow(row);
}

export function listManagedWorktrees(
  db: Db,
  opts: { projectKey?: string; status?: ManagedWorktreeStatus | 'all' } = {},
): ManagedWorktreeRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.projectKey) {
    clauses.push('project_key = ?');
    params.push(opts.projectKey);
  }
  if (opts.status && opts.status !== 'all') {
    clauses.push('status = ?');
    params.push(opts.status);
  }
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM managed_worktree ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY created_at DESC, id DESC`,
    )
    .all(...params);
  return rows.map(mapManagedWorktreeRow);
}

function execGitPorcelain(cwd: string): Promise<string[] | null> {
  return new Promise((done) => {
    execFile(
      'git',
      ['status', '--porcelain=v1', '-uall'],
      {
        cwd,
        timeout: 5000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        if (err) {
          done(null);
          return;
        }
        const files = stdout
          .split('\n')
          .map((l) => l.slice(3).trim())
          .filter(Boolean);
        done(files);
      },
    );
  });
}

export async function cleanupManagedWorktree(
  db: Db,
  idOrPath: number | string,
  options: { force?: boolean; reason?: string } = {},
): Promise<ManagedWorktreeRecord> {
  const row =
    typeof idOrPath === 'number'
      ? db.prepare<Record<string, unknown>>('SELECT * FROM managed_worktree WHERE id = ?').get(idOrPath)
      : db
          .prepare<Record<string, unknown>>(
            'SELECT * FROM managed_worktree WHERE worktree_path = ?',
          )
          .get(resolve(idOrPath));
  if (!row) throw new NotFoundError('Managed worktree not found');
  const record = mapManagedWorktreeRow(row);
  const now = nowIso();

  if (!existsSync(record.worktreePath)) {
    db.prepare(
      `UPDATE managed_worktree
          SET status = 'missing', cleaned_at = ?, clean_reason = ?, updated_at = ?
        WHERE id = ?`,
    ).run(now, options.reason ?? 'Directory already absent', now, record.id);
    return mapManagedWorktreeRow(
      db.prepare<Record<string, unknown>>('SELECT * FROM managed_worktree WHERE id = ?').get(record.id)!,
    );
  }

  const dirty = await execGitPorcelain(record.worktreePath);
  if (!options.force && dirty && dirty.length > 0) {
    db.prepare(
      `UPDATE managed_worktree
          SET status = 'stale_dirty', dirty_count = ?, dirty_files_json = ?, last_checked_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(dirty.length, JSON.stringify(dirty.slice(0, 50)), now, now, record.id);
    throw new ValidationError(
      `Refusing to remove dirty worktree (${dirty.length} modified/untracked file(s)); pass force=true to override`,
    );
  }

  await new Promise<void>((done) => {
    execFile(
      'git',
      [
        'worktree',
        'remove',
        ...(options.force ? ['--force'] : []),
        record.worktreePath,
      ],
      {
        cwd: record.repoRoot,
        timeout: 10_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err) => {
        if (err && options.force && existsSync(record.worktreePath)) {
          rmSync(record.worktreePath, { recursive: true, force: true });
        }
        done();
      },
    );
  });

  db.prepare(
    `UPDATE managed_worktree
        SET status = 'cleaned', dirty_count = 0, dirty_files_json = '[]',
            cleaned_at = ?, clean_reason = ?, updated_at = ?
      WHERE id = ?`,
  ).run(now, options.reason ?? 'Cleaned managed worktree', now, record.id);
  return mapManagedWorktreeRow(
    db.prepare<Record<string, unknown>>('SELECT * FROM managed_worktree WHERE id = ?').get(record.id)!,
  );
}

export function getWorktreeQuotaSummary(db: Db): WorktreeQuotaSummary {
  const policy = getWorktreePolicy(db);
  const active =
    db
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM managed_worktree WHERE status IN ('active', 'ready_cleanup', 'stale_dirty')`,
      )
      .get()?.n ?? 0;
  const staleDirty =
    db
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM managed_worktree WHERE status = 'stale_dirty'`,
      )
      .get()?.n ?? 0;
  return {
    activeManagedWorktrees: active,
    maxGlobalWorktrees: policy.maxGlobal,
    maxPerRepoWorktrees: policy.maxPerRepo,
    staleDirtyWorktrees: staleDirty,
  };
}
