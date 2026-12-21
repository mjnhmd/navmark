/**
 * Synchronize or verify `package.json` version across all native agent plugin manifests
 * and `NAVMARK_VERSION` in `src/cli/main.ts`.
 *
 * Usage:
 *   node scripts/sync-manifest-versions.mjs          # sync all manifests to package.json version
 *   node scripts/sync-manifest-versions.mjs --check  # exit 1 if any manifest or CLI version drifts
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;
const mismatches = [];

function syncJson(relPath, updater) {
  const fullPath = resolve(rootDir, relPath);
  const raw = readFileSync(fullPath, 'utf8');
  const doc = JSON.parse(raw);
  updater(doc);
  const next = `${JSON.stringify(doc, null, 2)}\n`;
  if (raw !== next) {
    if (checkOnly) {
      mismatches.push(relPath);
    } else {
      writeFileSync(fullPath, next, 'utf8');
    }
  }
}

syncJson('.claude-plugin/marketplace.json', (doc) => {
  if (doc.metadata && typeof doc.metadata === 'object') {
    doc.metadata.version = version;
  }
  if (Array.isArray(doc.plugins)) {
    for (const p of doc.plugins) {
      if (p && typeof p === 'object') p.version = version;
    }
  }
});

syncJson('plugins/navmark/.claude-plugin/plugin.json', (doc) => {
  doc.version = version;
});

syncJson('.codex-plugin/plugin.json', (doc) => {
  doc.version = version;
});

syncJson('gemini-extension.json', (doc) => {
  doc.version = version;
});

const cliMainPath = resolve(rootDir, 'src/cli/main.ts');
const cliMainRaw = readFileSync(cliMainPath, 'utf8');
const cliVerMatch = /export const NAVMARK_VERSION = '([^']+)';/.exec(cliMainRaw);
if (!cliVerMatch || cliVerMatch[1] !== version) {
  if (checkOnly) {
    mismatches.push('src/cli/main.ts');
  } else if (cliVerMatch) {
    writeFileSync(
      cliMainPath,
      cliMainRaw.replace(
        /export const NAVMARK_VERSION = '[^']+';/,
        `export const NAVMARK_VERSION = '${version}';`,
      ),
      'utf8',
    );
  }
}

if (checkOnly && mismatches.length > 0) {
  console.error(
    `Version mismatch against package.json (${version}) in: ${mismatches.join(', ')}`,
  );
  process.exit(1);
}
