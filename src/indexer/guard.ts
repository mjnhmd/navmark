import fs from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * Read-only filesystem guard and runtime write-audit verifier for managed repositories.
 */

export class ReadOnlyViolation extends Error {
  readonly kind = 'read_only_violation';
  readonly detail: Record<string, unknown>;

  constructor(message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ReadOnlyViolation';
    this.detail = detail;
  }
}

export interface FsAccess {
  op: string;
  path: string;
}

export interface WriteAttempt {
  op: string;
  path: string;
  at: string;
}

function resolveAgainst(base: string, target: string): string {
  return isAbsolute(target) ? resolve(target) : resolve(base, target);
}

function inside(absRoot: string, absTarget: string): boolean {
  if (absTarget === absRoot) return true;
  const rel = relative(absRoot, absTarget);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function realpathLoose(path: string): string | null {
  let current = resolve(path);
  const rest: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = fs.realpathSync.native(current);
      return rest.length === 0 ? real : resolve(real, ...rest.reverse());
    } catch {
      const parent = resolve(current, '..');
      if (parent === current) return null;
      rest.push(current.slice(parent.length));
      current = parent;
    }
  }
  return null;
}

export function isInsideRoot(root: string, target: string): boolean {
  const absRoot = resolve(root);
  const absTarget = resolveAgainst(absRoot, target);
  if (inside(absRoot, absTarget)) return true;
  const realRoot = realpathLoose(absRoot);
  const realTarget = realpathLoose(absTarget);
  if (realRoot && realTarget && inside(realRoot, realTarget)) return true;
  return false;
}

export function assertInsideRoot(root: string, target: string, what = 'path'): string {
  if (!isInsideRoot(root, target)) {
    throw new ReadOnlyViolation(`Refused access to ${what} outside workspace boundary`, {
      root,
      target,
    });
  }
  return resolveAgainst(root, target);
}

export class ReadOnlyGuard {
  readonly root: string;
  readonly accesses: FsAccess[] = [];
  readonly writeAttempts: WriteAttempt[] = [];

  constructor(root: string) {
    this.root = resolve(root);
  }

  private track(op: string, path: string): string {
    const abs = assertInsideRoot(this.root, path);
    this.accesses.push({ op, path: abs });
    return abs;
  }

  deny(op: string, path: string): never {
    const abs = isAbsolute(path) ? resolve(path) : resolve(this.root, path);
    const attempt = { op, path: abs, at: new Date().toISOString() };
    this.writeAttempts.push(attempt);
    throw new ReadOnlyViolation('Indexer is strictly forbidden from writing to managed directories', attempt);
  }

  readText(path: string): string {
    return fs.readFileSync(this.track('readText', path), 'utf8');
  }

  readBuffer(path: string): Buffer {
    return fs.readFileSync(this.track('readBuffer', path));
  }

  readJson<T>(path: string): T {
    return JSON.parse(this.readText(path)) as T;
  }

  readdir(path: string): fs.Dirent[] {
    return fs.readdirSync(this.track('readdir', path), { withFileTypes: true });
  }

  stat(path: string): fs.Stats {
    return fs.statSync(this.track('stat', path));
  }

  lstat(path: string): fs.Stats {
    return fs.lstatSync(this.track('lstat', path));
  }

  readlink(path: string): string {
    return fs.readlinkSync(this.track('readlink', path));
  }

  realpath(path: string): string {
    return fs.realpathSync.native(this.track('realpath', path));
  }

  exists(path: string): boolean {
    const abs = assertInsideRoot(this.root, path);
    this.accesses.push({ op: 'exists', path: abs });
    return fs.existsSync(abs);
  }

  writeText(path: string, _data: string): never {
    return this.deny('writeText', path);
  }

  writeBuffer(path: string, _data: Buffer): never {
    return this.deny('writeBuffer', path);
  }

  mkdir(path: string): never {
    return this.deny('mkdir', path);
  }

  remove(path: string): never {
    return this.deny('remove', path);
  }

  rename(from: string, _to: string): never {
    return this.deny('rename', from);
  }
}

type AnyFn = (...args: unknown[]) => unknown;

interface PatchTarget {
  name: string;
  original: AnyFn;
  wrapper: AnyFn;
}

export interface WriteAudit {
  readonly attempts: WriteAttempt[];
  assertZeroWrites(): void;
  get count(): number;
  restore(): void;
}

const WRITE_OPS = [
  'writeFileSync',
  'appendFileSync',
  'mkdirSync',
  'mkdtempSync',
  'renameSync',
  'rmSync',
  'rmdirSync',
  'unlinkSync',
  'copyFileSync',
  'cpSync',
  'chmodSync',
  'chownSync',
  'utimesSync',
  'truncateSync',
  'symlinkSync',
  'linkSync',
  'writeFile',
  'appendFile',
  'rename',
  'unlink',
  'rm',
  'mkdir',
  'copyFile',
  'chmod',
  'openSync',
  'createWriteStream',
] as const;

const WRITE_FLAGS = /[wa+]/;

export function installWriteAudit(roots: string[]): WriteAudit {
  const attempts: WriteAttempt[] = [];
  const resolvedRoots = roots.map((r) => resolve(r));
  const patches: PatchTarget[] = [];
  const mutableFs = fs as unknown as Record<string, unknown>;

  const hit = (path: unknown): string | null => {
    if (typeof path !== 'string' || path === '') return null;
    const abs = isAbsolute(path) ? resolve(path) : resolve(process.cwd(), path);
    const insideRoot = resolvedRoots.some((root) => isInsideRoot(root, abs));
    return insideRoot ? abs : null;
  };

  const record = (op: string, path: string): never => {
    attempts.push({ op, path, at: new Date().toISOString() });
    throw new ReadOnlyViolation(`Write audit triggered: ${op} attempted to modify managed root`, {
      op,
      path,
    });
  };

  for (const name of WRITE_OPS) {
    const original = mutableFs[name];
    if (typeof original !== 'function') continue;
    const fn = original as AnyFn;
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      if (name === 'openSync' || name === 'createWriteStream') {
        const target = hit(args[0]);
        const flags = name === 'openSync' ? args[1] : (args[1] as { flags?: string } | undefined)?.flags;
        const isWrite = typeof flags === 'string' ? WRITE_FLAGS.test(flags) : name === 'createWriteStream';
        if (target && isWrite) record(name, target);
        return fn.apply(this, args);
      }
      const target = hit(args[0]);
      if (target) record(name, target);
      if (
        name === 'renameSync' ||
        name === 'rename' ||
        name === 'cpSync' ||
        name === 'copyFileSync' ||
        name === 'copyFile' ||
        name === 'linkSync' ||
        name === 'symlinkSync'
      ) {
        const to = hit(args[1]);
        if (to) record(name, to);
      }
      return fn.apply(this, args);
    };
    mutableFs[name] = wrapper;
    patches.push({ name, original: fn, wrapper });
  }

  return {
    attempts,
    get count(): number {
      return attempts.length;
    },
    assertZeroWrites(): void {
      if (attempts.length > 0) {
        throw new ReadOnlyViolation(
          `Write audit detected ${attempts.length} write attempt(s) to managed directories`,
          { attempts },
        );
      }
    },
    restore(): void {
      for (const patch of patches) mutableFs[patch.name] = patch.original;
      patches.length = 0;
    },
  };
}

export function sepSafe(path: string): string {
  return path.split(sep).join('/');
}
