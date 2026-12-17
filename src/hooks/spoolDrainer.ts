/**
 * Cooperative Single-Drainer Spool Consumer (`<navmarkHome>/spool/events/*.json` -> `navmark.db`).
 *
 * Guarantees:
 * - Zero `SQLITE_BUSY` contention: exclusive `drain.lock` (`O_CREAT | O_EXCL`) with 15s stale/dead
 *   PID recovery batches N spooled hook events into a single `withTx` SQLite transaction.
 * - Zero-spam ledger: read-only casual Q&A sessions never create `item`, `session_harvest`, or
 *   `observation_event` rows (`ephemeral_readonly = 1`, auto-pruned after 24h).
 * - Anti-hallucination `hook_attested` verification: rejects shell chaining/subshells, rejects
 *   partial test subsets (`vitest run foo.test.ts` != `vitest run`), requires dual exit/assertion
 *   corroboration, and downgrades `passed` checks to `stale` (`superseded_by_edit`) on subsequent edits.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  watch,
  writeSync,
  type FSWatcher,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { withTx, type Db } from '../db/index.js';
import {
  getAgentSession,
  linkAgentSessionToItem,
  upsertAgentSession,
} from '../domain/agentSessions.js';
import { findItem } from '../domain/items.js';
import { nowIso } from '../domain/ids.js';
import {
  installationHome,
  resolveServerLocalDeviceId,
} from '../domain/installation.js';
import { recordObservation } from '../domain/observations.js';
import {
  formatTrustedCommandLine,
  getProjectTrustedCommands,
  syncFastProjectCache,
} from '../domain/projects.js';
import { ingestSettledSessionTree } from '../domain/sessionHarvest.js';
import {
  invalidateStaleVerificationsOnEdit,
  matchTrustedCommandAndCwd,
  recordAttestedVerification,
} from '../domain/worklinks.js';
import {
  captureWorkspaceRunmark,
  diffWorkspaceRunmark,
} from '../domain/workspaceRunmark.js';
import type { PluginSecurityPolicy } from '../shared/pluginSdk.js';
import { redactCredentials, type SecretLiteralProbe } from '../shared/redactor.js';
import type {
  HarvestedCommandRun,
  TrajectoryDetour,
  TrustedCommandSpec,
} from '../shared/types.js';
import type { SpooledHookEvent } from './hookEntry.js';

const LOCK_STALE_MS = 15_000;
const EPHEMERAL_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAIN_BRANCH_NAMES = new Set(['main', 'master', 'develop', 'dev', 'trunk', 'HEAD', '']);
const SHELL_CHAIN_OR_SUBSHELL_RE = /[;&|`$<>\\\r\n\0]/;
const LEADING_CD_RE = /^\s*cd\s+/;
const ITEM_ID_RE = /\b((?:BUG|REQ)-\d{3,6})\b/i;

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function acquireDrainLock(lockPath: string): (() => void) | null {
  mkdirSync(resolve(lockPath, '..'), { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      const body = JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now() });
      writeSync(fd, body, 0, 'utf8');
      closeSync(fd);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore already cleaned
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        return null;
      }
      if (attempt === 0) {
        try {
          const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as {
            pid?: number;
            acquiredAtMs?: number;
          };
          const ageMs = Date.now() - Number(raw.acquiredAtMs ?? 0);
          const alive = typeof raw.pid === 'number' ? isPidAlive(raw.pid) : false;
          if (!alive || ageMs > LOCK_STALE_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          try {
            unlinkSync(lockPath);
            continue;
          } catch {
            return null;
          }
        }
      }
      return null;
    }
  }
  return null;
}

function resolveRegisteredProject(
  db: Db,
  mainRepoRoot: string,
  checkoutRoot: string,
): { projectKey: string; checkoutId: number | null; repoPath: string } | null {
  const mainReal = safeRealpath(mainRepoRoot);
  const coReal = safeRealpath(checkoutRoot);

  const checkouts = db
    .prepare<{ id: number; path: string; project_key: string }>(
      `SELECT c.id, c.path, p.project_key
         FROM checkout c
         JOIN project p ON p.id = c.project_id
        WHERE c.device_id IS NULL AND c.path NOT LIKE 'navmark-device://%'
        ORDER BY length(c.path) DESC`,
    )
    .all();

  for (const row of checkouts) {
    const candidate = safeRealpath(row.path);
    if (
      coReal === candidate ||
      coReal.startsWith(`${candidate}${sep}`) ||
      mainReal === candidate ||
      mainReal.startsWith(`${candidate}${sep}`)
    ) {
      return { projectKey: row.project_key, checkoutId: row.id, repoPath: row.path };
    }
  }

  const wt = db
    .prepare<{ project_key: string; repo_root: string }>(
      'SELECT project_key, repo_root FROM managed_worktree WHERE worktree_path = ? LIMIT 1',
    )
    .get(resolve(checkoutRoot));
  if (wt) {
    return { projectKey: wt.project_key, checkoutId: null, repoPath: wt.repo_root };
  }

  return null;
}

function resolveAutoBoundItemId(
  db: Db,
  projectKey: string,
  branch: string | null,
  mentionedItemId: string | null | undefined,
  promptText: string | undefined,
): string | null {
  const candidates: string[] = [];
  if (mentionedItemId) candidates.push(mentionedItemId);
  if (branch) {
    const m = ITEM_ID_RE.exec(branch);
    if (m?.[1]) candidates.push(m[1]);
  }
  if (promptText) {
    const m = ITEM_ID_RE.exec(promptText);
    if (m?.[1]) candidates.push(m[1]);
  }

  for (const candidate of candidates) {
    const found = findItem(db, candidate);
    if (found) return found.id;
  }

  if (branch && !MAIN_BRANCH_NAMES.has(branch)) {
    const branchItems = db
      .prepare<{ item_id: string }>(
        `SELECT DISTINCT ib.item_id
           FROM item_branch ib
           JOIN item i ON i.id = ib.item_id
           LEFT JOIN project p ON p.id = ib.project_id
          WHERE ib.branch_name = ?
            AND i.status <> 'released'
            AND (p.project_key = ? OR ib.project_id IS NULL)
          LIMIT 2`,
      )
      .all(branch, projectKey);
    if (branchItems.length === 1 && branchItems[0]) {
      return branchItems[0].item_id;
    }
  }

  return null;
}

function canonicalizePackageManagerTokens(tokens: string[]): string[][] {
  if (tokens.length === 2 && (tokens[0] === 'npm' || tokens[0] === 'pnpm' || tokens[0] === 'bun') && tokens[1] === 'test') {
    return [tokens, [tokens[0], 'run', 'test']];
  }
  if (
    tokens.length === 3 &&
    (tokens[0] === 'npm' || tokens[0] === 'pnpm' || tokens[0] === 'bun') &&
    tokens[1] === 'run' &&
    tokens[2] === 'test'
  ) {
    return [tokens, [tokens[0], 'test']];
  }
  return [tokens];
}

function matchStrictHookTrustedCommand(
  db: Db,
  projectKey: string,
  rawCommand: string,
  rawExecCwd: string,
  checkoutRoot: string,
  repoPath: string,
): { spec: TrustedCommandSpec; canonicalTokens: string[]; effectiveRoot: string } | null {
  if (!rawCommand || SHELL_CHAIN_OR_SUBSHELL_RE.test(rawCommand) || LEADING_CD_RE.test(rawCommand)) {
    return null;
  }
  const rawTokens = rawCommand.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return null;

  const execReal = safeRealpath(rawExecCwd);
  const coReal = safeRealpath(checkoutRoot);
  const repoReal = safeRealpath(repoPath);
  const extraRoots = [checkoutRoot, coReal, repoPath, repoReal];

  for (const variant of canonicalizePackageManagerTokens(rawTokens)) {
    const cmdObj = { executable: variant[0]!, args: variant.slice(1) };
    // Try both rawExecCwd and realpath(rawExecCwd) against registered roots
    const matched =
      matchTrustedCommandAndCwd(db, projectKey, cmdObj, rawExecCwd, extraRoots) ??
      matchTrustedCommandAndCwd(db, projectKey, cmdObj, execReal, extraRoots);
    if (matched) {
      return {
        spec: matched.matched,
        canonicalTokens: [matched.matched.executable, ...matched.matched.args],
        effectiveRoot: matched.checkoutRoot,
      };
    }
  }

  return null;
}

interface SessionSpoolAccumulator {
  editedFiles: string[];
  commandsRan: HarvestedCommandRun[];
  detours: TrajectoryDetour[];
  verifiedCommandLogs: Array<{
    executable: string;
    args: string[];
    cwd: string;
    checkoutRoot: string;
    exitCode: number;
    outputExcerpt: string;
    codeFingerprintAtRun: string | null;
  }>;
}

function loadSessionAccumulator(metadata: Record<string, unknown>): SessionSpoolAccumulator {
  const acc = metadata.hookSpool as Partial<SessionSpoolAccumulator> | undefined;
  return {
    editedFiles: Array.isArray(acc?.editedFiles) ? [...acc.editedFiles] : [],
    commandsRan: Array.isArray(acc?.commandsRan) ? [...acc.commandsRan] : [],
    detours: Array.isArray(acc?.detours) ? [...acc.detours] : [],
    verifiedCommandLogs: Array.isArray(acc?.verifiedCommandLogs) ? [...acc.verifiedCommandLogs] : [],
  };
}

export interface DrainSpoolOptions {
  navmarkHome?: string;
  userHome?: string;
  maxEvents?: number;
  securityPolicy?: PluginSecurityPolicy;
}

export interface DrainSpoolResult {
  skippedByLock: boolean;
  processed: number;
  sessionsTouched: number;
  verificationsRecorded: number;
  verificationsInvalidated: number;
  ephemeralPruned: number;
}

export function spoolEventsDir(options: { navmarkHome?: string; userHome?: string } = {}): string {
  const navHome = options.navmarkHome ?? installationHome(options.userHome);
  return join(navHome, 'spool', 'events');
}

export async function drainSpoolEvents(
  db: Db,
  options: DrainSpoolOptions = {},
): Promise<DrainSpoolResult> {
  const userHome = options.userHome ?? homedir();
  const navHome = options.navmarkHome ?? installationHome(userHome);
  const eventsDir = join(navHome, 'spool', 'events');
  if (!existsSync(eventsDir)) {
    return {
      skippedByLock: false,
      processed: 0,
      sessionsTouched: 0,
      verificationsRecorded: 0,
      verificationsInvalidated: 0,
      ephemeralPruned: 0,
    };
  }

  const lockPath = join(navHome, 'spool', 'drain.lock');
  const releaseLock = acquireDrainLock(lockPath);
  if (!releaseLock) {
    return {
      skippedByLock: true,
      processed: 0,
      sessionsTouched: 0,
      verificationsRecorded: 0,
      verificationsInvalidated: 0,
      ephemeralPruned: 0,
    };
  }

  try {
    const files = readdirSync(eventsDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .slice(0, Math.min(Math.max(options.maxEvents ?? 250, 1), 1000));

    if (files.length === 0) {
      return {
        skippedByLock: false,
        processed: 0,
        sessionsTouched: 0,
        verificationsRecorded: 0,
        verificationsInvalidated: 0,
        ephemeralPruned: 0,
      };
    }

    let liveSecrets: SecretLiteralProbe[] = [];
    if (options.securityPolicy?.collectLiveSecrets) {
      try {
        liveSecrets = options.securityPolicy.collectLiveSecrets({
          homeDir: userHome,
          navmarkHome: navHome,
          env: process.env,
        });
      } catch {
        liveSecrets = [];
      }
    }

    const parsedEvents: Array<{ filePath: string; ev: SpooledHookEvent }> = [];
    const corruptedFiles: string[] = [];

    for (const name of files) {
      const fullPath = join(eventsDir, name);
      try {
        const raw = readFileSync(fullPath, 'utf8');
        const parsed = JSON.parse(raw) as SpooledHookEvent;
        if (parsed && typeof parsed === 'object' && parsed.version === 1 && parsed.sessionId) {
          parsedEvents.push({ filePath: fullPath, ev: parsed });
        } else {
          corruptedFiles.push(fullPath);
        }
      } catch {
        corruptedFiles.push(fullPath);
      }
    }

    for (const bad of corruptedFiles) {
      try {
        unlinkSync(bad);
      } catch {
        // ignore
      }
    }

    const sessionsTouched = new Set<string>();
    const projectsToRefreshCache = new Set<string>();
    const sessionsToSettle: Array<{ sessionId: string; checkoutRoot: string; projectKey: string; checkoutId: number | null }> = [];
    let verificationsRecorded = 0;
    let verificationsInvalidated = 0;
    let ephemeralPruned = 0;

    const scrub = (s: string | null | undefined): string =>
      s
        ? redactCredentials(s, {
            liveSecrets,
            preserveSignedMediaHost: options.securityPolicy?.preserveSignedMediaHost,
          })
        : '';

    withTx(db, () => {
      for (const { ev } of parsedEvents) {
        const proj = resolveRegisteredProject(db, ev.mainRepoRoot, ev.checkoutRoot);
        if (!proj) continue;

        if (ev.kind === 'git_commit') {
          projectsToRefreshCache.add(proj.projectKey);
          const localDeviceId = resolveServerLocalDeviceId(userHome) ?? 'local_device';
          try {
            recordObservation(
              db,
              {
                deviceId: localDeviceId,
                projectKey: proj.projectKey,
                ...(proj.checkoutId ? { checkoutId: proj.checkoutId, checkoutPath: proj.repoPath } : {}),
                kind: 'git_worktree',
                branchName: ev.branch,
                headSha: ev.headSha,
                dirty: false,
                source: 'hook:git-post-commit',
                summary: `Local commit ${ev.headSha?.slice(0, 12) ?? ''} on ${ev.branch ?? 'detached HEAD'}`,
              },
              { localDeviceId },
            );
          } catch {
            // duplicate or unverified checkout ignored
          }
          continue;
        }

        let session = getAgentSession(db, ev.sessionId);
        const boundItemId =
          session?.itemId ??
          resolveAutoBoundItemId(
            db,
            proj.projectKey,
            ev.branch,
            ev.mentionedItemId,
            ev.promptExcerpt,
          );

        if (!session) {
          const preRunmark = captureWorkspaceRunmark(ev.checkoutRoot);
          session = upsertAgentSession(db, {
            sessionId: ev.sessionId,
            runtimePlugin: ev.harness,
            origin: 'hook_passive',
            projectKey: proj.projectKey,
            cwd: proj.repoPath,
            worktreePath:
              safeRealpath(ev.checkoutRoot) !== safeRealpath(proj.repoPath)
                ? ev.checkoutRoot
                : null,
            branch: ev.branch,
            itemId: boundItemId,
            title: ev.promptExcerpt
              ? scrub(ev.promptExcerpt).slice(0, 120)
              : `${ev.harness} (${ev.branch ?? proj.projectKey})`,
            status: ev.kind === 'session_stop' ? 'idle' : 'running',
            settled: ev.kind === 'session_stop',
            turnCount: ev.kind === 'prompt_submit' ? 1 : 0,
            lastUserMessage: ev.promptExcerpt ? scrub(ev.promptExcerpt) : null,
            preRunmark,
          });
        } else if (boundItemId && !session.itemId) {
          session = linkAgentSessionToItem(db, session.sessionId, boundItemId);
        }

        sessionsTouched.add(session.sessionId);
        const acc = loadSessionAccumulator(session.metadata);

        if (ev.kind === 'prompt_submit') {
          session = upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            branch: ev.branch ?? session.branch,
            itemId: boundItemId ?? session.itemId,
            title:
              session.title === session.sessionId && ev.promptExcerpt
                ? scrub(ev.promptExcerpt).slice(0, 120)
                : session.title,
            status: 'running',
            settled: false,
            turnCount: session.turnCount + 1,
            lastUserMessage: ev.promptExcerpt ? scrub(ev.promptExcerpt) : session.lastUserMessage,
            metadata: { ...session.metadata, hookSpool: acc },
          });
        } else if (ev.kind === 'file_edit') {
          for (const fp of ev.filePaths ?? []) {
            const cleanFp = scrub(fp);
            if (cleanFp && !acc.editedFiles.includes(cleanFp)) {
              acc.editedFiles.push(cleanFp);
            }
          }
          if (session.itemId) {
            verificationsInvalidated += invalidateStaleVerificationsOnEdit(db, {
              itemId: session.itemId,
              workspaceDir: ev.checkoutRoot,
            });
          }
          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            status: 'running',
            settled: false,
            changedFiles: acc.editedFiles,
            metadata: { ...session.metadata, hookSpool: acc },
          });
        } else if (ev.kind === 'command_exec' && ev.command) {
          const cleanCmd = scrub(ev.command);
          const cleanExcerpt = ev.outputExcerpt ? scrub(ev.outputExcerpt) : null;
          const strictMatch = matchStrictHookTrustedCommand(
            db,
            proj.projectKey,
            cleanCmd,
            ev.cwd,
            ev.checkoutRoot,
            proj.repoPath,
          );

          const isFailed =
            ev.isFailureEvent === true ||
            (typeof ev.exitCode === 'number' && ev.exitCode !== 0) ||
            ev.hasFailAssertion === true;
          const isPassed =
            !isFailed &&
            ((typeof ev.exitCode === 'number' && ev.exitCode === 0) ||
              (ev.exitCode === null && ev.hasPassAssertion === true));
          const corroborated = isPassed || isFailed;

          acc.commandsRan.push({
            cmd: strictMatch ? formatTrustedCommandLine(strictMatch.spec) : cleanCmd,
            matchedContract: strictMatch ? strictMatch.spec.kind : null,
            outputExcerpt: cleanExcerpt,
            corroborated,
            passed: corroborated ? isPassed : null,
            exitCode: typeof ev.exitCode === 'number' ? ev.exitCode : isPassed ? 0 : isFailed ? 1 : null,
          });

          if (isFailed) {
            acc.detours.push({
              kind: 'failed_cmd',
              detail: `Command failed (${cleanCmd}): ${cleanExcerpt ?? 'non-zero exit'}`,
            });
          }

          if (strictMatch && corroborated && (strictMatch.spec.kind === 'check' || strictMatch.spec.kind === 'test')) {
            const effectiveExitCode = isPassed ? 0 : typeof ev.exitCode === 'number' && ev.exitCode !== 0 ? ev.exitCode : 1;
            const currentRm = captureWorkspaceRunmark(strictMatch.effectiveRoot);
            acc.verifiedCommandLogs.push({
              executable: strictMatch.spec.executable,
              args: strictMatch.spec.args,
              cwd: strictMatch.spec.cwdRel
                ? resolve(strictMatch.effectiveRoot, strictMatch.spec.cwdRel)
                : strictMatch.effectiveRoot,
              checkoutRoot: strictMatch.effectiveRoot,
              exitCode: effectiveExitCode,
              outputExcerpt: cleanExcerpt ?? `exit=${effectiveExitCode}`,
              codeFingerprintAtRun: currentRm.codeFingerprint ?? null,
            });

            if (session.itemId) {
              recordAttestedVerification(db, {
                itemId: session.itemId,
                projectKey: proj.projectKey,
                attestationTier: 'hook_attested',
                executedCommand: {
                  executable: strictMatch.spec.executable,
                  args: strictMatch.spec.args,
                },
                executedCwd: strictMatch.spec.cwdRel
                  ? resolve(strictMatch.effectiveRoot, strictMatch.spec.cwdRel)
                  : strictMatch.effectiveRoot,
                exitCode: effectiveExitCode,
                outputExcerpt: cleanExcerpt ?? `exit=${effectiveExitCode}`,
                environment: `hook:${ev.harness}`,
                actor: 'hook',
                allowedCheckoutRoots: [strictMatch.effectiveRoot, ev.checkoutRoot, proj.repoPath],
              });
              verificationsRecorded += 1;
            }
          }

          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            status: 'running',
            settled: false,
            metadata: { ...session.metadata, hookSpool: acc },
          });
        } else if (ev.kind === 'session_stop') {
          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            branch: ev.branch ?? session.branch,
            status: 'idle',
            settled: true,
            lastAssistantMessage: ev.lastAssistantExcerpt
              ? scrub(ev.lastAssistantExcerpt)
              : session.lastAssistantMessage,
            metadata: { ...session.metadata, hookSpool: acc },
          });
          sessionsToSettle.push({
            sessionId: session.sessionId,
            checkoutRoot: ev.checkoutRoot,
            projectKey: proj.projectKey,
            checkoutId: proj.checkoutId,
          });
          projectsToRefreshCache.add(proj.projectKey);
        }
      }

      // Prune >24h ephemeral read-only Q&A shadow sessions
      const cutoffIso = new Date(Date.now() - EPHEMERAL_RETENTION_MS).toISOString();
      const pruneRes = db
        .prepare('DELETE FROM agent_session WHERE ephemeral_readonly = 1 AND updated_at < ?')
        .run(cutoffIso);
      ephemeralPruned = pruneRes.changes;
    });

    // Settle completed sessions (WorkspaceRunmark diff + Zero-Spam classification)
    for (const target of sessionsToSettle) {
      const current = getAgentSession(db, target.sessionId);
      if (!current) continue;
      const acc = loadSessionAccumulator(current.metadata);
      const wsDiff = diffWorkspaceRunmark(target.checkoutRoot, current.preRunmark);

      // Post-test edit check at Stop: if codeFingerprint drifted after any passing verification
      if (current.itemId) {
        verificationsInvalidated += invalidateStaleVerificationsOnEdit(db, {
          itemId: current.itemId,
          workspaceDir: target.checkoutRoot,
          currentCodeFingerprint: wsDiff.postRunmark.codeFingerprint ?? '',
        });
      }

      const isPureCasualChat =
        !current.itemId &&
        wsDiff.allChangedFiles.length === 0 &&
        wsDiff.commitShas.length === 0 &&
        acc.commandsRan.length === 0 &&
        acc.editedFiles.length === 0;

      if (isPureCasualChat) {
        db.prepare(
          'UPDATE agent_session SET ephemeral_readonly = 1, settled = 1, status = \'idle\', updated_at = ? WHERE session_id = ?',
        ).run(nowIso(), current.sessionId);
        continue;
      }

      await ingestSettledSessionTree(
        db,
        {
          runtimePlugin: current.runtimePlugin,
          mainSessionId: current.sessionId,
          commandsRan: acc.commandsRan,
          detours: acc.detours,
          harvestSource: 'hook_events',
        },
        { triggerEvolution: true },
      );

      if (!current.itemId && (wsDiff.allChangedFiles.length > 0 || wsDiff.commitShas.length > 0)) {
        const localDeviceId = resolveServerLocalDeviceId(userHome) ?? 'local_device';
        try {
          recordObservation(
            db,
            {
              deviceId: localDeviceId,
              projectKey: target.projectKey,
              kind: 'git_worktree',
              branchName: wsDiff.postRunmark.branch,
              headSha: wsDiff.postRunmark.headSha,
              dirty: wsDiff.sessionDirtyFiles.length > 0,
              source: `hook:${current.runtimePlugin}`,
              summary: `Unlinked session touched ${wsDiff.allChangedFiles.length} file(s) (${wsDiff.commitShas.length} commit(s))`,
              payload: {
                sessionId: current.sessionId,
                changedFiles: wsDiff.allChangedFiles.slice(0, 30),
                commitShas: wsDiff.commitShas.slice(0, 10),
              },
            },
            { localDeviceId },
          );
        } catch {
          // ignore duplicate observation
        }
      }
    }

    for (const pk of projectsToRefreshCache) {
      try {
        syncFastProjectCache(db, pk);
      } catch {
        // non-fatal
      }
    }

    // Unlink processed spool files only AFTER DB persistence succeeds
    for (const { filePath } of parsedEvents) {
      try {
        unlinkSync(filePath);
      } catch {
        // ignore
      }
    }

    return {
      skippedByLock: false,
      processed: parsedEvents.length,
      sessionsTouched: sessionsTouched.size,
      verificationsRecorded,
      verificationsInvalidated,
      ephemeralPruned,
    };
  } finally {
    releaseLock();
  }
}

/**
 * Retroactively attach a previously unlinked passive session's `WorkspaceRunmark` harvest
 * and still-fresh `hook_attested` command verifications when an item is claimed later.
 */
export function attachPassiveSessionEvidenceToItem(
  db: Db,
  sessionId: string,
  itemId: string,
): { attachedVerifications: number; staleSkipped: number } {
  const session = linkAgentSessionToItem(db, sessionId, itemId);
  db.prepare('UPDATE session_harvest SET item_id = ?, updated_at = ? WHERE session_id = ?').run(
    itemId,
    nowIso(),
    sessionId,
  );
  db.prepare('UPDATE rule_evaluation SET item_id = ? WHERE session_id = ?').run(
    itemId,
    sessionId,
  );

  if (!session.projectKey) {
    return { attachedVerifications: 0, staleSkipped: 0 };
  }

  const acc = loadSessionAccumulator(session.metadata);
  const effectiveDir = session.worktreePath ?? session.cwd;
  const currentFp = captureWorkspaceRunmark(effectiveDir).codeFingerprint ?? null;
  const trustedSpecs = getProjectTrustedCommands(db, session.projectKey);
  if (trustedSpecs.length === 0 || acc.verifiedCommandLogs.length === 0) {
    return { attachedVerifications: 0, staleSkipped: 0 };
  }

  let attachedVerifications = 0;
  let staleSkipped = 0;

  for (const log of acc.verifiedCommandLogs) {
    if (log.codeFingerprintAtRun && currentFp && log.codeFingerprintAtRun !== currentFp) {
      staleSkipped += 1;
      continue;
    }
    try {
      recordAttestedVerification(db, {
        itemId,
        projectKey: session.projectKey,
        attestationTier: 'hook_attested',
        executedCommand: { executable: log.executable, args: log.args },
        executedCwd: log.cwd,
        exitCode: log.exitCode,
        outputExcerpt: log.outputExcerpt,
        environment: `hook:${session.runtimePlugin}`,
        actor: 'hook',
        allowedCheckoutRoots: [log.checkoutRoot, effectiveDir, session.cwd],
      });
      attachedVerifications += 1;
    } catch {
      // skip non-matching command
    }
  }

  return { attachedVerifications, staleSkipped };
}

export interface SpoolDrainWorkerHandle {
  stop(): void;
  flush(): Promise<DrainSpoolResult>;
}

export function startSpoolDrainWorker(
  db: Db,
  options: DrainSpoolOptions & { intervalMs?: number } = {},
): SpoolDrainWorkerHandle {
  const dir = spoolEventsDir(options);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  let stopped = false;
  let inflight: Promise<DrainSpoolResult> | null = null;
  let watcher: FSWatcher | null = null;

  const flush = (): Promise<DrainSpoolResult> => {
    if (stopped) {
      return Promise.resolve({
        skippedByLock: false,
        processed: 0,
        sessionsTouched: 0,
        verificationsRecorded: 0,
        verificationsInvalidated: 0,
        ephemeralPruned: 0,
      });
    }
    if (inflight) return inflight;
    inflight = drainSpoolEvents(db, options).finally(() => {
      inflight = null;
    });
    return inflight;
  };

  try {
    watcher = watch(dir, () => {
      if (!stopped) void flush();
    });
    watcher.unref?.();
  } catch {
    watcher = null;
  }

  const intervalMs = Math.max(options.intervalMs ?? 2_000, 300);
  const timer = setInterval(() => {
    if (!stopped) void flush();
  }, intervalMs);
  timer.unref?.();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      try {
        watcher?.close();
      } catch {
        // ignore
      }
    },
    flush,
  };
}
