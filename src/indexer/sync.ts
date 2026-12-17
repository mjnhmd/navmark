/**
 * Multi-root & single-repository read-only sync orchestrator.
 *
 * Fault-isolated: individual repo failures mark only that checkout as `failed` and
 * continue across siblings. Incremental sync skips heavy `git log` history walks when
 * branch SHAs and `FETCH_HEAD` mtime are unchanged, while ALWAYS re-checking doc
 * content digests so uncommitted working-tree doc edits are detected immediately.
 */

import { dirname, resolve } from 'node:path';

import type { Db } from '../db/index.js';
import { stampIndexTimes } from '../domain/activity.js';
import { nowIso } from '../domain/ids.js';
import { redactText } from '../domain/projectKey.js';
import { scanActivities } from './activityScan.js';
import {
  detectDotGit,
  discoverReposDetailed,
  inspectRepo,
  monthsAgoIso,
  resolveCommitWindow,
  type CommitWindow,
  type ExcludeReason,
  type ExcludedDir,
  type RepoDir,
  type RepoKind,
} from './collect.js';
import { collectDocs } from './docs.js';
import { gitReadOnly, type GitCall } from './git.js';
import { ReadOnlyGuard } from './guard.js';
import { markCheckoutFailed, markCheckoutsMissing, setCollectStatus, storeRepo } from './store.js';

export const DEFAULT_BACKFILL_MONTHS = 12;

export type SyncPhase = 'root-start' | 'root-done' | 'repo-start' | 'repo-done' | 'done';

export interface SyncProgress {
  phase: SyncPhase;
  root?: string;
  repo?: string;
  index?: number;
  total?: number;
  ok?: boolean;
  error?: string;
}

export interface SyncRepoOptions {
  root?: string;
  sink?: GitCall[];
  docs?: boolean;
  activities?: boolean;
  timeoutMs?: number;
  onProgress?: (event: SyncProgress) => void;
  commitsSince?: string;
  maxCommits?: number;
  allBranches?: boolean;
  commitEvidenceLimit?: number;
  incremental?: boolean;
}

export interface RepoReport {
  path: string;
  ok: boolean;
  kind: RepoKind;
  projectId: number | null;
  projectKey: string | null;
  branches: number;
  docs: number;
  newDocs: number;
  commits: number;
  newCommits: number;
  activities: number;
  skipped: boolean;
  historySkipped: boolean;
  gitCalls: number;
  durationMs: number;
  error?: string;
}

export interface SyncOptions {
  roots: string[];
  maxDepth?: number;
  maxRepos?: number;
  onProgress?: (event: SyncProgress) => void;
  sink?: GitCall[];
  docs?: boolean;
  activities?: boolean;
  timeoutMs?: number;
  commitsSince?: string;
  maxCommits?: number;
  allBranches?: boolean;
  commitEvidenceLimit?: number;
  incremental?: boolean;
}

export interface RootReport {
  root: string;
  repos: number;
  ok: number;
  failed: number;
  error?: string;
  excluded?: number;
  excludedByReason?: Record<ExcludeReason, number>;
  truncated?: boolean;
  projectKeys?: string[];
  scanned?: number;
  skipped?: number;
  missing?: number;
  durationMs?: number;
}

export interface SyncFailure {
  target: string;
  error: string;
}

export interface SyncReport {
  startedAt: string;
  finishedAt: string;
  roots: RootReport[];
  projects: number;
  checkouts: { ok: number; failed: number; missing: number; unlinked: number };
  sources: number;
  activities: number;
  scanned: number;
  skipped: number;
  gitCalls: number;
  commitWindow: CommitWindow;
  failures: SyncFailure[];
}

export interface RootSyncResult {
  root: string;
  repos: number;
  ok: number;
  failed: number;
  excluded: number;
  excludedByReason: Record<ExcludeReason, number>;
  excludedSample: ExcludedDir[];
  excludedTruncated: boolean;
  truncated: boolean;
  projectIds: number[];
  projectKeys: string[];
  scanned: number;
  skipped: number;
  sources: number;
  activities: number;
  gitCalls: number;
  unlinked: number;
  missing: number;
  failures: SyncFailure[];
  durationMs: number;
  error?: string;
}

export interface RootSyncOptions extends Omit<SyncOptions, 'roots' | 'onProgress'> {
  onProgress?: (event: SyncProgress) => void;
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactText(raw).slice(0, 500);
}

interface PreviousState {
  checkoutId: number;
  gitDir: string | null;
  fetchAt: string | null;
  branchShas: Map<string, string>;
  commitEvidenceCount: number;
}

function readPreviousState(db: Db, repoPath: string): PreviousState | null {
  const row = db
    .prepare<{ id: number; git_dir: string | null; last_fetch_at: string | null }>(
      'SELECT id, git_dir, last_fetch_at FROM checkout WHERE path = ?',
    )
    .get(repoPath);
  if (!row) return null;
  const branches = db
    .prepare<{ name: string; head_sha: string | null }>(
      'SELECT name, head_sha FROM branch WHERE checkout_id = ?',
    )
    .all(row.id);
  const branchShas = new Map<string, string>();
  for (const branch of branches) {
    if (branch.head_sha) branchShas.set(branch.name, branch.head_sha);
  }
  const evidence = db
    .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM source WHERE kind = 'commit' AND checkout_id = ?")
    .get(row.id);
  return {
    checkoutId: row.id,
    gitDir: row.git_dir,
    fetchAt: row.last_fetch_at,
    branchShas,
    commitEvidenceCount: evidence?.n ?? 0,
  };
}

function readFetchMtime(gitDir: string | null): string | null {
  if (!gitDir) return null;
  try {
    const stat = new ReadOnlyGuard(gitDir).stat('FETCH_HEAD');
    return new Date(stat.mtimeMs).toISOString();
  } catch {
    return null;
  }
}

function historyUnchanged(
  repoPath: string,
  previous: PreviousState,
  gitOptions: { root: string; sink: GitCall[]; timeoutMs: number },
): boolean {
  const currentBranch = safeGit(repoPath, ['symbolic-ref', '--short', 'HEAD'], gitOptions);
  if (!currentBranch.ok || currentBranch.stdout.trim() === '') return false;

  const refs = safeGit(
    repoPath,
    ['for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads'],
    gitOptions,
  );
  if (!refs.ok) return false;

  const current = new Map<string, string>();
  for (const rawLine of refs.stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') continue;
    const [name, sha] = line.split('\t');
    if (!name || !sha) continue;
    current.set(name, sha);
  }
  if (current.size !== previous.branchShas.size) return false;
  for (const [name, sha] of previous.branchShas) {
    if (current.get(name) !== sha) return false;
  }

  if (previous.commitEvidenceCount <= 0) return false;
  return readFetchMtime(previous.gitDir) === previous.fetchAt;
}

function safeGit(
  cwd: string,
  args: string[],
  options: { root: string; sink: GitCall[]; timeoutMs: number },
): GitCall {
  try {
    return gitReadOnly(cwd, args, options);
  } catch (error) {
    const record: GitCall = {
      args,
      cwd,
      ok: false,
      code: null,
      stdout: '',
      stderr: (error as Error).message,
      durationMs: 0,
      at: new Date().toISOString(),
    };
    options.sink.push(record);
    return record;
  }
}

export function syncRepo(db: Db, path: string, options: SyncRepoOptions = {}): RepoReport {
  const startedAt = Date.now();
  const repoPath = resolve(path);
  const root = resolve(options.root ?? dirname(repoPath));
  const sink: GitCall[] = options.sink ?? [];
  const sinkStart = sink.length;
  const hint = safeDotGit(repoPath);

  const report: RepoReport = {
    path: repoPath,
    ok: false,
    kind: hint?.hint ?? 'folder',
    projectId: null,
    projectKey: null,
    branches: 0,
    docs: 0,
    newDocs: 0,
    commits: 0,
    newCommits: 0,
    activities: 0,
    skipped: false,
    historySkipped: false,
    gitCalls: 0,
    durationMs: 0,
  };

  if (!pathExists(root, repoPath)) {
    const message = 'Directory does not exist';
    setCollectStatus(db, 'checkout', repoPath, 'failed', { error: message });
    report.error = message;
    report.gitCalls = sink.length - sinkStart;
    report.durationMs = Date.now() - startedAt;
    return report;
  }

  try {
    setCollectStatus(db, 'checkout', repoPath, 'running');

    const gitOptions = { root, sink, timeoutMs: options.timeoutMs ?? 20_000 };
    let skipHistory = false;
    if (options.incremental !== false) {
      const previous = readPreviousState(db, repoPath);
      skipHistory = previous !== null && historyUnchanged(repoPath, previous, gitOptions);
    }
    report.historySkipped = skipHistory;

    const inspection = inspectRepo(repoPath, {
      root,
      sink,
      timeoutMs: options.timeoutMs,
      commitsSince: options.commitsSince,
      maxCommits: options.maxCommits,
      allBranches: options.allBranches,
      includeCommits: !skipHistory,
    });
    report.kind = inspection.kind;
    report.projectKey = inspection.projectKey;
    if (inspection.gitError) throw new Error(`Git metadata unreadable: ${inspection.gitError}`);

    const docs =
      options.docs === false
        ? []
        : collectDocs(repoPath, {
            root,
            sink,
            gitUsable: inspection.kind !== 'folder',
            timeoutMs: options.timeoutMs,
          });

    const stored = storeRepo(db, inspection, docs, {
      root,
      maxCommitEvidence: options.commitEvidenceLimit,
    });
    report.projectId = stored.projectId;
    report.branches = stored.branches;
    report.docs = stored.docs;
    report.newDocs = stored.newDocs;
    report.commits = stored.commits;
    report.newCommits = stored.newCommits;

    if (options.activities !== false) {
      const scan = scanActivities(db, inspection, {
        checkoutId: stored.checkoutId,
        root,
        sink,
        timeoutMs: options.timeoutMs,
      });
      report.activities = scan.created ? 1 : 0;
    }

    report.skipped = stored.newDocs === 0 && stored.newCommits === 0 && report.activities === 0;

    setCollectStatus(db, 'checkout', repoPath, 'succeeded');
    report.ok = true;
  } catch (error) {
    const message = errorMessage(error);
    try {
      markCheckoutFailed(db, { path: repoPath, kind: report.kind, error: message });
      setCollectStatus(db, 'checkout', repoPath, 'failed', { error: message });
    } catch {
      throw new Error(`Sync failed and status persistence failed: ${message}`);
    }
    report.error = message;
  } finally {
    report.gitCalls = sink.length - sinkStart;
    report.durationMs = Date.now() - startedAt;
  }

  return report;
}

function safeDotGit(repoPath: string): { kind: 'dir' | 'file'; hint: RepoKind } | null {
  try {
    return detectDotGit(repoPath);
  } catch {
    return null;
  }
}

function rootExists(root: string): boolean {
  try {
    return new ReadOnlyGuard(root).exists(root);
  } catch {
    return false;
  }
}

function pathExists(root: string, path: string): boolean {
  try {
    return new ReadOnlyGuard(root).exists(path);
  } catch {
    return true;
  }
}

function projectKeysUnder(db: Db, root: string): string[] {
  const prefix = `${root}/`;
  const rows = db
    .prepare<{ project_key: string; path: string }>(
      `SELECT DISTINCT p.project_key AS project_key, c.path AS path
         FROM checkout c JOIN project p ON p.id = c.project_id
        ORDER BY p.project_key`,
    )
    .all();
  return [
    ...new Set(
      rows
        .filter((row) => row.path === root || row.path.startsWith(prefix))
        .map((row) => row.project_key),
    ),
  ];
}

export function syncRootDetailed(db: Db, rawRoot: string, options: RootSyncOptions = {}): RootSyncResult {
  const startedAt = Date.now();
  const root = resolve(rawRoot);
  const progress = options.onProgress ?? (() => undefined);
  const sink = options.sink;
  const result: RootSyncResult = {
    root,
    repos: 0,
    ok: 0,
    failed: 0,
    excluded: 0,
    excludedByReason: { noise: 0, symlink: 0, 'no-git': 0, 'depth-limit': 0, permission: 0, 'max-repos': 0 },
    excludedSample: [],
    excludedTruncated: false,
    truncated: options.maxRepos !== undefined,
    projectIds: [],
    projectKeys: [],
    scanned: 0,
    skipped: 0,
    sources: 0,
    activities: 0,
    gitCalls: 0,
    unlinked: 0,
    missing: 0,
    failures: [],
    durationMs: 0,
  };

  progress({ phase: 'root-start', root });
  let scannedRoot = false;

  try {
    if (!rootExists(root)) {
      result.error = 'Directory does not exist';
      setCollectStatus(db, 'root', root, 'failed', { error: result.error });
    } else {
      const discovery = discoverReposDetailed([root], {
        maxDepth: options.maxDepth,
        maxRepos: options.maxRepos,
      });
      const repos: RepoDir[] = discovery.repos;
      result.repos = repos.length;
      result.excluded = discovery.excluded.length;
      result.excludedByReason = discovery.excludedByReason;
      result.excludedSample = discovery.excluded.slice(0, 50);
      result.excludedTruncated = discovery.excludedTruncated;
      result.truncated = discovery.maxReposHit || options.maxRepos !== undefined;
      scannedRoot = true;

      const projectIds = new Set<number>();
      for (let index = 0; index < repos.length; index += 1) {
        const repo = repos[index];
        if (!repo) continue;
        progress({ phase: 'repo-start', root, repo: repo.path, index, total: repos.length });
        const report = syncRepo(db, repo.path, {
          root,
          sink,
          docs: options.docs,
          activities: options.activities,
          timeoutMs: options.timeoutMs,
          commitsSince: options.commitsSince,
          maxCommits: options.maxCommits,
          allBranches: options.allBranches,
          commitEvidenceLimit: options.commitEvidenceLimit,
          incremental: options.incremental,
        });
        result.gitCalls += report.gitCalls;
        if (report.ok) {
          result.ok += 1;
          if (report.projectId !== null) {
            projectIds.add(report.projectId);
          } else {
            result.unlinked += 1;
          }
          result.sources += report.docs + report.commits;
          result.activities += report.activities;
          if (report.skipped) result.skipped += 1;
          else result.scanned += 1;
        } else {
          result.failed += 1;
          result.failures.push({ target: repo.path, error: report.error ?? 'Collection failed' });
        }
        progress({
          phase: 'repo-done',
          root,
          repo: repo.path,
          index,
          total: repos.length,
          ok: report.ok,
          error: report.error,
        });
      }
      result.projectIds = [...projectIds];

      const rows = db.prepare<{ path: string }>('SELECT path FROM checkout').all();
      const gone = rows
        .map((row) => row.path)
        .filter((path) => path === root || path.startsWith(`${root}/`))
        .filter((path) => !pathExists(root, path));
      if (gone.length > 0) result.missing = markCheckoutsMissing(db, gone);

      result.projectKeys = projectKeysUnder(db, root);
      setCollectStatus(db, 'root', root, 'succeeded');
    }
  } catch (error) {
    result.error = errorMessage(error);
    try {
      setCollectStatus(db, 'root', root, 'failed', { error: result.error });
    } catch {
      // keep root error primary
    }
  } finally {
    if (scannedRoot) {
      stampIndexTimes(db, nowIso());
    }
    result.durationMs = Date.now() - startedAt;
    progress({ phase: 'root-done', root, ok: result.error === undefined, error: result.error });
  }

  return result;
}

export async function syncAll(db: Db, options: SyncOptions): Promise<SyncReport> {
  const startedAt = nowIso();
  const progress = options.onProgress ?? (() => undefined);
  const sink = options.sink;
  const rootReports: RootReport[] = [];
  const failures: SyncFailure[] = [];
  const projectIds = new Set<number>();
  const repoTotals = { ok: 0, failed: 0 };
  let sources = 0;
  let activities = 0;
  let missing = 0;
  let gitCalls = 0;
  let unlinked = 0;
  let scanned = 0;
  let skipped = 0;

  for (const rawRoot of options.roots) {
    const result = syncRootDetailed(db, rawRoot, { ...options, sink });
    gitCalls += result.gitCalls;
    sources += result.sources;
    activities += result.activities;
    missing += result.missing;
    unlinked += result.unlinked;
    scanned += result.scanned;
    skipped += result.skipped;
    repoTotals.ok += result.ok;
    repoTotals.failed += result.failed;
    for (const id of result.projectIds) projectIds.add(id);
    failures.push(...result.failures);
    if (result.error !== undefined) failures.push({ target: result.root, error: result.error });

    rootReports.push({
      root: result.root,
      repos: result.repos,
      ok: result.ok,
      failed: result.failed,
      ...(result.error === undefined ? {} : { error: result.error }),
      excluded: result.excluded,
      excludedByReason: result.excludedByReason,
      truncated: result.truncated,
      projectKeys: result.projectKeys,
      scanned: result.scanned,
      skipped: result.skipped,
      missing: result.missing,
      durationMs: result.durationMs,
    });
  }

  progress({ phase: 'done' });

  return {
    startedAt,
    finishedAt: nowIso(),
    roots: rootReports,
    projects: projectIds.size,
    checkouts: { ok: repoTotals.ok, failed: repoTotals.failed, missing, unlinked },
    sources,
    activities,
    scanned,
    skipped,
    gitCalls,
    commitWindow: resolveCommitWindow(options),
    failures,
  };
}

export function backfillSince(months: number = DEFAULT_BACKFILL_MONTHS): string {
  return monthsAgoIso(months);
}
