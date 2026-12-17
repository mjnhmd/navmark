/**
 * Read-only, symlink-safe, credential-denylisted file boundary for repository probes.
 */

import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

const DEFAULT_MAX_BYTES = 512 * 1024;

export interface SafeFile {
  absolutePath: string;
  root: string;
  relativePath: string;
  size: number;
}

function sensitivePath(path: string): boolean {
  const segments = path.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => segment === '.git' || segment === '.gitmodules')) return true;
  const basename = segments.at(-1) ?? '';
  if (/^\.env(?:\..*)?$/i.test(basename)) return true;
  if (
    /^(?:\.npmrc|\.pypirc|credentials?(?:\..*)?|secrets?(?:\..*)?|id_rsa(?:\..*)?|id_ed25519(?:\..*)?)$/i.test(
      basename,
    )
  ) {
    return true;
  }
  return /\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(basename);
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function rejectSymlinkComponents(root: string, requested: string): void {
  let current = root;
  for (const segment of requested.split(/[\\/]+/).filter((part) => part && part !== '.')) {
    current = resolve(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error('Reading files through symlinks is not allowed');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
}

export function resolveSafeFile(
  rootInput: string,
  requested: unknown,
  options: { maxBytes?: number } = {},
): SafeFile {
  if (
    typeof requested !== 'string' ||
    !requested.trim() ||
    isAbsolute(requested) ||
    requested.includes('\0')
  ) {
    throw new Error('Relative path inside repository checkout is required');
  }
  const normalized = requested.replace(/\\/g, '/');
  if (normalized.split('/').some((segment) => segment === '..')) {
    throw new Error('Path traversal outside checkout is not allowed');
  }
  if (sensitivePath(normalized)) {
    throw new Error('Refusing to read sensitive or credential file');
  }

  const root = realpathSync(resolve(rootInput));
  rejectSymlinkComponents(root, normalized);
  const lexical = resolve(root, normalized);
  if (!inside(root, lexical)) {
    throw new Error('Requested file is outside repository checkout');
  }
  let absolute: string;
  try {
    absolute = realpathSync(lexical);
  } catch {
    throw new Error('File does not exist or is unreadable');
  }
  if (!inside(root, absolute)) {
    throw new Error('Requested file resolved outside repository checkout');
  }
  const stat = statSync(absolute);
  if (!stat.isFile()) throw new Error('Target is not a regular file');
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (stat.size > maxBytes) {
    throw new Error(`File exceeds ${Math.floor(maxBytes / 1024)}KB read limit`);
  }
  return {
    absolutePath: absolute,
    root,
    relativePath: relative(root, absolute),
    size: stat.size,
  };
}

export function readSafeText(
  root: string,
  requested: unknown,
  options: { maxBytes?: number } = {},
): SafeFile & { text: string } {
  const file = resolveSafeFile(root, requested, options);
  return { ...file, text: readFileSync(file.absolutePath, 'utf8') };
}
