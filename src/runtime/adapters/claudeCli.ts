/**
 * Built-in `AgentRuntimePlugin` adapter for headless Claude Code CLI (`claude -p`).
 *
 * Uses empirically verified headless flags:
 * - `-p --verbose --output-format stream-json --json-schema <schema> --permission-prompts none`
 * - Read-only stages (`forensic` / `review`): `--permission-mode plan --tools Read,Grep,Glob --disallowedTools Edit,Write,MultiEdit,Bash`
 * - Edit stage (`readOnly: false`): `--permission-mode acceptEdits --allowedTools Read,Grep,Glob,Edit,Write,MultiEdit,Bash`
 *   plus `--disallowedTools "Bash(git push*),Bash(git remote*),Bash(git reset*),Bash(git checkout*),Bash(git commit*)"`
 * - Enforces `NAVMARK_ACTIVE_PIPELINE=1` and `GIT_CONFIG_COUNT` `core.hooksPath` process-level guards.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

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

export type SpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ['pipe', 'pipe', 'pipe'];
  },
) => ChildProcess;

export interface ClaudeCliAdapterOptions {
  binary?: string;
  spawnImpl?: SpawnProcessFn;
  probeVersionImpl?: (binary: string) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  baseEnv?: NodeJS.ProcessEnv;
}

const READONLY_DISALLOWED_TOOLS = 'Edit,Write,MultiEdit,Bash';
const ALL_DISABLED_TOOLS = 'Read,Grep,Glob,LS,Edit,Write,MultiEdit,Bash';
const EDIT_ALLOWED_TOOLS = 'Read,Grep,Glob,Edit,Write,MultiEdit,Bash';
const EDIT_DISALLOWED_TOOLS =
  'Bash(git push*),Bash(git remote*),Bash(git reset*),Bash(git checkout*),Bash(git commit*)';

export function buildClaudeCliArgs(req: StageExecutionRequest): string[] {
  const args: string[] = [
    '-p',
    '--verbose',
    '--output-format',
    'stream-json',
    '--json-schema',
    JSON.stringify(req.outputSchema),
    '--permission-prompts',
    'none',
  ];

  if (!req.disableTools) {
    args.push('--add-dir', req.runContextDir);
  }

  if (req.disableTools) {
    args.push(
      '--permission-mode',
      'plan',
      '--tools',
      '',
      '--disallowedTools',
      ALL_DISABLED_TOOLS,
    );
  } else if (req.readOnly) {
    args.push(
      '--permission-mode',
      'plan',
      '--tools',
      'Read,Grep,Glob',
      '--disallowedTools',
      READONLY_DISALLOWED_TOOLS,
    );
  } else {
    args.push(
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      EDIT_ALLOWED_TOOLS,
      '--disallowedTools',
      EDIT_DISALLOWED_TOOLS,
    );
  }

  if (req.resumeExternalSessionId?.trim()) {
    args.push('--resume', req.resumeExternalSessionId.trim());
  }

  if (req.model?.trim()) {
    args.push('--model', req.model.trim());
  }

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

export function createClaudeCliRuntime(options: ClaudeCliAdapterOptions = {}): AgentRuntimePlugin {
  const binary = options.binary?.trim() || 'claude';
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
    id: 'claude-cli',
    displayName: { en: 'Claude Code CLI', 'zh-CN': 'Claude Code 命令行' },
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
      const baseEnv = options.baseEnv ?? process.env;
      const guard = installReadOnlyGitHooksGuard(req.gitHooksDir, req.cwd, baseEnv);
      const childEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        ...guard.envOverrides,
      };
      const args = buildClaudeCliArgs(req);

      return new Promise<StageExecutionResult<T>>((resolvePromise, rejectPromise) => {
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
        let structured: T | null = null;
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
          finishError(new ValidationError(`Claude CLI stage '${req.stage}' aborted`));
        };

        if (req.abortSignal.aborted) {
          onAbort();
          return;
        }
        req.abortSignal.addEventListener('abort', onAbort, { once: true });

        const parseStreamJsonLine = (rawLine: string) => {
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

          if (typeof obj.session_id === 'string' && obj.session_id.trim()) {
            externalSessionId = obj.session_id.trim();
          }

          const evType = typeof obj.type === 'string' ? obj.type : '';
          if (evType === 'assistant' && obj.message && typeof obj.message === 'object') {
            const msg = obj.message as Record<string, unknown>;
            if (Array.isArray(msg.content)) {
              for (const block of msg.content) {
                if (!block || typeof block !== 'object') continue;
                const b = block as Record<string, unknown>;
                if (b.type === 'text' && typeof b.text === 'string') {
                  rawLastMessage = b.text;
                  req.onStreamEvent?.({
                    kind: 'text_delta',
                    text: b.text,
                    timestamp: nowIso(),
                  });
                } else if (b.type === 'tool_use' && typeof b.name === 'string') {
                  req.onStreamEvent?.({
                    kind: 'tool_call',
                    toolName: b.name,
                    timestamp: nowIso(),
                  });
                  // Capture Claude `--json-schema` StructuredOutput tool input if emitted
                  if (b.name === 'StructuredOutput' && b.input && typeof b.input === 'object') {
                    structured = b.input as T;
                  }
                }
              }
            }
          } else if (evType === 'result') {
            if (obj.structured_output && typeof obj.structured_output === 'object') {
              structured = obj.structured_output as T;
            }
            if (typeof obj.result === 'string' && obj.result.trim()) {
              rawLastMessage = obj.result.trim();
              if (!structured) {
                const parsedObj = tryParseJsonObject(rawLastMessage);
                if (parsedObj) structured = parsedObj as T;
              }
            }
            if (obj.usage && typeof obj.usage === 'object') {
              const u = obj.usage as Record<string, unknown>;
              const inTok = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
              const outTok = Number(u.output_tokens ?? u.completion_tokens ?? 0);
              const cacheRead = Number(u.cache_read_input_tokens ?? u.cached_tokens ?? 0);
              const cacheCreate = Number(u.cache_creation_input_tokens ?? 0);
              if (Number.isFinite(inTok) && Number.isFinite(outTok)) {
                promptTokens = Math.max(0, Math.round(inTok));
                completionTokens = Math.max(0, Math.round(outTok));
                cachedTokens = Math.max(
                  0,
                  Math.round(
                    (Number.isFinite(cacheRead) ? cacheRead : 0) +
                      (Number.isFinite(cacheCreate) ? cacheCreate : 0),
                  ),
                );
                hasExactUsage = promptTokens > 0 || completionTokens > 0;
              }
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
            parseStreamJsonLine(line);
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
            parseStreamJsonLine(stdoutCarry);
            stdoutCarry = '';
          }

          if (code !== 0 && !structured) {
            finishError(
              new ValidationError(
                `Claude CLI exited with code ${code ?? 'null'}: ${(stderrBuf || rawLastMessage || 'unknown error').slice(0, 400)}`,
              ),
            );
            return;
          }

          if (!structured && rawLastMessage) {
            const parsedObj = tryParseJsonObject(rawLastMessage);
            if (parsedObj) structured = parsedObj as T;
          }

          const estimated = !hasExactUsage;
          if (estimated) {
            promptTokens = Math.max(1, Math.ceil(req.missionPrompt.length / 4));
            completionTokens = Math.max(1, Math.ceil(rawLastMessage.length / 4));
          }

          settled = true;
          resolvePromise({
            externalSessionId: externalSessionId || `claude_${randomUUID()}`,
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
          // stdin may already be closed by fast mock processes
        }
      });
    },
  };
}
