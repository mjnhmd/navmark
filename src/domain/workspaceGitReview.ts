/**
 * Safe 3-mode agent session Git review, commit, and rollback (`workspaceGitReview.ts`).
 *
 * Hard Safety Rules:
 * - NEVER executes `git reset --hard` or `git clean -fd`.
 * - Mode 1 (`worktree_discard`): removes an isolated `managed_worktree` owned by NavMark.
 * - Mode 2 (`committed_revert`): reverts only the session's commits (`git revert --no-edit`) when
 *   the working tree has no conflicting edits.
 * - Mode 3 (`dirty_worktree_restore`): restores tracked files touched ONLY by the session
 *   (strictly excluding any pre-existing user dirty files recorded in `pre_runmark_json`) and
 *   unlinks only agent-created untracked files inside the checkout root.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, unlinkSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import { tableExists, type Db } from '../db/index.js';
import type { PluginSecurityPolicy } from '../shared/pluginSdk.js';
import { evaluateItemArchitectureGate, getItemArchContract } from './architecture.js';
import { recordImplicitNegativeSample } from './correctionLoop.js';
import { scanWorkspaceCredentialTripwire } from './credentialTripwire.js';
import { AppError, NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import { diffWorkspaceRunmark, parseStoredRunmark } from './workspaceRunmark.js';

interface SessionRow {
  session_id: string;
  project_key: string | null;
  cwd: string;
  worktree_path: string | null;
  item_id: string | null;
  title: string;
  pre_runmark_json: string | null;
}

function execGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : res.error?.message ?? '',
  };
}

function loadSession(db: Db, sessionId: string): SessionRow {
  const row = db
    .prepare<SessionRow>(
      `SELECT session_id, project_key, cwd, worktree_path, item_id, title, pre_runmark_json
         FROM agent_session WHERE session_id = ?`,
    )
    .get(sessionId);
  if (!row) throw new NotFoundError(`Agent session not found: ${sessionId}`);
  return row;
}

export interface CleanWorkspaceDiffResult {
  sessionId: string;
  effectiveDir: string;
  branch: string | null;
  isManagedWorktree: boolean;
  commitShas: string[];
  committedFiles: string[];
  sessionDirtyFiles: string[];
  changedFiles: string[];
  preDirtyProtectedFiles: string[];
  diffText: string;
  truncated: boolean;
  tripwireClean: boolean;
  tripwireFindings: Array<{ file: string; kind: string; detail: string }>;
}

export type CleanWorkspaceDiff = CleanWorkspaceDiffResult;

export function getCleanWorkspaceDiff(
  db: Db,
  sessionId: string,
  options: { securityPolicy?: PluginSecurityPolicy } = {},
): CleanWorkspaceDiffResult {
  const session = loadSession(db, sessionId);
  const effectiveDir = resolve(session.worktree_path ?? session.cwd);
  if (!existsSync(effectiveDir)) {
    throw new ValidationError(`Workspace directory no longer exists: ${effectiveDir}`);
  }

  const preRunmark = parseStoredRunmark(session.pre_runmark_json);
  const diffInfo = diffWorkspaceRunmark(effectiveDir, preRunmark);
  const isManagedWorktree = Boolean(
    session.worktree_path &&
      db
        .prepare('SELECT 1 FROM managed_worktree WHERE worktree_path = ? AND status = \'active\'')
        .get(resolve(session.worktree_path)),
  );

  let rawDiff = '';
  if (
    preRunmark?.headSha &&
    diffInfo.postRunmark.headSha &&
    preRunmark.headSha !== diffInfo.postRunmark.headSha
  ) {
    const committedDiff = execGit(effectiveDir, [
      'diff',
      '--no-ext-diff',
      '--no-color',
      preRunmark.headSha,
      diffInfo.postRunmark.headSha,
    ]);
    if (committedDiff.ok) rawDiff += committedDiff.stdout;
  }

  if (diffInfo.sessionDirtyFiles.length > 0) {
    const wtDiff = execGit(effectiveDir, [
      'diff',
      '--no-ext-diff',
      '--no-color',
      'HEAD',
      '--',
      ...diffInfo.sessionDirtyFiles,
    ]);
    if (wtDiff.ok && wtDiff.stdout) {
      rawDiff += (rawDiff ? '\n' : '') + wtDiff.stdout;
    }
  }

  const redacted = redactText(rawDiff);
  const maxChars = 180_000;
  const tripwire = scanWorkspaceCredentialTripwire(effectiveDir, diffInfo.allChangedFiles, {
    securityPolicy: options.securityPolicy,
  });

  return {
    sessionId: session.session_id,
    effectiveDir,
    branch: diffInfo.postRunmark.branch,
    isManagedWorktree,
    commitShas: diffInfo.commitShas,
    committedFiles: diffInfo.committedFiles,
    sessionDirtyFiles: diffInfo.sessionDirtyFiles,
    changedFiles: diffInfo.allChangedFiles,
    preDirtyProtectedFiles: Object.keys(preRunmark?.dirtyFileHashes ?? {}),
    diffText: redacted.slice(0, maxChars),
    truncated: redacted.length > maxChars,
    tripwireClean: tripwire.clean,
    tripwireFindings: tripwire.findings,
  };
}

export function commitCleanSessionChanges(
  db: Db,
  sessionId: string,
  input: { message: string; securityPolicy?: PluginSecurityPolicy },
): {
  commitSha: string;
  branch: string | null;
  filesCommitted: string[];
  committedFiles: string[];
} {
  const message = input.message.trim();
  if (!message) throw new ValidationError('Commit message cannot be empty');

  const review = getCleanWorkspaceDiff(db, sessionId, {
    securityPolicy: input.securityPolicy,
  });
  if (!review.tripwireClean) {
    throw new ValidationError(
      `Credential tripwire blocked commit: ${review.tripwireFindings.map((f) => f.detail).join('; ')}`,
    );
  }

  const session = loadSession(db, sessionId);
  if (session.item_id && tableExists(db, 'item_arch_contract')) {
    const contract = getItemArchContract(db, session.item_id, session.project_key);
    if (contract?.mode === 'enforce') {
      const archGate = evaluateItemArchitectureGate(db, session.item_id, {
        projectKey: session.project_key,
        workspaceDir: review.effectiveDir,
        sessionId,
      });
      if (!archGate.canReleaseGate) {
        const reason =
          archGate.compact.topIssue ??
          archGate.staleReason ??
          `status=${archGate.overallStatus}, freshness=${archGate.freshness}`;
        throw new AppError(
          'architecture_violation',
          `Architecture gate blocked commit on ${session.item_id} (enforce mode, rev ${archGate.revision}): ${reason}`,
        );
      }
    }
  }
  const preRunmark = parseStoredRunmark(session.pre_runmark_json);
  const diffInfo = diffWorkspaceRunmark(review.effectiveDir, preRunmark);
  const preDirtySet = new Set(Object.keys(preRunmark?.dirtyFileHashes ?? {}));
  const safeFiles = diffInfo.sessionDirtyFiles.filter((f) => !preDirtySet.has(f));
  if (safeFiles.length === 0) {
    throw new ValidationError('No uncommitted session-owned files available to commit');
  }

  const addRes = execGit(review.effectiveDir, ['add', '--', ...safeFiles]);
  if (!addRes.ok) {
    throw new ValidationError(`git add failed: ${redactText(addRes.stderr)}`);
  }
  const commitRes = execGit(review.effectiveDir, ['commit', '-m', message, '--', ...safeFiles]);
  if (!commitRes.ok) {
    throw new ValidationError(`git commit failed: ${redactText(commitRes.stderr)}`);
  }
  const headRes = execGit(review.effectiveDir, ['rev-parse', 'HEAD']);
  db.prepare(
    `UPDATE agent_session
        SET archive_blocked = 0,
            status = CASE WHEN status = 'architecture_blocked' THEN 'completed' ELSE status END,
            updated_at = ?
      WHERE session_id = ?`,
  ).run(nowIso(), sessionId);
  return {
    commitSha: headRes.stdout.trim(),
    branch: diffInfo.postRunmark.branch,
    filesCommitted: safeFiles,
    committedFiles: safeFiles,
  };
}

export type SessionRevertMode = 'worktree_discard' | 'committed_revert' | 'dirty_worktree_restore';

export interface SessionRevertResult {
  sessionId: string;
  mode: SessionRevertMode;
  restoredFiles: string[];
  rolledBackFiles: string[];
  revertedCommits: string[];
  protectedPreDirtyFiles: string[];
  negativeSampleId: number | null;
}

export function revertSessionChanges(
  db: Db,
  sessionId: string,
  options: { reason?: string; userTag?: string } = {},
): SessionRevertResult {
  const session = loadSession(db, sessionId);
  const effectiveDir = resolve(session.worktree_path ?? session.cwd);
  const preRunmark = parseStoredRunmark(session.pre_runmark_json);
  const preDirtySet = new Set(Object.keys(preRunmark?.dirtyFileHashes ?? {}));
  const now = nowIso();

  const managedWt = session.worktree_path
    ? db
        .prepare<{ id: number; repo_root: string; worktree_path: string }>(
          `SELECT id, repo_root, worktree_path FROM managed_worktree
            WHERE worktree_path = ? AND status IN ('active', 'ready_cleanup', 'stale_dirty')`,
        )
        .get(resolve(session.worktree_path))
    : undefined;

  let mode: SessionRevertMode;
  const restoredFiles: string[] = [];
  const revertedCommits: string[] = [];

  if (managedWt) {
    mode = 'worktree_discard';
    if (existsSync(managedWt.worktree_path)) {
      const rmRes = execGit(managedWt.repo_root, [
        'worktree',
        'remove',
        '--force',
        managedWt.worktree_path,
      ]);
      if (!rmRes.ok && existsSync(managedWt.worktree_path)) {
        rmSync(managedWt.worktree_path, { recursive: true, force: true });
        execGit(managedWt.repo_root, ['worktree', 'prune']);
      }
    }
    db.prepare(
      `UPDATE managed_worktree
          SET status = 'cleaned', dirty_count = 0, dirty_files_json = '[]',
              cleaned_at = ?, clean_reason = 'session_rollback', updated_at = ?
        WHERE id = ?`,
    ).run(now, now, managedWt.id);
  } else {
    if (!existsSync(effectiveDir)) {
      throw new ValidationError(`Workspace directory does not exist: ${effectiveDir}`);
    }
    const diffInfo = diffWorkspaceRunmark(effectiveDir, preRunmark);

    // 1. Clean uncommitted session-owned dirty & untracked files first (protecting preDirtySet)
    if (diffInfo.sessionDirtyFiles.length > 0) {
      const untrackedSet = new Set(diffInfo.untrackedSessionFiles);
      const trackedToRestore = diffInfo.sessionDirtyFiles.filter(
        (f) => !preDirtySet.has(f) && !untrackedSet.has(f),
      );
      const untrackedToRemove = diffInfo.untrackedSessionFiles.filter((f) => !preDirtySet.has(f));

      if (trackedToRestore.length > 0) {
        const checkoutRes = execGit(effectiveDir, [
          'checkout',
          'HEAD',
          '--',
          ...trackedToRestore,
        ]);
        if (!checkoutRes.ok) {
          throw new AppError(
            'rollback_conflict',
            `Failed to restore tracked files: ${redactText(checkoutRes.stderr)}`,
          );
        }
        restoredFiles.push(...trackedToRestore);
      }

      for (const rel of untrackedToRemove) {
        const abs = resolve(effectiveDir, rel);
        if (abs.startsWith(effectiveDir + sep) && existsSync(abs)) {
          unlinkSync(abs);
          restoredFiles.push(rel);
        }
      }
    }

    // Check for unsafe HEAD divergence (HEAD moved to a non-descendant ref)
    if (
      preRunmark?.headSha &&
      diffInfo.postRunmark.headSha &&
      preRunmark.headSha !== diffInfo.postRunmark.headSha &&
      diffInfo.commitShas.length === 0
    ) {
      const anc = execGit(effectiveDir, [
        'merge-base',
        '--is-ancestor',
        preRunmark.headSha,
        diffInfo.postRunmark.headSha,
      ]);
      if (!anc.ok) {
        throw new AppError(
          'rollback_conflict',
          `Workspace HEAD (${diffInfo.postRunmark.headSha.slice(0, 8)}) diverged from session baseline (${preRunmark.headSha.slice(0, 8)}); manual git inspection required.`,
        );
      }
    }

    // 2. Revert any session commits in reverse chronological order without `--hard` reset
    if (diffInfo.commitShas.length > 0) {
      mode = 'committed_revert';
      for (const sha of [...diffInfo.commitShas].reverse()) {
        const rev = execGit(effectiveDir, ['revert', '--no-edit', sha]);
        if (!rev.ok) {
          execGit(effectiveDir, ['revert', '--abort']);
          throw new AppError(
            'rollback_conflict',
            `git revert conflict on ${sha.slice(0, 8)}; aborted safely without touching working tree`,
          );
        }
        revertedCommits.push(sha);
      }
      for (const cf of diffInfo.committedFiles) {
        if (!restoredFiles.includes(cf)) {
          restoredFiles.push(cf);
        }
      }
    } else {
      mode = 'dirty_worktree_restore';
    }
  }

  db.prepare(
    `UPDATE session_harvest SET human_outcome = 'rolled_back', updated_at = ? WHERE session_id = ?`,
  ).run(now, sessionId);
  db.prepare(
    'UPDATE agent_session SET archive_blocked = 0, updated_at = ? WHERE session_id = ?',
  ).run(now, sessionId);

  const negSample = recordImplicitNegativeSample(db, {
    module: 'agent_execution',
    projectKey: session.project_key,
    sourceKind: 'session_rollback',
    sourceRef: `rollback:${sessionId}`,
    targetKind: session.item_id ? 'item' : 'agent_session',
    targetId: session.item_id ?? sessionId,
    aiWrongAction: `session_changes:${mode}`,
    humanRightAction: options.reason?.trim() || 'Rolled back agent session changes',
    counterExample: `Session ${session.title.slice(0, 48)} rolled back (${mode})${options.reason ? `: ${options.reason}` : ''}`,
    userTag: options.userTag ?? null,
  });

  return {
    sessionId,
    mode,
    restoredFiles,
    rolledBackFiles: restoredFiles,
    revertedCommits,
    protectedPreDirtyFiles: [...preDirtySet],
    negativeSampleId: negSample?.id ?? null,
  };
}
