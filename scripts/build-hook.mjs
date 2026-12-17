/**
 * Bundle `src/hooks/hookEntry.ts` into a zero-SQLite standalone ESM script `dist/hook-entry.mjs`.
 *
 * Cold-start budget: `<50ms` (empirically `~33ms` on Node 22).
 */

import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entryPoint = resolve(rootDir, 'src/hooks/hookEntry.ts');
const outfile = resolve(rootDir, 'dist/hook-entry.mjs');

mkdirSync(dirname(outfile), { recursive: true });

await build({
  entryPoints: [entryPoint],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minifySyntax: true,
  sourcemap: false,
  banner: {
    js: '#!/usr/bin/env node',
  },
});

try {
  chmodSync(outfile, 0o755);
} catch {
  // ignore Windows chmod differences
}
