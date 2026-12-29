/**
 * Workstream Clustering & Lifecycle Evolution Engine (`workstream`, `lifecycle_proposal`).
 *
 * Clean OSS Core + Plugin Extension Hook (`LifecyclePolicyAdapter`):
 * 1. Zero-LLM deterministic workstream grouping: items sharing a non-main Git branch or sharing an
 *    active `agent_session` are automatically grouped into a single collapsible `WorkstreamView`.
 * 2. Zero-LLM deterministic Git lifecycle progression:
 *    - Read-only `collectLocalGitSignals` (`GIT_OPTIONAL_LOCKS=0`) inspects `main`/`master` merges,
 *      merged feature branches, semver/release tags (`v*`), and recent commits.
 *    - When an item's feature branch is merged into `main`/`master` and all non-stale checks pass,
 *      proposes/advances to `pending_release`; when covered by a release tag (`v*`), advances to `released`.
 * 3. Optional `LifecyclePolicyAdapter` plugin hook injects organization-specific deterministic rules
 *    and custom Brain LLM release prompts without polluting OSS core with proprietary heuristics.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import { readMeta, tableExists, withTx, writeMeta, type Db } from '../db/index.js';
import type { LlmTransport } from '../indexer/summarize.js';
import type {
  GitProjectSignal,
  LifecyclePolicyAdapter,
  LifecyclePolicyDecision,
  PluginContext,
} from '../shared/pluginSdk.js';
import { listAgentSessions } from './agentSessions.js';
import { aiConfigOf, createAiTransport, TokenBudgetExceededError, UpstreamQuotaExceededError } from './aiProvider.js';
import { evaluateItemArchitectureGate, listItemArchContracts } from './architecture.js';
import {
  activeTuningPoliciesPromptBlock,
  finishAutomationRun,
  isDailyTokenBudgetExceeded,
  isUpstreamQuotaTripped,
  recordAutomationStep,
  startAutomationRun,
} from './automationAudit.js';
import {
  buildLifecycleFeatureSignature,
  isBlockedByNegativeSample,
  negativeSamplesPromptBlock,
  recordImplicitNegativeSample,
} from './correctionLoop.js';
import { NotFoundError, ValidationError } from './errors.js';
import { enqueueOutboxSafe } from './outbox.js';
import { distillBugRootCause } from './experienceDistill.js';
import { nowIso } from './ids.js';
import { queryRecentSignals } from './inbox.js';
import { configuredProjectRoots, readInstallation } from './installation.js';
import { attachProjectKeys, getItem, listItems, updateItem } from './items.js';
import { redactText } from './projectKey.js';
import type {
  AutomationEvidence,
  Item,
  ItemStatus,
  LifecycleProposalState,
  LifecycleProposalView,
  WorkstreamGroupingBasis,
  WorkstreamMemberView,
  WorkstreamView,
} from './types.js';

export const BOARD_AI_TIMEOUT_MS = 120_000;

export interface BoardEvolutionResult {
  runId: string;
  gitProjectsScanned: number;
  inboxSignalsScanned: number;
  autoAppliedTransitions: Array<{
    itemId: string;
    from: ItemStatus;
    to: ItemStatus;
    reason: string;
    stepId: number | null;
  }>;
  pendingProposalsCreated: number;
  workstreamsCount: number;
  distilledRootCauses: number;
  budgetExceeded: boolean;
  summary: string;
}

export interface BoardIntelligenceOptions {
  transport?: LlmTransport;
  model?: string;
  triggerSource?: 'manual' | 'poll' | 'worker';
  gitSignals?: GitProjectSignal[];
  roots?: string[];
  exists?: (path: string) => boolean;
  autoApplyHighConfidence?: boolean;
  distillReleasedBugs?: boolean;
  lifecyclePolicy?: LifecyclePolicyAdapter | null;
  pluginContext?: PluginContext | null;
  extraPromptGuidance?: string | null;
}

const MAIN_BRANCHES = new Set(['main', 'master', 'develop', 'dev', 'HEAD', '']);
const STATUS_RANK: Record<ItemStatus, number> = {
  developing: 0,
  pending_test: 1,
  testing: 2,
  pending_release: 3,
  released: 4,
};

const LAST_LIFECYCLE_DIGEST_META_KEY = 'last_lifecycle_eval_digest';

const DEFAULT_OSS_LIFECYCLE_PROMPT = `You evaluate open engineering items against read-only Git merge/tag signals, agent session status, and inbox signals to detect high-confidence forward lifecycle transitions (developing -> pending_test -> testing -> pending_release -> released).
Rules:
1. Only emit forward transitions with concrete evidence matching the specific item ID, tracker key, or linked branch.
2. Feature branch merged into default branch -> "pending_release" (unless already covered by a release tag/announcement -> "released").
3. Coding session settled with verified tests awaiting QA -> "pending_test".
4. Output a single JSON object:
{
  "transitions": [
    {
      "itemId": "BUG-0001",
      "proposedStatus": "pending_test | testing | pending_release | released",
      "confidence": "high",
      "reason": "Concrete factual citation (<=140 chars)",
      "latestProgress": "Optional progress note or null",
      "signalSources": ["git_merge", "git_tag", "agent_session", "inbox_signal"],
      "evidence": [{ "label": "Git Merge", "detail": "sha subject" }]
    }
  ]
}`;

function execGitReadOnly(cwd: string, args: string[], timeoutMs = 6000): Promise<string | null> {
  return new Promise((done) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        if (err) {
          done(null);
          return;
        }
        done(stdout);
      },
    );
  });
}

function isUnderRoots(candidatePath: string, roots: string[]): boolean {
  const resolved = resolve(candidatePath);
  return roots.some((root) => resolved === root || resolved.startsWith(`${root}${sep}`));
}

export async function collectLocalGitSignals(
  db: Db,
  projectKeys: readonly string[],
  options: { roots?: string[]; exists?: (path: string) => boolean } = {},
): Promise<GitProjectSignal[]> {
  const uniqueKeys = [...new Set(projectKeys.filter(Boolean))];
  if (uniqueKeys.length === 0) return [];
  const roots = (options.roots ?? configuredProjectRoots()).map((r) => resolve(r));
  const existsFn = options.exists ?? existsSync;

  const placeholders = uniqueKeys.map(() => '?').join(',');
  const rows = db
    .prepare<{ project_key: string; path: string; kind: string; default_branch: string | null }>(
      `SELECT p.project_key, c.path, c.kind, c.default_branch
         FROM project p
         JOIN checkout c ON c.project_id = p.id
        WHERE p.project_key IN (${placeholders})
          AND c.state = 'ok'
          AND c.path NOT LIKE 'navmark-device://%'
        ORDER BY CASE WHEN c.kind = 'clone' THEN 0 ELSE 1 END, c.id ASC`,
    )
    .all(...uniqueKeys);

  const pickedByProject = new Map<string, { path: string; defaultBranch: string | null }>();
  for (const row of rows) {
    if (pickedByProject.has(row.project_key)) continue;
    if (roots.length > 0 && !isUnderRoots(row.path, roots)) continue;
    if (!existsFn(row.path)) continue;
    pickedByProject.set(row.project_key, {
      path: resolve(row.path),
      defaultBranch: row.default_branch,
    });
  }

  const entries = [...pickedByProject.entries()].slice(0, 12);
  return Promise.all(
    entries.map(async ([projectKey, info]): Promise<GitProjectSignal> => {
      const targetDefault = info.defaultBranch || 'main';
      const [branchOut, mergeOutPrimary, mergeOutFallback, mergedBrOut, tagsOut, recentOut] =
        await Promise.all([
          execGitReadOnly(info.path, ['rev-parse', '--abbrev-ref', 'HEAD']),
          execGitReadOnly(info.path, [
            'log',
            targetDefault,
            '--merges',
            '-n',
            '20',
            '--since=30 days ago',
            '--format=%h|%cI|%s',
          ]),
          targetDefault !== 'master'
            ? execGitReadOnly(info.path, [
                'log',
                'master',
                '--merges',
                '-n',
                '15',
                '--since=30 days ago',
                '--format=%h|%cI|%s',
              ])
            : Promise.resolve(null),
          execGitReadOnly(info.path, [
            'branch',
            '--merged',
            targetDefault,
            '--format=%(refname:short)',
          ]),
          execGitReadOnly(info.path, [
            'for-each-ref',
            '--sort=-creatordate',
            '--count=10',
            '--format=%(refname:short)|%(objectname:short)|%(creatordate:iso-strict)',
            'refs/tags',
          ]),
          execGitReadOnly(info.path, [
            'log',
            '--all',
            '--since=14 days ago',
            '-n',
            '25',
            '--format=%h|%D|%cI|%s',
          ]),
        ]);

      const mergeRaw = mergeOutPrimary || mergeOutFallback || '';
      const releaseMerges = mergeRaw
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [sha = '', date = '', ...rest] = line.split('|');
          return { sha, date, subject: redactText(rest.join('|')).slice(0, 140) };
        })
        .filter((m) => m.sha)
        .slice(0, 12);

      const mergedBranches = (mergedBrOut || '')
        .split('\n')
        .map((b) => b.trim())
        .filter((b) => b && !MAIN_BRANCHES.has(b))
        .slice(0, 20);

      const recentTags = (tagsOut || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const [tag = '', sha = '', date = ''] = line.split('|');
          return { tag, sha, date };
        })
        .filter((t) => t.tag)
        .slice(0, 10);

      const recentCommits = (recentOut || '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [sha = '', refs = '', date = '', ...rest] = line.split('|');
          return {
            sha,
            refs: refs.slice(0, 60),
            date: date.slice(0, 16),
            subject: redactText(rest.join('|')).slice(0, 110),
          };
        })
        .filter((c) => c.sha)
        .slice(0, 18);

      return {
        projectKey,
        checkoutPath: info.path,
        currentBranch: branchOut ? branchOut.trim() || null : null,
        defaultBranch: info.defaultBranch ?? (mergeOutPrimary ? targetDefault : 'master'),
        releaseMerges,
        mergedBranches,
        recentTags,
        recentCommits,
      };
    }),
  );
}

export function listWorkstreams(
  db: Db,
  options: { status?: 'active' | 'released' | 'archived' | 'all' } = {},
): WorkstreamView[] {
  const status = options.status ?? 'active';
  const wsRows =
    status === 'all'
      ? db
          .prepare<Record<string, unknown>>(
            'SELECT * FROM workstream ORDER BY updated_at DESC, id ASC',
          )
          .all()
      : db
          .prepare<Record<string, unknown>>(
            'SELECT * FROM workstream WHERE status = ? ORDER BY updated_at DESC, id ASC',
          )
          .all(status);

  if (wsRows.length === 0) return [];
  const ids = wsRows.map((r) => String(r.id));
  const placeholders = ids.map(() => '?').join(',');
  const memberRows = db
    .prepare<Record<string, unknown>>(
      `SELECT wm.workstream_id, wm.item_id, wm.role, wm.added_reason,
              i.title, i.kind, i.status, i.blocked_reason, i.latest_progress, i.updated_at
         FROM workstream_member wm
         JOIN item i ON i.id = wm.item_id
        WHERE wm.workstream_id IN (${placeholders})
        ORDER BY wm.role = 'primary' DESC, i.priority ASC, i.id ASC`,
    )
    .all(...ids);

  const byWs = new Map<string, WorkstreamMemberView[]>();
  for (const m of memberRows) {
    const wsId = String(m.workstream_id);
    const list = byWs.get(wsId) ?? [];
    list.push({
      itemId: String(m.item_id),
      role: m.role === 'primary' ? 'primary' : 'member',
      addedReason: m.added_reason === null ? null : String(m.added_reason),
      title: String(m.title),
      kind: m.kind === 'requirement' ? 'requirement' : 'bug',
      status: m.status as ItemStatus,
      blockedReason: m.blocked_reason === null ? null : String(m.blocked_reason),
      latestProgress: m.latest_progress === null ? null : String(m.latest_progress),
      updatedAt: String(m.updated_at),
    });
    byWs.set(wsId, list);
  }

  return wsRows
    .map((r): WorkstreamView => ({
      id: String(r.id),
      title: String(r.title),
      projectKey: r.project_key === null ? null : String(r.project_key),
      branchName: r.branch_name === null ? null : String(r.branch_name),
      agentSessionId: r.agent_session_id === null ? null : String(r.agent_session_id),
      groupingBasis: (r.grouping_basis as WorkstreamGroupingBasis) ?? 'branch',
      status: (r.status as 'active' | 'released' | 'archived') ?? 'active',
      summary: r.summary === null ? null : String(r.summary),
      members: byWs.get(String(r.id)) ?? [],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }))
    .filter((ws) => ws.members.length >= 2);
}

export function ungroupWorkstream(
  db: Db,
  workstreamId: string,
  options: { reason?: string } = {},
): { id: string; ungroupedMembers: string[] } {
  const existing = db
    .prepare<Record<string, unknown>>('SELECT * FROM workstream WHERE id = ?')
    .get(workstreamId);
  if (!existing) throw new NotFoundError(`Workstream ${workstreamId} not found`);

  const members = db
    .prepare<{ item_id: string }>('SELECT item_id FROM workstream_member WHERE workstream_id = ?')
    .all(workstreamId)
    .map((r) => r.item_id)
    .sort();

  const now = nowIso();
  const reason = options.reason?.trim() || 'Ungrouped by user';

  withTx(db, () => {
    db.prepare(`UPDATE workstream SET status = 'archived', updated_at = ? WHERE id = ?`).run(
      now,
      workstreamId,
    );
    if (members.length >= 2) {
      const pairSig = `ws_pair:${members.join('+')}`;
      recordImplicitNegativeSample(db, {
        module: 'board_workstream',
        projectKey: existing.project_key === null ? null : String(existing.project_key),
        sourceKind: 'workstream_ungroup',
        sourceRef: `ws:${workstreamId}`,
        targetKind: 'workstream',
        targetId: workstreamId,
        aiWrongAction: `group_items:${members.join(',')}`,
        humanRightAction: `ungroup:${reason}`,
        featureSignature: pairSig,
        counterExample: `Items [${members.join(', ')}] were ungrouped by user (${reason}); do not re-cluster them`,
        userTag: reason,
      });
    }
  });

  return { id: workstreamId, ungroupedMembers: members };
}

/**
 * Deterministic 0-Token workstream clustering by shared non-main Git branch or shared `agent_session`.
 */
export function syncDeterministicWorkstreams(db: Db): WorkstreamView[] {
  const openItems = attachProjectKeys(
    db,
    listItems(db).filter((i) => i.status !== 'released'),
  );
  const openSet = new Set(openItems.map((i) => i.id));
  if (openItems.length < 2) return listWorkstreams(db);

  const branchRows = db
    .prepare<{ item_id: string; branch_name: string; project_key: string | null }>(
      `SELECT ib.item_id, ib.branch_name, p.project_key
         FROM item_branch ib
         LEFT JOIN project p ON p.id = ib.project_id
        WHERE ib.branch_name IS NOT NULL`,
    )
    .all();

  const byBranch = new Map<string, { projectKey: string | null; branchName: string; itemIds: Set<string> }>();
  for (const row of branchRows) {
    if (!openSet.has(row.item_id)) continue;
    const br = row.branch_name.trim();
    if (MAIN_BRANCHES.has(br)) continue;
    const key = `${row.project_key ?? ''}::${br}`;
    const entry = byBranch.get(key) ?? {
      projectKey: row.project_key,
      branchName: br,
      itemIds: new Set<string>(),
    };
    entry.itemIds.add(row.item_id);
    byBranch.set(key, entry);
  }

  const assigned = new Set<string>();
  const now = nowIso();

  withTx(db, () => {
    for (const group of byBranch.values()) {
      const members = [...group.itemIds].filter((id) => !assigned.has(id)).sort();
      if (members.length < 2) continue;
      const pairSig = `ws_pair:${members.join('+')}`;
      if (isBlockedByNegativeSample(db, { module: 'board_workstream', featureSignature: pairSig })) {
        continue;
      }
      const wsId = `ws_br_${createHash('sha256').update(`${group.projectKey ?? ''}:${group.branchName}`).digest('hex').slice(0, 12)}`;
      const repoLabel = group.projectKey?.split('/').pop() ?? 'Repo';
      db.prepare(
        `INSERT INTO workstream (
           id, title, project_key, branch_name, grouping_basis, status, summary, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'branch', 'active', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = CASE WHEN workstream.status = 'archived' THEN 'archived' ELSE 'active' END,
           updated_at = excluded.updated_at`,
      ).run(
        wsId,
        `${repoLabel} · ${group.branchName}`.slice(0, 80),
        group.projectKey,
        group.branchName,
        `${members.length} open items sharing branch ${group.branchName}`,
        now,
        now,
      );
      const wsStatus = db
        .prepare<{ status: string }>('SELECT status FROM workstream WHERE id = ?')
        .get(wsId)?.status;
      if (wsStatus === 'archived') continue;

      db.prepare('DELETE FROM workstream_member WHERE workstream_id = ?').run(wsId);
      const insMember = db.prepare(
        `INSERT INTO workstream_member (workstream_id, item_id, role, added_reason, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      members.forEach((itemId, idx) => {
        insMember.run(
          wsId,
          itemId,
          idx === 0 ? 'primary' : 'member',
          `Shared branch ${group.branchName}`,
          now,
        );
        assigned.add(itemId);
      });
    }
  });

  return listWorkstreams(db);
}

function parseJsonOr<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function listLifecycleProposals(
  db: Db,
  options: { state?: LifecycleProposalState | 'all'; limit?: number } = {},
): LifecycleProposalView[] {
  const state = options.state ?? 'pending';
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const rows =
    state === 'all'
      ? db
          .prepare<Record<string, unknown>>(
            `SELECT lp.*, i.title AS item_title, i.kind AS item_kind
               FROM lifecycle_proposal lp
               JOIN item i ON i.id = lp.item_id
              ORDER BY lp.created_at DESC, lp.id DESC LIMIT ?`,
          )
          .all(limit)
      : db
          .prepare<Record<string, unknown>>(
            `SELECT lp.*, i.title AS item_title, i.kind AS item_kind
               FROM lifecycle_proposal lp
               JOIN item i ON i.id = lp.item_id
              WHERE lp.state = ?
              ORDER BY lp.created_at DESC, lp.id DESC LIMIT ?`,
          )
          .all(state, limit);

  return rows.map((r) => ({
    id: Number(r.id),
    itemId: String(r.item_id),
    itemTitle: String(r.item_title),
    itemKind: r.item_kind === 'requirement' ? 'requirement' : 'bug',
    currentStatus: r.current_status as ItemStatus,
    proposedStatus: r.proposed_status as ItemStatus,
    confidence: r.confidence as 'high' | 'medium' | 'low',
    reason: String(r.reason),
    evidence: parseJsonOr<AutomationEvidence[]>(r.evidence_json, []),
    signalSources: parseJsonOr<string[]>(r.signal_sources, []),
    state: r.state as LifecycleProposalState,
    runId: r.run_id === null ? null : String(r.run_id),
    stepId: r.step_id === null ? null : Number(r.step_id),
    createdAt: String(r.created_at),
    resolvedAt: r.resolved_at === null ? null : String(r.resolved_at),
  }));
}

export function resolveLifecycleProposal(
  db: Db,
  proposalId: number,
  decision: 'apply' | 'dismiss',
  options: { reason?: string } = {},
): LifecycleProposalView {
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM lifecycle_proposal WHERE id = ?')
    .get(proposalId);
  if (!row) throw new NotFoundError(`Lifecycle proposal #${proposalId} not found`);
  if (row.state !== 'pending') {
    throw new ValidationError(`Lifecycle proposal #${proposalId} is already ${String(row.state)}`);
  }

  const itemId = String(row.item_id);
  const proposedStatus = row.proposed_status as ItemStatus;
  const now = nowIso();

  withTx(db, () => {
    if (decision === 'apply') {
      updateItem(
        db,
        itemId,
        { status: proposedStatus },
        { actor: 'human', source: 'board:proposal.apply' },
      );
      db.prepare(
        `UPDATE lifecycle_proposal SET state = 'applied', resolved_at = ? WHERE id = ?`,
      ).run(now, proposalId);
    } else {
      db.prepare(
        `UPDATE lifecycle_proposal SET state = 'dismissed', resolved_at = ? WHERE id = ?`,
      ).run(now, proposalId);
      const sig = buildLifecycleFeatureSignature(
        itemId,
        String(row.current_status),
        proposedStatus,
        row.signal_digest === null ? null : String(row.signal_digest),
      );
      recordImplicitNegativeSample(db, {
        module: 'board_lifecycle',
        sourceKind: 'manual_status_rollback',
        sourceRef: `proposal:${proposalId}`,
        targetKind: 'item',
        targetId: itemId,
        aiWrongAction: `propose_${proposedStatus}`,
        humanRightAction: `dismiss:${options.reason ?? 'not ready'}`,
        featureSignature: sig,
        signalDigest: row.signal_digest === null ? null : String(row.signal_digest),
        counterExample: `Dismissed transition ${itemId} -> ${proposedStatus}: ${options.reason ?? 'user rejected'}`,
        userTag: options.reason ?? null,
      });
    }
  });

  return listLifecycleProposals(db, { state: 'all', limit: 200 }).find((p) => p.id === proposalId)!;
}

function evaluateCoreDeterministicTransitions(
  db: Db,
  openItems: Item[],
  gitSignals: GitProjectSignal[],
): LifecyclePolicyDecision[] {
  const byProject = new Map<string, GitProjectSignal>(gitSignals.map((g) => [g.projectKey, g]));
  const branchRows = db
    .prepare<{ item_id: string; branch_name: string; project_key: string | null }>(
      `SELECT ib.item_id, ib.branch_name, p.project_key
         FROM item_branch ib
         LEFT JOIN project p ON p.id = ib.project_id`,
    )
    .all();
  const branchesByItem = new Map<string, Array<{ branchName: string; projectKey: string | null }>>();
  for (const r of branchRows) {
    const list = branchesByItem.get(r.item_id) ?? [];
    list.push({ branchName: r.branch_name, projectKey: r.project_key });
    branchesByItem.set(r.item_id, list);
  }

  const decisions: LifecyclePolicyDecision[] = [];
  for (const item of openItems) {
    const links = branchesByItem.get(item.id) ?? [];
    for (const link of links) {
      if (MAIN_BRANCHES.has(link.branchName)) continue;
      const projKey = link.projectKey ?? item.projectKeys?.[0];
      if (!projKey) continue;
      const sig = byProject.get(projKey);
      if (!sig) continue;
      if (sig.mergedBranches.includes(link.branchName)) {
        const hasFailingOrStale = Boolean(
          db
            .prepare(
              `SELECT 1 FROM item_verification WHERE item_id = ? AND result IN ('failed','stale') LIMIT 1`,
            )
            .get(item.id),
        );
        if (hasFailingOrStale) continue;
        if (STATUS_RANK[item.status] < STATUS_RANK.pending_release) {
          decisions.push({
            itemId: item.id,
            proposedStatus: 'pending_release',
            confidence: 'high',
            reason: `Branch ${link.branchName} is merged into ${sig.defaultBranch ?? 'main'} in ${projKey}`,
            signalSources: ['git_merge'],
            evidence: [
              {
                label: 'Merged Branch',
                detail: `${projKey}:${link.branchName} -> ${sig.defaultBranch ?? 'main'}`,
              },
            ],
          });
          break;
        }
      }
    }
  }
  return decisions;
}

export async function evolveBoardIntelligence(
  db: Db,
  options: BoardIntelligenceOptions = {},
): Promise<BoardEvolutionResult> {
  const triggerSource = options.triggerSource ?? 'manual';
  const workstreams = syncDeterministicWorkstreams(db);

  const openItems = attachProjectKeys(
    db,
    listItems(db).filter((i) => i.status !== 'released'),
  );
  if (openItems.length === 0) {
    return {
      runId: '',
      gitProjectsScanned: 0,
      inboxSignalsScanned: 0,
      autoAppliedTransitions: [],
      pendingProposalsCreated: 0,
      workstreamsCount: workstreams.length,
      distilledRootCauses: 0,
      budgetExceeded: false,
      summary: 'No open items to evaluate',
    };
  }

  const projectKeys = [...new Set(openItems.flatMap((i) => i.projectKeys ?? []))];
  const gitSignals =
    options.gitSignals ??
    (await collectLocalGitSignals(db, projectKeys, {
      roots: options.roots,
      exists: options.exists,
    }));
  const inboxSignals = queryRecentSignals(db, {
    sinceMs: Date.now() - 14 * 24 * 60 * 60 * 1000,
    limit: 120,
  });
  const sessions = listAgentSessions(db, { limit: 40 });

  const openItemTokens = new Set<string>();
  for (const item of openItems) {
    openItemTokens.add(item.id.toLowerCase());
    if (item.trackerKey) openItemTokens.add(item.trackerKey.toLowerCase());
    for (const pk of item.projectKeys ?? []) {
      const repo = pk.split('/').pop()?.toLowerCase();
      if (repo && repo.length >= 4) openItemTokens.add(repo);
    }
  }
  const LIFECYCLE_CUE_RE =
    /\b(merged?|released?|deploy(?:ed)?|hotfix|rollback|qa|verified?|prod(?:uction)?|staging|pr\s*#?\d+|mr\s*!?\d+)\b|上线|发版|合入|合并|提测|回归|修复|已修|通过测试|验证通过/i;
  const relevantInboxSignals = inboxSignals.filter((s) => {
    const text = s.contentText || '';
    if (!text) return false;
    const lower = text.toLowerCase();
    for (const tok of openItemTokens) {
      if (lower.includes(tok)) return true;
    }
    return LIFECYCLE_CUE_RE.test(text);
  });
  const openItemIdSet = new Set(openItems.map((i) => i.id));
  const relevantSessions = sessions
    .filter((s) => (s.itemId !== null && openItemIdSet.has(s.itemId)) || s.settled)
    .slice(0, 15);

  const evalDigest = createHash('sha256')
    .update(
      JSON.stringify({
        items: openItems.map((i) => `${i.id}:${i.status}:${i.version}`),
        git: gitSignals.map((g) => ({
          p: g.projectKey,
          m: g.mergedBranches,
          t: g.recentTags.map((t) => t.tag),
          h: g.recentCommits[0]?.sha ?? '',
        })),
        relSigCount: relevantInboxSignals.length,
        lastRelSig: relevantInboxSignals[0]?.tsMs ?? 0,
        sessions: relevantSessions.map((s) => `${s.sessionId}:${s.status}:${s.settled}`),
      }),
    )
    .digest('hex')
    .slice(0, 20);

  if (triggerSource === 'poll' && readMeta(db, LAST_LIFECYCLE_DIGEST_META_KEY) === evalDigest) {
    return {
      runId: '',
      gitProjectsScanned: gitSignals.length,
      inboxSignalsScanned: inboxSignals.length,
      autoAppliedTransitions: [],
      pendingProposalsCreated: 0,
      workstreamsCount: workstreams.length,
      distilledRootCauses: 0,
      budgetExceeded: false,
      summary: 'Signals unchanged since previous evaluation',
    };
  }

  const runId = startAutomationRun(db, {
    module: 'board_lifecycle',
    triggerSource,
    title: `Evaluate lifecycle transitions across ${openItems.length} open item(s)`,
  });

  const candidateDecisions = new Map<string, LifecyclePolicyDecision>();
  for (const d of evaluateCoreDeterministicTransitions(db, openItems, gitSignals)) {
    candidateDecisions.set(d.itemId, d);
  }

  if (options.lifecyclePolicy?.evaluateDeterministic && options.pluginContext) {
    const pluginDecisions = await options.lifecyclePolicy.evaluateDeterministic(
      options.pluginContext,
      {
        openItems,
        gitSignals,
        inboxSignals,
      },
    );
    for (const d of pluginDecisions) {
      candidateDecisions.set(d.itemId, d);
    }
  }

  let budgetExceeded = false;
  if (
    triggerSource === 'poll' &&
    (isDailyTokenBudgetExceeded(db, 'navmark_brain') || isUpstreamQuotaTripped(db))
  ) {
    budgetExceeded = true;
  } else {
    let transport = options.transport;
    let model = options.model ?? 'gpt-4o-mini';
    if (!transport) {
      const ai = readInstallation().config?.ai;
      const cfg = ai
        ? aiConfigOf(ai, {
            source: 'navmark_brain',
            feature: 'board_lifecycle',
            runId,
          })
        : null;
      if (cfg) {
        transport = createAiTransport({ ...cfg, timeoutMs: BOARD_AI_TIMEOUT_MS });
        model = cfg.model;
      }
    }

    if (transport) {
      const pluginRules =
        options.lifecyclePolicy?.buildPromptRules && options.pluginContext
          ? options.lifecyclePolicy.buildPromptRules(options.pluginContext)
          : '';
      const extraGuidance = options.extraPromptGuidance?.trim() ?? '';
      const negBlock = negativeSamplesPromptBlock(db, 'board_lifecycle');
      const tuningBlock = activeTuningPoliciesPromptBlock(db, 'board_lifecycle');

      try {
        const res = await transport({
          model,
          messages: [
            {
              role: 'system',
              content: [DEFAULT_OSS_LIFECYCLE_PROMPT, pluginRules, extraGuidance]
                .filter(Boolean)
                .join('\n\n'),
            },
            {
              role: 'user',
              content: [
                '### Open Items',
                ...openItems.map((i) =>
                  JSON.stringify({
                    id: i.id,
                    kind: i.kind,
                    status: i.status,
                    title: redactText(i.title),
                    trackerKey: i.trackerKey,
                    projects: i.projectKeys ?? [],
                    latestProgress: redactText(i.latestProgress ?? '').slice(0, 200),
                  }),
                ),
                '',
                '### Git Signals',
                JSON.stringify(gitSignals),
                '',
                '### Recent Inbox Signals',
                ...inboxSignals
                  .slice(0, 40)
                  .map((s) => `[${s.channelName}] ${s.sender}: ${redactText(s.contentText).slice(0, 180)}`),
                ...(negBlock ? ['', negBlock] : []),
                ...(tuningBlock ? ['', tuningBlock] : []),
              ].join('\n'),
            },
          ],
          maxTokens: 8192,
        });
        const start = res.text.indexOf('{');
        const end = res.text.lastIndexOf('}');
        if (start >= 0 && end > start) {
          const parsed = JSON.parse(res.text.slice(start, end + 1)) as Record<string, unknown>;
          const transitions = Array.isArray(parsed.transitions) ? parsed.transitions : [];
          for (const raw of transitions) {
            if (!raw || typeof raw !== 'object') continue;
            const rec = raw as Record<string, unknown>;
            const itemId = String(rec.itemId ?? '');
            const proposedStatus = String(rec.proposedStatus ?? '') as ItemStatus;
            if (!(proposedStatus in STATUS_RANK)) continue;
            candidateDecisions.set(itemId, {
              itemId,
              proposedStatus,
              confidence: rec.confidence === 'high' ? 'high' : 'medium',
              reason: redactText(String(rec.reason ?? 'AI lifecycle evaluation')).slice(0, 240),
              latestProgress:
                typeof rec.latestProgress === 'string'
                  ? redactText(rec.latestProgress).slice(0, 300)
                  : undefined,
              signalSources: Array.isArray(rec.signalSources)
                ? rec.signalSources.map((s) => String(s))
                : ['ai'],
              evidence: Array.isArray(rec.evidence)
                ? (rec.evidence as AutomationEvidence[]).slice(0, 5)
                : [],
            });
          }
        }
      } catch (err) {
        if (err instanceof TokenBudgetExceededError || err instanceof UpstreamQuotaExceededError) {
          budgetExceeded = true;
        }
      }
    }
  }

  const autoApply = options.autoApplyHighConfidence !== false;
  const autoAppliedTransitions: BoardEvolutionResult['autoAppliedTransitions'] = [];
  let pendingProposalsCreated = 0;
  let distilledRootCauses = 0;
  const now = nowIso();

  for (const decision of candidateDecisions.values()) {
    let current: Item;
    try {
      current = getItem(db, decision.itemId);
    } catch {
      continue;
    }
    if (STATUS_RANK[decision.proposedStatus] <= STATUS_RANK[current.status]) continue;

    const sig = buildLifecycleFeatureSignature(
      current.id,
      current.status,
      decision.proposedStatus,
      evalDigest,
    );
    if (isBlockedByNegativeSample(db, { module: 'board_lifecycle', featureSignature: sig })) {
      continue;
    }

    // Unified Architecture Gate (Gate #4): blocks BOTH deterministic Git merge transitions AND
    // Brain LLM high-confidence transitions from auto-advancing `item.status` when ANY enforced
    // project architecture contract on this item has unfulfilled or stale requirements.
    let archBlockReason: string | null = null;
    if (tableExists(db, 'item_arch_contract')) {
      const enforcedContracts = listItemArchContracts(db, current.id).filter(
        (c) => c.mode === 'enforce',
      );
      for (const contract of enforcedContracts) {
        const archGate = evaluateItemArchitectureGate(db, current.id, {
          projectKey: contract.projectKey,
        });
        if (!archGate.canReleaseGate) {
          archBlockReason =
            archGate.compact.topIssue ??
            archGate.staleReason ??
            `Architecture gate ${archGate.overallStatus} (${archGate.freshness}) on ${contract.projectKey}`;
          break;
        }
      }
    }
    const effectiveReason = archBlockReason
      ? `[Arch gate hold: ${redactText(archBlockReason).slice(0, 110)}] ${decision.reason}`.slice(0, 240)
      : decision.reason;

    if (autoApply && decision.confidence === 'high' && !archBlockReason) {
      const prevStatus = current.status;
      updateItem(
        db,
        current.id,
        {
          status: decision.proposedStatus,
          ...(decision.latestProgress ? { latestProgress: decision.latestProgress } : {}),
        },
        { actor: 'ai', source: 'board:auto_lifecycle' },
      );
      const step = recordAutomationStep(db, {
        runId,
        stage: 'decide',
        module: 'board_lifecycle',
        action: 'auto_advance_status',
        targetKind: 'item',
        targetId: current.id,
        title: `Advanced ${current.id} (${prevStatus} -> ${decision.proposedStatus})`,
        reason: decision.reason,
        evidence: decision.evidence,
        undoPayload: {
          kind: 'item_status',
          itemId: current.id,
          previousStatus: prevStatus,
          signalDigest: evalDigest,
        },
        status: 'ok',
      });
      db.prepare(
        `INSERT INTO lifecycle_proposal (
           item_id, current_status, proposed_status, confidence, reason,
           evidence_json, signal_sources, signal_digest, state, run_id, step_id, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto_applied', ?, ?, ?, ?)`,
      ).run(
        current.id,
        prevStatus,
        decision.proposedStatus,
        decision.confidence,
        decision.reason,
        JSON.stringify(decision.evidence),
        JSON.stringify(decision.signalSources),
        evalDigest,
        runId,
        step.id,
        now,
        now,
      );
      autoAppliedTransitions.push({
        itemId: current.id,
        from: prevStatus,
        to: decision.proposedStatus,
        reason: decision.reason,
        stepId: step.id,
      });
      enqueueOutboxSafe(db, {
        dedupKey: `board_auto_advance:${current.id}:${prevStatus}:${decision.proposedStatus}:${evalDigest.slice(0, 12)}`,
        tier: 'L0',
        category: 'internal',
        title: `Auto-advanced ${current.id} (${prevStatus} -> ${decision.proposedStatus})`,
        body: decision.reason,
        itemId: current.id,
        topicFingerprint: `board_lifecycle:${current.id}`,
      });

      if (
        options.distillReleasedBugs !== false &&
        current.kind === 'bug' &&
        decision.proposedStatus === 'released'
      ) {
        try {
          const rc = await distillBugRootCause(db, current.id, {
            runId,
            triggerSource: 'worker',
          });
          if (rc) distilledRootCauses += 1;
        } catch {
          // ignore offline LLM
        }
      }
    } else {
      db.prepare(
        `INSERT INTO lifecycle_proposal (
           item_id, current_status, proposed_status, confidence, reason,
           evidence_json, signal_sources, signal_digest, state, run_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(
        current.id,
        current.status,
        decision.proposedStatus,
        decision.confidence,
        effectiveReason,
        JSON.stringify(decision.evidence),
        JSON.stringify(decision.signalSources),
        evalDigest,
        runId,
        now,
      );
      pendingProposalsCreated += 1;
      enqueueOutboxSafe(db, {
        dedupKey: `lifecycle_proposal:${current.id}:${current.status}:${decision.proposedStatus}:${evalDigest.slice(0, 12)}`,
        tier: 'L1',
        category: 'progress_card',
        title: `看板建议推进 ${current.id}：${current.status} → ${decision.proposedStatus}`,
        body: `${current.title}\n依据：${effectiveReason}`,
        drilldownRef: `item:${current.id}`,
        itemId: current.id,
        topicFingerprint: `lifecycle_proposal:${current.id}:${decision.proposedStatus}`,
      });
    }
  }

  writeMeta(db, LAST_LIFECYCLE_DIGEST_META_KEY, evalDigest);
  const summary = `Scanned ${gitSignals.length} repo(s), ${inboxSignals.length} signal(s): auto-advanced ${autoAppliedTransitions.length} item(s), ${workstreams.length} active workstream(s)`;
  finishAutomationRun(db, runId, {
    status: budgetExceeded ? 'circuit_broken' : 'succeeded',
    fetchedCount: openItems.length,
    decidedCount: autoAppliedTransitions.length + pendingProposalsCreated,
    summary,
  });

  return {
    runId,
    gitProjectsScanned: gitSignals.length,
    inboxSignalsScanned: inboxSignals.length,
    autoAppliedTransitions,
    pendingProposalsCreated,
    workstreamsCount: workstreams.length,
    distilledRootCauses,
    budgetExceeded,
    summary,
  };
}
