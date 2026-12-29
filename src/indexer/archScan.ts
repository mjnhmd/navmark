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

export const ARCH_ANALYZER_VERSION = 'arch-lex-v3';
export const MAX_ARCH_SCAN_FILE_BYTES = 5 * 1024 * 1024;

const TS_JS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|ets|vue)$/;
const JVM_EXT_RE = /\.(?:kt|java)$/;
const DART_EXT_RE = /\.dart$/;
const GRADLE_FILE_RE = /(?:^|\/)(?:settings\.gradle(?:\.kts)?|build\.gradle(?:\.kts)?)$/;
const PUBSPEC_FILE_RE = /(?:^|\/)pubspec\.yaml$/;
const MAVEN_POM_RE = /(?:^|\/)pom\.xml$/;
const SUB_PKG_JSON_RE = /^.+\/package\.json$/;

const TOOL_CONFIG_FILE_RE =
  /(?:^|\/)(?:vite|vitest|jest|eslint|prettier|tailwind|postcss|rollup|webpack|babel|metro|react-native|tsup|playwright|cypress)\.config\.(?:ts|js|mjs|cjs|mts|cts)$/;
const STATIC_ASSET_EXT_RE =
  /\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|mp4|wasm|txt|md|sql|html|json)$/i;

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
  'gradle',
  '.dart_tool',
  'target',
  '__pycache__',
  'ephemeral',
  'Frameworks',
  'Libraries',
  'CMakeFiles',
  'cxx',
  '.cxx',
  'flutter_ai_repo',
  'originApk',
  'bundle-output',
  'captures',
  'tmp-device-logs',
  'logs',
  'tmp',
  'temp',
  'deps',
  'third_party',
  '3rdparty',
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
  jvmPackage?: string;
  jvmTypes?: string[];
  gradleIncludes?: string[];
  gradleProjectDirs?: Record<string, string>;
  dartPkgName?: string;
  mavenArtifactId?: string;
  jsPkgName?: string;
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

const KNOWN_MULTI_ROOT_CONTAINERS = new Set([
  'packages',
  'apps',
  'crates',
  'services',
  'modules',
  'capabilities',
]);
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
  'openspec',
  'devimages',
  '.github',
  '.claude-plugin',
  '.codex-plugin',
]);

export function classifyModuleOfFile(relPath: string): { moduleId: string; label: string; rootDir: string } {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = norm.split('/');

  // 1. Monorepo container packages (`packages/<pkg>/...`, `apps/<app>/...`, `capabilities/<cap>/...`)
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

function isManifestArchPath(normPath: string): boolean {
  return (
    GRADLE_FILE_RE.test(normPath) ||
    PUBSPEC_FILE_RE.test(normPath) ||
    MAVEN_POM_RE.test(normPath) ||
    SUB_PKG_JSON_RE.test(normPath)
  );
}

function isIncludedArchPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  const segments = norm.split('/');
  for (const seg of segments.slice(0, -1)) {
    if (seg.startsWith('.') || SKIP_DIRS.has(seg)) return false;
  }
  const top = segments[0]!;
  if (top.startsWith('.') || EXCLUDED_TOP_LEVEL_DIRS.has(top)) return false;
  // Exclude nested `example/` or `examples/` demo apps inside plugin packages
  if (segments.slice(0, -1).some((s) => s === 'example' || s === 'examples')) return false;

  if (isManifestArchPath(norm)) {
    return true;
  }

  if (TS_JS_EXT_RE.test(norm)) {
    if (norm.endsWith('.d.ts')) return false;
    if (/\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|ets)$/.test(norm)) return false;
    if (TOOL_CONFIG_FILE_RE.test(norm) && !norm.startsWith('src/') && !norm.includes('/src/')) {
      return false;
    }
    if (segments.slice(0, -1).some((s) => s === 'test' || s === 'tests' || s === '__tests__')) {
      return false;
    }
    return true;
  }

  if (JVM_EXT_RE.test(norm)) {
    if (/(?:^|\/)src\/(?:test|androidTest)\//.test(norm)) return false;
    if (/(?:Test|Tests|Spec)\.(?:kt|java)$/.test(norm)) return false;
    return true;
  }

  if (DART_EXT_RE.test(norm)) {
    if (/(?:^|\/)(?:test|integration_test)\//.test(norm)) return false;
    if (/_test\.dart$/.test(norm)) return false;
    if (/\.(?:g|freezed|mocks)\.dart$/.test(norm)) return false;
    return true;
  }

  return false;
}

/**
 * Replace `//` line comments, `/* ... *\/` block comments, and optionally string literals with spaces
 * while preserving `\n` 1:1 so 1-based line numbers remain exact.
 */
function stripCLikeCommentsPreservingLines(source: string, maskStrings: boolean): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < len && source[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(source[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < len) {
        out.push(' ', ' ');
        i += 2;
      }
      continue;
    }
    if ((ch === '"' || ch === "'") && source[i + 1] === ch && source[i + 2] === ch) {
      const q = ch;
      out.push(' ', ' ', ' ');
      i += 3;
      while (i < len && !(source[i] === q && source[i + 1] === q && source[i + 2] === q)) {
        out.push(source[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < len) {
        out.push(' ', ' ', ' ');
        i += 3;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      if (maskStrings) out.push(' ');
      else out.push(ch);
      i += 1;
      while (i < len && source[i] !== q && source[i] !== '\n') {
        if (source[i] === '\\') {
          if (maskStrings) {
            out.push(' ');
            if (i + 1 < len) out.push(source[i + 1] === '\n' ? '\n' : ' ');
          } else {
            out.push(source[i]!);
            if (i + 1 < len) out.push(source[i + 1]!);
          }
          i += 2;
          continue;
        }
        out.push(maskStrings ? ' ' : source[i]!);
        i += 1;
      }
      if (i < len && source[i] === q) {
        out.push(maskStrings ? ' ' : q);
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

const IGNORED_JVM_IMPORT_PREFIXES = [
  'java.',
  'javax.',
  'kotlin.',
  'kotlinx.',
  'android.',
  'androidx.',
  'dalvik.',
  'org.json.',
  'org.xml.',
  'org.w3c.',
  'sun.',
  'com.intellij.',
];

function extractVueSfcSpecifiers(source: string): LexicalFileScanOutput {
  // Blank out everything outside `<script...>` ... `</script>` while keeping `\n` 1:1
  const out: string[] = Array.from(source, (ch): string => (ch === '\n' ? '\n' : ' '));
  const scriptBlockRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptBlockRe.exec(source)) !== null) {
    const fullMatch = m[0];
    const body = m[1] ?? '';
    const openEndOffset = m.index + fullMatch.indexOf('>') + 1;
    for (let k = 0; k < body.length; k += 1) {
      out[openEndOffset + k] = body[k]!;
    }
  }
  return extractModuleSpecifiers(out.join(''));
}

function scanSingleArchFile(relPath: string, hash: string, sourceRaw: string): CachedFileScanEntry {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');

  // 1. Vue SFC (`.vue`)
  if (norm.endsWith('.vue')) {
    const parsed = extractVueSfcSpecifiers(sourceRaw);
    return { hash, specifiers: parsed.specifiers, gaps: parsed.gaps };
  }

  // 2. TypeScript / JavaScript / ArkTS
  if (TS_JS_EXT_RE.test(norm)) {
    const parsed = extractModuleSpecifiers(sourceRaw);
    return { hash, specifiers: parsed.specifiers, gaps: parsed.gaps };
  }

  // 3. Kotlin / Java (`.kt`, `.java`)
  if (JVM_EXT_RE.test(norm)) {
    const stripped = stripCLikeCommentsPreservingLines(sourceRaw, true);
    const lines = stripped.split('\n');
    let jvmPackage: string | undefined;
    const specifiers: ExtractedSpecifier[] = [];

    for (let idx = 0; idx < lines.length; idx += 1) {
      const ln = lines[idx]!;
      if (!jvmPackage) {
        const pkgMatch = /^\s*package\s+([A-Za-z_][A-Za-z0-9_.]*)/.exec(ln);
        if (pkgMatch?.[1]) {
          jvmPackage = pkgMatch[1];
          continue;
        }
      }
      const impMatch =
        /^\s*import\s+(?:static\s+)?([A-Za-z_][A-Za-z0-9_.]*(?:\.\*)?)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?\s*;?/.exec(
          ln,
        );
      if (impMatch?.[1]) {
        const target = impMatch[1];
        if (IGNORED_JVM_IMPORT_PREFIXES.some((p) => target.startsWith(p))) continue;
        specifiers.push({
          kind: 'static_import',
          specifier: `jvm:${target}`,
          line: idx + 1,
          typeOnly: false,
          dynamic: false,
        });
      }
    }

    const typeSet = new Set<string>();
    const fileStem = (norm.split('/').pop() ?? '').replace(/\.(?:kt|java)$/, '');
    if (fileStem && /^[A-Za-z_][A-Za-z0-9_]*$/.test(fileStem)) {
      typeSet.add(fileStem);
    }
    const declRe = /\b(?:class|interface|object|enum|typealias|record)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
    let dm: RegExpExecArray | null;
    while ((dm = declRe.exec(stripped)) !== null) {
      if (dm[1] && dm[1] !== 'class') typeSet.add(dm[1]);
    }

    return {
      hash,
      specifiers,
      gaps: [],
      ...(jvmPackage ? { jvmPackage } : {}),
      ...(typeSet.size > 0 ? { jvmTypes: [...typeSet] } : {}),
    };
  }

  // 4. Dart / Flutter (`.dart`)
  if (DART_EXT_RE.test(norm)) {
    const stripped = stripCLikeCommentsPreservingLines(sourceRaw, false);
    const lines = stripped.split('\n');
    const specifiers: ExtractedSpecifier[] = [];
    for (let idx = 0; idx < lines.length; idx += 1) {
      const ln = lines[idx]!;
      const m = /^\s*(import|export|part)\s+(?!of\b)['"]([^'"]+)['"]/.exec(ln);
      if (!m?.[2]) continue;
      const directive = m[1]!;
      const uri = m[2].trim();
      if (!uri || uri.startsWith('dart:') || uri.startsWith('package:flutter/')) continue;
      if (/\.(?:g|freezed|mocks)\.dart$/.test(uri)) continue;

      if (uri.startsWith('package:')) {
        specifiers.push({
          kind: directive === 'export' ? 're_export' : 'static_import',
          specifier: `dartpkg:${uri.slice('package:'.length)}`,
          line: idx + 1,
          typeOnly: false,
          dynamic: false,
        });
      } else {
        const relSpec = uri.startsWith('.') ? uri : `./${uri}`;
        specifiers.push({
          kind: directive === 'export' ? 're_export' : 'static_import',
          specifier: relSpec,
          line: idx + 1,
          typeOnly: false,
          dynamic: false,
        });
      }
    }
    return { hash, specifiers, gaps: [] };
  }

  // 5. Gradle (`settings.gradle[.kts]`, `build.gradle[.kts]`)
  if (GRADLE_FILE_RE.test(norm)) {
    const stripped = stripCLikeCommentsPreservingLines(sourceRaw, false);
    const baseName = norm.split('/').pop() ?? '';
    if (baseName.startsWith('settings.gradle')) {
      const gradleIncludes: string[] = [];
      const gradleProjectDirs: Record<string, string> = {};
      for (const ln of stripped.split('\n')) {
        if (/\binclude\b/.test(ln) && !/\bincludeBuild\b/.test(ln)) {
          const strRe = /['"](:[A-Za-z0-9_:-]+)['"]/g;
          let sm: RegExpExecArray | null;
          while ((sm = strRe.exec(ln)) !== null) {
            if (sm[1] && !gradleIncludes.includes(sm[1])) gradleIncludes.push(sm[1]);
          }
        }
        const dirMatch =
          /project\s*\(\s*['"](:[A-Za-z0-9_:-]+)['"]\s*\)\.projectDir\s*=\s*(?:new\s+)?File\s*\(([^)]+)\)/.exec(
            ln,
          );
        if (dirMatch?.[1] && dirMatch[2]) {
          const strLiterals = [...dirMatch[2].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]!);
          const candidateDir = strLiterals[strLiterals.length - 1]?.replace(/\\/g, '/').replace(/^\/+/, '');
          if (candidateDir && !candidateDir.startsWith('..') && !candidateDir.includes('/..')) {
            gradleProjectDirs[dirMatch[1]] = candidateDir;
          }
        }
      }
      return {
        hash,
        specifiers: [],
        gaps: [],
        ...(gradleIncludes.length > 0 ? { gradleIncludes } : {}),
        ...(Object.keys(gradleProjectDirs).length > 0 ? { gradleProjectDirs } : {}),
      };
    }

    // `build.gradle` / `build.gradle.kts`
    const specifiers: ExtractedSpecifier[] = [];
    const lines = stripped.split('\n');
    for (let idx = 0; idx < lines.length; idx += 1) {
      const ln = lines[idx]!;
      const projRe = /\bproject\s*\(\s*(?:path\s*[:=]\s*)?['"](:[A-Za-z0-9_:-]+)['"]\s*\)/g;
      let pm: RegExpExecArray | null;
      while ((pm = projRe.exec(ln)) !== null) {
        if (/\.projectDir\s*=/.test(ln)) continue;
        const isTestDep = /\b(?:testImplementation|androidTestImplementation|testApi|androidTestApi|testCompileOnly)\b/.test(
          ln,
        );
        if (isTestDep) continue;
        const isCompileOnly = /\bcompileOnly\b/.test(ln);
        specifiers.push({
          kind: 'static_import',
          specifier: `gradle:${pm[1]!}`,
          line: idx + 1,
          typeOnly: isCompileOnly,
          dynamic: false,
        });
      }
    }
    return { hash, specifiers, gaps: [] };
  }

  // 6. Flutter / Dart `pubspec.yaml`
  if (PUBSPEC_FILE_RE.test(norm)) {
    const lines = sourceRaw.split('\n');
    let dartPkgName: string | undefined;
    let currentSection: 'other' | 'deps' | 'dev_deps' = 'other';
    const specifiers: ExtractedSpecifier[] = [];

    for (let idx = 0; idx < lines.length; idx += 1) {
      const rawLine = lines[idx]!;
      const noComment = rawLine.replace(/\s+#.*$/, '').replace(/^#.*$/, '');
      if (!noComment.trim()) continue;

      if (!/^\s/.test(noComment)) {
        const nameMatch = /^name\s*:\s*['"]?([A-Za-z0-9_]+)['"]?/.exec(noComment.trim());
        if (nameMatch?.[1]) {
          dartPkgName = nameMatch[1];
          continue;
        }
        if (/^(?:dependencies|dependency_overrides)\s*:/.test(noComment.trim())) {
          currentSection = 'deps';
        } else if (/^dev_dependencies\s*:/.test(noComment.trim())) {
          currentSection = 'dev_deps';
        } else {
          currentSection = 'other';
        }
        continue;
      }

      if (currentSection === 'deps' || currentSection === 'dev_deps') {
        const pathMatch = /^\s+path\s*:\s*['"]?([^'"#\s]+)['"]?/.exec(noComment);
        if (pathMatch?.[1]) {
          specifiers.push({
            kind: 'static_import',
            specifier: `pubpath:${pathMatch[1]}`,
            line: idx + 1,
            typeOnly: currentSection === 'dev_deps',
            dynamic: false,
          });
        }
      }
    }
    return {
      hash,
      specifiers,
      gaps: [],
      ...(dartPkgName ? { dartPkgName } : {}),
    };
  }

  // 7. Maven `pom.xml`
  if (MAVEN_POM_RE.test(norm)) {
    const noComments = sourceRaw.replace(/<!--[\s\S]*?-->/g, (m) =>
      m.replace(/[^\n]/g, ' '),
    );
    const noParent = noComments.replace(/<parent>[\s\S]*?<\/parent>/g, (m) =>
      m.replace(/[^\n]/g, ' '),
    );
    const withoutDeps = noParent.replace(/<dependencies>[\s\S]*?<\/dependencies>/g, (m) =>
      m.replace(/[^\n]/g, ' '),
    );
    const selfArtifact = /<artifactId>\s*([A-Za-z0-9_.-]+)\s*<\/artifactId>/.exec(withoutDeps)?.[1];

    const specifiers: ExtractedSpecifier[] = [];
    const depBlockRe = /<dependency>([\s\S]*?)<\/dependency>/g;
    let dm: RegExpExecArray | null;
    while ((dm = depBlockRe.exec(noParent)) !== null) {
      const block = dm[1] ?? '';
      if (/<scope>\s*test\s*<\/scope>/.test(block)) continue;
      const artMatch = /<artifactId>\s*([A-Za-z0-9_.-]+)\s*<\/artifactId>/.exec(block);
      if (artMatch?.[1]) {
        const offset = dm.index + (dm[0].indexOf(artMatch[0]) >= 0 ? dm[0].indexOf(artMatch[0]) : 0);
        const line = noParent.slice(0, offset).split('\n').length;
        specifiers.push({
          kind: 'static_import',
          specifier: `maven:${artMatch[1]}`,
          line,
          typeOnly: /<scope>\s*provided\s*<\/scope>/.test(block),
          dynamic: false,
        });
      }
    }
    return {
      hash,
      specifiers,
      gaps: [],
      ...(selfArtifact ? { mavenArtifactId: selfArtifact } : {}),
    };
  }

  // 8. Subproject `package.json`
  if (SUB_PKG_JSON_RE.test(norm)) {
    try {
      const parsed = JSON.parse(sourceRaw) as {
        name?: unknown;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      const jsPkgName = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined;
      const specifiers: ExtractedSpecifier[] = [];
      for (const [depName, ver] of Object.entries(parsed.dependencies ?? {})) {
        if (typeof ver === 'string' && (ver.startsWith('workspace:') || ver.startsWith('file:'))) {
          specifiers.push({
            kind: 'static_import',
            specifier: `jspkg:${depName}`,
            line: 1,
            typeOnly: false,
            dynamic: false,
          });
        }
      }
      return {
        hash,
        specifiers,
        gaps: [],
        ...(jsPkgName ? { jsPkgName } : {}),
      };
    } catch {
      return { hash, specifiers: [], gaps: [] };
    }
  }

  return { hash, specifiers: [], gaps: [] };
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
    `${stripped}.ets`,
    `${stripped}.vue`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.vue`,
    `${base}.dart`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
    `${base}/index.jsx`,
    `${base}/index.vue`,
  ];
  for (const cand of candidates) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

function computeCommonJvmBasePackage(packages: string[]): string {
  if (packages.length === 0) return '';
  const splitPkgs = packages.map((p) => p.split('.'));
  const first = splitPkgs[0]!;
  let commonLen = first.length;
  for (const segs of splitPkgs.slice(1)) {
    let k = 0;
    while (k < commonLen && k < segs.length && segs[k] === first[k]) k += 1;
    commonLen = k;
  }
  // Keep at least 1 segment below base if all files share the exact same leaf package
  if (commonLen > 0 && splitPkgs.every((s) => s.length === commonLen)) {
    commonLen = Math.max(0, commonLen - 1);
  }
  return first.slice(0, commonLen).join('.');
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

  // 1. Discover polyglot subprojects (`pubspec.yaml`, `build.gradle[.kts]`, `pom.xml`, `<subproj>/package.json`)
  const dartRoots = new Set<string>();
  const dartPkgMap = new Map<string, { dir: string; pubspecFile: string }>();
  const gradleBuildDirs = new Set<string>();
  const gradleDirByProjectPath = new Map<string, string>();
  const mavenDirs = new Set<string>();
  const mavenByArtifact = new Map<string, { dir: string; pomFile: string }>();
  const jsSubprojDirs = new Set<string>();
  const jsPkgMap = new Map<string, { dir: string; pkgFile: string }>();

  for (const f of sortedFiles) {
    const entry = perFile.get(f)!;
    const dir = f.includes('/') ? dirname(f) : '.';

    if (PUBSPEC_FILE_RE.test(f)) {
      if (dir !== '.') dartRoots.add(dir);
      if (entry.dartPkgName) {
        dartPkgMap.set(entry.dartPkgName, { dir, pubspecFile: f });
      }
    } else if (GRADLE_FILE_RE.test(f)) {
      const base = f.split('/').pop() ?? '';
      if (base.startsWith('settings.gradle')) {
        for (const inc of entry.gradleIncludes ?? []) {
          const customDir = entry.gradleProjectDirs?.[inc];
          const defaultDir = inc.replace(/^:+/, '').replace(/:/g, '/');
          const resolvedDir =
            dir === '.'
              ? customDir || defaultDir
              : posix.normalize(posix.join(dir, customDir || defaultDir));
          if (resolvedDir && resolvedDir !== '.' && !resolvedDir.startsWith('..')) {
            gradleDirByProjectPath.set(inc, resolvedDir);
          }
        }
      } else if (dir !== '.') {
        gradleBuildDirs.add(dir);
        const colonPath = `:${dir.replace(/\//g, ':')}`;
        if (!gradleDirByProjectPath.has(colonPath)) {
          gradleDirByProjectPath.set(colonPath, dir);
        }
      }
    } else if (MAVEN_POM_RE.test(f)) {
      if (dir !== '.') mavenDirs.add(dir);
      if (entry.mavenArtifactId) {
        mavenByArtifact.set(entry.mavenArtifactId, { dir, pomFile: f });
      }
    } else if (SUB_PKG_JSON_RE.test(f) && dir !== '.') {
      jsSubprojDirs.add(dir);
      if (entry.jsPkgName) {
        jsPkgMap.set(entry.jsPkgName, { dir, pkgFile: f });
      }
    }
  }

  // Merge non-root subproject roots, keeping Flutter plugin/app host folders (`<dartRoot>/android[/app]`, `ios`, etc.)
  // attached to `<dartRoot>` instead of splitting a single Flutter package into multiple fragments.
  const isInsideDartHostSubdir = (candidateDir: string): boolean => {
    for (const dr of dartRoots) {
      if (
        candidateDir.startsWith(`${dr}/android`) &&
        (candidateDir.length === dr.length + 8 || candidateDir[dr.length + 8] === '/')
      ) {
        return true;
      }
      for (const host of ['ios', 'macos', 'windows', 'linux']) {
        const prefix = `${dr}/${host}`;
        if (candidateDir === prefix || candidateDir.startsWith(`${prefix}/`)) {
          return true;
        }
      }
    }
    return false;
  };
  const subprojectDirs = new Set<string>([...dartRoots, ...mavenDirs, ...jsSubprojDirs]);
  for (const gDir of gradleBuildDirs) {
    if (isInsideDartHostSubdir(gDir)) continue;
    subprojectDirs.add(gDir);
  }
  for (const gMapped of gradleDirByProjectPath.values()) {
    const hasFilesInside = sortedFiles.some((f) => f.startsWith(`${gMapped}/`));
    if (hasFilesInside && !isInsideDartHostSubdir(gMapped)) {
      subprojectDirs.add(gMapped);
    }
  }

  // Sort longest-prefix first for fast subproject ownership lookup
  const sortedSubprojects = [...subprojectDirs].sort((a, b) => b.length - a.length || a.localeCompare(b));
  const isMultiSubprojectRepo = sortedSubprojects.length >= 2;

  // Single-module JVM repo fallback: split by first package segment below common base package
  const jvmPackages = !isMultiSubprojectRepo
    ? sortedFiles
        .map((f) => perFile.get(f)?.jvmPackage)
        .filter((p): p is string => Boolean(p))
    : [];
  const commonJvmBase = !isMultiSubprojectRepo && jvmPackages.length >= 2
    ? computeCommonJvmBasePackage([...new Set(jvmPackages)])
    : '';

  const classifyFileInContext = (relPath: string): { moduleId: string; label: string; rootDir: string } => {
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (isMultiSubprojectRepo) {
      for (const sp of sortedSubprojects) {
        if (norm === sp || norm.startsWith(`${sp}/`)) {
          return { moduleId: sp, label: sp, rootDir: sp };
        }
      }
    }
    // Single-module JVM repo: group `.kt`/`.java` by first subpackage under common base package
    const entry = perFile.get(norm);
    if (!isMultiSubprojectRepo && entry?.jvmPackage && JVM_EXT_RE.test(norm)) {
      const singleSub = sortedSubprojects[0];
      const prefix = singleSub ? `${singleSub}/` : '';
      const restPkg = commonJvmBase && entry.jvmPackage.startsWith(`${commonJvmBase}.`)
        ? entry.jvmPackage.slice(commonJvmBase.length + 1)
        : entry.jvmPackage === commonJvmBase
          ? 'root'
          : entry.jvmPackage;
      const bucket = restPkg.split('.')[0] || 'root';
      const modId = `${prefix}${bucket}`;
      return { moduleId: modId, label: modId, rootDir: singleSub ?? dirname(norm) };
    }
    return classifyModuleOfFile(norm);
  };

  // Build JVM symbol & package lookup tables + representative file per subproject
  const repFileByModule = new Map<string, string>();
  const jvmSymbolToFile = new Map<string, string>();
  const jvmPackageToModFile = new Map<string, Map<string, string>>();

  const moduleMetaById = new Map<string, { id: string; label: string; rootDir: string; fileCount: number }>();
  for (const f of sortedFiles) {
    // In multi-subproject repos, skip root-only build orchestrators (`settings.gradle`, root `build.gradle`, root `pom.xml`)
    // from creating a noisy synthetic `root/entry` module card.
    if (isMultiSubprojectRepo && !f.includes('/') && isManifestArchPath(f)) {
      continue;
    }
    const mod = classifyFileInContext(f);
    if (!repFileByModule.has(mod.moduleId) || isManifestArchPath(repFileByModule.get(mod.moduleId)!)) {
      // Prefer manifest as target anchor for manifest edges, or first source file
      if (!repFileByModule.has(mod.moduleId)) repFileByModule.set(mod.moduleId, f);
    }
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

    const entry = perFile.get(f)!;
    if (entry.jvmPackage) {
      let modMap = jvmPackageToModFile.get(entry.jvmPackage);
      if (!modMap) {
        modMap = new Map();
        jvmPackageToModFile.set(entry.jvmPackage, modMap);
      }
      if (!modMap.has(mod.moduleId)) {
        modMap.set(mod.moduleId, f);
      }
      for (const tName of entry.jvmTypes ?? []) {
        const fqcn = `${entry.jvmPackage}.${tName}`;
        if (!jvmSymbolToFile.has(fqcn)) {
          jvmSymbolToFile.set(fqcn, f);
        }
      }
    }
  }

  // Deduplicate directed file pairs while keeping runtime (`typeOnly=false`) priority over `typeOnly=true`
  const fileEdgeByKey = new Map<string, ArchFileEdge>();
  const fileCache: Record<string, CachedFileScanEntry> = {};

  const recordEdge = (paramsEdge: {
    fromFile: string;
    toFile: string;
    fromMod: string;
    toMod: string;
    line: number;
    specifier: string;
    typeOnly: boolean;
    dynamic: boolean;
  }): void => {
    if (paramsEdge.fromFile === paramsEdge.toFile) return;
    const edgeKey = `${paramsEdge.fromFile} -> ${paramsEdge.toFile}`;
    const prev = fileEdgeByKey.get(edgeKey);
    if (!prev) {
      fileEdgeByKey.set(edgeKey, {
        fromFile: paramsEdge.fromFile,
        toFile: paramsEdge.toFile,
        fromModule: paramsEdge.fromMod,
        toModule: paramsEdge.toMod,
        line: paramsEdge.line,
        specifier: paramsEdge.specifier,
        typeOnly: paramsEdge.typeOnly,
        dynamic: paramsEdge.dynamic,
      });
    } else {
      if (prev.typeOnly && !paramsEdge.typeOnly) {
        prev.typeOnly = false;
        prev.line = paramsEdge.line;
        prev.specifier = paramsEdge.specifier;
      }
      if (prev.dynamic && !paramsEdge.dynamic) {
        prev.dynamic = false;
      }
    }
  };

  for (const fromFile of sortedFiles) {
    const entry = perFile.get(fromFile)!;
    fileCache[fromFile] = entry;
    if (isMultiSubprojectRepo && !fromFile.includes('/') && isManifestArchPath(fromFile)) {
      continue;
    }
    const fromModInfo = classifyFileInContext(fromFile);
    const fromMod = fromModInfo.moduleId;

    for (const g of entry.gaps) {
      coverageGaps.push({
        path: fromFile,
        reason: g.reason,
        line: g.line,
        ...(g.detail ? { detail: g.detail } : {}),
      });
    }

    for (const spec of entry.specifiers) {
      const rawSpec = spec.specifier;

      // A. Gradle `project(':foo')` dependency
      if (rawSpec.startsWith('gradle:')) {
        const gradlePath = rawSpec.slice('gradle:'.length);
        const targetDir =
          gradleDirByProjectPath.get(gradlePath) ??
          gradlePath.replace(/^:+/, '').replace(/:/g, '/');
        const targetFile =
          (fileSet.has(`${targetDir}/build.gradle`) ? `${targetDir}/build.gradle` : null) ??
          (fileSet.has(`${targetDir}/build.gradle.kts`) ? `${targetDir}/build.gradle.kts` : null) ??
          repFileByModule.get(targetDir) ??
          null;
        if (targetFile) {
          recordEdge({
            fromFile,
            toFile: targetFile,
            fromMod,
            toMod: classifyFileInContext(targetFile).moduleId,
            line: spec.line,
            specifier: `project('${gradlePath}')`,
            typeOnly: spec.typeOnly,
            dynamic: false,
          });
        }
        continue;
      }

      // B. Kotlin / Java `import ...`
      if (rawSpec.startsWith('jvm:')) {
        const imp = rawSpec.slice('jvm:'.length);
        if (imp.endsWith('.*')) {
          const pkg = imp.slice(0, -2);
          const modMap = jvmPackageToModFile.get(pkg);
          if (modMap) {
            for (const [candMod, repFile] of modMap.entries()) {
              if (candMod !== fromMod) {
                recordEdge({
                  fromFile,
                  toFile: repFile,
                  fromMod,
                  toMod: candMod,
                  line: spec.line,
                  specifier: imp,
                  typeOnly: false,
                  dynamic: false,
                });
              }
            }
          }
          continue;
        }

        let targetFile = jvmSymbolToFile.get(imp) ?? null;
        if (!targetFile) {
          const lastDot = imp.lastIndexOf('.');
          if (lastDot > 0) {
            const parent = imp.slice(0, lastDot);
            targetFile = jvmSymbolToFile.get(parent) ?? null;
            if (!targetFile) {
              const modMap = jvmPackageToModFile.get(parent);
              if (modMap) {
                for (const [candMod, repFile] of modMap.entries()) {
                  if (candMod !== fromMod) {
                    targetFile = repFile;
                    break;
                  }
                }
              }
            }
          }
        }
        if (targetFile && targetFile !== fromFile) {
          recordEdge({
            fromFile,
            toFile: targetFile,
            fromMod,
            toMod: classifyFileInContext(targetFile).moduleId,
            line: spec.line,
            specifier: imp,
            typeOnly: false,
            dynamic: false,
          });
        }
        continue;
      }

      // C. Flutter / Dart `pubspec.yaml` `path: ...`
      if (rawSpec.startsWith('pubpath:')) {
        const relDir = rawSpec.slice('pubpath:'.length);
        const fromDir = fromFile.includes('/') ? dirname(fromFile) : '';
        const targetDir = posix.normalize(posix.join(fromDir, relDir)).replace(/\/+$/, '');
        if (!targetDir.startsWith('..')) {
          const targetFile =
            (fileSet.has(`${targetDir}/pubspec.yaml`) ? `${targetDir}/pubspec.yaml` : null) ??
            repFileByModule.get(targetDir) ??
            null;
          if (targetFile) {
            recordEdge({
              fromFile,
              toFile: targetFile,
              fromMod,
              toMod: classifyFileInContext(targetFile).moduleId,
              line: spec.line,
              specifier: `path: ${relDir}`,
              typeOnly: spec.typeOnly,
              dynamic: false,
            });
          }
        }
        continue;
      }

      // D. Flutter / Dart `import 'package:foo/bar.dart'`
      if (rawSpec.startsWith('dartpkg:')) {
        const pkgAndRest = rawSpec.slice('dartpkg:'.length);
        const slashIdx = pkgAndRest.indexOf('/');
        const pkgName = slashIdx > 0 ? pkgAndRest.slice(0, slashIdx) : pkgAndRest;
        const subRel = slashIdx > 0 ? pkgAndRest.slice(slashIdx + 1) : `${pkgName}.dart`;
        const pkgInfo = dartPkgMap.get(pkgName);
        if (pkgInfo) {
          const libBase = pkgInfo.dir === '.' ? 'lib' : `${pkgInfo.dir}/lib`;
          const candDart = posix.normalize(posix.join(libBase, subRel));
          const targetFile = fileSet.has(candDart) ? candDart : pkgInfo.pubspecFile;
          recordEdge({
            fromFile,
            toFile: targetFile,
            fromMod,
            toMod: classifyFileInContext(targetFile).moduleId,
            line: spec.line,
            specifier: `package:${pkgAndRest}`,
            typeOnly: spec.typeOnly,
            dynamic: false,
          });
        }
        continue;
      }

      // E. Maven `<dependency><artifactId>...</artifactId></dependency>`
      if (rawSpec.startsWith('maven:')) {
        const artId = rawSpec.slice('maven:'.length);
        const targetInfo = mavenByArtifact.get(artId);
        if (targetInfo) {
          recordEdge({
            fromFile,
            toFile: targetInfo.pomFile,
            fromMod,
            toMod: classifyFileInContext(targetInfo.pomFile).moduleId,
            line: spec.line,
            specifier: `maven:${artId}`,
            typeOnly: spec.typeOnly,
            dynamic: false,
          });
        }
        continue;
      }

      // F. Workspace JS package reference (`jspkg:<name>`)
      if (rawSpec.startsWith('jspkg:')) {
        const depName = rawSpec.slice('jspkg:'.length);
        const targetPkg = jsPkgMap.get(depName);
        if (targetPkg) {
          recordEdge({
            fromFile,
            toFile: targetPkg.pkgFile,
            fromMod,
            toMod: classifyFileInContext(targetPkg.pkgFile).moduleId,
            line: spec.line,
            specifier: depName,
            typeOnly: spec.typeOnly,
            dynamic: false,
          });
        }
        continue;
      }

      // G. Standard Node.js built-in modules (`node:fs`, `fs`, etc.) — TS/JS only
      if (TS_JS_EXT_RE.test(fromFile) && isNodeBuiltinSpecifier(rawSpec)) {
        builtinImports.push({
          file: fromFile,
          moduleId: fromMod,
          specifier: rawSpec,
          line: spec.line,
          kind: spec.kind,
          typeOnly: spec.typeOnly,
        });
        continue;
      }

      // H. Vite / Vue `@/` source alias (`@/api/foo` -> `<subproj>/src/api/foo` or `src/api/foo`)
      if (rawSpec.startsWith('@/')) {
        const subRel = rawSpec.slice(2);
        const srcAnchor =
          fromModInfo.rootDir && fromModInfo.rootDir !== '.' && !fromModInfo.rootDir.endsWith('/src')
            ? existsSyncOrInSet(`${fromModInfo.rootDir}/src`, sortedFiles)
              ? `${fromModInfo.rootDir}/src/__alias__.ts`
              : `${fromModInfo.rootDir}/__alias__.ts`
            : fromFile.startsWith('web/src/')
              ? 'web/src/__alias__.ts'
              : 'src/__alias__.ts';
        const targetFile = resolveRelativeTarget(srcAnchor, `./${subRel}`, fileSet);
        if (targetFile && targetFile !== fromFile) {
          recordEdge({
            fromFile,
            toFile: targetFile,
            fromMod,
            toMod: classifyFileInContext(targetFile).moduleId,
            line: spec.line,
            specifier: rawSpec,
            typeOnly: spec.typeOnly,
            dynamic: spec.dynamic,
          });
        }
        continue;
      }

      // I. Monorepo JS package name import (`import { x } from '@org/pkg'` or `'@org/pkg/sub'`)
      if (!rawSpec.startsWith('.') && jsPkgMap.size > 0) {
        const parts = rawSpec.split('/');
        const pkgKey = rawSpec.startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
        const targetPkg = jsPkgMap.get(pkgKey);
        if (targetPkg) {
          const subPath = rawSpec.slice(pkgKey.length).replace(/^\/+/, '');
          const targetFile =
            (subPath
              ? resolveRelativeTarget(`${targetPkg.dir}/src/__entry__.ts`, `./${subPath}`, fileSet) ??
                resolveRelativeTarget(`${targetPkg.dir}/__entry__.ts`, `./${subPath}`, fileSet)
              : resolveRelativeTarget(`${targetPkg.dir}/src/__entry__.ts`, './index', fileSet) ??
                resolveRelativeTarget(`${targetPkg.dir}/__entry__.ts`, './index', fileSet)) ??
            targetPkg.pkgFile;
          recordEdge({
            fromFile,
            toFile: targetFile,
            fromMod,
            toMod: classifyFileInContext(targetFile).moduleId,
            line: spec.line,
            specifier: rawSpec,
            typeOnly: spec.typeOnly,
            dynamic: spec.dynamic,
          });
        }
        continue;
      }

      if (!rawSpec.startsWith('.')) {
        continue;
      }
      if (STATIC_ASSET_EXT_RE.test(rawSpec)) {
        continue;
      }

      const targetFile = resolveRelativeTarget(fromFile, rawSpec, fileSet);
      if (!targetFile) {
        coverageGaps.push({
          path: fromFile,
          reason: 'unresolved_relative',
          line: spec.line,
          detail: rawSpec,
        });
        continue;
      }
      if (targetFile === fromFile) continue;

      recordEdge({
        fromFile,
        toFile: targetFile,
        fromMod,
        toMod: classifyFileInContext(targetFile).moduleId,
        line: spec.line,
        specifier: rawSpec,
        typeOnly: spec.typeOnly,
        dynamic: spec.dynamic,
      });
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

function existsSyncOrInSet(dirPrefix: string, sortedFiles: string[]): boolean {
  const target = `${dirPrefix}/`;
  return sortedFiles.some((f) => f.startsWith(target));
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
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      if (dirPath === canonicalRoot && EXCLUDED_TOP_LEVEL_DIRS.has(ent.name)) continue;
      if (ent.name === 'example' || ent.name === 'examples') continue;

      const full = join(dirPath, ent.name);
      const rel = relative(canonicalRoot, full).replace(/\\/g, '/');

      if (ent.isSymbolicLink()) {
        // Record symlinks for directories (no file extension) and included source/manifest paths,
        // while skipping non-architecture binary/header asset symlinks (e.g. `.h`, `.m`, `.png`).
        if (!/\.[A-Za-z0-9]+$/.test(ent.name) || isIncludedArchPath(rel)) {
          initialGaps.push({ path: rel, reason: 'symlink_skipped' });
        }
        continue;
      }

      if (ent.isDirectory()) {
        walk(full);
        continue;
      }

      // Fast 0-syscall rejection for non-matching regular files (`.png`, `.xml`, `.h`, `.c`, `.o`, `.jar`, etc.)
      if (ent.isFile() && !isIncludedArchPath(rel)) {
        continue;
      }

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
        walk(full);
        continue;
      }

      if (!lst.isFile() || !isIncludedArchPath(rel)) continue;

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
      perFile.set(rel, scanSingleArchFile(rel, entry.hash, entry.buf.toString('utf8')));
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

  const initialGaps: ArchCoverageGap[] = [];
  const targetBlobs: TreeBlobEntry[] = [];

  for (const entry of rawEntries) {
    if (entry.mode === '120000') {
      if (isIncludedArchPath(entry.relPath)) {
        initialGaps.push({ path: entry.relPath, reason: 'symlink_skipped' });
      }
      continue;
    }
    if (!isIncludedArchPath(entry.relPath)) continue;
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

      perFile.set(
        entry.relPath,
        scanSingleArchFile(
          entry.relPath,
          `blob:${entry.blobSha.slice(0, 20)}`,
          contentBuf.toString('utf8'),
        ),
      );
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
