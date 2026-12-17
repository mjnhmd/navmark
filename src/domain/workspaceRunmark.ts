/**
 * Deterministic workspace state fingerprinting (`WorkspaceRunmark`).
 *
 * Captures `headSha`, `branch`, per-dirty-file SHA-256 hashes, `codeFingerprint`, and
 * `inputsFingerprint` before and after agent runs to power:
 * 1. Anti-hallucination post-test edit invalidation (`codeFingerprint` drift -> `result = 'stale'`).
 * 2. Safe 3-mode session rollback without ever clobbering pre-existing user dirty files!
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { nowIso } from './ids.js';
import type {
  RunmarkStalenessExplanation,
  TrustedCommandSpec,
  WorkspaceRunmark,
} from './types.js';

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
  };
}

function hashFileOrMissing(root: string, relPath: string): string {
  const full = resolve(root, relPath);
  if (!full.startsWith(root) || !existsSync(full)) return 'DELETED';
  try {
    const st = statSync(full);
    if (!st.isFile()) return 'DIR';
    if (st.size > 5 * 1024 * 1024) return `LARGE:${st.size}:${Math.trunc(st.mtimeMs)}`;
    return createHash('sha256').update(readFileSync(full)).digest('hex').slice(0, 24);
  } catch {
    return 'UNREADABLE';
  }
}

export function computeCodeFingerprint(
  headSha: string | null,
  dirtyFileHashes: Record<string, string>,
): string {
  const sortedDirty = Object.keys(dirtyFileHashes)
    .sort()
    .map((k) => `${k}:${dirtyFileHashes[k]}`);
  return createHash('sha256')
    .update(JSON.stringify({ head: headSha ?? 'NO_HEAD', dirty: sortedDirty }))
    .digest('hex')
    .slice(0, 24);
}

export function computeInputsFingerprint(input: {
  title?: string | null;
  description?: string | null;
  acceptance?: string | null;
  reproductionSteps?: string | null;
  trackerKey?: string | null;
  trackerState?: string | null;
  trustedCommands?: readonly TrustedCommandSpec[];
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        title: (input.title ?? '').trim(),
        description: (input.description ?? '').trim(),
        acceptance: (input.acceptance ?? '').trim(),
        reproductionSteps: (input.reproductionSteps ?? '').trim(),
        trackerKey: (input.trackerKey ?? '').trim(),
        trackerState: (input.trackerState ?? '').trim(),
        trustedCommands: (input.trustedCommands ?? []).map((c) => ({
          kind: c.kind,
          executable: c.executable,
          args: c.args,
          cwdRel: c.cwdRel ?? null,
        })),
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

export function captureWorkspaceRunmark(
  workspaceDir: string,
  options: { inputsFingerprint?: string | null; now?: string } = {},
): WorkspaceRunmark {
  const root = resolve(workspaceDir);
  const capturedAt = options.now ?? nowIso();
  if (!existsSync(root)) {
    return {
      headSha: null,
      branch: null,
      dirtyFileHashes: {},
      inputsFingerprint: options.inputsFingerprint ?? null,
      codeFingerprint: computeCodeFingerprint(null, {}),
      capturedAt,
    };
  }

  const headRes = runGit(root, ['rev-parse', '--verify', 'HEAD']);
  const headSha = headRes.ok ? headRes.stdout.trim() || null : null;
  const branchRes = runGit(root, ['symbolic-ref', '--short', 'HEAD']);
  const branch = branchRes.ok ? branchRes.stdout.trim() || null : null;

  const statusRes = runGit(root, ['status', '--porcelain=v1', '-uall']);
  const dirtyFileHashes: Record<string, string> = {};
  if (statusRes.ok) {
    for (const rawLine of statusRes.stdout.split('\n')) {
      if (rawLine.length < 4) continue;
      let pathPart = rawLine.slice(3).trim();
      const arrowIdx = pathPart.indexOf(' -> ');
      if (arrowIdx >= 0) pathPart = pathPart.slice(arrowIdx + 4).trim();
      pathPart = pathPart.replace(/^"|"$/g, '');
      if (!pathPart) continue;
      dirtyFileHashes[pathPart] = hashFileOrMissing(root, pathPart);
    }
  }

  return {
    headSha,
    branch,
    dirtyFileHashes,
    inputsFingerprint: options.inputsFingerprint ?? null,
    codeFingerprint: computeCodeFingerprint(headSha, dirtyFileHashes),
    capturedAt,
  };
}

export function parseStoredRunmark(raw: string | null | undefined): WorkspaceRunmark | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const headSha = typeof obj.headSha === 'string' ? obj.headSha : null;
    const branch = typeof obj.branch === 'string' ? obj.branch : null;
    const dirtyRaw =
      obj.dirtyFileHashes && typeof obj.dirtyFileHashes === 'object' && !Array.isArray(obj.dirtyFileHashes)
        ? (obj.dirtyFileHashes as Record<string, unknown>)
        : {};
    const dirtyFileHashes: Record<string, string> = {};
    for (const [k, v] of Object.entries(dirtyRaw)) {
      if (typeof v === 'string') dirtyFileHashes[k] = v;
    }
    const codeFingerprint =
      typeof obj.codeFingerprint === 'string'
        ? obj.codeFingerprint
        : computeCodeFingerprint(headSha, dirtyFileHashes);
    return {
      headSha,
      branch,
      dirtyFileHashes,
      inputsFingerprint: typeof obj.inputsFingerprint === 'string' ? obj.inputsFingerprint : null,
      codeFingerprint,
      capturedAt: typeof obj.capturedAt === 'string' ? obj.capturedAt : nowIso(),
    };
  } catch {
    return null;
  }
}

export interface WorkspaceRunmarkDiff {
  postRunmark: WorkspaceRunmark;
  commitShas: string[];
  committedFiles: string[];
  sessionDirtyFiles: string[];
  untrackedSessionFiles: string[];
  preDirtyViolations: string[];
  allChangedFiles: string[];
}

export function diffWorkspaceRunmark(
  workspaceDir: string,
  preRunmark: WorkspaceRunmark | null,
  options: { inputsFingerprint?: string | null } = {},
): WorkspaceRunmarkDiff {
  const root = resolve(workspaceDir);
  const postRunmark = captureWorkspaceRunmark(root, options);
  const preDirty = preRunmark?.dirtyFileHashes ?? {};

  const commitShas: string[] = [];
  const committedFilesSet = new Set<string>();

  if (
    preRunmark?.headSha &&
    postRunmark.headSha &&
    preRunmark.headSha !== postRunmark.headSha &&
    existsSync(root)
  ) {
    const logRes = runGit(root, [
      'log',
      '--reverse',
      '--format=%H',
      `${preRunmark.headSha}..${postRunmark.headSha}`,
    ]);
    if (logRes.ok) {
      for (const sha of logRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
        commitShas.push(sha);
      }
    }
    const diffFilesRes = runGit(root, [
      'diff',
      '--name-only',
      preRunmark.headSha,
      postRunmark.headSha,
    ]);
    if (diffFilesRes.ok) {
      for (const f of diffFilesRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
        committedFilesSet.add(f);
      }
    }
  }

  const untrackedSet = new Set<string>();
  if (existsSync(root)) {
    const statusRes = runGit(root, ['status', '--porcelain=v1', '-uall']);
    if (statusRes.ok) {
      for (const line of statusRes.stdout.split('\n')) {
        if (line.startsWith('?? ')) {
          const p = line.slice(3).trim().replace(/^"|"$/g, '');
          if (p) untrackedSet.add(p);
        }
      }
    }
  }

  const sessionDirtyFiles: string[] = [];
  const untrackedSessionFiles: string[] = [];
  const preDirtyViolations: string[] = [];

  for (const [file, postHash] of Object.entries(postRunmark.dirtyFileHashes)) {
    const preHash = preDirty[file];
    if (preHash === undefined) {
      sessionDirtyFiles.push(file);
      if (untrackedSet.has(file)) untrackedSessionFiles.push(file);
    } else if (preHash !== postHash) {
      preDirtyViolations.push(file);
      sessionDirtyFiles.push(file);
    }
  }

  // Also check if a pre-dirty file was committed during the session
  for (const file of committedFilesSet) {
    if (preDirty[file] !== undefined && !preDirtyViolations.includes(file)) {
      preDirtyViolations.push(file);
    }
  }

  const allChangedFiles = [
    ...new Set([...committedFilesSet, ...sessionDirtyFiles]),
  ].sort();

  return {
    postRunmark,
    commitShas,
    committedFiles: [...committedFilesSet].sort(),
    sessionDirtyFiles: sessionDirtyFiles.sort(),
    untrackedSessionFiles: untrackedSessionFiles.sort(),
    preDirtyViolations: preDirtyViolations.sort(),
    allChangedFiles,
  };
}

export function explainRunmarkStaleness(
  recorded: WorkspaceRunmark | null,
  current: WorkspaceRunmark,
): RunmarkStalenessExplanation {
  if (!recorded) {
    return {
      status: 'incomplete',
      whyStale: 'No workspace runmark was recorded',
    };
  }
  const reasons: string[] = [];
  if (recorded.headSha !== current.headSha) {
    reasons.push(
      `HEAD moved (${(recorded.headSha ?? 'none').slice(0, 8)} -> ${(current.headSha ?? 'none').slice(0, 8)})`,
    );
  }
  if (recorded.codeFingerprint !== current.codeFingerprint) {
    reasons.push('Working tree file hashes changed');
  }
  if (
    recorded.inputsFingerprint &&
    current.inputsFingerprint &&
    recorded.inputsFingerprint !== current.inputsFingerprint
  ) {
    reasons.push('Item acceptance criteria or trusted commands changed');
  }
  if (reasons.length === 0) {
    return { status: 'fresh', whyStale: null, changedReasons: [] };
  }
  return {
    status: 'stale',
    whyStale: reasons.join('; '),
    changedReasons: reasons,
  };
}
