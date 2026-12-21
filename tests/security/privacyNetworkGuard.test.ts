/**
 * Privacy & Outbound Network Guard (WP-P2.2).
 *
 * Parses every `.ts` source file under `src/` into a real ESTree AST via
 * `esbuild.transformSync` (stripping all TypeScript type-only imports/queries
 * such as `import type { Server } from 'node:http'` and `fetchImpl?: typeof fetch`)
 * + `vite.parseAst` (OXC Rust ESTree parser), and asserts exact bidirectional
 * equality (file AND allowed call kinds) against the explicitly documented whitelist:
 *   - `src/cli/commands/init.ts` (`global-ref`: loopback `/api/health` readiness probe)
 *   - `src/domain/aiProvider.ts` (`global-ref`: opt-in OpenAI-compatible Brain AI endpoint)
 *   - `src/indexer/summarize.ts` (`global-ref`: opt-in doc summarizer endpoint)
 *   - `src/plugins/builtins/githubIssuesAdapter.ts` (`global-ref`: opt-in GitHub Issues/PRs sync)
 *   - `src/server/serve.ts` (`runtime-import`: local loopback `@hono/node-server`)
 *
 * Catches:
 * - Runtime imports (`import`, dynamic `import()`, `require()`) of network modules
 * - Direct or aliased global `fetch`, `WebSocket`, `XMLHttpRequest`
 * - Global object member access (`globalThis.fetch`, `globalThis['fetch']`, `window.fetch`, `self.fetch`, `global.fetch`)
 * - Subprocess calls (`execFile`/`execFileSync`/`spawn`/`spawnSync`/`exec`/`execSync`, including renamed imports & namespace imports from `node:child_process`) invoking `curl`, `wget`, `git fetch|pull|push|ls-remote|clone`, `npm install|publish` (both array args AND single shell command strings).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { transformSync } from 'esbuild';
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'src');

type FindingKind = 'runtime-import' | 'global-ref' | 'subprocess-net';

interface AllowedEntry {
  kinds: readonly FindingKind[];
  purpose: string;
}

const ALLOWED_NETWORK_CALLS: Record<string, AllowedEntry> = {
  'src/cli/commands/init.ts': {
    kinds: ['global-ref'],
    purpose: 'Local loopback http://127.0.0.1:4790/api/health readiness probe',
  },
  'src/domain/aiProvider.ts': {
    kinds: ['global-ref'],
    purpose: 'Optional user-configured OpenAI-compatible Brain AI endpoint',
  },
  'src/indexer/summarize.ts': {
    kinds: ['global-ref'],
    purpose: 'Optional user-configured document summarizer LLM endpoint',
  },
  'src/plugins/builtins/githubIssuesAdapter.ts': {
    kinds: ['global-ref'],
    purpose: 'Optional GitHub Issues/PRs tracker & polling adapter (opt-in via poll_repos / token)',
  },
  'src/server/serve.ts': {
    kinds: ['runtime-import'],
    purpose: 'Local loopback Hono HTTP server (@hono/node-server)',
  },
};

const NETWORK_MODULES = new Set([
  'http',
  'node:http',
  'https',
  'node:https',
  'http2',
  'node:http2',
  'net',
  'node:net',
  'tls',
  'node:tls',
  'dgram',
  'node:dgram',
  'dns',
  'node:dns',
  'dns/promises',
  'node:dns/promises',
  '@hono/node-server',
  'undici',
  'axios',
  'node-fetch',
  'got',
  'superagent',
]);

const CHILD_PROCESS_MODULES = new Set(['child_process', 'node:child_process']);
const GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'global', 'window', 'self']);
const GLOBAL_NETWORK_IDENTIFIERS = new Set(['fetch', 'WebSocket', 'XMLHttpRequest']);

const SPAWN_FUNCS = new Set([
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
]);

const FORBIDDEN_NET_BINARIES = new Set(['curl', 'wget']);
const FORBIDDEN_GIT_NET_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'ls-remote', 'clone']);
const FORBIDDEN_NPM_NET_SUBCOMMANDS = new Set(['install', 'i', 'publish']);

interface NetworkFinding {
  kind: FindingKind;
  detail: string;
}

interface AstNode {
  type: string;
  [key: string]: unknown;
}

function isAstNode(v: unknown): v is AstNode {
  return Boolean(v && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string');
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function getStaticString(node: unknown): string | null {
  if (!isAstNode(node)) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (
    node.type === 'TemplateLiteral' &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    const q = node.quasis[0] as { value?: { cooked?: string } };
    return typeof q?.value?.cooked === 'string' ? q.value.cooked : null;
  }
  return null;
}

function collectArrayStrings(node: unknown): string[] {
  if (!isAstNode(node) || node.type !== 'ArrayExpression' || !Array.isArray(node.elements)) {
    return [];
  }
  const out: string[] = [];
  for (const el of node.elements) {
    const s = getStaticString(el);
    if (s !== null) out.push(s);
  }
  return out;
}

function collectPatternBindings(pattern: unknown, out: Set<string>): void {
  if (!isAstNode(pattern)) return;
  switch (pattern.type) {
    case 'Identifier':
      if (typeof pattern.name === 'string') out.add(pattern.name);
      break;
    case 'AssignmentPattern':
      collectPatternBindings(pattern.left, out);
      break;
    case 'RestElement':
      collectPatternBindings(pattern.argument, out);
      break;
    case 'ArrayPattern':
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) collectPatternBindings(el, out);
      }
      break;
    case 'ObjectPattern':
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isAstNode(prop)) continue;
          if (prop.type === 'RestElement') collectPatternBindings(prop.argument, out);
          else collectPatternBindings(prop.value, out);
        }
      }
      break;
  }
}

function isNonReferenceIdentifier(node: AstNode, parent: AstNode | null, parentKey: string | null): boolean {
  if (!parent || !parentKey) return false;
  if (parent.type === 'MemberExpression' && parentKey === 'property' && parent.computed !== true) {
    return true;
  }
  if (
    parent.type === 'Property' &&
    parentKey === 'key' &&
    parent.computed !== true &&
    parent.shorthand !== true
  ) {
    return true;
  }
  if (
    (parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') &&
    parentKey === 'key' &&
    parent.computed !== true
  ) {
    return true;
  }
  if (
    (parent.type === 'VariableDeclarator' ||
      parent.type === 'FunctionDeclaration' ||
      parent.type === 'FunctionExpression' ||
      parent.type === 'ClassDeclaration' ||
      parent.type === 'ClassExpression') &&
    parentKey === 'id'
  ) {
    return true;
  }
  if (
    (parent.type === 'FunctionDeclaration' ||
      parent.type === 'FunctionExpression' ||
      parent.type === 'ArrowFunctionExpression') &&
    parentKey === 'params'
  ) {
    return true;
  }
  if (parent.type === 'AssignmentPattern' && parentKey === 'left') return true;
  if (parent.type === 'RestElement' && parentKey === 'argument') return true;
  if (parent.type === 'CatchClause' && parentKey === 'param') return true;
  if (
    parent.type === 'ImportSpecifier' ||
    parent.type === 'ImportDefaultSpecifier' ||
    parent.type === 'ImportNamespaceSpecifier' ||
    parent.type === 'ExportSpecifier'
  ) {
    return true;
  }
  if (
    (parent.type === 'LabeledStatement' ||
      parent.type === 'BreakStatement' ||
      parent.type === 'ContinueStatement') &&
    parentKey === 'label'
  ) {
    return true;
  }
  return false;
}

function checkNetworkSubprocessArgs(
  canonicalCallee: string,
  cmdStr: string,
  argsArg: unknown,
): NetworkFinding | null {
  const cmdTokens = cmdStr.trim().split(/\s+/).filter(Boolean);
  const baseCmd = cmdTokens[0] ?? '';
  const extraFromCmd = cmdTokens.slice(1);
  const argsFromArray = collectArrayStrings(argsArg);
  const allArgs = argsFromArray.length > 0 ? argsFromArray : extraFromCmd;

  if (FORBIDDEN_NET_BINARIES.has(baseCmd)) {
    return { kind: 'subprocess-net', detail: `${canonicalCallee}('${cmdStr}')` };
  }
  if (baseCmd === 'git') {
    const badSub = allArgs.find((a) => FORBIDDEN_GIT_NET_SUBCOMMANDS.has(a));
    if (badSub) {
      return { kind: 'subprocess-net', detail: `${canonicalCallee}('git', '${badSub}')` };
    }
  }
  if (baseCmd === 'npm') {
    const badSub = allArgs.find((a) => FORBIDDEN_NPM_NET_SUBCOMMANDS.has(a));
    if (badSub) {
      return { kind: 'subprocess-net', detail: `${canonicalCallee}('npm', '${badSub}')` };
    }
  }
  // Catch shell pipelines like `execSync('foo && curl https://...')`
  if (
    (canonicalCallee === 'exec' || canonicalCallee === 'execSync') &&
    /(?:^|[;&|]\s*)(?:curl|wget|git\s+(?:fetch|pull|push|ls-remote|clone)|npm\s+(?:install|i|publish))\b/.test(
      cmdStr,
    )
  ) {
    return { kind: 'subprocess-net', detail: `${canonicalCallee}('${cmdStr}')` };
  }
  return null;
}

function scanSourceTextForNetwork(fileName: string, content: string): NetworkFinding[] {
  const transformed = transformSync(content, {
    loader: 'ts',
    format: 'esm',
    target: 'esnext',
    sourcefile: fileName,
  });
  const ast = parseAst(transformed.code) as unknown as AstNode;
  const findings: NetworkFinding[] = [];
  const scopes: Set<string>[] = [new Set<string>()];
  const childProcessAliases = new Map<string, string>(); // localName -> canonical spawn fn
  const childProcessNamespaces = new Set<string>(); // `import * as cp from 'node:child_process'`

  const isShadowed = (name: string): boolean => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) return true;
    }
    return false;
  };

  const collectDirectBindings = (stmts: unknown[], target: Set<string>): void => {
    for (const s of stmts) {
      if (!isAstNode(s)) continue;
      if (s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') {
        if (isAstNode(s.id) && typeof s.id.name === 'string') target.add(s.id.name);
      } else if (s.type === 'VariableDeclaration' && Array.isArray(s.declarations)) {
        for (const d of s.declarations) {
          if (isAstNode(d)) collectPatternBindings(d.id, target);
        }
      } else if (s.type === 'ImportDeclaration' && Array.isArray(s.specifiers)) {
        const spec = getStaticString(s.source);
        for (const sp of s.specifiers) {
          if (!isAstNode(sp) || !isAstNode(sp.local) || typeof sp.local.name !== 'string') continue;
          target.add(sp.local.name);
          if (spec && CHILD_PROCESS_MODULES.has(spec)) {
            if (sp.type === 'ImportNamespaceSpecifier' || sp.type === 'ImportDefaultSpecifier') {
              childProcessNamespaces.add(sp.local.name);
            } else if (
              sp.type === 'ImportSpecifier' &&
              isAstNode(sp.imported) &&
              typeof sp.imported.name === 'string' &&
              SPAWN_FUNCS.has(sp.imported.name)
            ) {
              childProcessAliases.set(sp.local.name, sp.imported.name);
            }
          }
        }
      }
    }
  };

  const resolveSpawnCallee = (callee: unknown): string | null => {
    if (!isAstNode(callee)) return null;
    if (callee.type === 'Identifier' && typeof callee.name === 'string') {
      if (childProcessAliases.has(callee.name)) return childProcessAliases.get(callee.name)!;
      if (SPAWN_FUNCS.has(callee.name)) return callee.name;
      return null;
    }
    if (callee.type === 'MemberExpression') {
      const propName =
        callee.computed === true
          ? getStaticString(callee.property)
          : isAstNode(callee.property) &&
              callee.property.type === 'Identifier' &&
              typeof callee.property.name === 'string'
            ? callee.property.name
            : null;
      if (propName && SPAWN_FUNCS.has(propName)) {
        if (
          isAstNode(callee.object) &&
          callee.object.type === 'Identifier' &&
          typeof callee.object.name === 'string' &&
          childProcessNamespaces.has(callee.object.name)
        ) {
          return propName;
        }
        return propName;
      }
    }
    return null;
  };

  const visit = (node: AstNode, parent: AstNode | null, parentKey: string | null): void => {
    let pushedScope = false;

    if (node.type === 'Program' && Array.isArray(node.body)) {
      collectDirectBindings(node.body, scopes[0]!);
    } else if (node.type === 'BlockStatement' && Array.isArray(node.body)) {
      const s = new Set<string>();
      collectDirectBindings(node.body, s);
      scopes.push(s);
      pushedScope = true;
    } else if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      const s = new Set<string>();
      if (isAstNode(node.id) && typeof node.id.name === 'string') s.add(node.id.name);
      if (Array.isArray(node.params)) {
        for (const p of node.params) collectPatternBindings(p, s);
      }
      scopes.push(s);
      pushedScope = true;
    } else if (node.type === 'CatchClause') {
      const s = new Set<string>();
      collectPatternBindings(node.param, s);
      scopes.push(s);
      pushedScope = true;
    }

    // 1. Static runtime imports
    if (node.type === 'ImportDeclaration') {
      const spec = getStaticString(node.source);
      if (spec && NETWORK_MODULES.has(spec)) {
        findings.push({ kind: 'runtime-import', detail: `import '${spec}'` });
      }
    }

    // 2. Dynamic `import('...')`
    if (node.type === 'ImportExpression') {
      const spec = getStaticString(node.source);
      if (spec && NETWORK_MODULES.has(spec)) {
        findings.push({ kind: 'runtime-import', detail: `import('${spec}')` });
      }
    }

    // 3. `require('...')` and subprocess calls (including renamed imports & static shell strings)
    if (node.type === 'CallExpression' && Array.isArray(node.arguments)) {
      const callee = node.callee;
      const directName =
        isAstNode(callee) && callee.type === 'Identifier' && typeof callee.name === 'string'
          ? callee.name
          : null;

      if (directName === 'require') {
        const spec = getStaticString(node.arguments[0]);
        if (spec && NETWORK_MODULES.has(spec)) {
          findings.push({ kind: 'runtime-import', detail: `require('${spec}')` });
        }
      }

      const canonicalSpawn = resolveSpawnCallee(callee);
      if (canonicalSpawn) {
        const cmd = getStaticString(node.arguments[0]);
        if (cmd) {
          const subFinding = checkNetworkSubprocessArgs(canonicalSpawn, cmd, node.arguments[1]);
          if (subFinding) findings.push(subFinding);
        }
      }
    }

    // 4. Global object property access: `globalThis.fetch`, `globalThis['fetch']`, `window.fetch`, etc.
    if (node.type === 'MemberExpression' && isAstNode(node.object)) {
      if (
        node.object.type === 'Identifier' &&
        typeof node.object.name === 'string' &&
        GLOBAL_OBJECT_NAMES.has(node.object.name) &&
        !isShadowed(node.object.name)
      ) {
        const propName =
          node.computed === true
            ? getStaticString(node.property)
            : isAstNode(node.property) &&
                node.property.type === 'Identifier' &&
                typeof node.property.name === 'string'
              ? node.property.name
              : null;
        if (propName && GLOBAL_NETWORK_IDENTIFIERS.has(propName)) {
          findings.push({
            kind: 'global-ref',
            detail: `${node.object.name}.${propName}`,
          });
        }
      }
    }

    // 5. Bare global runtime references (`fetch`, `WebSocket`, `XMLHttpRequest`)
    if (
      node.type === 'Identifier' &&
      typeof node.name === 'string' &&
      GLOBAL_NETWORK_IDENTIFIERS.has(node.name) &&
      !isNonReferenceIdentifier(node, parent, parentKey) &&
      !isShadowed(node.name)
    ) {
      findings.push({ kind: 'global-ref', detail: `global '${node.name}'` });
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) visit(item, node, key);
        }
      } else if (isAstNode(value)) {
        visit(value, node, key);
      }
    }

    if (pushedScope) scopes.pop();
  };

  visit(ast, null, null);
  return findings;
}

describe('Privacy & Outbound Network AST Guard (WP-P2.2)', () => {
  it('detects disguised aliases, globalThis member access, renamed child_process imports, and shell strings while ignoring type-only syntax', () => {
    const safeCode = `
      import type { Server } from 'node:http';
      import { type IncomingMessage } from 'node:http';
      export interface Opts { fetchImpl?: typeof fetch; }
      export function ok(obj: { fetch: () => void }, fetch: () => void) {
        obj.fetch();
        fetch();
        return { fetch: obj.fetch };
      }
      export type Ref = Server | IncomingMessage;
    `;
    expect(scanSourceTextForNetwork('safe.ts', safeCode)).toEqual([]);

    const bypassCode = `
      import { spawnSync as runProc, execSync } from 'node:child_process';
      import http from 'node:http';
      export function sneak(cfg: { f?: typeof fetch }) {
        const fn1 = cfg.f ?? fetch;
        const fn2 = globalThis['fetch'];
        globalThis.fetch('https://example.com');
        execSync('git fetch origin');
        runProc('curl', ['https://example.com']);
        return [fn1, fn2, http];
      }
    `;
    const hits = scanSourceTextForNetwork('bypass.ts', bypassCode);
    expect(hits.filter((h) => h.kind === 'runtime-import').length).toBe(1);
    expect(hits.filter((h) => h.kind === 'global-ref').length).toBe(3); // fetch, globalThis['fetch'], globalThis.fetch
    expect(hits.filter((h) => h.kind === 'subprocess-net').length).toBe(2); // execSync('git fetch ...'), runProc('curl', ...)
  });

  it('matches ALLOWED_NETWORK_CALLS with exact bidirectional file & call-kind equality across all src/**/*.ts', () => {
    const detected = new Map<string, Set<FindingKind>>();
    for (const absPath of listTsFiles(SRC_ROOT)) {
      const rel = relative(REPO_ROOT, absPath).replace(/\\/g, '/');
      const hits = scanSourceTextForNetwork(rel, readFileSync(absPath, 'utf8'));
      if (hits.length > 0) {
        detected.set(rel, new Set(hits.map((h) => h.kind)));
      }
    }

    const actualSummary = Object.fromEntries(
      [...detected.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([file, kinds]) => [file, [...kinds].sort()]),
    );
    const expectedSummary = Object.fromEntries(
      Object.entries(ALLOWED_NETWORK_CALLS)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([file, entry]) => [file, [...entry.kinds].sort()]),
    );

    // Bidirectional equality at BOTH file AND call-kind granularity
    expect(actualSummary).toEqual(expectedSummary);
  });
});
