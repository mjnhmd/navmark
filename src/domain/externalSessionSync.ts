/**
 * Unified External Session Sync Service (`src/domain/externalSessionSync.ts`).
 *
 * Consolidates `src/server/wave2Bridge.ts` and `src/plugins/context.ts` onto a single
 * implementation with:
 * 1. Optional workspace scope enforcement (checkouts, managed worktrees, configured projectRoots).
 * 2. Active-only `preRunmark` auto-capture protection: captures `WorkspaceRunmark` ONLY when an
 *    external session is first observed while actively running; historical archived/settled sessions
 *    never fabricate fake code diffs from live disk (`snapshotAvailability = 'unavailable'`).
 * 3. Full forwarding of `injectedTopicIds`, `signals`, and `signalCoverage` into session harvest.
 */

import { existsSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import type { Db } from '../db/index.js';
import { resolveGitWorkspaceFast } from '../hooks/gitFast.js';
import type {
  ExternalHarvestSubmission,
  ExternalSessionUpsertInput,
  PluginContext,
  RuntimeSyncContext,
} from '../shared/pluginSdk.js';
import type { WorkspaceRunmark } from '../shared/types.js';
import { getAgentSession, upsertAgentSession } from './agentSessions.js';
import { expandTilde, readInstallation } from './installation.js';
import { ingestSettledSessionTree } from './sessionHarvest.js';
import { captureWorkspaceRunmark } from './workspaceRunmark.js';

const TERMINAL_OR_INACTIVE_STATUSES = new Set([
  'archived',
  'stopped',
  'completed',
  'done',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'idle',
]);

function safeRealpathSync(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isInsidePath(
  targetAbs: string,
  targetReal: string,
  baseAbs: string,
  baseReal: string,
): boolean {
  return (
    targetAbs === baseAbs ||
    targetAbs.startsWith(`${baseAbs}${sep}`) ||
    targetReal === baseReal ||
    targetReal.startsWith(`${baseReal}${sep}`)
  );
}

export interface WorkspaceScopeResolution {
  inScope: boolean;
  projectKey: string | null;
  worktreePath: string | null;
  branch: string | null;
}

export interface WorkspaceScopeResolver {
  resolve(rawCwd: string, rawWorktreePath?: string | null): WorkspaceScopeResolution;
}

export function createWorkspaceScopeResolver(
  db: Db,
  options: { userHome?: string } = {},
): WorkspaceScopeResolver {
  const checkoutEntries = (() => {
    try {
      return db
        .prepare<{ project_key: string; path: string }>(
          `SELECT p.project_key, COALESCE(c.local_path, c.path) AS path
             FROM checkout c
             JOIN project p ON p.id = c.project_id
            WHERE c.project_id IS NOT NULL AND c.path NOT LIKE 'navmark-device://%'`,
        )
        .all()
        .filter((r) => Boolean(r.path))
        .map((r) => ({
          projectKey: r.project_key,
          absPath: resolve(r.path),
          realPath: safeRealpathSync(r.path),
        }))
        .sort((a, b) => b.realPath.length - a.realPath.length);
    } catch {
      return [];
    }
  })();

  const managedWtEntries = (() => {
    try {
      return db
        .prepare<{ project_key: string; worktree_path: string; branch: string | null }>(
          'SELECT project_key, worktree_path, branch FROM managed_worktree',
        )
        .all()
        .filter((r) => Boolean(r.worktree_path))
        .map((r) => ({
          projectKey: r.project_key,
          absPath: resolve(r.worktree_path),
          realPath: safeRealpathSync(r.worktree_path),
          branch: r.branch,
        }))
        .sort((a, b) => b.realPath.length - a.realPath.length);
    } catch {
      return [];
    }
  })();

  const configuredRoots = (readInstallation(options.userHome).config?.projectRoots ?? []).map(
    (r) => {
      const abs = expandTilde(r, options.userHome);
      return { absPath: abs, realPath: safeRealpathSync(abs) };
    },
  );

  const scopeCache = new Map<string, WorkspaceScopeResolution>();

  return {
    resolve(rawCwd: string, rawWorktreePath?: string | null): WorkspaceScopeResolution {
      const key = `${rawCwd}::${rawWorktreePath ?? ''}`;
      const cached = scopeCache.get(key);
      if (cached) return cached;

      const probeDir = (rawWorktreePath?.trim() || rawCwd || '').trim();
      if (!probeDir) {
        const empty: WorkspaceScopeResolution = {
          inScope: false,
          projectKey: null,
          worktreePath: null,
          branch: null,
        };
        scopeCache.set(key, empty);
        return empty;
      }

      const abs = resolve(probeDir);
      const real = safeRealpathSync(probeDir);
      const cwdAbs = rawCwd ? resolve(rawCwd) : abs;
      const cwdReal = rawCwd ? safeRealpathSync(rawCwd) : real;

      for (const wt of managedWtEntries) {
        if (
          isInsidePath(abs, real, wt.absPath, wt.realPath) ||
          isInsidePath(cwdAbs, cwdReal, wt.absPath, wt.realPath)
        ) {
          const hit: WorkspaceScopeResolution = {
            inScope: true,
            projectKey: wt.projectKey,
            worktreePath: wt.absPath,
            branch: wt.branch,
          };
          scopeCache.set(key, hit);
          return hit;
        }
      }

      const gitWs =
        resolveGitWorkspaceFast(probeDir) ?? (rawCwd ? resolveGitWorkspaceFast(rawCwd) : null);
      const isLinkedGitWorktree = Boolean(gitWs && gitWs.checkoutRoot !== gitWs.mainRepoRoot);

      for (const co of checkoutEntries) {
        if (
          isInsidePath(abs, real, co.absPath, co.realPath) ||
          isInsidePath(cwdAbs, cwdReal, co.absPath, co.realPath) ||
          (gitWs &&
            (isInsidePath(
              gitWs.logicalMainRepoRoot,
              gitWs.mainRepoRoot,
              co.absPath,
              co.realPath,
            ) ||
              isInsidePath(gitWs.checkoutRoot, gitWs.checkoutRoot, co.absPath, co.realPath)))
        ) {
          const hit: WorkspaceScopeResolution = {
            inScope: true,
            projectKey: co.projectKey,
            worktreePath: isLinkedGitWorktree ? gitWs!.checkoutRoot : null,
            branch: gitWs?.branch ?? null,
          };
          scopeCache.set(key, hit);
          return hit;
        }
      }

      const insideConfiguredRoot = configuredRoots.some(
        (root) =>
          isInsidePath(abs, real, root.absPath, root.realPath) ||
          isInsidePath(cwdAbs, cwdReal, root.absPath, root.realPath) ||
          Boolean(
            gitWs &&
              isInsidePath(
                gitWs.logicalMainRepoRoot,
                gitWs.mainRepoRoot,
                root.absPath,
                root.realPath,
              ),
          ),
      );

      const out: WorkspaceScopeResolution = {
        inScope: insideConfiguredRoot,
        projectKey: null,
        worktreePath: isLinkedGitWorktree ? gitWs!.checkoutRoot : null,
        branch: gitWs?.branch ?? null,
      };
      scopeCache.set(key, out);
      return out;
    },
  };
}

export function isExternalSessionActivelyRunning(input: {
  status?: string | null;
  settled?: boolean;
}): boolean {
  if (input.settled === true) return false;
  const st = (input.status ?? '').trim().toLowerCase();
  if (!st) return false;
  return !TERMINAL_OR_INACTIVE_STATUSES.has(st);
}

export interface UnifiedExternalSyncOptions {
  runtimeId: string;
  enforceWorkspaceScope?: boolean;
  scopeResolver?: WorkspaceScopeResolver;
  runId?: string | null;
  triggerEvolution?: boolean;
  onHarvested?: (sessionId: string) => void;
  onSkippedOutOfScope?: (sessionId: string) => void;
  userHome?: string;
}

export function createUnifiedExternalSessionSync(
  db: Db,
  baseContext: PluginContext,
  options: UnifiedExternalSyncOptions,
): RuntimeSyncContext {
  const scopeResolver =
    options.scopeResolver ?? createWorkspaceScopeResolver(db, { userHome: options.userHome });
  const ignoredOutOfScopeIds = new Set<string>();
  const enforceScope = options.enforceWorkspaceScope === true;

  return {
    ...baseContext,
    upsertExternalSession(extInput: ExternalSessionUpsertInput) {
      if (
        enforceScope &&
        extInput.parentSessionId &&
        ignoredOutOfScopeIds.has(extInput.parentSessionId)
      ) {
        ignoredOutOfScopeIds.add(extInput.sessionId);
        options.onSkippedOutOfScope?.(extInput.sessionId);
        return;
      }

      const existing = getAgentSession(db, extInput.sessionId);
      const effectiveOrigin = extInput.origin ?? existing?.origin ?? 'external';
      const scope = scopeResolver.resolve(extInput.cwd, extInput.worktreePath);

      if (enforceScope && effectiveOrigin === 'external' && !scope.inScope && !existing) {
        ignoredOutOfScopeIds.add(extInput.sessionId);
        options.onSkippedOutOfScope?.(extInput.sessionId);
        return;
      }

      const effectiveWorktree = extInput.worktreePath ?? scope.worktreePath ?? null;
      const effectiveDir = effectiveWorktree || extInput.cwd;

      // Active-only preRunmark protection:
      // Capture preRunmark on first observation ONLY when the session is actively running.
      // Historical archived/settled sessions observed for the first time MUST NOT fabricate fake diffs.
      let resolvedPreRunmark: WorkspaceRunmark | null | undefined = extInput.preRunmark ?? undefined;
      let nextMetadata: Record<string, unknown> | undefined = extInput.metadata
        ? { ...extInput.metadata }
        : existing
          ? { ...existing.metadata }
          : undefined;

      if (!existing && !resolvedPreRunmark) {
        if (isExternalSessionActivelyRunning(extInput) && effectiveDir && existsSync(effectiveDir)) {
          resolvedPreRunmark = captureWorkspaceRunmark(effectiveDir);
        } else {
          resolvedPreRunmark = null;
          nextMetadata = {
            ...(nextMetadata ?? {}),
            snapshotAvailability: 'unavailable',
          };
        }
      }

      const preserveWrongRepo = existing?.status === 'wrong_repo' && existing.settled;
      upsertAgentSession(db, {
        ...extInput,
        projectKey: extInput.projectKey ?? scope.projectKey ?? null,
        worktreePath: effectiveWorktree,
        branch: extInput.branch ?? scope.branch ?? null,
        runtimePlugin: options.runtimeId,
        origin: effectiveOrigin,
        ...(preserveWrongRepo ? { status: 'wrong_repo', settled: true } : {}),
        ...(resolvedPreRunmark !== undefined ? { preRunmark: resolvedPreRunmark } : {}),
        ...(nextMetadata ? { metadata: nextMetadata } : {}),
      });
    },

    async ingestSettledSessionTree(submission: ExternalHarvestSubmission) {
      if (enforceScope && ignoredOutOfScopeIds.has(submission.mainSessionId)) {
        return;
      }
      if (!getAgentSession(db, submission.mainSessionId)) {
        return;
      }
      await ingestSettledSessionTree(
        db,
        {
          ...submission,
          runtimePlugin: submission.runtimePlugin || options.runtimeId,
        },
        {
          injectedTopicIds: submission.injectedTopicIds,
          triggerEvolution: options.triggerEvolution ?? true,
          runId: options.runId ?? null,
        },
      );
      options.onHarvested?.(submission.mainSessionId);
    },
  };
}
