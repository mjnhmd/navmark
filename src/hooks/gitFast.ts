/**
 * Zero-subprocess upward Git workspace & linked `git worktree` resolver (`<0.4ms`).
 *
 * Pure `node:fs` + `node:path` only — safe to bundle into `dist/hook-entry.mjs`.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export interface FastGitWorkspaceInfo {
  /** Current checkout or worktree root directory (canonicalized). */
  checkoutRoot: string;
  /** Canonical main repository root (resolved across `.git` file `commondir` for linked worktrees). */
  mainRepoRoot: string;
  /** Non-symlinked `resolve()` main repo root for secondary cache hash matching. */
  logicalMainRepoRoot: string;
  /** Effective gitdir for this checkout/worktree (contains `HEAD`). */
  gitDir: string;
  /** Shared git common dir (`<mainRepo>/.git`). */
  gitCommonDir: string;
  /** Current branch name, or `null` when detached HEAD. */
  branch: string | null;
  /** Detached HEAD 40-hex SHA if detached, or resolved ref SHA if readable. */
  headSha: string | null;
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function resolveRefShaFast(gitDir: string, commonDir: string, refPath: string): string | null {
  for (const base of [gitDir, commonDir]) {
    const loose = join(base, refPath);
    if (existsSync(loose)) {
      try {
        const val = readFileSync(loose, 'utf8').trim();
        if (/^[0-9a-f]{40}$/i.test(val)) return val;
      } catch {
        // ignore
      }
    }
  }
  const packed = join(commonDir, 'packed-refs');
  if (existsSync(packed)) {
    try {
      const content = readFileSync(packed, 'utf8');
      for (const line of content.split('\n')) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx === 40 && line.slice(41).trim() === refPath) {
          const sha = line.slice(0, 40);
          if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function resolveGitWorkspaceFast(startCwd: string): FastGitWorkspaceInfo | null {
  if (!startCwd || !existsSync(startCwd)) return null;
  let dir = safeRealpath(startCwd);

  while (true) {
    const dotGit = join(dir, '.git');
    const st = lstatSync(dotGit, { throwIfNoEntry: false });
    if (st) {
      let gitDir = dotGit;
      if (st.isFile()) {
        try {
          const raw = readFileSync(dotGit, 'utf8').trim();
          const match = /^gitdir:\s*(.+)$/m.exec(raw);
          if (!match?.[1]) return null;
          gitDir = resolve(dir, match[1].trim());
        } catch {
          return null;
        }
      } else if (!st.isDirectory()) {
        return null;
      }

      let commonDir = gitDir;
      const commondirFile = join(gitDir, 'commondir');
      if (existsSync(commondirFile)) {
        try {
          const relCommon = readFileSync(commondirFile, 'utf8').trim();
          if (relCommon) {
            commonDir = resolve(gitDir, relCommon);
          }
        } catch {
          // keep gitDir
        }
      }

      const realCommonDir = safeRealpath(commonDir);
      const logicalMainRepoRoot =
        basename(commonDir) === '.git' ? resolve(dirname(commonDir)) : resolve(dir);
      const mainRepoRoot =
        basename(realCommonDir) === '.git' ? safeRealpath(dirname(realCommonDir)) : safeRealpath(dir);

      let branch: string | null = null;
      let headSha: string | null = null;
      const headFile = join(gitDir, 'HEAD');
      if (existsSync(headFile)) {
        try {
          const headRaw = readFileSync(headFile, 'utf8').trim();
          const refMatch = /^ref:\s*(refs\/heads\/(.+))$/.exec(headRaw);
          if (refMatch?.[1] && refMatch[2]) {
            branch = refMatch[2].trim();
            headSha = resolveRefShaFast(gitDir, realCommonDir, refMatch[1]);
          } else if (/^[0-9a-f]{40}$/i.test(headRaw)) {
            headSha = headRaw;
          }
        } catch {
          // ignore unreadable HEAD
        }
      }

      return {
        checkoutRoot: safeRealpath(dir),
        mainRepoRoot,
        logicalMainRepoRoot,
        gitDir: safeRealpath(gitDir),
        gitCommonDir: realCommonDir,
        branch,
        headSha,
      };
    }

    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
