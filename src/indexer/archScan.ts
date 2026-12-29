/**
 * Zero-dependency ESM / CJS lexical module specifier & intra-repo architecture scanner (`archScan.ts`).
 *
 * Design invariants:
 * 1. Zero native AST binaries (`rolldown`, `oxc`, `typescript` compiler are NOT imported at runtime).
 * 2. Single-pass lexical state machine masks `//` line comments, `/* ... *\/` block comments,
 *    `'...'` / `"..."` strings, nested `` `...${...}...` `` template literals, and `/.../` regex literals
 *    while preserving exact 1-based line numbers.
 * 3. Captures static `import`, `import type` (including inline `{ type Foo }`), `export ... from`,
 *    `export type ... from`, and string-literal `import('...')` / `require('...')`.
 * 4. Enforces `workspaceRunmark` safety invariants: `lstatSync` rejects symlinks (zero repo escape),
 *    skips files `> 5 MB` into `coverageGaps`, supports incremental per-file SHA-256 cache reuse,
 *    and supports zero-checkout historical Git commit scanning via `git ls-tree -r -l` + `git cat-file --batch`.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';

import type {
  ArchBuiltinImportHit,
  ArchCoverageGap,
  ArchFileEdge,
  ArchModuleEdge,
  ArchModuleEdgeSample,
  ArchModuleNode,
  ArchSpecifierKind,
} from '../shared/types.js';

export const ARCH_ANALYZER_VERSION = 'arch-lex-v2';
export const MAX_ARCH_SCAN_FILE_BYTES = 5 * 1024 * 1024;

const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const STATIC_ASSET_EXT_RE = /\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|mp4|wasm|txt|md|sql|html)$/i;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  'out',
  'vendor',
  'Pods',
  'DerivedData',
  '.gradle',
  'target',
  '__pycache__',
]);

const NODE_BUILTIN_SET = new Set<string>(
  builtinModules.flatMap((m) =>
    m.startsWith('node:') ? [m, m.slice('node:'.length)] : [m, `node:${m}`],
  ),
);

export function isNodeBuiltinSpecifier(specifier: string): boolean {
  const trimmed = specifier.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('node:')) return true;
  if (NODE_BUILTIN_SET.has(trimmed)) return true;
  // Subpath imports of bare builtins (e.g. 'fs/promises', 'stream/web')
  if (!trimmed.startsWith('@') && !trimmed.startsWith('.')) {
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx > 0) {
      const rootPkg = trimmed.slice(0, slashIdx);
      if (NODE_BUILTIN_SET.has(rootPkg)) return true;
    }
  }
  return false;
}

export interface ExtractedSpecifier {
  kind: ArchSpecifierKind;
  specifier: string;
  line: number;
  typeOnly: boolean;
  dynamic: boolean;
}

export interface LexicalFileScanOutput {
  specifiers: ExtractedSpecifier[];
  gaps: Array<{ reason: 'dynamic_expression' | 'unterminated_syntax'; line: number; detail?: string }>;
}

interface LexToken {
  type: 'ident' | 'punct' | 'str' | 'tpl' | 'regex';
  value: string;
  line: number;
}

const REGEX_PRECEDER_PUNCTS = new Set([
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  '}',
  ';',
  '+',
  '-',
  '*',
  '%',
  '>',
  '^',
  '~',
]);

const REGEX_PRECEDER_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'else',
  'do',
]);

/**
 * Pure TypeScript single-pass ESM/CJS specifier extractor.
 */
export function extractModuleSpecifiers(sourceRaw: string): LexicalFileScanOutput {
  const source = sourceRaw.startsWith('\uFEFF') ? sourceRaw.slice(1) : sourceRaw;
  const len = source.length;
  let i = 0;
  let line = 1;
  let prevTok: LexToken | null = null;
  const tokens: LexToken[] = [];
  const gaps: LexicalFileScanOutput['gaps'] = [];

  // Skip optional leading shebang `#!/usr/bin/env node`
  if (source.startsWith('#!')) {
    while (i < len && source[i] !== '\n') i += 1;
  }

  const ESCAPE_MAP: Record<string, string> = {
    n: '\n',
    r: '\r',
    t: '\t',
    b: '\b',
    f: '\f',
    v: '\v',
  };

  const templateStack: Array<{ startLine: number; braceDepth: number }> = [];

  const consumeTemplateChunk = (openLine: number): void => {
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\') {
        if (source[i + 1] === '\r' && source[i + 2] === '\n') {
          line += 1;
          i += 3;
        } else {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
        }
        continue;
      }
      if (ch === '\n') {
        line += 1;
        i += 1;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        templateStack.push({ startLine: openLine, braceDepth: 1 });
        prevTok = { type: 'punct', value: '{', line };
        return;
      }
      if (ch === '`') {
        i += 1;
        const tok: LexToken = { type: 'tpl', value: '', line: openLine };
        tokens.push(tok);
        prevTok = tok;
        return;
      }
      i += 1;
    }
    gaps.push({
      reason: 'unterminated_syntax',
      line: openLine,
      detail: 'unterminated template literal',
    });
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const commentStartLine = line;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      if (i >= len) {
        gaps.push({ reason: 'unterminated_syntax', line: commentStartLine, detail: 'unterminated block comment' });
        break;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      const startLine = line;
      i += 1;
      let val = '';
      let closed = false;
      let badEscape = false;
      while (i < len) {
        const cur = source[i]!;
        if (cur === '\\') {
          const esc = source[i + 1];
          if (esc === undefined) break;
          if (esc === '\n') {
            line += 1;
            i += 2;
            continue;
          }
          if (esc === '\r') {
            line += 1;
            i += source[i + 2] === '\n' ? 3 : 2;
            continue;
          }
          if (esc === 'x') {
            const hex = source.slice(i + 2, i + 4);
            if (/^[0-9a-fA-F]{2}$/.test(hex)) {
              val += String.fromCharCode(Number.parseInt(hex, 16));
              i += 4;
            } else {
              badEscape = true;
              gaps.push({
                reason: 'unterminated_syntax',
                line: startLine,
                detail: 'invalid hex escape in string literal',
              });
              i += 2;
            }
            continue;
          }
          if (esc === 'u') {
            if (source[i + 2] === '{') {
              const closeBrace = source.indexOf('}', i + 3);
              const nlBefore = source.indexOf('\n', i + 3);
              const hasClose =
                closeBrace > i + 2 && (nlBefore < 0 || closeBrace < nlBefore);
              const hex = hasClose ? source.slice(i + 3, closeBrace) : '';
              const cp = /^[0-9a-fA-F]{1,6}$/.test(hex) ? Number.parseInt(hex, 16) : -1;
              if (cp >= 0 && cp <= 0x10ffff) {
                val += String.fromCodePoint(cp);
                i = closeBrace + 1;
              } else {
                badEscape = true;
                gaps.push({
                  reason: 'unterminated_syntax',
                  line: startLine,
                  detail: 'invalid unicode codepoint escape in string literal',
                });
                i = hasClose ? closeBrace + 1 : i + 3;
              }
              continue;
            }
            const hex = source.slice(i + 2, i + 6);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              val += String.fromCharCode(Number.parseInt(hex, 16));
              i += 6;
            } else {
              badEscape = true;
              gaps.push({
                reason: 'unterminated_syntax',
                line: startLine,
                detail: 'invalid unicode escape in string literal',
              });
              i += 2;
            }
            continue;
          }
          if (esc === '0' && !/[0-9]/.test(source[i + 2] ?? '')) {
            val += '\0';
            i += 2;
            continue;
          }
          if (esc in ESCAPE_MAP) {
            val += ESCAPE_MAP[esc]!;
            i += 2;
            continue;
          }
          val += esc;
          i += 2;
          continue;
        }
        if (cur === '\n') {
          break;
        }
        if (cur === q) {
          closed = true;
          i += 1;
          break;
        }
        val += cur;
        i += 1;
      }
      if (!closed || badEscape) {
        // In JSX (.tsx), prose text like `<div>Don't</div>` can contain an unquoted apostrophe;
        // newline terminates the scan safely, and malformed import/export literals are caught below.
        continue;
      }
      const tok: LexToken = { type: 'str', value: val, line: startLine };
      tokens.push(tok);
      prevTok = tok;
      continue;
    }
    if (ch === '`') {
      const startLine = line;
      i += 1;
      consumeTemplateChunk(startLine);
      continue;
    }
    if (templateStack.length > 0 && ch === '{') {
      templateStack[templateStack.length - 1]!.braceDepth += 1;
      const tok: LexToken = { type: 'punct', value: '{', line };
      tokens.push(tok);
      prevTok = tok;
      i += 1;
      continue;
    }
    if (templateStack.length > 0 && ch === '}') {
      const top = templateStack[templateStack.length - 1]!;
      if (top.braceDepth > 1) {
        top.braceDepth -= 1;
        const tok: LexToken = { type: 'punct', value: '}', line };
        tokens.push(tok);
        prevTok = tok;
        i += 1;
        continue;
      }
      templateStack.pop();
      i += 1;
      consumeTemplateChunk(top.startLine);
      continue;
    }
    if (ch === '/') {
      const canBeRegex =
        !prevTok ||
        (prevTok.type === 'punct' && REGEX_PRECEDER_PUNCTS.has(prevTok.value)) ||
        (prevTok.type === 'ident' && REGEX_PRECEDER_KEYWORDS.has(prevTok.value));
      if (canBeRegex) {
        i += 1;
        let inClass = false;
        while (i < len && source[i] !== '\n') {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === '[') inClass = true;
          else if (source[i] === ']') inClass = false;
          else if (source[i] === '/' && !inClass) {
            i += 1;
            while (i < len && /[a-z]/i.test(source[i]!)) i += 1;
            break;
          }
          i += 1;
        }
        const tok: LexToken = { type: 'regex', value: '', line };
        prevTok = tok;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i]!)) i += 1;
      const tok: LexToken = { type: 'ident', value: source.slice(start, i), line: startLine };
      tokens.push(tok);
      prevTok = tok;
      continue;
    }
    const tok: LexToken = { type: 'punct', value: ch, line };
    tokens.push(tok);
    prevTok = tok;
    i += 1;
  }

  if (templateStack.length > 0) {
    gaps.push({
      reason: 'unterminated_syntax',
      line: templateStack[0]!.startLine,
      detail: 'unterminated template expression',
    });
  }

  const areBracedSpecifiersAllTypeOnly = (openBraceIdx: number, closeBraceIdx: number): boolean => {
    if (closeBraceIdx <= openBraceIdx + 1) return false;
    let idx = openBraceIdx + 1;
    let itemCount = 0;
    while (idx < closeBraceIdx) {
      const first = tokens[idx];
      if (!first) return false;
      if (first.type === 'punct' && first.value === ',') {
        idx += 1;
        continue;
      }
      itemCount += 1;
      // Must begin with `type <Identifier>` (not `type ,` or `type as Foo` alone)
      const second = tokens[idx + 1];
      if (
        first.type !== 'ident' ||
        first.value !== 'type' ||
        !second ||
        second.type !== 'ident' ||
        second.value === 'as'
      ) {
        return false;
      }
      while (idx < closeBraceIdx && !(tokens[idx]?.type === 'punct' && tokens[idx]?.value === ',')) {
        idx += 1;
      }
    }
    return itemCount > 0;
  };

  const specifiers: ExtractedSpecifier[] = [];

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t]!;
    const prev = tokens[t - 1];
    // Ignore member property accesses like `foo.import` or `foo.require(...)`
    if (prev?.type === 'punct' && prev.value === '.') continue;

    if (tok.type === 'ident' && tok.value === 'import') {
      const nextTok = tokens[t + 1];
      if (!nextTok) {
        gaps.push({ reason: 'unterminated_syntax', line: tok.line, detail: 'incomplete import at EOF' });
        continue;
      }
      // Skip `import.meta`
      if (nextTok.type === 'punct' && nextTok.value === '.') continue;

      // Dynamic `import(...)`
      if (nextTok.type === 'punct' && nextTok.value === '(') {
        const arg = tokens[t + 2];
        const close = tokens[t + 3];
        if (arg?.type === 'str' && close?.type === 'punct' && (close.value === ')' || close.value === ',')) {
          specifiers.push({
            kind: 'dynamic_import',
            specifier: arg.value,
            line: arg.line,
            typeOnly: false,
            dynamic: true,
          });
        } else {
          gaps.push({
            reason: 'dynamic_expression',
            line: tok.line,
            detail: 'non-literal dynamic import()',
          });
        }
        continue;
      }

      // Side-effect `import 'spec'`
      if (nextTok.type === 'str') {
        specifiers.push({
          kind: 'static_import',
          specifier: nextTok.value,
          line: nextTok.line,
          typeOnly: false,
          dynamic: false,
        });
        t += 1;
        continue;
      }

      // `import type ...` (excluding `import type from 'x'` and `import type = require('x')`)
      const afterNext = tokens[t + 2];
      const topLevelType =
        nextTok.type === 'ident' &&
        nextTok.value === 'type' &&
        !(afterNext?.type === 'ident' && afterNext.value === 'from') &&
        !(afterNext?.type === 'punct' && (afterNext.value === '=' || afterNext.value === ','));

      // Handle `import foo = require('bar')`
      if (
        nextTok.type === 'ident' &&
        afterNext?.type === 'punct' &&
        afterNext.value === '=' &&
        tokens[t + 3]?.type === 'ident' &&
        tokens[t + 3]?.value === 'require'
      ) {
        continue;
      }

      let k = t + 1;
      let brace = 0;
      let openBraceIdx = -1;
      let closeBraceIdx = -1;
      let sawNonBracedBinding = false;
      let matchedFrom = false;

      if (topLevelType) k += 1;
      while (k < tokens.length) {
        const cur = tokens[k]!;
        if (cur.type === 'punct' && cur.value === '{') {
          if (brace === 0 && openBraceIdx === -1) openBraceIdx = k;
          brace += 1;
        } else if (cur.type === 'punct' && cur.value === '}') {
          brace = Math.max(0, brace - 1);
          if (brace === 0 && closeBraceIdx === -1) closeBraceIdx = k;
        } else if (brace === 0) {
          if (cur.type === 'ident' && cur.value === 'from') {
            const specTok = tokens[k + 1];
            if (specTok?.type === 'str') {
              const inlineAllType =
                !topLevelType &&
                !sawNonBracedBinding &&
                openBraceIdx > 0 &&
                closeBraceIdx > openBraceIdx &&
                areBracedSpecifiersAllTypeOnly(openBraceIdx, closeBraceIdx);
              specifiers.push({
                kind: 'static_import',
                specifier: specTok.value,
                line: specTok.line,
                typeOnly: topLevelType || inlineAllType,
                dynamic: false,
              });
              t = k + 1;
              matchedFrom = true;
            } else {
              gaps.push({
                reason: 'unterminated_syntax',
                line: cur.line,
                detail: 'missing module string literal after from',
              });
            }
            break;
          }
          if (cur.type === 'punct' && cur.value === ';') {
            break;
          }
          if (!(cur.type === 'punct' && cur.value === ',')) {
            sawNonBracedBinding = true;
          }
        }
        k += 1;
      }
      if (!matchedFrom && k >= tokens.length) {
        gaps.push({
          reason: 'unterminated_syntax',
          line: tok.line,
          detail: 'unterminated import declaration',
        });
      }
    } else if (tok.type === 'ident' && tok.value === 'export') {
      const nextTok = tokens[t + 1];
      if (!nextTok) continue;
      const topLevelType =
        nextTok.type === 'ident' &&
        nextTok.value === 'type' &&
        tokens[t + 2]?.type === 'punct' &&
        (tokens[t + 2]?.value === '*' || tokens[t + 2]?.value === '{');
      const startClause = topLevelType ? tokens[t + 2] : nextTok;
      if (
        !startClause ||
        startClause.type !== 'punct' ||
        (startClause.value !== '*' && startClause.value !== '{')
      ) {
        continue;
      }

      let k = topLevelType ? t + 2 : t + 1;
      let brace = 0;
      let openBraceIdx = -1;
      let closeBraceIdx = -1;

      while (k < tokens.length) {
        const cur = tokens[k]!;
        if (cur.type === 'punct' && cur.value === '{') {
          if (brace === 0 && openBraceIdx === -1) openBraceIdx = k;
          brace += 1;
        } else if (cur.type === 'punct' && cur.value === '}') {
          brace = Math.max(0, brace - 1);
          if (brace === 0) {
            closeBraceIdx = k;
            if (tokens[k + 1]?.type === 'ident' && tokens[k + 1]?.value === 'from') {
              const specTok = tokens[k + 2];
              if (specTok?.type === 'str') {
                const inlineAllType =
                  !topLevelType &&
                  openBraceIdx > 0 &&
                  closeBraceIdx > openBraceIdx &&
                  areBracedSpecifiersAllTypeOnly(openBraceIdx, closeBraceIdx);
                specifiers.push({
                  kind: 're_export',
                  specifier: specTok.value,
                  line: specTok.line,
                  typeOnly: topLevelType || inlineAllType,
                  dynamic: false,
                });
                t = k + 2;
              } else {
                gaps.push({
                  reason: 'unterminated_syntax',
                  line: cur.line,
                  detail: 'missing module string literal after export from',
                });
              }
            }
            break;
          }
        } else if (brace === 0 && cur.type === 'ident' && cur.value === 'from') {
          const specTok = tokens[k + 1];
          if (specTok?.type === 'str') {
            specifiers.push({
              kind: 're_export',
              specifier: specTok.value,
              line: specTok.line,
              typeOnly: topLevelType,
              dynamic: false,
            });
            t = k + 1;
          } else {
            gaps.push({
              reason: 'unterminated_syntax',
              line: cur.line,
              detail: 'missing module string literal after export * from',
            });
          }
          break;
        } else if (brace === 0 && cur.type === 'punct' && cur.value === ';') {
          break;
        }
        k += 1;
      }
    } else if (tok.type === 'ident' && tok.value === 'require') {
      const open = tokens[t + 1];
      if (open?.type === 'punct' && open.value === '(') {
        // Ignore function definitions `function require(...)`
        if (prev?.type === 'ident' && prev.value === 'function') continue;
        const arg = tokens[t + 2];
        const close = tokens[t + 3];
        if (arg?.type === 'str' && close?.type === 'punct' && close.value === ')') {
          specifiers.push({
            kind: 'require',
            specifier: arg.value,
            line: arg.line,
            typeOnly: false,
            dynamic: true,
          });
        } else {
          gaps.push({
            reason: 'dynamic_expression',
            line: tok.line,
            detail: 'non-literal require()',
          });
        }
      }
    }
  }

  return { specifiers, gaps };
}

export interface CachedFileScanEntry {
  hash: string;
  specifiers: ExtractedSpecifier[];
  gaps: LexicalFileScanOutput['gaps'];
}

export interface RawArchScanResult {
  analyzerVersion: string;
  fileCount: number;
  reusedFileCount: number;
  rescannedFileCount: number;
  scanDurationMs: number;
  modules: ArchModuleNode[];
  moduleEdges: ArchModuleEdge[];
  fileEdges: ArchFileEdge[];
  builtinImports: ArchBuiltinImportHit[];
  coverageGaps: ArchCoverageGap[];
  fileCache: Record<string, CachedFileScanEntry>;
}

const KNOWN_MULTI_ROOT_CONTAINERS = new Set(['packages', 'apps', 'crates', 'services', 'modules']);
const KNOWN_SOURCE_ROOTS = ['src', 'web/src', 'lib', 'app', 'server', 'client'] as const;
const EXCLUDED_TOP_LEVEL_DIRS = new Set([
  'tests',
  'test',
  '__tests__',
  'bench',
  'benchmarks',
  'scripts',
  'docs',
  'hooks',
  'plugins',
  'skills',
  'examples',
  'fixtures',
  '.github',
  '.claude-plugin',
  '.codex-plugin',
]);

export function classifyModuleOfFile(relPath: string): { moduleId: string; label: string; rootDir: string } {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = norm.split('/');

  // 1. Monorepo container packages (`packages/<pkg>/...`, `apps/<app>/...`)
  if (parts.length >= 2 && KNOWN_MULTI_ROOT_CONTAINERS.has(parts[0]!)) {
    const modId = `${parts[0]}/${parts[1]}`;
    return { moduleId: modId, label: modId, rootDir: modId };
  }

  // 2. `web/src/<dir>/...` -> `web/<dir>` (or `web/entry` for root files under `web/src/*`)
  if (norm.startsWith('web/src/')) {
    const rest = norm.slice('web/src/'.length);
    if (!rest.includes('/')) {
      return { moduleId: 'web/entry', label: 'web/entry', rootDir: 'web/src' };
    }
    const sub = rest.split('/')[0]!;
    return { moduleId: `web/${sub}`, label: `web/${sub}`, rootDir: `web/src/${sub}` };
  }

  // 3. `src/<dir>/...` -> `src/<dir>` (or `src/entry` for root files under `src/*`)
  if (norm.startsWith('src/')) {
    const rest = norm.slice('src/'.length);
    if (!rest.includes('/')) {
      return { moduleId: 'src/entry', label: 'src/entry', rootDir: 'src' };
    }
    const sub = rest.split('/')[0]!;
    return { moduleId: `src/${sub}`, label: `src/${sub}`, rootDir: `src/${sub}` };
  }

  // 4. Other source roots (`lib/<dir>`, `app/<dir>`, `server/<dir>`, `client/<dir>`)
  for (const sr of ['lib', 'app', 'server', 'client'] as const) {
    if (norm.startsWith(`${sr}/`)) {
      const rest = norm.slice(sr.length + 1);
      if (!rest.includes('/')) {
        return { moduleId: `${sr}/entry`, label: `${sr}/entry`, rootDir: sr };
      }
      const sub = rest.split('/')[0]!;
      return { moduleId: `${sr}/${sub}`, label: `${sr}/${sub}`, rootDir: `${sr}/${sub}` };
    }
  }

  if (parts.length === 1) {
    return { moduleId: 'root/entry', label: 'root/entry', rootDir: '.' };
  }
  return { moduleId: parts[0]!, label: parts[0]!, rootDir: parts[0]! };
}

function isIncludedSourcePath(relPath: string, hasExplicitSourceRoots: boolean): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!CODE_EXT_RE.test(norm)) return false;
  if (norm.endsWith('.d.ts') || /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(norm)) {
    return false;
  }
  const segments = norm.split('/');
  for (const seg of segments.slice(0, -1)) {
    if (SKIP_DIRS.has(seg)) return false;
  }
  const top = segments[0]!;
  if (EXCLUDED_TOP_LEVEL_DIRS.has(top)) return false;

  if (hasExplicitSourceRoots) {
    if (KNOWN_MULTI_ROOT_CONTAINERS.has(top) && segments.length >= 3) return true;
    for (const sr of KNOWN_SOURCE_ROOTS) {
      if (norm.startsWith(`${sr}/`)) return true;
    }
    return false;
  }
  return true;
}

function resolveRelativeTarget(fromFile: string, specifier: string, fileSet: Set<string>): string | null {
  const base = posix.normalize(posix.join(dirname(fromFile), specifier));
  if (base.startsWith('..')) return null;
  const stripped = base.replace(/\.(?:js|jsx|mjs|cjs|mts|cts)$/, '');
  const candidates = [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}.js`,
    `${stripped}.jsx`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
    `${base}/index.jsx`,
  ];
  for (const cand of candidates) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

function assembleArchitectureGraph(params: {
  files: string[];
  perFile: Map<string, CachedFileScanEntry>;
  initialGaps: ArchCoverageGap[];
  reusedFileCount: number;
  rescannedFileCount: number;
  scanDurationMs: number;
}): RawArchScanResult {
  const { files, perFile, initialGaps, reusedFileCount, rescannedFileCount, scanDurationMs } = params;
  const sortedFiles = [...files].sort();
  const fileSet = new Set(sortedFiles);
  const coverageGaps: ArchCoverageGap[] = [...initialGaps];
  const builtinImports: ArchBuiltinImportHit[] = [];

  const moduleMetaById = new Map<string, { id: string; label: string; rootDir: string; fileCount: number }>();
  for (const f of sortedFiles) {
    const mod = classifyModuleOfFile(f);
    const existing = moduleMetaById.get(mod.moduleId);
    if (existing) {
      existing.fileCount += 1;
    } else {
      moduleMetaById.set(mod.moduleId, {
        id: mod.moduleId,
        label: mod.label,
        rootDir: mod.rootDir,
        fileCount: 1,
      });
    }
  }

  // Deduplicate directed file pairs while keeping runtime (`typeOnly=false`) priority over `typeOnly=true`
  const fileEdgeByKey = new Map<string, ArchFileEdge>();
  const fileCache: Record<string, CachedFileScanEntry> = {};

  for (const fromFile of sortedFiles) {
    const entry = perFile.get(fromFile)!;
    fileCache[fromFile] = entry;
    const fromMod = classifyModuleOfFile(fromFile).moduleId;

    for (const g of entry.gaps) {
      coverageGaps.push({
        path: fromFile,
        reason: g.reason,
        line: g.line,
        ...(g.detail ? { detail: g.detail } : {}),
      });
    }

    for (const spec of entry.specifiers) {
      if (isNodeBuiltinSpecifier(spec.specifier)) {
        builtinImports.push({
          file: fromFile,
          moduleId: fromMod,
          specifier: spec.specifier,
          line: spec.line,
          kind: spec.kind,
          typeOnly: spec.typeOnly,
        });
        continue;
      }

      if (!spec.specifier.startsWith('.')) {
        continue;
      }
      if (STATIC_ASSET_EXT_RE.test(spec.specifier)) {
        continue;
      }

      const targetFile = resolveRelativeTarget(fromFile, spec.specifier, fileSet);
      if (!targetFile) {
        coverageGaps.push({
          path: fromFile,
          reason: 'unresolved_relative',
          line: spec.line,
          detail: spec.specifier,
        });
        continue;
      }
      if (targetFile === fromFile) continue;

      const toMod = classifyModuleOfFile(targetFile).moduleId;
      const edgeKey = `${fromFile} -> ${targetFile}`;
      const prev = fileEdgeByKey.get(edgeKey);
      if (!prev) {
        fileEdgeByKey.set(edgeKey, {
          fromFile,
          toFile: targetFile,
          fromModule: fromMod,
          toModule: toMod,
          line: spec.line,
          specifier: spec.specifier,
          typeOnly: spec.typeOnly,
          dynamic: spec.dynamic,
        });
      } else {
        if (prev.typeOnly && !spec.typeOnly) {
          prev.typeOnly = false;
          prev.line = spec.line;
          prev.specifier = spec.specifier;
        }
        if (prev.dynamic && !spec.dynamic) {
          prev.dynamic = false;
        }
      }
    }
  }

  const fileEdges = [...fileEdgeByKey.values()].sort(
    (a, b) => a.fromFile.localeCompare(b.fromFile) || a.toFile.localeCompare(b.toFile),
  );

  // Aggregate cross-module directed edges (`fromModule !== toModule`)
  const moduleEdgeAcc = new Map<
    string,
    {
      fromModule: string;
      toModule: string;
      fileCount: number;
      runtimeCount: number;
      typeOnlyCount: number;
      samples: ArchModuleEdgeSample[];
    }
  >();

  for (const fe of fileEdges) {
    if (fe.fromModule === fe.toModule) continue;
    const key = `${fe.fromModule} -> ${fe.toModule}`;
    let acc = moduleEdgeAcc.get(key);
    if (!acc) {
      acc = {
        fromModule: fe.fromModule,
        toModule: fe.toModule,
        fileCount: 0,
        runtimeCount: 0,
        typeOnlyCount: 0,
        samples: [],
      };
      moduleEdgeAcc.set(key, acc);
    }
    acc.fileCount += 1;
    if (fe.typeOnly) acc.typeOnlyCount += 1;
    else acc.runtimeCount += 1;
    if (acc.samples.length < 12) {
      acc.samples.push({
        fromFile: fe.fromFile,
        toFile: fe.toFile,
        line: fe.line,
        specifier: fe.specifier,
        typeOnly: fe.typeOnly,
      });
    }
  }

  const moduleEdges: ArchModuleEdge[] = [...moduleEdgeAcc.values()]
    .sort((a, b) => a.fromModule.localeCompare(b.fromModule) || a.toModule.localeCompare(b.toModule))
    .map((e) => ({
      fromModule: e.fromModule,
      toModule: e.toModule,
      fileCount: e.fileCount,
      runtimeCount: e.runtimeCount,
      typeOnlyCount: e.typeOnlyCount,
      sampleFiles: e.samples,
    }));

  const incomingByMod = new Map<string, number>();
  const outgoingByMod = new Map<string, number>();
  for (const me of moduleEdges) {
    outgoingByMod.set(me.fromModule, (outgoingByMod.get(me.fromModule) ?? 0) + 1);
    incomingByMod.set(me.toModule, (incomingByMod.get(me.toModule) ?? 0) + 1);
  }

  const modules: ArchModuleNode[] = [...moduleMetaById.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((m) => ({
      id: m.id,
      label: m.label,
      rootDir: m.rootDir,
      fileCount: m.fileCount,
      incomingCount: incomingByMod.get(m.id) ?? 0,
      outgoingCount: outgoingByMod.get(m.id) ?? 0,
      activeRuleIds: [],
    }));

  return {
    analyzerVersion: ARCH_ANALYZER_VERSION,
    fileCount: sortedFiles.length,
    reusedFileCount,
    rescannedFileCount,
    scanDurationMs,
    modules,
    moduleEdges,
    fileEdges,
    builtinImports,
    coverageGaps,
    fileCache,
  };
}

export interface WorkspaceArchTreeProbe {
  exists: boolean;
  treeDigest: string;
  discoveredFiles: string[];
  fileEntries: Map<string, { hash: string; buf: Buffer }>;
  initialGaps: ArchCoverageGap[];
}

/**
 * Content-hash every discoverable source file (including gitignored generated files under `src/**`)
 * while enforcing symlink isolation (`lstatSync` + `realpathSync`) and `<= 5 MB` bounds.
 * Ensures DB snapshot cache keys reflect 100% of scanned disk content without touching `node_modules`.
 */
export function probeWorkspaceArchTree(
  workspaceDir: string,
  maxFileBytes: number = MAX_ARCH_SCAN_FILE_BYTES,
): WorkspaceArchTreeProbe {
  const resolvedRoot = resolve(workspaceDir);
  if (!existsSync(resolvedRoot)) {
    return {
      exists: false,
      treeDigest: 'empty',
      discoveredFiles: [],
      fileEntries: new Map(),
      initialGaps: [],
    };
  }

  const canonicalRoot = realpathSync(resolvedRoot);
  const hasExplicitSourceRoots =
    KNOWN_SOURCE_ROOTS.some((sr) => existsSync(join(canonicalRoot, sr))) ||
    [...KNOWN_MULTI_ROOT_CONTAINERS].some((c) => existsSync(join(canonicalRoot, c)));

  const initialGaps: ArchCoverageGap[] = [];
  const discoveredFiles: string[] = [];

  const walk = (dirPath: string): void => {
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      const rel = relative(canonicalRoot, dirPath).replace(/\\/g, '/');
      if (rel) initialGaps.push({ path: rel, reason: 'unreadable' });
      return;
    }

    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      if (dirPath === canonicalRoot && EXCLUDED_TOP_LEVEL_DIRS.has(ent.name)) continue;

      const full = join(dirPath, ent.name);
      const rel = relative(canonicalRoot, full).replace(/\\/g, '/');
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        initialGaps.push({ path: rel, reason: 'unreadable' });
        continue;
      }

      if (lst.isSymbolicLink()) {
        initialGaps.push({ path: rel, reason: 'symlink_skipped' });
        continue;
      }

      if (lst.isDirectory()) {
        if (hasExplicitSourceRoots && dirPath === canonicalRoot) {
          const canEnter =
            ent.name === 'web' ||
            KNOWN_MULTI_ROOT_CONTAINERS.has(ent.name) ||
            (KNOWN_SOURCE_ROOTS as readonly string[]).includes(ent.name);
          if (!canEnter) continue;
        }
        if (hasExplicitSourceRoots && rel === 'web') {
          const webSrc = join(full, 'src');
          if (existsSync(webSrc)) {
            let webSrcLst;
            try {
              webSrcLst = lstatSync(webSrc);
            } catch {
              webSrcLst = null;
            }
            if (webSrcLst?.isSymbolicLink()) {
              initialGaps.push({ path: 'web/src', reason: 'symlink_skipped' });
            } else if (webSrcLst?.isDirectory()) {
              walk(webSrc);
            }
          }
          continue;
        }
        walk(full);
        continue;
      }

      if (!lst.isFile()) continue;
      if (!isIncludedSourcePath(rel, hasExplicitSourceRoots)) continue;

      let realFile: string;
      try {
        realFile = realpathSync(full);
      } catch {
        initialGaps.push({ path: rel, reason: 'unreadable' });
        continue;
      }
      if (!realFile.startsWith(`${canonicalRoot}${sep}`) && realFile !== canonicalRoot) {
        initialGaps.push({ path: rel, reason: 'symlink_skipped', detail: 'outside canonical root' });
        continue;
      }

      if (lst.size > maxFileBytes) {
        initialGaps.push({
          path: rel,
          reason: 'large_file_skipped',
          detail: `${lst.size} bytes exceeds ${maxFileBytes} byte limit`,
        });
        continue;
      }

      discoveredFiles.push(rel);
    }
  };

  walk(canonicalRoot);
  discoveredFiles.sort();

  const fileEntries = new Map<string, { hash: string; buf: Buffer }>();
  const treeHasher = createHash('sha256');

  for (const rel of discoveredFiles) {
    const full = join(canonicalRoot, rel);
    let buf: Buffer;
    try {
      buf = readFileSync(full);
    } catch {
      initialGaps.push({ path: rel, reason: 'unreadable' });
      continue;
    }
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 24);
    fileEntries.set(rel, { hash, buf });
    treeHasher.update(`${rel}:${hash}\n`);
  }

  for (const g of [...initialGaps].sort((a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason))) {
    treeHasher.update(`gap:${g.path}:${g.reason}\n`);
  }

  return {
    exists: true,
    treeDigest: treeHasher.digest('hex').slice(0, 20),
    discoveredFiles,
    fileEntries,
    initialGaps,
  };
}

/**
 * Scan a live local working tree on disk (including dirty/untracked source files),
 * enforcing symlink isolation (`lstatSync` + `realpathSync`) and `<= 5 MB` file bounds.
 */
export function scanWorkspaceArchitecture(
  workspaceDir: string,
  options: {
    previousFileCache?: Record<string, CachedFileScanEntry> | null;
    maxFileBytes?: number;
    preProbed?: WorkspaceArchTreeProbe;
  } = {},
): RawArchScanResult {
  const startedAt = performance.now();
  const maxBytes = options.maxFileBytes ?? MAX_ARCH_SCAN_FILE_BYTES;
  const prevCache = options.previousFileCache ?? null;
  const probed = options.preProbed ?? probeWorkspaceArchTree(workspaceDir, maxBytes);

  if (!probed.exists) {
    return {
      analyzerVersion: ARCH_ANALYZER_VERSION,
      fileCount: 0,
      reusedFileCount: 0,
      rescannedFileCount: 0,
      scanDurationMs: 0,
      modules: [],
      moduleEdges: [],
      fileEdges: [],
      builtinImports: [],
      coverageGaps: [],
      fileCache: {},
    };
  }

  const perFile = new Map<string, CachedFileScanEntry>();
  let reusedFileCount = 0;
  let rescannedFileCount = 0;

  for (const rel of probed.discoveredFiles) {
    const entry = probed.fileEntries.get(rel);
    if (!entry) continue;
    const cached = prevCache?.[rel];
    if (cached && cached.hash === entry.hash) {
      perFile.set(rel, cached);
      reusedFileCount += 1;
    } else {
      const parsed = extractModuleSpecifiers(entry.buf.toString('utf8'));
      perFile.set(rel, {
        hash: entry.hash,
        specifiers: parsed.specifiers,
        gaps: parsed.gaps,
      });
      rescannedFileCount += 1;
    }
  }

  const validFiles = probed.discoveredFiles.filter((f) => perFile.has(f));
  const scanDurationMs = Math.max(0, Math.round(performance.now() - startedAt));

  return assembleArchitectureGraph({
    files: validFiles,
    perFile,
    initialGaps: probed.initialGaps,
    reusedFileCount,
    rescannedFileCount,
    scanDurationMs,
  });
}

/**
 * Scan any historical Git commit or ref (`a5edbec`, `main`, `HEAD`) in <= 2 Git subprocesses
 * (`git ls-tree -r -l -z` + single batched `git cat-file --batch`) with zero checkout mutation.
 */
export function scanGitCommitArchitecture(
  repoDir: string,
  commitRef: string,
  options: {
    previousFileCache?: Record<string, CachedFileScanEntry> | null;
    maxFileBytes?: number;
  } = {},
): RawArchScanResult | null {
  const startedAt = performance.now();
  const root = resolve(repoDir);
  if (!existsSync(root) || !commitRef.trim()) return null;
  const maxBytes = options.maxFileBytes ?? MAX_ARCH_SCAN_FILE_BYTES;
  const prevCache = options.previousFileCache ?? null;

  const lsRes = spawnSync('git', ['ls-tree', '-r', '-l', '-z', commitRef.trim()], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  if (lsRes.error || lsRes.status !== 0 || typeof lsRes.stdout !== 'string') {
    return null;
  }

  interface TreeBlobEntry {
    mode: string;
    blobSha: string;
    size: number;
    relPath: string;
  }

  const rawEntries: TreeBlobEntry[] = [];
  for (const chunk of lsRes.stdout.split('\0')) {
    if (!chunk) continue;
    const tabIdx = chunk.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = chunk.slice(0, tabIdx).trim().split(/\s+/);
    const relPath = chunk.slice(tabIdx + 1);
    if (meta.length < 4 || !relPath) continue;
    const [mode = '', objType = '', blobSha = '', sizeStr = '0'] = meta;
    if (mode === '120000') {
      rawEntries.push({ mode, blobSha, size: 0, relPath });
      continue;
    }
    if (objType !== 'blob') continue;
    rawEntries.push({ mode, blobSha, size: Number.parseInt(sizeStr, 10) || 0, relPath });
  }

  const hasExplicitSourceRoots = rawEntries.some((e) => {
    const p = e.relPath;
    return (
      KNOWN_SOURCE_ROOTS.some((sr) => p.startsWith(`${sr}/`)) ||
      [...KNOWN_MULTI_ROOT_CONTAINERS].some((c) => p.startsWith(`${c}/`))
    );
  });

  const initialGaps: ArchCoverageGap[] = [];
  const targetBlobs: TreeBlobEntry[] = [];

  for (const entry of rawEntries) {
    if (entry.mode === '120000') {
      if (CODE_EXT_RE.test(entry.relPath)) {
        initialGaps.push({ path: entry.relPath, reason: 'symlink_skipped' });
      }
      continue;
    }
    if (!isIncludedSourcePath(entry.relPath, hasExplicitSourceRoots)) continue;
    if (entry.size > maxBytes) {
      initialGaps.push({
        path: entry.relPath,
        reason: 'large_file_skipped',
        detail: `${entry.size} bytes exceeds ${maxBytes} byte limit`,
      });
      continue;
    }
    targetBlobs.push(entry);
  }

  const perFile = new Map<string, CachedFileScanEntry>();
  const toFetch: TreeBlobEntry[] = [];
  let reusedFileCount = 0;

  for (const entry of targetBlobs) {
    const cached = prevCache?.[entry.relPath];
    // For git commits, `blob:${blobSha.slice(0,20)}` or matching SHA-256 can reuse directly if keyed by blobSha
    if (cached && cached.hash === `blob:${entry.blobSha.slice(0, 20)}`) {
      perFile.set(entry.relPath, cached);
      reusedFileCount += 1;
    } else {
      toFetch.push(entry);
    }
  }

  let rescannedFileCount = 0;
  if (toFetch.length > 0) {
    const batchInput = `${toFetch.map((e) => e.blobSha).join('\n')}\n`;
    const catRes = spawnSync('git', ['cat-file', '--batch'], {
      cwd: root,
      input: batchInput,
      timeout: 20_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    if (catRes.error || catRes.status !== 0 || !Buffer.isBuffer(catRes.stdout)) {
      return null;
    }

    const buf = catRes.stdout;
    let offset = 0;
    for (const entry of toFetch) {
      const nlIdx = buf.indexOf(0x0a, offset);
      if (nlIdx < 0) break;
      const header = buf.subarray(offset, nlIdx).toString('utf8');
      const headerParts = header.trim().split(/\s+/);
      const byteLen = Number.parseInt(headerParts[2] ?? '-1', 10);
      offset = nlIdx + 1;
      if (byteLen < 0 || offset + byteLen > buf.length) {
        initialGaps.push({ path: entry.relPath, reason: 'unreadable' });
        break;
      }
      const contentBuf = buf.subarray(offset, offset + byteLen);
      offset += byteLen;
      if (buf[offset] === 0x0a) offset += 1;

      const parsed = extractModuleSpecifiers(contentBuf.toString('utf8'));
      perFile.set(entry.relPath, {
        hash: `blob:${entry.blobSha.slice(0, 20)}`,
        specifiers: parsed.specifiers,
        gaps: parsed.gaps,
      });
      rescannedFileCount += 1;
    }
  }

  const validFiles = targetBlobs.map((e) => e.relPath).filter((f) => perFile.has(f));
  const scanDurationMs = Math.max(0, Math.round(performance.now() - startedAt));

  return assembleArchitectureGraph({
    files: validFiles,
    perFile,
    initialGaps,
    reusedFileCount,
    rescannedFileCount,
    scanDurationMs,
  });
}
