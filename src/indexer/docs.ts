import { createHash } from 'node:crypto';

import { redactText } from '../domain/projectKey.js';
import { gitReadOnly, type GitCall } from './git.js';
import { ReadOnlyGuard, sepSafe } from './guard.js';

export const DOC_MAX_FILES = 2000;
export const DOC_MAX_BYTES = 1024 * 1024;
export const EXCERPT_MAX_CHARS = 1200;
export const CODE_PLACEHOLDER = '[code block omitted]';
export const INLINE_PLACEHOLDER = '[omitted]';

const ROOT_DOC_NAMES: ReadonlySet<string> = new Set([
  'claude.md',
  'agents.md',
  'readme.md',
  'readme.zh.md',
  'readme.zh-cn.md',
  'architecture.md',
  'contributing.md',
  'changelog.md',
  'task_plan.md',
  'findings.md',
  'progress.md',
]);

const NOISE_IN_DOC_TREES: ReadonlySet<string> = new Set([
  'node_modules',
  'build',
  'dist',
  '.git',
  '.next',
  'target',
  'vendor',
  '__pycache__',
  '.dart_tool',
  '.gradle',
  'pods',
  'third_party',
  'third-party',
  'coverage',
]);

export interface RepoDoc {
  path: string;
  sourceVersion: string;
  digest: string;
  byteSize: number;
  excerpt: string;
  body?: string;
  redacted: boolean;
}

export interface PreparedDoc {
  digest: string;
  byteSize: number;
  excerpt: string;
  body: string;
  redacted: boolean;
}

export interface ListDocsOptions {
  guard?: ReadOnlyGuard;
  maxFiles?: number;
}

export interface CollectDocsOptions extends ListDocsOptions {
  root?: string;
  sink?: GitCall[];
  maxBytes?: number;
  gitUsable?: boolean;
  timeoutMs?: number;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function normalizeDocText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, ''))
    .join('\n');
}

function fenceClose(line: string, fence: { char: string; length: number }): boolean {
  const marker = fence.char === '`' ? '`' : '~';
  const pattern = new RegExp(`^\\s*(?:>\\s*)*${marker}{${fence.length},}\\s*$`);
  return pattern.test(line);
}

export function stripCodeBlocks(text: string): { text: string; stripped: boolean } {
  const lines = text.split('\n');
  const out: string[] = [];
  let stripped = false;
  let fence: { char: string; length: number } | null = null;
  let inDiff = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (fence) {
      if (fenceClose(line, fence)) fence = null;
      continue;
    }

    const open = /^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open?.[1]) {
      fence = { char: open[1][0] ?? '`', length: open[1].length };
      stripped = true;
      out.push(CODE_PLACEHOLDER);
      continue;
    }

    if (inDiff) {
      if (line === '' || !isDiffBodyLine(line)) {
        inDiff = false;
        out.push(line);
        continue;
      }
      continue;
    }

    const diffStart =
      /^(diff --git |Index: )/.test(line) ||
      (/^--- a\//.test(line) && /^\+\+\+ b\//.test(lines[index + 1] ?? ''));
    if (diffStart) {
      inDiff = true;
      stripped = true;
      out.push(CODE_PLACEHOLDER);
      continue;
    }

    out.push(line);
  }

  return { text: out.join('\n'), stripped };
}

function isDiffBodyLine(line: string): boolean {
  if (/^(\+|-|\\| )/.test(line)) return true;
  return /^(index [0-9a-f]{7,}|new file mode |deleted file mode |similarity index |rename (from|to) |old mode |new mode |@@ )/.test(
    line,
  );
}

export function looksSensitiveInline(content: string): boolean {
  const token = content.trim();
  if (token === '') return false;
  if (/\b(gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/.test(token)) {
    return true;
  }
  if (/\b[0-9a-fA-F]{16,}\b/.test(token)) return true;
  if (/\s-{1,2}[A-Z][A-Za-z-]*/.test(token)) return true;
  if (/\s[A-Z][A-Z0-9_]{2,}\b/.test(token)) return true;
  if (/\b[A-Za-z0-9_-]{24,}\b/.test(token) && /[0-9_-]/.test(token)) return true;
  return false;
}

export function omitInlineCommands(text: string): { text: string; stripped: boolean } {
  let stripped = false;
  let replaced = text.replace(/(`{3,})([^`]+?)\1/gu, () => {
    stripped = true;
    return INLINE_PLACEHOLDER;
  });
  replaced = replaced.replace(/(`+)([^`]+?)\1/gu, (whole, _ticks: string, inner: string) => {
    if (!looksSensitiveInline(inner)) return whole;
    stripped = true;
    return INLINE_PLACEHOLDER;
  });
  if (/`{3,}/.test(replaced)) {
    replaced = replaced.replace(/`{3,}/g, () => {
      stripped = true;
      return INLINE_PLACEHOLDER;
    });
  }
  return { text: replaced, stripped };
}

export function takeExcerpt(text: string, max: number = EXCERPT_MAX_CHARS): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const lastBreak = slice.lastIndexOf('\n');
  if (lastBreak > max / 2) return slice.slice(0, lastBreak);
  return Array.from(text).slice(0, max).join('');
}

export function stripExtractionCode(raw: string): string {
  let fence: { marker: string; length: number } | null = null;
  let htmlBlock = false;
  let diff = false;
  const output: string[] = [];
  for (const original of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const line = original.replace(/^\s*(?:>\s*)+/, '');
    if (htmlBlock) {
      if (/<\/(?:pre|script|style)>/i.test(line)) htmlBlock = false;
      continue;
    }
    if (/<(?:pre|script|style)(?:\s|>)/i.test(line)) {
      if (!/<\/(?:pre|script|style)>/i.test(line)) htmlBlock = true;
      output.push(CODE_PLACEHOLDER);
      continue;
    }
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence.marker && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = { marker: marker[0]!, length: marker.length };
      output.push(CODE_PLACEHOLDER);
      continue;
    }
    if (/^(?: {4,}|\t)/.test(original)) continue;
    if (/^(?:diff --git |Index: |@@\s)/.test(line)) {
      diff = true;
      output.push(CODE_PLACEHOLDER);
      continue;
    }
    if (diff) {
      if (!line.trim() || /^#{1,6}\s/.test(line)) diff = false;
      else continue;
    }
    output.push(original);
  }
  return output.join('\n');
}

export function prepareDoc(text: string, options: { excerptMaxChars?: number } = {}): PreparedDoc {
  const normalized = normalizeDocText(text);
  const digest = sha256Hex(normalized);
  const byteSize = Buffer.byteLength(text, 'utf8');

  const withoutBlocks = stripCodeBlocks(normalized);
  const withoutInline = omitInlineCommands(withoutBlocks.text);
  const safeText = redactText(withoutInline.text);
  const redacted =
    withoutBlocks.stripped || withoutInline.stripped || safeText !== withoutInline.text;

  return {
    digest,
    byteSize,
    excerpt: takeExcerpt(safeText, options.excerptMaxChars ?? EXCERPT_MAX_CHARS),
    body: redactText(omitInlineCommands(stripCodeBlocks(stripExtractionCode(normalized)).text).text),
    redacted,
  };
}

export function sanitizeStoredDocExcerpt(text: string): string {
  return redactText(omitInlineCommands(stripCodeBlocks(normalizeDocText(text)).text).text);
}

export function sanitizeStoredDocBody(text: string): string {
  return redactText(
    omitInlineCommands(stripCodeBlocks(stripExtractionCode(normalizeDocText(text))).text).text,
  );
}

function gateFor(repoPath: string, provided?: ReadOnlyGuard): ReadOnlyGuard {
  return provided ?? new ReadOnlyGuard(repoPath);
}

function walkDocs(
  gate: ReadOnlyGuard,
  relDir: string,
  accept: (basename: string) => boolean,
  out: Set<string>,
  maxFiles: number,
  depth = 0,
): void {
  if (out.size >= maxFiles) return;
  let entries: ReturnType<ReadOnlyGuard['readdir']>;
  try {
    entries = gate.readdir(relDir);
  } catch {
    return;
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (out.size >= maxFiles) return;
    if (NOISE_IN_DOC_TREES.has(entry.name.toLowerCase())) continue;
    const rel = relDir === '.' ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.isSymbolicLink() || depth >= 16) continue;
      try {
        if (gate.exists(`${rel}/.git`)) continue;
      } catch {
        continue;
      }
      walkDocs(gate, rel, accept, out, maxFiles, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    if (accept(entry.name.toLowerCase())) out.add(rel);
  }
}

export function listDocPaths(repoPath: string, options: ListDocsOptions = {}): string[] {
  const maxFiles = options.maxFiles ?? DOC_MAX_FILES;
  const gate = gateFor(repoPath, options.guard);
  const found = new Set<string>();

  try {
    if (!gate.exists('.')) return [];
  } catch {
    return [];
  }

  try {
    for (const entry of gate.readdir('.')) {
      if (!entry.isFile()) continue;
      if (ROOT_DOC_NAMES.has(entry.name.toLowerCase())) found.add(entry.name);
    }
  } catch {
    return [];
  }

  walkDocs(gate, '.', (name) => name.endsWith('.md') || name.endsWith('.markdown'), found, maxFiles);

  return [...found]
    .map((path) => sepSafe(path))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, maxFiles);
}

function fetchBlobShas(
  repoPath: string,
  paths: string[],
  options: CollectDocsOptions,
): Map<string, string> {
  const result = new Map<string, string>();
  if (paths.length === 0) return result;
  const gitOptions = { root: options.root, sink: options.sink, timeoutMs: options.timeoutMs ?? 20_000 };
  const call = gitReadOnly(repoPath, ['ls-files', '-s', '-z', '--', ...paths], gitOptions);
  if (!call.ok) return result;
  for (const chunk of call.stdout.split('\u0000')) {
    if (chunk === '') continue;
    const tab = chunk.indexOf('\t');
    if (tab < 0) continue;
    const meta = chunk.slice(0, tab).trim().split(' ');
    const sha = meta[1];
    const path = chunk.slice(tab + 1);
    if (sha && path !== '') result.set(sepSafe(path), sha);
  }
  return result;
}

function commitShaFor(repoPath: string, path: string, options: CollectDocsOptions): string | null {
  const gitOptions = { root: options.root, sink: options.sink, timeoutMs: options.timeoutMs ?? 20_000 };
  const call = gitReadOnly(repoPath, ['log', '-1', '--format=%H', '--', path], gitOptions);
  if (!call.ok) return null;
  const sha = call.stdout.trim();
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

export function collectDocs(repoPath: string, options: CollectDocsOptions = {}): RepoDoc[] {
  const maxFiles = options.maxFiles ?? DOC_MAX_FILES;
  const maxBytes = options.maxBytes ?? DOC_MAX_BYTES;
  const gitUsable = options.gitUsable ?? true;
  const gate = gateFor(repoPath, options.guard);

  const paths = listDocPaths(repoPath, { guard: gate, maxFiles });
  const blobShas = gitUsable ? fetchBlobShas(repoPath, paths, options) : new Map<string, string>();

  const docs: RepoDoc[] = [];
  for (const path of paths) {
    let size = 0;
    try {
      size = gate.stat(path).size;
    } catch {
      continue;
    }
    if (size > maxBytes) continue;

    let raw = '';
    try {
      raw = gate.readText(path);
    } catch {
      continue;
    }
    if (raw.includes('\u0000')) continue;

    const prepared = prepareDoc(raw);
    let sourceVersion = blobShas.get(path) ?? null;
    if (!sourceVersion && gitUsable) sourceVersion = commitShaFor(repoPath, path, options);
    if (!sourceVersion) sourceVersion = `wt:${prepared.digest.slice(0, 12)}`;

    docs.push({
      path,
      sourceVersion,
      digest: prepared.digest,
      byteSize: prepared.byteSize,
      excerpt: prepared.excerpt,
      body: prepared.body,
      redacted: prepared.redacted,
    });
  }
  return docs;
}
