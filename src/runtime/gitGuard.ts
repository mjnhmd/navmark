/**
 * System-level read-only Git hook guard (`~/.navmark/run-context/<runKey>/git-hooks/`).
 *
 * Enforces `pre-push` exit-1 hard blocking via `GIT_CONFIG_COUNT` / `core.hooksPath`
 * process environment overrides — writing ZERO bytes inside `<repoRoot>/.git/`.
 */

import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { resolveGitWorkspaceFast } from '../hooks/gitFast.js';

export interface InstalledGitHooksGuard {
  gitHooksDir: string;
  prePushPath: string;
  chainedHooks: string[];
  envOverrides: Record<string, string>;
  /** Directory prepended to `PATH` holding a `git` shim that refuses `push`. */
  shimBinDir: string;
}

function shellSingleQuote(raw: string): string {
  return `'${raw.replace(/'/g, `'\\''`)}'`;
}

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Append a `git -c <key>=<value>` override onto an environment dictionary using Git's native
 * `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` mechanism.
 */
export function appendGitConfigEnv(
  baseEnv: Record<string, string | undefined>,
  key: string,
  value: string,
): Record<string, string> {
  const existingRaw = baseEnv.GIT_CONFIG_COUNT;
  const parsedCount =
    existingRaw !== undefined && /^\d+$/.test(existingRaw.trim())
      ? Number.parseInt(existingRaw.trim(), 10)
      : 0;
  const count = Number.isSafeInteger(parsedCount) && parsedCount >= 0 ? parsedCount : 0;

  const overrides: Record<string, string> = {};
  for (let i = 0; i < count; i += 1) {
    const k = baseEnv[`GIT_CONFIG_KEY_${i}`];
    const v = baseEnv[`GIT_CONFIG_VALUE_${i}`];
    if (typeof k === 'string') overrides[`GIT_CONFIG_KEY_${i}`] = k;
    if (typeof v === 'string') overrides[`GIT_CONFIG_VALUE_${i}`] = v;
  }

  overrides[`GIT_CONFIG_KEY_${count}`] = key;
  overrides[`GIT_CONFIG_VALUE_${count}`] = value;
  overrides.GIT_CONFIG_COUNT = String(count + 1);
  return overrides;
}

function writeReadOnlyHookScript(targetPath: string, content: string): void {
  if (existsSync(targetPath)) {
    try {
      chmodSync(targetPath, 0o700);
    } catch {
      // ignore chmod errors before unlink
    }
    unlinkSync(targetPath);
  }
  writeFileSync(targetPath, content, { encoding: 'utf8', mode: 0o555 });
  try {
    chmodSync(targetPath, 0o555);
  } catch {
    // ignore platform chmod differences
  }
}

/**
 * Materialize an immutable `0o555` `pre-push` blocker inside `gitHooksDir` (located under
 * `~/.navmark/run-context/<runKey>/git-hooks/`), chain any existing executable `pre-commit` /
 * `commit-msg` hooks from `<repoRoot>/.git/hooks`, and return process-scoped env overrides.
 */
export function installReadOnlyGitHooksGuard(
  gitHooksDir: string,
  repoRoot?: string | null,
  baseEnv: Record<string, string | undefined> = process.env,
): InstalledGitHooksGuard {
  const absHooksDir = resolve(gitHooksDir);
  mkdirSync(absHooksDir, { recursive: true, mode: 0o700 });

  const prePushPath = join(absHooksDir, 'pre-push');
  const prePushScript = [
    '#!/bin/sh',
    'echo "NavMark Guard: git push is blocked inside automated agent runtime sessions." >&2',
    'exit 1',
    '',
  ].join('\n');
  writeReadOnlyHookScript(prePushPath, prePushScript);

  const chainedHooks: string[] = [];
  if (repoRoot && existsSync(repoRoot)) {
    const ws = resolveGitWorkspaceFast(repoRoot);
    const repoHooksDir = ws ? join(ws.gitCommonDir, 'hooks') : null;
    if (repoHooksDir && existsSync(repoHooksDir)) {
      for (const hookName of ['pre-commit', 'commit-msg', 'prepare-commit-msg']) {
        const upstreamHook = join(repoHooksDir, hookName);
        if (!isExecutableFile(upstreamHook)) continue;
        const wrapperPath = join(absHooksDir, hookName);
        const wrapper = [
          '#!/bin/sh',
          `exec ${shellSingleQuote(upstreamHook)} "$@"`,
          '',
        ].join('\n');
        writeReadOnlyHookScript(wrapperPath, wrapper);
        chainedHooks.push(hookName);
      }
    }
  }

  const gitConfigOverrides = appendGitConfigEnv(baseEnv, 'core.hooksPath', absHooksDir);
  // The `core.hooksPath` hook above is NOT sufficient on its own: `git -c core.hooksPath= push`
  // and `git push --no-verify` both skip it (both verified to push successfully). A `git` shim
  // earlier in `PATH` intercepts the command itself, so those bypasses cannot reach a real push.
  // Residual gap: an absolute `/usr/bin/git push` skips the shim; the Claude adapter's
  // `--disallowedTools "Bash(git push*)"` covers that for Claude sessions, Codex relies on this.
  const shimBinDir = join(absHooksDir, 'bin');
  mkdirSync(shimBinDir, { recursive: true, mode: 0o700 });
  const shimPath = join(shimBinDir, 'git');
  if (existsSync(shimPath)) {
    try {
      chmodSync(shimPath, 0o700);
    } catch {
      // ignore chmod errors before unlink
    }
    unlinkSync(shimPath);
  }
  writeFileSync(
    shimPath,
    [
      '#!/bin/sh',
      '# NavMark Guard: block push inside automated agent runtime sessions.',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    push)',
      '      echo "NavMark Guard: git push is blocked inside automated agent runtime sessions." >&2',
      '      exit 1',
      '      ;;',
      '  esac',
      'done',
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o555 },
  );
  try {
    chmodSync(shimPath, 0o555);
  } catch {
    // ignore platform chmod differences
  }

  const envOverrides: Record<string, string> = {
    ...gitConfigOverrides,
    NAVMARK_ACTIVE_PIPELINE: '1',
    GIT_TERMINAL_PROMPT: '0',
    PATH: `${shimBinDir}:${baseEnv.PATH ?? ''}`,
  };

  return {
    gitHooksDir: absHooksDir,
    prePushPath,
    chainedHooks,
    envOverrides,
    shimBinDir,
  };
}
