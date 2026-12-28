/**
 * Built-in `AgentRuntimePlugin` adapter for Orca Desktop / CLI (`orca ... --json`).
 *
 * Designed for unattended full-access execution + desktop/mobile continuity:
 * - Launches isolated Git worktrees via `orca worktree create --surface chat` (Yolo / full-access by default in Orca).
 * - Resumes active sessions via `orca agent send` + `orca agent wait` + `orca agent read`.
 * - Syncs external desktop/mobile Orca sessions back into NavMark via `orca agent list` + `orca worktree list`.
 */

import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { ValidationError } from '../../domain/errors.js';
import { readInstallation, type InstallationOrcaConfig } from '../../domain/installation.js';
import {
  captureWorkspaceRunmark,
  detectReadOnlyWorkspaceMutation,
} from '../../domain/workspaceRunmark.js';
import type {
  AgentRuntimePlugin,
  PipelineStageRole,
  RuntimeContext,
  RuntimeSyncContext,
  StageExecutionRequest,
  StageExecutionResult,
} from '../../shared/pluginSdk.js';
import { tryParseJsonObject } from '../schemas.js';

export interface OrcaExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type OrcaExecFn = (
  binary: string,
  args: readonly string[],
  opts: { cwd?: string; timeoutMs: number; abortSignal?: AbortSignal },
) => Promise<OrcaExecResult>;

export interface OrcaAdapterOptions extends InstallationOrcaConfig {
  execImpl?: OrcaExecFn;
  pollIntervalMs?: number;
  waitChunkSeconds?: number;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
  /** Enable periodic external session sync (`orca agent list`). Defaults to true when Orca is configured. */
  enableExternalSync?: boolean;
}

interface OrcaEnvelope<T = Record<string, unknown>> {
  ok?: boolean;
  result?: T;
  error?: { code?: string; message?: string } | string;
}

interface OrcaStatusResult {
  app?: { running?: boolean; pid?: number; desktopWindowStatus?: string };
  runtime?: { reachable?: boolean; state?: string; appVersion?: string; connectionState?: string };
  graph?: { state?: string };
}

interface OrcaInstalledResult {
  agents?: Array<{ id?: string; name?: string; default?: boolean }>;
}

interface OrcaRepoListResult {
  repos?: Array<{ id?: string; path?: string; displayName?: string; kind?: string }>;
}

interface OrcaWorktreeRecord {
  id?: string;
  repoId?: string;
  path?: string;
  branch?: string;
  baseRef?: string;
  displayName?: string;
  isMainWorktree?: boolean;
  git?: { path?: string; branch?: string };
}

interface OrcaWorktreeListResult {
  worktrees?: OrcaWorktreeRecord[];
}

interface OrcaWorktreeCreateResult {
  worktree?: OrcaWorktreeRecord;
  launch?: {
    outcome?: { kind?: string; sessionId?: string; handle?: string; tabId?: string };
    worktreeId?: string;
    prompt?: { delivery?: string; outcome?: string; messageId?: string };
  };
}

interface OrcaAgentLaunchResult {
  outcome?: { kind?: string; sessionId?: string; handle?: string; tabId?: string };
  worktreeId?: string;
  launch?: {
    outcome?: { kind?: string; sessionId?: string; handle?: string; tabId?: string };
  };
}

interface OrcaAgentPlace {
  orcaSessionId?: string;
  kind?: string;
  agent?: string;
  state?: string;
  worktreeId?: string;
  workspace?: string;
  repo?: string;
  title?: string;
  lastAssistantMessage?: string;
  updatedAt?: number;
  paneKey?: string;
  terminalHandle?: string;
}

interface OrcaAgentShowResult {
  orcaSessionId?: string;
  kind?: string;
  places?: OrcaAgentPlace[];
}

interface OrcaAgentListResult {
  agents?: OrcaAgentPlace[];
}

interface OrcaReadEntry {
  kind?: string;
  role?: string;
  text?: string;
}

interface OrcaAgentReadResult {
  orcaSessionId?: string;
  kind?: string;
  agent?: string;
  state?: string;
  entries?: OrcaReadEntry[];
}

interface OrcaAgentSendResult {
  status?: string;
  receipt?: { requestId?: string; orcaSessionId?: string };
  mutation?: { requestId?: string };
}

interface OrcaAgentWaitResult {
  requestId?: string;
  orcaSessionId?: string;
  status?: string;
  outcome?: string;
}

const DEFAULT_ORCA_BINARY = 'orca';
const PREFERRED_AGENT_ORDER = [
  'claude',
  'codex',
  'antigravity',
  'cursor',
  'opencode',
  'gemini',
  'kimi',
] as const;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_WAIT_CHUNK_SECONDS = 60;

function defaultOrcaExec(
  binary: string,
  args: readonly string[],
  opts: { cwd?: string; timeoutMs: number; abortSignal?: AbortSignal },
): Promise<OrcaExecResult> {
  return new Promise((done) => {
    const child = execFile(
      binary,
      [...args],
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        signal: opts.abortSignal,
      },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) {
          const maybeCode = (err as NodeJS.ErrnoException & { code?: number | string }).code;
          code = typeof maybeCode === 'number' ? maybeCode : 1;
        }
        done({
          code,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : err?.message ?? '',
        });
      },
    );
    child.stdin?.end();
  });
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function normalizeOrcaSessionId(rawId: string): string {
  return rawId.trim().replace(/^orca_session_id:/i, '');
}

function toOrcaSessionSelector(rawId: string): string {
  const clean = normalizeOrcaSessionId(rawId);
  return `orca_session_id:${clean}`;
}

function stripBranchRefPrefix(ref: string | null | undefined): string | null {
  if (!ref || !ref.trim()) return null;
  return ref
    .trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/origin\//, '');
}

function deriveMainRepoRoot(gitCommonDir: string | null | undefined, fallbackCwd: string): string {
  if (gitCommonDir && gitCommonDir.trim()) {
    const resolved = resolve(gitCommonDir.trim());
    if (resolved.endsWith('/.git') || resolved.endsWith('\\.git')) {
      const parent = dirname(resolved);
      if (existsSync(parent)) return parent;
    }
  }
  return resolve(fallbackCwd);
}

function sanitizeWorktreeName(itemId: string | null, projectKey: string, runId: string): string {
  const base = (itemId || projectKey || 'navmark')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = runId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(-6) || Date.now().toString(36).slice(-6);
  return `${base || 'task'}-${suffix}`;
}

function renderCompactOutputTemplate(stage: PipelineStageRole): string {
  if (stage === 'forensic') {
    return [
      '```navmark-stage-json',
      '{"hypothesis":"...","keyEvidence":["..."],"suspectFiles":["path/to/file"],"logSources":["..."],"openedRuleIds":[],"wrongRepository":{"detected":false,"suggestedProjectKey":null,"reason":""}}',
      '```',
    ].join('\n');
  }
  if (stage === 'review') {
    return [
      '```navmark-stage-json',
      '{"verdict":"pass","summary":"...","findings":[{"severity":"must_fix","file":"path/to/file","summary":"..."}],"openedRuleIds":[]}',
      '```',
    ].join('\n');
  }
  return [
    '```navmark-stage-json',
    '{"summary":"...","rootCauseMechanism":"...","touchedFiles":["path/to/file"],"openedRuleIds":[],"detours":[],"wrongRepository":{"detected":false,"suggestedProjectKey":null,"reason":""}}',
    '```',
  ].join('\n');
}

export function extractOrcaStageStructuredOutput(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const fencedRe = /```(?:navmark-stage-json|json)\s*\n([\s\S]*?)```/gi;
  let lastMatch: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = fencedRe.exec(trimmed)) !== null) {
    if (m[1]?.trim()) lastMatch = m[1].trim();
  }
  if (lastMatch) {
    const parsed = tryParseJsonObject(lastMatch);
    if (parsed) return parsed;
  }
  return tryParseJsonObject(trimmed);
}

function parseOrcaEnvelope<T>(res: OrcaExecResult, commandLabel: string): T {
  const raw = res.stdout.trim();
  let parsed: OrcaEnvelope<T> | null = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw) as OrcaEnvelope<T>;
    } catch {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          parsed = JSON.parse(raw.slice(start, end + 1)) as OrcaEnvelope<T>;
        } catch {
          parsed = null;
        }
      }
    }
  }
  if (parsed && parsed.ok === true && parsed.result !== undefined) {
    return parsed.result;
  }
  const errDetail =
    (typeof parsed?.error === 'string'
      ? parsed.error
      : parsed?.error?.message) ||
    res.stderr.trim() ||
    raw.slice(0, 240) ||
    `exit code ${res.code}`;
  throw new ValidationError(`orca ${commandLabel} failed: ${errDetail}`);
}

function isOrcaActiveState(state: string | null | undefined): boolean {
  const norm = (state ?? '').trim().toLowerCase();
  return (
    norm === 'working' ||
    norm === 'running' ||
    norm === 'queued' ||
    norm === 'starting' ||
    norm === 'thinking' ||
    norm === 'busy'
  );
}

function mapOrcaSessionStatus(state: string | null | undefined): string {
  const norm = (state ?? '').trim().toLowerCase();
  if (isOrcaActiveState(norm)) return 'running';
  if (norm === 'waiting' || norm === 'needs_input' || norm === 'needs-input' || norm === 'awaiting_permission') {
    return 'waiting_input';
  }
  if (norm === 'error' || norm === 'failed') return 'failed';
  if (norm === 'done' || norm === 'completed' || norm === 'idle') return 'idle';
  return 'idle';
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isBaseBranchError(message: string): boolean {
  return /base[-_ ]?branch|unknown revision|not a valid object name|invalid ref|branch .* not found/i.test(
    message,
  );
}

function isModelOrEffortError(message: string): boolean {
  return /\b(?:model|effort)\b.*(?:invalid|unknown|unsupported|not found|requires)|unsupported\s+(?:model|effort)/i.test(
    message,
  );
}

function resolveRuntimeSettings(options: OrcaAdapterOptions): Required<
  Pick<
    OrcaAdapterOptions,
    'binary' | 'defaultAgent' | 'defaultModel' | 'defaultEffort' | 'reviewAgent' | 'reviewModel' | 'reviewEffort' | 'surface'
  >
> {
  const env = options.env ?? process.env;
  let installedCfg: InstallationOrcaConfig | undefined;
  try {
    installedCfg = readInstallation().config?.orca;
  } catch {
    installedCfg = undefined;
  }

  const pick = (explicit?: string, envKey?: string, cfgVal?: string, fallback = ''): string => {
    const v = explicit?.trim() || (envKey ? env[envKey]?.trim() : '') || cfgVal?.trim() || fallback;
    return v;
  };

  const surfaceRaw =
    options.surface ??
    (env.NAVMARK_ORCA_SURFACE === 'terminal' || env.NAVMARK_ORCA_SURFACE === 'chat'
      ? env.NAVMARK_ORCA_SURFACE
      : undefined) ??
    installedCfg?.surface ??
    'chat';

  return {
    binary: pick(options.binary, 'NAVMARK_ORCA_BIN', installedCfg?.binary, DEFAULT_ORCA_BINARY),
    defaultAgent: pick(
      options.defaultAgent,
      'NAVMARK_ORCA_AGENT',
      installedCfg?.defaultAgent,
      '',
    ),
    defaultModel: pick(
      options.defaultModel,
      'NAVMARK_ORCA_MODEL',
      installedCfg?.defaultModel,
      '',
    ),
    defaultEffort: pick(
      options.defaultEffort,
      'NAVMARK_ORCA_EFFORT',
      installedCfg?.defaultEffort,
      '',
    ),
    reviewAgent: pick(
      options.reviewAgent,
      'NAVMARK_ORCA_REVIEW_AGENT',
      installedCfg?.reviewAgent,
      '',
    ),
    reviewModel: pick(
      options.reviewModel,
      'NAVMARK_ORCA_REVIEW_MODEL',
      installedCfg?.reviewModel,
      '',
    ),
    reviewEffort: pick(
      options.reviewEffort,
      'NAVMARK_ORCA_REVIEW_EFFORT',
      installedCfg?.reviewEffort,
      '',
    ),
    surface: surfaceRaw,
  };
}

function pickInstalledOrcaAgent(
  installed: ReadonlyArray<{ id?: string; default?: boolean }>,
  opts: { preferDifferentFrom?: string; preferReviewOrder?: boolean } = {},
): string | null {
  const valid = installed
    .map((a) => ({ id: a.id?.trim() ?? '', isDefault: a.default === true }))
    .filter((a) => a.id.length > 0);
  if (valid.length === 0) return null;

  const nonTeam = valid.filter((a) => a.id !== 'claude-agent-teams');
  const pool = nonTeam.length > 0 ? nonTeam : valid;

  const exclude = opts.preferDifferentFrom?.trim().toLowerCase();
  const candidates = exclude
    ? pool.filter((a) => a.id.toLowerCase() !== exclude)
    : pool;
  const searchPool = candidates.length > 0 ? candidates : pool;

  if (!opts.preferReviewOrder) {
    const markedDefault = searchPool.find((a) => a.isDefault);
    if (markedDefault) return markedDefault.id;
  }

  for (const preferred of PREFERRED_AGENT_ORDER) {
    const match = searchPool.find((a) => a.id.toLowerCase() === preferred);
    if (match) return match.id;
  }
  return searchPool[0]?.id ?? null;
}

export function buildOrcaWorktreeCreateArgs(params: {
  repoPath: string;
  name: string;
  agent: string;
  surface: 'chat' | 'terminal';
  prompt: string;
  model?: string;
  effort?: string;
  baseBranch?: string | null;
}): string[] {
  const args = [
    'worktree',
    'create',
    '--repo',
    `path:${params.repoPath}`,
    '--name',
    params.name,
    '--agent',
    params.agent,
    '--surface',
    params.surface,
    '--prompt',
    params.prompt,
    '--no-parent',
  ];
  if (params.model?.trim()) {
    args.push('--model', params.model.trim());
    if (params.effort?.trim()) {
      args.push('--effort', params.effort.trim());
    }
  }
  if (params.baseBranch?.trim()) {
    args.push('--base-branch', params.baseBranch.trim());
  }
  args.push('--json');
  return args;
}

export function buildOrcaAgentLaunchArgs(params: {
  worktreePath: string;
  agent: string;
  surface: 'chat' | 'terminal';
  prompt: string;
  model?: string;
  effort?: string;
}): string[] {
  const args = [
    'agent',
    'launch',
    '--worktree',
    `path:${params.worktreePath}`,
    '--agent',
    params.agent,
    '--surface',
    params.surface,
    '--prompt',
    params.prompt,
  ];
  if (params.model?.trim()) {
    args.push('--model', params.model.trim());
    if (params.effort?.trim()) {
      args.push('--effort', params.effort.trim());
    }
  }
  args.push('--json');
  return args;
}

export function createOrcaRuntime(options: OrcaAdapterOptions = {}): AgentRuntimePlugin {
  const execFn: OrcaExecFn = options.execImpl ?? defaultOrcaExec;
  const pollIntervalMs = Math.max(20, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const waitChunkSeconds = Math.min(600, Math.max(5, options.waitChunkSeconds ?? DEFAULT_WAIT_CHUNK_SECONDS));
  const nowMs = options.nowMs ?? Date.now;
  const externalSyncEnabled = options.enableExternalSync ?? false;

  async function runJson<T>(
    binary: string,
    args: readonly string[],
    label: string,
    opts: { cwd?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {},
  ): Promise<T> {
    const res = await execFn(binary, args, {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? 25_000,
      abortSignal: opts.abortSignal,
    });
    return parseOrcaEnvelope<T>(res, label);
  }

  async function ensureRepoRegistered(
    binary: string,
    repoPath: string,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    const targetCanon = canonicalPath(repoPath);
    try {
      const list = await runJson<OrcaRepoListResult>(binary, ['repo', 'list', '--json'], 'repo list', {
        timeoutMs: 12_000,
        abortSignal,
      });
      const existing = (list.repos ?? []).find(
        (r) => typeof r.path === 'string' && canonicalPath(r.path) === targetCanon,
      );
      if (existing?.path) return existing.path;
    } catch {
      // fall through and attempt repo add
    }

    await runJson(binary, ['repo', 'add', '--path', repoPath, '--json'], 'repo add', {
      timeoutMs: 20_000,
      abortSignal,
    });
    return repoPath;
  }

  async function readLatestAssistantReply(
    binary: string,
    sessionId: string,
    abortSignal?: AbortSignal,
  ): Promise<{ state: string; lastAssistantMessage: string; assistantCount: number }> {
    const readRes = await runJson<OrcaAgentReadResult>(
      binary,
      ['agent', 'read', toOrcaSessionSelector(sessionId), '--limit', '40', '--json'],
      'agent read',
      { timeoutMs: 15_000, abortSignal },
    );
    const entries = readRes.entries ?? [];
    const assistants = entries.filter(
      (e) => e.role === 'assistant' && typeof e.text === 'string' && e.text.trim().length > 0,
    );
    const last = assistants[assistants.length - 1]?.text?.trim() ?? '';
    return {
      state: readRes.state ?? '',
      lastAssistantMessage: last,
      assistantCount: assistants.length,
    };
  }

  async function pollSessionUntilSettled(params: {
    binary: string;
    sessionId: string;
    previousAssistantCount: number;
    previousReply: string;
    abortSignal: AbortSignal;
    onStatus?: (state: string) => void;
  }): Promise<{ lastAssistantMessage: string; finalState: string }> {
    const startedAt = nowMs();
    const startGraceMs = Math.min(12_000, Math.max(pollIntervalMs * 4, 40));
    let seenActive = false;

    while (true) {
      if (params.abortSignal.aborted) {
        throw new Error(`Orca session ${params.sessionId} aborted`);
      }

      let showState = '';
      let showLastReply = '';
      try {
        const showRes = await runJson<OrcaAgentShowResult>(
          params.binary,
          ['agent', 'show', toOrcaSessionSelector(params.sessionId), '--json'],
          'agent show',
          { timeoutMs: 12_000, abortSignal: params.abortSignal },
        );
        const place = showRes.places?.[0];
        showState = place?.state ?? '';
        showLastReply = place?.lastAssistantMessage?.trim() ?? '';
      } catch {
        // fallback directly to agent read
      }

      const readSnap = await readLatestAssistantReply(
        params.binary,
        params.sessionId,
        params.abortSignal,
      ).catch(() => ({
        state: showState,
        lastAssistantMessage: showLastReply,
        assistantCount: showLastReply ? params.previousAssistantCount + 1 : params.previousAssistantCount,
      }));

      const effectiveState = readSnap.state || showState || 'unknown';
      const reply = readSnap.lastAssistantMessage || showLastReply;
      params.onStatus?.(effectiveState);

      if (isOrcaActiveState(effectiveState)) {
        seenActive = true;
      } else {
        const hasFreshReply =
          readSnap.assistantCount > params.previousAssistantCount ||
          (Boolean(reply) && reply !== params.previousReply);
        const pastGrace = nowMs() - startedAt >= startGraceMs;
        const isTerminalErr = effectiveState === 'failed' || effectiveState === 'error';
        if (seenActive || hasFreshReply || isTerminalErr || pastGrace) {
          return { lastAssistantMessage: reply, finalState: effectiveState };
        }
      }

      await sleepAbortable(pollIntervalMs, params.abortSignal);
    }
  }

  return {
    id: 'orca',
    displayName: { en: 'Orca IDE (Full Access)', 'zh-CN': 'Orca 桌面端（完全访问）' },
    capabilities: {
      structuredOutput: 'history_schema_validated',
      supportsResume: true,
      enforcesReadOnlySandbox: false,
      managesOwnWorktree: true,
      openDesktopApp: true,
      archiveQuotaRelease: false,
      subSessionRoles: true,
      externalSessionSync: externalSyncEnabled,
    },

    async probeStatus(ctx: RuntimeContext) {
      const cfg = resolveRuntimeSettings(options);
      try {
        const status = await runJson<OrcaStatusResult>(cfg.binary, ['status', '--json'], 'status', {
          timeoutMs: 8_000,
          abortSignal: ctx.abortSignal,
        });
        const reachable = Boolean(status.runtime?.reachable);
        let agentSummary = '';
        if (reachable) {
          try {
            const installed = await runJson<OrcaInstalledResult>(
              cfg.binary,
              ['agent', 'installed', '--json'],
              'agent installed',
              { timeoutMs: 8_000, abortSignal: ctx.abortSignal },
            );
            const ids = (installed.agents ?? []).map((a) => a.id).filter(Boolean);
            if (ids.length > 0) agentSummary = ` · agents: ${ids.join(', ')}`;
          } catch {
            // ignore optional installed list failure
          }
        }
        const ver = status.runtime?.appVersion ? `v${status.runtime.appVersion}` : 'running';
        return {
          installed: true,
          reachable,
          details: reachable
            ? `Orca ${ver} (${status.graph?.state ?? 'ready'})${agentSummary}`
            : 'Orca CLI installed, but desktop/runtime is not running (run `orca open`)',
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const missing = /ENOENT|not found/i.test(msg);
        return {
          installed: !missing,
          reachable: false,
          details: missing ? `Orca CLI ('${cfg.binary}') not found on PATH` : msg,
        };
      }
    },

    async executeStage<T = unknown>(
      req: StageExecutionRequest,
      _ctx: RuntimeContext,
    ): Promise<StageExecutionResult<T>> {
      const cfg = resolveRuntimeSettings(options);
      const isReviewStage = req.stage === 'review';
      const effectiveReadOnly = req.readOnly || isReviewStage;

      if (req.disableTools) {
        throw new ValidationError(
          'Orca runtime runs in full-access mode and cannot enforce `disableTools: true`; use a sandboxed CLI runtime such as `claude-cli`.',
        );
      }

      const buildEffectiveMode = (): NonNullable<StageExecutionResult<T>['effectiveMode']> =>
        effectiveReadOnly
          ? {
              requested: 'read-only',
              actual: 'full-access',
              lowered: false,
              warning:
                'Orca CLI runs in full-access mode without a read-only sandbox; read-only compliance was verified via workspace runmark.',
            }
          : {
              requested: 'full-access',
              actual: 'full-access',
              lowered: false,
            };

      const assertReadOnlyWorkspaceUnchanged = (
        workspacePath: string | null,
        preRunmark: ReturnType<typeof captureWorkspaceRunmark> | null,
      ): void => {
        if (!effectiveReadOnly || !workspacePath || !preRunmark) return;
        const postRunmark = captureWorkspaceRunmark(workspacePath);
        const mutation = detectReadOnlyWorkspaceMutation(preRunmark, postRunmark);
        if (mutation.violated) {
          throw new ValidationError(
            `Orca read-only stage '${req.stage}' mutated workspace (${mutation.summary})`,
          );
        }
      };

      const stagePrompt = [
        req.missionPrompt,
        '',
        effectiveReadOnly
          ? '【严格只读约束 / STRICT READ-ONLY】禁止修改、新建或删除任何文件，禁止执行会改动工作区或 Git 状态（add/commit/checkout/reset/clean/stash/push）的命令；宿主会在评审结束后校验工作区指纹，任何写入都将导致本次只读阶段直接阻断并使验证失效。'
          : '【本地约束】本地修改与验证后不要 git push，不要发送外部消息。',
        '',
        '【结构化结尾】完成后在回复末尾附一个 `navmark-stage-json` 代码块（字段须完整有效）：',
        renderCompactOutputTemplate(req.stage),
      ].join('\n');

      const resumeId = req.resumeExternalSessionId?.trim();
      if (resumeId) {
        const sessionId = normalizeOrcaSessionId(resumeId);
        const resumeWorkspacePath = existsSync(req.cwd) ? resolve(req.cwd) : null;
        const preReadOnlyRunmark =
          effectiveReadOnly && resumeWorkspacePath
            ? captureWorkspaceRunmark(resumeWorkspacePath)
            : null;
        const beforeSnap = await readLatestAssistantReply(
          cfg.binary,
          sessionId,
          req.abortSignal,
        ).catch(() => ({ state: '', lastAssistantMessage: '', assistantCount: 0 }));

        const sendRes = await runJson<OrcaAgentSendResult>(
          cfg.binary,
          ['agent', 'send', toOrcaSessionSelector(sessionId), stagePrompt, '--json'],
          'agent send',
          { timeoutMs: 25_000, abortSignal: req.abortSignal },
        );
        const requestId = sendRes.receipt?.requestId ?? sendRes.mutation?.requestId;

        req.onStreamEvent?.({
          kind: 'status',
          text: `Resumed Orca session ${sessionId}`,
          timestamp: new Date(nowMs()).toISOString(),
        });

        let lastAssistantMessage = '';
        if (requestId) {
          while (true) {
            if (req.abortSignal.aborted) {
              throw new Error(`Orca stage '${req.stage}' aborted`);
            }
            const waitRaw = await execFn(
              cfg.binary,
              ['agent', 'wait', requestId, '--timeout', String(waitChunkSeconds), '--json'],
              { timeoutMs: (waitChunkSeconds + 15) * 1000, abortSignal: req.abortSignal },
            );
            let waitParsed: OrcaEnvelope<OrcaAgentWaitResult> | null = null;
            try {
              waitParsed = JSON.parse(waitRaw.stdout.trim()) as OrcaEnvelope<OrcaAgentWaitResult>;
            } catch {
              waitParsed = null;
            }
            const waitStatus = waitParsed?.result?.status;
            if (waitStatus === 'done') {
              const snap = await readLatestAssistantReply(cfg.binary, sessionId, req.abortSignal);
              lastAssistantMessage = snap.lastAssistantMessage;
              break;
            }
            if (waitRaw.code === 2 || waitStatus === 'timed_out') {
              req.onStreamEvent?.({
                kind: 'status',
                text: `Orca session ${sessionId} still running...`,
                timestamp: new Date(nowMs()).toISOString(),
              });
              continue;
            }
            const fallbackSnap = await pollSessionUntilSettled({
              binary: cfg.binary,
              sessionId,
              previousAssistantCount: beforeSnap.assistantCount,
              previousReply: beforeSnap.lastAssistantMessage,
              abortSignal: req.abortSignal,
            });
            lastAssistantMessage = fallbackSnap.lastAssistantMessage;
            break;
          }
        } else {
          const settled = await pollSessionUntilSettled({
            binary: cfg.binary,
            sessionId,
            previousAssistantCount: beforeSnap.assistantCount,
            previousReply: beforeSnap.lastAssistantMessage,
            abortSignal: req.abortSignal,
          });
          lastAssistantMessage = settled.lastAssistantMessage;
        }

        assertReadOnlyWorkspaceUnchanged(resumeWorkspacePath, preReadOnlyRunmark);

        const structured = extractOrcaStageStructuredOutput(lastAssistantMessage) as T | null;
        return {
          externalSessionId: sessionId,
          structured,
          rawLastMessage: lastAssistantMessage,
          usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimated: true },
          effectiveMode: buildEffectiveMode(),
        };
      }

      // Fresh stage launch
      let agent = isReviewStage ? cfg.reviewAgent : cfg.defaultAgent;
      if (!agent) {
        const installedRes = await runJson<OrcaInstalledResult>(
          cfg.binary,
          ['agent', 'installed', '--json'],
          'agent installed',
          { timeoutMs: 10_000, abortSignal: req.abortSignal },
        );
        const installed = installedRes.agents ?? [];
        const primaryDefault =
          cfg.defaultAgent || pickInstalledOrcaAgent(installed) || undefined;
        agent =
          pickInstalledOrcaAgent(installed, {
            ...(isReviewStage
              ? { preferDifferentFrom: primaryDefault, preferReviewOrder: true }
              : {}),
          }) ?? '';
        if (!agent) {
          throw new ValidationError(
            'No installed agent detected in Orca. Enable and sign in to at least one agent in Orca Settings → Agents.',
          );
        }
      }
      let model = req.model?.trim() || (isReviewStage ? cfg.reviewModel : cfg.defaultModel);
      let effort = req.effort?.trim() || (isReviewStage ? cfg.reviewEffort : cfg.defaultEffort);

      const mainRepoPath = deriveMainRepoRoot(req.gitCommonDir, req.cwd);
      const registeredRepoPath = await ensureRepoRegistered(
        cfg.binary,
        mainRepoPath,
        req.abortSignal,
      );

      let sessionId = '';
      let worktreePathOverride: string | null | undefined = undefined;
      let effectiveBaseBranch: string | null | undefined = undefined;
      let readOnlyWorkspacePath: string | null = null;
      let preReadOnlyRunmark: ReturnType<typeof captureWorkspaceRunmark> | null = null;

      if (!effectiveReadOnly) {
        const wtName = sanitizeWorktreeName(req.itemId, req.projectKey, req.runId);
        let baseBranch: string | null = req.baseBranch?.trim() || null;

        const createWorktree = async () =>
          runJson<OrcaWorktreeCreateResult>(
            cfg.binary,
            buildOrcaWorktreeCreateArgs({
              repoPath: registeredRepoPath,
              name: wtName,
              agent,
              surface: cfg.surface,
              prompt: stagePrompt,
              model,
              effort,
              baseBranch,
            }),
            'worktree create',
            { timeoutMs: 45_000, abortSignal: req.abortSignal },
          );

        let created: OrcaWorktreeCreateResult;
        try {
          created = await createWorktree();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (baseBranch && isBaseBranchError(msg)) {
            baseBranch = null;
            created = await createWorktree();
          } else if (isModelOrEffortError(msg)) {
            if (effort) {
              effort = '';
              try {
                created = await createWorktree();
              } catch {
                model = '';
                created = await createWorktree();
              }
            } else if (model) {
              model = '';
              created = await createWorktree();
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }

        sessionId = normalizeOrcaSessionId(created.launch?.outcome?.sessionId ?? '');
        if (!sessionId) {
          throw new ValidationError('Orca worktree create did not return a launch sessionId');
        }
        worktreePathOverride = created.worktree?.path ?? created.worktree?.git?.path ?? null;
        effectiveBaseBranch = baseBranch ?? stripBranchRefPrefix(created.worktree?.baseRef);
      } else {
        // Read-only forensic / review stage attaches directly to the existing workspace (no extra worktree).
        const targetWorktreePath = existsSync(req.cwd) ? resolve(req.cwd) : registeredRepoPath;
        if (existsSync(targetWorktreePath)) {
          readOnlyWorkspacePath = targetWorktreePath;
          preReadOnlyRunmark = captureWorkspaceRunmark(targetWorktreePath);
        }
        const launchInWorkspace = async () =>
          runJson<OrcaAgentLaunchResult>(
            cfg.binary,
            buildOrcaAgentLaunchArgs({
              worktreePath: targetWorktreePath,
              agent,
              surface: cfg.surface,
              prompt: stagePrompt,
              model,
              effort,
            }),
            'agent launch',
            { timeoutMs: 30_000, abortSignal: req.abortSignal },
          );

        let launched: OrcaAgentLaunchResult;
        try {
          launched = await launchInWorkspace();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!isReviewStage && isModelOrEffortError(msg)) {
            effort = '';
            try {
              launched = await launchInWorkspace();
            } catch {
              model = '';
              launched = await launchInWorkspace();
            }
          } else {
            throw err;
          }
        }

        sessionId = normalizeOrcaSessionId(
          launched.outcome?.sessionId ?? launched.launch?.outcome?.sessionId ?? '',
        );
        if (!sessionId) {
          throw new ValidationError('Orca agent launch did not return a sessionId');
        }
      }

      // Best-effort tab rename so desktop & mobile show the NavMark item ID clearly
      const tabTitle = `${req.itemId ?? req.projectKey} [${req.stage}]`.slice(0, 80);
      await execFn(
        cfg.binary,
        ['chat', 'rename', '--session', sessionId, '--name', tabTitle, '--json'],
        { timeoutMs: 8_000, abortSignal: req.abortSignal },
      ).catch(() => {});

      req.onStreamEvent?.({
        kind: 'status',
        text: `Started Orca session ${sessionId} (${agent})`,
        timestamp: new Date(nowMs()).toISOString(),
      });

      const settled = await pollSessionUntilSettled({
        binary: cfg.binary,
        sessionId,
        previousAssistantCount: 0,
        previousReply: '',
        abortSignal: req.abortSignal,
        onStatus: (state) => {
          req.onStreamEvent?.({
            kind: 'status',
            text: `Orca session ${sessionId} state=${state}`,
            timestamp: new Date(nowMs()).toISOString(),
          });
        },
      });

      assertReadOnlyWorkspaceUnchanged(readOnlyWorkspacePath, preReadOnlyRunmark);

      const structured = extractOrcaStageStructuredOutput(settled.lastAssistantMessage) as T | null;

      return {
        externalSessionId: sessionId,
        structured,
        rawLastMessage: settled.lastAssistantMessage,
        usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimated: true },
        effectiveMode: buildEffectiveMode(),
        ...(worktreePathOverride !== undefined ? { worktreePathOverride } : {}),
        ...(effectiveBaseBranch !== undefined ? { effectiveBaseBranch } : {}),
      };
    },

    async sendMessage(sessionId: string, text: string, ctx: RuntimeContext) {
      const cfg = resolveRuntimeSettings(options);
      await runJson<OrcaAgentSendResult>(
        cfg.binary,
        ['agent', 'send', toOrcaSessionSelector(sessionId), text, '--json'],
        'agent send',
        { timeoutMs: 20_000, abortSignal: ctx.abortSignal },
      );
    },

    async stopSession(sessionId: string, ctx: RuntimeContext) {
      const cfg = resolveRuntimeSettings(options);
      try {
        const show = await runJson<OrcaAgentShowResult>(
          cfg.binary,
          ['agent', 'show', toOrcaSessionSelector(sessionId), '--json'],
          'agent show',
          { timeoutMs: 10_000, abortSignal: ctx.abortSignal },
        );
        const handle = show.places?.[0]?.terminalHandle;
        if (handle) {
          await execFn(cfg.binary, ['terminal', 'close', '--terminal', handle, '--json'], {
            timeoutMs: 10_000,
            abortSignal: ctx.abortSignal,
          });
        }
      } catch {
        // Structured chats without an explicit terminal handle cannot be force-closed via terminal close.
      }
    },

    async openDesktopApp(opts: { cwd?: string; sessionId?: string }, ctx: RuntimeContext) {
      const cfg = resolveRuntimeSettings(options);
      try {
        await execFn(cfg.binary, ['open', '--json'], {
          timeoutMs: 10_000,
          abortSignal: ctx.abortSignal,
        });
        if (opts.cwd?.trim()) {
          await execFn(
            cfg.binary,
            ['worktree', 'activate', '--worktree', `path:${resolve(opts.cwd)}`, '--json'],
            { timeoutMs: 8_000, abortSignal: ctx.abortSignal },
          ).catch(() => {});
        }
        return true;
      } catch {
        return false;
      }
    },

    ...(externalSyncEnabled
      ? {
          async syncExternalSessions(ctx: RuntimeSyncContext) {
      const cfg = resolveRuntimeSettings(options);
      const warnings: string[] = [];
      let seen = 0;
      let updated = 0;

      let agentsList: OrcaAgentPlace[] = [];
      try {
        const res = await runJson<OrcaAgentListResult>(
          cfg.binary,
          ['agent', 'list', '--json'],
          'agent list',
          { timeoutMs: 12_000, abortSignal: ctx.abortSignal },
        );
        agentsList = res.agents ?? [];
      } catch (err) {
        warnings.push(
          `orca agent list failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { seen: 0, updated: 0, warnings };
      }

      const worktreeById = new Map<string, OrcaWorktreeRecord>();
      try {
        const wtRes = await runJson<OrcaWorktreeListResult>(
          cfg.binary,
          ['worktree', 'list', '--json'],
          'worktree list',
          { timeoutMs: 12_000, abortSignal: ctx.abortSignal },
        );
        for (const wt of wtRes.worktrees ?? []) {
          if (wt.id) worktreeById.set(wt.id, wt);
        }
      } catch {
        // continue with worktreeId path suffix fallback
      }

      for (const a of agentsList) {
        const sid = a.orcaSessionId ? normalizeOrcaSessionId(a.orcaSessionId) : '';
        if (!sid) continue;
        seen += 1;

        const wt = a.worktreeId ? worktreeById.get(a.worktreeId) : undefined;
        let wtPath = wt?.path ?? wt?.git?.path ?? null;
        if (!wtPath && a.worktreeId && a.worktreeId.includes('::')) {
          wtPath = a.worktreeId.split('::').slice(1).join('::') || null;
        }
        if (!wtPath) continue;

        const status = mapOrcaSessionStatus(a.state);
        const settled = status === 'idle' || status === 'failed';
        const branch = stripBranchRefPrefix(wt?.branch ?? wt?.git?.branch);
        const updatedIso =
          typeof a.updatedAt === 'number' && Number.isFinite(a.updatedAt)
            ? new Date(a.updatedAt).toISOString()
            : null;

        ctx.upsertExternalSession({
          sessionId: sid,
          origin: 'external',
          cwd: wtPath,
          worktreePath: wt?.isMainWorktree ? null : wtPath,
          branch,
          title: a.title?.trim() || a.workspace?.trim() || `Orca (${a.agent ?? 'agent'})`,
          status,
          provider: a.agent ?? null,
          settled,
          lastAssistantMessage: a.lastAssistantMessage?.slice(0, 4_000) ?? null,
          externalUpdatedAt: updatedIso,
          metadata: {
            orcaKind: a.kind ?? 'chat',
            orcaWorktreeId: a.worktreeId ?? null,
            orcaWorkspace: a.workspace ?? null,
          },
        });
        updated += 1;
      }

      return { seen, updated, warnings };
          },
        }
      : {}),
  };
}
