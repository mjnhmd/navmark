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
import { NotFoundError, ValidationError } from '../domain/errors.js';
import { nowIso } from '../domain/ids.js';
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
 * Safely remove an isolated Git worktree left behind by a zero-change `wrong_repo` exit.
 *
 * Works for both NavMark-managed worktrees and external-runtime worktrees (e.g. Kettu).
 * Hard safety invariants:
 * - Never touches the primary repo checkout (`worktreePath === repoRoot`).
 * - Never removes a worktree with uncommitted/untracked files.
 * - Never removes a worktree that has any commit ahead of `baseSha` (or `managedWorktree.baseBranch`),
 *   or when no verifiable base ref exists.
 * - Only deletes the temporary local branch if it is an isolated runtime branch (`kettu/` / `navmark/`
 *   or the managed worktree's own branch), not checked out in the main repo, and points to the exact
 *   same commit SHA as the verified base ref.
 */
export async function cleanupEmptyWrongRepoWorktree(
  db: Db,
  params: {
    repoRoot: string;
    worktreePath: string | null | undefined;
    branch?: string | null;
    baseSha?: string | null;
    managedWorktree?: ManagedWorktreeRecord | null;
    reason?: string;
  },
): Promise<{ cleaned: boolean; branchDeleted: boolean; skippedReason?: string }> {
  const rawWt = params.worktreePath?.trim();
  if (!rawWt) return { cleaned: false, branchDeleted: false, skippedReason: 'no_worktree' };

  const resolvedRepo = resolve(params.repoRoot);
  const resolvedWt = resolve(rawWt);
  if (resolvedWt === resolvedRepo) {
    return { cleaned: false, branchDeleted: false, skippedReason: 'primary_checkout' };
  }

  const reason = params.reason ?? 'Auto-removed empty worktree after wrong_repo exit';

  if (!existsSync(resolvedWt)) {
    if (params.managedWorktree) {
      await cleanupManagedWorktree(db, params.managedWorktree.id, { reason });
    }
    return { cleaned: false, branchDeleted: false, skippedReason: 'already_absent' };
  }

  const dirty = await listDirtyFiles(resolvedWt);
  if (dirty.length > 0) {
    return { cleaned: false, branchDeleted: false, skippedReason: 'dirty_worktree' };
  }

  const baseRef = params.baseSha?.trim() || params.managedWorktree?.baseBranch?.trim() || null;
  if (!baseRef) {
    return { cleaned: false, branchDeleted: false, skippedReason: 'missing_base_ref' };
  }

  const baseCommitRes = await execGitAsync(resolvedWt, ['rev-parse', '--verify', `${baseRef}^{commit}`], 4000);
  const headCommitRes = await execGitAsync(resolvedWt, ['rev-parse', '--verify', 'HEAD^{commit}'], 4000);
  if (!baseCommitRes.ok || !headCommitRes.ok) {
    return { cleaned: false, branchDeleted: false, skippedReason: 'unverifiable_commits' };
  }
  const baseCommitSha = baseCommitRes.stdout.trim();
  const headCommitSha = headCommitRes.stdout.trim();

  const aheadRes = await execGitAsync(
    resolvedWt,
    ['rev-list', '--count', `${baseCommitSha}..${headCommitSha}`],
    4000,
  );
  const aheadCount = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) : Number.NaN;
  if (!Number.isFinite(aheadCount) || aheadCount !== 0) {
    return { cleaned: false, branchDeleted: false, skippedReason: 'has_unmerged_commits' };
  }

  const branchRes = await execGitAsync(resolvedWt, ['symbolic-ref', '--short', 'HEAD'], 4000);
  const detectedBranch =
    branchRes.ok && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : params.branch?.trim() || params.managedWorktree?.branch?.trim() || null;

  let removed = false;
  if (params.managedWorktree) {
    try {
      const updated = await cleanupManagedWorktree(db, params.managedWorktree.id, {
        force: false,
        reason,
      });
      removed = updated.status === 'cleaned' || !existsSync(resolvedWt);
    } catch {
      return { cleaned: false, branchDeleted: false, skippedReason: 'managed_cleanup_failed' };
    }
  } else {
    const rmRes = await execGitAsync(resolvedRepo, ['worktree', 'remove', resolvedWt], 10_000);
    removed = rmRes.ok && !existsSync(resolvedWt);
    if (!removed) {
      return { cleaned: false, branchDeleted: false, skippedReason: 'git_worktree_remove_failed' };
    }
  }

  let branchDeleted = false;
  const isEphemeralBranch = Boolean(
    detectedBranch &&
      (params.managedWorktree?.branch === detectedBranch ||
        detectedBranch.startsWith('kettu/') ||
        detectedBranch.startsWith('navmark/')),
  );
  if (removed && detectedBranch && isEphemeralBranch) {
    const mainHeadBranchRes = await execGitAsync(
      resolvedRepo,
      ['symbolic-ref', '--short', 'HEAD'],
      4000,
    );
    const mainBranch = mainHeadBranchRes.ok ? mainHeadBranchRes.stdout.trim() : null;
    if (mainBranch !== detectedBranch) {
      const branchTipRes = await execGitAsync(
        resolvedRepo,
        ['rev-parse', '--verify', `refs/heads/${detectedBranch}`],
        4000,
      );
      if (branchTipRes.ok && branchTipRes.stdout.trim() === baseCommitSha) {
        const delRes = await execGitAsync(resolvedRepo, ['branch', '-D', detectedBranch], 5000);
        branchDeleted = delRes.ok;
      }
    }
  }

  return { cleaned: removed, branchDeleted };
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

export interface MergeManagedWorktreeOptions {
  /** Local target branch to merge into. Defaults to the worktree's recorded base branch. */
  targetBranch?: string;
  /** Remove the managed worktree and its merged branch after a clean local merge (default: true). */
  cleanupAfterMerge?: boolean;
  runId?: string | null;
}

export interface MergeManagedWorktreeResult {
  worktree: ManagedWorktreeRecord;
  sourceBranch: string;
  targetBranch: string;
  mergedCommitSha: string;
  commitsMerged: number;
  fastForward: boolean;
  cleanedUp: boolean;
}

/**
 * Strictly LOCAL merge of a managed worktree's committed changes back into its target local branch.
 *
 * Hard Safety Invariants:
 * - Never runs `git push` or touches any remote ref.
 * - Refuses if either the managed worktree or the target repository checkout has uncommitted changes.
 * - Refuses to silently switch branches in the user's primary checkout.
 * - Immediately runs `git merge --abort` on conflict so the target checkout is never left half-merged.
 */
export async function mergeManagedWorktree(
  db: Db,
  idOrPath: number | string,
  options: MergeManagedWorktreeOptions = {},
): Promise<MergeManagedWorktreeResult> {
  const candidates = listManagedWorktrees(db, { status: 'all' });
  const record =
    typeof idOrPath === 'number'
      ? candidates.find((w) => w.id === idOrPath)
      : candidates.find((w) => resolve(w.worktreePath) === resolve(idOrPath));
  if (!record) {
    throw new NotFoundError('Managed worktree not found');
  }
  if (record.status === 'cleaned' || record.status === 'missing') {
    throw new ValidationError(`Worktree #${record.id} is already ${record.status}`);
  }
  if (!existsSync(record.worktreePath)) {
    throw new ValidationError(`Worktree directory no longer exists: ${record.worktreePath}`);
  }
  const sourceBranch = record.branch?.trim();
  if (!sourceBranch) {
    throw new ValidationError(`Worktree #${record.id} has no recorded branch to merge`);
  }

  const wtDirty = await listDirtyFiles(record.worktreePath);
  if (wtDirty.length > 0) {
    const now = nowIso();
    db.prepare(
      `UPDATE managed_worktree
          SET status = 'stale_dirty', dirty_count = ?, dirty_files_json = ?, last_checked_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(wtDirty.length, JSON.stringify(wtDirty.slice(0, 50)), now, now, record.id);
    throw new ValidationError(
      `Worktree has ${wtDirty.length} uncommitted file(s). Commit or discard them before merging locally.`,
    );
  }

  const mainDirty = await listDirtyFiles(record.repoRoot);
  if (mainDirty.length > 0) {
    throw new ValidationError(
      `Main repository checkout has ${mainDirty.length} uncommitted file(s); commit or stash them before merging worktree.`,
    );
  }

  const mainBranchRes = await execGitAsync(
    record.repoRoot,
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    5_000,
  );
  const currentMainBranch = mainBranchRes.ok ? mainBranchRes.stdout.trim() : '';
  const rawTarget = (options.targetBranch?.trim() || record.baseBranch?.trim() || '').replace(
    /^origin\//,
    '',
  );
  const targetBranch =
    rawTarget && rawTarget !== 'HEAD' ? rawTarget : currentMainBranch;
  if (!targetBranch || targetBranch === 'HEAD') {
    throw new ValidationError(
      'Unable to determine local target branch (repository is on detached HEAD); pass targetBranch explicitly.',
    );
  }
  if (targetBranch === sourceBranch) {
    throw new ValidationError(`Source and target branch are identical ('${sourceBranch}').`);
  }

  const targetRefCheck = await execGitAsync(
    record.repoRoot,
    ['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`],
    4_000,
  );
  if (!targetRefCheck.ok) {
    throw new ValidationError(`Local target branch '${targetBranch}' does not exist.`);
  }
  if (currentMainBranch !== targetBranch) {
    throw new ValidationError(
      `Main repository is currently on '${currentMainBranch || 'detached HEAD'}', not '${targetBranch}'. Switch '${record.repoRoot}' to '${targetBranch}' or specify targetBranch='${currentMainBranch}'.`,
    );
  }

  const aheadRes = await execGitAsync(
    record.repoRoot,
    ['rev-list', '--count', `${targetBranch}..${sourceBranch}`],
    5_000,
  );
  const commitsMerged = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) : 0;
  if (!Number.isFinite(commitsMerged) || commitsMerged <= 0) {
    throw new ValidationError(
      `Worktree branch '${sourceBranch}' has 0 commits ahead of '${targetBranch}'; nothing to merge (use cleanup/reclaim instead).`,
    );
  }

  const mergeRes = await execGitAsync(
    record.repoRoot,
    ['merge', '--no-edit', sourceBranch],
    30_000,
  );
  if (!mergeRes.ok) {
    await execGitAsync(record.repoRoot, ['merge', '--abort'], 10_000);
    const reason = `Local merge of '${sourceBranch}' into '${targetBranch}' conflicted and was aborted cleanly. Run 'git -C "${record.repoRoot}" merge ${sourceBranch}' to resolve manually.`;
    recordAutomationStep(db, {
      runId: options.runId ?? null,
      stage: 'guard',
      module: 'agent_execution',
      action: 'worktree_merge_conflict_aborted',
      targetKind: record.itemId ? 'item' : 'project',
      targetId: record.itemId ?? record.projectKey,
      title: `Worktree #${record.id} merge conflict aborted`,
      reason,
      outputJson: {
        worktreeId: record.id,
        sourceBranch,
        targetBranch,
        stderr: mergeRes.stderr.slice(0, 400),
      },
      status: 'warning',
    });
    throw new ValidationError(reason);
  }

  const headRes = await execGitAsync(record.repoRoot, ['rev-parse', 'HEAD'], 4_000);
  const mergedCommitSha = headRes.ok ? headRes.stdout.trim() : '';
  const fastForward = /Fast-forward/i.test(mergeRes.stdout);

  let updatedWorktree: ManagedWorktreeRecord = record;
  let cleanedUp = false;
  if (options.cleanupAfterMerge !== false) {
    updatedWorktree = await cleanupManagedWorktree(db, record.id, {
      force: false,
      reason: `Merged locally into ${targetBranch} (${mergedCommitSha.slice(0, 12)})`,
    });
    cleanedUp = updatedWorktree.status === 'cleaned';
    if (cleanedUp) {
      // Safe delete (-d only deletes branches already merged into HEAD)
      await execGitAsync(record.repoRoot, ['branch', '-d', sourceBranch], 5_000);
    }
  } else {
    const now = nowIso();
    db.prepare(
      `UPDATE managed_worktree
          SET status = 'ready_cleanup', clean_reason = ?, updated_at = ?
        WHERE id = ?`,
    ).run(`Merged locally into ${targetBranch} (${mergedCommitSha.slice(0, 12)})`, now, record.id);
    const refreshed = listManagedWorktrees(db, { status: 'all' }).find((w) => w.id === record.id);
    if (refreshed) updatedWorktree = refreshed;
  }

  recordAutomationStep(db, {
    runId: options.runId ?? null,
    stage: 'decide',
    module: 'agent_execution',
    action: 'worktree_merged_locally',
    targetKind: record.itemId ? 'item' : 'project',
    targetId: record.itemId ?? record.projectKey,
    title: `Merged worktree #${record.id} (${sourceBranch}) into ${targetBranch}`,
    reason: `Merged ${commitsMerged} commit(s) locally (${fastForward ? 'fast-forward' : 'merge commit'} ${mergedCommitSha.slice(0, 12)}); remote untouched.`,
    outputJson: {
      worktreeId: record.id,
      sourceBranch,
      targetBranch,
      mergedCommitSha,
      commitsMerged,
      fastForward,
      cleanedUp,
    },
    status: 'ok',
  });

  return {
    worktree: updatedWorktree,
    sourceBranch,
    targetBranch,
    mergedCommitSha,
    commitsMerged,
    fastForward,
    cleanedUp,
  };
}
