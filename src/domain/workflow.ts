/**
 * Workbench & Pipeline Summary Aggregator (`getWorkflowSummary`, `getItemWorkbenchDetail`).
 *
 * Dynamically groups repositories by `owner` / `host` (with optional `ProjectClassifierAdapter`
 * plugin hook) — zero hardcoded business product lines in OSS core.
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import type { Db } from '../db/index.js';
import type {
  BriefExtractorAdapter,
  DocProviderDescriptor,
  IssueTrackerAdapter,
  ProjectClassifierAdapter,
} from '../shared/pluginSdk.js';
import {
  getAgentSession,
  getWorktreePolicy,
  getWorktreeQuotaSummary,
  listAgentSessions,
  type WorktreePolicy,
} from './agentSessions.js';
import { listWorkstreams } from './boardIntelligence.js';
import { enrichItemDetailMeta } from './detailEnrichment.js';
import { computeItemArchContractDigest } from './architecture.js';
import {
  computeDualTokenSummary,
  computeEvolutionPulse24h,
} from './evolutionScorecard.js';
import { graphItemDetail } from './graph.js';
import { configuredProjectRoots } from './installation.js';
import { attachProjectKeys, listItems } from './items.js';
import { getItemPlainBrief } from './plainBrief.js';
import { getProjectTrustedCommands } from './projects.js';
import { redactText } from './projectKey.js';
import { reproductionStepsOf } from './reproduction.js';
import { listRuleEvaluationsForSession } from './ruleAttribution.js';
import { getLatestItemHarvest, getSessionHarvest } from './sessionHarvest.js';
import type {
  AgentSessionRecord,
  DispatchFailureInfo,
  DualTokenSummary,
  EvolutionPulse24h,
  ExternalOriginThread,
  ExternalTrackerLink,
  HumanOutcome,
  ItemBranchLink,
  ItemDetectedBranch,
  ItemDocRef,
  ItemKind,
  ItemPlainBrief,
  ItemStatus,
  ItemVerificationCheck,
  LocalizedText,
  ReviewVerdict,
  RuleEvaluation,
  RunmarkStalenessExplanation,
  RuntimeQuotaSummary,
  SessionHarvest,
  TrustedCommandSpec,
  WorkstreamView,
  WorktreeQuotaSummary,
} from './types.js';
import {
  captureWorkspaceRunmark,
  computeInputsFingerprint,
  explainRunmarkStaleness,
} from './workspaceRunmark.js';

export interface WorkflowSessionBrief {
  sessionId: string;
  sessionRole?: string;
  runtimePlugin?: string;
  origin?: string;
  title: string;
  status: string;
  model?: string | null;
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  projectKey: string | null;
  repoName: string;
  itemId: string | null;
  settled?: boolean;
  changedFileCount?: number;
  lastAssistantSnippet: string | null;
  updatedAt: string;
}

export interface WorkflowDirtyWorkspace {
  cwd: string;
  projectKey: string | null;
  repoName: string;
  branch: string | null;
  dirtyCount: number;
  sampleFiles: string[];
  relatedItemIds: string[];
}

export interface WorkflowHarvestBrief {
  sessionId: string;
  reviewVerdict: ReviewVerdict | null;
  reviewFindingsCount: number;
  mustFixOpenCount: number;
  reworkCommitsCount: number;
  commitShasCount: number;
  changedFileCount: number;
  humanOutcome: HumanOutcome;
  whyStale: string | null;
}

export interface WorkflowPipelineItem {
  id: string;
  kind: ItemKind;
  title: string;
  status: ItemStatus;
  version: number;
  priority: number;
  blockedReason: string | null;
  projectKey: string | null;
  projectKeys: string[];
  projectLabel: string;
  groupId: string;
  groupLabel: LocalizedText;
  latestProgress: string | null;
  nextStep: string | null;
  trackerKey: string | null;
  updatedAt: string;
  activeBranch: string | null;
  workstreamId: string | null;
  workstreamTitle: string | null;
  agentSession: WorkflowSessionBrief | null;
  harvestSummary: WorkflowHarvestBrief | null;
  triggeredRulesCount: number;
  dirtyCount: number;
  dirtyBranch: string | null;
}

export interface WorkflowFocusItem {
  id: string;
  kind: ItemKind;
  title: string;
  status: ItemStatus;
  blockedReason: string | null;
  nextStep: string | null;
  verificationPassed: number;
  verificationTotal: number;
  projectKey: string | null;
}

export interface WorkflowSummary {
  blockedCount: number;
  pendingVerifyCount: number;
  developingCount: number;
  recentReleasedCount: number;
  pendingInboxCount: number;
  focusItem: WorkflowFocusItem | null;
  evolutionPulse24h: EvolutionPulse24h;
  runtimeQuota: RuntimeQuotaSummary | null;
  worktreeQuota: WorktreeQuotaSummary;
  dualTokens: DualTokenSummary;
  pipeline: {
    developing: WorkflowPipelineItem[];
    pending_test: WorkflowPipelineItem[];
    testing: WorkflowPipelineItem[];
    pending_release: WorkflowPipelineItem[];
  };
  activeNowItemIds: string[];
  standaloneSessions: WorkflowSessionBrief[];
  dirtyWorkspaces: WorkflowDirtyWorkspace[];
  workstreams: WorkstreamView[];
}

export interface GetWorkflowSummaryOptions {
  probeLocalGit?: boolean;
  projectClassifier?: ProjectClassifierAdapter | null;
  runtimeQuota?: RuntimeQuotaSummary | null;
  dirtyWorkspacesOverride?: WorkflowDirtyWorkspace[];
}

export interface ItemWorkbenchCheckoutOption {
  checkoutId: number | null;
  projectKey: string;
  repoName: string;
  path: string;
  branch: string | null;
  kind: string;
  exists: boolean;
}

export interface ItemWorkbenchDetail {
  item: {
    id: string;
    kind: ItemKind;
    title: string;
    description: string;
    status: ItemStatus;
    version: number;
    priority: number;
    blockedReason: string | null;
    latestProgress: string | null;
    nextStep: string | null;
    acceptance: string | null;
    reproductionSteps: string | null;
    trackerType: string | null;
    trackerKey: string | null;
    trackerUrl: string | null;
    projectKeys: string[];
    updatedAt: string;
  };
  checkouts: ItemWorkbenchCheckoutOption[];
  defaultCwd: string | null;
  defaultProjectKey: string | null;
  activeBranch: string | null;
  agentSessions: AgentSessionRecord[];
  activeSession: AgentSessionRecord | null;
  lastDispatchFailure?: DispatchFailureInfo | null;
  harvest: SessionHarvest | null;
  staleness: RunmarkStalenessExplanation | null;
  triggeredRules: RuleEvaluation[];
  verificationChecks: ItemVerificationCheck[];
  worktreePolicy: WorktreePolicy;
  worktreeQuota: WorktreeQuotaSummary;
  runtimeQuota: RuntimeQuotaSummary | null;
  plainBrief: ItemPlainBrief | null;
  trackerBaseUrl: string | null;
  trackerLinks: ExternalTrackerLink[];
  linkedDocs: ItemDocRef[];
  branches: ItemBranchLink[];
  detectedBranches: ItemDetectedBranch[];
  relatedItemsSummary: Array<{
    id: string;
    kind: ItemKind;
    status: ItemStatus;
    title: string;
    blocking?: boolean;
  }>;
  externalOrigins: ExternalOriginThread[];
}

interface ProjectMeta {
  projectKey: string;
  host: string;
  owner: string;
  repo: string;
  displayName: string;
  alias: string | null;
  groupId: string;
  groupLabel: LocalizedText;
  localPath: string | null;
  trustedCommands: TrustedCommandSpec[];
}

export function classifyProjectGroup(
  project: { projectKey: string; host: string; owner: string; repo: string },
  classifier?: ProjectClassifierAdapter | null,
): { groupId: string; groupLabel: LocalizedText } {
  if (classifier?.classifyGroup) {
    try {
      const custom = classifier.classifyGroup(project);
      if (custom) return custom;
    } catch {
      // isolate plugin classifier errors
    }
  }
  const owner = project.owner.trim() || 'local';
  return {
    groupId: owner.toLowerCase(),
    groupLabel: owner,
  };
}

function shortRepoName(projectKey: string | null | undefined): string {
  if (!projectKey) return '';
  const parts = projectKey.split('/');
  return parts[parts.length - 1] || projectKey;
}

function resolveFriendlyProjectLabel(
  meta: ProjectMeta | undefined,
  projectKey: string | null | undefined,
  classifier?: ProjectClassifierAdapter | null,
): string {
  if (!projectKey) return '';
  if (meta && classifier?.friendlyProjectLabel) {
    try {
      const custom = classifier.friendlyProjectLabel({
        projectKey: meta.projectKey,
        repo: meta.repo,
        displayName: meta.displayName,
        alias: meta.alias,
      });
      if (custom?.trim()) return custom.trim();
    } catch {
      // ignore plugin error
    }
  }
  if (meta?.alias?.trim()) return meta.alias.trim();
  if (meta?.displayName?.trim()) return meta.displayName.trim();
  return meta?.repo ?? shortRepoName(projectKey);
}

function loadProjectMetaMap(
  db: Db,
  classifier?: ProjectClassifierAdapter | null,
): Map<string, ProjectMeta> {
  const rows = db
    .prepare<{
      id: number;
      project_key: string;
      host: string;
      owner: string;
      repo: string;
      display_name: string;
      alias: string | null;
    }>('SELECT id, project_key, host, owner, repo, display_name, alias FROM project')
    .all();

  const checkoutRows = db
    .prepare<{ project_id: number; path: string }>(
      `SELECT project_id, COALESCE(local_path, path) AS path
         FROM checkout
        WHERE project_id IS NOT NULL AND state = 'ok' AND path NOT LIKE 'navmark-device://%'
        ORDER BY CASE WHEN kind = 'clone' THEN 0 ELSE 1 END, id ASC`,
    )
    .all();
  const pathByProjectId = new Map<number, string>();
  for (const c of checkoutRows) {
    if (!pathByProjectId.has(c.project_id)) pathByProjectId.set(c.project_id, c.path);
  }

  const map = new Map<string, ProjectMeta>();
  for (const r of rows) {
    const grp = classifyProjectGroup(
      { projectKey: r.project_key, host: r.host, owner: r.owner, repo: r.repo },
      classifier,
    );
    map.set(r.project_key, {
      projectKey: r.project_key,
      host: r.host,
      owner: r.owner,
      repo: r.repo,
      displayName: r.display_name,
      alias: r.alias,
      groupId: grp.groupId,
      groupLabel: grp.groupLabel,
      localPath: pathByProjectId.get(r.id) ?? null,
      trustedCommands: getProjectTrustedCommands(db, r.project_key),
    });
  }
  return map;
}

function toSessionBrief(
  s: AgentSessionRecord,
  classifier?: ProjectClassifierAdapter | null,
): WorkflowSessionBrief {
  const rawSnippet = s.lastAssistantMessage ? redactText(s.lastAssistantMessage).slice(0, 220) : null;
  const cleanedSnippet =
    rawSnippet && classifier?.cleanAssistantSnippet
      ? classifier.cleanAssistantSnippet(rawSnippet).slice(0, 220)
      : rawSnippet;
  return {
    sessionId: s.sessionId,
    sessionRole: s.sessionRole,
    runtimePlugin: s.runtimePlugin,
    origin: s.origin,
    title: s.title,
    status: s.status,
    model: s.model,
    cwd: s.cwd,
    worktreePath: s.worktreePath,
    branch: s.branch,
    projectKey: s.projectKey,
    repoName: shortRepoName(s.projectKey) || shortRepoName(s.cwd),
    itemId: s.itemId,
    settled: s.settled,
    changedFileCount: s.changedFiles.length,
    lastAssistantSnippet: cleanedSnippet,
    updatedAt: s.externalUpdatedAt ?? s.updatedAt,
  };
}

interface CachedDirtyRepoSnapshot {
  cwd: string;
  projectKey: string | null;
  repoName: string;
  branch: string | null;
  dirtyCount: number;
  sampleFiles: string[];
}

const DIRTY_PROBE_TTL_MS = 20_000;
const DIRTY_PROBE_CONCURRENCY = 4;
const dirtyProbeCache = new Map<string, { atMs: number; items: CachedDirtyRepoSnapshot[] }>();
const dirtyProbeInFlight = new Map<string, Promise<CachedDirtyRepoSnapshot[]>>();

function parsePorcelainBranchHeader(headerLine: string): string | null {
  if (!headerLine.startsWith('## ')) return null;
  let rest = headerLine.slice(3).trim();
  if (!rest) return null;
  if (rest.startsWith('No commits yet on ')) {
    rest = rest.slice('No commits yet on '.length).trim();
  } else if (rest.startsWith('Initial commit on ')) {
    rest = rest.slice('Initial commit on '.length).trim();
  }
  if (rest.startsWith('HEAD (')) return 'HEAD';
  const dotsIdx = rest.indexOf('...');
  if (dotsIdx >= 0) rest = rest.slice(0, dotsIdx).trim();
  const bracketIdx = rest.indexOf(' [');
  if (bracketIdx >= 0) rest = rest.slice(0, bracketIdx).trim();
  return rest || null;
}

function execGitStatusWithBranchAsync(
  cwd: string,
): Promise<{ branch: string | null; files: string[] } | null> {
  return new Promise((done) => {
    execFile(
      'git',
      ['status', '--porcelain=v1', '-b', '-uall'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        if (err) {
          done(null);
          return;
        }
        const lines = String(stdout ?? '').split('\n');
        let branch: string | null = null;
        const files: string[] = [];
        for (const line of lines) {
          if (line.startsWith('## ')) {
            branch = parsePorcelainBranchHeader(line);
            continue;
          }
          if (line.length < 4) continue;
          const filePart = line.slice(3).trim();
          if (filePart) files.push(filePart);
        }
        done({ branch, files });
      },
    );
  });
}

function selectDirtyProbeCandidates(metaMap: Map<string, ProjectMeta>): Array<{
  resolvedPath: string;
  projectKey: string;
  repoName: string;
}> {
  const roots = configuredProjectRoots().map((r) => resolve(r));
  const candidates: Array<{ resolvedPath: string; projectKey: string; repoName: string }> = [];
  for (const meta of metaMap.values()) {
    if (candidates.length >= 16) break;
    if (!meta.localPath || !existsSync(meta.localPath)) continue;
    const resolvedPath = resolve(meta.localPath);
    if (
      roots.length > 0 &&
      !roots.some((root) => resolvedPath === root || resolvedPath.startsWith(`${root}${sep}`))
    ) {
      continue;
    }
    candidates.push({ resolvedPath, projectKey: meta.projectKey, repoName: meta.repo });
  }
  return candidates;
}

async function probeLocalDirtyWorkspacesAsync(
  metaMap: Map<string, ProjectMeta>,
): Promise<CachedDirtyRepoSnapshot[]> {
  const candidates = selectDirtyProbeCandidates(metaMap);
  if (candidates.length === 0) return [];

  const cacheKey = candidates.map((c) => c.resolvedPath).join('\0');
  const now = Date.now();
  const isTest = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (!isTest) {
    const cached = dirtyProbeCache.get(cacheKey);
    if (cached && now - cached.atMs < DIRTY_PROBE_TTL_MS) {
      return cached.items;
    }
    const inflight = dirtyProbeInFlight.get(cacheKey);
    if (inflight) return inflight;
  }

  const runPromise = (async (): Promise<CachedDirtyRepoSnapshot[]> => {
    const results: Array<CachedDirtyRepoSnapshot | null> = new Array(candidates.length).fill(null);
    let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length) {
        const idx = cursor;
        cursor += 1;
        const cand = candidates[idx]!;
        const status = await execGitStatusWithBranchAsync(cand.resolvedPath);
        if (!status || status.files.length === 0) continue;
        results[idx] = {
          cwd: cand.resolvedPath,
          projectKey: cand.projectKey,
          repoName: cand.repoName,
          branch: status.branch,
          dirtyCount: status.files.length,
          sampleFiles: status.files.slice(0, 5),
        };
      }
    };
    const workers = Array.from(
      { length: Math.min(DIRTY_PROBE_CONCURRENCY, candidates.length) },
      () => worker(),
    );
    await Promise.all(workers);
    const items = results.filter((entry): entry is CachedDirtyRepoSnapshot => entry !== null);
    if (!isTest) {
      if (dirtyProbeCache.size >= 16 && !dirtyProbeCache.has(cacheKey)) {
        dirtyProbeCache.clear();
      }
      dirtyProbeCache.set(cacheKey, { atMs: Date.now(), items });
    }
    return items;
  })();

  if (!isTest) {
    dirtyProbeInFlight.set(cacheKey, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    dirtyProbeInFlight.delete(cacheKey);
  }
}

function probeLocalDirtyWorkspaces(
  metaMap: Map<string, ProjectMeta>,
  openItemsByProject: Map<string, string[]>,
): WorkflowDirtyWorkspace[] {
  const candidates = selectDirtyProbeCandidates(metaMap);
  const out: WorkflowDirtyWorkspace[] = [];

  for (const cand of candidates) {
    try {
      const statusOut = execFileSync('git', ['status', '--porcelain=v1', '-b', '-uall'], {
        cwd: cand.resolvedPath,
        encoding: 'utf8',
        timeout: 2000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      });
      const lines = statusOut.split('\n');
      let branch: string | null = null;
      const files: string[] = [];
      for (const line of lines) {
        if (line.startsWith('## ')) {
          branch = parsePorcelainBranchHeader(line);
          continue;
        }
        if (line.length < 4) continue;
        const filePart = line.slice(3).trim();
        if (filePart) files.push(filePart);
      }
      if (files.length === 0) continue;
      out.push({
        cwd: cand.resolvedPath,
        projectKey: cand.projectKey,
        repoName: cand.repoName,
        branch,
        dirtyCount: files.length,
        sampleFiles: files.slice(0, 5),
        relatedItemIds: openItemsByProject.get(cand.projectKey) ?? [],
      });
    } catch {
      // ignore git errors on transient workspaces
    }
  }
  return out;
}

export async function getWorkflowSummaryAsync(
  db: Db,
  options: GetWorkflowSummaryOptions = {},
): Promise<WorkflowSummary> {
  if (!options.probeLocalGit || options.dirtyWorkspacesOverride !== undefined) {
    return getWorkflowSummary(db, options);
  }
  const metaMap = loadProjectMetaMap(db, options.projectClassifier);
  const snapshots = await probeLocalDirtyWorkspacesAsync(metaMap);
  const dirtyWorkspacesOverride: WorkflowDirtyWorkspace[] = snapshots.map((snap) => ({
    ...snap,
    relatedItemIds: [],
  }));
  return getWorkflowSummary(db, {
    ...options,
    dirtyWorkspacesOverride,
  });
}

export function getWorkflowSummary(
  db: Db,
  options: GetWorkflowSummaryOptions = {},
): WorkflowSummary {
  const metaMap = loadProjectMetaMap(db, options.projectClassifier);
  const allOpen = attachProjectKeys(
    db,
    listItems(db).filter((i) => i.status !== 'released'),
  );

  const recentReleasedCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const recentReleasedCount =
    db
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM item WHERE status = 'released' AND updated_at >= ?",
      )
      .get(recentReleasedCutoff)?.n ?? 0;

  const pendingInboxCount =
    db
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM inbox_event WHERE handling_status = 'pending'",
      )
      .get()?.n ?? 0;

  const workstreams = listWorkstreams(db, { status: 'active' });
  const wsByItem = new Map<string, { id: string; title: string }>();
  for (const ws of workstreams) {
    for (const m of ws.members) {
      wsByItem.set(m.itemId, { id: ws.id, title: ws.title });
    }
  }

  const sessions = listAgentSessions(db, {
    includeChildren: false,
    includeEphemeral: false,
    limit: 80,
  });
  const primarySessionByItem = new Map<string, AgentSessionRecord>();
  const standaloneSessions: WorkflowSessionBrief[] = [];
  for (const s of sessions) {
    if (s.itemId) {
      if (!primarySessionByItem.has(s.itemId)) primarySessionByItem.set(s.itemId, s);
    } else if (standaloneSessions.length < 12) {
      standaloneSessions.push(toSessionBrief(s, options.projectClassifier));
    }
  }

  const branchRows = db
    .prepare<{ item_id: string; branch_name: string }>(
      'SELECT item_id, branch_name FROM item_branch ORDER BY observed_at DESC, id DESC',
    )
    .all();
  const branchByItem = new Map<string, string>();
  for (const b of branchRows) {
    if (!branchByItem.has(b.item_id)) branchByItem.set(b.item_id, b.branch_name);
  }

  const openItemsByProject = new Map<string, string[]>();
  for (const item of allOpen) {
    for (const pk of item.projectKeys ?? []) {
      const list = openItemsByProject.get(pk) ?? [];
      list.push(item.id);
      openItemsByProject.set(pk, list);
    }
  }

  const dirtyWorkspaces: WorkflowDirtyWorkspace[] =
    options.dirtyWorkspacesOverride !== undefined
      ? options.dirtyWorkspacesOverride.map((d) => ({
          ...d,
          relatedItemIds: d.projectKey ? (openItemsByProject.get(d.projectKey) ?? []) : [],
        }))
      : options.probeLocalGit
        ? probeLocalDirtyWorkspaces(metaMap, openItemsByProject)
        : [];
  const dirtyByProject = new Map<string, WorkflowDirtyWorkspace>();
  for (const d of dirtyWorkspaces) {
    if (d.projectKey) dirtyByProject.set(d.projectKey, d);
  }

  const pipeline: WorkflowSummary['pipeline'] = {
    developing: [],
    pending_test: [],
    testing: [],
    pending_release: [],
  };
  const activeNowItemIds: string[] = [];

  for (const item of allOpen) {
    const primaryProjectKey = item.projectKeys?.[0] ?? null;
    const meta = primaryProjectKey ? metaMap.get(primaryProjectKey) : undefined;
    const session = primarySessionByItem.get(item.id) ?? null;
    if (session && !session.settled && session.status === 'running') {
      activeNowItemIds.push(item.id);
    }

    const harvest = getLatestItemHarvest(db, item.id);
    const harvestSummary: WorkflowHarvestBrief | null = harvest
      ? {
          sessionId: harvest.sessionId,
          reviewVerdict: harvest.reviewVerdict,
          reviewFindingsCount: harvest.reviewFindings.length,
          mustFixOpenCount: harvest.reviewFindings.filter(
            (f) => f.severity === 'must_fix' && !f.fixedInRework,
          ).length,
          reworkCommitsCount: harvest.reworkCommitsCount,
          commitShasCount: harvest.commitShas.length,
          changedFileCount: harvest.finalChangedFiles.length,
          humanOutcome: harvest.humanOutcome,
          whyStale: null,
        }
      : null;

    const triggeredRulesCount = session
      ? listRuleEvaluationsForSession(db, session.sessionId).length
      : 0;
    const dirty = primaryProjectKey ? dirtyByProject.get(primaryProjectKey) : undefined;
    const ws = wsByItem.get(item.id);

    const pipeItem: WorkflowPipelineItem = {
      id: item.id,
      kind: item.kind,
      title: item.title,
      status: item.status,
      version: item.version,
      priority: item.priority,
      blockedReason: item.blockedReason,
      projectKey: primaryProjectKey,
      projectKeys: item.projectKeys ?? [],
      projectLabel: resolveFriendlyProjectLabel(meta, primaryProjectKey, options.projectClassifier),
      groupId: meta?.groupId ?? 'unbound',
      groupLabel: meta?.groupLabel ?? { en: 'Unbound', 'zh-CN': '未绑项目' },
      latestProgress: item.latestProgress,
      nextStep: item.nextStep,
      trackerKey: item.trackerKey,
      updatedAt: item.updatedAt,
      activeBranch: session?.branch ?? branchByItem.get(item.id) ?? null,
      workstreamId: ws?.id ?? null,
      workstreamTitle: ws?.title ?? null,
      agentSession: session ? toSessionBrief(session, options.projectClassifier) : null,
      harvestSummary,
      triggeredRulesCount,
      dirtyCount: dirty?.dirtyCount ?? 0,
      dirtyBranch: dirty?.branch ?? null,
    };

    if (item.status !== 'released') {
      pipeline[item.status].push(pipeItem);
    }
  }

  const focusSource = allOpen[0] ?? null;
  let focusItem: WorkflowFocusItem | null = null;
  if (focusSource) {
    const vAgg = db
      .prepare<{ total: number; passed: number }>(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN result = 'passed' THEN 1 ELSE 0 END), 0) AS passed
           FROM item_verification WHERE item_id = ?`,
      )
      .get(focusSource.id);
    focusItem = {
      id: focusSource.id,
      kind: focusSource.kind,
      title: focusSource.title,
      status: focusSource.status,
      blockedReason: focusSource.blockedReason,
      nextStep: focusSource.nextStep,
      verificationPassed: Number(vAgg?.passed ?? 0),
      verificationTotal: Number(vAgg?.total ?? 0),
      projectKey: focusSource.projectKeys?.[0] ?? null,
    };
  }

  return {
    blockedCount: allOpen.filter((i) => Boolean(i.blockedReason?.trim())).length,
    pendingVerifyCount: pipeline.pending_test.length + pipeline.testing.length,
    developingCount: pipeline.developing.length,
    recentReleasedCount,
    pendingInboxCount,
    focusItem,
    evolutionPulse24h: computeEvolutionPulse24h(db),
    runtimeQuota: options.runtimeQuota ?? null,
    worktreeQuota: getWorktreeQuotaSummary(db),
    dualTokens: computeDualTokenSummary(db),
    pipeline,
    activeNowItemIds,
    standaloneSessions,
    dirtyWorkspaces,
    workstreams,
  };
}

export function getItemWorkbenchDetail(
  db: Db,
  itemId: string,
  options: {
    issueTrackers?: readonly IssueTrackerAdapter[];
    docProviders?: readonly DocProviderDescriptor[];
    briefExtractor?: BriefExtractorAdapter | null;
    projectClassifier?: ProjectClassifierAdapter | null;
    sessionId?: string | null;
    externalOrigins?: ExternalOriginThread[];
    runtimeQuota?: RuntimeQuotaSummary | null;
    probeLocalGit?: boolean;
  } = {},
): ItemWorkbenchDetail {
  const rawDetail = graphItemDetail(db, itemId);
  const detail = enrichItemDetailMeta(db, rawDetail, {
    issueTrackers: options.issueTrackers,
    docProviders: options.docProviders,
  });

  const checkouts: ItemWorkbenchCheckoutOption[] = [];
  for (const proj of detail.projects) {
    const rows = db
      .prepare<{ id: number; path: string; kind: string; default_branch: string | null }>(
        `SELECT id, COALESCE(local_path, path) AS path, kind, default_branch
           FROM checkout
          WHERE project_id = ? AND state = 'ok' AND path NOT LIKE 'navmark-device://%'
          ORDER BY CASE WHEN kind = 'clone' THEN 0 ELSE 1 END, id ASC`,
      )
      .all(proj.projectId);
    for (const r of rows) {
      checkouts.push({
        checkoutId: r.id,
        projectKey: proj.projectKey,
        repoName: shortRepoName(proj.projectKey),
        path: r.path,
        branch: r.default_branch,
        kind: r.kind,
        exists: existsSync(r.path),
      });
    }
  }

  const cleanAssistantMessage = (raw: string | null): string | null => {
    if (!raw) return null;
    if (!options.projectClassifier?.cleanAssistantSnippet) return raw;
    try {
      return options.projectClassifier.cleanAssistantSnippet(raw);
    } catch {
      return raw;
    }
  };

  const primaryCheckout = checkouts.find((c) => c.exists) ?? checkouts[0] ?? null;
  const requestedSessionId = options.sessionId?.trim() || null;
  let agentSessions = listAgentSessions(db, { itemId: detail.id, limit: 20 }).map((s) => ({
    ...s,
    lastAssistantMessage: cleanAssistantMessage(s.lastAssistantMessage),
  }));
  if (requestedSessionId && !agentSessions.some((s) => s.sessionId === requestedSessionId)) {
    const extra = getAgentSession(db, requestedSessionId);
    if (extra && (extra.itemId === detail.id || extra.itemId === null)) {
      agentSessions = [
        {
          ...extra,
          lastAssistantMessage: cleanAssistantMessage(extra.lastAssistantMessage),
        },
        ...agentSessions,
      ];
    }
  }

  const activeSession =
    (requestedSessionId
      ? agentSessions.find((s) => s.sessionId === requestedSessionId)
      : undefined) ??
    agentSessions.find((s) => s.sessionRole === 'main' && !s.settled) ??
    agentSessions.find((s) => s.sessionRole === 'main') ??
    agentSessions[0] ??
    null;

  const harvest =
    (requestedSessionId ? getSessionHarvest(db, requestedSessionId) : null) ??
    (activeSession ? getSessionHarvest(db, activeSession.sessionId) : null) ??
    getLatestItemHarvest(db, detail.id);
  let staleness: RunmarkStalenessExplanation | null = null;
  if (harvest?.postRunmark && options.probeLocalGit && primaryCheckout?.exists) {
    const trusted = getProjectTrustedCommands(db, primaryCheckout.projectKey);
    const archContractDigest = computeItemArchContractDigest(
      db,
      detail.id,
      primaryCheckout.projectKey,
    );
    const inputsFp = computeInputsFingerprint({
      title: detail.title,
      description: detail.description,
      acceptance: detail.acceptance,
      reproductionSteps: reproductionStepsOf(detail),
      trackerKey: detail.trackerKey,
      trustedCommands: trusted,
      archContractDigest,
    });
    const currentRunmark = captureWorkspaceRunmark(primaryCheckout.path, {
      inputsFingerprint: inputsFp,
    });
    staleness = explainRunmarkStaleness(harvest.postRunmark, currentRunmark);
  }

  const triggeredRules = activeSession
    ? listRuleEvaluationsForSession(db, activeSession.sessionId)
    : [];
  const plainBrief = getItemPlainBrief(db, detail.id, {
    briefExtractor: options.briefExtractor,
  });

  let lastDispatchFailure: DispatchFailureInfo | null = null;
  try {
    const itemIdPattern = `%"itemId":"${detail.id}"%`;
    const failRow = db
      .prepare<{
        run_id: string | null;
        action: string;
        reason: string | null;
        title: string;
        created_at: string;
      }>(
        `SELECT run_id, action, reason, title, created_at
           FROM automation_step
          WHERE (target_kind = 'item' AND target_id = ? AND action IN ('pipeline_failed', 'background_pipeline_failed'))
             OR (target_kind = 'inbox_event' AND action = 'auto_dispatch_failed' AND output_json LIKE ?)
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
      )
      .get(detail.id, itemIdPattern);
    if (failRow) {
      const newestSessionAt = agentSessions
        .map((s) => s.createdAt)
        .filter(Boolean)
        .sort()
        .pop();
      if (!newestSessionAt || failRow.created_at > newestSessionAt) {
        lastDispatchFailure = {
          error: (failRow.reason?.trim() || failRow.title || 'Dispatch failed').trim(),
          at: failRow.created_at,
          runId: failRow.run_id,
          action: failRow.action,
        };
      }
    }
  } catch {
    // ignore minimal DB test fixtures without automation_step
  }

  const relatedItemsSummary = detail.itemRelations.slice(0, 8).map((rel) => ({
    id: rel.item.id,
    kind: rel.item.kind,
    status: rel.item.status,
    title: rel.item.title,
    blocking: rel.blocking,
  }));

  return {
    item: {
      id: detail.id,
      kind: detail.kind,
      title: detail.title,
      description: detail.description,
      status: detail.status,
      version: detail.version,
      priority: detail.priority,
      blockedReason: detail.blockedReason,
      latestProgress: detail.latestProgress,
      nextStep: detail.nextStep,
      acceptance: detail.acceptance,
      reproductionSteps: reproductionStepsOf(detail),
      trackerType: detail.trackerType,
      trackerKey: detail.trackerKey,
      trackerUrl: detail.trackerUrl,
      projectKeys: detail.projects.map((p) => p.projectKey),
      updatedAt: detail.updatedAt,
    },
    checkouts,
    defaultCwd: activeSession?.worktreePath ?? activeSession?.cwd ?? primaryCheckout?.path ?? null,
    defaultProjectKey:
      activeSession?.projectKey ??
      primaryCheckout?.projectKey ??
      detail.projects[0]?.projectKey ??
      null,
    activeBranch:
      activeSession?.branch ??
      detail.branches[0]?.branchName ??
      detail.detectedBranches?.[0]?.branchName ??
      null,
    agentSessions,
    activeSession,
    lastDispatchFailure,
    harvest,
    staleness,
    triggeredRules,
    verificationChecks: detail.verificationChecks ?? [],
    worktreePolicy: getWorktreePolicy(db),
    worktreeQuota: getWorktreeQuotaSummary(db),
    runtimeQuota: options.runtimeQuota ?? null,
    plainBrief,
    trackerBaseUrl: detail.trackerBaseUrl ?? null,
    trackerLinks: detail.trackerLinks ?? [],
    linkedDocs: detail.linkedDocs ?? [],
    branches: detail.branches,
    detectedBranches: detail.detectedBranches ?? [],
    relatedItemsSummary,
    externalOrigins: options.externalOrigins ?? detail.externalOrigins ?? [],
  };
}
