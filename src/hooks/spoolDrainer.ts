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

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  watch,
  writeSync,
  type FSWatcher,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';

import { withTx, type Db } from '../db/index.js';
import {
  getAgentSession,
  linkAgentSessionToItem,
  upsertAgentSession,
} from '../domain/agentSessions.js';
import { graphItemDetail } from '../domain/graph.js';
import { findItem } from '../domain/items.js';
import { nowIso } from '../domain/ids.js';
import {
  installationHome,
  resolveServerLocalDeviceId,
} from '../domain/installation.js';
import { recordMetricEvent } from '../domain/metrics.js';
import { recordObservation } from '../domain/observations.js';
import {
  formatTrustedCommandLine,
  getProjectTrustedCommands,
  syncFastProjectCache,
} from '../domain/projects.js';
import { recordRuleInjections } from '../domain/ruleAttribution.js';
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
  ReasoningVisibility,
  SessionEvalSignalCounters,
  SignalCoverageState,
  TrajectoryDetour,
  TrustedCommandSpec,
} from '../shared/types.js';
import type { SpooledHookEvent } from './hookEntry.js';
import { writeSessionBindingProjection } from './sessionHotState.js';

/**
 * Upper bound before assuming a lock held by an allegedly alive PID is orphaned
 * (e.g. OS PID wraparound or wedged process). Live drainers taking >15s are NEVER stolen.
 */
const LOCK_HARD_STALE_MS = 10 * 60_000;
const EPHEMERAL_RETENTION_MS = 24 * 60 * 60 * 1000;
/**
 * How long a hook session may stay `settled = 0` with no activity before it is force-settled.
 * `SessionEnd` does not fire on crash / kill, so without this a session can stay "running" forever.
 */
export const ABANDONED_SESSION_MS = 2 * 60 * 60 * 1000;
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

export function acquireDrainLock(
  lockPath: string,
  hardStaleMs: number = LOCK_HARD_STALE_MS,
): (() => void) | null {
  mkdirSync(resolve(lockPath, '..'), { recursive: true, mode: 0o700 });
  const token = randomBytes(8).toString('hex');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      const body = JSON.stringify({ pid: process.pid, token, acquiredAtMs: Date.now() });
      writeSync(fd, body, 0, 'utf8');
      closeSync(fd);
      return () => {
        try {
          const cur = JSON.parse(readFileSync(lockPath, 'utf8')) as {
            pid?: number;
            token?: string;
          };
          if (cur.pid === process.pid && cur.token === token) {
            unlinkSync(lockPath);
          }
        } catch {
          // ignore already cleaned or replaced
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
          // Only reclaim lock if the owner process is dead, or if it exceeded the hard safety cap.
          if (!alive || ageMs > hardStaleMs) {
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
  earlyEditedFiles: string[];
  sessionStartHeadSha: string | null;
  transcriptPath: string | null;
  effort: string | null;
  reasoningVisibility: ReasoningVisibility;
  readCalls: number;
  searchCalls: number;
  readPathHashes: string[];
  editCalls: number;
  editFailures: number;
  cmdCalls: number;
  cmdFailures: number;
  retryLoops: number;
  readsBeforeFirstEdit: number;
  firstEditSeen: boolean;
  sawFailedCheck: boolean;
  f2pObserved: boolean;
  staleAfterPass: boolean;
  humanTurns: number;
  eventSeq: number;
  lastEventWatermark: string | null;
  lastCmdSig: string | null;
  consecutiveSameCmdFail: number;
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
    stale?: boolean;
  }>;
}

function loadSessionAccumulator(metadata: Record<string, unknown>): SessionSpoolAccumulator {
  const acc = metadata.hookSpool as Partial<SessionSpoolAccumulator> | undefined;
  return {
    editedFiles: Array.isArray(acc?.editedFiles) ? [...acc.editedFiles] : [],
    earlyEditedFiles: Array.isArray(acc?.earlyEditedFiles) ? [...acc.earlyEditedFiles] : [],
    sessionStartHeadSha: typeof acc?.sessionStartHeadSha === 'string' ? acc.sessionStartHeadSha : null,
    transcriptPath: typeof acc?.transcriptPath === 'string' ? acc.transcriptPath : null,
    effort: typeof acc?.effort === 'string' ? acc.effort : null,
    reasoningVisibility:
      acc?.reasoningVisibility === 'plaintext' ||
      acc?.reasoningVisibility === 'summary' ||
      acc?.reasoningVisibility === 'encrypted' ||
      acc?.reasoningVisibility === 'absent'
        ? acc.reasoningVisibility
        : 'unknown',
    readCalls: typeof acc?.readCalls === 'number' ? acc.readCalls : 0,
    searchCalls: typeof acc?.searchCalls === 'number' ? acc.searchCalls : 0,
    readPathHashes: Array.isArray(acc?.readPathHashes) ? [...acc.readPathHashes] : [],
    editCalls: typeof acc?.editCalls === 'number' ? acc.editCalls : 0,
    editFailures: typeof acc?.editFailures === 'number' ? acc.editFailures : 0,
    cmdCalls: typeof acc?.cmdCalls === 'number' ? acc.cmdCalls : 0,
    cmdFailures: typeof acc?.cmdFailures === 'number' ? acc.cmdFailures : 0,
    retryLoops: typeof acc?.retryLoops === 'number' ? acc.retryLoops : 0,
    readsBeforeFirstEdit: typeof acc?.readsBeforeFirstEdit === 'number' ? acc.readsBeforeFirstEdit : 0,
    firstEditSeen: Boolean(acc?.firstEditSeen),
    sawFailedCheck: Boolean(acc?.sawFailedCheck),
    f2pObserved: Boolean(acc?.f2pObserved),
    staleAfterPass: Boolean(acc?.staleAfterPass),
    humanTurns: typeof acc?.humanTurns === 'number' ? acc.humanTurns : 0,
    eventSeq: typeof acc?.eventSeq === 'number' ? acc.eventSeq : 0,
    lastEventWatermark: typeof acc?.lastEventWatermark === 'string' ? acc.lastEventWatermark : null,
    lastCmdSig: typeof acc?.lastCmdSig === 'string' ? acc.lastCmdSig : null,
    consecutiveSameCmdFail:
      typeof acc?.consecutiveSameCmdFail === 'number' ? acc.consecutiveSameCmdFail : 0,
    commandsRan: Array.isArray(acc?.commandsRan) ? [...acc.commandsRan] : [],
    detours: Array.isArray(acc?.detours) ? [...acc.detours] : [],
    verifiedCommandLogs: Array.isArray(acc?.verifiedCommandLogs)
      ? acc.verifiedCommandLogs.map((entry) => ({ ...entry }))
      : [],
  };
}

function probeTranscriptModelMeta(transcriptPath: string | null | undefined): {
  model: string | null;
  effort: string | null;
  reasoningVisibility: ReasoningVisibility;
} {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { model: null, effort: null, reasoningVisibility: 'unknown' };
  }
  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) {
      return { model: null, effort: null, reasoningVisibility: 'unknown' };
    }
    const headLen = Math.min(st.size, 32 * 1024);
    const buf = Buffer.allocUnsafe(headLen);
    const bytesRead = readSync(fd, buf, 0, headLen, 0);
    let rawText = buf.toString('utf8', 0, bytesRead);

    if (st.size > 48 * 1024) {
      const tailLen = Math.min(16 * 1024, st.size - headLen);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRead = readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
      rawText += `\n${tailBuf.toString('utf8', 0, tailRead)}`;
    }

    let model: string | null = null;
    let effort: string | null = null;
    let reasoningVisibility: ReasoningVisibility = 'unknown';

    for (const line of rawText.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      let rec: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        rec = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const msg =
        rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
          ? (rec.message as Record<string, unknown>)
          : null;
      const payload =
        rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
          ? (rec.payload as Record<string, unknown>)
          : null;

      const candidateModel =
        (typeof msg?.model === 'string' && msg.model.trim()) ||
        (typeof payload?.model === 'string' && payload.model.trim()) ||
        (typeof rec.model === 'string' && rec.model.trim()) ||
        null;
      if (candidateModel) model = candidateModel.slice(0, 120);

      const candidateEffort =
        (typeof payload?.effort === 'string' && payload.effort.trim()) ||
        (typeof payload?.reasoning_effort === 'string' && payload.reasoning_effort.trim()) ||
        (typeof rec.effort === 'string' && rec.effort.trim()) ||
        null;
      if (candidateEffort) effort = candidateEffort.slice(0, 40);

      if (payload?.encrypted_content || rec.encrypted_content) {
        reasoningVisibility = 'encrypted';
      } else if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
            reasoningVisibility = 'plaintext';
          } else if (b.type === 'redacted_thinking') {
            reasoningVisibility = 'encrypted';
          }
        }
      }
    }

    return { model, effort, reasoningVisibility };
  } catch {
    return { model: null, effort: null, reasoningVisibility: 'unknown' };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function normalizeRelToCheckout(rawPath: string, checkoutRoot: string): string {
  const normRoot = checkoutRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const normRealRoot = safeRealpath(checkoutRoot).replace(/\\/g, '/').replace(/\/+$/, '');
  let p = rawPath.replace(/\\/g, '/').trim();
  if (normRoot && p.startsWith(`${normRoot}/`)) {
    p = p.slice(normRoot.length + 1);
  } else if (normRealRoot && p.startsWith(`${normRealRoot}/`)) {
    p = p.slice(normRealRoot.length + 1);
  }
  return p.replace(/^\.\//, '');
}

function buildSignalsFromAccumulator(
  acc: SessionSpoolAccumulator,
  modelId: string | null,
): {
  signals: SessionEvalSignalCounters;
  signalCoverage: Partial<Record<keyof SessionEvalSignalCounters, SignalCoverageState>>;
} {
  return {
    signals: {
      modelId,
      effort: acc.effort,
      reasoningVisibility: acc.reasoningVisibility,
      humanTurns: acc.humanTurns,
      humanInterrupts: null,
      correctionTurns: null,
      readCalls: acc.readCalls,
      searchCalls: acc.searchCalls,
      editCalls: acc.editCalls,
      editFailures: acc.editFailures,
      cmdCalls: acc.cmdCalls,
      cmdFailures: acc.cmdFailures,
      retryLoops: acc.retryLoops,
      readsBeforeFirstEdit: acc.readsBeforeFirstEdit,
      f2pObserved: acc.f2pObserved,
    },
    signalCoverage: {
      modelId: modelId ? 'measured' : 'unavailable',
      effort: acc.effort ? 'measured' : 'unavailable',
      reasoningVisibility: acc.reasoningVisibility !== 'unknown' ? 'measured' : 'unavailable',
      humanTurns: 'measured',
      humanInterrupts: 'unavailable',
      correctionTurns: 'unavailable',
      readCalls: 'measured',
      searchCalls: 'measured',
      editCalls: 'measured',
      editFailures: 'measured',
      cmdCalls: 'measured',
      cmdFailures: 'measured',
      retryLoops: 'measured',
      readsBeforeFirstEdit: 'measured',
      f2pObserved: 'measured',
    },
  };
}

export interface DrainSpoolOptions {
  navmarkHome?: string;
  userHome?: string;
  maxEvents?: number;
  securityPolicy?: PluginSecurityPolicy;
  /** Force-settle hook sessions idle longer than this. Pass 0 to disable. Default 2h. */
  settleAbandonedAfterMs?: number;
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

/**
 * Fast, non-blocking check for pending spooled hook JSON files (<0.2ms when empty).
 */
export function hasPendingSpoolEvents(
  options: { navmarkHome?: string; userHome?: string } = {},
): boolean {
  try {
    const dir = spoolEventsDir(options);
    if (!existsSync(dir)) return false;
    return readdirSync(dir).some((f) => f.endsWith('.json'));
  } catch {
    return false;
  }
}

/**
 * Drain pending hook spool events only when `.json` files actually exist on disk.
 * Used by CLI commands and stdio MCP so hook events still consume cleanly when `navmark serve` is stopped.
 */
export async function drainPendingSpoolIfAny(
  db: Db,
  options: DrainSpoolOptions = {},
): Promise<number> {
  if (!hasPendingSpoolEvents(options)) return 0;
  const res = await drainSpoolEvents(db, options);
  return res.processed;
}

/**
 * Force-settle hook sessions whose host process never sent a `SessionEnd` (killed / crashed).
 *
 * Runs independently of spool contents: an abandoned session has no new events, which is exactly
 * the case where the spool directory is empty and the main drain loop returns early.
 */
function collectAbandonedSessions(
  db: Db,
  options: DrainSpoolOptions,
): Array<{ sessionId: string; checkoutRoot: string; projectKey: string; checkoutId: number | null }> {
  if (options.settleAbandonedAfterMs === 0) return [];
  const abandonedMs = options.settleAbandonedAfterMs ?? ABANDONED_SESSION_MS;
  const abandonedCutoff = new Date(Date.now() - abandonedMs).toISOString();
  const rows = db
    .prepare<{ session_id: string; cwd: string }>(
      `SELECT session_id, cwd
         FROM agent_session
        WHERE origin = 'hook_passive'
          AND settled = 0
          AND ephemeral_readonly = 0
          AND updated_at < ?
        ORDER BY updated_at ASC
        LIMIT 20`,
    )
    .all(abandonedCutoff);
  const out: Array<{
    sessionId: string;
    checkoutRoot: string;
    projectKey: string;
    checkoutId: number | null;
  }> = [];
  for (const row of rows) {
    const proj = resolveRegisteredProject(db, row.cwd, row.cwd);
    if (!proj) continue;
    out.push({
      sessionId: row.session_id,
      checkoutRoot: row.cwd,
      projectKey: proj.projectKey,
      checkoutId: proj.checkoutId,
    });
  }
  return out;
}

/**
 * Settle sessions: WorkspaceRunmark diff + Zero-Spam classification + investigation retention.
 * Shared by the normal `session_stop` path and the abandoned-session fallback.
 */
async function settleSessions(
  db: Db,
  targets: Array<{ sessionId: string; checkoutRoot: string; projectKey: string; checkoutId: number | null }>,
  options: DrainSpoolOptions,
  userHome: string,
): Promise<number> {
  let verificationsInvalidated = 0;
  for (const target of targets) {
    const current = getAgentSession(db, target.sessionId);
    if (!current) continue;
    const acc = loadSessionAccumulator(current.metadata);
    const wsDiff = diffWorkspaceRunmark(target.checkoutRoot, current.preRunmark, {
      earlyEditedFiles: acc.earlyEditedFiles,
      sessionStartHeadSha: acc.sessionStartHeadSha,
    });

    // Post-test edit check at Stop: if codeFingerprint drifted after any passing verification
    if (current.itemId) {
      verificationsInvalidated += invalidateStaleVerificationsOnEdit(db, {
        itemId: current.itemId,
        workspaceDir: target.checkoutRoot,
        currentCodeFingerprint: wsDiff.postRunmark.codeFingerprint ?? '',
      });
    }

    const probeCount = acc.readCalls + acc.searchCalls;
    const isInvestigation = probeCount >= 2 || Boolean(current.itemId);
    const hasCodeOrCmdWork =
      wsDiff.allChangedFiles.length > 0 ||
      wsDiff.commitShas.length > 0 ||
      acc.commandsRan.length > 0 ||
      acc.editedFiles.length > 0;

    const isPureCasualChat = !isInvestigation && !hasCodeOrCmdWork;

    if (isPureCasualChat) {
      db.prepare(
        'UPDATE agent_session SET ephemeral_readonly = 1, settled = 1, status = \'idle\', updated_at = ? WHERE session_id = ?',
      ).run(nowIso(), current.sessionId);
      continue;
    }

    if (current.ephemeralReadonly) {
      db.prepare(
        'UPDATE agent_session SET ephemeral_readonly = 0, updated_at = ? WHERE session_id = ?',
      ).run(nowIso(), current.sessionId);
    }

    const { signals, signalCoverage } = buildSignalsFromAccumulator(acc, current.model);
    const deliveredTopicIds = Array.isArray(current.metadata.deliveredTopicIds)
      ? (current.metadata.deliveredTopicIds as number[])
      : [];

    await ingestSettledSessionTree(
      db,
      {
        runtimePlugin: current.runtimePlugin,
        mainSessionId: current.sessionId,
        commandsRan: acc.commandsRan,
        detours: acc.detours,
        injectedTopicIds: deliveredTopicIds,
        harvestSource: 'hook_events',
        signals,
        signalCoverage,
      },
      {
        injectedTopicIds: deliveredTopicIds,
        triggerEvolution: true,
        earlyEditedFiles: acc.earlyEditedFiles,
        sessionStartHeadSha: acc.sessionStartHeadSha,
        lastEventWatermark: acc.lastEventWatermark,
        staleAfterPass: acc.staleAfterPass,
        taskKind:
          wsDiff.allChangedFiles.length === 0 &&
          wsDiff.commitShas.length === 0 &&
          acc.editedFiles.length === 0
            ? 'investigation'
            : 'coding',
      },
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
  return verificationsInvalidated;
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
      // No new events is the normal state of an abandoned session, so the fallback must still run.
      const abandonedOnly = collectAbandonedSessions(db, options);
      const abandonedInvalidated =
        abandonedOnly.length > 0
          ? await settleSessions(db, abandonedOnly, options, userHome)
          : 0;
      return {
        skippedByLock: false,
        processed: 0,
        sessionsTouched: abandonedOnly.length,
        verificationsRecorded: 0,
        verificationsInvalidated: abandonedInvalidated,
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

    // Strict chronological replay order within the batch (timestamp, then filename sequence)
    parsedEvents.sort(
      (a, b) =>
        a.ev.timestamp.localeCompare(b.ev.timestamp) || a.filePath.localeCompare(b.filePath),
    );

    const sessionsTouched = new Set<string>();
    const projectsToRefreshCache = new Set<string>();
    const bindingsToSync = new Map<string, { harness: string; sessionId: string; itemId: string }>();
    const sessionsToSettle: Array<{ sessionId: string; checkoutRoot: string; projectKey: string; checkoutId: number | null }> = [];
    const passedChecksInBatchByWorkspace = new Map<string, Set<string>>();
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
      for (const { filePath, ev } of parsedEvents) {
        const evMainRepoRoot = ev.mainRepoRoot ?? ev.checkoutRoot;
        const evCwd = ev.cwd ?? ev.checkoutRoot;
        const evBranch = ev.branch ?? null;
        const evHeadSha = ev.headSha ?? null;
        const proj = resolveRegisteredProject(db, evMainRepoRoot, ev.checkoutRoot);

        if (ev.kind === 'pre_compact' || ev.kind === 'session_recall') {
          recordMetricEvent(db, {
            kind: ev.kind === 'pre_compact' ? 'compaction' : 'recall',
            dedupKey: `spool:${basename(filePath)}`,
            projectKey: proj?.projectKey ?? ev.projectKey ?? null,
            sessionId: ev.sessionId,
            valueInt: 1,
            meta: {
              harness: ev.harness,
              hookEventName: ev.hookEventName ?? null,
            },
            createdAt: ev.timestamp,
          });
          continue;
        }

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
                branchName: evBranch,
                headSha: evHeadSha,
                dirty: false,
                source: 'hook:git-post-commit',
                summary: `Local commit ${evHeadSha?.slice(0, 12) ?? ''} on ${evBranch ?? 'detached HEAD'}`,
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
            evBranch,
            ev.mentionedItemId,
            ev.promptExcerpt,
          );

        const transcriptMeta =
          ev.transcriptPath && (!session || !session.model)
            ? probeTranscriptModelMeta(ev.transcriptPath)
            : null;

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
            model: transcriptMeta?.model ?? null,
            settled: ev.kind === 'session_stop',
            turnCount: ev.kind === 'prompt_submit' ? 1 : 0,
            lastUserMessage: ev.promptExcerpt ? scrub(ev.promptExcerpt) : null,
            preRunmark,
          });
        } else {
          if (boundItemId && !session.itemId) {
            session = linkAgentSessionToItem(db, session.sessionId, boundItemId);
          }
          if (transcriptMeta?.model && !session.model) {
            session = upsertAgentSession(db, {
              sessionId: session.sessionId,
              cwd: session.cwd,
              model: transcriptMeta.model,
              status: session.status,
              settled: session.settled,
            });
          }
        }

        sessionsTouched.add(session.sessionId);
        const effectiveItemId = boundItemId ?? session.itemId;
        if (effectiveItemId) {
          bindingsToSync.set(`${session.runtimePlugin}:${session.sessionId}`, {
            harness: session.runtimePlugin,
            sessionId: session.sessionId,
            itemId: effectiveItemId,
          });
        }
        const acc = loadSessionAccumulator(session.metadata);
        acc.eventSeq += 1;
        acc.lastEventWatermark = `spool:${acc.eventSeq}:${ev.timestamp}`;
        if (ev.transcriptPath && !acc.transcriptPath) {
          acc.transcriptPath = ev.transcriptPath;
        }
        if (transcriptMeta?.effort && !acc.effort) {
          acc.effort = transcriptMeta.effort;
        }
        if (transcriptMeta && transcriptMeta.reasoningVisibility !== 'unknown') {
          acc.reasoningVisibility = transcriptMeta.reasoningVisibility;
        }
        if (ev.kind === 'session_start') {
          if (ev.headSha && !acc.sessionStartHeadSha) {
            acc.sessionStartHeadSha = ev.headSha;
          }
          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            branch: ev.branch ?? session.branch,
            itemId: boundItemId ?? session.itemId,
            status: 'running',
            settled: false,
            metadata: { ...session.metadata, hookSpool: acc },
          });
          if (Array.isArray(ev.injectedRuleIds) && ev.injectedRuleIds.length > 0) {
            try {
              recordRuleInjections(db, {
                sessionId: session.sessionId,
                itemId: effectiveItemId ?? null,
                inlineRules: ev.injectedRuleIds,
                cueScores: ev.injectedRuleCueScores,
              });
            } catch {
              // ignore deleted/stale rule IDs in fast cache
            }
          }
        } else if (ev.kind === 'prompt_submit') {
          acc.humanTurns += 1;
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
          if (Array.isArray(ev.injectedRuleIds) && ev.injectedRuleIds.length > 0) {
            try {
              recordRuleInjections(db, {
                sessionId: session.sessionId,
                itemId: effectiveItemId ?? null,
                inlineRules: ev.injectedRuleIds,
                cueScores: ev.injectedRuleCueScores,
              });
            } catch {
              // ignore deleted/stale rule IDs in fast cache
            }
          }
        } else if (ev.kind === 'tool_probe') {
          if (ev.toolCategory === 'read') {
            acc.readCalls += 1;
          } else {
            acc.searchCalls += 1;
          }
          if (!acc.firstEditSeen) {
            acc.readsBeforeFirstEdit = acc.readCalls + acc.searchCalls;
          }
          for (const h of ev.pathHashes ?? []) {
            if (h && !acc.readPathHashes.includes(h) && acc.readPathHashes.length < 500) {
              acc.readPathHashes.push(h);
            }
          }
          const nowInvestigation = acc.readCalls + acc.searchCalls >= 2 || Boolean(session.itemId);
          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            status: 'running',
            settled: false,
            ...(nowInvestigation ? { ephemeralReadonly: false } : {}),
            metadata: { ...session.metadata, hookSpool: acc },
          });
        } else if (ev.kind === 'edit_failure') {
          acc.editCalls += 1;
          acc.editFailures += 1;
          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            status: 'running',
            settled: false,
            ephemeralReadonly: false,
            metadata: { ...session.metadata, hookSpool: acc },
          });
        } else if (ev.kind === 'file_edit') {
          acc.editCalls += 1;
          if (!acc.firstEditSeen) {
            acc.firstEditSeen = true;
          }
          const preCapturedAt = session.preRunmark?.capturedAt ?? null;
          for (const fp of ev.filePaths ?? []) {
            const cleanFp = scrub(fp);
            if (cleanFp && !acc.editedFiles.includes(cleanFp)) {
              acc.editedFiles.push(cleanFp);
            }
            if (preCapturedAt && ev.timestamp <= preCapturedAt) {
              const rel = normalizeRelToCheckout(fp, ev.checkoutRoot);
              if (rel && !acc.earlyEditedFiles.includes(rel)) {
                acc.earlyEditedFiles.push(rel);
              }
            }
          }

          // Strict chronological same-batch & cross-batch invalidation:
          // any edit after a passing verification immediately marks it stale (`superseded_by_edit`)
          const wsKey = safeRealpath(ev.checkoutRoot);
          let invalidatedLog = false;
          for (const log of acc.verifiedCommandLogs) {
            if (log.exitCode === 0 && !log.stale && safeRealpath(log.checkoutRoot) === wsKey) {
              log.stale = true;
              invalidatedLog = true;
            }
          }
          const hadInBatchPass = Boolean(passedChecksInBatchByWorkspace.get(wsKey)?.size);
          if (invalidatedLog || hadInBatchPass) {
            acc.staleAfterPass = true;
          }

          // Invalidate ALL items with passing checks in this workspace (including cross-item & cross-session)
          const itemsToInvalidate = new Set<string>(
            passedChecksInBatchByWorkspace.get(wsKey) ?? [],
          );
          if (session.itemId) {
            itemsToInvalidate.add(session.itemId);
          }

          // Mark passing verifiedCommandLogs stale on any OTHER active session OR recently settled
          // session still inside its uncommitted staging window sharing this workspace, downgrade
          // its staged `evalCandidate`, AND add its bound item to `itemsToInvalidate`.
          const peerSessions = db
            .prepare<{
              session_id: string;
              item_id: string | null;
              settled: number;
              metadata_json: string;
              harvest_metadata_json: string | null;
            }>(
              `SELECT s.session_id,
                      s.item_id,
                      s.settled,
                      s.metadata_json,
                      sh.metadata_json AS harvest_metadata_json
                 FROM agent_session s
                 LEFT JOIN session_harvest sh ON sh.session_id = s.session_id
                WHERE s.session_id <> ?
                  AND s.origin = 'hook_passive'
                  AND (
                    s.settled = 0
                    OR (
                      json_extract(sh.metadata_json, '$.evalCandidate.evalEpoch') IS NOT NULL
                      AND NOT EXISTS (
                        SELECT 1 FROM session_eval se
                         WHERE se.session_id = s.session_id
                           AND se.eval_epoch = json_extract(sh.metadata_json, '$.evalCandidate.evalEpoch')
                      )
                    )
                  )`,
            )
            .all(session.sessionId);
          const peerInvalidatedItems = new Set<string>();
          for (const peer of peerSessions) {
            let peerMeta: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(peer.metadata_json || '{}') as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                peerMeta = parsed as Record<string, unknown>;
              }
            } catch {
              continue;
            }
            const peerAcc = loadSessionAccumulator(peerMeta);
            let peerChanged = false;
            for (const log of peerAcc.verifiedCommandLogs) {
              if (log.exitCode === 0 && !log.stale && safeRealpath(log.checkoutRoot) === wsKey) {
                log.stale = true;
                peerChanged = true;
              }
            }
            if (peerChanged) {
              const stamp = nowIso();
              peerAcc.staleAfterPass = true;
              db.prepare('UPDATE agent_session SET metadata_json = ?, updated_at = ? WHERE session_id = ?').run(
                JSON.stringify({ ...peerMeta, hookSpool: peerAcc }),
                stamp,
                peer.session_id,
              );
              // Also downgrade staged `evalCandidate` if this peer session already settled into staging
              if (peer.harvest_metadata_json) {
                try {
                  const hMeta = JSON.parse(peer.harvest_metadata_json) as Record<string, unknown>;
                  if (hMeta.evalCandidate && typeof hMeta.evalCandidate === 'object') {
                    const cand = hMeta.evalCandidate as Record<string, unknown>;
                    cand.staleAfterPass = true;
                    if (
                      cand.verificationTier === 'hook_attested' ||
                      cand.verificationTier === 'host_attested'
                    ) {
                      cand.verificationTier = 'stale';
                    }
                    db.prepare(
                      'UPDATE session_harvest SET metadata_json = ?, updated_at = ? WHERE session_id = ?',
                    ).run(JSON.stringify({ ...hMeta, evalCandidate: cand }), stamp, peer.session_id);
                  }
                } catch {
                  // ignore malformed harvest metadata_json
                }
              }
              if (peer.item_id) {
                itemsToInvalidate.add(peer.item_id);
                peerInvalidatedItems.add(peer.item_id);
              }
            }
          }

          for (const targetItemId of itemsToInvalidate) {
            verificationsInvalidated += invalidateStaleVerificationsOnEdit(db, {
              itemId: targetItemId,
              workspaceDir: ev.checkoutRoot,
              projectKey: ev.projectKey ?? session.projectKey ?? proj.projectKey,
              forceInvalidate:
                invalidatedLog ||
                hadInBatchPass ||
                peerInvalidatedItems.has(targetItemId) ||
                targetItemId !== session.itemId,
            });
          }
          if (session.itemId === null) {
            const effectiveProjectKey = ev.projectKey ?? session.projectKey ?? proj.projectKey;
            if (effectiveProjectKey) {
              verificationsInvalidated += invalidateStaleVerificationsOnEdit(db, {
                workspaceDir: ev.checkoutRoot,
                projectKey: effectiveProjectKey,
                forceInvalidate: invalidatedLog || hadInBatchPass,
              });
            }
          }
          passedChecksInBatchByWorkspace.delete(wsKey);

          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            status: 'running',
            settled: false,
            ephemeralReadonly: false,
            changedFiles: acc.editedFiles,
            metadata: { ...session.metadata, hookSpool: acc },
          });
        } else if (ev.kind === 'command_exec' && ev.command) {
          acc.cmdCalls += 1;
          const cleanCmd = scrub(ev.command);
          const cleanExcerpt = ev.outputExcerpt ? scrub(ev.outputExcerpt) : null;
          const strictMatch = matchStrictHookTrustedCommand(
            db,
            proj.projectKey,
            cleanCmd,
            evCwd,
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

          const cmdSig = cleanCmd.trim().toLowerCase();
          if (isFailed) {
            acc.cmdFailures += 1;
            if (acc.lastCmdSig === cmdSig) {
              acc.consecutiveSameCmdFail += 1;
              if (acc.consecutiveSameCmdFail >= 2) {
                acc.retryLoops += 1;
              }
            } else {
              acc.lastCmdSig = cmdSig;
              acc.consecutiveSameCmdFail = 1;
            }
          } else {
            acc.lastCmdSig = null;
            acc.consecutiveSameCmdFail = 0;
          }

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
            if (isFailed) {
              acc.sawFailedCheck = true;
            } else if (isPassed) {
              if (acc.sawFailedCheck && acc.editCalls > 0) {
                acc.f2pObserved = true;
              }
              acc.staleAfterPass = false;
            }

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
              stale: false,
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
              if (isPassed) {
                const wsKey = safeRealpath(strictMatch.effectiveRoot);
                let set = passedChecksInBatchByWorkspace.get(wsKey);
                if (!set) {
                  set = new Set<string>();
                  passedChecksInBatchByWorkspace.set(wsKey, set);
                }
                set.add(session.itemId);
              }
            }
          }

          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            status: 'running',
            settled: false,
            ephemeralReadonly: false,
            metadata: { ...session.metadata, hookSpool: acc },
          });
        } else if (ev.kind === 'turn_idle') {
          // Claude/Codex fire `Stop` after every assistant turn. It is NOT a session end: keep the
          // session running (settled=0) and only record that the turn finished, so the 20-minute
          // idle-lease gate — not a per-turn Stop — decides when the session is done.
          upsertAgentSession(db, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            branch: ev.branch ?? session.branch,
            status: 'idle',
            settled: false,
            lastAssistantMessage: ev.lastAssistantExcerpt
              ? scrub(ev.lastAssistantExcerpt)
              : session.lastAssistantMessage,
            metadata: { ...session.metadata, hookSpool: acc },
          });
        } else if (ev.kind === 'session_stop') {
          if (!session.model && acc.transcriptPath) {
            const stopMeta = probeTranscriptModelMeta(acc.transcriptPath);
            if (stopMeta.model) {
              session = upsertAgentSession(db, {
                sessionId: session.sessionId,
                cwd: session.cwd,
                model: stopMeta.model,
                status: 'idle',
                settled: true,
              });
            }
            if (stopMeta.effort && !acc.effort) acc.effort = stopMeta.effort;
            if (stopMeta.reasoningVisibility !== 'unknown') {
              acc.reasoningVisibility = stopMeta.reasoningVisibility;
            }
          }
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

    // Settle completed sessions (WorkspaceRunmark diff + Zero-Spam classification + investigation retention)
    // Settle completed sessions (WorkspaceRunmark diff + Zero-Spam classification + investigation retention)
    // plus any session abandoned by a killed/crashed host, which never sent a session_stop.
    for (const abandoned of collectAbandonedSessions(db, options)) {
      if (!sessionsToSettle.some((t) => t.sessionId === abandoned.sessionId)) {
        sessionsToSettle.push(abandoned);
      }
    }
    verificationsInvalidated += await settleSessions(db, sessionsToSettle, options, userHome);

    for (const pk of projectsToRefreshCache) {
      try {
        syncFastProjectCache(db, pk);
      } catch {
        // non-fatal
      }
    }

    for (const b of bindingsToSync.values()) {
      syncSessionBindingProjection(db, navHome, b.harness, b.sessionId, b.itemId);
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
 * Exclusively write `<navmarkHome>/cache/sessions/<hash>/binding.json` from DB state
 * after commit so Hook hot-state recovery knows the exact item bound to this session.
 */
export function syncSessionBindingProjection(
  db: Db,
  navmarkHome: string | undefined,
  harness: string,
  sessionId: string,
  itemId: string,
): void {
  try {
    const detail = graphItemDetail(db, itemId);
    const staleOrFailedChecks = (detail.verificationChecks ?? [])
      .filter((v) => v.result === 'stale' || v.result === 'failed')
      .slice(0, 5)
      .map((v) => `${v.checkName}:${v.result}`);
    let isExternalItem = Boolean(detail.trackerType?.trim());
    if (!isExternalItem) {
      try {
        const extRow = db
          .prepare<{ id: string }>(
            `SELECT id FROM inbox_event WHERE linked_item_id = ?
             UNION
             SELECT event_id AS id FROM inbox_event_link WHERE item_id = ?
             LIMIT 1`,
          )
          .get(detail.id, detail.id);
        if (extRow?.id) isExternalItem = true;
      } catch {
        // ignore minimal DB fixtures without inbox tables
      }
    }
    writeSessionBindingProjection(navmarkHome, harness, sessionId, {
      boundItemId: detail.id,
      title: isExternalItem ? `[external ${detail.kind}]` : detail.title,
      status: detail.status,
      latestProgress: detail.latestProgress ?? null,
      nextStep: detail.nextStep ?? null,
      blockedReason: detail.blockedReason ?? null,
      staleOrFailedChecks,
      updatedAt: detail.updatedAt,
    });
  } catch {
    // non-fatal projection sync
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
  options: { navmarkHome?: string } = {},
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
  syncSessionBindingProjection(
    db,
    options.navmarkHome,
    session.runtimePlugin,
    session.sessionId,
    itemId,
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
    if (log.stale === true) {
      staleSkipped += 1;
      continue;
    }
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
