import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Db } from '../db/index.js';
import { gitOrThrow } from '../indexer/git.js';
import { redactText } from './projectKey.js';
import { resolveSafeFile } from './safeFile.js';

export interface CodeClue {
  path: string;
  line: number;
  text: string;
}

export interface CodeProbe {
  topicId: number;
  checkoutId: number | null;
  root: string | null;
  branch: string | null;
  commitSha: string | null;
  terms: string[];
  clues: CodeClue[];
  truncated: boolean;
  error: string | null;
}

export interface CodeRefInput {
  projectKey?: string;
  path: string;
  line: number;
}

const MAX_TERMS = 12;
const MAX_CLUES = 24;
const MAX_PER_FILE = 3;
const MAX_FILES = 8;
const MAX_TEXT = 160;
const RG_TIMEOUT_MS = 15_000;

const CODE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'java',
  'kt',
  'kts',
  'swift',
  'm',
  'mm',
  'h',
  'c',
  'cc',
  'cpp',
  'dart',
  'go',
  'rs',
  'py',
  'rb',
  'php',
  'cs',
  'vue',
  'ets',
  'gradle',
  'groovy',
  'sh',
  'sql',
  'yml',
  'yaml',
  'xml',
  'plist',
  'podspec',
  'proto',
]);

const SKIP_SEGMENTS = [
  'node_modules',
  '.git',
  'Pods',
  'DerivedData',
  'build',
  'dist',
  'vendor',
  '.gradle',
  'ThirdParty',
  'third_party',
  'thirdparty',
  'deps',
  'external',
];

const IGNORED_TERMS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'this',
  'that',
  'http',
  'https',
  'readme',
  'context',
  'feature',
  'proposal',
  'design',
  'progress',
  'findings',
  'docs',
  'openspec',
  'test',
  'tests',
  'spec',
  'specs',
  'src',
  'lib',
  'app',
  'main',
  'index',
  'util',
  'utils',
  'common',
  'config',
  'build',
  'package',
  'packages',
  'example',
  'examples',
  'import',
  'export',
  'class',
  'true',
  'false',
  'null',
  'void',
  'return',
  'module',
  'server',
  'client',
  'core',
]);

interface CheckoutRow {
  id: number;
  path: string;
  local_path: string | null;
  device_id: string | null;
  kind: string;
}

export function readableCheckouts(
  db: Db,
  projectId: number,
): Array<{ id: number; root: string; kind: string }> {
  const rows = db
    .prepare<CheckoutRow>(
      `SELECT id, path, local_path, device_id, kind FROM checkout
        WHERE project_id = ? AND state = 'ok' AND kind IN ('clone','worktree')
        ORDER BY kind = 'clone' DESC, (device_id IS NOT NULL), observed_at DESC, id DESC`,
    )
    .all(projectId);
  const out: Array<{ id: number; root: string; kind: string }> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const root = row.local_path ?? (row.device_id ? null : row.path);
    if (!root || !existsSync(root)) continue;
    const absolute = resolve(root);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    out.push({ id: row.id, root: absolute, kind: row.kind });
  }
  return out;
}

export function resolveCheckout(
  db: Db,
  projectId: number,
): { id: number; root: string } | null {
  const [first] = readableCheckouts(db, projectId);
  return first ? { id: first.id, root: first.root } : null;
}

function escapeRegex(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function variantsOfToken(token: string): string[] {
  const parts = token.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return [];
  const camel =
    parts[0]! + parts.slice(1).map((part) => part[0]!.toUpperCase() + part.slice(1)).join('');
  return [
    ...new Set([
      parts.join('-'),
      parts.join('_'),
      camel,
      camel[0]!.toUpperCase() + camel.slice(1),
    ]),
  ].filter((value) => value.length >= 3);
}

function collectFromText(text: string, counts: Map<string, number>, weight: number): void {
  for (const match of text.matchAll(/`([A-Za-z][A-Za-z0-9_./-]{2,60})`/g)) {
    const token = match[1]!;
    if (IGNORED_TERMS.has(token.toLowerCase())) continue;
    counts.set(token, Math.min((counts.get(token) ?? 0) + weight, 5));
    for (const part of token.split(/[./]+/)) {
      if (part.length >= 3 && !IGNORED_TERMS.has(part.toLowerCase())) {
        counts.set(part, Math.min((counts.get(part) ?? 0) + weight, 5));
      }
    }
  }
}

export function probeTermPools(
  topicKey: string,
  title: string,
  bodies: string[],
): { strong: string[]; weak: string[] } {
  const counts = new Map<string, number>();
  const slug = topicKey.replace(/^[a-z]+:/i, '');
  for (const token of variantsOfToken(slug)) {
    if (/^[A-Za-z][A-Za-z0-9_-]{2,}$/.test(token)) {
      counts.set(token, (counts.get(token) ?? 0) + 40);
    }
  }
  for (const part of slug.split(/[-_]+/)) {
    for (const token of variantsOfToken(part)) {
      if (/^[A-Za-z][A-Za-z0-9_-]{2,}$/.test(token)) {
        counts.set(token, (counts.get(token) ?? 0) + 10);
      }
    }
  }
  for (const token of title.match(/[A-Za-z][A-Za-z0-9_-]{3,}/g) ?? []) {
    if (!IGNORED_TERMS.has(token.toLowerCase())) {
      counts.set(token, (counts.get(token) ?? 0) + 6);
    }
  }
  for (const body of bodies) collectFromText(body, counts, 1);
  const entries = [...counts.entries()]
    .filter(([term]) => !IGNORED_TERMS.has(term.toLowerCase()))
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  const strong = entries.filter(([, count]) => count > 5).map(([term]) => term);
  const weak = entries.filter(([, count]) => count <= 5).map(([term]) => term);
  return { strong, weak };
}

export function probeTerms(topicKey: string, title: string, bodies: string[]): string[] {
  const { strong, weak } = probeTermPools(topicKey, title, bodies);
  return [...strong, ...weak].slice(0, MAX_TERMS);
}

function isCodeFile(path: string): boolean {
  const segments = path.split('/');
  if (segments.some((segment) => SKIP_SEGMENTS.includes(segment))) return false;
  if (
    /\.(min|map|lock)$/i.test(path) ||
    /(^|\/)(yarn|package-lock|pnpm-lock)\./i.test(path)
  ) {
    return false;
  }
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  return CODE_EXTENSIONS.has(extension);
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim() !== '');
}

function runRipgrep(
  root: string,
  terms: string[],
  slugWords: string[],
): { clues: CodeClue[]; truncated: boolean; error: string | null } {
  if (terms.length === 0) return { clues: [], truncated: false, error: null };
  const common = [
    '--no-messages',
    '--max-filesize',
    '1M',
    '--threads',
    '2',
    '-g',
    '!**/node_modules/**',
    '-g',
    '!**/.git/**',
    '-g',
    '!**/Pods/**',
    '-g',
    '!**/build/**',
    '-g',
    '!**/dist/**',
    '-g',
    '!**/vendor/**',
  ];
  const patterns = terms.flatMap((term) => ['-e', `\\b${escapeRegex(term)}\\b`]);
  const listed = spawnSync('rg', ['--files-with-matches', ...common, ...patterns, '.'], {
    cwd: root,
    encoding: 'utf8',
    timeout: RG_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (listed.error) return { clues: [], truncated: false, error: listed.error.message };
  if (listed.status !== 0 && listed.status !== 1) {
    return { clues: [], truncated: false, error: `rg exited with ${listed.status}` };
  }
  const candidates = lines(listed.stdout)
    .map((path) => path.replace(/^\.\//, ''))
    .filter(isCodeFile);
  if (candidates.length === 0) return { clues: [], truncated: false, error: null };

  const ranked = candidates
    .map((path) => {
      const lower = path.toLowerCase();
      const words = new Set(lower.split(/[^a-z0-9]+/).filter(Boolean));
      return {
        path,
        score:
          (slugWords.some((word) => words.has(word)) ? 4 : 0) +
          (/(^|\/)(src|lib|app)\//.test(path) ? 2 : 0) -
          (/(^|\/)(test|tests|example|examples)\//.test(lower) || /_test\.|\.test\./.test(lower)
            ? 2
            : 0) -
          path.split('/').length * 0.01,
      };
    })
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .slice(0, MAX_FILES * 4)
    .map((item) => item.path);

  const clues: CodeClue[] = [];
  for (const path of ranked) {
    if (clues.length >= MAX_CLUES) break;
    const hit = spawnSync(
      'rg',
      [
        '--line-number',
        '--no-heading',
        '--with-filename',
        '--color',
        'never',
        '--max-count',
        String(MAX_PER_FILE),
        ...patterns,
        path,
      ],
      { cwd: root, encoding: 'utf8', timeout: RG_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
    );
    if (hit.error || (hit.status !== 0 && hit.status !== 1)) continue;
    for (const row of lines(hit.stdout)) {
      const prefix = `${path}:`;
      if (!row.startsWith(prefix)) continue;
      const rest = row.slice(prefix.length);
      const separator = rest.indexOf(':');
      if (separator <= 0) continue;
      const line = Number(rest.slice(0, separator));
      if (!Number.isInteger(line) || line <= 0) continue;
      if (clues.length >= MAX_CLUES) break;
      const rawText = rest.slice(separator + 1).trim().slice(0, MAX_TEXT);
      if (/^(import|package:|#include|using\s|require\(|from\s+\S+\s+import)/.test(rawText)) {
        continue;
      }
      const text = redactText(rawText).replace(/`{3,}/g, '``');
      clues.push({ path, line, text });
    }
  }
  return { clues, truncated: candidates.length > ranked.length, error: null };
}

function readGit(root: string, args: string[]): string | null {
  try {
    return gitOrThrow(root, args, { root, timeoutMs: 10_000 }).trim();
  } catch {
    return null;
  }
}

export function headCommit(root: string): string | null {
  return readGit(root, ['rev-parse', 'HEAD']);
}

export function citationProjects(db: Db, projectId: number): string[] {
  const self = db
    .prepare<{ project_key: string }>('SELECT project_key FROM project WHERE id = ?')
    .get(projectId);
  const deps = db
    .prepare<{ project_key: string }>(
      `SELECT DISTINCT p.project_key FROM project_relation r
         JOIN project p ON p.id = r.target_project_id
        WHERE r.source_project_id = ? AND r.kind IN ('dependency', 'workspace_package')`,
    )
    .all(projectId);
  return self
    ? [self.project_key, ...deps.map((row) => row.project_key)]
    : deps.map((row) => row.project_key);
}

export function probeTopicCode(
  db: Db,
  input: { topicId: number; projectId: number; topicKey: string; title: string; bodies: string[] },
): CodeProbe {
  const base: CodeProbe = {
    topicId: input.topicId,
    checkoutId: null,
    root: null,
    branch: null,
    commitSha: null,
    terms: [],
    clues: [],
    truncated: false,
    error: null,
  };
  const slug = input.topicKey.replace(/^[a-z]+:/i, '');
  const candidates = readableCheckouts(db, input.projectId)
    .map((checkout) => ({
      ...checkout,
      branch: readGit(checkout.root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    }))
    .sort((left, right) => {
      const score = (value: string | null) => (value && value.includes(slug) ? 1 : 0);
      return score(right.branch) - score(left.branch);
    });
  if (candidates.length === 0) {
    return { ...base, error: 'No readable local checkout available for this project' };
  }
  const pool = probeTermPools(input.topicKey, input.title, input.bodies);
  const slugWords = slug.split(/[-_]+/).filter((word) => word.length >= 4);
  let chosen = candidates[0]!;
  let terms = pool.strong.slice(0, MAX_TERMS);
  let found = runRipgrep(chosen.root, terms, slugWords);

  for (const candidate of candidates.slice(1)) {
    if (found.clues.length > 0) break;
    const next = runRipgrep(candidate.root, terms, slugWords);
    if (next.clues.length > 0) {
      chosen = candidate;
      found = next;
      break;
    }
  }
  if (found.clues.length === 0 && pool.weak.length > 0) {
    terms = [...pool.strong, ...pool.weak].slice(0, MAX_TERMS);
    found = runRipgrep(chosen.root, terms, slugWords);
  }
  return {
    ...base,
    checkoutId: chosen.id,
    root: chosen.root,
    branch: chosen.branch,
    commitSha: readGit(chosen.root, ['rev-parse', 'HEAD']),
    terms,
    clues: found.clues,
    truncated: found.truncated,
    error: found.error,
  };
}

const MAX_DIGEST_CACHE_ENTRIES = 4_000;
const DIGEST_PATH_REVALIDATE_MS = 15_000;
const digestCache = new Map<
  string,
  { absolute: string; mtimeMs: number; size: number; digest: string; validatedAtMs: number }
>();

function safeJoin(root: string, path: string): string | null {
  try {
    return resolveSafeFile(root, path).absolutePath;
  } catch {
    return null;
  }
}

export function fileDigest(root: string, path: string): string | null {
  const cacheKey = `${root}\0${path}`;
  const now = Date.now();
  const cached = digestCache.get(cacheKey);
  if (cached && now - cached.validatedAtMs < DIGEST_PATH_REVALIDATE_MS) {
    try {
      // Single lstat fast-path: catches edits, deletions, and file-replaced-by-symlink immediately
      // while avoiding ~20 redundant per-segment lstat/realpath syscalls on repeated dashboard polls.
      const st = lstatSync(cached.absolute);
      if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs === cached.mtimeMs && st.size === cached.size) {
        return cached.digest;
      }
    } catch {
      // File missing or unreadable -> fall through to full safeJoin check & cache eviction
    }
  }

  const absolute = safeJoin(root, path);
  if (!absolute) {
    if (cached) digestCache.delete(cacheKey);
    return null;
  }
  try {
    const stat = statSync(absolute);
    if (!stat.isFile()) {
      if (cached) digestCache.delete(cacheKey);
      return null;
    }
    if (
      cached &&
      cached.absolute === absolute &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      cached.validatedAtMs = now;
      return cached.digest;
    }
    const digest = createHash('sha256').update(readFileSync(absolute)).digest('hex');
    if (digestCache.size >= MAX_DIGEST_CACHE_ENTRIES && !digestCache.has(cacheKey)) {
      const oldest = digestCache.keys().next().value;
      if (oldest !== undefined) digestCache.delete(oldest);
    }
    digestCache.set(cacheKey, {
      absolute,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      digest,
      validatedAtMs: now,
    });
    return digest;
  } catch {
    if (cached) digestCache.delete(cacheKey);
    return null;
  }
}

export function codeRefsDigest(
  refs: Array<{ path: string; line: number; fileDigest: string }>,
): string {
  const hash = createHash('sha256');
  for (const ref of [...refs].sort(
    (left, right) => left.path.localeCompare(right.path) || left.line - right.line,
  )) {
    hash.update(`${ref.path}:${ref.line}:${ref.fileDigest}\n`);
  }
  return hash.digest('hex');
}

const CODE_CITATION_PATH_EXT_RE = /\.[a-z0-9]{1,10}$/i;
const CODE_CITATION_NON_ASCII_RE = /[^\x20-\x7e]/;

export function parseCodeCitations(text: string): CodeRefInput[] {
  const out: CodeRefInput[] = [];
  for (const match of text.matchAll(
    /\[(?:code|test):([^\]\s:]+?)(?::~?(\d{1,6})(?:-\d{1,6})?)?\]/g,
  )) {
    const target = match[1]!;
    const line = match[2] ? Number(match[2]) : 1;
    const [projectKey, rawPath] = target.includes('#')
      ? [target.slice(0, target.indexOf('#')), target.slice(target.indexOf('#') + 1)]
      : [undefined, target];
    const path = (rawPath ?? '').replace(/^\.\//, '').trim();
    if (!path || !Number.isInteger(line) || line <= 0) continue;
    if (CODE_CITATION_NON_ASCII_RE.test(path)) continue;
    if (!path.includes('/') && !CODE_CITATION_PATH_EXT_RE.test(path)) continue;
    if (
      out.some(
        (ref) => ref.projectKey === projectKey && ref.path === path && ref.line === line,
      )
    ) {
      continue;
    }
    out.push({ ...(projectKey ? { projectKey } : {}), path, line });
  }
  return out;
}

export interface ResolvedCodeRef extends CodeRefInput {
  fileDigest: string;
}

export function resolveCodeCitations(
  root: string,
  citations: CodeRefInput[],
): { refs: ResolvedCodeRef[]; error: string | null } {
  const refs: ResolvedCodeRef[] = [];
  for (const citation of citations) {
    const digest = fileDigest(root, citation.path);
    if (!digest) {
      return {
        refs: [],
        error: `Code citation does not exist inside checkout: ${citation.path}:${citation.line}`,
      };
    }
    const absolute = safeJoin(root, citation.path);
    if (!absolute) {
      return {
        refs: [],
        error: `Code citation does not exist inside checkout: ${citation.path}:${citation.line}`,
      };
    }
    try {
      const total = readFileSync(absolute, 'utf8').split('\n').length;
      if (citation.line > total) {
        return {
          refs: [],
          error: `Code citation line exceeds file length: ${citation.path}:${citation.line} (${total} lines)`,
        };
      }
    } catch {
      return { refs: [], error: `Code citation unreadable: ${citation.path}` };
    }
    refs.push({ ...citation, fileDigest: digest });
  }
  return { refs, error: null };
}

export function resolveCodeCitationsIn(
  db: Db,
  projectId: number,
  citations: CodeRefInput[],
): {
  refs: Array<ResolvedCodeRef & { projectKey: string; checkoutId: number }>;
  roots: Array<{ projectKey: string; checkoutId: number; commitSha: string | null }>;
  error: string | null;
} {
  const allowedList = citationProjects(db, projectId);
  const allowed = new Set(allowedList);
  const defaultProjectKey = allowedList[0];
  const byProject = new Map<string, CodeRefInput[]>();
  for (const citation of citations) {
    const projectKey = citation.projectKey ?? defaultProjectKey;
    if (!projectKey || !allowed.has(projectKey)) {
      return {
        refs: [],
        roots: [],
        error: `Code citation points to unregistered or non-direct dependency project: ${projectKey ?? ''}`,
      };
    }
    const list = byProject.get(projectKey) ?? [];
    list.push(citation);
    byProject.set(projectKey, list);
  }

  const checkoutsByProject = new Map<string, Array<{ id: number; root: string; kind: string }>>();
  for (const projectKey of byProject.keys()) {
    const target = db
      .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
      .get(projectKey);
    if (!target) {
      return { refs: [], roots: [], error: `Unregistered project: ${projectKey}` };
    }
    const checkouts = readableCheckouts(db, target.id);
    if (checkouts.length === 0) {
      return { refs: [], roots: [], error: `No readable checkout for ${projectKey}` };
    }
    checkoutsByProject.set(projectKey, checkouts);
  }

  const rootsMap = new Map<
    string,
    { projectKey: string; checkoutId: number; commitSha: string | null }
  >();
  const refs: Array<ResolvedCodeRef & { projectKey: string; checkoutId: number }> = [];
  for (const citation of citations) {
    const projectKey = citation.projectKey ?? defaultProjectKey!;
    const candidates = checkoutsByProject.get(projectKey)!;
    let matched: { checkout: { id: number; root: string }; ref: ResolvedCodeRef } | null = null;
    let firstError: string | null = null;
    for (const checkout of candidates) {
      const resolved = resolveCodeCitations(checkout.root, [citation]);
      if (!resolved.error && resolved.refs[0]) {
        matched = { checkout, ref: resolved.refs[0] };
        break;
      }
      if (!firstError && resolved.error) firstError = resolved.error;
    }
    if (!matched) {
      return {
        refs: [],
        roots: [],
        error: firstError ?? `Code citation not found: ${citation.path}:${citation.line}`,
      };
    }
    const rootKey = `${projectKey}#${matched.checkout.id}`;
    if (!rootsMap.has(rootKey)) {
      rootsMap.set(rootKey, {
        projectKey,
        checkoutId: matched.checkout.id,
        commitSha: headCommit(matched.checkout.root),
      });
    }
    refs.push({
      ...matched.ref,
      projectKey,
      checkoutId: matched.checkout.id,
    });
  }
  return { refs, roots: [...rootsMap.values()], error: null };
}
