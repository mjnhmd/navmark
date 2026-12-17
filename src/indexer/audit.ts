import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import type { GitCall } from './git.js';
import { installWriteAudit, isInsideRoot, ReadOnlyViolation } from './guard.js';

/**
 * Before/after workspace & `.git` metadata snapshot diffing to cryptographically verify zero writes.
 */

export interface FileFingerprint {
  path: string;
  kind: 'file' | 'symlink' | 'dir';
  size: number;
  mtimeMs: number;
  digest?: string;
}

export interface Snapshot {
  root: string;
  at: string;
  files: Map<string, FileFingerprint>;
  gitMeta: Map<string, FileFingerprint>;
  gitDir: string | null;
  fileCount: number;
  truncated: boolean;
  errors: string[];
}

export interface SnapshotOptions {
  maxEntries?: number;
  digestLimitBytes?: number;
}

const GIT_TOP_FILES = [
  'HEAD',
  'index',
  'packed-refs',
  'config',
  'FETCH_HEAD',
  'ORIG_HEAD',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'COMMIT_EDITMSG',
  'shallow',
  'description',
];

const GIT_RECURSIVE_DIRS = [
  'refs',
  'logs',
  'worktrees',
  'modules',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
];

function sha256File(path: string): string {
  return createHash('sha256').update(fs.readFileSync(path)).digest('hex');
}

function fingerprint(path: string, rel: string, digestLimitBytes: number): FileFingerprint | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(path);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) {
    let target = '';
    try {
      target = fs.readlinkSync(path);
    } catch {
      target = '';
    }
    return {
      path: rel,
      kind: 'symlink',
      size: target.length,
      mtimeMs: Math.floor(stat.mtimeMs),
      digest: createHash('sha256').update(target).digest('hex'),
    };
  }
  if (stat.isDirectory()) {
    return { path: rel, kind: 'dir', size: 0, mtimeMs: Math.floor(stat.mtimeMs) };
  }
  const entry: FileFingerprint = {
    path: rel,
    kind: 'file',
    size: stat.size,
    mtimeMs: Math.floor(stat.mtimeMs),
  };
  if (stat.size <= digestLimitBytes) {
    try {
      entry.digest = sha256File(path);
    } catch {
      delete entry.digest;
    }
  }
  return entry;
}

function resolveGitDir(root: string): string | null {
  const dotGit = join(root, '.git');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return dotGit;
  if (stat.isFile()) {
    try {
      const content = fs.readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) return resolve(root, match[1].trim());
    } catch {
      return null;
    }
  }
  return null;
}

function walk(
  root: string,
  maxEntries: number,
  digestLimitBytes: number,
  errors: string[],
): { files: Map<string, FileFingerprint>; truncated: boolean } {
  const files = new Map<string, FileFingerprint>();
  const stack: string[] = [root];
  let truncated = false;

  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      errors.push(`${dir}: ${(error as Error).message}`);
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (entry.isDirectory()) {
        files.set(rel, {
          path: rel,
          kind: 'dir',
          size: 0,
          mtimeMs: Math.floor(fs.lstatSync(full).mtimeMs),
        });
        stack.push(full);
      } else {
        const print = fingerprint(full, rel, digestLimitBytes);
        if (print) files.set(rel, print);
      }
      if (files.size >= maxEntries) {
        truncated = true;
        return { files, truncated };
      }
    }
  }
  return { files, truncated };
}

function snapshotGitMeta(
  gitDir: string,
  digestLimitBytes: number,
  errors: string[],
): Map<string, FileFingerprint> {
  const meta = new Map<string, FileFingerprint>();
  for (const name of GIT_TOP_FILES) {
    const print = fingerprint(join(gitDir, name), name, digestLimitBytes);
    if (print) meta.set(name, print);
  }
  for (const dirName of GIT_RECURSIVE_DIRS) {
    const base = join(gitDir, dirName);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(base);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const stack: string[] = [base];
    while (stack.length > 0) {
      const dir = stack.pop();
      if (dir === undefined) break;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        errors.push(`${dir}: ${(error as Error).message}`);
        continue;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        const rel = relative(gitDir, full).split(sep).join('/');
        if (entry.isDirectory()) {
          meta.set(rel, { path: rel, kind: 'dir', size: 0, mtimeMs: Math.floor(fs.lstatSync(full).mtimeMs) });
          stack.push(full);
        } else {
          const print = fingerprint(full, rel, digestLimitBytes);
          if (print) meta.set(rel, print);
        }
      }
    }
  }
  return meta;
}

export function snapshotTree(root: string, options: SnapshotOptions = {}): Snapshot {
  const absRoot = resolve(root);
  const maxEntries = options.maxEntries ?? 200_000;
  const digestLimitBytes = options.digestLimitBytes ?? 8 * 1024 * 1024;
  const errors: string[] = [];
  const gitDir = resolveGitDir(absRoot);
  const { files, truncated } = walk(absRoot, maxEntries, digestLimitBytes, errors);
  const gitMeta = gitDir ? snapshotGitMeta(gitDir, digestLimitBytes, errors) : new Map<string, FileFingerprint>();
  if (gitDir) {
    const print = fingerprint(join(absRoot, '.git'), '.git', digestLimitBytes);
    if (print) gitMeta.set('.gitfile', print);
  }
  return {
    root: absRoot,
    at: new Date().toISOString(),
    files,
    gitMeta,
    gitDir,
    fileCount: files.size,
    truncated,
    errors,
  };
}

export interface SnapshotDiff {
  root: string;
  added: string[];
  removed: string[];
  changed: string[];
  gitMetaAdded: string[];
  gitMetaRemoved: string[];
  gitMetaChanged: string[];
  truncated: boolean;
  errors: string[];
}

function diffMaps(
  before: Map<string, FileFingerprint>,
  after: Map<string, FileFingerprint>,
): { added: string[]; removed: string[]; changed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [key, next] of after) {
    const prev = before.get(key);
    if (!prev) {
      added.push(key);
      continue;
    }
    if (prev.size !== next.size || prev.mtimeMs !== next.mtimeMs || prev.digest !== next.digest) {
      changed.push(key);
    }
  }
  for (const key of before.keys()) {
    if (!after.has(key)) removed.push(key);
  }
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

export function compareSnapshots(before: Snapshot, after: Snapshot): SnapshotDiff {
  if (before.root !== after.root) {
    throw new ReadOnlyViolation('Snapshot roots do not match', { before: before.root, after: after.root });
  }
  const worktree = diffMaps(before.files, after.files);
  const gitMeta = diffMaps(before.gitMeta, after.gitMeta);
  return {
    root: before.root,
    added: worktree.added,
    removed: worktree.removed,
    changed: worktree.changed,
    gitMetaAdded: gitMeta.added,
    gitMetaRemoved: gitMeta.removed,
    gitMetaChanged: gitMeta.changed,
    truncated: before.truncated || after.truncated,
    errors: [...before.errors, ...after.errors],
  };
}

export function isEmptyDiff(diff: SnapshotDiff): boolean {
  return (
    diff.added.length === 0 &&
    diff.removed.length === 0 &&
    diff.changed.length === 0 &&
    diff.gitMetaAdded.length === 0 &&
    diff.gitMetaRemoved.length === 0 &&
    diff.gitMetaChanged.length === 0
  );
}

export function describeDiff(diff: SnapshotDiff, sample = 5): string {
  const parts: string[] = [];
  const push = (label: string, list: string[]): void => {
    if (list.length === 0) return;
    const head = list.slice(0, sample).join(', ');
    parts.push(`${label}: ${list.length} (${head}${list.length > sample ? ' ...' : ''})`);
  };
  push('added', diff.added);
  push('removed', diff.removed);
  push('changed', diff.changed);
  push('git-meta-added', diff.gitMetaAdded);
  push('git-meta-removed', diff.gitMetaRemoved);
  push('git-meta-changed', diff.gitMetaChanged);
  return parts.length > 0 ? parts.join('; ') : 'clean';
}

export function assertNoWrites(diff: SnapshotDiff, context = 'managed directory'): void {
  if (isEmptyDiff(diff)) return;
  throw new ReadOnlyViolation(`${context} was modified: ${describeDiff(diff)}`, { diff });
}

export interface AuditedRun<T> {
  result: T;
  diff: SnapshotDiff;
  gitCalls: GitCall[];
  writeAttempts: { op: string; path: string; at: string }[];
  ok: boolean;
}

export async function runAudited<T>(
  roots: string[],
  fn: (sink: GitCall[]) => Promise<T>,
  options: SnapshotOptions = {},
): Promise<AuditedRun<T>> {
  const targets = roots.map((root) => resolve(root));
  const before = targets.map((root) => snapshotTree(root, options));
  const audit = installWriteAudit(targets);
  const sink: GitCall[] = [];
  try {
    const result = await fn(sink);
    const after = targets.map((root) => snapshotTree(root, options));
    const diffs = before.map((snap, index) => compareSnapshots(snap, after[index] as Snapshot));
    const merged = diffs.reduce<SnapshotDiff>(
      (acc, diff) => ({
        root: acc.root,
        added: [...acc.added, ...diff.added],
        removed: [...acc.removed, ...diff.removed],
        changed: [...acc.changed, ...diff.changed],
        gitMetaAdded: [...acc.gitMetaAdded, ...diff.gitMetaAdded],
        gitMetaRemoved: [...acc.gitMetaRemoved, ...diff.gitMetaRemoved],
        gitMetaChanged: [...acc.gitMetaChanged, ...diff.gitMetaChanged],
        truncated: acc.truncated || diff.truncated,
        errors: [...acc.errors, ...diff.errors],
      }),
      {
        root: targets.join(','),
        added: [],
        removed: [],
        changed: [],
        gitMetaAdded: [],
        gitMetaRemoved: [],
        gitMetaChanged: [],
        truncated: false,
        errors: [],
      },
    );
    return {
      result,
      diff: merged,
      gitCalls: sink,
      writeAttempts: audit.attempts,
      ok: isEmptyDiff(merged) && audit.attempts.length === 0,
    };
  } finally {
    audit.restore();
  }
}

export function verifyReadOnlyAfter<T>(
  root: string,
  fn: () => T,
  options: SnapshotOptions = {},
): { result: T; diff: SnapshotDiff; ok: boolean } {
  const before = snapshotTree(root, options);
  const result = fn();
  const after = snapshotTree(root, options);
  const diff = compareSnapshots(before, after);
  return { result, diff, ok: isEmptyDiff(diff) };
}

export { isInsideRoot };
