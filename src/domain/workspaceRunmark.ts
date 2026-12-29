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
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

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
  const cleanRel = relPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.split('/').includes('..')) return 'OUT_OF_ROOT';
  try {
    const canonicalRoot = realpathSync(resolve(root));
    const full = resolve(canonicalRoot, cleanRel);
    if (!full.startsWith(`${canonicalRoot}${sep}`) && full !== canonicalRoot) {
      return 'OUT_OF_ROOT';
    }
    if (!existsSync(full)) return 'DELETED';
    // Never follow symlinks (prevents escaping repo root via symlinked dirty files)
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) return 'SYMLINK';
    if (!lst.isFile()) return 'DIR';
    const canonicalFile = realpathSync(full);
    if (!canonicalFile.startsWith(`${canonicalRoot}${sep}`) && canonicalFile !== canonicalRoot) {
      return 'OUT_OF_ROOT';
    }
    if (lst.size > 5 * 1024 * 1024) return `LARGE:${lst.size}:${Math.trunc(lst.mtimeMs)}`;
    return createHash('sha256').update(readFileSync(canonicalFile)).digest('hex').slice(0, 24);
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
  archContractDigest?: string | null;
}): string {
  const archDigest = (input.archContractDigest ?? '').trim();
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
        ...(archDigest ? { archContractDigest: archDigest } : {}),
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

function captureWorkspaceRunmarkWithStatus(
  workspaceDir: string,
  options: { inputsFingerprint?: string | null; now?: string } = {},
): { runmark: WorkspaceRunmark; untrackedFiles: Set<string> } {
  const root = resolve(workspaceDir);
  const capturedAt = options.now ?? nowIso();
  const untrackedFiles = new Set<string>();
  if (!existsSync(root)) {
    return {
      runmark: {
        headSha: null,
        branch: null,
        dirtyFileHashes: {},
        inputsFingerprint: options.inputsFingerprint ?? null,
        codeFingerprint: computeCodeFingerprint(null, {}),
        capturedAt,
      },
      untrackedFiles,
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
      const isUntracked = rawLine.startsWith('?? ');
      let pathPart = rawLine.slice(3).trim();
      const arrowIdx = pathPart.indexOf(' -> ');
      if (arrowIdx >= 0) pathPart = pathPart.slice(arrowIdx + 4).trim();
      pathPart = pathPart.replace(/^"|"$/g, '');
      if (!pathPart) continue;
      dirtyFileHashes[pathPart] = hashFileOrMissing(root, pathPart);
      if (isUntracked) untrackedFiles.add(pathPart);
    }
  }

  return {
    runmark: {
      headSha,
      branch,
      dirtyFileHashes,
      inputsFingerprint: options.inputsFingerprint ?? null,
      codeFingerprint: computeCodeFingerprint(headSha, dirtyFileHashes),
      capturedAt,
    },
    untrackedFiles,
  };
}

export function captureWorkspaceRunmark(
  workspaceDir: string,
  options: { inputsFingerprint?: string | null; now?: string } = {},
): WorkspaceRunmark {
  return captureWorkspaceRunmarkWithStatus(workspaceDir, options).runmark;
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
  unattributableFiles: string[];
  allChangedFiles: string[];
}

export function diffWorkspaceRunmark(
  workspaceDir: string,
  preRunmark: WorkspaceRunmark | null,
  options: {
    inputsFingerprint?: string | null;
    earlyEditedFiles?: readonly string[];
    sessionStartHeadSha?: string | null;
    preExistingDirtyFiles?: readonly string[];
  } = {},
): WorkspaceRunmarkDiff {
  const root = resolve(workspaceDir);
  const { runmark: postRunmark, untrackedFiles: untrackedSet } =
    captureWorkspaceRunmarkWithStatus(root, options);
  const preDirty = preRunmark?.dirtyFileHashes ?? {};
  const normRel = (p: string): string => {
    const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
    let s = p.replace(/\\/g, '/').trim();
    if (normRoot && s.startsWith(`${normRoot}/`)) {
      s = s.slice(normRoot.length + 1);
    }
    return s.replace(/^\.\//, '');
  };
  // Only allow early-edit attribution when `sessionStartHeadSha` is explicitly recorded and still
  // matches `preRunmark.headSha` (otherwise we cannot prove the edit happened on the same baseline).
  const canClaimEarly =
    Boolean(options.earlyEditedFiles?.length) &&
    Boolean(options.sessionStartHeadSha) &&
    Boolean(preRunmark?.headSha) &&
    options.sessionStartHeadSha === preRunmark!.headSha;
  const earlyEditedSet = new Set(
    canClaimEarly ? (options.earlyEditedFiles ?? []).map(normRel).filter(Boolean) : [],
  );
  const hasExplicitPreDirtyList = options.preExistingDirtyFiles !== undefined;
  const preExistingDirtySet = new Set(
    (options.preExistingDirtyFiles ?? []).map(normRel).filter(Boolean),
  );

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

  const sessionDirtyFiles: string[] = [];
  const untrackedSessionFiles: string[] = [];
  const preDirtyViolations: string[] = [];
  const unattributableFiles: string[] = [];

  for (const [file, postHash] of Object.entries(postRunmark.dirtyFileHashes)) {
    const preHash = preDirty[file];
    if (preHash === undefined) {
      sessionDirtyFiles.push(file);
      if (untrackedSet.has(file)) untrackedSessionFiles.push(file);
    } else if (earlyEditedSet.has(file)) {
      // Early file_edit arrived before 5s-delayed preRunmark capture:
      // - When the caller provides an authoritative `preExistingDirtyFiles` list and the file was
      //   NOT pre-existing dirty (`preHash === postHash`), claim it cleanly.
      // - Otherwise (normal <50ms hook zero-disk-scan without pre-session `git status`), mark it
      //   `unattributable` so it is neither blamed as a `preDirtyViolation` nor silently claimed as
      //   clean session work / T+7d survival denominator.
      if (hasExplicitPreDirtyList && !preExistingDirtySet.has(file) && preHash === postHash) {
        sessionDirtyFiles.push(file);
        if (untrackedSet.has(file)) untrackedSessionFiles.push(file);
      } else {
        unattributableFiles.push(file);
        sessionDirtyFiles.push(file);
      }
    } else if (preHash !== postHash) {
      preDirtyViolations.push(file);
      sessionDirtyFiles.push(file);
    }
  }

  // Also check if a pre-dirty file was committed during the session
  for (const file of committedFilesSet) {
    if (preDirty[file] !== undefined) {
      if (earlyEditedSet.has(file)) {
        if (
          (!hasExplicitPreDirtyList || preExistingDirtySet.has(file)) &&
          !unattributableFiles.includes(file)
        ) {
          unattributableFiles.push(file);
        }
      } else if (!preDirtyViolations.includes(file)) {
        preDirtyViolations.push(file);
      }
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
    unattributableFiles: unattributableFiles.sort(),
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
    reasons.push('Item acceptance criteria, architecture contract, or trusted commands changed');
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

export interface ReadOnlyWorkspaceMutation {
  violated: boolean;
  headChanged: boolean;
  branchChanged: boolean;
  mutatedFiles: string[];
  summary: string;
}

/**
 * Compare pre- and post-stage `WorkspaceRunmark` snapshots for a read-only stage (`forensic` / `review`).
 * Detects any tracked/untracked file modification, addition, deletion, git commit (`HEAD` move), or
 * branch switch performed by a non-sandboxed runtime.
 */
export function detectReadOnlyWorkspaceMutation(
  before: WorkspaceRunmark,
  after: WorkspaceRunmark,
): ReadOnlyWorkspaceMutation {
  const headChanged = before.headSha !== after.headSha;
  const branchChanged = before.branch !== after.branch;
  const allPaths = new Set<string>([
    ...Object.keys(before.dirtyFileHashes),
    ...Object.keys(after.dirtyFileHashes),
  ]);
  const mutatedFiles: string[] = [];
  for (const file of allPaths) {
    if (before.dirtyFileHashes[file] !== after.dirtyFileHashes[file]) {
      mutatedFiles.push(file);
    }
  }
  mutatedFiles.sort();

  const violated =
    headChanged ||
    branchChanged ||
    mutatedFiles.length > 0 ||
    before.codeFingerprint !== after.codeFingerprint;

  const parts: string[] = [];
  if (headChanged) {
    parts.push(
      `HEAD ${(before.headSha ?? 'none').slice(0, 8)} -> ${(after.headSha ?? 'none').slice(0, 8)}`,
    );
  }
  if (branchChanged) {
    parts.push(`branch ${before.branch ?? 'detached'} -> ${after.branch ?? 'detached'}`);
  }
  if (mutatedFiles.length > 0) {
    const preview = mutatedFiles.slice(0, 6).join(', ');
    parts.push(
      `files(${mutatedFiles.length}): ${preview}${mutatedFiles.length > 6 ? ', ...' : ''}`,
    );
  }
  if (violated && parts.length === 0) {
    parts.push('workspace codeFingerprint changed');
  }

  return {
    violated,
    headChanged,
    branchChanged,
    mutatedFiles,
    summary: parts.join('; '),
  };
}
