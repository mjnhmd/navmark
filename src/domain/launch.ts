/**
 * One-click external AI coding tool launcher (`claude | codex | cursor | windsurf` + plugin targets).
 *
 * Strictly read-only on managed Git repositories: writes prompt/script files only under
 * `<tmpDir>/navmark-launch/` and delegates all OS side effects to `LaunchEffects`.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import type { Db } from '../db/index.js';
import type { LaunchTargetDescriptor, PluginContext } from '../shared/pluginSdk.js';
import { ValidationError } from './errors.js';
import { buildLaunchItemPromptText, GIT_STATE_NOTICE, pickCheckout } from './itemContext.js';
import { requireProject } from './projects.js';
import {
  BUILTIN_LAUNCH_TARGETS,
  type LaunchResult,
  type LaunchTarget,
} from './types.js';

export { GIT_STATE_NOTICE };

export interface LaunchEffects {
  mkdirp(path: string): void;
  writeFile(path: string, content: string, mode: number): void;
  exec(
    cmd: string,
    args: string[],
    opts?: { input?: string },
  ): { code: number | null; stdout: string; stderr: string };
  exists(path: string): boolean;
  listDir(path: string): string[];
  homeDir: string;
  tmpDir: string;
  platform: string;
  env: Record<string, string | undefined>;
}

export function defaultLaunchEffects(): LaunchEffects {
  return {
    mkdirp(path) {
      mkdirSync(path, { recursive: true });
    },
    writeFile(path, content, mode) {
      writeFileSync(path, content, { encoding: 'utf8', mode });
    },
    exec(cmd, args, opts) {
      const res = spawnSync(cmd, args, {
        encoding: 'utf8',
        input: opts?.input,
        timeout: 15_000,
      });
      return {
        code: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
      };
    },
    exists(path) {
      return existsSync(path);
    },
    listDir(path) {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    },
    homeDir: homedir(),
    tmpDir: tmpdir(),
    platform: process.platform,
    env: process.env,
  };
}

export interface LaunchInput {
  target: LaunchTarget;
  itemId?: string;
  projectKey?: string;
  pluginTargets?: readonly LaunchTargetDescriptor[];
  pluginContext?: PluginContext | null;
}

export interface ItemPrompt {
  prompt: string;
  projectKey: string | null;
  cwd: string | null;
  branch: string | null;
}

const LAUNCH_DIR = 'navmark-launch';

export function buildItemPrompt(
  db: Db,
  itemId: string,
  options?: { requireCheckout?: boolean },
): ItemPrompt {
  const context = buildLaunchItemPromptText(db, itemId, options);
  return {
    prompt: context.text,
    projectKey: context.projectKey,
    cwd: context.cwd,
    branch: context.branch,
  };
}

interface LaunchContext {
  subject: 'item' | 'project';
  projectKey: string;
  cwd: string;
  branch: string | null;
  prompt: string | null;
  slugSource: string;
}

export async function launch(
  db: Db,
  input: LaunchInput,
  effects: LaunchEffects = defaultLaunchEffects(),
): Promise<LaunchResult> {
  const itemId = input.itemId?.trim() ?? '';
  const projectKey = input.projectKey?.trim() ?? '';
  if (itemId && projectKey) {
    throw new ValidationError('Provide either itemId or projectKey, not both');
  }
  if (!itemId && !projectKey) {
    throw new ValidationError('Either itemId or projectKey is required');
  }

  const pluginTarget = input.pluginTargets?.find((t) => t.id === input.target);
  if (
    !pluginTarget &&
    !(BUILTIN_LAUNCH_TARGETS as readonly string[]).includes(input.target)
  ) {
    throw new ValidationError(
      `Unsupported launch target "${input.target}"; expected one of ${BUILTIN_LAUNCH_TARGETS.join(', ')}`,
    );
  }

  const requiresCheckout = pluginTarget ? pluginTarget.requiresCheckout !== false : true;

  const context: LaunchContext = itemId
    ? (() => {
        const built = buildItemPrompt(db, itemId, { requireCheckout: requiresCheckout });
        return {
          subject: 'item',
          projectKey: built.projectKey ?? '',
          cwd: built.cwd ?? '',
          branch: built.branch,
          prompt: built.prompt,
          slugSource: itemId,
        };
      })()
    : (() => {
        const project = requireProject(db, projectKey);
        const checkout = pickCheckout(db, project.id);
        if (!checkout && requiresCheckout) {
          throw new ValidationError(`Project ${project.projectKey} has no local checkout`);
        }
        const resolvedCwd = checkout
          ? !requiresCheckout && checkout.deviceId
            ? ''
            : checkout.path
          : '';
        return {
          subject: 'project',
          projectKey: project.projectKey,
          cwd: resolvedCwd,
          branch: checkout?.defaultBranch ?? null,
          prompt: null,
          slugSource: project.projectKey,
        };
      })();

  if (pluginTarget?.launch && input.pluginContext) {
    return await pluginTarget.launch(
      {
        subject: context.subject,
        projectKey: context.projectKey,
        cwd: context.cwd,
        branch: context.branch,
        prompt: context.prompt,
      },
      input.pluginContext,
    );
  }

  if (effects.platform !== 'darwin') {
    throw new ValidationError('Desktop app launch currently supports macOS (darwin)');
  }

  if (input.target === 'codex') return launchCliInTerminal(context, effects, 'codex');
  if (input.target === 'claude') return launchClaude(context, effects);
  if (input.target === 'cursor') return launchGuiDesktop(context, effects, 'cursor', 'Cursor');
  if (input.target === 'windsurf') {
    return launchGuiDesktop(context, effects, 'windsurf', 'Windsurf');
  }
  return launchGuiDesktop(context, effects, input.target, input.target);
}

function resolveBinary(
  effects: LaunchEffects,
  name: 'codex' | 'claude',
  envVar: string,
): string | null {
  const configured = effects.env[envVar]?.trim();
  if (configured) return configured;

  const nvmRoot = join(effects.homeDir, '.nvm', 'versions', 'node');
  const candidates = effects
    .listDir(nvmRoot)
    .map((ver) => ({ ver, path: join(nvmRoot, ver, 'bin', name) }))
    .filter((c) => effects.exists(c.path))
    .sort((a, b) => compareVersionDesc(a.ver, b.ver));
  if (candidates[0]) return candidates[0].path;

  for (const fallback of [
    join(effects.homeDir, '.local', 'bin', name),
    '/opt/homebrew/bin/' + name,
    '/usr/local/bin/' + name,
  ]) {
    if (effects.exists(fallback)) return fallback;
  }
  return null;
}

function resolveTerminal(effects: LaunchEffects): string {
  const configured = effects.env.NAVMARK_TERMINAL?.trim();
  if (configured) return configured;
  const fallback = '/System/Applications/Utilities/Terminal.app';
  if (effects.exists(fallback)) return fallback;
  throw new ValidationError('Terminal application not found; set NAVMARK_TERMINAL');
}

function launchCliInTerminal(
  context: LaunchContext,
  effects: LaunchEffects,
  target: 'codex' | 'claude',
): LaunchResult {
  const envVar = target === 'codex' ? 'NAVMARK_CODEX' : 'NAVMARK_CLAUDE';
  const binPath = resolveBinary(effects, target, envVar);
  if (!binPath) {
    throw new ValidationError(
      `${target} CLI executable not found; install ${target} or set ${envVar}`,
    );
  }
  const terminalPath = resolveTerminal(effects);
  const terminalName = basename(terminalPath);
  const { promptFile, scriptPath } = writeLaunchFiles(context, effects, {
    binPath,
    includePrompt: context.prompt !== null,
  });
  openApp(effects, terminalPath, [scriptPath]);
  const command = context.prompt
    ? `cd ${shellQuote(context.cwd)} && ${binPath} "$(cat ${promptFile})"`
    : `cd ${shellQuote(context.cwd)} && ${binPath}`;
  return {
    target,
    subject: context.subject,
    projectKey: context.projectKey,
    cwd: context.cwd,
    branch: context.branch,
    prompt: context.prompt,
    command,
    opened: terminalName,
    clipboardCopied: false,
    message:
      context.prompt !== null
        ? `Opened ${context.projectKey} in ${terminalName} with ${target} and item context`
        : `Opened ${context.projectKey} in ${terminalName} with ${target}`,
  };
}

function launchClaude(context: LaunchContext, effects: LaunchEffects): LaunchResult {
  const cliPath = resolveBinary(effects, 'claude', 'NAVMARK_CLAUDE');
  if (cliPath) {
    return launchCliInTerminal(context, effects, 'claude');
  }
  return launchGuiDesktop(context, effects, 'claude', 'Claude');
}

function launchGuiDesktop(
  context: LaunchContext,
  effects: LaunchEffects,
  target: LaunchTarget,
  appName: string,
): LaunchResult {
  const promptFile = context.prompt !== null ? writePromptFile(context, effects) : null;
  openApp(effects, appName, context.subject === 'project' && context.cwd ? [context.cwd] : []);

  let clipboardCopied = false;
  if (context.prompt !== null) {
    clipboardCopied = effects.exec('pbcopy', [], { input: context.prompt }).code === 0;
  }

  const projectKey = context.projectKey || null;
  const cwd = context.cwd || null;
  const targetSuffix = projectKey
    ? cwd
      ? ` for ${projectKey} (${cwd})`
      : ` for ${projectKey}`
    : '';

  return {
    target,
    subject: context.subject,
    projectKey,
    cwd,
    branch: context.branch,
    prompt: context.prompt,
    command: null,
    opened: appName,
    clipboardCopied,
    message:
      context.prompt === null
        ? `Opened ${appName}${targetSuffix}`
        : clipboardCopied
          ? `Opened ${appName}; prompt copied to clipboard (saved at ${promptFile})`
          : `Opened ${appName}; prompt saved at ${promptFile}`,
  };
}

function openApp(effects: LaunchEffects, app: string, extraArgs: string[] = []): void {
  const result = effects.exec('open', ['-a', app, ...extraArgs]);
  if (result.code === 0) return;
  const detail = clip(result.stderr.replace(/\s+/g, ' ').trim(), 200) || '(no stderr)';
  throw new ValidationError(
    `Launch failed: open -a ${app} exited with ${result.code ?? 'null'}: ${detail}`,
  );
}

function writePromptFile(context: LaunchContext, effects: LaunchEffects): string {
  const path = join(launchDir(effects), `${fileBase(context)}.md`);
  effects.writeFile(path, context.prompt ?? '', 0o644);
  return path;
}

function writeLaunchFiles(
  context: LaunchContext,
  effects: LaunchEffects,
  input: { binPath: string; promptFlag?: string; includePrompt: boolean },
): { promptFile: string; scriptPath: string } {
  const dir = launchDir(effects);
  const base = fileBase(context);
  const promptFile = join(dir, `${base}.md`);
  const scriptPath = join(dir, `${base}.command`);
  const lines = ['#!/bin/sh', `cd -- ${shellQuote(context.cwd)}`];
  if (input.includePrompt) {
    effects.writeFile(promptFile, context.prompt ?? '', 0o644);
    const flag = input.promptFlag ? `${input.promptFlag} ` : '';
    lines.push(`exec ${shellQuote(input.binPath)} ${flag}"$(cat ${shellQuote(promptFile)})"`);
  } else {
    lines.push(`exec ${shellQuote(input.binPath)}`);
  }
  effects.writeFile(scriptPath, `${lines.join('\n')}\n`, 0o755);
  return { promptFile, scriptPath };
}

function launchDir(effects: LaunchEffects): string {
  const dir = join(effects.tmpDir, LAUNCH_DIR);
  effects.mkdirp(dir);
  return dir;
}

function fileBase(context: LaunchContext): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${stamp}-${safeSlug(context.slugSource)}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function safeSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, 40) || 'launch';
}

function clip(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max).join('')}…`;
}

function compareVersionDesc(a: string, b: string): number {
  const left = a
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const right = b
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (right[i] ?? 0) - (left[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
