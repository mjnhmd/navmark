/**
 * Managed Git worktree allocator, quota guard, and safe non-destructive sweeper.
 *
 * Hard Safety Invariants:
 * 1. Never runs `git reset --hard` or `git clean -fd` on any user checkout.
 * 2. Automatically isolates edits into `~/.navmark/worktrees/<project>/<slug>` whenever the user's
 *    primary checkout is dirty, busy with another active session, on a different branch, or when
 *    `mode === 'always'`.
 * 3. When `WorktreePolicy` (`maxPerRepo` / `maxGlobal`) is exhausted, degrades gracefully to
 *    `downgradedReadOnly: true` and records a `guard` warning step in `automation_step`.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { Db } from '../db/index.js';
import {
  cleanupManagedWorktree,
  DEFAULT_WORKTREE_POLICY,
  getWorktreePolicy,
  getWorktreeQuotaSummary,
  listManagedWorktrees,
  registerManagedWorktree,
  setWorktreePolicy,
  type WorktreeMode,
  type WorktreePolicy,
} from '../domain/agentSessions.js';
import { recordAutomationStep } from '../domain/automationAudit.js';
import { installationHome } from '../domain/installation.js';
import type { ManagedWorktreeRecord } from '../domain/types.js';
import { resolveGitWorkspaceFast } from '../hooks/gitFast.js';

export {
  cleanupManagedWorktree,
  DEFAULT_WORKTREE_POLICY,
  getWorktreePolicy,
  getWorktreeQuotaSummary,
  listManagedWorktrees,
  registerManagedWorktree,
  setWorktreePolicy,
  type WorktreeMode,
  type WorktreePolicy,
};

export interface AcquireWorkspaceInput {
  projectKey: string;
  repoRoot: string;
  baseBranch?: string | null;
  itemId?: string | null;
  sessionId?: string | null;
  mode?: WorktreeMode;
  readOnlyRequested?: boolean;
  runtimeManagesOwnWorktree?: boolean;
  navmarkHome?: string;
  homeDir?: string;
  runId?: string | null;
}

export interface AcquiredExecutionWorkspace {
  cwd: string;
  repoRoot: string;
  gitCommonDir: string | null;
  worktreePath: string | null;
  branch: string | null;
  isManagedWorktree: boolean;
  downgradedReadOnly: boolean;
  downgradeReason: string | null;
  dirtyCheckoutFiles: string[];
  managedWorktree: ManagedWorktreeRecord | null;
}

function safeSlug(raw: string, maxLen = 40): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return (cleaned || 'task').slice(0, maxLen);
}

function execGitAsync(
  cwd: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (err, stdout, stderr) => {
        done({
          ok: !err,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr:
            typeof stderr === 'string' && stderr.trim()
              ? stderr.trim()
              : err?.message ?? '',
        });
      },
    );
  });
}

async function listDirtyFiles(cwd: string): Promise<string[]> {
  const res = await execGitAsync(cwd, ['status', '--porcelain=v1', '-uall'], 6000);
  if (!res.ok) return [];
  return res.stdout
    .split('\n')
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
}

async function resolveValidBaseRef(
  repoRoot: string,
  preferredBranch?: string | null,
  currentBranch?: string | null,
): Promise<string | null> {
  const candidates = [
    preferredBranch?.trim(),
    preferredBranch?.trim() ? `origin/${preferredBranch.trim()}` : null,
    currentBranch?.trim(),
    'HEAD',
  ].filter((c): c is string => Boolean(c));

  for (const ref of candidates) {
    const check = await execGitAsync(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`], 4000);
    if (check.ok && check.stdout.trim()) {
      return ref;
    }
  }
  return null;
}

/**
 * Sweep settled managed worktrees that have zero uncommitted edits and zero unmerged commits
 * ahead of their base ref (or were explicitly marked `ready_cleanup`).
 */
export async function sweepFinishedCleanWorktrees(
  db: Db,
  options: { projectKey?: string } = {},
): Promise<{ swept: number; markedMissing: number }> {
  const candidates = listManagedWorktrees(db, {
    ...(options.projectKey ? { projectKey: options.projectKey } : {}),
  }).filter((w) => w.status === 'active' || w.status === 'ready_cleanup');

  let swept = 0;
  let markedMissing = 0;

  for (const wt of candidates) {
    if (!existsSync(wt.worktreePath)) {
      await cleanupManagedWorktree(db, wt.id, {
        reason: 'Managed worktree directory already removed',
      });
      markedMissing += 1;
      continue;
    }

    if (wt.status !== 'ready_cleanup') {
      if (!wt.sessionId) continue;
      const sess = db
        .prepare<{ settled: number }>('SELECT settled FROM agent_session WHERE session_id = ?')
        .get(wt.sessionId);
      if (!sess || Number(sess.settled) !== 1) continue;
    }

    const dirty = await listDirtyFiles(wt.worktreePath);
    if (dirty.length > 0) continue;

    if (wt.status !== 'ready_cleanup' && wt.baseBranch) {
      const ahead = await execGitAsync(
        wt.worktreePath,
        ['rev-list', '--count', `${wt.baseBranch}..HEAD`],
        4000,
      );
      const aheadCount = ahead.ok ? Number.parseInt(ahead.stdout.trim(), 10) : 0;
      if (Number.isFinite(aheadCount) && aheadCount > 0) {
        // Keep worktrees that hold unmerged session commits so user review/merge remains intact
        continue;
      }
    }

    try {
      await cleanupManagedWorktree(db, wt.id, {
        force: false,
        reason: 'Auto-swept settled clean worktree with zero unmerged changes',
      });
      swept += 1;
    } catch {
      // Leave untouched if concurrently dirtied
    }
  }

  return { swept, markedMissing };
}

/**
 * Acquire an execution workspace for an active `AgentRuntimePlugin` pipeline run.
 */
export async function acquireExecutionWorkspace(
  db: Db,
  input: AcquireWorkspaceInput,
): Promise<AcquiredExecutionWorkspace> {
  const requestedDir = resolve(input.repoRoot);
  const ws = resolveGitWorkspaceFast(requestedDir);
  const mainRepoRoot = ws?.mainRepoRoot ?? requestedDir;
  const checkoutRoot = ws?.checkoutRoot ?? requestedDir;
  const gitCommonDir = ws?.gitCommonDir ?? null;
  const currentBranch = ws?.branch ?? null;
  const mode: WorktreeMode = input.mode ?? 'auto';

  const dirtyCheckoutFiles = ws ? await listDirtyFiles(checkoutRoot) : [];

  if (
    input.readOnlyRequested ||
    input.runtimeManagesOwnWorktree ||
    mode === 'never' ||
    !ws
  ) {
    const dirtyReadOnly =
      mode === 'never' &&
      !input.readOnlyRequested &&
      !input.runtimeManagesOwnWorktree &&
      dirtyCheckoutFiles.length > 0;
    return {
      cwd: checkoutRoot,
      repoRoot: mainRepoRoot,
      gitCommonDir,
      worktreePath: null,
      branch: currentBranch,
      isManagedWorktree: false,
      downgradedReadOnly: false,
      downgradeReason: dirtyReadOnly
        ? `Executing in dirty checkout (${dirtyCheckoutFiles.length} pre-existing dirty file(s) protected by PreRunmark)`
        : null,
      dirtyCheckoutFiles,
      managedWorktree: null,
    };
  }

  const concurrentActiveInCheckout = Boolean(
    db
      .prepare<{ ok: number }>(
        `SELECT 1 AS ok FROM agent_session
          WHERE settled = 0
            AND COALESCE(worktree_path, cwd) = ?
            AND (? IS NULL OR session_id <> ?)
          LIMIT 1`,
      )
      .get(checkoutRoot, input.sessionId ?? null, input.sessionId ?? null),
  );

  const requestedBase = input.baseBranch?.trim() || null;
  const branchMismatch = Boolean(
    requestedBase && currentBranch && requestedBase !== currentBranch,
  );

  const needsIsolatedWorktree =
    mode === 'always' ||
    dirtyCheckoutFiles.length > 0 ||
    concurrentActiveInCheckout ||
    branchMismatch;

  if (!needsIsolatedWorktree) {
    return {
      cwd: checkoutRoot,
      repoRoot: mainRepoRoot,
      gitCommonDir,
      worktreePath: null,
      branch: currentBranch,
      isManagedWorktree: false,
      downgradedReadOnly: false,
      downgradeReason: null,
      dirtyCheckoutFiles,
      managedWorktree: null,
    };
  }

  const policy = getWorktreePolicy(db);
  if (policy.autoCleanCleanFinished) {
    await sweepFinishedCleanWorktrees(db);
  }

  const repoActiveCount =
    db
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM managed_worktree
          WHERE project_key = ? AND status IN ('active', 'ready_cleanup', 'stale_dirty')`,
      )
      .get(input.projectKey)?.n ?? 0;

  const globalActiveCount =
    db
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM managed_worktree
          WHERE status IN ('active', 'ready_cleanup', 'stale_dirty')`,
      )
      .get()?.n ?? 0;

  if (repoActiveCount >= policy.maxPerRepo || globalActiveCount >= policy.maxGlobal) {
    const downgradeReason =
      repoActiveCount >= policy.maxPerRepo
        ? `Per-repo worktree quota reached (${repoActiveCount}/${policy.maxPerRepo}) for ${input.projectKey}; downgraded to read-only diagnosis`
        : `Global worktree quota reached (${globalActiveCount}/${policy.maxGlobal}); downgraded to read-only diagnosis`;

    recordAutomationStep(db, {
      runId: input.runId ?? null,
      stage: 'guard',
      module: 'agent_execution',
      action: 'worktree_quota_downgrade_readonly',
      targetKind: input.itemId ? 'item' : 'project',
      targetId: input.itemId ?? input.projectKey,
      title: `Worktree quota full — downgraded session to read-only`,
      reason: downgradeReason,
      outputJson: {
        repoActiveCount,
        maxPerRepo: policy.maxPerRepo,
        globalActiveCount,
        maxGlobal: policy.maxGlobal,
        dirtyCheckoutFilesCount: dirtyCheckoutFiles.length,
      },
      status: 'warning',
    });

    return {
      cwd: checkoutRoot,
      repoRoot: mainRepoRoot,
      gitCommonDir,
      worktreePath: null,
      branch: currentBranch,
      isManagedWorktree: false,
      downgradedReadOnly: true,
      downgradeReason,
      dirtyCheckoutFiles,
      managedWorktree: null,
    };
  }

  const baseRef = await resolveValidBaseRef(mainRepoRoot, requestedBase, currentBranch);
  if (!baseRef) {
    const downgradeReason =
      'Repository has no resolvable base commit (unborn HEAD); downgraded to read-only inspection';
    recordAutomationStep(db, {
      runId: input.runId ?? null,
      stage: 'guard',
      module: 'agent_execution',
      action: 'worktree_unborn_head_readonly',
      targetKind: input.itemId ? 'item' : 'project',
      targetId: input.itemId ?? input.projectKey,
      title: 'Unborn Git repository — downgraded session to read-only',
      reason: downgradeReason,
      status: 'warning',
    });
    return {
      cwd: checkoutRoot,
      repoRoot: mainRepoRoot,
      gitCommonDir,
      worktreePath: null,
      branch: currentBranch,
      isManagedWorktree: false,
      downgradedReadOnly: true,
      downgradeReason,
      dirtyCheckoutFiles,
      managedWorktree: null,
    };
  }

  const navHome =
    input.navmarkHome ??
    (process.env.NAVMARK_HOME?.trim()
      ? resolve(process.env.NAVMARK_HOME.trim())
      : installationHome(input.homeDir ?? homedir()));
  const projectSlug = safeSlug(input.projectKey.replace(/\//g, '__'), 48);
  const taskSlug = `${safeSlug(input.itemId ?? 'run', 24)}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const worktreePath = join(navHome, 'worktrees', projectSlug, taskSlug);
  const worktreeBranch = `navmark/${taskSlug}`;

  mkdirSync(dirname(worktreePath), { recursive: true, mode: 0o700 });

  const addRes = await execGitAsync(
    mainRepoRoot,
    ['worktree', 'add', '-b', worktreeBranch, worktreePath, baseRef],
    25_000,
  );

  if (!addRes.ok) {
    const downgradeReason = `git worktree add failed (${addRes.stderr.slice(0, 180)}); downgraded to read-only diagnosis`;
    recordAutomationStep(db, {
      runId: input.runId ?? null,
      stage: 'guard',
      module: 'agent_execution',
      action: 'worktree_create_failed_readonly',
      targetKind: input.itemId ? 'item' : 'project',
      targetId: input.itemId ?? input.projectKey,
      title: 'Failed to materialize isolated Git worktree — downgraded to read-only',
      reason: downgradeReason,
      status: 'warning',
    });
    return {
      cwd: checkoutRoot,
      repoRoot: mainRepoRoot,
      gitCommonDir,
      worktreePath: null,
      branch: currentBranch,
      isManagedWorktree: false,
      downgradedReadOnly: true,
      downgradeReason,
      dirtyCheckoutFiles,
      managedWorktree: null,
    };
  }

  const managedWorktree = registerManagedWorktree(db, {
    projectKey: input.projectKey,
    repoRoot: mainRepoRoot,
    worktreePath,
    branch: worktreeBranch,
    baseBranch: baseRef,
    sessionId: input.sessionId ?? null,
    itemId: input.itemId ?? null,
    managedBy: 'navmark',
  });

  return {
    cwd: resolve(worktreePath),
    repoRoot: mainRepoRoot,
    gitCommonDir,
    worktreePath: resolve(worktreePath),
    branch: worktreeBranch,
    isManagedWorktree: true,
    downgradedReadOnly: false,
    downgradeReason: null,
    dirtyCheckoutFiles,
    managedWorktree,
  };
}
