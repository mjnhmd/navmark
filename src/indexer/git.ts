import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import { assertInsideRoot, ReadOnlyViolation } from './guard.js';

/**
 * Whitelisted read-only Git execution (`GIT_OPTIONAL_LOCKS=0`, `shell: false`, strict arg validators).
 */

export class GitCommandError extends Error {
  readonly kind = 'git_command_error';
  readonly command: string;
  readonly code: number | null;
  readonly stderr: string;

  constructor(command: string, code: number | null, stderr: string) {
    super(`git command failed: ${command}${stderr ? ` — ${stderr.trim().split('\n')[0]}` : ''}`);
    this.name = 'GitCommandError';
    this.command = command;
    this.code = code;
    this.stderr = stderr;
  }
}

export interface GitCall {
  args: string[];
  cwd: string;
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  at: string;
}

export interface GitOptions {
  timeoutMs?: number;
  root?: string;
  sink?: GitCall[];
  osReadOnly?: boolean;
}

const FORBIDDEN_FLAGS = [
  '--output',
  '--exec',
  '--upload-pack',
  '--receive-pack',
  '--ext-diff',
  '--textconv',
];

const WRITE_SUBCOMMANDS = new Set([
  'add',
  'am',
  'apply',
  'archive',
  'bisect',
  'branch-write',
  'checkout',
  'cherry-pick',
  'clean',
  'clone',
  'commit',
  'commit-tree',
  'config-write',
  'fetch',
  'filter-branch',
  'format-patch',
  'gc',
  'init',
  'maintenance',
  'merge',
  'mv',
  'notes',
  'pack-refs',
  'prune',
  'pull',
  'push',
  'read-tree',
  'rebase',
  'reflog',
  'remote-write',
  'repack',
  'replace',
  'reset',
  'restore',
  'revert',
  'rm',
  'sparse-checkout',
  'stash',
  'submodule-update',
  'switch',
  'tag-write',
  'update-index',
  'update-ref',
  'worktree-write',
  'write-tree',
]);

function fail(reason: string, detail: Record<string, unknown>): never {
  throw new ReadOnlyViolation(`Read-only Git whitelist rejected: ${reason}`, detail);
}

function rejectForbiddenFlags(args: string[]): void {
  for (const arg of args) {
    for (const flag of FORBIDDEN_FLAGS) {
      if (arg === flag || arg.startsWith(`${flag}=`)) fail(`forbidden flag ${flag}`, { args });
    }
    if (arg.startsWith('-c') && arg !== '-c') fail('inline -c config rejected', { args });
  }
}

function checkBranch(args: string[]): void {
  if (args.length === 0) return;
  const first = args[0] as string;
  if (!first.startsWith('-')) fail('git branch requires listing flags', { args });
  const allow = new Set([
    '-a',
    '--all',
    '-r',
    '--remote',
    '-l',
    '--list',
    '--show-current',
    '--no-color',
    '-v',
    '-vv',
    '--verbose',
    '--format',
    '--contains',
    '--merged',
    '--no-merged',
    '--points-at',
  ]);
  if (!allow.has(first)) fail(`git branch flag not allowed: ${first}`, { args });
  const listing = args.some((a) => a === '--list' || a === '-l' || a === '--merged' || a === '--no-merged');
  if (!listing) {
    for (const arg of args.slice(1)) {
      if (!arg.startsWith('-')) fail('git branch positional arguments disallowed', { args });
    }
  }
}

function checkConfig(args: string[]): void {
  const readFlags = new Set([
    '--get',
    '--get-all',
    '--get-regexp',
    '--get-urlmatch',
    '-l',
    '--list',
    '--show-origin',
    '--show-scope',
    '--name-only',
    '-f',
    '--file',
    '--global',
    '--local',
    '--system',
    '--worktree',
    '--type',
    '--null',
    '-z',
  ]);
  if (args.length === 0) fail('git config requires explicit read flags', { args });
  if (!args.some((a) => readFlags.has(a))) fail('git config only allows read flags', { args });
  for (const arg of args) {
    if (
      [
        '--add',
        '--replace-all',
        '--unset',
        '--unset-all',
        '--rename-section',
        '--remove-section',
        '-e',
        '--edit',
      ].includes(arg)
    ) {
      fail(`git config write flag rejected: ${arg}`, { args });
    }
  }
  const positionals = args.filter((a) => !a.startsWith('-'));
  const hasGetter = args.some((a) =>
    ['--get', '--get-all', '--get-regexp', '--get-urlmatch'].includes(a),
  );
  if (!hasGetter && positionals.length > 1) fail('git config >1 positional treated as write', { args });
}

function checkRemote(args: string[]): void {
  if (args.length === 0) return;
  const allowed = new Set(['-v', '--verbose', 'get-url', 'show']);
  const first = args[0] as string;
  if (!allowed.has(first)) fail(`git remote subcommand not allowed: ${first}`, { args });
}

function checkWorktree(args: string[]): void {
  if (args[0] !== 'list') fail('git worktree only allows list', { args });
}

function checkSymbolicRef(args: string[]): void {
  const positionals = args.filter((a) => !a.startsWith('-'));
  if (args.some((a) => a === '-d' || a === '--delete')) fail('git symbolic-ref -d disallowed', { args });
  if (positionals.length > 1) fail('git symbolic-ref >1 positional treated as write', { args });
}

function checkSubmodule(args: string[]): void {
  if (args[0] !== 'status') fail('git submodule only allows status', { args });
}

function checkTag(args: string[]): void {
  if (args.length === 0) return;
  if (!args.some((a) => a === '-l' || a === '--list' || a === '-n')) {
    fail('git tag only allows listing flags', { args });
  }
}

const ARG_CHECKERS: Record<string, (args: string[]) => void> = {
  'rev-parse': () => {},
  'rev-list': () => {},
  'for-each-ref': () => {},
  log: () => {},
  show: () => {},
  'cat-file': () => {},
  'ls-files': () => {},
  'ls-tree': () => {},
  'show-ref': () => {},
  describe: () => {},
  shortlog: () => {},
  'merge-base': () => {},
  diff: () => {},
  'diff-tree': () => {},
  grep: () => {},
  status: () => {},
  version: () => {},
  'count-objects': () => {},
  branch: checkBranch,
  config: checkConfig,
  remote: checkRemote,
  worktree: checkWorktree,
  'symbolic-ref': checkSymbolicRef,
  submodule: checkSubmodule,
  tag: checkTag,
};

export const READONLY_SUBCOMMANDS = Object.keys(ARG_CHECKERS).filter((name) => !name.includes('-'));

export function assertReadOnlyGitArgs(args: string[]): void {
  if (args.length === 0) fail('missing git subcommand', { args });
  rejectForbiddenFlags(args);
  let index = 0;
  while (args[index] === '-C' && index + 1 < args.length) index += 2;
  const sub = args[index];
  if (sub === undefined) fail('missing git subcommand', { args });
  if (WRITE_SUBCOMMANDS.has(sub)) fail(`write subcommand rejected: ${sub}`, { args });
  const checker = ARG_CHECKERS[sub];
  if (!checker) fail(`subcommand not in read-only whitelist: ${sub}`, { args });
  checker(args.slice(index + 1));
}

const BASE_ENV = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: 'true',
  SSH_ASKPASS: 'true',
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  LC_ALL: 'C',
  GIT_LITERAL_PATHSPECS: '1',
  GIT_NO_LAZY_FETCH: '1',
};

export function gitReadOnly(cwd: string, args: string[], options: GitOptions = {}): GitCall {
  assertReadOnlyGitArgs(args);
  if (options.root) assertInsideRoot(options.root, cwd, 'git working directory');

  const started = Date.now();
  const at = new Date().toISOString();
  let stdout = '';
  let stderr = '';
  let code: number | null = 0;
  let ok = true;

  try {
    const sandboxed = options.osReadOnly === true;
    if (sandboxed && (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec'))) {
      throw new Error('OS read-only sandbox unavailable on this platform');
    }
    const command = sandboxed ? '/usr/bin/sandbox-exec' : 'git';
    const gitArgs = ['--no-pager', '--no-optional-locks', ...args];
    const invocation = sandboxed
      ? [
          '-p',
          '(version 1) (allow default) (deny file-write*) (allow file-write-data (literal "/dev/null")) (deny network*)',
          '/usr/bin/git',
          ...gitArgs,
        ]
      : gitArgs;
    stdout = execFileSync(command, invocation, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...BASE_ENV,
        ...(sandboxed
          ? {
              GIT_CONFIG_COUNT: '2',
              GIT_CONFIG_KEY_0: 'core.fsmonitor',
              GIT_CONFIG_VALUE_0: 'false',
              GIT_CONFIG_KEY_1: 'core.untrackedCache',
              GIT_CONFIG_VALUE_1: 'false',
            }
          : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: options.timeoutMs ?? 30_000,
      windowsHide: true,
    });
  } catch (error) {
    ok = false;
    const err = error as { status?: number | null; stdout?: unknown; stderr?: unknown; message?: string };
    code = typeof err.status === 'number' ? err.status : null;
    stdout = typeof err.stdout === 'string' ? err.stdout : '';
    stderr = typeof err.stderr === 'string' ? err.stderr : (err.message ?? String(error));
  }

  const call: GitCall = { args, cwd, ok, code, stdout, stderr, durationMs: Date.now() - started, at };
  options.sink?.push(call);
  return call;
}

export function gitOrThrow(cwd: string, args: string[], options: GitOptions = {}): string {
  const call = gitReadOnly(cwd, args, options);
  if (!call.ok) throw new GitCommandError(`git ${args.join(' ')}`, call.code, call.stderr);
  return call.stdout;
}

export function gitLines(cwd: string, args: string[], options: GitOptions = {}): string[] {
  const out = gitOrThrow(cwd, args, options);
  return out
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.length > 0);
}
