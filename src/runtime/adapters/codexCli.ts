/**
 * Built-in `AgentRuntimePlugin` adapter for headless Codex CLI (`codex exec`).
 *
 * Hard Security & CLI Contract Invariants:
 * 1. NEVER passes `--add-dir <runContextDir>`: in `codex exec`, `--add-dir` grants WRITABLE
 *    sandbox access. Omit `--add-dir` so `~/.navmark/run-context/<runKey>/` remains strictly read-only.
 * 2. Fresh start: `codex exec --cd <cwd> --sandbox <read-only|workspace-write> --output-schema <schemaFile> --json -o <outFile> -`
 * 3. Resume: `codex exec resume <sessionId> --output-schema <schemaFile> --json -o <outFile> -`
 *    (`codex exec resume` rejects `--cd` and `--sandbox`; working directory is passed via `spawn({ cwd })`).
 * 4. Git commits in linked `git worktree`s are Host-Owned (`PipelineRunner`), avoiding Seatbelt/Landlock
 *    `EPERM` on `<mainRepo>/.git/worktrees/<wt>/index.lock`.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ValidationError } from '../../domain/errors.js';
import { nowIso } from '../../domain/ids.js';
import type {
  AgentRuntimePlugin,
  RuntimeContext,
  StageExecutionRequest,
  StageExecutionResult,
} from '../../shared/pluginSdk.js';
import { installReadOnlyGitHooksGuard } from '../gitGuard.js';
import { tryParseJsonObject } from '../schemas.js';
import type { SpawnProcessFn } from './claudeCli.js';

export interface CodexCliAdapterOptions {
  binary?: string;
  spawnImpl?: SpawnProcessFn;
  probeVersionImpl?: (binary: string) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  baseEnv?: NodeJS.ProcessEnv;
  tempRootDir?: string;
}

export function buildCodexCliArgs(
  req: StageExecutionRequest,
  paths: { schemaFile: string; outFile: string },
): string[] {
  const resumeId = req.resumeExternalSessionId?.trim();
  if (resumeId) {
    const args: string[] = [
      'exec',
      'resume',
      resumeId,
      '--output-schema',
      paths.schemaFile,
      '--json',
      '-o',
      paths.outFile,
    ];
    if (req.model?.trim()) {
      args.push('--model', req.model.trim());
    }
    args.push('-');
    return args;
  }

  const sandboxMode = req.readOnly || req.disableTools ? 'read-only' : 'workspace-write';
  const args: string[] = [
    'exec',
    '--cd',
    req.cwd,
    '--sandbox',
    sandboxMode,
    ...(req.disableTools ? ['--skip-git-repo-check', '--ephemeral'] : []),
    '--output-schema',
    paths.schemaFile,
    '--json',
    '-o',
    paths.outFile,
  ];
  if (req.model?.trim()) {
    args.push('--model', req.model.trim());
  }
  args.push('-');
  return args;
}

function defaultProbeVersion(
  binary: string,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(binary, ['--version'], { timeout: 4000 }, (err, stdout, stderr) => {
      done({
        ok: !err,
        stdout: typeof stdout === 'string' ? stdout.trim() : '',
        stderr: typeof stderr === 'string' ? stderr.trim() : err?.message ?? '',
      });
    });
  });
}

export function createCodexCliRuntime(options: CodexCliAdapterOptions = {}): AgentRuntimePlugin {
  const binary = options.binary?.trim() || 'codex';
  const spawnFn: SpawnProcessFn =
    options.spawnImpl ??
    ((cmd, args, spawnOpts) =>
      spawn(cmd, [...args], {
        cwd: spawnOpts.cwd,
        env: spawnOpts.env,
        stdio: spawnOpts.stdio,
      }));
  const probeFn = options.probeVersionImpl ?? defaultProbeVersion;

  return {
    id: 'codex-cli',
    displayName: { en: 'Codex CLI', 'zh-CN': 'Codex 命令行' },
    capabilities: {
      structuredOutput: 'cli_json_schema',
      supportsResume: true,
      enforcesReadOnlySandbox: true,
      managesOwnWorktree: false,
      openDesktopApp: false,
      archiveQuotaRelease: false,
      subSessionRoles: false,
      externalSessionSync: false,
    },

    async probeStatus(_ctx: RuntimeContext) {
      const res = await probeFn(binary);
      return {
        installed: res.ok,
        reachable: res.ok,
        details: res.ok ? res.stdout || `${binary} ready` : res.stderr || `${binary} not found`,
      };
    },

    async executeStage<T = unknown>(
      req: StageExecutionRequest,
      _ctx: RuntimeContext,
    ): Promise<StageExecutionResult<T>> {
      const scratchRoot = options.tempRootDir ?? tmpdir();
      const stageTmpDir = mkdtempSync(join(scratchRoot, 'navmark-codex-'));
      const schemaFile = join(stageTmpDir, 'schema.json');
      const outFile = join(stageTmpDir, 'last-message.json');

      writeFileSync(schemaFile, `${JSON.stringify(req.outputSchema, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });

      const baseEnv = options.baseEnv ?? process.env;
      const guard = installReadOnlyGitHooksGuard(req.gitHooksDir, req.cwd, baseEnv);
      const childEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        ...guard.envOverrides,
      };
      const args = buildCodexCliArgs(req, { schemaFile, outFile });

      try {
        return await new Promise<StageExecutionResult<T>>((resolvePromise, rejectPromise) => {
          let settled = false;
          const finishError = (err: Error) => {
            if (settled) return;
            settled = true;
            rejectPromise(err);
          };

          let child: ChildProcess;
          try {
            child = spawnFn(binary, args, {
              cwd: req.cwd,
              env: childEnv,
              stdio: ['pipe', 'pipe', 'pipe'],
            });
          } catch (err) {
            finishError(err instanceof Error ? err : new Error(String(err)));
            return;
          }

          let externalSessionId = req.resumeExternalSessionId?.trim() || '';
          let rawLastMessage = '';
          let promptTokens = 0;
          let completionTokens = 0;
          let cachedTokens = 0;
          let hasExactUsage = false;
          let stderrBuf = '';
          let stdoutCarry = '';

          const onAbort = () => {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
            finishError(new ValidationError(`Codex CLI stage '${req.stage}' aborted`));
          };

          if (req.abortSignal.aborted) {
            onAbort();
            return;
          }
          req.abortSignal.addEventListener('abort', onAbort, { once: true });

          const parseJsonEventLine = (rawLine: string) => {
            const trimmed = rawLine.trim();
            if (!trimmed) return;
            let obj: Record<string, unknown>;
            try {
              const parsed = JSON.parse(trimmed) as unknown;
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
              obj = parsed as Record<string, unknown>;
            } catch {
              return;
            }

            if (typeof obj.thread_id === 'string' && obj.thread_id.trim()) {
              externalSessionId = obj.thread_id.trim();
            } else if (typeof obj.session_id === 'string' && obj.session_id.trim()) {
              externalSessionId = obj.session_id.trim();
            }

            const evType = typeof obj.type === 'string' ? obj.type : '';
            if (evType === 'item.completed' && obj.item && typeof obj.item === 'object') {
              const item = obj.item as Record<string, unknown>;
              if (item.type === 'agent_message' && typeof item.text === 'string') {
                rawLastMessage = item.text;
                req.onStreamEvent?.({
                  kind: 'text_delta',
                  text: item.text,
                  timestamp: nowIso(),
                });
              } else if (item.type === 'command_execution' && typeof item.command === 'string') {
                req.onStreamEvent?.({
                  kind: 'tool_call',
                  toolName: 'command_execution',
                  text: item.command,
                  timestamp: nowIso(),
                });
              }
            } else if (typeof obj.message === 'string' && obj.message.trim()) {
              rawLastMessage = obj.message.trim();
            } else if (evType === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
              const u = obj.usage as Record<string, unknown>;
              const inTok = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
              const cachedInTok = Number(u.cached_input_tokens ?? u.cached_tokens ?? 0);
              const outTok = Number(u.output_tokens ?? u.completion_tokens ?? 0);
              if (Number.isFinite(inTok) && Number.isFinite(outTok)) {
                promptTokens += Math.max(0, Math.round(inTok));
                completionTokens += Math.max(0, Math.round(outTok));
                cachedTokens += Math.max(0, Math.round(Number.isFinite(cachedInTok) ? cachedInTok : 0));
                hasExactUsage = promptTokens > 0 || completionTokens > 0;
              }
            }
          };

          child.stdout?.setEncoding('utf8');
          child.stdout?.on('data', (chunk: string) => {
            stdoutCarry += chunk;
            let nl = stdoutCarry.indexOf('\n');
            while (nl >= 0) {
              const line = stdoutCarry.slice(0, nl);
              stdoutCarry = stdoutCarry.slice(nl + 1);
              parseJsonEventLine(line);
              nl = stdoutCarry.indexOf('\n');
            }
          });

          child.stderr?.setEncoding('utf8');
          child.stderr?.on('data', (chunk: string) => {
            if (stderrBuf.length < 16_384) {
              stderrBuf += chunk;
            }
          });

          child.on('error', (err) => {
            req.abortSignal.removeEventListener('abort', onAbort);
            finishError(err);
          });

          child.on('close', (code) => {
            req.abortSignal.removeEventListener('abort', onAbort);
            if (settled) return;
            if (stdoutCarry.trim()) {
              parseJsonEventLine(stdoutCarry);
              stdoutCarry = '';
            }

            let outText = '';
            if (existsSync(outFile)) {
              try {
                outText = readFileSync(outFile, 'utf8').trim();
              } catch {
                // ignore unreadable output file
              }
            }
            if (outText) {
              rawLastMessage = outText;
            }

            const parsedObj = tryParseJsonObject(rawLastMessage);
            const structured = parsedObj ? (parsedObj as T) : null;

            if (code !== 0 && !structured) {
              finishError(
                new ValidationError(
                  `Codex CLI exited with code ${code ?? 'null'}: ${(stderrBuf || rawLastMessage || 'unknown error').slice(0, 400)}`,
                ),
              );
              return;
            }

            const estimated = !hasExactUsage;
            if (estimated) {
              promptTokens = Math.max(1, Math.ceil(req.missionPrompt.length / 4));
              completionTokens = Math.max(1, Math.ceil(rawLastMessage.length / 4));
            }

            settled = true;
            resolvePromise({
              externalSessionId: externalSessionId || `codex_${randomUUID()}`,
              structured,
              rawLastMessage,
              usage: {
                promptTokens,
                completionTokens,
                cachedTokens,
                estimated,
              },
            });
          });

          try {
            child.stdin?.write(req.missionPrompt);
            child.stdin?.end();
          } catch {
            // stdin may already be closed
          }
        });
      } finally {
        try {
          rmSync(stageTmpDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    },
  };
}
