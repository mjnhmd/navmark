/**
 * Build zero-`node_modules` self-contained native plugin bundles into `plugins/navmark/dist/`:
 *   - `plugins/navmark/dist/hook-entry.mjs` (Zero-SQLite `<50ms` lifecycle hook entrypoint)
 *   - `plugins/navmark/dist/mcp-server.mjs` (Self-contained stdio MCP server; auto-falls back to `node:sqlite`)
 *
 * Also mirrors pure command skills (`skills/navmark-doctor`, `skills/navmark-stats`)
 * into `plugins/navmark/skills/` so Claude Code / Codex / Gemini native installs are 100% self-contained.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDistDir = resolve(rootDir, 'plugins/navmark/dist');
mkdirSync(pluginDistDir, { recursive: true });

const hookOut = resolve(pluginDistDir, 'hook-entry.mjs');
const mcpOut = resolve(pluginDistDir, 'mcp-server.mjs');

// 1. Zero-SQLite <50ms hook bundle
await build({
  entryPoints: [resolve(rootDir, 'src/hooks/hookEntry.ts')],
  outfile: hookOut,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  sourcemap: false,
  banner: {
    js: '#!/usr/bin/env node',
  },
});

// 2. Self-contained stdio MCP server bundle (zero node_modules required on Node >= 22.13)
await build({
  entryPoints: [resolve(rootDir, 'src/mcp/stdioEntry.ts')],
  outfile: mcpOut,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  sourcemap: false,
  external: ['better-sqlite3', 'node:sqlite'],
  banner: {
    js: '#!/usr/bin/env node',
  },
});

for (const file of [hookOut, mcpOut]) {
  try {
    chmodSync(file, 0o755);
  } catch {
    // ignore Windows chmod differences
  }
}

// 3. Mirror pure command skills into `plugins/navmark/skills/`
for (const skillName of ['navmark-doctor', 'navmark-stats']) {
  const srcSkill = join(rootDir, 'skills', skillName, 'SKILL.md');
  const dstSkill = join(rootDir, 'plugins', 'navmark', 'skills', skillName, 'SKILL.md');
  if (existsSync(srcSkill)) {
    mkdirSync(dirname(dstSkill), { recursive: true });
    copyFileSync(srcSkill, dstSkill);
  }
}
