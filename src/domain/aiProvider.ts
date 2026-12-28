/**
 * Optional OpenAI-compatible remote Brain LLM client with bounded read-only tool loop,
 * dual-ledger telemetry (`navmark_brain` / `agent_runtime` / `plugin`), and daily circuit breaker.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';

import type { LlmResponse, LlmTransport, LlmUsage } from '../indexer/summarize.js';
import { findAiPreset, inferAiPresetId } from '../shared/aiPresets.js';
import { AppError, ValidationError } from './errors.js';
import { isManagedAiTokenPath, type InstallationAi } from './installation.js';
import { redactText } from './projectKey.js';

export type AiUsageSource = 'navmark_brain' | 'agent_runtime' | 'plugin';
export type AiUsageStatus = 'ok' | 'failed' | 'timeout' | 'circuit_broken';

export interface AiTelemetryRecord {
  source: AiUsageSource;
  feature: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimated: boolean;
  latencyMs: number;
  status: AiUsageStatus;
  errorText: string | null;
  runId: string | null;
  stepId: number | null;
  targetRef: string | null;
}

export interface AiBudgetCheck {
  allowed: boolean;
  used: number;
  limit: number;
}

export interface AiUpstreamCooldownHit {
  blocked: boolean;
  untilIso: string;
  reason: string;
}

export interface AiTelemetrySink {
  record(entry: AiTelemetryRecord): void;
  checkBudget?(feature: string, source: AiUsageSource): AiBudgetCheck;
  checkUpstreamCooldown?(baseUrl: string, model: string): AiUpstreamCooldownHit | null;
  tripUpstreamCooldown?(input: {
    baseUrl: string;
    model: string;
    untilIso: string;
    reason: string;
  }): void;
}

export interface AiTelemetryContext {
  feature?: string;
  source?: AiUsageSource;
  runId?: string | null;
  stepId?: number | null;
  targetRef?: string | null;
  bypassBudget?: boolean;
  sink?: AiTelemetrySink;
}

export class TokenBudgetExceededError extends AppError {
  readonly used: number;
  readonly limit: number;

  constructor(used: number, limit: number) {
    super(
      'token_budget_exceeded',
      `Daily NavMark Brain token budget reached (${used.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')}); background LLM calls paused until tomorrow or limit increase`,
    );
    this.name = 'TokenBudgetExceededError';
    this.used = used;
    this.limit = limit;
  }
}

export class UpstreamQuotaExceededError extends AppError {
  readonly untilIso: string;
  readonly upstreamReason: string;

  constructor(untilIso: string, reason: string) {
    super(
      'upstream_quota_exceeded',
      `Upstream LLM quota exhausted (cooling down until ${untilIso}): ${redactText(reason).slice(0, 180)}`,
    );
    this.name = 'UpstreamQuotaExceededError';
    this.untilIso = untilIso;
    this.upstreamReason = redactText(reason).slice(0, 240);
  }
}

const upstreamCooldowns = new Map<string, { untilMs: number; reason: string }>();

export function upstreamCooldownKey(baseUrl: string, model: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '').toLowerCase()}::${model.trim().toLowerCase()}`;
}

export function isUpstreamQuotaError(status: number, responseText: string): boolean {
  if (status === 402) return true;
  if (status !== 403 && status !== 429) return false;
  const lower = responseText.toLowerCase();
  return (
    lower.includes('quota_exceeded') ||
    lower.includes('daily_quota') ||
    lower.includes('daily quota') ||
    lower.includes('overage limit') ||
    lower.includes('insufficient_quota') ||
    lower.includes('quota reached') ||
    lower.includes('credit balance')
  );
}

export function computeUpstreamQuotaCooldownUntil(
  status: number,
  responseText: string,
  now = new Date(),
): string {
  const lower = responseText.toLowerCase();
  if (
    lower.includes('daily_quota') ||
    lower.includes('daily quota') ||
    lower.includes('aigw_group_daily_quota_exceeded')
  ) {
    // Cool down until next local midnight (+2 min margin)
    const nextDay = new Date(now);
    nextDay.setHours(24, 2, 0, 0);
    return nextDay.toISOString();
  }
  const minutes = status === 402 ? 120 : 30;
  return new Date(now.getTime() + minutes * 60 * 1000).toISOString();
}

export function resetUpstreamQuotaCooldownsForTest(): void {
  upstreamCooldowns.clear();
}

function readProcessUpstreamCooldown(
  baseUrl: string,
  model: string,
  nowMs = Date.now(),
): AiUpstreamCooldownHit | null {
  const key = upstreamCooldownKey(baseUrl, model);
  const hit = upstreamCooldowns.get(key);
  if (!hit) return null;
  if (hit.untilMs <= nowMs) {
    upstreamCooldowns.delete(key);
    return null;
  }
  return {
    blocked: true,
    untilIso: new Date(hit.untilMs).toISOString(),
    reason: hit.reason,
  };
}

function recordProcessUpstreamCooldown(
  baseUrl: string,
  model: string,
  untilIso: string,
  reason: string,
): void {
  const untilMs = Date.parse(untilIso);
  if (!Number.isFinite(untilMs) || untilMs <= Date.now()) return;
  upstreamCooldowns.set(upstreamCooldownKey(baseUrl, model), {
    untilMs,
    reason: redactText(reason).slice(0, 240),
  });
}

let globalTelemetrySink: AiTelemetrySink | null = null;

export function registerGlobalAiTelemetrySink(sink: AiTelemetrySink | null): void {
  globalTelemetrySink = sink;
}

export function currentAiTelemetrySink(): AiTelemetrySink | null {
  return globalTelemetrySink;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type AgentToolExecutor = (name: string, input: Record<string, unknown>) => Promise<string>;

export interface ToolAgentRequest {
  system: string;
  user: string;
  tools: AgentToolDefinition[];
  execute: AgentToolExecutor;
  maxSteps?: number;
  maxTokens?: number;
  maxToolCalls?: number;
  /** Optional custom system nudge injected when tool steps are exhausted (e.g. strict JSON output). */
  finalSystemPrompt?: string;
  /** Optional custom user prompt injected when tool steps are exhausted. */
  finalUserPrompt?: string;
}

export interface ToolAgentResult {
  text: string;
  model: string;
  toolCalls: number;
  usage?: LlmUsage;
}

export interface AiClientConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  telemetry?: AiTelemetryContext;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

interface RawUsage {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  total_tokens?: unknown;
  prompt_cache_hit_tokens?: unknown;
  prompt_tokens_details?: { cached_tokens?: unknown };
}

interface ChatResponse {
  model?: string;
  usage?: RawUsage;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 2.5));
}

function extractUsage(
  raw: RawUsage | undefined,
  getInputChars: () => string,
  getOutputChars: () => string,
): LlmUsage {
  const prompt = nonNegInt(raw?.prompt_tokens);
  const completion = nonNegInt(raw?.completion_tokens);
  const total = nonNegInt(raw?.total_tokens);
  const cached =
    nonNegInt(raw?.prompt_tokens_details?.cached_tokens) ??
    nonNegInt(raw?.prompt_cache_hit_tokens) ??
    0;
  if (prompt !== null || completion !== null || total !== null) {
    const p = prompt ?? Math.max(0, (total ?? 0) - (completion ?? 0));
    const c = completion ?? Math.max(0, (total ?? 0) - p);
    const t = total ?? p + c;
    return {
      promptTokens: p,
      completionTokens: c,
      cachedTokens: Math.min(cached, p),
      totalTokens: Math.max(t, p + c),
      estimated: false,
    };
  }
  const estPrompt = estimateTokens(getInputChars());
  const estCompletion = estimateTokens(getOutputChars());
  return {
    promptTokens: estPrompt,
    completionTokens: estCompletion,
    cachedTokens: 0,
    totalTokens: estPrompt + estCompletion,
    estimated: true,
  };
}

function serializeMessagesForEstimate(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  return messages.map((m) => (m && typeof m === 'object' ? JSON.stringify(m) : '')).join('\n');
}

function serializeOutputForEstimate(data: ChatResponse): string {
  const msg = data.choices?.[0]?.message;
  if (!msg) return '';
  return `${msg.content ?? ''}${msg.tool_calls ? JSON.stringify(msg.tool_calls) : ''}`;
}

function emitTelemetry(config: AiClientConfig, record: AiTelemetryRecord): void {
  const sink = config.telemetry?.sink ?? globalTelemetrySink;
  if (!sink) return;
  try {
    sink.record(record);
  } catch {
    // telemetry write errors must not break business flow
  }
}

interface ChatRequestCompat {
  useMaxCompletionTokens?: boolean;
  disableReasoningWithTools?: boolean;
}

function applyChatCompat(
  payload: Record<string, unknown>,
  compat?: ChatRequestCompat,
): Record<string, unknown> {
  if (!compat) return payload;
  const next: Record<string, unknown> = { ...payload };
  if (compat.useMaxCompletionTokens && 'max_tokens' in next) {
    next.max_completion_tokens = next.max_tokens;
    delete next.max_tokens;
  }
  if (
    compat.disableReasoningWithTools &&
    Array.isArray(next.tools) &&
    next.tools.length > 0 &&
    next.reasoning_effort === undefined
  ) {
    next.reasoning_effort = 'none';
  }
  return next;
}

function adaptChatRequestOn400(
  payload: Record<string, unknown>,
  responseText: string,
  compat?: ChatRequestCompat,
): Record<string, unknown> | null {
  const lower = responseText.toLowerCase();
  let changed = false;
  const next: Record<string, unknown> = { ...payload };

  if (
    'max_tokens' in next &&
    lower.includes('max_completion_tokens') &&
    (lower.includes('max_tokens') || lower.includes('unsupported_parameter'))
  ) {
    next.max_completion_tokens = next.max_tokens;
    delete next.max_tokens;
    if (compat) compat.useMaxCompletionTokens = true;
    changed = true;
  }

  if (
    Array.isArray(next.tools) &&
    next.tools.length > 0 &&
    next.reasoning_effort !== 'none' &&
    lower.includes('reasoning_effort') &&
    lower.includes('none')
  ) {
    next.reasoning_effort = 'none';
    if (compat) compat.disableReasoningWithTools = true;
    changed = true;
  }

  return changed ? next : null;
}

async function postChat(
  config: AiClientConfig,
  body: Record<string, unknown>,
  compat?: ChatRequestCompat,
): Promise<{ data: ChatResponse; usage: LlmUsage }> {
  const sink = config.telemetry?.sink ?? globalTelemetrySink;
  const source: AiUsageSource = config.telemetry?.source ?? 'navmark_brain';
  const feature = config.telemetry?.feature ?? 'other';
  const runId = config.telemetry?.runId ?? null;
  const stepId = config.telemetry?.stepId ?? null;
  const targetRef = config.telemetry?.targetRef ?? null;

  if (!config.telemetry?.bypassBudget) {
    const cooldownHit =
      readProcessUpstreamCooldown(config.baseUrl, config.model) ??
      sink?.checkUpstreamCooldown?.(config.baseUrl, config.model) ??
      null;
    if (cooldownHit?.blocked) {
      const err = new UpstreamQuotaExceededError(cooldownHit.untilIso, cooldownHit.reason);
      emitTelemetry(config, {
        source,
        feature,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: 0,
        status: 'circuit_broken',
        errorText: redactText(err.message),
        runId,
        stepId,
        targetRef,
      });
      throw err;
    }
  }

  if (sink?.checkBudget && !config.telemetry?.bypassBudget) {
    const check = sink.checkBudget(feature, source);
    if (!check.allowed) {
      const err = new TokenBudgetExceededError(check.used, check.limit);
      emitTelemetry(config, {
        source,
        feature,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: 0,
        status: 'circuit_broken',
        errorText: redactText(err.message),
        runId,
        stepId,
        targetRef,
      });
      throw err;
    }
  }

  const startedAt = Date.now();
  const fetchImpl = config.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 120_000);
  try {
    let payload: Record<string, unknown> = applyChatCompat(
      { model: config.model, stream: false, ...body },
      compat,
    );
    let response: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      response = await fetchImpl(endpoint(config.baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (response.ok) break;
      const text = await response.text().catch(() => '');
      if (response.status === 400 && attempt < 2) {
        const adapted = adaptChatRequestOn400(payload, text, compat);
        if (adapted) {
          payload = adapted;
          continue;
        }
      }
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const message = `LLM HTTP ${response.status}: ${redactText(text).slice(0, 240)}`;
      if (isUpstreamQuotaError(response.status, text)) {
        const untilIso = computeUpstreamQuotaCooldownUntil(response.status, text);
        recordProcessUpstreamCooldown(config.baseUrl, config.model, untilIso, message);
        try {
          sink?.tripUpstreamCooldown?.({
            baseUrl: config.baseUrl,
            model: config.model,
            untilIso,
            reason: message,
          });
        } catch {
          // ignore persistence failure
        }
        const err = new UpstreamQuotaExceededError(untilIso, message);
        emitTelemetry(config, {
          source,
          feature,
          model: config.model,
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          estimated: false,
          latencyMs,
          status: 'circuit_broken',
          errorText: redactText(err.message),
          runId,
          stepId,
          targetRef,
        });
        throw err;
      }
      emitTelemetry(config, {
        source,
        feature,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs,
        status: 'failed',
        errorText: message,
        runId,
        stepId,
        targetRef,
      });
      throw new Error(message);
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const data = (await response!.json()) as ChatResponse;
    const usage = extractUsage(
      data.usage,
      () => serializeMessagesForEstimate(body.messages),
      () => serializeOutputForEstimate(data),
    );
    emitTelemetry(config, {
      source,
      feature,
      model: data.model ?? config.model,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      cachedTokens: usage.cachedTokens,
      totalTokens: usage.totalTokens,
      estimated: usage.estimated,
      latencyMs,
      status: 'ok',
      errorText: null,
      runId,
      stepId,
      targetRef,
    });
    return { data, usage };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (error instanceof TokenBudgetExceededError || error instanceof UpstreamQuotaExceededError) {
      throw error;
    }
    const isTimeout = error instanceof Error && error.name === 'AbortError';
    const message = isTimeout
      ? 'LLM request timed out'
      : error instanceof Error
        ? redactText(error.message)
        : 'LLM invocation error';
    if (!(error instanceof Error && error.message.startsWith('LLM HTTP '))) {
      emitTelemetry(config, {
        source,
        feature,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs,
        status: isTimeout ? 'timeout' : 'failed',
        errorText: message.slice(0, 300),
        runId,
        stepId,
        targetRef,
      });
    }
    if (isTimeout) throw new Error('LLM request timed out');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function textOf(response: ChatResponse): string {
  const content = response.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('LLM returned empty content');
  return content.trim();
}

function addUsage(acc: LlmUsage, next: LlmUsage): LlmUsage {
  return {
    promptTokens: acc.promptTokens + next.promptTokens,
    completionTokens: acc.completionTokens + next.completionTokens,
    cachedTokens: acc.cachedTokens + next.cachedTokens,
    totalTokens: acc.totalTokens + next.totalTokens,
    estimated: acc.estimated || next.estimated,
  };
}

export function createAiTransport(config: AiClientConfig): LlmTransport {
  return async (request): Promise<LlmResponse> => {
    const { data, usage } = await postChat(config, {
      messages: request.messages,
      max_tokens: request.maxTokens ?? 32_768,
    });
    return { text: textOf(data), model: data.model ?? config.model, usage };
  };
}

export async function runToolAgent(
  config: AiClientConfig,
  request: ToolAgentRequest,
): Promise<ToolAgentResult> {
  const messages: ChatMessage[] = [
    { role: 'system', content: request.system },
    { role: 'user', content: request.user },
  ];
  let toolCalls = 0;
  let totalUsage: LlmUsage = {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    estimated: false,
  };
  const maxToolCalls = Math.min(Math.max(request.maxToolCalls ?? 24, 1), 64);
  const maxSteps = request.maxSteps ?? 8;
  const compat: ChatRequestCompat = {};

  for (let step = 0; step < maxSteps && toolCalls < maxToolCalls; step += 1) {
    const { data, usage } = await postChat(
      config,
      {
        messages,
        max_tokens: request.maxTokens ?? 32_768,
        ...(request.tools.length
          ? {
              tools: request.tools.map((tool) => ({
                type: 'function',
                function: {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                },
              })),
              tool_choice: 'auto',
            }
          : {}),
      },
      compat,
    );
    totalUsage = addUsage(totalUsage, usage);
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error('LLM response missing message');
    const calls = (message.tool_calls ?? [])
      .map((call, index) => ({
        id: call.id ?? `call-${step}-${index}`,
        type: 'function' as const,
        function: {
          name: call.function?.name ?? '',
          arguments: call.function?.arguments ?? '{}',
        },
      }))
      .filter((call) => call.function.name);
    if (calls.length === 0) {
      const content = typeof message.content === 'string' ? message.content.trim() : '';
      if (content) {
        return { text: content, model: data.model ?? config.model, toolCalls, usage: totalUsage };
      }
      break;
    }
    const availableCalls = maxToolCalls - toolCalls;
    if (calls.length > availableCalls) break;
    messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls });
    for (const call of calls) {
      toolCalls += 1;
      let input: Record<string, unknown>;
      try {
        const parsed = JSON.parse(call.function.arguments) as unknown;
        input =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
      } catch {
        input = {};
      }
      let output: string;
      try {
        if (!request.tools.some((tool) => tool.name === call.function.name)) {
          throw new Error(`Disallowed tool: ${call.function.name}`);
        }
        output = await request.execute(call.function.name, input);
      } catch (error) {
        output = `Tool failed: ${error instanceof Error ? redactText(error.message) : 'unknown error'}`;
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: output.slice(0, 30_000) });
    }
  }

  messages.push({
    role: 'system',
    content:
      request.finalSystemPrompt ??
      'Tool reading phase complete. Produce the final answer directly from gathered evidence; explicitly label unverified parts.',
  });
  messages.push({
    role: 'user',
    content: request.finalUserPrompt ?? 'Output final prose directly without calling tools.',
  });
  const { data: finalData, usage: finalUsage } = await postChat(
    config,
    {
      messages,
      max_tokens: request.maxTokens ?? 32_768,
    },
    compat,
  );
  totalUsage = addUsage(totalUsage, finalUsage);
  const finalText =
    typeof finalData.choices?.[0]?.message?.content === 'string'
      ? finalData.choices[0].message.content.trim()
      : '';
  if (!finalText) throw new Error('LLM failed to return final content');
  return { text: finalText, model: finalData.model ?? config.model, toolCalls, usage: totalUsage };
}

export const AI_ENV_VARS = [
  'NAVMARK_LLM_API_KEY',
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'SILICONFLOW_API_KEY',
  'DASHSCOPE_API_KEY',
] as const;

export type AiKeySource = 'managed_file' | 'custom_file' | 'env' | 'none';

export interface AiKeyMetadata {
  hasKey: boolean;
  source: AiKeySource;
  envVarName?: string;
  maskedPreview?: string;
}

export function maskApiKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••';
  const prefixMatch = /^([A-Za-z0-9]{2,5}-)/.exec(trimmed);
  const prefix = prefixMatch ? prefixMatch[1]! : `${trimmed.slice(0, 2)}`;
  const tail = trimmed.slice(-4);
  if (prefix.length + tail.length >= trimmed.length) {
    return `••••${trimmed.slice(-2)}`;
  }
  return `${prefix}••••${tail}`;
}

export function validateAiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ValidationError('Field \'baseUrl\' cannot be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError('baseUrl must be a valid HTTP or HTTPS URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError(
      `Unsupported baseUrl protocol '${parsed.protocol}' (only http: and https: are permitted)`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError('baseUrl must not embed username or password credentials');
  }
  if (!parsed.hostname) {
    throw new ValidationError('baseUrl must include a valid hostname');
  }
  return trimmed.replace(/\/+$/, '');
}

export function resolveEnvApiKey(
  ai?: Partial<InstallationAi> | null,
): { envVarName: string; value: string } | null {
  const candidateNames: string[] = [];
  if (ai) {
    const presetId = inferAiPresetId({
      mode: ai.mode ?? 'openai-compatible',
      provider: ai.provider,
      baseUrl: ai.baseUrl,
    });
    const preset = findAiPreset(presetId);
    if (preset?.envVar) candidateNames.push(preset.envVar);
  }
  for (const envName of AI_ENV_VARS) {
    if (!candidateNames.includes(envName)) candidateNames.push(envName);
  }
  for (const envName of candidateNames) {
    const val = process.env[envName]?.trim();
    if (val) return { envVarName: envName, value: val };
  }
  return null;
}

export function inspectAiKeyMetadata(
  ai?: InstallationAi | null,
  userHome: string = homedir(),
): AiKeyMetadata {
  if (ai?.tokenFile) {
    const source: AiKeySource = isManagedAiTokenPath(ai.tokenFile, userHome)
      ? 'managed_file'
      : 'custom_file';
    if (!existsSync(ai.tokenFile)) {
      return { hasKey: false, source };
    }
    try {
      const value = readFileSync(ai.tokenFile, 'utf8').trim();
      if (!value) return { hasKey: false, source };
      return {
        hasKey: true,
        source,
        maskedPreview: maskApiKey(value),
      };
    } catch {
      return { hasKey: false, source };
    }
  }
  const envHit = resolveEnvApiKey(ai);
  if (envHit) {
    return {
      hasKey: true,
      source: 'env',
      envVarName: envHit.envVarName,
      maskedPreview: maskApiKey(envHit.value),
    };
  }
  return { hasKey: false, source: 'none' };
}

export function readApiKey(ai: InstallationAi): string | undefined {
  if (ai.tokenFile) {
    const value = readFileSync(ai.tokenFile, 'utf8').trim();
    if (!value) throw new Error(`AI credential file is empty: ${ai.tokenFile}`);
    return value;
  }
  return resolveEnvApiKey(ai)?.value;
}

export function aiConfigOf(
  ai: InstallationAi,
  telemetry?: AiTelemetryContext,
): AiClientConfig | null {
  if (ai.mode === 'disabled' || !ai.baseUrl || !ai.model) return null;
  return {
    baseUrl: ai.baseUrl,
    model: ai.model,
    apiKey: readApiKey(ai),
    ...(telemetry ? { telemetry } : {}),
  };
}

export function diagnoseAiConnectivityError(
  errorMessage: string,
  baseUrl: string,
  hasKey: boolean,
): string {
  const lower = errorMessage.toLowerCase();
  if (lower.includes('http 401') || lower.includes('http 403') || lower.includes('unauthorized')) {
    return hasKey
      ? 'Authentication rejected (HTTP 401/403). Verify that your API key is valid and has quota on this provider.'
      : 'This endpoint requires an API key (HTTP 401). Paste your API key above or export it in your shell.';
  }
  if (lower.includes('http 404')) {
    const clean = baseUrl.replace(/\/+$/, '');
    if (!/\/v\d+$/i.test(clean) && !clean.includes('/compatible-mode/')) {
      return `Endpoint returned HTTP 404 — most OpenAI-compatible gateways require '/v1' at the end (try '${clean}/v1').`;
    }
    return 'Endpoint or model returned HTTP 404 — click "Fetch Models" to select an exact model ID supported by this gateway.';
  }
  if (
    lower.includes('econnrefused') ||
    lower.includes('fetch failed') ||
    lower.includes('failed to fetch')
  ) {
    if (baseUrl.includes('11434')) {
      return 'Local Ollama is not reachable on 127.0.0.1:11434. Start it with `ollama serve` and pull a model (e.g. `ollama pull qwen2.5-coder:7b`).';
    }
    return `Unable to reach '${baseUrl}'. Verify host/port and ensure the service is running.`;
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return 'Connection timed out. Check network connectivity or try a lighter chat model.';
  }
  return 'Check Base URL (usually ending with /v1), Model ID, and API key permissions.';
}

function parseModelListPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const rec = payload as Record<string, unknown>;
  const list = Array.isArray(rec.data)
    ? rec.data
    : Array.isArray(rec.models)
      ? rec.models
      : [];
  const ids = new Set<string>();
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      ids.add(item.trim());
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const rawId = obj.id ?? obj.name ?? obj.model;
      if (typeof rawId === 'string' && rawId.trim()) {
        ids.add(rawId.trim());
      }
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

async function fetchModelsAt(
  baseUrl: string,
  apiKey: string | undefined,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/models`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw new Error(`Models HTTP ${response.status}: ${redactText(bodyText).slice(0, 180)}`);
    }
    const json = (await response.json()) as unknown;
    return parseModelListPayload(json);
  } finally {
    clearTimeout(timer);
  }
}

export interface LocalAiProbeResult {
  localOllamaDetected: boolean;
  ollamaBaseUrl: string;
  ollamaModels: string[];
  lmStudioDetected: boolean;
  lmStudioBaseUrl: string;
  lmStudioModels: string[];
}

export async function probeLocalAiEndpoints(options: {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
} = {}): Promise<LocalAiProbeResult> {
  const timeoutMs = options.timeoutMs ?? 800;
  const fetchImpl = options.fetchImpl ?? fetch;
  const ollamaBaseUrl = 'http://127.0.0.1:11434/v1';
  const lmStudioBaseUrl = 'http://127.0.0.1:1234/v1';

  const [ollamaRes, lmRes] = await Promise.allSettled([
    fetchModelsAt(ollamaBaseUrl, undefined, timeoutMs, fetchImpl),
    fetchModelsAt(lmStudioBaseUrl, undefined, timeoutMs, fetchImpl),
  ]);

  const ollamaOk = ollamaRes.status === 'fulfilled';
  const lmOk = lmRes.status === 'fulfilled';

  return {
    localOllamaDetected: ollamaOk,
    ollamaBaseUrl,
    ollamaModels: ollamaOk ? ollamaRes.value : [],
    lmStudioDetected: lmOk,
    lmStudioBaseUrl,
    lmStudioModels: lmOk ? lmRes.value : [],
  };
}

export async function discoverAiModels(input: {
  baseUrl: string;
  apiKey?: string;
  useSavedKey?: boolean;
  savedAi?: InstallationAi | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ models: string[]; localOllamaDetected: boolean }> {
  const cleanUrl = validateAiBaseUrl(input.baseUrl);
  let resolvedKey = input.apiKey?.trim() || undefined;
  if (!resolvedKey && input.useSavedKey !== false && input.savedAi) {
    try {
      resolvedKey = readApiKey({
        ...input.savedAi,
        mode: 'openai-compatible',
        baseUrl: cleanUrl,
      });
    } catch {
      resolvedKey = undefined;
    }
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const models = await fetchModelsAt(cleanUrl, resolvedKey, input.timeoutMs ?? 3_500, fetchImpl);
  const isOllamaUrl =
    cleanUrl.includes('127.0.0.1:11434') || cleanUrl.includes('localhost:11434');
  let localOllamaDetected = isOllamaUrl;
  if (!isOllamaUrl) {
    const probe = await probeLocalAiEndpoints({ timeoutMs: 500, fetchImpl }).catch(() => null);
    localOllamaDetected = Boolean(probe?.localOllamaDetected);
  }
  return { models, localOllamaDetected };
}

export interface AiTestDraftResult {
  ok: boolean;
  model: string;
  text: string;
  latencyMs: number;
  error?: string;
  hint?: string;
}

export async function testAiDraftConnection(input: {
  baseUrl: string;
  model: string;
  provider?: string;
  apiKey?: string;
  useSavedKey?: boolean;
  savedAi?: InstallationAi | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<AiTestDraftResult> {
  const cleanUrl = validateAiBaseUrl(input.baseUrl);
  const cleanModel = input.model.trim();
  if (!cleanModel) {
    throw new ValidationError("Field 'model' cannot be empty");
  }

  let resolvedKey = input.apiKey?.trim() || undefined;
  if (!resolvedKey && input.useSavedKey !== false) {
    const candidateAi: InstallationAi = {
      mode: 'openai-compatible',
      ...(input.provider ? { provider: input.provider } : input.savedAi?.provider ? { provider: input.savedAi.provider } : {}),
      baseUrl: cleanUrl,
      model: cleanModel,
      ...(input.savedAi?.tokenFile ? { tokenFile: input.savedAi.tokenFile } : {}),
    };
    try {
      resolvedKey = readApiKey(candidateAi);
    } catch {
      resolvedKey = undefined;
    }
  }

  const startedAt = Date.now();
  try {
    const transport = createAiTransport({
      baseUrl: cleanUrl,
      model: cleanModel,
      ...(resolvedKey ? { apiKey: resolvedKey } : {}),
      timeoutMs: input.timeoutMs ?? 15_000,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      telemetry: {
        feature: 'ai_connectivity_test',
        source: 'navmark_brain',
        bypassBudget: true,
      },
    });
    const res = await transport({
      model: cleanModel,
      messages: [{ role: 'user', content: 'Reply with PONG only.' }],
      maxTokens: 32,
    });
    return {
      ok: true,
      model: res.model || cleanModel,
      text: redactText(res.text).slice(0, 120),
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const errMsg = redactText(err instanceof Error ? err.message : 'AI connectivity test failed');
    return {
      ok: false,
      model: cleanModel,
      text: '',
      latencyMs,
      error: errMsg,
      hint: diagnoseAiConnectivityError(errMsg, cleanUrl, Boolean(resolvedKey)),
    };
  }
}
