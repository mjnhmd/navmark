/**
 * Activity-Lease & Branch/Item Windowing Manager (`McpObservationWindowManager`) for Tier-2
 * MCP-only IDEs (Cursor, Windsurf, Cline, Zed).
 *
 * Prevents multi-day open IDE sessions from producing giant polluted `session_harvest` rows:
 * 1. Dormant on MCP server startup (0 `agent_session` rows created until a `navmark_*` tool runs).
 * 2. Three deterministic window cutover gates:
 *    - 45-minute idle lease expiry (`idleLeaseMs`, default `45 * 60_000`)
 *    - Branch switch cutover (`.git/HEAD` ref change)
 *    - Explicit item switch (`rotateForItemClaim`)
 * 3. Zero-tool-call human coding in the IDE observes `.git/logs/HEAD` reflog commits as discrete
 *    `observation_event(kind='git_worktree')` entries without fabricating AI sessions.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import type { Db } from '../db/index.js';
import {
  getAgentSession,
  upsertAgentSession,
} from '../domain/agentSessions.js';
import { nowIso } from '../domain/ids.js';
import { resolveServerLocalDeviceId } from '../domain/installation.js';
import { recordObservation } from '../domain/observations.js';
import { ingestSettledSessionTree } from '../domain/sessionHarvest.js';
import {
  captureWorkspaceRunmark,
  diffWorkspaceRunmark,
} from '../domain/workspaceRunmark.js';
import { resolveGitWorkspaceFast } from '../hooks/gitFast.js';
import type {
  HarvestedCommandRun,
  TrajectoryDetour,
  WorkspaceRunmark,
} from '../shared/types.js';

export const DEFAULT_MCP_IDLE_LEASE_MS = 45 * 60 * 1000;

export interface ActiveMcpWindowState {
  sessionId: string;
  windowSeq: number;
  projectKey: string;
  checkoutRoot: string;
  repoPath: string;
  branch: string | null;
  itemId: string | null;
  preRunmark: WorkspaceRunmark;
  openedAtMs: number;
  lastActivityAtMs: number;
  toolCallCount: number;
  onDemandReadRuleIds: number[];
  deliveredTopicIds: number[];
  deliveredSourceIds: number[];
  deliveredRootCauseIds: number[];
  deliveredHandoffSessionIds: string[];
  commandsRan: HarvestedCommandRun[];
  detours: TrajectoryDetour[];
  adoptedHookSession?: boolean;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function matchRegisteredCheckout(
  db: Db,
  checkoutRoot: string,
  mainRepoRoot: string,
): { projectKey: string; repoPath: string; checkoutId: number | null } | null {
  const coReal = safeRealpath(checkoutRoot);
  const mainReal = safeRealpath(mainRepoRoot);

  const rows = db
    .prepare<{ id: number; path: string; project_key: string }>(
      `SELECT c.id, c.path, p.project_key
         FROM checkout c
         JOIN project p ON p.id = c.project_id
        WHERE c.device_id IS NULL AND c.path NOT LIKE 'navmark-device://%'
        ORDER BY length(c.path) DESC`,
    )
    .all();

  for (const row of rows) {
    const cand = safeRealpath(row.path);
    if (
      coReal === cand ||
      coReal.startsWith(`${cand}${sep}`) ||
      mainReal === cand ||
      mainReal.startsWith(`${cand}${sep}`)
    ) {
      return { projectKey: row.project_key, repoPath: row.path, checkoutId: row.id };
    }
  }
  return null;
}

export class McpObservationWindowManager {
  private readonly db: Db;
  private readonly pidTag: string;
  private readonly idleLeaseMs: number;
  private readonly userHome: string;
  private defaultCwd: string;
  private baselineRunmark: WorkspaceRunmark | null = null;
  private baselineCheckoutRoot: string | null = null;
  private lastReflogSize = -1;
  private windowSeq = 0;
  private active: ActiveMcpWindowState | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: {
    db: Db;
    cwd?: string;
    pidTag?: string;
    idleLeaseMs?: number;
    userHome?: string;
  }) {
    this.db = options.db;
    this.defaultCwd = resolve(options.cwd ?? process.cwd());
    this.pidTag = options.pidTag ?? String(process.pid);
    this.idleLeaseMs = Math.max(options.idleLeaseMs ?? DEFAULT_MCP_IDLE_LEASE_MS, 20);
    this.userHome = options.userHome ?? homedir();
    this.refreshDormantBaseline(this.defaultCwd);
  }

  startBackgroundMonitor(pollIntervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, Math.max(pollIntervalMs, 500));
    this.timer.unref?.();
  }

  stopBackgroundMonitor(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  setDefaultCwd(cwd: string): void {
    const next = resolve(cwd);
    if (next !== this.defaultCwd) {
      this.defaultCwd = next;
      if (!this.active) {
        this.refreshDormantBaseline(next);
      }
    }
  }

  getActiveWindow(): ActiveMcpWindowState | null {
    return this.active ? { ...this.active } : null;
  }

  private refreshDormantBaseline(targetCwd: string): void {
    const ws = resolveGitWorkspaceFast(targetCwd);
    if (!ws) {
      this.baselineRunmark = null;
      this.baselineCheckoutRoot = null;
      return;
    }
    this.baselineRunmark = captureWorkspaceRunmark(ws.checkoutRoot);
    this.baselineCheckoutRoot = ws.checkoutRoot;
    const reflogPath = join(ws.gitDir, 'logs', 'HEAD');
    if (existsSync(reflogPath)) {
      try {
        this.lastReflogSize = statSync(reflogPath).size;
      } catch {
        this.lastReflogSize = -1;
      }
    }
  }

  /**
   * Periodic tick:
   * 1) Settles active window if idle lease expired (`nowMs - lastActivityAtMs > idleLeaseMs`) or branch switched.
   * 2) When dormant (0 MCP tool calls), tails `.git/logs/HEAD` for discrete commits.
   */
  async tick(nowMs = Date.now()): Promise<void> {
    if (this.active) {
      const ws = resolveGitWorkspaceFast(this.active.checkoutRoot);
      const branchSwitched = Boolean(ws && ws.branch !== this.active.branch);
      const leaseExpired = nowMs - this.active.lastActivityAtMs >= this.idleLeaseMs;
      if (branchSwitched || leaseExpired) {
        await this.settleActiveWindow();
      }
      return;
    }

    // Dormant reflog commit observer (zero `agent_session` creation on manual human coding)
    const ws = resolveGitWorkspaceFast(this.defaultCwd);
    if (!ws) return;
    const reflogPath = join(ws.gitDir, 'logs', 'HEAD');
    if (!existsSync(reflogPath)) return;

    try {
      const st = statSync(reflogPath);
      if (this.lastReflogSize >= 0 && st.size > this.lastReflogSize) {
        const tail = readFileSync(reflogPath, 'utf8').trim().split('\n').at(-1) ?? '';
        if (/\bcommit(?:\s+\([^)]+\))?:/i.test(tail)) {
          const matched = matchRegisteredCheckout(this.db, ws.checkoutRoot, ws.mainRepoRoot);
          if (matched && ws.headSha) {
            const localDeviceId = resolveServerLocalDeviceId(this.userHome) ?? 'local_device';
            recordObservation(
              this.db,
              {
                deviceId: localDeviceId,
                projectKey: matched.projectKey,
                ...(matched.checkoutId
                  ? { checkoutId: matched.checkoutId, checkoutPath: matched.repoPath }
                  : {}),
                kind: 'git_worktree',
                branchName: ws.branch,
                headSha: ws.headSha,
                dirty: false,
                source: 'mcp:reflog-observer',
                summary: `Observed commit ${ws.headSha.slice(0, 12)} on ${ws.branch ?? 'HEAD'}`,
              },
              { localDeviceId },
            );
          }
        }
      }
      this.lastReflogSize = st.size;
    } catch {
      // ignore concurrent reflog rotation
    }
  }

  /**
   * Touch or lazily open an `McpObservationWindow` on actual `navmark_*` tool invocation.
   * Automatically settles and rotates if idle lease expired or Git branch changed.
   */
  async touchToolActivity(params: {
    toolName: string;
    cwd?: string;
    itemIdHint?: string | null;
    nowMs?: number;
  }): Promise<ActiveMcpWindowState | null> {
    const nowMs = params.nowMs ?? Date.now();
    const effectiveCwd = resolve(params.cwd ?? this.defaultCwd);
    const ws = resolveGitWorkspaceFast(effectiveCwd);
    if (!ws) return null;

    const proj = matchRegisteredCheckout(this.db, ws.checkoutRoot, ws.mainRepoRoot);
    if (!proj) return null;

    if (this.active) {
      const idleExpired = nowMs - this.active.lastActivityAtMs >= this.idleLeaseMs;
      const branchChanged = ws.branch !== this.active.branch;
      const repoChanged = safeRealpath(ws.checkoutRoot) !== safeRealpath(this.active.checkoutRoot);
      if (idleExpired || branchChanged || repoChanged) {
        await this.settleActiveWindow();
      }
    }

    if (!this.active) {
      // Reuse an active hook_passive session on the same workspace to avoid duplicate sessions
      const coReal = safeRealpath(ws.checkoutRoot);
      const repoReal = safeRealpath(proj.repoPath);
      const activeHookRows = this.db
        .prepare<{
          session_id: string;
          cwd: string;
          worktree_path: string | null;
          branch: string | null;
          item_id: string | null;
          updated_at: string;
        }>(
          `SELECT session_id, cwd, worktree_path, branch, item_id, updated_at
             FROM agent_session
            WHERE origin = 'hook_passive'
              AND settled = 0
              AND status = 'running'
              AND ephemeral_readonly = 0
            ORDER BY updated_at DESC
            LIMIT 10`,
        )
        .all();

      const adoptedHook = activeHookRows.find((row) => {
        const updatedMs = Date.parse(row.updated_at);
        if (Number.isFinite(updatedMs) && nowMs - updatedMs > Math.max(this.idleLeaseMs, 20 * 60_000)) {
          return false;
        }
        const rowDir = safeRealpath(row.worktree_path ?? row.cwd);
        const dirMatch = rowDir === coReal || rowDir === repoReal;
        const branchMatch = !ws.branch || !row.branch || row.branch === ws.branch;
        return dirMatch && branchMatch;
      });

      const canReuseBaseline = Boolean(
        this.baselineRunmark &&
          this.baselineCheckoutRoot &&
          safeRealpath(this.baselineCheckoutRoot) === safeRealpath(ws.checkoutRoot) &&
          this.baselineRunmark.branch === ws.branch,
      );
      const preRunmark = canReuseBaseline
        ? this.baselineRunmark!
        : captureWorkspaceRunmark(ws.checkoutRoot);
      this.baselineRunmark = preRunmark;
      this.baselineCheckoutRoot = ws.checkoutRoot;
      if (adoptedHook) {
        const adoptedSession = getAgentSession(this.db, adoptedHook.session_id);
        this.active = {
          sessionId: adoptedHook.session_id,
          windowSeq: this.windowSeq,
          projectKey: proj.projectKey,
          checkoutRoot: ws.checkoutRoot,
          repoPath: proj.repoPath,
          branch: ws.branch ?? adoptedHook.branch,
          itemId: params.itemIdHint ?? adoptedHook.item_id ?? null,
          preRunmark: adoptedSession?.preRunmark ?? preRunmark,
          openedAtMs: nowMs,
          lastActivityAtMs: nowMs,
          toolCallCount: 1,
          onDemandReadRuleIds: [],
          deliveredTopicIds: [],
          deliveredSourceIds: [],
          deliveredRootCauseIds: [],
          deliveredHandoffSessionIds: [],
          commandsRan: [],
          detours: [],
          adoptedHookSession: true,
        };
        if (params.itemIdHint && !adoptedHook.item_id) {
          upsertAgentSession(this.db, {
            sessionId: adoptedHook.session_id,
            cwd: adoptedHook.cwd,
            itemId: params.itemIdHint,
            status: 'running',
            settled: false,
          });
        }
        return { ...this.active };
      }

      this.windowSeq += 1;
      const sessionId = `mcp:${this.pidTag}:${this.windowSeq}`;
      this.active = {
        sessionId,
        windowSeq: this.windowSeq,
        projectKey: proj.projectKey,
        checkoutRoot: ws.checkoutRoot,
        repoPath: proj.repoPath,
        branch: ws.branch,
        itemId: params.itemIdHint ?? null,
        preRunmark,
        openedAtMs: nowMs,
        lastActivityAtMs: nowMs,
        toolCallCount: 1,
        onDemandReadRuleIds: [],
        deliveredTopicIds: [],
        deliveredSourceIds: [],
        deliveredRootCauseIds: [],
        deliveredHandoffSessionIds: [],
        commandsRan: [],
        detours: [],
        adoptedHookSession: false,
      };

      upsertAgentSession(this.db, {
        sessionId,
        runtimePlugin: 'mcp-client',
        origin: 'mcp_passive',
        projectKey: proj.projectKey,
        cwd: proj.repoPath,
        worktreePath:
          safeRealpath(ws.checkoutRoot) !== safeRealpath(proj.repoPath) ? ws.checkoutRoot : null,
        branch: ws.branch,
        itemId: params.itemIdHint ?? null,
        title: `MCP session (${ws.branch ?? proj.projectKey})`,
        status: 'running',
        settled: false,
        turnCount: 1,
        preRunmark,
      });
      return { ...this.active };
    }

    this.active.lastActivityAtMs = nowMs;
    this.active.toolCallCount += 1;
    if (params.itemIdHint && !this.active.itemId) {
      this.active.itemId = params.itemIdHint;
    }

    if (!this.active.adoptedHookSession) {
      upsertAgentSession(this.db, {
        sessionId: this.active.sessionId,
        cwd: this.active.repoPath,
        branch: ws.branch,
        itemId: this.active.itemId,
        status: 'running',
        settled: false,
        turnCount: this.active.toolCallCount,
      });
    } else if (params.itemIdHint) {
      upsertAgentSession(this.db, {
        sessionId: this.active.sessionId,
        cwd: this.active.repoPath,
        itemId: this.active.itemId,
        status: 'running',
        settled: false,
      });
    }
    return { ...this.active };
  }

  /**
   * Called by `navmark_item_claim`: if active window was bound to a DIFFERENT item,
   * immediately settles the previous item's window and opens a fresh window for `newItemId`.
   */
  async bindOrRotateItem(
    newItemId: string,
    cwd?: string,
    nowMs = Date.now(),
  ): Promise<ActiveMcpWindowState | null> {
    if (this.active && this.active.itemId && this.active.itemId !== newItemId) {
      await this.settleActiveWindow();
    }
    if (this.active && !this.active.itemId) {
      this.active.itemId = newItemId;
      upsertAgentSession(this.db, {
        sessionId: this.active.sessionId,
        cwd: this.active.repoPath,
        itemId: newItemId,
        status: 'running',
        settled: false,
      });
      return { ...this.active };
    }
    return this.touchToolActivity({
      toolName: 'navmark_item_claim',
      cwd,
      itemIdHint: newItemId,
      nowMs,
    });
  }

  recordRuleDrilldown(ruleId: number): void {
    if (!this.active) return;
    if (!this.active.onDemandReadRuleIds.includes(ruleId)) {
      this.active.onDemandReadRuleIds.push(ruleId);
    }
  }

  recordKnowledgeDelivered(params: {
    topicIds?: readonly number[];
    sourceIds?: readonly number[];
    rootCauseIds?: readonly number[];
    handoffSessionIds?: readonly string[];
  }): void {
    if (!this.active) return;
    for (const id of params.topicIds ?? []) {
      if (Number.isInteger(id) && id > 0 && !this.active.deliveredTopicIds.includes(id)) {
        this.active.deliveredTopicIds.push(id);
      }
    }
    for (const id of params.sourceIds ?? []) {
      if (Number.isInteger(id) && id > 0 && !this.active.deliveredSourceIds.includes(id)) {
        this.active.deliveredSourceIds.push(id);
      }
    }
    for (const id of params.rootCauseIds ?? []) {
      if (Number.isInteger(id) && id > 0 && !this.active.deliveredRootCauseIds.includes(id)) {
        this.active.deliveredRootCauseIds.push(id);
      }
    }
    for (const sid of params.handoffSessionIds ?? []) {
      const clean = sid.trim();
      if (clean && !this.active.deliveredHandoffSessionIds.includes(clean)) {
        this.active.deliveredHandoffSessionIds.push(clean);
      }
    }
    const existing = getAgentSession(this.db, this.active.sessionId);
    if (existing) {
      const prevMeta = existing.metadata;
      const prevTopics = Array.isArray(prevMeta.deliveredTopicIds)
        ? (prevMeta.deliveredTopicIds as number[])
        : [];
      const prevSources = Array.isArray(prevMeta.deliveredSourceIds)
        ? (prevMeta.deliveredSourceIds as number[])
        : [];
      const prevRootCauses = Array.isArray(prevMeta.deliveredRootCauseIds)
        ? (prevMeta.deliveredRootCauseIds as number[])
        : [];
      const prevHandoffs = Array.isArray(prevMeta.deliveredHandoffSessionIds)
        ? (prevMeta.deliveredHandoffSessionIds as string[])
        : [];
      const mergedTopics = [...new Set([...prevTopics, ...this.active.deliveredTopicIds])];
      const mergedSources = [...new Set([...prevSources, ...this.active.deliveredSourceIds])];
      const mergedRootCauses = [
        ...new Set([...prevRootCauses, ...this.active.deliveredRootCauseIds]),
      ];
      const mergedHandoffs = [
        ...new Set([...prevHandoffs, ...this.active.deliveredHandoffSessionIds]),
      ];
      this.db
        .prepare('UPDATE agent_session SET metadata_json = ?, updated_at = ? WHERE session_id = ?')
        .run(
          JSON.stringify({
            ...prevMeta,
            deliveredTopicIds: mergedTopics,
            deliveredSourceIds: mergedSources,
            deliveredRootCauseIds: mergedRootCauses,
            deliveredHandoffSessionIds: mergedHandoffs,
          }),
          nowIso(),
          this.active.sessionId,
        );
    }
  }

  recordCommandRun(run: HarvestedCommandRun, detour?: TrajectoryDetour): void {
    if (!this.active) return;
    this.active.commandsRan.push(run);
    if (detour) this.active.detours.push(detour);
  }

  /**
   * Settle the current `McpObservationWindow` (on idle expiry, branch switch, item switch, or stdio EOF)
   * and reset `baselineRunmark` to the current workspace state.
   */
  async settleActiveWindow(): Promise<{ settledSessionId: string | null; ephemeral: boolean }> {
    const win = this.active;
    this.active = null;
    if (!win) {
      return { settledSessionId: null, ephemeral: false };
    }

    if (win.adoptedHookSession) {
      // Do not overwrite lifecycle or mark ephemeral on an active hook_passive session
      this.baselineRunmark = captureWorkspaceRunmark(win.checkoutRoot);
      this.baselineCheckoutRoot = win.checkoutRoot;
      return { settledSessionId: win.sessionId, ephemeral: false };
    }

    const existing = getAgentSession(this.db, win.sessionId);
    const wsDiff = diffWorkspaceRunmark(win.checkoutRoot, win.preRunmark);
    this.baselineRunmark = wsDiff.postRunmark;
    this.baselineCheckoutRoot = win.checkoutRoot;

    const branchSwitched = Boolean(
      win.preRunmark.branch &&
        wsDiff.postRunmark.branch &&
        win.preRunmark.branch !== wsDiff.postRunmark.branch,
    );
    const nonLinearBranchSwitch =
      branchSwitched &&
      Boolean(win.preRunmark.headSha && wsDiff.postRunmark.headSha) &&
      win.preRunmark.headSha !== wsDiff.postRunmark.headSha &&
      spawnSync(
        'git',
        ['merge-base', '--is-ancestor', win.preRunmark.headSha!, wsDiff.postRunmark.headSha!],
        { cwd: win.checkoutRoot, encoding: 'utf8', timeout: 3_000 },
      ).status !== 0;

    const itemId = existing?.itemId ?? win.itemId;
    if (nonLinearBranchSwitch || (branchSwitched && win.commandsRan.length === 0 && !itemId)) {
      // Branch switched before settle (especially across unrelated branches): `git diff pre..post`
      // reflects cross-branch history, NOT work edited by this MCP window. Close cleanly without
      // polluting `session_harvest` / `session_eval`.
      const markEphemeral = !itemId && win.commandsRan.length === 0 ? 1 : 0;
      this.db
        .prepare(
          "UPDATE agent_session SET ephemeral_readonly = ?, settled = 1, status = 'idle', updated_at = ? WHERE session_id = ?",
        )
        .run(markEphemeral, nowIso(), win.sessionId);
      return { settledSessionId: win.sessionId, ephemeral: markEphemeral === 1 };
    }

    const effectiveChangedFiles = wsDiff.allChangedFiles;
    const effectiveCommitShas = wsDiff.commitShas;
    const isInvestigation =
      win.toolCallCount >= 2 ||
      win.deliveredTopicIds.length > 0 ||
      win.deliveredSourceIds.length > 0 ||
      Boolean(itemId);
    const isEphemeralReadonly =
      !isInvestigation &&
      effectiveChangedFiles.length === 0 &&
      effectiveCommitShas.length === 0 &&
      win.commandsRan.length === 0;

    if (isEphemeralReadonly) {
      this.db
        .prepare(
          "UPDATE agent_session SET ephemeral_readonly = 1, settled = 1, status = 'idle', updated_at = ? WHERE session_id = ?",
        )
        .run(nowIso(), win.sessionId);
      return { settledSessionId: win.sessionId, ephemeral: true };
    }

    // Upgrade generic `MCP session (...)` placeholder title to the latest same-branch commit subject when available
    let refinedTitle: string | undefined;
    if (
      !itemId &&
      effectiveCommitShas.length > 0 &&
      (!existing?.title || existing.title.startsWith('MCP session ('))
    ) {
      const lastSha = effectiveCommitShas[effectiveCommitShas.length - 1]!;
      const logRes = spawnSync('git', ['log', '-1', '--format=%s', lastSha], {
        cwd: win.checkoutRoot,
        encoding: 'utf8',
        timeout: 3_000,
      });
      const subj = logRes.status === 0 ? logRes.stdout.trim() : '';
      if (subj) {
        refinedTitle = subj.slice(0, 110);
      }
    }

    upsertAgentSession(this.db, {
      sessionId: win.sessionId,
      cwd: win.repoPath,
      branch: branchSwitched ? win.branch : (wsDiff.postRunmark.branch ?? win.branch),
      itemId,
      ...(refinedTitle ? { title: refinedTitle } : {}),
      status: 'idle',
      settled: true,
      changedFiles: effectiveChangedFiles,
    });

    await ingestSettledSessionTree(
      this.db,
      {
        runtimePlugin: 'mcp-client',
        mainSessionId: win.sessionId,
        commandsRan: win.commandsRan,
        detours: win.detours,
        onDemandReadRuleIds: win.onDemandReadRuleIds,
        injectedTopicIds: win.deliveredTopicIds,
        harvestSource: 'mcp_callback',
      },
      {
        injectedTopicIds: win.deliveredTopicIds,
        triggerEvolution: true,
        finalizeEndReason: 'window_cutover',
      },
    );

    return { settledSessionId: win.sessionId, ephemeral: false };
  }
}
