import { dirname, join, resolve } from 'node:path';

import { parseRepoRef, redactRemoteUrl, redactText } from '../domain/projectKey.js';
import { gitReadOnly, type GitCall } from './git.js';
import { isInsideRoot, ReadOnlyGuard, sepSafe } from './guard.js';

export const NOISE_DIR_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  'build',
  'dist',
  'out',
  '.gradle',
  '.idea',
  'pods',
  'deriveddata',
  'target',
  'vendor',
  'vendors',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  'unpackage',
  'oh_modules',
  '.dart_tool',
  '.cxx',
  'intermediates',
  'coverage',
]);

const EXCLUDED_DETAIL_LIMIT = 2000;

export type DotGitKind = 'dir' | 'file';
export type RepoKind = 'clone' | 'worktree' | 'submodule' | 'folder';

export interface RepoDir {
  path: string;
  dotGitKind: DotGitKind;
}

export type ExcludeReason = 'noise' | 'symlink' | 'no-git' | 'depth-limit' | 'permission' | 'max-repos';

export interface ExcludedDir {
  path: string;
  reason: ExcludeReason;
  detail?: string;
}

export interface DiscoverStats {
  repos: RepoDir[];
  excluded: ExcludedDir[];
  excludedByReason: Record<ExcludeReason, number>;
  excludedTruncated: boolean;
  maxReposHit: boolean;
}

export const EXCLUDE_REASONS: readonly ExcludeReason[] = [
  'noise',
  'symlink',
  'no-git',
  'depth-limit',
  'permission',
  'max-repos',
];

export function emptyExcludeCounts(): Record<ExcludeReason, number> {
  return { noise: 0, symlink: 0, 'no-git': 0, 'depth-limit': 0, permission: 0, 'max-repos': 0 };
}

export interface DiscoverOptions {
  maxDepth?: number;
  maxRepos?: number;
  guard?: ReadOnlyGuard;
}

export interface BranchInfo {
  name: string;
  headSha: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
}

export interface CommitInfo {
  sha: string;
  committedAt: string;
  authorName: string;
  subject: string;
}

export interface RepoInspection {
  path: string;
  toplevelPath: string | null;
  gitDir: string | null;
  gitCommonDir: string | null;
  kind: RepoKind;
  projectKey: string | null;
  remoteUrl: string | null;
  branches: BranchInfo[];
  headSha: string | null;
  currentBranch: string | null;
  defaultBranch: string | null;
  commits: CommitInfo[];
  lastFetchAt: string | null;
  parentPath: string | null;
  gitError: string | null;
}

export interface InspectOptions {
  root: string;
  sink?: GitCall[];
  timeoutMs?: number;
  commitsSince?: string;
  maxCommits?: number;
  allBranches?: boolean;
  includeCommits?: boolean;
}

export interface CommitWindow {
  commitsSince: string | null;
  maxCommits: number;
  allBranches: boolean;
}

export interface DotGitInfo {
  kind: DotGitKind;
  hint: RepoKind;
}

function slashed(path: string): string {
  return sepSafe(resolve(path));
}

export function classifyGitDir(gitDir: string | null, insideWorkTree: boolean): RepoKind {
  if (!gitDir || !insideWorkTree) return 'folder';
  const normalized = slashed(gitDir);
  const worktreeAt = normalized.lastIndexOf('/worktrees/');
  const modulesAt = normalized.lastIndexOf('/modules/');
  if (worktreeAt > modulesAt && worktreeAt >= 0) return 'worktree';
  if (modulesAt >= 0) return 'submodule';
  return 'clone';
}

export function detectDotGit(dir: string, guard?: ReadOnlyGuard): DotGitInfo | null {
  const abs = resolve(dir);
  const gate = guard ?? new ReadOnlyGuard(abs);
  const dotGit = join(abs, '.git');
  let stat: ReturnType<ReadOnlyGuard['stat']>;
  try {
    stat = gate.stat(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return { kind: 'dir', hint: 'clone' };
  if (!stat.isFile()) return { kind: 'file', hint: 'folder' };
  let content = '';
  try {
    content = gate.readText(dotGit);
  } catch {
    return { kind: 'file', hint: 'clone' };
  }
  const match = /^gitdir:\s*(.+)$/m.exec(content);
  if (!match?.[1]) return { kind: 'file', hint: 'clone' };
  const target = slashed(resolve(abs, match[1].trim()));
  if (target.includes('/worktrees/')) return { kind: 'file', hint: 'worktree' };
  if (target.includes('/modules/')) return { kind: 'file', hint: 'submodule' };
  return { kind: 'file', hint: 'clone' };
}

function dirGuard(root: string, guard?: ReadOnlyGuard): ReadOnlyGuard {
  if (guard && isInsideRoot(guard.root, root)) return guard;
  return new ReadOnlyGuard(root);
}

export function discoverReposDetailed(roots: string[], options: DiscoverOptions = {}): DiscoverStats {
  const maxDepth = options.maxDepth ?? 4;
  const maxRepos = options.maxRepos ?? 500;
  const repos: RepoDir[] = [];
  const seen = new Set<string>();
  const excluded: ExcludedDir[] = [];
  const counts = emptyExcludeCounts();
  let excludedTruncated = false;
  let maxReposHit = false;

  const record = (path: string, reason: ExcludeReason, detail?: string): void => {
    counts[reason] += 1;
    if (excluded.length < EXCLUDED_DETAIL_LIMIT) {
      excluded.push(detail === undefined ? { path, reason } : { path, reason, detail });
    } else {
      excludedTruncated = true;
    }
  };

  for (const rawRoot of roots) {
    const root = resolve(rawRoot);
    let guard: ReadOnlyGuard;
    try {
      guard = dirGuard(root, options.guard);
      if (!guard.exists(root)) continue;
    } catch {
      continue;
    }

    const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
    while (stack.length > 0 && repos.length < maxRepos) {
      const current = stack.pop();
      if (!current) break;

      const info = detectDotGit(current.dir, guard);
      if (info) {
        if (!seen.has(current.dir)) {
          seen.add(current.dir);
          repos.push({ path: current.dir, dotGitKind: info.kind });
        }
        continue;
      }

      if (current.depth >= maxDepth) {
        record(current.dir, 'depth-limit');
        continue;
      }

      let entries: ReturnType<ReadOnlyGuard['readdir']>;
      try {
        entries = guard.readdir(current.dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? 'EACCES';
        record(current.dir, 'permission', code);
        continue;
      }

      let childDirs = 0;
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          const linkPath = join(current.dir, entry.name);
          try {
            if (guard.stat(linkPath).isDirectory()) childDirs += 1;
            record(linkPath, 'symlink');
          } catch {
            record(linkPath, 'symlink', 'dangling');
          }
          continue;
        }
        if (!entry.isDirectory()) continue;
        childDirs += 1;
        if (NOISE_DIR_NAMES.has(entry.name.toLowerCase())) {
          record(join(current.dir, entry.name), 'noise');
          continue;
        }
        if (entry.name.startsWith('.git')) {
          record(join(current.dir, entry.name), 'noise', 'git-internal');
          continue;
        }
        stack.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
      }
      if (childDirs === 0) record(current.dir, 'no-git');
    }

    if (repos.length >= maxRepos) {
      maxReposHit = true;
      break;
    }
  }

  if (maxReposHit) {
    record(roots.length > 0 ? resolve(roots[0] ?? '') : '', 'max-repos', `limit ${maxRepos}`);
  }

  return {
    repos: repos.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    excluded,
    excludedByReason: counts,
    excludedTruncated,
    maxReposHit,
  };
}

export function discoverRepos(roots: string[], options: DiscoverOptions = {}): RepoDir[] {
  return discoverReposDetailed(roots, options).repos;
}

export function parseUpstreamTrack(track: string | undefined): { ahead: number | null; behind: number | null } {
  const text = (track ?? '').trim();
  if (text === '') return { ahead: null, behind: null };
  const ahead = /ahead (\d+)/.exec(text);
  const behind = /behind (\d+)/.exec(text);
  if (!ahead && !behind) return { ahead: null, behind: null };
  return {
    ahead: ahead ? Number.parseInt(ahead[1] ?? '0', 10) : 0,
    behind: behind ? Number.parseInt(behind[1] ?? '0', 10) : 0,
  };
}

export function parseRemotes(stdout: string): { name: string; url: string }[] {
  const order: string[] = [];
  const urls = new Map<string, string>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const match = /^(\S+)\t(.+?) \((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (!match) continue;
    const [, name, url, direction] = match;
    if (!name || !url || direction !== 'fetch') continue;
    if (!urls.has(name)) order.push(name);
    urls.set(name, url);
  }
  return order.map((name) => ({ name, url: urls.get(name) ?? '' }));
}

function parseBranches(stdout: string): BranchInfo[] {
  const branches: BranchInfo[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') continue;
    const parts = line.split('\t');
    const name = parts[0];
    if (!name) continue;
    const sha = parts[1];
    const upstream = parts[2];
    const track = parseUpstreamTrack(parts[3]);
    branches.push({
      name,
      headSha: sha && sha !== '' ? sha : null,
      upstream: upstream && upstream !== '' ? upstream : null,
      ahead: track.ahead,
      behind: track.behind,
    });
  }
  return branches;
}

function parseCommits(stdout: string): CommitInfo[] {
  const commits: CommitInfo[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') continue;
    const parts = line.split('\t');
    const sha = parts[0];
    if (!sha) continue;
    commits.push({
      sha,
      committedAt: parts[1] ?? '',
      authorName: redactText(parts[2] ?? ''),
      subject: redactText(parts.slice(3).join('\t')),
    });
  }
  return commits;
}

export const DEFAULT_COMMIT_LIMIT = 30;
export const FULL_COMMIT_LIMIT = 2000;

export function resolveCommitWindow(options: {
  commitsSince?: string;
  maxCommits?: number;
  allBranches?: boolean;
}): CommitWindow {
  const since = options.commitsSince?.trim() ? options.commitsSince.trim() : null;
  const limit = options.maxCommits ?? (since ? FULL_COMMIT_LIMIT : DEFAULT_COMMIT_LIMIT);
  return {
    commitsSince: since,
    maxCommits: Math.max(1, Math.trunc(limit)),
    allBranches: options.allBranches === true,
  };
}

export function commitLogArgs(window: CommitWindow): string[] {
  const args = ['log'];
  if (window.allBranches) args.push('--branches');
  if (window.commitsSince) args.push(`--since=${window.commitsSince}`);
  args.push('-n', String(window.maxCommits), '--date=iso-strict', '--format=%H%x09%cI%x09%an%x09%s');
  return args;
}

export function monthsAgoIso(months: number, from: Date = new Date()): string {
  const date = new Date(from.getTime());
  date.setMonth(date.getMonth() - months);
  return date.toISOString().slice(0, 10);
}

function readMetaMtime(dir: string | null, name: string): string | null {
  if (!dir) return null;
  try {
    const gate = new ReadOnlyGuard(dir);
    const stat = gate.stat(name);
    return new Date(stat.mtimeMs).toISOString();
  } catch {
    return null;
  }
}

function parentPathOf(kind: RepoKind, gitDir: string | null, gitCommonDir: string | null): string | null {
  if (kind === 'worktree' && gitCommonDir) {
    const common = resolve(gitCommonDir);
    return dirname(common) === common ? null : dirname(common);
  }
  if (kind === 'submodule' && gitDir) {
    const normalized = slashed(gitDir);
    const marker = '/.git/modules/';
    const at = normalized.lastIndexOf(marker);
    if (at > 0) return normalized.slice(0, at);
  }
  return null;
}

export function inspectRepo(path: string, options: InspectOptions): RepoInspection {
  const repoPath = resolve(path);
  const sink = options.sink;
  const insideDeclaredRoot = isInsideRoot(options.root, repoPath);
  const guardRoot = insideDeclaredRoot ? resolve(options.root) : repoPath;
  const guard = new ReadOnlyGuard(guardRoot);
  const gitOptions = { root: guardRoot, sink, timeoutMs: options.timeoutMs ?? 20_000 };

  const call = (args: string[]): GitCall => {
    try {
      return gitReadOnly(repoPath, args, gitOptions);
    } catch (error) {
      const record: GitCall = {
        args,
        cwd: repoPath,
        ok: false,
        code: null,
        stdout: '',
        stderr: (error as Error).message,
        durationMs: 0,
        at: new Date().toISOString(),
      };
      sink?.push(record);
      return record;
    }
  };

  const base: RepoInspection = {
    path: repoPath,
    toplevelPath: null,
    gitDir: null,
    gitCommonDir: null,
    kind: 'folder',
    projectKey: null,
    remoteUrl: null,
    branches: [],
    headSha: null,
    currentBranch: null,
    defaultBranch: null,
    commits: [],
    lastFetchAt: null,
    parentPath: null,
    gitError: null,
  };

  const gitDirCall = call(['rev-parse', '--absolute-git-dir']);
  const gitDirRaw = gitDirCall.ok ? gitDirCall.stdout.trim() : '';
  if (gitDirRaw === '') {
    const dotGit = detectDotGit(repoPath, guard);
    if (dotGit) {
      const detail = redactText(gitDirCall.stderr.trim()).slice(0, 300);
      return { ...base, gitError: detail === '' ? 'Git metadata unreadable' : detail };
    }
    return base;
  }

  const gitDir = resolve(gitDirRaw);
  const commonCall = call(['rev-parse', '--git-common-dir']);
  const commonRaw = commonCall.ok ? commonCall.stdout.trim() : '';
  const gitCommonDir = commonRaw === '' ? gitDir : resolve(repoPath, commonRaw);

  const topCall = call(['rev-parse', '--show-toplevel']);
  const topRaw = topCall.ok ? topCall.stdout.trim() : '';
  const toplevelPath = topRaw === '' ? null : resolve(topRaw);

  const workTreeCall = call(['rev-parse', '--is-inside-work-tree', '--show-cdup']);
  const insideWorkTree = workTreeCall.ok && workTreeCall.stdout.split('\n')[0]?.trim() === 'true';

  let kind = classifyGitDir(gitDir, insideWorkTree);
  if (kind !== 'folder' && toplevelPath) {
    try {
      if (guard.realpath(repoPath) !== guard.realpath(toplevelPath)) kind = 'folder';
    } catch {
      if (resolve(repoPath) !== resolve(toplevelPath)) kind = 'folder';
    }
  }

  const inspection: RepoInspection = {
    ...base,
    toplevelPath,
    gitDir,
    gitCommonDir,
    kind,
    parentPath: parentPathOf(kind, gitDir, gitCommonDir),
  };

  if (kind === 'folder') return inspection;

  const remoteCall = call(['remote', '-v']);
  const remotes = remoteCall.ok ? parseRemotes(remoteCall.stdout) : [];
  let remoteRaw: string | null = null;
  if (remotes.length > 0) {
    const preferred = remotes.find((r) => r.name === 'origin') ?? remotes[0];
    remoteRaw = preferred && preferred.url !== '' ? preferred.url : null;
  } else {
    const single = call(['remote', 'get-url', 'origin']);
    const value = single.ok ? single.stdout.trim() : '';
    remoteRaw = value === '' ? null : value;
  }
  if (remoteRaw !== null) {
    const remoteUrl = redactRemoteUrl(remoteRaw);
    inspection.remoteUrl = remoteUrl;
    inspection.projectKey = parseRepoRef(remoteUrl)?.projectKey ?? null;
  }

  const refCall = call([
    'for-each-ref',
    '--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(upstream:track)',
    'refs/heads',
  ]);
  if (refCall.ok) inspection.branches = parseBranches(refCall.stdout);

  const symbolicCall = call(['symbolic-ref', '--short', 'HEAD']);
  const symbolic = symbolicCall.ok ? symbolicCall.stdout.trim() : '';
  inspection.currentBranch = symbolic === '' ? null : symbolic;

  const headCall = call(['rev-parse', '--verify', 'HEAD']);
  const head = headCall.ok ? headCall.stdout.trim() : '';
  inspection.headSha = head === '' ? null : head;

  const originHeadCall = call(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const originHead = originHeadCall.ok ? originHeadCall.stdout.trim() : '';
  if (originHead !== '') {
    inspection.defaultBranch = originHead.replace(/^[^/]+\//, '');
  } else if (inspection.branches.some((b) => b.name === 'main')) {
    inspection.defaultBranch = 'main';
  } else if (inspection.branches.some((b) => b.name === 'master')) {
    inspection.defaultBranch = 'master';
  } else {
    inspection.defaultBranch = null;
  }

  if (options.includeCommits !== false) {
    const logCall = call(commitLogArgs(resolveCommitWindow(options)));
    if (logCall.ok) inspection.commits = parseCommits(logCall.stdout);
  }

  inspection.lastFetchAt =
    readMetaMtime(gitCommonDir, 'FETCH_HEAD') ?? readMetaMtime(gitDir, 'FETCH_HEAD');

  return inspection;
}
