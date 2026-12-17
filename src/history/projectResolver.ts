/**
 * 3-tier deterministic `cwd -> { projectKey, historyProject }` resolver.
 *
 * Tier 1: Registered `checkout` rows in `navmark.db` (longest-prefix path match).
 * Tier 2: Walk ancestor directories for `.git` (handling linked worktrees via `gitdir:` +
 *         `commondir`), read main `.git/config` directly (0 subprocesses, strictly read-only),
 *         and parse `[remote "origin"] url` via `parseRepoRef`.
 * Tier 3: Unregistered / local-only directory -> `projectKey = null`, `historyProject = relToHome(cwd)`.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import type { Db } from '../db/index.js';
import { parseRepoRef } from '../domain/projectKey.js';

export interface ResolvedHistoryProject {
  projectKey: string | null;
  historyProject: string;
}

interface CheckoutEntry {
  path: string;
  projectKey: string;
}

function relativeToHome(cwd: string, home: string): string {
  const abs = resolve(cwd);
  const absHome = resolve(home);
  if (abs === absHome) return '~';
  if (abs.startsWith(absHome + sep)) {
    return relative(absHome, abs).split(sep).join('/');
  }
  return basename(abs) || abs;
}

function resolveMainGitCommonDir(startDir: string): string | null {
  let current = resolve(startDir);
  for (let depth = 0; depth < 12; depth += 1) {
    const dotGit = join(current, '.git');
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) return dotGit;
        if (st.isFile()) {
          const content = readFileSync(dotGit, 'utf8');
          const match = /^gitdir:\s*(.+)$/m.exec(content);
          if (!match?.[1]) return null;
          const gitDir = resolve(current, match[1].trim());
          const commondirFile = join(gitDir, 'commondir');
          if (existsSync(commondirFile)) {
            const relCommon = readFileSync(commondirFile, 'utf8').trim();
            if (relCommon) return resolve(gitDir, relCommon);
          }
          // Linked worktree fallback: `<main>/.git/worktrees/<name>` -> `<main>/.git`
          const normalized = gitDir.split(sep).join('/');
          const wtIdx = normalized.lastIndexOf('/worktrees/');
          if (wtIdx > 0) return resolve(normalized.slice(0, wtIdx));
          return gitDir;
        }
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function extractOriginRemoteFromGitConfig(gitCommonDir: string): string | null {
  const configPath = join(gitCommonDir, 'config');
  if (!existsSync(configPath)) return null;
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
  const lines = text.split('\n');
  let currentRemote: string | null = null;
  let fallbackUrl: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/[#;].*$/, '').trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section?.[1]) {
      const rem = /^remote\s+"([^"]+)"$/i.exec(section[1].trim());
      currentRemote = rem?.[1] ?? null;
      continue;
    }
    if (currentRemote) {
      const kv = /^url\s*=\s*(.+)$/i.exec(line);
      if (kv?.[1]) {
        const url = kv[1].trim();
        if (currentRemote === 'origin') return url;
        if (!fallbackUrl) fallbackUrl = url;
      }
    }
  }
  return fallbackUrl;
}

export class HistoryProjectResolver {
  private readonly checkouts: CheckoutEntry[];
  private readonly cache = new Map<string, ResolvedHistoryProject>();
  private readonly homeDir: string;

  constructor(db: Db | null, homeDir: string = homedir()) {
    this.homeDir = homeDir;
    if (db) {
      try {
        this.checkouts = db
          .prepare<{ path: string; projectKey: string }>(
            `SELECT c.path AS path, p.project_key AS projectKey
               FROM checkout c JOIN project p ON p.id = c.project_id
              ORDER BY length(c.path) DESC`,
          )
          .all()
          .map((row) => ({ path: resolve(row.path), projectKey: row.projectKey }));
      } catch {
        this.checkouts = [];
      }
    } else {
      this.checkouts = [];
    }
  }

  resolveCwd(cwd: string | null | undefined): ResolvedHistoryProject {
    if (!cwd || !cwd.trim()) {
      return { projectKey: null, historyProject: 'unknown' };
    }
    const abs = resolve(cwd.trim());
    const cached = this.cache.get(abs);
    if (cached) return cached;

    const histProj = relativeToHome(abs, this.homeDir);

    // Tier 1: Registered NavMark checkouts (sorted DESC by path length -> longest prefix wins)
    for (const checkout of this.checkouts) {
      if (abs === checkout.path || abs.startsWith(checkout.path + sep)) {
        const resolved: ResolvedHistoryProject = {
          projectKey: checkout.projectKey,
          historyProject: checkout.projectKey,
        };
        this.cache.set(abs, resolved);
        return resolved;
      }
    }

    // Tier 2: Linked worktree / `.git/config` remote URL resolution
    const gitCommonDir = resolveMainGitCommonDir(abs);
    if (gitCommonDir) {
      // Also check if the main repo root of a linked worktree matches a registered checkout!
      const mainRepoRoot = dirname(gitCommonDir);
      for (const checkout of this.checkouts) {
        if (mainRepoRoot === checkout.path || mainRepoRoot.startsWith(checkout.path + sep)) {
          const resolved: ResolvedHistoryProject = {
            projectKey: checkout.projectKey,
            historyProject: checkout.projectKey,
          };
          this.cache.set(abs, resolved);
          return resolved;
        }
      }

      const remoteUrl = extractOriginRemoteFromGitConfig(gitCommonDir);
      if (remoteUrl) {
        const parsed = parseRepoRef(remoteUrl);
        if (parsed) {
          const resolved: ResolvedHistoryProject = {
            projectKey: parsed.projectKey,
            historyProject: parsed.projectKey,
          };
          this.cache.set(abs, resolved);
          return resolved;
        }
      }
    }

    // Tier 3: Unlinked local directory
    const fallback: ResolvedHistoryProject = {
      projectKey: null,
      historyProject: histProj,
    };
    this.cache.set(abs, fallback);
    return fallback;
  }
}
