/**
 * Pre-Dispatch Mission Session Deduplication Engine (`src/runtime/sessionDedup.ts`).
 *
 * Prevents automatic Mission launches from duplicating an active or recently updated
 * session (including manual desktop/Kettu sessions whose title is unrelated to the
 * current ticket/build failure, e.g. a session that pivoted mid-conversation).
 *
 * Design invariants:
 * - Zero vendor-specific logic: interacts with live external control planes strictly
 *   through the optional `AgentRuntimePlugin.listRecentSessions` SPI wrapped in
 *   `withPluginBoundary` (fail-open on timeout/error, never blocks normal dispatch).
 * - High signal-to-noise anchor scoring:
 *   - Unique anchors (`ticket_key`, `commit_sha`): weight 4 -> strong match alone.
 *   - Composite anchors (`branch_name`, `build_number`, `ci_job_name`, `file_path`/`file_name`):
 *     weight 2 each (same source file shares one dedup bucket so path + basename never double-count).
 *   - Strong threshold: score >= 4 (blocks duplicate auto-dispatch).
 *   - Weak band: 2 <= score < 4 (non-blocking audit hint; avoids false positives).
 * - Scope-aware: restricts dedup matches to same project, `project_relation` linked
 *   projects, or sessions without project metadata (`unknown`); excludes unrelated
 *   repositories (`other_project`), `failed` / `wrong_repo` / `archived` / `superseded`,
 *   and passive hook observation sessions.
 */

import { basename, resolve, sep } from 'node:path';
import { realpathSync } from 'node:fs';

import type { Db } from '../db/index.js';
import { listAgentSessions } from '../domain/agentSessions.js';
import { resolveProject } from '../domain/projects.js';
import { PLUGIN_TIMEOUT_DEFAULTS, withPluginBoundary } from '../plugins/boundary.js';
import type {
  AgentRuntimePlugin,
  RuntimeContext,
  RuntimeRecentSessionSnapshot,
} from '../shared/pluginSdk.js';
import type { AgentSessionOrigin, AgentSessionRecord } from '../shared/types.js';

export const DEFAULT_DEDUP_LOOKBACK_HOURS = 6;
export const STRONG_DEDUP_SCORE_THRESHOLD = 4;
export const WEAK_DEDUP_SCORE_THRESHOLD = 2;

export type AnchorKind =
  | 'ticket_key'
  | 'commit_sha'
  | 'branch_name'
  | 'build_number'
  | 'ci_job_name'
  | 'file_path'
  | 'file_name';

export interface HighSignalAnchor {
  kind: AnchorKind;
  /** Canonical lowercase value used for matching. */
  value: string;
  /** Original display text (preserving branch/file casing). */
  raw: string;
  weight: number;
  /** Dedup bucket so path + basename of the same file only score once. */
  bucket: string;
}

export interface DedupCandidateSession {
  sessionId: string;
  parentSessionId?: string | null;
  sessionRole?: string | null;
  origin: AgentSessionOrigin;
  projectKey?: string | null;
  cwd?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  itemId?: string | null;
  title: string;
  status: string;
  lastUserMessage?: string | null;
  lastAssistantMessage?: string | null;
  updatedAt?: string | null;
  source: 'runtime_live' | 'local_db';
}

export interface PreDispatchDedupMatch {
  confidence: 'strong' | 'weak';
  score: number;
  sessionId: string;
  title: string;
  status: string;
  origin: AgentSessionOrigin;
  projectKey: string | null;
  cwd: string | null;
  worktreePath: string | null;
  branch: string | null;
  itemId: string | null;
  lastAssistantMessage: string | null;
  updatedAt: string | null;
  source: 'runtime_live' | 'local_db';
  matchedAnchors: HighSignalAnchor[];
  reason: string;
}

export interface PreDispatchDedupResult {
  decision: 'skip' | 'allow';
  strongMatch: PreDispatchDedupMatch | null;
  weakMatch: PreDispatchDedupMatch | null;
  extractedAnchors: HighSignalAnchor[];
  inspectedCount: number;
  liveQueryDegraded: boolean;
}

const ACTIVE_DEDUP_STATUSES = new Set(['running', 'queued', 'waiting']);
const EXCLUDED_DEDUP_STATUSES = new Set([
  'failed',
  'wrong_repo',
  'archived',
  'superseded',
  'circuit_broken',
  'cancelled',
  'canceled',
  'error',
]);
const ALLOWED_DEDUP_ORIGINS = new Set<AgentSessionOrigin>([
  'external',
  'navmark_auto',
  'navmark_manual',
]);

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const URL_QUERY_OR_HASH_RE = /(https?:\/\/[^\s?#]+)[?#][^\s)\]>'"`]+/gi;

const NON_TICKET_PREFIXES = new Set([
  'UTF',
  'SHA',
  'MD',
  'HTTP',
  'HTTPS',
  'TLS',
  'SSL',
  'ISO',
  'RFC',
  'ANSI',
  'ASCII',
  'BASE',
  'ARM',
  'X86',
  'AMD',
  'WIN',
  'MAC',
  'IOS',
  'IPAD',
  'ANDROID',
  'JDK',
  'JRE',
  'JVM',
  'NODE',
  'ES',
  'ECMA',
  'V8',
  'GL',
  'WEBGL',
  'GPT',
  'CLAUDE',
  'GEMINI',
  'QWEN',
  'DEEPSEEK',
  'LLAMA',
  'CUDA',
  'PCI',
  'USB',
  'HDMI',
  'WIFI',
  'LTE',
  'ERR',
  'EXIT',
  'CODE',
  'HTTP2',
  'H264',
  'H265',
  'AVC',
  'HEVC',
  'AAC',
  'PCM',
  'RGB',
  'RGBA',
  'ARGB',
]);

const GENERIC_BRANCH_NAMES = new Set([
  'main',
  'master',
  'dev',
  'develop',
  'development',
  'release',
  'staging',
  'stage',
  'prod',
  'production',
  'head',
  'trunk',
  'default',
]);

const FILE_EXT_GROUP =
  'swift|m|mm|h|hpp|hh|kt|kts|java|ts|tsx|js|jsx|mjs|cjs|dart|cpp|cc|cxx|c|go|rs|py|rb|vue|svelte|gradle|podspec|plist|xcconfig|cmake|proto|sql|cs|php';

const BARE_FILE_EXT_GROUP =
  'swift|m|mm|h|hpp|hh|kt|kts|java|ts|tsx|js|jsx|mjs|cjs|dart|cpp|cc|cxx|c|go|rs|py|rb|vue|svelte|podspec|xcconfig|proto|cs|php';

const NON_BRANCH_FILE_EXT_RE =
  /\.(?:swift|m|mm|h|hpp|hh|kt|kts|java|ts|tsx|js|jsx|mjs|cjs|dart|cpp|cc|cxx|c|go|rs|py|rb|vue|svelte|gradle|podspec|plist|xcconfig|cmake|proto|sql|cs|php|json|yaml|yml|xml|html|css|scss|less|md|txt|log|zip|gz|tar|dmg|apk|ipa|exe|png|jpg|jpeg|webp|svg|pdf|lock)$/i;

const GENERIC_FILE_STEMS = new Set([
  'index',
  'main',
  'app',
  'application',
  'utils',
  'util',
  'helper',
  'helpers',
  'types',
  'type',
  'constants',
  'constant',
  'config',
  'configs',
  'common',
  'base',
  'core',
  'model',
  'models',
  'service',
  'services',
  'client',
  'server',
  'router',
  'routes',
  'route',
  'schema',
  'store',
  'state',
  'test',
  'tests',
  'spec',
  'readme',
  'changelog',
  'package',
  'build',
  'settings',
  'podfile',
  'cmakelists',
  'info',
  'manifest',
]);

const TICKET_KEY_RE = /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9_]{1,15}-\d{2,7})(?![A-Za-z0-9_-])/g;
const NAVMARK_ITEM_ID_RE = /^(?:BUG|REQ)-\d{2,7}$/i;
const COMMIT_SHA_RE =
  /(?<![A-Za-z0-9_#-])([0-9a-f]{7,40})(?![A-Za-z0-9_-])/gi;
const BRANCH_NAME_RE =
  /(?<![A-Za-z0-9_.-])(?:origin\/)?((?:release|hotfix|bugfix|fix|feature|feat|chore|refactor|topic|sprint|dev|test|epic|ci|build|patch|backport)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)(?![A-Za-z0-9_.-])/gi;
const JENKINS_JOB_URL_RE = /\/job\/([A-Za-z0-9._-]{4,80})\/(\d{2,7})(?:\/|\b)/gi;
const JOB_AND_BUILD_RE =
  /(?<![A-Za-z0-9_.-])([A-Za-z][A-Za-z0-9_.-]{4,80})\s*#(\d{2,7})(?![A-Za-z0-9_])/g;
const CONTEXT_BUILD_NUM_RE =
  /(?:(?:build|jenkins|pipeline)\s*#?|(?:构建|打包|任务)\s*(?:号|编号)\s*#?|(?:构建|打包)\s*#)(\d{2,7})(?![A-Za-z0-9_])/gi;
const BARE_BUILD_NUM_RE = /(?<![A-Za-z0-9_/&#])#(\d{3,7})(?![A-Za-z0-9_])/g;
const FILE_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_.-])((?:[A-Za-z0-9_.-]+\\/)+[A-Za-z0-9_.-]+\\.(?:${FILE_EXT_GROUP}))(?![A-Za-z0-9_.-])`,
  'gi',
);
const BARE_FILE_NAME_RE = new RegExp(
  `(?<![A-Za-z0-9_./-])([A-Za-z][A-Za-z0-9_.-]{3,80}\\.(?:${BARE_FILE_EXT_GROUP}))(?![A-Za-z0-9_.-])`,
  'gi',
);

const NON_CI_JOB_WORDS = new Set([
  'issue',
  'issues',
  'pull',
  'merge',
  'request',
  'build',
  'commit',
  'branch',
  'ticket',
  'error',
  'failed',
  'failure',
  'crash',
  'status',
  'version',
  'release',
  'number',
]);

function stripUrlQueryStrings(text: string): string {
  return text.replace(URL_QUERY_OR_HASH_RE, '$1');
}

function isValidCommitShaToken(raw: string, fullText: string, index: number): boolean {
  const lower = raw.toLowerCase();
  if (lower.length < 7 || lower.length > 40) return false;
  // Require both hex letters and digits to avoid pure decimal numbers and English words
  if (!/[a-f]/.test(lower) || !/[0-9]/.test(lower)) return false;

  // Reject path segments like `foo/e4f743064` or `e4f743064/foo` UNLESS explicitly under `/commit/` or `/commits/`
  const precededBySlash = index > 0 && fullText[index - 1] === '/';
  const followedBySlash = index + raw.length < fullText.length && fullText[index + raw.length] === '/';
  if (precededBySlash || followedBySlash) {
    const prefix = fullText.slice(Math.max(0, index - 10), index).toLowerCase();
    if (!prefix.endsWith('/commit/') && !prefix.endsWith('/commits/')) {
      return false;
    }
  }
  return true;
}

function fileStemLower(fileName: string): string {
  const base = basename(fileName).toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function isDistinctiveBareFileName(fileName: string): boolean {
  const stem = fileStemLower(fileName);
  if (stem.length < 8) return false;
  if (GENERIC_FILE_STEMS.has(stem)) return false;
  // Prefer concrete domain symbols (CamelCase, snake_case, kebab-case, or >= 10 chars)
  const rawBase = basename(fileName);
  const rawStem = rawBase.includes('.') ? rawBase.slice(0, rawBase.lastIndexOf('.')) : rawBase;
  return rawStem.length >= 10 || /[A-Z][a-z]|[a-z][A-Z]|[_-]/.test(rawStem);
}

function normalizeRelativeFilePath(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:\.\/|a\/|b\/)/, '')
    .replace(/^\/+/, '');
}

/**
 * Extract distinctive non-generic git branch names mentioned in task text.
 * Shared with `resolveEffectiveBaseBranch` so worktree creation picks up explicit branch refs.
 */
export function extractBranchCandidates(texts: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const input of texts) {
    if (!input) continue;
    const cleaned = stripUrlQueryStrings(input);
    for (const m of cleaned.matchAll(BRANCH_NAME_RE)) {
      const candidate = (m[1] ?? '').trim().replace(/[),.;:]+$/, '');
      if (!candidate || candidate.length < 4 || candidate.length > 120) continue;
      if (NON_BRANCH_FILE_EXT_RE.test(candidate)) continue;
      const lower = candidate.toLowerCase();
      if (GENERIC_BRANCH_NAMES.has(lower)) continue;
      // Avoid grabbing URL path fragments like `github.com/org/repo/fix/foo` when preceded by `/tree/` vs raw path:
      // `release/homework-v2-26f739360` is valid in both prose and `/tree/release/...`.
      if (!seen.has(lower)) {
        seen.add(lower);
        out.push(candidate);
      }
    }
  }
  return out;
}

/**
 * Extract high-signal deterministic anchors from task or session text.
 */
export function extractHighSignalAnchors(
  texts: readonly (string | null | undefined)[],
  options: {
    explicitItemId?: string | null;
    explicitTrackerKey?: string | null;
  } = {},
): HighSignalAnchor[] {
  const byKey = new Map<string, HighSignalAnchor>();

  const addAnchor = (anchor: HighSignalAnchor) => {
    const key = `${anchor.kind}:${anchor.value}`;
    if (!byKey.has(key)) {
      byKey.set(key, anchor);
    }
  };

  let explicitItemIdNorm: string | null = null;
  if (options.explicitItemId?.trim()) {
    const norm = options.explicitItemId.trim().toUpperCase();
    if (/^[A-Z][A-Z0-9_]{1,15}-\d{1,7}$/.test(norm)) {
      explicitItemIdNorm = norm;
      addAnchor({
        kind: 'ticket_key',
        value: norm.toLowerCase(),
        raw: norm,
        weight: 4,
        bucket: `ticket:${norm.toLowerCase()}`,
      });
    }
  }

  let explicitTrackerKeyNorm: string | null = null;
  let explicitTrackerPrefix: string | null = null;
  if (options.explicitTrackerKey?.trim()) {
    const raw = options.explicitTrackerKey.trim();
    const norm = raw.toUpperCase();
    if (/^[A-Z][A-Z0-9_]{1,15}-\d{1,7}$/.test(norm)) {
      explicitTrackerKeyNorm = norm;
      explicitTrackerPrefix = norm.split('-')[0] ?? null;
      addAnchor({
        kind: 'ticket_key',
        value: norm.toLowerCase(),
        raw: norm,
        weight: 4,
        bucket: `ticket:${norm.toLowerCase()}`,
      });
    }
  }

  for (const rawInput of texts) {
    if (!rawInput || !rawInput.trim()) continue;
    const cleaned = stripUrlQueryStrings(rawInput);

    // 1. Ticket / Item keys (KESUPPORT-1234, BUG-0155, XIAOBANKE-89)
    for (const m of cleaned.matchAll(TICKET_KEY_RE)) {
      const token = (m[1] ?? '').trim();
      const tokenNorm = token.toUpperCase();
      const prefix = tokenNorm.split('-')[0] ?? '';
      if (!token || NON_TICKET_PREFIXES.has(prefix)) continue;
      // Ignore foreign NavMark item IDs (e.g. BUG-0163 mentioned in contrast when dispatching BUG-0164).
      if (explicitItemIdNorm && NAVMARK_ITEM_ID_RE.test(tokenNorm) && tokenNorm !== explicitItemIdNorm) {
        continue;
      }
      // Ignore different ticket numbers under the same external tracker prefix as explicitTrackerKey.
      if (
        explicitTrackerPrefix &&
        prefix === explicitTrackerPrefix &&
        tokenNorm !== explicitTrackerKeyNorm
      ) {
        continue;
      }
      addAnchor({
        kind: 'ticket_key',
        value: tokenNorm.toLowerCase(),
        raw: token,
        weight: 4,
        bucket: `ticket:${tokenNorm.toLowerCase()}`,
      });
    }

    // 2. Non-generic branch names (`release/homework-v2-26f739360`, `fix/...`)
    for (const branch of extractBranchCandidates([cleaned])) {
      const lower = branch.toLowerCase();
      addAnchor({
        kind: 'branch_name',
        value: lower,
        raw: branch,
        weight: 2,
        bucket: `branch:${lower}`,
      });
    }

    // 3. Commit SHAs (strip UUIDs first so session UUIDs never masquerade as commits)
    const withoutUuids = cleaned.replace(UUID_RE, ' ');
    for (const m of withoutUuids.matchAll(COMMIT_SHA_RE)) {
      const token = (m[1] ?? '').trim();
      const idx = m.index ?? 0;
      if (!isValidCommitShaToken(token, withoutUuids, idx)) continue;
      const lower = token.toLowerCase();
      addAnchor({
        kind: 'commit_sha',
        value: lower,
        raw: token,
        weight: 4,
        bucket: `sha:${lower.slice(0, 7)}`,
      });
    }

    // 4. CI Job + Build Number (`Course_iOS_Package_mac5 #1434`, `/job/Course_iOS_Package_mac5/1434/`)
    for (const m of cleaned.matchAll(JENKINS_JOB_URL_RE)) {
      const job = (m[1] ?? '').trim();
      const num = (m[2] ?? '').trim();
      if (job && /[_-]/.test(job) && !NON_CI_JOB_WORDS.has(job.toLowerCase())) {
        addAnchor({
          kind: 'ci_job_name',
          value: job.toLowerCase(),
          raw: job,
          weight: 2,
          bucket: `ci_job:${job.toLowerCase()}`,
        });
      }
      if (num) {
        addAnchor({
          kind: 'build_number',
          value: `#${num}`,
          raw: `#${num}`,
          weight: 2,
          bucket: `build:#${num}`,
        });
      }
    }

    for (const m of cleaned.matchAll(JOB_AND_BUILD_RE)) {
      const job = (m[1] ?? '').trim();
      const num = (m[2] ?? '').trim();
      if (job && /[_-]/.test(job) && !NON_CI_JOB_WORDS.has(job.toLowerCase())) {
        addAnchor({
          kind: 'ci_job_name',
          value: job.toLowerCase(),
          raw: job,
          weight: 2,
          bucket: `ci_job:${job.toLowerCase()}`,
        });
      }
      if (num) {
        addAnchor({
          kind: 'build_number',
          value: `#${num}`,
          raw: `#${num}`,
          weight: 2,
          bucket: `build:#${num}`,
        });
      }
    }

    for (const m of cleaned.matchAll(CONTEXT_BUILD_NUM_RE)) {
      const num = (m[1] ?? '').trim();
      if (!num || num.length < 2) continue;
      addAnchor({
        kind: 'build_number',
        value: `#${num}`,
        raw: `#${num}`,
        weight: 2,
        bucket: `build:#${num}`,
      });
    }

    for (const m of cleaned.matchAll(BARE_BUILD_NUM_RE)) {
      const num = (m[1] ?? '').trim();
      if (!num) continue;
      addAnchor({
        kind: 'build_number',
        value: `#${num}`,
        raw: `#${num}`,
        weight: 2,
        bucket: `build:#${num}`,
      });
    }

    // 5. Source file paths (`qinghe_plugin/ios/Classes/HomeworkPhotoPicker.swift`)
    for (const m of cleaned.matchAll(FILE_PATH_RE)) {
      const normPath = normalizeRelativeFilePath(m[1] ?? '');
      if (!normPath || !normPath.includes('/')) continue;
      // Ignore http(s) domain-looking prefixes if accidentally matched
      if (/^(?:www\.|https?:|gitlab\.|github\.)/i.test(normPath)) continue;
      const stem = fileStemLower(normPath);
      const segments = normPath.split('/').filter(Boolean);
      if (GENERIC_FILE_STEMS.has(stem) && segments.length < 3) continue;
      const baseLower = basename(normPath).toLowerCase();
      addAnchor({
        kind: 'file_path',
        value: normPath.toLowerCase(),
        raw: normPath,
        weight: 2,
        bucket: isDistinctiveBareFileName(baseLower)
          ? `file:${baseLower}`
          : `filepath:${normPath.toLowerCase()}`,
      });
    }

    // 6. Distinctive bare source filenames (`HomeworkPhotoPicker.swift`)
    for (const m of cleaned.matchAll(BARE_FILE_NAME_RE)) {
      const fname = (m[1] ?? '').trim();
      if (!fname || !isDistinctiveBareFileName(fname)) continue;
      const lower = fname.toLowerCase();
      addAnchor({
        kind: 'file_name',
        value: lower,
        raw: fname,
        weight: 2,
        bucket: `file:${lower}`,
      });
    }
  }

  return [...byKey.values()];
}

function matchAnchorsAgainstCandidate(
  targetAnchors: readonly HighSignalAnchor[],
  candidateAnchors: readonly HighSignalAnchor[],
  candidateRawLower: string,
): { score: number; matched: HighSignalAnchor[] } {
  if (targetAnchors.length === 0) return { score: 0, matched: [] };

  const candByKind = new Map<AnchorKind, Set<string>>();
  const candShas: string[] = [];
  const candFileBases = new Set<string>();
  const candFilePaths = new Set<string>();

  for (const a of candidateAnchors) {
    let set = candByKind.get(a.kind);
    if (!set) {
      set = new Set();
      candByKind.set(a.kind, set);
    }
    set.add(a.value);
    if (a.kind === 'commit_sha') candShas.push(a.value);
    if (a.kind === 'file_path') {
      candFilePaths.add(a.value);
      const base = basename(a.value).toLowerCase();
      if (isDistinctiveBareFileName(base)) candFileBases.add(base);
    }
    if (a.kind === 'file_name') {
      candFileBases.add(a.value);
    }
  }

  // Track best anchor per bucket so path + basename of the same file only count once.
  const bucketBest = new Map<string, HighSignalAnchor>();

  const recordHit = (anchor: HighSignalAnchor) => {
    const prev = bucketBest.get(anchor.bucket);
    if (!prev || anchor.weight > prev.weight || (prev.kind === 'file_name' && anchor.kind === 'file_path')) {
      bucketBest.set(anchor.bucket, anchor);
    }
  };

  for (const target of targetAnchors) {
    if (target.kind === 'commit_sha') {
      const hit = candShas.some(
        (cSha) => cSha === target.value || cSha.startsWith(target.value) || target.value.startsWith(cSha),
      );
      if (hit) recordHit(target);
      continue;
    }

    if (target.kind === 'file_path') {
      const exactPath = candFilePaths.has(target.value) || candidateRawLower.includes(target.value);
      const targetBase = basename(target.value).toLowerCase();
      const distinctiveBaseHit =
        isDistinctiveBareFileName(targetBase) && candFileBases.has(targetBase);
      if (exactPath || distinctiveBaseHit) {
        recordHit(target);
      }
      continue;
    }

    if (target.kind === 'file_name') {
      if (candFileBases.has(target.value)) {
        recordHit(target);
      }
      continue;
    }

    if (target.kind === 'ci_job_name') {
      const set = candByKind.get('ci_job_name');
      if (set?.has(target.value) || candidateRawLower.includes(target.value)) {
        recordHit(target);
      }
      continue;
    }

    const set = candByKind.get(target.kind);
    if (set?.has(target.value)) {
      recordHit(target);
    }
  }

  const matched = [...bucketBest.values()].sort((a, b) => b.weight - a.weight);
  const score = matched.reduce((acc, a) => acc + a.weight, 0);
  return { score, matched };
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function normalizeRepoTail(projectKeyOrPath: string): string {
  const cleaned = projectKeyOrPath.trim().replace(/[\\/]+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function isPathInsideOrSame(candPath: string, scopePaths: ReadonlyArray<{ abs: string; real: string }>): boolean {
  const abs = resolve(candPath);
  const real = safeRealpath(candPath);
  for (const sp of scopePaths) {
    if (
      abs === sp.abs ||
      abs.startsWith(`${sp.abs}${sep}`) ||
      real === sp.real ||
      real.startsWith(`${sp.real}${sep}`)
    ) {
      return true;
    }
  }
  return false;
}

export function isCandidateInProjectScope(
  candidate: Pick<DedupCandidateSession, 'projectKey' | 'cwd' | 'worktreePath'>,
  scope: {
    projectKeys: readonly string[];
    projectPaths: readonly string[];
  },
): 'same_or_related' | 'unknown' | 'other_project' {
  const scopeKeysLower = new Set(scope.projectKeys.map((k) => k.toLowerCase()));
  const scopeTails = new Set([
    ...scope.projectKeys.map(normalizeRepoTail).filter(Boolean),
    ...scope.projectPaths.map(normalizeRepoTail).filter(Boolean),
  ]);
  const scopePaths = scope.projectPaths.map((p) => ({
    abs: resolve(p),
    real: safeRealpath(p),
  }));

  let hasAnyProjectMetadata = false;

  if (candidate.projectKey?.trim()) {
    hasAnyProjectMetadata = true;
    const ck = candidate.projectKey.trim().toLowerCase();
    if (scopeKeysLower.has(ck) || scopeTails.has(normalizeRepoTail(ck))) {
      return 'same_or_related';
    }
  }

  for (const rawDir of [candidate.cwd, candidate.worktreePath]) {
    const dir = rawDir?.trim();
    if (!dir || dir === '/') continue;
    hasAnyProjectMetadata = true;
    if (dir.includes('/') || dir.includes('\\')) {
      if (isPathInsideOrSame(dir, scopePaths)) return 'same_or_related';
      if (scopeTails.has(normalizeRepoTail(dir))) return 'same_or_related';
    } else {
      // External control planes like Kettu may report a short project name (`course-classrooom`)
      if (scopeTails.has(dir.toLowerCase())) return 'same_or_related';
    }
  }

  return hasAnyProjectMetadata ? 'other_project' : 'unknown';
}

export function resolveRelatedProjectScope(
  db: Db,
  projectKey: string,
  repoRoot?: string | null,
): { projectKeys: string[]; projectPaths: string[] } {
  const keySet = new Set<string>([projectKey]);
  const pathSet = new Set<string>();
  if (repoRoot?.trim()) pathSet.add(resolve(repoRoot.trim()));

  try {
    const project = resolveProject(db, projectKey);
    if (project) {
      keySet.add(project.projectKey);
      const relatedIds = new Set<number>([project.id]);
      const relRows = db
        .prepare<{ other_id: number; other_key: string }>(
          `SELECT CASE WHEN r.source_project_id = ? THEN tp.id ELSE sp.id END AS other_id,
                  CASE WHEN r.source_project_id = ? THEN tp.project_key ELSE sp.project_key END AS other_key
             FROM project_relation r
             JOIN project sp ON sp.id = r.source_project_id
             JOIN project tp ON tp.id = r.target_project_id
            WHERE (r.source_project_id = ? OR r.target_project_id = ?)
              AND sp.archived = 0
              AND tp.archived = 0
            LIMIT 40`,
        )
        .all(project.id, project.id, project.id, project.id);

      for (const rel of relRows) {
        relatedIds.add(rel.other_id);
        keySet.add(rel.other_key);
      }

      const idList = [...relatedIds];
      const placeholders = idList.map(() => '?').join(', ');
      const checkouts = db
        .prepare<{ path: string }>(
          `SELECT COALESCE(local_path, path) AS path
             FROM checkout
            WHERE project_id IN (${placeholders})
              AND device_id IS NULL
              AND path NOT LIKE 'navmark-device://%'`,
        )
        .all(...idList);
      for (const co of checkouts) {
        if (co.path?.trim()) pathSet.add(resolve(co.path.trim()));
      }
    }
  } catch {
    // Ignore minimal test schemas without project_relation / checkout
  }

  return {
    projectKeys: [...keySet],
    projectPaths: [...pathSet],
  };
}

export function isSessionActiveStatus(status: string): boolean {
  return ACTIVE_DEDUP_STATUSES.has(status.trim().toLowerCase());
}

function isCandidateEligible(
  candidate: DedupCandidateSession,
  options: {
    nowMs: number;
    lookbackHours: number;
    excludeSessionIds?: ReadonlySet<string>;
  },
): boolean {
  if (!candidate.sessionId.trim()) return false;
  if (options.excludeSessionIds?.has(candidate.sessionId)) return false;
  if (!ALLOWED_DEDUP_ORIGINS.has(candidate.origin)) return false;
  if (candidate.sessionRole === 'review') return false;

  const statusLower = candidate.status.trim().toLowerCase();
  if (EXCLUDED_DEDUP_STATUSES.has(statusLower)) return false;

  if (ACTIVE_DEDUP_STATUSES.has(statusLower)) {
    return true;
  }

  // Non-active (idle / completed / stopped) sessions must be updated within lookback window.
  const ts = candidate.updatedAt ? Date.parse(candidate.updatedAt) : NaN;
  if (!Number.isFinite(ts)) return false;
  const maxAgeMs = Math.max(0.25, options.lookbackHours) * 3_600_000;
  return options.nowMs - ts <= maxAgeMs;
}

/**
 * Pure deterministic matching engine (no DB / runtime I/O) — ideal for fast unit tests.
 */
export function evaluateSessionDedupCandidates(params: {
  targetTexts: readonly (string | null | undefined)[];
  explicitItemId?: string | null;
  explicitTrackerKey?: string | null;
  projectKeys: readonly string[];
  projectPaths: readonly string[];
  candidates: readonly DedupCandidateSession[];
  lookbackHours?: number;
  nowMs?: number;
  excludeSessionIds?: ReadonlySet<string>;
}): PreDispatchDedupResult {
  const nowMs = params.nowMs ?? Date.now();
  const lookbackHours = params.lookbackHours ?? DEFAULT_DEDUP_LOOKBACK_HOURS;
  const extractedAnchors = extractHighSignalAnchors(params.targetTexts, {
    explicitItemId: params.explicitItemId,
    explicitTrackerKey: params.explicitTrackerKey,
  });

  if (extractedAnchors.length === 0) {
    return {
      decision: 'allow',
      strongMatch: null,
      weakMatch: null,
      extractedAnchors: [],
      inspectedCount: 0,
      liveQueryDegraded: false,
    };
  }

  const scope = {
    projectKeys: params.projectKeys,
    projectPaths: params.projectPaths,
  };

  let inspectedCount = 0;
  const matches: PreDispatchDedupMatch[] = [];

  for (const cand of params.candidates) {
    if (!isCandidateEligible(cand, { nowMs, lookbackHours, excludeSessionIds: params.excludeSessionIds })) {
      continue;
    }
    const scopeRelation = isCandidateInProjectScope(cand, scope);
    // Unrelated repositories (e.g. debugging NavMark itself while discussing a business ticket)
    // must never block auto-dispatch for the target repository.
    if (scopeRelation === 'other_project') {
      continue;
    }
    inspectedCount += 1;

    const candTexts = [
      cand.title,
      cand.itemId ?? null,
      cand.branch ?? null,
      cand.lastUserMessage ?? null,
      cand.lastAssistantMessage ?? null,
    ];
    const candRawLower = candTexts.filter(Boolean).join('\n').toLowerCase();
    const candAnchors = extractHighSignalAnchors(candTexts);
    const { score, matched } = matchAnchorsAgainstCandidate(
      extractedAnchors,
      candAnchors,
      candRawLower,
    );

    if (score < WEAK_DEDUP_SCORE_THRESHOLD || matched.length === 0) continue;
    const confidence: 'strong' | 'weak' =
      score >= STRONG_DEDUP_SCORE_THRESHOLD ? 'strong' : 'weak';

    const anchorLabels = matched.map((a) => `${a.kind}:${a.raw}`).join(', ');
    matches.push({
      confidence,
      score,
      sessionId: cand.sessionId,
      title: cand.title,
      status: cand.status,
      origin: cand.origin,
      projectKey: cand.projectKey ?? null,
      cwd: cand.cwd ?? null,
      worktreePath: cand.worktreePath ?? null,
      branch: cand.branch ?? null,
      itemId: cand.itemId ?? null,
      lastAssistantMessage: cand.lastAssistantMessage ?? null,
      updatedAt: cand.updatedAt ?? null,
      source: cand.source,
      matchedAnchors: matched,
      reason: `Matched existing session "${cand.title}" (${cand.sessionId}, status=${cand.status}, score=${score}) on [${anchorLabels}]`,
    });
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aActive = isSessionActiveStatus(a.status) ? 1 : 0;
    const bActive = isSessionActiveStatus(b.status) ? 1 : 0;
    if (bActive !== aActive) return bActive - aActive;
    const aTs = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const bTs = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    return (Number.isFinite(bTs) ? bTs : 0) - (Number.isFinite(aTs) ? aTs : 0);
  });

  const strongMatch = matches.find((m) => m.confidence === 'strong') ?? null;
  const weakMatch = !strongMatch ? (matches.find((m) => m.confidence === 'weak') ?? null) : null;

  return {
    decision: strongMatch ? 'skip' : 'allow',
    strongMatch,
    weakMatch,
    extractedAnchors,
    inspectedCount,
    liveQueryDegraded: false,
  };
}

function localSessionToCandidate(s: AgentSessionRecord): DedupCandidateSession {
  return {
    sessionId: s.sessionId,
    parentSessionId: s.parentSessionId,
    sessionRole: s.sessionRole,
    origin: s.origin,
    projectKey: s.projectKey,
    cwd: s.cwd,
    worktreePath: s.worktreePath,
    branch: s.branch,
    itemId: s.itemId,
    title: s.title,
    status: s.status,
    lastUserMessage: s.lastUserMessage,
    lastAssistantMessage: s.lastAssistantMessage,
    updatedAt: s.externalUpdatedAt ?? s.updatedAt,
    source: 'local_db',
  };
}

function liveSnapshotToCandidate(s: RuntimeRecentSessionSnapshot): DedupCandidateSession {
  return {
    sessionId: s.sessionId,
    parentSessionId: s.parentSessionId ?? null,
    sessionRole: s.sessionRole ?? 'main',
    origin: s.origin ?? 'external',
    projectKey: s.projectKey ?? null,
    cwd: s.cwd ?? null,
    worktreePath: s.worktreePath ?? null,
    branch: s.branch ?? null,
    itemId: s.itemId ?? null,
    title: s.title,
    status: s.status,
    lastUserMessage: s.lastUserMessage ?? null,
    lastAssistantMessage: s.lastAssistantMessage ?? null,
    updatedAt: s.updatedAt ?? null,
    source: 'runtime_live',
  };
}

/**
 * Full pre-dispatch deduplication check combining:
 * 1. Live control-plane recent sessions via `runtime.listRecentSessions` (fault-isolated, 6s timeout).
 * 2. Local `agent_session` ledger for same + `project_relation` linked projects (plus ticket-key hits).
 */
export async function checkPreDispatchSessionDedup(
  db: Db,
  params: {
    runtime: AgentRuntimePlugin;
    pluginId: string;
    runtimeCtx: RuntimeContext;
    projectKey: string;
    repoRoot?: string | null;
    targetTexts: readonly (string | null | undefined)[];
    explicitItemId?: string | null;
    explicitTrackerKey?: string | null;
    lookbackHours?: number;
    runId?: string | null;
    nowMs?: number;
    excludeSessionIds?: ReadonlySet<string>;
  },
): Promise<PreDispatchDedupResult> {
  const lookbackHours = params.lookbackHours ?? DEFAULT_DEDUP_LOOKBACK_HOURS;
  const extractedAnchors = extractHighSignalAnchors(params.targetTexts, {
    explicitItemId: params.explicitItemId,
    explicitTrackerKey: params.explicitTrackerKey,
  });

  // Short-circuit: if the incoming task carries zero high-signal anchors, skip external I/O entirely.
  if (extractedAnchors.length === 0) {
    return {
      decision: 'allow',
      strongMatch: null,
      weakMatch: null,
      extractedAnchors: [],
      inspectedCount: 0,
      liveQueryDegraded: false,
    };
  }

  const scope = resolveRelatedProjectScope(db, params.projectKey, params.repoRoot);
  const byId = new Map<string, DedupCandidateSession>();

  // 1. Local DB recent sessions (fast, zero-I/O baseline)
  try {
    const localSessions = listAgentSessions(db, {
      includeChildren: false,
      includeEphemeral: false,
      limit: 60,
    });
    for (const s of localSessions) {
      byId.set(s.sessionId, localSessionToCandidate(s));
    }
  } catch {
    // ignore minimal DB schemas
  }

  // 2. Live control-plane recent sessions (e.g. Kettu list_sessions + get_session for latest reply)
  let liveQueryDegraded = false;
  if (typeof params.runtime.listRecentSessions === 'function') {
    const LIVE_FAILED_SENTINEL = Symbol('live_failed');
    const liveResult = await withPluginBoundary<
      RuntimeRecentSessionSnapshot[] | typeof LIVE_FAILED_SENTINEL
    >({
      pluginId: params.pluginId,
      hookName: `agentRuntime(${params.runtime.id}).listRecentSessions`,
      timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.listRecentSessions,
      fallback: LIVE_FAILED_SENTINEL,
      db,
      runId: params.runId ?? null,
      targetKind: 'agent_runtime',
      targetId: params.runtime.id,
      fn: (abortSignal) =>
        params.runtime.listRecentSessions!(
          {
            projectKey: params.projectKey,
            projectPaths: scope.projectPaths,
            lookbackHours,
            limit: 12,
          },
          { ...params.runtimeCtx, abortSignal },
        ),
    });

    if (liveResult === LIVE_FAILED_SENTINEL) {
      liveQueryDegraded = true;
    } else if (Array.isArray(liveResult)) {
      for (const snap of liveResult) {
        if (!snap?.sessionId?.trim()) continue;
        const incoming = liveSnapshotToCandidate(snap);
        const existing = byId.get(incoming.sessionId);
        if (!existing) {
          byId.set(incoming.sessionId, incoming);
        } else {
          // Prefer fresher live reply/status/title while preserving any DB-only links
          byId.set(incoming.sessionId, {
            ...existing,
            ...incoming,
            projectKey: incoming.projectKey ?? existing.projectKey,
            cwd: incoming.cwd && incoming.cwd !== '/' ? incoming.cwd : existing.cwd,
            worktreePath: incoming.worktreePath ?? existing.worktreePath,
            branch: incoming.branch ?? existing.branch,
            itemId: incoming.itemId ?? existing.itemId,
            lastUserMessage: incoming.lastUserMessage || existing.lastUserMessage,
            lastAssistantMessage: incoming.lastAssistantMessage || existing.lastAssistantMessage,
            updatedAt: incoming.updatedAt ?? existing.updatedAt,
            source: 'runtime_live',
          });
        }
      }
    }
  }

  const evaluated = evaluateSessionDedupCandidates({
    targetTexts: params.targetTexts,
    explicitItemId: params.explicitItemId,
    explicitTrackerKey: params.explicitTrackerKey,
    projectKeys: scope.projectKeys,
    projectPaths: scope.projectPaths,
    candidates: [...byId.values()],
    lookbackHours,
    nowMs: params.nowMs,
    excludeSessionIds: params.excludeSessionIds,
  });

  return {
    ...evaluated,
    liveQueryDegraded,
  };
}
