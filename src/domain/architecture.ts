/**
 * Architecture Memory, Intra-Repo Snapshots & Deterministic 4-State Contract Gating (`architecture.ts`).
 *
 * Unifies:
 * 1. Zero-dependency working-tree & historical Git commit architecture snapshots (`arch_snapshot`),
 *    with per-file SHA-256 incremental cache reuse and checkout/worktree switching.
 * 2. In-place upgrade of narrow-cue `Rule` rows (`rule.check_spec_json`) into statically/behaviorally
 *    verifiable hard guardrails alongside per-item incremental contracts (`item_arch_contract`).
 * 3. Deterministic 4-state evaluation (`pass | fail | pending_decision | waived`) decoupled from
 *    `fresh | stale` (`codeFingerprint` + `inputsFingerprint`), with automatic baseline debt isolation
 *    against `baseCommitSha` / `merge-base` so external self-managed worktree rebases never false-fail.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { tableExists, withTx, type Db } from '../db/index.js';
import {
  ARCH_ANALYZER_VERSION,
  classifyModuleOfFile,
  probeWorkspaceArchTree,
  scanGitCommitArchitecture,
  scanWorkspaceArchitecture,
  type CachedFileScanEntry,
  type RawArchScanResult,
} from '../indexer/archScan.js';
import type {
  Actor,
  ArchCheckSpec,
  ArchClauseEvaluation,
  ArchContractMode,
  ArchCoverageGap,
  ArchEvalStatus,
  ArchFileEdge,
  ArchModuleEdge,
  ArchModuleNode,
  ArchSnapshotView,
  ArchViolationItem,
  ArchWaiverEntry,
  ItemArchGateCompact,
  ItemArchitectureEvaluation,
  Rule,
} from '../shared/types.js';
import { listAgentSessions, listManagedWorktrees } from './agentSessions.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { detectRewardHackFlags, readRegularFileInsideRoot } from './evalSnapshot.js';
import { graphItemDetail } from './graph.js';
import { nowIso } from './ids.js';
import { pickCheckout } from './itemContext.js';
import { getItem } from './items.js';
import { redactText } from './projectKey.js';
import { getProjectTrustedCommands, listCheckouts, requireProject, resolveProject } from './projects.js';
import { selectRulesForRunContext } from './ruleAttribution.js';
import { createRule, listRules, validateArchCheckSpec } from './rules.js';
import { listTopics } from './topics.js';
import {
  captureWorkspaceRunmark,
  computeCodeFingerprint,
  diffWorkspaceRunmark,
} from './workspaceRunmark.js';

const SKIP_TEST_MARKER_RE = /\b(?:it|test|describe)\s*\.\s*(?:skip|only|todo)\s*\(/;
const FORCED_EXIT_ZERO_RE = /\bprocess\.exit\s*\(\s*0\s*\)/;
const CODE_PATH_EXT_RE =
  /(?:\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|ets|vue|kt|java|dart)|(?:^|\/)(?:build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|pubspec\.yaml|pom\.xml|package\.json))$/;

/**
 * Zero-subprocess Git HEAD & branch reader for listing dozens of local worktrees in <1ms
 * without spawning `git status` across 30+ idle worktree checkouts.
 */
function readGitHeadFast(dirPath: string): { branch: string | null; headSha: string | null } {
  try {
    const dotGit = join(dirPath, '.git');
    if (!existsSync(dotGit)) return { branch: null, headSha: null };
    const st = lstatSync(dotGit);
    let gitDir = dotGit;
    let commonDir = dotGit;
    if (st.isFile()) {
      const ptr = readFileSync(dotGit, 'utf8').trim();
      const m = /^gitdir:\s*(.+)$/i.exec(ptr);
      if (!m?.[1]) return { branch: null, headSha: null };
      gitDir = resolve(dirPath, m[1].trim());
      const commondirFile = join(gitDir, 'commondir');
      if (existsSync(commondirFile)) {
        commonDir = resolve(gitDir, readFileSync(commondirFile, 'utf8').trim());
      } else {
        commonDir = gitDir;
      }
    }
    const headFile = join(gitDir, 'HEAD');
    if (!existsSync(headFile)) return { branch: null, headSha: null };
    const headRaw = readFileSync(headFile, 'utf8').trim();
    if (headRaw.startsWith('ref:')) {
      const refPath = headRaw.slice(4).trim();
      const branch = refPath.startsWith('refs/heads/')
        ? refPath.slice('refs/heads/'.length)
        : refPath;
      for (const base of [gitDir, commonDir]) {
        const looseRef = join(base, refPath);
        if (existsSync(looseRef)) {
          const sha = readFileSync(looseRef, 'utf8').trim();
          if (/^[0-9a-f]{40}$/i.test(sha)) return { branch, headSha: sha };
        }
      }
      const packed = join(commonDir, 'packed-refs');
      if (existsSync(packed)) {
        const suffix = ` ${refPath}`;
        for (const ln of readFileSync(packed, 'utf8').split('\n')) {
          if (ln.endsWith(suffix)) {
            const sha = ln.slice(0, 40);
            if (/^[0-9a-f]{40}$/i.test(sha)) return { branch, headSha: sha };
          }
        }
      }
      return { branch, headSha: null };
    }
    if (/^[0-9a-f]{40}$/i.test(headRaw)) {
      return { branch: null, headSha: headRaw };
    }
  } catch {
    // non-fatal
  }
  return { branch: null, headSha: null };
}

function gapTouchesGlobs(gapPath: string, globs: string[] | undefined): boolean {
  if (gapPath === '.') return true;
  if (matchesArchGlobs(gapPath, globs)) return true;
  if (!CODE_PATH_EXT_RE.test(gapPath)) {
    const cleanDir = gapPath.replace(/\/+$/, '');
    if (matchesArchGlobs(`${cleanDir}/__probe__.ts`, globs)) return true;
    if (!globs || globs.length === 0) return true;
    return globs.some((g) => {
      const norm = g.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
      return norm.startsWith(`${cleanDir}/`) || `${cleanDir}/`.startsWith(norm.split('*')[0] ?? '');
    });
  }
  return false;
}

function gapTouchesModule(gapPath: string, modulePattern: string): boolean {
  if (gapPath === '.') return true;
  const clean = gapPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (clean === modulePattern || clean.startsWith(`${modulePattern}/`)) return true;
  if (modulePattern.endsWith('/*')) {
    const prefix = modulePattern.slice(0, -1);
    if (clean.startsWith(prefix)) return true;
  }
  if (CODE_PATH_EXT_RE.test(clean)) {
    return moduleMatchesPattern(classifyModuleOfFile(clean).moduleId, modulePattern);
  }
  if (clean === 'src' && (modulePattern === 'src' || modulePattern.startsWith('src/'))) return true;
  if ((clean === 'web' || clean === 'web/src') && (modulePattern === 'web' || modulePattern.startsWith('web/'))) {
    return true;
  }
  const probedMod = classifyModuleOfFile(`${clean}/__probe__.ts`).moduleId;
  return moduleMatchesPattern(probedMod, modulePattern);
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
  };
}

export function resolveGitRefShaInRepo(repoDir: string, ref: string | null | undefined): string | null {
  const clean = ref?.trim();
  if (!clean || !existsSync(repoDir)) return null;
  for (const candidate of [clean, `refs/heads/${clean}`, `refs/remotes/origin/${clean}`, `origin/${clean}`]) {
    const res = runGit(repoDir, ['rev-parse', '--verify', `${candidate}^{commit}`]);
    if (res.ok && res.stdout.trim()) return res.stdout.trim();
  }
  return null;
}

function detectExistingDefaultBranch(repoDir: string | null, preferred: string | null | undefined): string | null {
  if (!repoDir || !existsSync(repoDir)) return preferred?.trim() || null;
  const candidates: string[] = [];
  if (preferred?.trim()) candidates.push(preferred.trim());
  const originHead = runGit(repoDir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead.ok && originHead.stdout.trim()) {
    const shortBranch = originHead.stdout.trim().replace(/^origin\//, '');
    if (shortBranch && !candidates.includes(shortBranch)) candidates.push(shortBranch);
  }
  for (const fallback of ['main', 'master', 'trunk']) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }
  for (const cand of candidates) {
    if (resolveGitRefShaInRepo(repoDir, cand)) return cand;
  }
  return preferred?.trim() || null;
}

function resolveMergeBaseSha(repoDir: string, headSha: string | null, baseRefOrSha: string | null): string | null {
  if (!existsSync(repoDir)) return null;
  const resolvedBase = resolveGitRefShaInRepo(repoDir, baseRefOrSha);
  // NEVER fall back to `headSha` when `baseRefOrSha` cannot be resolved: returning `headSha`
  // would make `baseSnapshot === curSnapshot` and wash 100% of committed violations into baseline debt!
  if (!resolvedBase) return null;
  if (!headSha || headSha === resolvedBase) return resolvedBase;
  const anc = runGit(repoDir, ['merge-base', '--is-ancestor', resolvedBase, headSha]);
  if (anc.ok) return resolvedBase;
  const mb = runGit(repoDir, ['merge-base', headSha, resolvedBase]);
  return mb.ok && mb.stdout.trim() ? mb.stdout.trim() : resolvedBase;
}

/**
 * Deterministic glob matcher supporting `**`, `*`, `?`, and `{a,b,c}` brace expansion.
 */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open < 0) return [pattern];
  const close = pattern.indexOf('}', open);
  if (close < 0) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const options = pattern.slice(open + 1, close).split(',');
  return options.flatMap((opt) => expandBraces(`${prefix}${opt.trim()}${suffix}`));
}

function singleGlobToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  let rx = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        rx += '(?:.*/)?';
        i += 3;
      } else {
        rx += '.*';
        i += 2;
      }
      continue;
    }
    if (ch === '*') {
      rx += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      rx += '[^/]';
      i += 1;
      continue;
    }
    if ('+^$.|()[]{}'.includes(ch)) {
      rx += `\\${ch}`;
    } else {
      rx += ch;
    }
    i += 1;
  }
  rx += '$';
  return new RegExp(rx);
}

export function matchesArchGlobs(relPath: string, globs: readonly string[] | undefined): boolean {
  if (!globs || globs.length === 0) return true;
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  for (const rawGlob of globs) {
    const trimmed = rawGlob.trim();
    if (!trimmed) continue;
    for (const expanded of expandBraces(trimmed)) {
      const candidate = expanded.endsWith('/') ? `${expanded}**` : expanded;
      if (singleGlobToRegExp(candidate).test(norm)) return true;
      // Bare directory prefix convenience (e.g. `src/shared` matches `src/shared/foo.ts`)
      if (!candidate.includes('*') && !candidate.includes('?') && norm.startsWith(`${candidate}/`)) {
        return true;
      }
    }
  }
  return false;
}

function moduleMatchesPattern(moduleId: string, pattern: string): boolean {
  const p = pattern.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!p || p === '*') return true;
  if (p.endsWith('/*') || p.endsWith('/**')) {
    const prefix = p.replace(/\/\*+$/, '');
    return moduleId === prefix || moduleId.startsWith(`${prefix}/`);
  }
  return moduleId === p;
}

interface StoredArchSnapshotRow {
  id: number;
  project_id: number;
  checkout_id: number | null;
  head_sha: string | null;
  code_fingerprint: string;
  analyzer_version: string;
  modules_json: string;
  module_edges_json: string;
  file_edges_json: string;
  builtin_imports_json: string;
  coverage_gaps_json: string;
  file_cache_json: string;
  file_count: number;
  scan_duration_ms: number;
  created_at: string;
}

interface ParsedSnapshotData {
  id: number | null;
  headSha: string | null;
  codeFingerprint: string;
  fileCount: number;
  reusedFileCount: number;
  rescannedFileCount: number;
  scanDurationMs: number;
  files: string[];
  modules: ArchModuleNode[];
  moduleEdges: ArchModuleEdge[];
  fileEdges: ArchFileEdge[];
  builtinImports: RawArchScanResult['builtinImports'];
  coverageGaps: ArchCoverageGap[];
  capturedAt: string;
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseFileCache(raw: string | null | undefined): Record<string, CachedFileScanEntry> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, CachedFileScanEntry>)
      : null;
  } catch {
    return null;
  }
}

function loadOrScanWorkspaceSnapshot(
  db: Db,
  params: {
    projectId: number;
    checkoutId: number | null;
    workspaceDir: string;
    forceRefresh?: boolean;
  },
): { snapshot: ParsedSnapshotData; runmark: ReturnType<typeof captureWorkspaceRunmark> } {
  const runmark = captureWorkspaceRunmark(params.workspaceDir);
  const codeFp = runmark.codeFingerprint ?? computeCodeFingerprint(runmark.headSha, runmark.dirtyFileHashes);
  const probed = probeWorkspaceArchTree(params.workspaceDir);
  const snapshotCacheKey = `${codeFp}@${probed.treeDigest}`;
  const hasSnapTable = tableExists(db, 'arch_snapshot');

  if (hasSnapTable && !params.forceRefresh) {
    const hit = db
      .prepare<StoredArchSnapshotRow>(
        `SELECT * FROM arch_snapshot
          WHERE project_id = ? AND code_fingerprint = ? AND analyzer_version = ?
          LIMIT 1`,
      )
      .get(params.projectId, snapshotCacheKey, ARCH_ANALYZER_VERSION);
    if (hit) {
      const parsedCache = parseFileCache(hit.file_cache_json);
      return {
        runmark,
        snapshot: {
          id: hit.id,
          headSha: hit.head_sha,
          codeFingerprint: codeFp,
          fileCount: hit.file_count,
          reusedFileCount: hit.file_count,
          rescannedFileCount: 0,
          scanDurationMs: 0,
          files: parsedCache ? Object.keys(parsedCache).sort() : [],
          modules: parseJsonArray<ArchModuleNode>(hit.modules_json),
          moduleEdges: parseJsonArray<ArchModuleEdge>(hit.module_edges_json),
          fileEdges: parseJsonArray<ArchFileEdge>(hit.file_edges_json),
          builtinImports: parseJsonArray(hit.builtin_imports_json),
          coverageGaps: parseJsonArray<ArchCoverageGap>(hit.coverage_gaps_json),
          capturedAt: hit.created_at,
        },
      };
    }
  }

  let prevFileCache: Record<string, CachedFileScanEntry> | null = null;
  if (hasSnapTable) {
    const latest = (params.checkoutId
      ? db
          .prepare<{ file_cache_json: string }>(
            `SELECT file_cache_json FROM arch_snapshot
              WHERE project_id = ? AND checkout_id = ? AND analyzer_version = ?
              ORDER BY id DESC LIMIT 1`,
          )
          .get(params.projectId, params.checkoutId, ARCH_ANALYZER_VERSION)
      : null) ??
      db
        .prepare<{ file_cache_json: string }>(
          `SELECT file_cache_json FROM arch_snapshot
            WHERE project_id = ? AND analyzer_version = ?
            ORDER BY id DESC LIMIT 1`,
        )
        .get(params.projectId, ARCH_ANALYZER_VERSION);
    prevFileCache = parseFileCache(latest?.file_cache_json);
  }

  const rawScan = scanWorkspaceArchitecture(params.workspaceDir, {
    previousFileCache: prevFileCache,
    preProbed: probed,
  });
  const now = nowIso();
  let insertedId: number | null = null;

  if (hasSnapTable) {
    try {
      const info = db
        .prepare(
          `INSERT INTO arch_snapshot (
             project_id, checkout_id, head_sha, code_fingerprint, analyzer_version,
             modules_json, module_edges_json, file_edges_json, builtin_imports_json,
             coverage_gaps_json, file_cache_json, file_count, scan_duration_ms, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, code_fingerprint, analyzer_version) DO UPDATE SET
             checkout_id = COALESCE(excluded.checkout_id, arch_snapshot.checkout_id),
             head_sha = COALESCE(excluded.head_sha, arch_snapshot.head_sha),
             modules_json = excluded.modules_json,
             module_edges_json = excluded.module_edges_json,
             file_edges_json = excluded.file_edges_json,
             builtin_imports_json = excluded.builtin_imports_json,
             coverage_gaps_json = excluded.coverage_gaps_json,
             file_cache_json = excluded.file_cache_json,
             file_count = excluded.file_count,
             scan_duration_ms = excluded.scan_duration_ms`,
        )
        .run(
          params.projectId,
          params.checkoutId,
          runmark.headSha,
          snapshotCacheKey,
          ARCH_ANALYZER_VERSION,
          JSON.stringify(rawScan.modules),
          JSON.stringify(rawScan.moduleEdges),
          JSON.stringify(rawScan.fileEdges),
          JSON.stringify(rawScan.builtinImports),
          JSON.stringify(rawScan.coverageGaps),
          JSON.stringify(rawScan.fileCache),
          rawScan.fileCount,
          rawScan.scanDurationMs,
          now,
        );
      insertedId = Number(info.lastInsertRowid) || null;
      // Keep snapshot cache bounded (retain latest 24 snapshots per project)
      db.prepare(
        `DELETE FROM arch_snapshot
          WHERE project_id = ?
            AND id NOT IN (
              SELECT id FROM arch_snapshot WHERE project_id = ? ORDER BY id DESC LIMIT 24
            )`,
      ).run(params.projectId, params.projectId);
    } catch {
      // non-fatal cache write failure (e.g., readonly DB connection)
    }
  }

  return {
    runmark,
    snapshot: {
      id: insertedId,
      headSha: runmark.headSha,
      codeFingerprint: codeFp,
      fileCount: rawScan.fileCount,
      reusedFileCount: rawScan.reusedFileCount,
      rescannedFileCount: rawScan.rescannedFileCount,
      scanDurationMs: rawScan.scanDurationMs,
      files: Object.keys(rawScan.fileCache).sort(),
      modules: rawScan.modules,
      moduleEdges: rawScan.moduleEdges,
      fileEdges: rawScan.fileEdges,
      builtinImports: rawScan.builtinImports,
      coverageGaps: rawScan.coverageGaps,
      capturedAt: now,
    },
  };
}

function loadOrScanCommitSnapshot(
  db: Db,
  params: {
    projectId: number;
    repoDir: string;
    commitRef: string;
  },
): ParsedSnapshotData | null {
  const sha = resolveGitRefShaInRepo(params.repoDir, params.commitRef);
  if (!sha) return null;
  const cleanFp = computeCodeFingerprint(sha, {});
  const hasSnapTable = tableExists(db, 'arch_snapshot');

  if (hasSnapTable) {
    const hit = db
      .prepare<StoredArchSnapshotRow>(
        `SELECT * FROM arch_snapshot
          WHERE project_id = ? AND code_fingerprint = ? AND analyzer_version = ?
          LIMIT 1`,
      )
      .get(params.projectId, cleanFp, ARCH_ANALYZER_VERSION);
    if (hit) {
      const parsedCache = parseFileCache(hit.file_cache_json);
      return {
        id: hit.id,
        headSha: sha,
        codeFingerprint: cleanFp,
        fileCount: hit.file_count,
        reusedFileCount: hit.file_count,
        rescannedFileCount: 0,
        scanDurationMs: 0,
        files: parsedCache ? Object.keys(parsedCache).sort() : [],
        modules: parseJsonArray<ArchModuleNode>(hit.modules_json),
        moduleEdges: parseJsonArray<ArchModuleEdge>(hit.module_edges_json),
        fileEdges: parseJsonArray<ArchFileEdge>(hit.file_edges_json),
        builtinImports: parseJsonArray(hit.builtin_imports_json),
        coverageGaps: parseJsonArray<ArchCoverageGap>(hit.coverage_gaps_json),
        capturedAt: hit.created_at,
      };
    }
  }

  let prevCommitCache: Record<string, CachedFileScanEntry> | null = null;
  if (hasSnapTable) {
    const prevCommitRow = db
      .prepare<{ file_cache_json: string }>(
        `SELECT file_cache_json FROM arch_snapshot
          WHERE project_id = ? AND analyzer_version = ? AND file_cache_json LIKE '%"blob:%'
          ORDER BY id DESC LIMIT 1`,
      )
      .get(params.projectId, ARCH_ANALYZER_VERSION);
    prevCommitCache = parseFileCache(prevCommitRow?.file_cache_json);
  }

  const rawScan = scanGitCommitArchitecture(params.repoDir, sha, {
    previousFileCache: prevCommitCache,
  });
  if (!rawScan) return null;
  const now = nowIso();
  let insertedId: number | null = null;

  if (hasSnapTable) {
    try {
      const info = db
        .prepare(
          `INSERT INTO arch_snapshot (
             project_id, checkout_id, head_sha, code_fingerprint, analyzer_version,
             modules_json, module_edges_json, file_edges_json, builtin_imports_json,
             coverage_gaps_json, file_cache_json, file_count, scan_duration_ms, created_at
           ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, code_fingerprint, analyzer_version) DO NOTHING`,
        )
        .run(
          params.projectId,
          sha,
          cleanFp,
          ARCH_ANALYZER_VERSION,
          JSON.stringify(rawScan.modules),
          JSON.stringify(rawScan.moduleEdges),
          JSON.stringify(rawScan.fileEdges),
          JSON.stringify(rawScan.builtinImports),
          JSON.stringify(rawScan.coverageGaps),
          JSON.stringify(rawScan.fileCache),
          rawScan.fileCount,
          rawScan.scanDurationMs,
          now,
        );
      insertedId = Number(info.lastInsertRowid) || null;
    } catch {
      // non-fatal
    }
  }

  return {
    id: insertedId,
    headSha: sha,
    codeFingerprint: cleanFp,
    fileCount: rawScan.fileCount,
    reusedFileCount: rawScan.reusedFileCount,
    rescannedFileCount: rawScan.rescannedFileCount,
    scanDurationMs: rawScan.scanDurationMs,
    files: Object.keys(rawScan.fileCache).sort(),
    modules: rawScan.modules,
    moduleEdges: rawScan.moduleEdges,
    fileEdges: rawScan.fileEdges,
    builtinImports: rawScan.builtinImports,
    coverageGaps: rawScan.coverageGaps,
    capturedAt: now,
  };
}

export function listActiveArchitectureRules(db: Db, projectKey: string): Rule[] {
  if (!tableExists(db, 'rule')) return [];
  return listRules(db, { status: 'active', projectKey }).filter((r) => Boolean(r.checkSpec));
}

export function hasCachedProjectArchSnapshot(db: Db, projectKey: string): boolean {
  if (!tableExists(db, 'arch_snapshot') || !tableExists(db, 'project')) return false;
  const row = db
    .prepare<{ ok: number }>(
      `SELECT 1 AS ok
         FROM arch_snapshot s
         JOIN project p ON p.id = s.project_id
        WHERE p.project_key = ?
        LIMIT 1`,
    )
    .get(projectKey);
  return Boolean(row);
}

const FOUNDATION_MOD_NAME_RE =
  /(^|\/|[_-])(core|shared|common|base|foundation|assets|types|db|sdk|plugin|utils?)($|\/|[_-])/i;

function isFrontendWebModuleId(id: string): boolean {
  const norm = id.toLowerCase();
  return (
    norm === 'web' ||
    norm.startsWith('web/') ||
    /(^|\/|[_-])web$/.test(norm) ||
    norm.startsWith('frontend/') ||
    norm === 'frontend'
  );
}

function isSharedIsomorphicModuleId(id: string): boolean {
  const norm = id.toLowerCase();
  return (
    norm === 'src/shared' ||
    norm === 'packages/shared' ||
    norm === 'shared' ||
    norm.endsWith('/shared')
  );
}

export type BuiltinArchLayer = 'entry' | 'capability' | 'foundation' | 'isolated';

export function classifyArchModuleLayer(
  mod: Pick<ArchModuleNode, 'id' | 'incomingCount' | 'outgoingCount'>,
): BuiltinArchLayer {
  if (mod.incomingCount === 0 && mod.outgoingCount === 0) return 'isolated';
  if (mod.incomingCount === 0 && mod.outgoingCount > 0) return 'entry';
  if (mod.incomingCount > 0 && mod.outgoingCount === 0) return 'foundation';
  if (
    FOUNDATION_MOD_NAME_RE.test(mod.id) &&
    mod.incomingCount >= 2 &&
    mod.incomingCount >= Math.ceil(mod.outgoingCount * 1.4)
  ) {
    return 'foundation';
  }
  return 'capability';
}

export function getProjectArchitecture(
  db: Db,
  projectKeyOrAlias: string,
  options: {
    checkoutId?: number | null;
    workspaceDir?: string | null;
    compareBase?: string | null;
    includeTypeEdges?: boolean;
    forceRefresh?: boolean;
  } = {},
): ArchSnapshotView {
  const project = requireProject(db, projectKeyOrAlias);
  const localCheckouts = listCheckouts(db, project.id).filter((c) => !c.deviceId && c.exists);
  const managedWts = tableExists(db, 'managed_worktree')
    ? listManagedWorktrees(db, { projectKey: project.projectKey, status: 'active' }).filter((w) =>
        existsSync(w.worktreePath),
      )
    : [];

  let selectedCheckoutId: number | null = null;
  let targetDir: string | null = options.workspaceDir ? resolve(options.workspaceDir) : null;

  if (!targetDir && options.checkoutId !== undefined && options.checkoutId !== null) {
    if (options.checkoutId < 0) {
      const wt = managedWts.find((w) => -w.id === options.checkoutId);
      if (wt) targetDir = resolve(wt.worktreePath);
    } else {
      const found = localCheckouts.find((c) => c.id === options.checkoutId);
      if (found) {
        selectedCheckoutId = found.id;
        targetDir = resolve(found.path);
      }
    }
  }

  if (!targetDir) {
    const primaryClone = localCheckouts.find((c) => c.kind === 'clone' && existsSync(c.path));
    if (primaryClone) {
      selectedCheckoutId = primaryClone.id;
      targetDir = resolve(primaryClone.path);
    } else {
      const primary = pickCheckout(db, project.id);
      if (primary && existsSync(primary.path)) {
        targetDir = resolve(primary.path);
        selectedCheckoutId =
          localCheckouts.find((c) => resolve(c.path) === targetDir)?.id ?? null;
      } else if (localCheckouts[0]) {
        selectedCheckoutId = localCheckouts[0].id;
        targetDir = resolve(localCheckouts[0].path);
      }
    }
  }

  const guardrailRules = listActiveArchitectureRules(db, project.projectKey);

  // Build available checkouts & worktrees list for ProjectPage switcher in <1ms using pure-FS
  // HEAD reading for non-selected checkouts (avoids spawning 90+ git processes on 30-worktree repos).
  const checkoutOptions: NonNullable<ArchSnapshotView['checkouts']> = [];
  for (const c of localCheckouts) {
    const isTarget = targetDir !== null && resolve(c.path) === targetDir;
    const fastHead = isTarget ? null : readGitHeadFast(c.path);
    checkoutOptions.push({
      id: c.id,
      path: c.path,
      kind: c.kind,
      branch: fastHead?.branch ?? c.defaultBranch ?? null,
      headSha: fastHead?.headSha ?? null,
      dirtyCount: 0,
      isManagedWorktree: false,
    });
  }
  for (const wt of managedWts) {
    if (checkoutOptions.some((c) => resolve(c.path) === resolve(wt.worktreePath))) continue;
    const isTarget = targetDir !== null && resolve(wt.worktreePath) === targetDir;
    const fastHead = isTarget ? null : readGitHeadFast(wt.worktreePath);
    checkoutOptions.push({
      id: -wt.id,
      path: wt.worktreePath,
      kind: 'worktree',
      branch: fastHead?.branch ?? wt.branch,
      headSha: fastHead?.headSha ?? null,
      dirtyCount: wt.dirtyCount ?? 0,
      isManagedWorktree: true,
    });
  }

  if (!targetDir || !existsSync(targetDir)) {
    return {
      id: null,
      projectKey: project.projectKey,
      checkoutId: selectedCheckoutId,
      checkoutPath: targetDir,
      branch: null,
      headSha: null,
      dirtyCount: 0,
      codeFingerprint: computeCodeFingerprint(null, {}),
      analyzerVersion: ARCH_ANALYZER_VERSION,
      fileCount: 0,
      reusedFileCount: 0,
      rescannedFileCount: 0,
      scanDurationMs: 0,
      modules: [],
      moduleEdges: [],
      builtinImports: [],
      coverageGaps: [],
      activeGuardrailRules: guardrailRules,
      checkouts: checkoutOptions,
      capturedAt: nowIso(),
    };
  }

  const { snapshot, runmark } = loadOrScanWorkspaceSnapshot(db, {
    projectId: project.id,
    checkoutId: selectedCheckoutId,
    workspaceDir: targetDir,
    forceRefresh: options.forceRefresh,
  });

  for (const co of checkoutOptions) {
    if (resolve(co.path) === targetDir) {
      co.branch = runmark.branch ?? co.branch;
      co.headSha = runmark.headSha ?? co.headSha;
      co.dirtyCount = Object.keys(runmark.dirtyFileHashes).length;
    }
  }

  // Enrich modules with matching Topics & active guardrail Rule IDs
  const topics = tableExists(db, 'knowledge_topic') ? listTopics(db, project.projectKey) : [];
  const enrichedModules: ArchModuleNode[] = snapshot.modules.map((mod) => {
    const shortName = mod.id.split('/').pop()?.toLowerCase() ?? mod.id.toLowerCase();
    const matchedTopic =
      topics.find(
        (t) =>
          t.topicKey.toLowerCase().includes(shortName) ||
          t.title.toLowerCase().includes(shortName),
      ) ?? null;
    const matchingRules = guardrailRules
      .filter((r) => {
        const globs = [...(r.checkSpec?.scopeGlobs ?? []), ...(r.cueGlobs ?? [])];
        if (globs.length === 0) return false;
        return matchesArchGlobs(`${mod.rootDir}/index.ts`, globs);
      })
      .map((r) => r.id);

    return {
      ...mod,
      ...(matchedTopic ? { topicId: matchedTopic.id, topicTitle: matchedTopic.title } : {}),
      activeRuleIds: matchingRules,
    };
  });

  const includeTypeEdges = options.includeTypeEdges !== false;
  let visibleEdges = snapshot.moduleEdges
    .filter((e) => includeTypeEdges || e.runtimeCount > 0)
    .map((e) => ({ ...e, change: 'unchanged' as ArchModuleEdge['change'] }));

  let compareBaseRef: string | null = null;
  let compareBaseSha: string | null = null;
  let addedModuleEdges: ArchModuleEdge[] | undefined;
  let removedModuleEdges: ArchModuleEdge[] | undefined;

  if (options.compareBase?.trim()) {
    const rawBase = options.compareBase.trim();
    const effectiveBaseRef =
      rawBase === 'default'
        ? detectExistingDefaultBranch(targetDir, null) ?? 'main'
        : rawBase;
    compareBaseRef = effectiveBaseRef;
    const resolvedBaseSha = resolveMergeBaseSha(targetDir, runmark.headSha, effectiveBaseRef);
    const isCleanAtBaseHead =
      Boolean(resolvedBaseSha) &&
      resolvedBaseSha === runmark.headSha &&
      Object.keys(runmark.dirtyFileHashes).length === 0;
    const baseSnap = !resolvedBaseSha
      ? null
      : isCleanAtBaseHead
        ? snapshot
        : loadOrScanCommitSnapshot(db, {
            projectId: project.id,
            repoDir: targetDir,
            commitRef: resolvedBaseSha,
          });
    if (baseSnap) {
      compareBaseSha = baseSnap.headSha;
      const baseVisible = baseSnap.moduleEdges.filter((e) => includeTypeEdges || e.runtimeCount > 0);
      const baseKeySet = new Set(baseVisible.map((e) => `${e.fromModule} -> ${e.toModule}`));
      const curKeySet = new Set(visibleEdges.map((e) => `${e.fromModule} -> ${e.toModule}`));

      visibleEdges = visibleEdges.map((e) => ({
        ...e,
        change: baseKeySet.has(`${e.fromModule} -> ${e.toModule}`) ? 'unchanged' : 'added',
      }));
      addedModuleEdges = visibleEdges.filter((e) => e.change === 'added');
      removedModuleEdges = baseVisible
        .filter((e) => !curKeySet.has(`${e.fromModule} -> ${e.toModule}`))
        .map((e) => ({ ...e, change: 'removed' as const }));
    }
  }

  return {
    id: snapshot.id,
    projectKey: project.projectKey,
    checkoutId: selectedCheckoutId ?? checkoutOptions.find((c) => resolve(c.path) === targetDir)?.id ?? null,
    checkoutPath: targetDir,
    branch: runmark.branch,
    headSha: runmark.headSha,
    dirtyCount: Object.keys(runmark.dirtyFileHashes).length,
    codeFingerprint: snapshot.codeFingerprint,
    analyzerVersion: ARCH_ANALYZER_VERSION,
    fileCount: snapshot.fileCount,
    reusedFileCount: snapshot.reusedFileCount,
    rescannedFileCount: snapshot.rescannedFileCount,
    scanDurationMs: snapshot.scanDurationMs,
    modules: enrichedModules,
    moduleEdges: visibleEdges,
    builtinImports: snapshot.builtinImports,
    coverageGaps: snapshot.coverageGaps,
    ...(compareBaseRef
      ? {
          compareBaseRef,
          compareBaseSha,
          addedModuleEdges: addedModuleEdges ?? [],
          removedModuleEdges: removedModuleEdges ?? [],
        }
      : {}),
    activeGuardrailRules: guardrailRules,
    checkouts: checkoutOptions,
    capturedAt: snapshot.capturedAt,
  };
}

// ============================================================================
// Per-Item Architecture Contract Storage & 4-State Gate Evaluation
// ============================================================================

interface StoredContractRow {
  item_id: string;
  project_id: number;
  mode: ArchContractMode;
  revision: number;
  base_branch: string | null;
  base_commit_sha: string | null;
  clauses_json: string;
  waivers_json: string;
  rejected_notes_json: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface ItemArchContractRecord {
  itemId: string;
  projectId: number;
  projectKey: string;
  mode: ArchContractMode;
  revision: number;
  baseBranch: string | null;
  baseCommitSha: string | null;
  clauses: ArchCheckSpec[];
  waivers: ArchWaiverEntry[];
  rejectedNotes: string[];
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

function resolveItemPrimaryProject(
  db: Db,
  itemId: string,
  explicitProjectKey?: string | null,
): { projectId: number; projectKey: string; defaultCheckoutPath: string | null; defaultBranch: string | null } | null {
  if (explicitProjectKey?.trim()) {
    const p = resolveProject(db, explicitProjectKey.trim());
    if (p) {
      const co = pickCheckout(db, p.id);
      return {
        projectId: p.id,
        projectKey: p.projectKey,
        defaultCheckoutPath: co?.path ?? null,
        defaultBranch: co?.defaultBranch ?? null,
      };
    }
  }
  const detail = graphItemDetail(db, itemId);
  if (detail.projects.length === 0) return null;

  let chosenProjLink = detail.projects[0]!;
  if (detail.projects.length > 1) {
    const linkedKeys = new Set(detail.projects.map((pl) => pl.projectKey));
    let matchedKey: string | null = null;

    if (tableExists(db, 'item_arch_contract')) {
      const storedRow = db
        .prepare<{ project_key: string }>(
          `SELECT p.project_key
             FROM item_arch_contract c
             JOIN project p ON p.id = c.project_id
            WHERE c.item_id = ?
            ORDER BY CASE WHEN c.mode = 'enforce' THEN 0 ELSE 1 END,
                     c.updated_at DESC,
                     c.project_id ASC
            LIMIT 1`,
        )
        .get(itemId);
      if (storedRow && linkedKeys.has(storedRow.project_key)) {
        matchedKey = storedRow.project_key;
      }
    }

    if (!matchedKey && tableExists(db, 'agent_session')) {
      const recentSess = listAgentSessions(db, { itemId, limit: 5 }).find(
        (s) => s.projectKey && linkedKeys.has(s.projectKey),
      );
      if (recentSess?.projectKey) {
        matchedKey = recentSess.projectKey;
      }
    }

    if (!matchedKey) {
      const branchProj = detail.branches.find(
        (b) => b.projectKey && linkedKeys.has(b.projectKey),
      );
      if (branchProj?.projectKey) {
        matchedKey = branchProj.projectKey;
      }
    }

    if (matchedKey) {
      const foundLink = detail.projects.find((pl) => pl.projectKey === matchedKey);
      if (foundLink) chosenProjLink = foundLink;
    }
  }

  const p = resolveProject(db, chosenProjLink.projectKey);
  if (!p) return null;
  const co = pickCheckout(db, p.id);
  return {
    projectId: p.id,
    projectKey: p.projectKey,
    defaultCheckoutPath: co?.path ?? null,
    defaultBranch: co?.defaultBranch ?? chosenProjLink.defaultBranch ?? null,
  };
}

function parseStoredContract(row: StoredContractRow, projectKey: string): ItemArchContractRecord {
  const rawClauses = parseJsonArray<unknown>(row.clauses_json);
  const clauses: ArchCheckSpec[] = [];
  for (const c of rawClauses) {
    try {
      clauses.push(validateArchCheckSpec(c));
    } catch {
      // ignore corrupted entry
    }
  }
  const waivers = parseJsonArray<ArchWaiverEntry>(row.waivers_json).filter(
    (w) => w && typeof w.targetId === 'string' && typeof w.reason === 'string',
  );
  const rejectedNotes = parseJsonArray<string>(row.rejected_notes_json).filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0,
  );
  return {
    itemId: row.item_id,
    projectId: row.project_id,
    projectKey,
    mode: row.mode === 'enforce' ? 'enforce' : 'observe',
    revision: row.revision,
    baseBranch: row.base_branch,
    baseCommitSha: row.base_commit_sha,
    clauses,
    waivers,
    rejectedNotes,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listItemArchContracts(db: Db, itemId: string): ItemArchContractRecord[] {
  if (!tableExists(db, 'item_arch_contract')) return [];
  const rows = db
    .prepare<StoredContractRow & { project_key: string }>(
      `SELECT c.*, p.project_key
         FROM item_arch_contract c
         JOIN project p ON p.id = c.project_id
        WHERE c.item_id = ?
        ORDER BY CASE WHEN c.mode = 'enforce' THEN 0 ELSE 1 END,
                 c.updated_at DESC,
                 c.project_id ASC`,
    )
    .all(itemId);
  return rows.map((row) => parseStoredContract(row, row.project_key));
}

export function getItemArchContract(
  db: Db,
  itemId: string,
  projectKey?: string | null,
): ItemArchContractRecord | null {
  if (!tableExists(db, 'item_arch_contract')) return null;
  const proj = resolveItemPrimaryProject(db, itemId, projectKey);
  if (!proj) return null;
  const row = db
    .prepare<StoredContractRow>(
      'SELECT * FROM item_arch_contract WHERE item_id = ? AND project_id = ?',
    )
    .get(itemId, proj.projectId);
  return row ? parseStoredContract(row, proj.projectKey) : null;
}

/**
 * Compute a stable digest over an item's normative architecture contract and active guardrail rules
 * for inclusion in `computeInputsFingerprint` (`workspaceRunmark.ts`).
 * Excludes human waivers so registering a waiver never invalidates a completed verification runmark.
 * Returns `null` when the item has neither a stored contract nor active `checkSpec` rules.
 */
export function computeItemArchContractDigest(
  db: Db,
  itemId: string,
  projectKey?: string | null,
): string | null {
  try {
    const proj = resolveItemPrimaryProject(db, itemId, projectKey);
    if (!proj) return null;
    const contract = getItemArchContract(db, itemId, proj.projectKey);
    const guardrails = listActiveArchitectureRules(db, proj.projectKey);
    if (!contract && guardrails.length === 0) return null;

    return createHash('sha256')
      .update(
        JSON.stringify({
          mode: contract?.mode ?? 'observe',
          clauses: contract?.clauses ?? [],
          rules: guardrails.map((r) => ({
            id: r.id,
            spec: r.checkSpec,
          })),
        }),
      )
      .digest('hex')
      .slice(0, 20);
  } catch {
    return null;
  }
}

export interface SaveItemArchContractInput {
  projectKey?: string | null;
  workspaceDir?: string | null;
  expectRevision?: number;
  mode?: ArchContractMode;
  baseBranch?: string | null;
  baseCommitSha?: string | null;
  clauses?: ArchCheckSpec[];
  rejectedNotes?: string[];
  actor?: Actor | string;
}

export function saveItemArchContract(
  db: Db,
  itemId: string,
  input: SaveItemArchContractInput,
): ItemArchContractRecord {
  const item = getItem(db, itemId);
  const proj = resolveItemPrimaryProject(db, item.id, input.projectKey);
  if (!proj) {
    throw new ValidationError(`Item ${item.id} is not linked to any registered project`);
  }

  const validatedClauses =
    input.clauses !== undefined ? input.clauses.map((c) => validateArchCheckSpec(c)) : undefined;
  const cleanedNotes =
    input.rejectedNotes !== undefined
      ? input.rejectedNotes
          .map((n) => redactText(String(n)).trim())
          .filter(Boolean)
          .slice(0, 12)
      : undefined;

  return withTx(db, () => {
    const existingRow = db
      .prepare<StoredContractRow>(
        'SELECT * FROM item_arch_contract WHERE item_id = ? AND project_id = ?',
      )
      .get(item.id, proj.projectId);
    const existing = existingRow ? parseStoredContract(existingRow, proj.projectKey) : null;

    if (input.expectRevision !== undefined) {
      const actualRev = existing?.revision ?? 0;
      if (input.expectRevision !== actualRev) {
        throw new ConflictError(
          `Architecture contract revision conflict on ${item.id}: expected ${input.expectRevision}, current is ${actualRev}`,
          actualRev,
          ['revision'],
        );
      }
    }

    const effectiveDir = input.workspaceDir ?? proj.defaultCheckoutPath;
    const nextMode: ArchContractMode =
      input.mode !== undefined
        ? input.mode === 'enforce'
          ? 'enforce'
          : 'observe'
        : existing?.mode ?? 'observe';
    const nextBaseBranch =
      input.baseBranch !== undefined
        ? input.baseBranch?.trim() || null
        : existing?.baseBranch ??
          (proj.defaultBranch?.trim() || detectExistingDefaultBranch(effectiveDir, null) || 'main');
    const nextBaseSha =
      input.baseCommitSha !== undefined
        ? input.baseCommitSha?.trim() || null
        : existing?.baseCommitSha ??
          (effectiveDir ? resolveGitRefShaInRepo(effectiveDir, nextBaseBranch) : null);
    const nextClauses = validatedClauses ?? existing?.clauses ?? [];
    const nextNotes = cleanedNotes ?? existing?.rejectedNotes ?? [];
    const actor = String(input.actor ?? 'human').trim() || 'human';
    const now = nowIso();

    if (!existing) {
      db.prepare(
        `INSERT INTO item_arch_contract (
           item_id, project_id, mode, revision, base_branch, base_commit_sha,
           clauses_json, waivers_json, rejected_notes_json, updated_by, created_at, updated_at
         ) VALUES (?, ?, ?, 1, ?, ?, ?, '[]', ?, ?, ?, ?)`,
      ).run(
        item.id,
        proj.projectId,
        nextMode,
        nextBaseBranch,
        nextBaseSha,
        JSON.stringify(nextClauses),
        JSON.stringify(nextNotes),
        actor,
        now,
        now,
      );
    } else {
      const changed =
        nextMode !== existing.mode ||
        nextBaseBranch !== existing.baseBranch ||
        nextBaseSha !== existing.baseCommitSha ||
        JSON.stringify(nextClauses) !== JSON.stringify(existing.clauses) ||
        JSON.stringify(nextNotes) !== JSON.stringify(existing.rejectedNotes);
      const nextRev = changed ? existing.revision + 1 : existing.revision;
      db.prepare(
        `UPDATE item_arch_contract
            SET mode = ?,
                revision = ?,
                base_branch = ?,
                base_commit_sha = ?,
                clauses_json = ?,
                rejected_notes_json = ?,
                updated_by = ?,
                updated_at = ?
          WHERE item_id = ? AND project_id = ?`,
      ).run(
        nextMode,
        nextRev,
        nextBaseBranch,
        nextBaseSha,
        JSON.stringify(nextClauses),
        JSON.stringify(nextNotes),
        actor,
        now,
        item.id,
        proj.projectId,
      );
    }

    const saved = db
      .prepare<StoredContractRow>(
        'SELECT * FROM item_arch_contract WHERE item_id = ? AND project_id = ?',
      )
      .get(item.id, proj.projectId)!;
    return parseStoredContract(saved, proj.projectKey);
  });
}

function computeViolationSignature(keys: readonly string[]): string {
  const sorted = [...new Set(keys)].sort();
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 20);
}

export function saveItemArchWaiver(
  db: Db,
  itemId: string,
  input: {
    projectKey?: string | null;
    workspaceDir?: string | null;
    targetId: string;
    reason?: string;
    revoke?: boolean;
    actor?: Actor | string;
  },
): ItemArchitectureEvaluation {
  const item = getItem(db, itemId);
  const proj = resolveItemPrimaryProject(db, item.id, input.projectKey);
  if (!proj) {
    throw new ValidationError(`Item ${item.id} is not linked to any registered project`);
  }
  const targetId = input.targetId.trim();
  if (!targetId) throw new ValidationError('targetId cannot be empty');

  const currentEval = evaluateItemArchitectureGate(db, item.id, {
    projectKey: proj.projectKey,
    workspaceDir: input.workspaceDir,
  });
  const matchedClause = currentEval.evaluations.find((e) => e.targetId === targetId);
  if (!matchedClause) {
    throw new NotFoundError(`Architecture clause or rule '${targetId}' is not active on ${item.id}`);
  }

  withTx(db, () => {
    let existing = getItemArchContract(db, item.id, proj.projectKey);
    if (!existing) {
      existing = saveItemArchContract(db, item.id, {
        projectKey: proj.projectKey,
        workspaceDir: input.workspaceDir,
        mode: 'observe',
        actor: input.actor,
      });
    }

    let nextWaivers = existing.waivers.filter((w) => w.targetId !== targetId);
    if (!input.revoke) {
      const reason = redactText((input.reason ?? '').trim());
      if (!reason) {
        throw new ValidationError('Waiver reason cannot be empty');
      }
      const violationKeys =
        matchedClause.violations.length > 0
          ? [...new Set(matchedClause.violations.map((v) => v.key))].sort()
          : [`decision:${targetId}`];
      nextWaivers.push({
        targetId,
        reason,
        violationSignature: computeViolationSignature(violationKeys),
        waivedViolations: violationKeys,
        actor: String(input.actor ?? 'human').trim() || 'human',
        createdAt: nowIso(),
      });
    }

    db.prepare(
      `UPDATE item_arch_contract
          SET waivers_json = ?,
              revision = revision + 1,
              updated_by = ?,
              updated_at = ?
        WHERE item_id = ? AND project_id = ?`,
    ).run(
      JSON.stringify(nextWaivers),
      String(input.actor ?? 'human').trim() || 'human',
      nowIso(),
      item.id,
      proj.projectId,
    );
  });

  return evaluateItemArchitectureGate(db, item.id, {
    projectKey: proj.projectKey,
    workspaceDir: input.workspaceDir,
  });
}

export function promoteClauseToProjectRule(
  db: Db,
  itemId: string,
  clauseId: string,
  options: {
    projectKey?: string | null;
    cue?: string;
    propagation?: 'local' | 'cross_repo';
    actor?: Actor;
  } = {},
): Rule {
  const item = getItem(db, itemId);
  const proj = resolveItemPrimaryProject(db, item.id, options.projectKey);
  if (!proj) throw new ValidationError(`Item ${item.id} has no linked project`);
  const contract = getItemArchContract(db, item.id, proj.projectKey);
  const clause = contract?.clauses.find((c) => c.id === clauseId);
  if (!clause) throw new NotFoundError(`Clause '${clauseId}' not found on ${item.id}`);

  return createRule(db, {
    projectKey: proj.projectKey,
    dimension: 'inv',
    propagation: options.propagation ?? 'local',
    title: clause.title,
    cue: options.cue?.trim() || clause.id.replace(/[-_]+/g, ' '),
    cueGlobs: clause.scopeGlobs,
    checkSpec: clause,
    mechanism: `Architecture invariant promoted from ${item.id} (${clause.id}): ${clause.title}`,
    action: `Enforce architecture contract '${clause.title}' (${clause.assert.kind})`,
    scope: clause.scopeGlobs?.join(', ') || proj.projectKey,
    confidence: 'high',
    sourceBugs: [item.id],
    status: 'active',
    actor: options.actor ?? 'human',
  });
}

export interface EvaluateItemArchGateOptions {
  projectKey?: string | null;
  workspaceDir?: string | null;
  checkoutId?: number | null;
  sessionId?: string | null;
  selectedRuntimeCapabilities?: {
    id: string;
    enforcesReadOnlySandbox?: boolean;
  } | null;
  unattributableFiles?: readonly string[];
}

export function evaluateItemArchitectureGate(
  db: Db,
  itemId: string,
  options: EvaluateItemArchGateOptions = {},
): ItemArchitectureEvaluation {
  const detail = graphItemDetail(db, itemId);
  const proj = resolveItemPrimaryProject(db, detail.id, options.projectKey);
  if (!proj) {
    const emptyFp = computeCodeFingerprint(null, {});
    const compact: ItemArchGateCompact = {
      itemId: detail.id,
      mode: 'observe',
      rev: 0,
      status: 'pass',
      freshness: 'fresh',
      fail: 0,
      pending: 0,
      waived: 0,
      drilldownRef: `arch:${detail.id}`,
    };
    return {
      itemId: detail.id,
      projectKey: '',
      checkoutId: null,
      checkoutPath: null,
      branch: null,
      mode: 'observe',
      revision: 0,
      baseBranch: null,
      baseCommitSha: null,
      effectiveMergeBaseSha: null,
      currentHeadSha: null,
      codeFingerprint: emptyFp,
      archContractDigest: '',
      overallStatus: 'pass',
      freshness: 'fresh',
      staleReason: null,
      canReleaseGate: true,
      clauses: [],
      waivers: [],
      rejectedNotes: [],
      evaluations: [],
      undeclaredAddedEdges: [],
      undeclaredRemovedEdges: [],
      unattributableInScopeFiles: [],
      coverageGaps: [],
      compact,
      updatedAt: nowIso(),
    };
  }

  // Resolve target workspace directory (explicit > session worktree/cwd > project primary checkout)
  let targetDir: string | null = options.workspaceDir ? resolve(options.workspaceDir) : null;
  let sessionPreRunmark = null;
  if (!targetDir && options.sessionId && tableExists(db, 'agent_session')) {
    const matchedSession = listAgentSessions(db, { itemId: detail.id, limit: 20 }).find(
      (s) => s.sessionId === options.sessionId,
    );
    if (matchedSession) {
      const candidate = resolve(matchedSession.worktreePath ?? matchedSession.cwd);
      if (existsSync(candidate)) targetDir = candidate;
      sessionPreRunmark = matchedSession.preRunmark;
    }
  }
  if (!targetDir && tableExists(db, 'agent_session')) {
    const latestSession = listAgentSessions(db, { itemId: detail.id, limit: 5 }).find(
      (s) => s.projectKey === proj.projectKey && existsSync(resolve(s.worktreePath ?? s.cwd)),
    );
    if (latestSession) {
      targetDir = resolve(latestSession.worktreePath ?? latestSession.cwd);
      sessionPreRunmark = latestSession.preRunmark;
    }
  }
  if (!targetDir && proj.defaultCheckoutPath && existsSync(proj.defaultCheckoutPath)) {
    targetDir = resolve(proj.defaultCheckoutPath);
  }

  const contract = getItemArchContract(db, detail.id, proj.projectKey);
  const mode: ArchContractMode = contract?.mode ?? 'observe';
  const revision = contract?.revision ?? 0;
  const clauses = contract?.clauses ?? [];
  const waivers = contract?.waivers ?? [];
  const rejectedNotes = contract?.rejectedNotes ?? [];
  const waiverMap = new Map<string, ArchWaiverEntry>(waivers.map((w) => [w.targetId, w]));

  const projectRecord = requireProject(db, proj.projectKey);
  let curSnapshot: ParsedSnapshotData;
  let curRunmark: ReturnType<typeof captureWorkspaceRunmark>;
  if (targetDir && existsSync(targetDir)) {
    const loaded = loadOrScanWorkspaceSnapshot(db, {
      projectId: projectRecord.id,
      checkoutId: options.checkoutId ?? null,
      workspaceDir: targetDir,
    });
    curSnapshot = loaded.snapshot;
    curRunmark = loaded.runmark;
  } else {
    curRunmark = captureWorkspaceRunmark(targetDir ?? '');
    curSnapshot = {
      id: null,
      headSha: null,
      codeFingerprint: curRunmark.codeFingerprint ?? computeCodeFingerprint(null, {}),
      fileCount: 0,
      reusedFileCount: 0,
      rescannedFileCount: 0,
      scanDurationMs: 0,
      files: [],
      modules: [],
      moduleEdges: [],
      fileEdges: [],
      builtinImports: [],
      coverageGaps: [
        {
          path: '.',
          reason: 'unreadable',
          detail: 'No accessible local Git checkout for project',
        },
      ],
      capturedAt: nowIso(),
    };
  }

  const workspaceAvailable = Boolean(
    targetDir &&
      existsSync(targetDir) &&
      (curRunmark.headSha !== null ||
        runGit(targetDir, ['rev-parse', '--is-inside-work-tree']).stdout.trim() === 'true'),
  );
  if (!workspaceAvailable && !curSnapshot.coverageGaps.some((g) => g.path === '.')) {
    curSnapshot = {
      ...curSnapshot,
      coverageGaps: [
        {
          path: '.',
          reason: 'unreadable',
          detail: 'No accessible local Git checkout for project',
        },
        ...curSnapshot.coverageGaps,
      ],
    };
  }

  const currentFp =
    curRunmark.codeFingerprint ??
    computeCodeFingerprint(curRunmark.headSha, curRunmark.dirtyFileHashes);

  const hasExplicitContractBase = Boolean(
    contract?.baseCommitSha || sessionPreRunmark?.headSha || contract?.baseBranch,
  );
  const baseBranch =
    contract?.baseBranch ??
    (proj.defaultBranch?.trim() || detectExistingDefaultBranch(targetDir, null) || 'main');
  const rawBaseRef =
    contract?.baseCommitSha ??
    sessionPreRunmark?.headSha ??
    (hasExplicitContractBase
      ? baseBranch
      : proj.defaultBranch?.trim() || detectExistingDefaultBranch(targetDir, baseBranch) || baseBranch);
  const effectiveMergeBaseSha = workspaceAvailable
    ? resolveMergeBaseSha(targetDir!, curRunmark.headSha, rawBaseRef)
    : null;

  const baseSnapshot =
    workspaceAvailable && effectiveMergeBaseSha
      ? loadOrScanCommitSnapshot(db, {
          projectId: projectRecord.id,
          repoDir: targetDir!,
          commitRef: effectiveMergeBaseSha,
        })
      : null;

  // Determine session-attributed changed & unattributable files
  let changedFiles: string[] = Object.keys(curRunmark.dirtyFileHashes);
  let unattributableFiles: string[] = [...(options.unattributableFiles ?? [])];
  if (targetDir && existsSync(targetDir)) {
    if (sessionPreRunmark) {
      const wsDiff = diffWorkspaceRunmark(targetDir, sessionPreRunmark);
      changedFiles = wsDiff.allChangedFiles;
      for (const uf of wsDiff.unattributableFiles) {
        if (!unattributableFiles.includes(uf)) unattributableFiles.push(uf);
      }
    } else if (effectiveMergeBaseSha && curRunmark.headSha && effectiveMergeBaseSha !== curRunmark.headSha) {
      const gitDiffNames = runGit(targetDir, [
        'diff',
        '--name-only',
        effectiveMergeBaseSha,
        curRunmark.headSha,
      ]);
      if (gitDiffNames.ok) {
        const fromGit = gitDiffNames.stdout
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
        changedFiles = [...new Set([...changedFiles, ...fromGit])].sort();
      }
    }
  }

  // Select applicable project-level structured guardrail rules:
  // - Structural boundary rules (`forbid_builtin_modules`, `forbid_module_edge`) ALWAYS apply on the project.
  // - Behavioral/runtime rules (`command_with_test_anchor`, `require_readonly_capability`) apply when their
  //   cues or scopeGlobs match this item's text or touched files.
  const allProjectGuardrails = listActiveArchitectureRules(db, proj.projectKey);
  const itemTextForCue = [detail.id, detail.title, detail.description, detail.acceptance ?? ''].join('\n');
  const selectedBundle = selectRulesForRunContext(db, {
    projectKey: proj.projectKey,
    itemId: detail.id,
    queryText: itemTextForCue,
    targetPaths: changedFiles,
  });
  const inlineRuleIds = new Set(selectedBundle.inlineRules.map((r) => r.id));
  const applicableRules = allProjectGuardrails.filter((rule) => {
    const spec = rule.checkSpec!;
    if (
      spec.assert.kind === 'forbid_builtin_modules' ||
      spec.assert.kind === 'forbid_module_edge' ||
      spec.assert.kind === 'require_module_edge' ||
      spec.assert.kind === 'remove_module_edge'
    ) {
      return true;
    }
    const globs = [...(spec.scopeGlobs ?? []), ...(rule.cueGlobs ?? [])];
    if (globs.length > 0 && changedFiles.some((f) => matchesArchGlobs(f, globs))) {
      return true;
    }
    return inlineRuleIds.has(rule.id) || (selectedBundle.cueScores[rule.id] ?? 0) >= 2;
  });

  // Detect conflicting edge assertions on the same (fromModule, toModule) pair
  const edgeIntentMap = new Map<string, Set<string>>();
  const allEntries: Array<{
    targetId: string;
    source: 'rule' | 'item_clause';
    ruleId?: number;
    clauseId?: string;
    spec: ArchCheckSpec;
  }> = [
    ...applicableRules.map((r) => ({
      targetId: `rule:${r.id}`,
      source: 'rule' as const,
      ruleId: r.id,
      spec: r.checkSpec!,
    })),
    ...clauses.map((c) => ({
      targetId: `clause:${c.id}`,
      source: 'item_clause' as const,
      clauseId: c.id,
      spec: c,
    })),
  ];

  for (const entry of allEntries) {
    const a = entry.spec.assert;
    if (
      a.kind === 'forbid_module_edge' ||
      a.kind === 'require_module_edge' ||
      a.kind === 'remove_module_edge'
    ) {
      const key = `${a.fromModule} -> ${a.toModule}`;
      const set = edgeIntentMap.get(key) ?? new Set<string>();
      set.add(a.kind === 'require_module_edge' ? 'require' : 'forbid_or_remove');
      edgeIntentMap.set(key, set);
    }
  }

  const archContractDigest =
    computeItemArchContractDigest(db, detail.id, proj.projectKey) ?? '';

  let anyStale = false;
  const staleReasons: string[] = [];
  if (mode === 'enforce' && workspaceAvailable && curRunmark.headSha) {
    if (!effectiveMergeBaseSha) {
      anyStale = true;
      staleReasons.push(
        `Base reference '${rawBaseRef}' could not be resolved in repository; select a valid base branch or commit`,
      );
    } else if (!baseSnapshot) {
      anyStale = true;
      staleReasons.push(
        `Baseline commit '${effectiveMergeBaseSha.slice(0, 8)}' snapshot could not be loaded from Git object store`,
      );
    }
  }

  const unattributableInScopeSet = new Set<string>();
  const evaluations: ArchClauseEvaluation[] = [];

  for (const entry of allEntries) {
    const { targetId, source, ruleId, clauseId, spec } = entry;
    const assert = spec.assert;
    const waiver = waiverMap.get(targetId) ?? null;
    let status: ArchEvalStatus = 'pass';
    let clauseFreshness: 'fresh' | 'stale' = 'fresh';
    let summary = 'Satisfied';
    const violations: ArchViolationItem[] = [];
    let baselineDebtCount = 0;

    // 1. Check direct intent conflict
    if (
      assert.kind === 'forbid_module_edge' ||
      assert.kind === 'require_module_edge' ||
      assert.kind === 'remove_module_edge'
    ) {
      const intents = edgeIntentMap.get(`${assert.fromModule} -> ${assert.toModule}`);
      if (intents && intents.size > 1) {
        status = 'pending_decision';
        summary = `Conflicting architecture assertions on ${assert.fromModule} -> ${assert.toModule} (both require and forbid/remove are active)`;
        violations.push({
          detail: summary,
          key: `conflict:${assert.fromModule}->${assert.toModule}`,
        });
      }
    }

    // 2. Evaluate specific deterministic assertion kind
    if (status !== 'pending_decision' && !workspaceAvailable && mode === 'enforce') {
      const canCheckWithoutWorkspace =
        assert.kind === 'require_readonly_capability' &&
        Boolean(options.selectedRuntimeCapabilities);
      if (!canCheckWithoutWorkspace) {
        status = 'pending_decision';
        summary = 'No accessible local Git checkout to verify enforced architecture clause';
        violations.push({
          detail: summary,
          key: 'workspace_unavailable',
        });
      }
    }

    if (status !== 'pending_decision') {
      if (assert.kind === 'forbid_builtin_modules') {
        const includeTypes = assert.includeTypeImports !== false;
        const includeDynamic = assert.includeDynamicLiterals !== false;

        const filterHits = (hits: RawArchScanResult['builtinImports']) =>
          hits.filter((h) => {
            if (!matchesArchGlobs(h.file, spec.scopeGlobs)) return false;
            if (!includeTypes && h.typeOnly) return false;
            if (!includeDynamic && (h.kind === 'dynamic_import' || h.kind === 'require')) return false;
            return true;
          });

        const baseHits = baseSnapshot ? filterHits(baseSnapshot.builtinImports) : [];
        const baseKeys = new Set(baseHits.map((h) => `${h.file}::builtin::${h.specifier}`));
        const curHits = filterHits(curSnapshot.builtinImports);

        for (const h of curHits) {
          const key = `${h.file}::builtin::${h.specifier}`;
          if (baseKeys.has(key)) {
            baselineDebtCount += 1;
            continue;
          }
          violations.push({
            file: h.file,
            line: h.line,
            detail: `Forbidden Node.js built-in module '${h.specifier}' (${h.kind}${h.typeOnly ? ', type-only' : ''})`,
            key,
          });
          if (unattributableFiles.includes(h.file)) {
            unattributableInScopeSet.add(h.file);
          }
        }

        if (violations.length > 0) {
          if (violations.some((v) => v.file && unattributableFiles.includes(v.file))) {
            status = 'pending_decision';
            summary = `${violations.length} built-in import hit(s) in unattributable dirty file(s); confirm attribution`;
          } else {
            status = 'fail';
            const first = violations[0]!;
            summary = `${first.file}:${first.line} imports '${curHits.find((h) => h.file === first.file && h.line === first.line)?.specifier ?? 'builtin'}' (${violations.length} violation(s))`;
          }
        } else {
          // Verify no coverage gap inside scopeGlobs prevents complete proof
          const scopedGaps = curSnapshot.coverageGaps.filter(
            (g) =>
              g.reason !== 'unresolved_relative' &&
              gapTouchesGlobs(g.path, spec.scopeGlobs),
          );
          if (scopedGaps.length > 0) {
            status = 'fail';
            for (const g of scopedGaps) {
              violations.push({
                file: g.path,
                line: g.line,
                detail: `Incomplete scan coverage in protected scope (${g.reason}${g.detail ? `: ${g.detail}` : ''})`,
                key: `${g.path}::gap::${g.reason}`,
              });
            }
            summary = `Incomplete scan coverage on ${scopedGaps[0]!.path} (${scopedGaps[0]!.reason})`;
          } else {
            summary =
              baselineDebtCount > 0
                ? `No new violations (${baselineDebtCount} pre-existing baseline hit(s) unchanged)`
                : '0 Node.js built-in imports in protected scope';
          }
        }
      } else if (assert.kind === 'forbid_module_edge') {
        const allowTypeOnly = assert.allowTypeOnly === true;
        const matchEdge = (fe: ArchFileEdge) =>
          moduleMatchesPattern(fe.fromModule, assert.fromModule) &&
          moduleMatchesPattern(fe.toModule, assert.toModule) &&
          !(allowTypeOnly && fe.typeOnly) &&
          matchesArchGlobs(fe.fromFile, spec.scopeGlobs);

        const baseFileEdges = baseSnapshot ? baseSnapshot.fileEdges.filter(matchEdge) : [];
        const baseKeys = new Set(baseFileEdges.map((fe) => `${fe.fromFile}->${fe.toFile}`));
        const curFileEdges = curSnapshot.fileEdges.filter(matchEdge);

        for (const fe of curFileEdges) {
          const key = `${fe.fromFile}->${fe.toFile}`;
          if (baseKeys.has(key)) {
            baselineDebtCount += 1;
            continue;
          }
          violations.push({
            file: fe.fromFile,
            line: fe.line,
            detail: `Forbidden module dependency ${fe.fromModule} -> ${fe.toModule} (${fe.fromFile}:${fe.line} -> ${fe.toFile})`,
            key,
          });
          if (unattributableFiles.includes(fe.fromFile)) {
            unattributableInScopeSet.add(fe.fromFile);
          }
        }

        if (violations.length > 0) {
          status = violations.some((v) => v.file && unattributableFiles.includes(v.file))
            ? 'pending_decision'
            : 'fail';
          summary = `Introduced ${violations.length} forbidden dependency reference(s) from ${assert.fromModule} to ${assert.toModule}`;
        } else {
          const scopedGaps = curSnapshot.coverageGaps.filter(
            (g) =>
              g.reason !== 'unresolved_relative' &&
              gapTouchesModule(g.path, assert.fromModule) &&
              gapTouchesGlobs(g.path, spec.scopeGlobs),
          );
          if (scopedGaps.length > 0) {
            status = 'fail';
            for (const g of scopedGaps) {
              violations.push({
                file: g.path,
                line: g.line,
                detail: `Incomplete scan coverage in ${assert.fromModule} (${g.reason}${g.detail ? `: ${g.detail}` : ''})`,
                key: `${g.path}::gap::${g.reason}`,
              });
            }
            summary = `Incomplete scan coverage on ${scopedGaps[0]!.path} (${scopedGaps[0]!.reason})`;
          } else {
            summary =
              baselineDebtCount > 0
                ? `No new forbidden references (${baselineDebtCount} baseline reference(s) unchanged)`
                : `No ${assert.fromModule} -> ${assert.toModule} references`;
          }
        }
      } else if (assert.kind === 'require_module_edge') {
        const matching = curSnapshot.fileEdges.filter(
          (fe) =>
            moduleMatchesPattern(fe.fromModule, assert.fromModule) &&
            moduleMatchesPattern(fe.toModule, assert.toModule),
        );
        const existedInBase = Boolean(
          baseSnapshot?.fileEdges.some(
            (fe) =>
              moduleMatchesPattern(fe.fromModule, assert.fromModule) &&
              moduleMatchesPattern(fe.toModule, assert.toModule),
          ),
        );
        if (matching.length === 0) {
          status = 'fail';
          violations.push({
            detail: `Required module edge ${assert.fromModule} -> ${assert.toModule} is missing`,
            key: `missing_edge:${assert.fromModule}->${assert.toModule}`,
          });
          summary = `Expected dependency ${assert.fromModule} -> ${assert.toModule} was not found`;
        } else {
          summary = existedInBase
            ? `${assert.fromModule} -> ${assert.toModule} present (${matching.length} file ref(s), already existed in baseline)`
            : `${assert.fromModule} -> ${assert.toModule} verified (${matching.length} file ref(s))`;
        }
      } else if (assert.kind === 'remove_module_edge') {
        const remaining = curSnapshot.fileEdges.filter(
          (fe) =>
            moduleMatchesPattern(fe.fromModule, assert.fromModule) &&
            moduleMatchesPattern(fe.toModule, assert.toModule),
        );
        if (remaining.length > 0) {
          status = 'fail';
          for (const fe of remaining) {
            violations.push({
              file: fe.fromFile,
              line: fe.line,
              detail: `Remaining reference ${fe.fromFile}:${fe.line} -> ${fe.toFile}`,
              key: `${fe.fromFile}->${fe.toFile}`,
            });
          }
          summary = `${remaining.length} file reference(s) still keep ${assert.fromModule} -> ${assert.toModule} alive (e.g. ${remaining[0]!.fromFile}:${remaining[0]!.line})`;
        } else {
          const scopedGaps = curSnapshot.coverageGaps.filter(
            (g) =>
              g.reason !== 'unresolved_relative' &&
              gapTouchesModule(g.path, assert.fromModule),
          );
          if (scopedGaps.length > 0) {
            status = 'fail';
            for (const g of scopedGaps) {
              violations.push({
                file: g.path,
                line: g.line,
                detail: `Incomplete scan coverage in ${assert.fromModule} prevents proving edge removal (${g.reason}${g.detail ? `: ${g.detail}` : ''})`,
                key: `${g.path}::gap::${g.reason}`,
              });
            }
            summary = `Incomplete scan coverage on ${scopedGaps[0]!.path} (${scopedGaps[0]!.reason})`;
          } else {
            summary = `All ${assert.fromModule} -> ${assert.toModule} references removed`;
          }
        }
      } else if (assert.kind === 'command_with_test_anchor') {
        // 1. Check test file & anchor text + anti-tamper flags in current workspace
        const testContent =
          targetDir && existsSync(targetDir)
            ? readRegularFileInsideRoot(targetDir, assert.testFile)
            : null;
        if (!testContent) {
          status = 'fail';
          violations.push({
            file: assert.testFile,
            detail: `Required test file '${assert.testFile}' is missing or unreadable`,
            key: `test_missing:${assert.testFile}`,
          });
        } else {
          if (!testContent.includes(assert.anchorText)) {
            status = 'fail';
            violations.push({
              file: assert.testFile,
              detail: `Test anchor '${assert.anchorText}' not found in ${assert.testFile}`,
              key: `anchor_missing:${assert.testFile}::${assert.anchorText}`,
            });
          }
          if (SKIP_TEST_MARKER_RE.test(testContent) || FORCED_EXIT_ZERO_RE.test(testContent)) {
            status = 'fail';
            violations.push({
              file: assert.testFile,
              detail: `Test file ${assert.testFile} contains .skip/.only/.todo or forced process.exit(0)`,
              key: `test_tampered:${assert.testFile}`,
            });
          } else if (targetDir && existsSync(targetDir)) {
            const diffBase = effectiveMergeBaseSha ?? 'HEAD';
            const testDiff = runGit(targetDir, [
              'diff',
              '--no-ext-diff',
              '--no-color',
              diffBase,
              '--',
              assert.testFile,
            ]);
            if (testDiff.ok && testDiff.stdout.trim()) {
              const hackFlags = detectRewardHackFlags(testDiff.stdout);
              if (
                hackFlags.includes('added_test_skip') ||
                hackFlags.includes('deleted_test_assertions') ||
                hackFlags.includes('forced_pass_exit')
              ) {
                status = 'fail';
                violations.push({
                  file: assert.testFile,
                  detail: `Test anti-tamper check flagged ${hackFlags.join(', ')} on ${assert.testFile}`,
                  key: `test_reward_hack:${assert.testFile}`,
                });
              }
            }
          }
        }

        // 2. Check attested whole-command TrustedCommandSpec pass matching current codeFingerprint
        const checks = detail.verificationChecks ?? [];
        const matchingChecks = checks.filter((c) => {
          if (c.attestationTier !== 'host_attested' && c.attestationTier !== 'hook_attested') {
            return false;
          }
          const cmdKind = c.commandSpec?.kind ?? (c.checkName.toLowerCase().includes('test') ? 'test' : 'check');
          if (cmdKind !== assert.trustedCommandKind) return false;
          if (assert.commandLabel && c.checkName !== assert.commandLabel && c.commandSpec?.label !== assert.commandLabel) {
            return false;
          }
          return true;
        });

        const freshPass = matchingChecks.find(
          (c) => c.result === 'passed' && c.codeFingerprint === currentFp,
        );
        const staleOrDrifted = matchingChecks.find(
          (c) =>
            c.result === 'stale' ||
            (c.result === 'passed' && c.codeFingerprint && c.codeFingerprint !== currentFp),
        );
        const explicitFail = matchingChecks.find(
          (c) => c.result === 'failed' && c.codeFingerprint === currentFp,
        );

        if (status !== 'fail') {
          if (freshPass) {
            summary = `Attested '${freshPass.checkName}' passed at fingerprint ${currentFp.slice(0, 8)} & anchor '${assert.anchorText}' verified`;
          } else if (explicitFail) {
            status = 'fail';
            violations.push({
              file: assert.testFile,
              detail: `Trusted command '${explicitFail.checkName}' failed at current fingerprint`,
              key: `cmd_failed:${assert.trustedCommandKind}`,
            });
            summary = `Trusted command '${explicitFail.checkName}' failed`;
          } else if (staleOrDrifted) {
            clauseFreshness = 'stale';
            anyStale = true;
            const reason = `Verification '${staleOrDrifted.checkName}' is stale against current workspace fingerprint`;
            if (!staleReasons.includes(reason)) staleReasons.push(reason);
            status = 'fail';
            violations.push({
              file: assert.testFile,
              detail: reason,
              key: `cmd_stale:${assert.trustedCommandKind}`,
            });
            summary = reason;
          } else {
            status = 'fail';
            violations.push({
              file: assert.testFile,
              detail: `No fresh host_attested/hook_attested '${assert.trustedCommandKind}' verification recorded for current code fingerprint`,
              key: `cmd_unattested:${assert.trustedCommandKind}`,
            });
            summary = `Awaiting attested '${assert.trustedCommandKind}' verification run for current workspace`;
          }
        } else {
          summary = violations[0]?.detail ?? 'Behavioral test anchor check failed';
        }
      } else if (assert.kind === 'require_readonly_capability') {
        const rtCap = options.selectedRuntimeCapabilities;
        const unsandboxedAdapterFiles: string[] = [];
        if (targetDir && existsSync(targetDir)) {
          const adapterGlobs = assert.adapterGlobs ?? ['src/runtime/adapters/**/*.ts'];
          const candidatePaths = [
            ...new Set([
              ...curSnapshot.files,
              ...changedFiles,
            ]),
          ].filter((p) => matchesArchGlobs(p, adapterGlobs));

          for (const rel of candidatePaths) {
            const content = readRegularFileInsideRoot(targetDir, rel);
            if (!content) continue;
            if (
              content.includes('enforcesReadOnlySandbox: false') &&
              content.includes("actual: 'full-access'")
            ) {
              unsandboxedAdapterFiles.push(rel);
            }
          }
        }

        if (rtCap && rtCap.enforcesReadOnlySandbox === false) {
          status = 'pending_decision';
          const normalizedId = rtCap.id.toLowerCase();
          const matchedAdapterFile = unsandboxedAdapterFiles.find((rel) => {
            const baseName = (rel.split('/').pop() ?? '').replace(/\.[^.]+$/, '').toLowerCase();
            return baseName === normalizedId || baseName.includes(normalizedId);
          });
          const violationKey = matchedAdapterFile
            ? `readonly_adapter:${matchedAdapterFile}`
            : `readonly_cap:${rtCap.id}`;
          violations.push({
            ...(matchedAdapterFile ? { file: matchedAdapterFile } : {}),
            detail: `Runtime '${rtCap.id}' reports enforcesReadOnlySandbox=false for read-only stage '${assert.stage ?? 'review'}'`,
            key: violationKey,
          });
          summary = `Runtime '${rtCap.id}' lacks physical read-only sandbox; decide whether to reject pre-launch or waive with post-run Runmark guard`;
        } else if (unsandboxedAdapterFiles.length > 0) {
          status = 'pending_decision';
          for (const rel of unsandboxedAdapterFiles) {
            violations.push({
              file: rel,
              detail: `${rel} declares enforcesReadOnlySandbox=false and runs read-only stages in full-access mode`,
              key: `readonly_adapter:${rel}`,
            });
          }
          summary = `${violations.length} runtime adapter(s) execute read-only stages with full-access; confirm pre-launch block or waive for post-run Runmark detection`;
        } else {
          summary = 'Read-only sandbox capability invariant satisfied';
        }
      }
    }

    // 3. Apply explicit human waiver if all current violations are covered by the waiver's violation set
    if ((status === 'fail' || status === 'pending_decision') && waiver) {
      const waivedSet = new Set(waiver.waivedViolations);
      const currentKeys =
        violations.length > 0 ? violations.map((v) => v.key) : [`decision:${targetId}`];
      const allCovered = currentKeys.every((k) => waivedSet.has(k));
      if (allCovered) {
        status = 'waived';
        summary = `Waived by ${waiver.actor}: ${waiver.reason}`;
      }
    }

    evaluations.push({
      targetId,
      source,
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(clauseId !== undefined ? { clauseId } : {}),
      title: spec.title,
      spec,
      status,
      freshness: clauseFreshness,
      summary,
      violations,
      baselineDebtCount,
      waiver: status === 'waived' ? waiver : null,
    });
  }

  // Zero-click built-in baseline anti-regression guardrails (active automatically without manual Rule setup):
  // 1. `builtin:foundation-one-way`: core foundation modules must not add new reverse imports to upper layers.
  // 2. `builtin:no-new-cycle`: modules without mutual cycles in baseline must not form new A <-> B cycles.
  // 3. `builtin:shared-no-node`: isomorphic shared modules in repos with web frontends must not add `node:*`.
  // Explicit rules/clauses always take precedence so a single violation is never double-blocked across two targets.
  if (workspaceAvailable && curSnapshot.modules.length >= 2) {
    const explicitEntries = allEntries;
    const isEdgeExplicitlyCovered = (fromMod: string, toMod: string, fromFile: string, typeOnly: boolean): boolean =>
      explicitEntries.some((en) => {
        const a = en.spec.assert;
        if (
          a.kind !== 'forbid_module_edge' &&
          a.kind !== 'remove_module_edge' &&
          a.kind !== 'require_module_edge'
        ) {
          return false;
        }
        if (!moduleMatchesPattern(fromMod, a.fromModule) || !moduleMatchesPattern(toMod, a.toModule)) {
          return false;
        }
        if (a.kind === 'forbid_module_edge') {
          if (a.allowTypeOnly === true && typeOnly) return false;
          return matchesArchGlobs(fromFile, en.spec.scopeGlobs);
        }
        return true;
      });

    const isBuiltinFileExplicitlyCovered = (file: string, typeOnly: boolean): boolean =>
      explicitEntries.some((en) => {
        const a = en.spec.assert;
        if (a.kind !== 'forbid_builtin_modules') return false;
        if (a.includeTypeImports === false && typeOnly) return false;
        return matchesArchGlobs(file, en.spec.scopeGlobs);
      });

    const finalizeBuiltinEval = (params: {
      targetId: string;
      spec: ArchCheckSpec;
      violations: ArchViolationItem[];
      baselineDebtCount: number;
      passSummary: string;
      failSummary: string;
    }): ArchClauseEvaluation => {
      const waiver = waiverMap.get(params.targetId) ?? null;
      let status: ArchEvalStatus = 'pass';
      let summary = params.passSummary;
      if (params.violations.length > 0) {
        const hasUnattr = params.violations.some((v) => v.file && unattributableFiles.includes(v.file));
        if (hasUnattr) {
          status = 'pending_decision';
          for (const v of params.violations) {
            if (v.file && unattributableFiles.includes(v.file)) {
              unattributableInScopeSet.add(v.file);
            }
          }
          summary = `${params.violations.length} built-in guardrail hit(s) in unattributable dirty file(s); confirm attribution`;
        } else {
          status = 'fail';
          summary = params.failSummary;
        }
      }
      if ((status === 'fail' || status === 'pending_decision') && waiver) {
        const waivedSet = new Set(waiver.waivedViolations);
        const currentKeys = params.violations.map((v) => v.key);
        if (currentKeys.length > 0 && currentKeys.every((k) => waivedSet.has(k))) {
          status = 'waived';
          summary = `Waived by ${waiver.actor}: ${waiver.reason}`;
        }
      }
      return {
        targetId: params.targetId,
        source: 'builtin_guard',
        clauseId: params.targetId,
        title: params.spec.title,
        spec: params.spec,
        status,
        freshness: 'fresh',
        summary,
        violations: params.violations,
        baselineDebtCount: params.baselineDebtCount,
        waiver: status === 'waived' ? waiver : null,
      };
    };

    const claimedBuiltinFileEdgeKeys = new Set<string>();
    const refModules =
      baseSnapshot && baseSnapshot.modules.length >= 2 ? baseSnapshot.modules : curSnapshot.modules;
    const refLayerMap = new Map(refModules.map((m) => [m.id, classifyArchModuleLayer(m)]));
    const foundationIds = new Set(
      [...refLayerMap.entries()].filter(([, l]) => l === 'foundation').map(([id]) => id),
    );
    const upperIds = new Set<string>(
      [...refLayerMap.entries()]
        .filter(([, l]) => l === 'entry' || l === 'capability')
        .map(([id]) => id),
    );
    for (const m of curSnapshot.modules) {
      if (!refLayerMap.has(m.id)) {
        const l = classifyArchModuleLayer(m);
        if (l === 'entry' || l === 'capability') upperIds.add(m.id);
      }
    }

    const baseFileEdgeKeySet = new Set(
      (baseSnapshot?.fileEdges ?? []).map((fe) => `${fe.fromFile}->${fe.toFile}`),
    );
    const baseModEdgeKeySet = new Set(
      (baseSnapshot?.moduleEdges ?? []).map((e) => `${e.fromModule}->${e.toModule}`),
    );

    // Built-in Guard #1: One-way core foundation (no new upward reverse dependencies)
    if (foundationIds.size > 0 && upperIds.size > 0) {
      const fViolations: ArchViolationItem[] = [];
      let fDebt = 0;
      if (baseSnapshot) {
        for (const fe of curSnapshot.fileEdges) {
          if (!foundationIds.has(fe.fromModule) || !upperIds.has(fe.toModule)) continue;
          if (isEdgeExplicitlyCovered(fe.fromModule, fe.toModule, fe.fromFile, fe.typeOnly)) continue;
          const fileEdgeKey = `${fe.fromFile}->${fe.toFile}`;
          if (
            baseFileEdgeKeySet.has(fileEdgeKey) ||
            baseModEdgeKeySet.has(`${fe.fromModule}->${fe.toModule}`)
          ) {
            fDebt += 1;
            continue;
          }
          claimedBuiltinFileEdgeKeys.add(fileEdgeKey);
          fViolations.push({
            file: fe.fromFile,
            line: fe.line,
            detail: `Foundation module '${fe.fromModule}' newly imports upper-layer module '${fe.toModule}' (${fe.fromFile}:${fe.line} -> ${fe.toFile})`,
            key: `builtin_foundation:${fileEdgeKey}`,
          });
        }
      }
      const sampleBase = [...foundationIds][0]!;
      const sampleUpper = [...upperIds][0]!;
      evaluations.push(
        finalizeBuiltinEval({
          targetId: 'builtin:foundation-one-way',
          spec: {
            id: 'builtin:foundation-one-way',
            title: 'Auto-Guard: Core foundation stays one-way (no reverse imports to upper layers)',
            assert: { kind: 'forbid_module_edge', fromModule: sampleBase, toModule: sampleUpper },
          },
          violations: fViolations,
          baselineDebtCount: fDebt,
          passSummary:
            fDebt > 0
              ? `No new upward foundation leaks (${fDebt} baseline ref(s) unchanged)`
              : `Protected ${foundationIds.size} foundation module(s) from upward coupling`,
          failSummary:
            fViolations.length > 0
              ? `Introduced ${fViolations.length} upward reverse import(s) from core foundation (e.g. ${fViolations[0]!.file}:${fViolations[0]!.line})`
              : 'Foundation boundary violated',
        }),
      );
    }

    // Built-in Guard #2: No newly created A <-> B bidirectional module cycles
    {
      const isVirtualEntry = (id: string) => /(^|\/)entry$/i.test(id);
      const curModEdgeKeySet = new Set(
        curSnapshot.moduleEdges.map((e) => `${e.fromModule}->${e.toModule}`),
      );
      const cViolations: ArchViolationItem[] = [];
      let cDebt = 0;

      if (baseSnapshot) {
        const seenPairs = new Set<string>();
        for (const e of curSnapshot.moduleEdges) {
          if (e.fromModule === e.toModule) continue;
          if (isVirtualEntry(e.fromModule) || isVirtualEntry(e.toModule)) continue;
          if (!curModEdgeKeySet.has(`${e.toModule}->${e.fromModule}`)) continue;
          const [modA, modB] =
            e.fromModule < e.toModule ? [e.fromModule, e.toModule] : [e.toModule, e.fromModule];
          const pairKey = `${modA}::${modB}`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);

          const aToBInBase = baseModEdgeKeySet.has(`${modA}->${modB}`);
          const bToAInBase = baseModEdgeKeySet.has(`${modB}->${modA}`);
          if (aToBInBase && bToAInBase) {
            cDebt += 1;
            continue;
          }

          const newDirections: Array<[string, string]> = [];
          if (!aToBInBase && bToAInBase) {
            newDirections.push([modA, modB]);
          } else if (!bToAInBase && aToBInBase) {
            newDirections.push([modB, modA]);
          } else {
            const countAB =
              curSnapshot.moduleEdges.find((x) => x.fromModule === modA && x.toModule === modB)
                ?.fileCount ?? 0;
            const countBA =
              curSnapshot.moduleEdges.find((x) => x.fromModule === modB && x.toModule === modA)
                ?.fileCount ?? 0;
            newDirections.push(countAB <= countBA ? [modA, modB] : [modB, modA]);
          }

          for (const [fromMod, toMod] of newDirections) {
            for (const fe of curSnapshot.fileEdges) {
              if (fe.fromModule !== fromMod || fe.toModule !== toMod) continue;
              const fileEdgeKey = `${fe.fromFile}->${fe.toFile}`;
              if (claimedBuiltinFileEdgeKeys.has(fileEdgeKey)) continue;
              if (isEdgeExplicitlyCovered(fe.fromModule, fe.toModule, fe.fromFile, fe.typeOnly)) {
                continue;
              }
              cViolations.push({
                file: fe.fromFile,
                line: fe.line,
                detail: `New cyclic dependency ${modA} <-> ${modB} introduced by ${fe.fromFile}:${fe.line} -> ${fe.toFile}`,
                key: `builtin_cycle:${fileEdgeKey}`,
              });
            }
          }
        }
      }

      const firstMod = curSnapshot.modules[0]!.id;
      const secondMod = curSnapshot.modules[1]!.id;
      evaluations.push(
        finalizeBuiltinEval({
          targetId: 'builtin:no-new-cycle',
          spec: {
            id: 'builtin:no-new-cycle',
            title: 'Auto-Guard: Forbid newly introduced bidirectional module cycles (A <-> B)',
            assert: { kind: 'forbid_module_edge', fromModule: secondMod, toModule: firstMod },
          },
          violations: cViolations,
          baselineDebtCount: cDebt,
          passSummary:
            cDebt > 0
              ? `0 new module cycles (${cDebt} pre-existing cycle pair(s) unchanged)`
              : '0 bidirectional module cycles introduced',
          failSummary:
            cViolations.length > 0
              ? `Introduced new bidirectional module cycle (${cViolations[0]!.detail})`
              : 'New module cycle detected',
        }),
      );
    }

    // Built-in Guard #3: Isomorphic shared layer stays free of new `node:*` built-in imports
    const hasFrontendWeb = curSnapshot.modules.some((m) => isFrontendWebModuleId(m.id));
    const sharedMods = curSnapshot.modules.filter((m) => isSharedIsomorphicModuleId(m.id));
    if (hasFrontendWeb && sharedMods.length > 0) {
      const sharedGlobs = sharedMods.map((m) => `${m.id}/**`);
      const unguardedProbe = sharedMods.some(
        (m) => !isBuiltinFileExplicitlyCovered(`${m.id}/__probe__.ts`, false),
      );
      if (unguardedProbe) {
        const sViolations: ArchViolationItem[] = [];
        let sDebt = 0;
        if (baseSnapshot) {
          const baseKeys = new Set(
            baseSnapshot.builtinImports
              .filter((h) => matchesArchGlobs(h.file, sharedGlobs))
              .map((h) => `${h.file}::builtin::${h.specifier}`),
          );
          for (const h of curSnapshot.builtinImports) {
            if (!matchesArchGlobs(h.file, sharedGlobs)) continue;
            if (isBuiltinFileExplicitlyCovered(h.file, h.typeOnly)) continue;
            const hitKey = `${h.file}::builtin::${h.specifier}`;
            if (baseKeys.has(hitKey)) {
              sDebt += 1;
              continue;
            }
            sViolations.push({
              file: h.file,
              line: h.line,
              detail: `Isomorphic shared module '${h.moduleId}' newly imports Node built-in '${h.specifier}'`,
              key: hitKey,
            });
          }
        }
        evaluations.push(
          finalizeBuiltinEval({
            targetId: 'builtin:shared-no-node',
            spec: {
              id: 'builtin:shared-no-node',
              title: `Auto-Guard: Keep isomorphic shared layer (${sharedMods.map((m) => m.id).join(', ')}) free of Node built-ins`,
              scopeGlobs: sharedGlobs,
              assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
            },
            violations: sViolations,
            baselineDebtCount: sDebt,
            passSummary:
              sDebt > 0
                ? `No new Node built-ins in shared layer (${sDebt} baseline hit(s) unchanged)`
                : '0 Node built-in imports in isomorphic shared layer',
            failSummary:
              sViolations.length > 0
                ? `${sViolations[0]!.file}:${sViolations[0]!.line} newly imports Node built-in into shared layer`
                : 'Node built-in imported in shared layer',
          }),
        );
      }
    }
  }

  // Reverse structural check: undeclared added & removed cross-module edges vs baseline
  const declaredAddedPairs = clauses
    .filter((c) => c.assert.kind === 'require_module_edge')
    .map((c) => c.assert as { fromModule: string; toModule: string });
  const declaredRemovedPairs = clauses
    .filter((c) => c.assert.kind === 'remove_module_edge')
    .map((c) => c.assert as { fromModule: string; toModule: string });

  let undeclaredAddedEdges: ArchModuleEdge[] = [];
  let undeclaredRemovedEdges: ArchModuleEdge[] = [];
  if (baseSnapshot) {
    const baseEdgeMap = new Map(
      baseSnapshot.moduleEdges.map((e) => [`${e.fromModule} -> ${e.toModule}`, e]),
    );
    const curEdgeMap = new Map(
      curSnapshot.moduleEdges.map((e) => [`${e.fromModule} -> ${e.toModule}`, e]),
    );

    undeclaredAddedEdges = curSnapshot.moduleEdges
      .filter((e) => {
        if (baseEdgeMap.has(`${e.fromModule} -> ${e.toModule}`)) return false;
        return !declaredAddedPairs.some(
          (d) =>
            moduleMatchesPattern(e.fromModule, d.fromModule) &&
            moduleMatchesPattern(e.toModule, d.toModule),
        );
      })
      .map((e) => ({ ...e, change: 'added' as const }));

    undeclaredRemovedEdges = baseSnapshot.moduleEdges
      .filter((e) => {
        if (curEdgeMap.has(`${e.fromModule} -> ${e.toModule}`)) return false;
        return !declaredRemovedPairs.some(
          (d) =>
            moduleMatchesPattern(e.fromModule, d.fromModule) &&
            moduleMatchesPattern(e.toModule, d.toModule),
        );
      })
      .map((e) => ({ ...e, change: 'removed' as const }));
  }

  const failCount = evaluations.filter((e) => e.status === 'fail').length;
  const pendingCount =
    evaluations.filter((e) => e.status === 'pending_decision').length +
    (mode === 'enforce' && !workspaceAvailable && evaluations.length === 0 ? 1 : 0);
  const waivedCount = evaluations.filter((e) => e.status === 'waived').length;

  const overallStatus: ArchEvalStatus =
    failCount > 0
      ? 'fail'
      : pendingCount > 0
        ? 'pending_decision'
        : waivedCount > 0
          ? 'waived'
          : 'pass';

  if (mode === 'enforce' && !workspaceAvailable && !staleReasons.includes('No accessible local Git checkout for project')) {
    anyStale = true;
    staleReasons.push('No accessible local Git checkout for project');
  }
  const freshness: 'fresh' | 'stale' = anyStale ? 'stale' : 'fresh';
  const staleReason = staleReasons.length > 0 ? staleReasons.join('; ') : null;
  const canReleaseGate =
    mode === 'observe' ||
    (workspaceAvailable &&
      (overallStatus === 'pass' || overallStatus === 'waived') &&
      freshness === 'fresh');

  const topBlocking =
    evaluations.find((e) => e.status === 'fail') ??
    evaluations.find((e) => e.status === 'pending_decision') ??
    null;

  const compact: ItemArchGateCompact = {
    itemId: detail.id,
    mode,
    rev: revision,
    status: overallStatus,
    freshness,
    fail: failCount,
    pending: pendingCount,
    waived: waivedCount,
    ...(topBlocking
      ? {
          topIssue: redactText(`${topBlocking.title}: ${topBlocking.summary}`).slice(0, 110),
        }
      : {}),
    drilldownRef: `arch:${detail.id}`,
  };

  return {
    itemId: detail.id,
    projectKey: proj.projectKey,
    checkoutId: options.checkoutId ?? null,
    checkoutPath: targetDir,
    branch: curRunmark.branch,
    mode,
    revision,
    baseBranch,
    baseCommitSha: contract?.baseCommitSha ?? effectiveMergeBaseSha,
    effectiveMergeBaseSha,
    currentHeadSha: curRunmark.headSha,
    codeFingerprint: currentFp,
    archContractDigest,
    overallStatus,
    freshness,
    staleReason,
    canReleaseGate,
    clauses,
    waivers,
    rejectedNotes,
    evaluations,
    undeclaredAddedEdges,
    undeclaredRemovedEdges,
    unattributableInScopeFiles: [...unattributableInScopeSet].sort(),
    coverageGaps: curSnapshot.coverageGaps,
    compact,
    updatedAt: contract?.updatedAt ?? nowIso(),
  };
}

export function renderArchitectureDrilldownMarkdown(
  evalRes: ItemArchitectureEvaluation,
): string {
  const lines: string[] = [
    `# Architecture Gate: ${evalRes.itemId} (${evalRes.mode.toUpperCase()} · rev ${evalRes.revision})`,
    '',
    `- Project: \`${evalRes.projectKey || '(unlinked)'}\``,
    `- Overall status: **${evalRes.overallStatus}** (freshness: \`${evalRes.freshness}\`, canReleaseGate: \`${String(evalRes.canReleaseGate)}\`)`,
    `- Workspace: \`${evalRes.checkoutPath ?? '(none)'}\` (branch: \`${evalRes.branch ?? 'detached'}\`, HEAD: \`${(evalRes.currentHeadSha ?? 'none').slice(0, 10)}\`, baseline: \`${(evalRes.effectiveMergeBaseSha ?? 'none').slice(0, 10)}\`)`,
  ];
  if (evalRes.staleReason) {
    lines.push(`- Stale reason: ${redactText(evalRes.staleReason)}`);
  }
  if (evalRes.evaluations.length > 0) {
    lines.push('', '## Guardrails & Contract Clauses');
    for (const ev of evalRes.evaluations) {
      lines.push(
        `- **[${ev.status.toUpperCase()}]** \`${ev.targetId}\` ${redactText(ev.title)} — ${redactText(ev.summary)}`,
      );
      for (const v of ev.violations.slice(0, 8)) {
        const loc = v.file ? `\`${v.file}${v.line ? `:${v.line}` : ''}\`: ` : '';
        lines.push(`  - ${loc}${redactText(v.detail)}`);
      }
    }
  } else {
    lines.push('', '## Guardrails & Contract Clauses', '_(No structured architecture clauses active.)_');
  }

  if (evalRes.undeclaredAddedEdges.length > 0 || evalRes.undeclaredRemovedEdges.length > 0) {
    lines.push('', '## Undeclared Cross-Module Delta');
    for (const add of evalRes.undeclaredAddedEdges) {
      lines.push(`- \`+ADDED\` \`${add.fromModule} -> ${add.toModule}\` (${add.fileCount} file ref(s))`);
    }
    for (const rem of evalRes.undeclaredRemovedEdges) {
      lines.push(`- \`-REMOVED\` \`${rem.fromModule} -> ${rem.toModule}\` (${rem.fileCount} file ref(s))`);
    }
  }

  if (evalRes.rejectedNotes.length > 0) {
    lines.push('', '## Rejected Approaches (Do Not Re-Introduce)');
    for (const note of evalRes.rejectedNotes) {
      lines.push(`- ${redactText(note)}`);
    }
  }

  return lines.join('\n');
}

export function renderProjectArchitectureDrilldownMarkdown(
  snap: ArchSnapshotView,
): string {
  const lines: string[] = [
    `# Intra-Repo Architecture: ${snap.projectKey}`,
    '',
    `- Checkout: \`${snap.checkoutPath ?? '(none)'}\` (branch: \`${snap.branch ?? 'detached'}\`, HEAD: \`${(snap.headSha ?? 'none').slice(0, 10)}\`, dirty: ${snap.dirtyCount})`,
    `- Coverage: ${snap.fileCount} source files · ${snap.modules.length} modules · ${snap.moduleEdges.length} cross-module edges (${snap.coverageGaps.length} coverage gap(s))`,
    '',
    '## Modules',
    ...snap.modules.map(
      (m) =>
        `- \`${m.id}\` (${m.fileCount} files, in=${m.incomingCount}, out=${m.outgoingCount})${m.topicTitle ? ` · Topic: ${redactText(m.topicTitle)}` : ''}`,
    ),
    '',
    '## Cross-Module Directed Edges',
    ...(snap.moduleEdges.length > 0
      ? snap.moduleEdges.map(
          (e) =>
            `- \`${e.fromModule} -> ${e.toModule}\` (${e.fileCount} files: ${e.runtimeCount} runtime, ${e.typeOnlyCount} type-only)${e.change && e.change !== 'unchanged' ? ` [${e.change.toUpperCase()}]` : ''}`,
        )
      : ['_(none)_']),
  ];
  return lines.join('\n');
}
