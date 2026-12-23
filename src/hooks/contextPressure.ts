/**
 * Zero-SQLite `<1ms` High-Context Proactive Handoff Gate (`src/hooks/contextPressure.ts`).
 *
 * Reads ONLY the trailing bytes of a Claude Code or Codex JSONL transcript to measure
 * current context-window occupancy without loading multi-hundred-MB logs into memory.
 *
 * Modes (`NAVMARK_CONTEXT_GATE`):
 * - `advisory` (default): fires ONCE per compaction epoch at >=85% occupancy (re-fires only on
 *   >=60k token growth or >=96% emergency escalation), keeping normal turns silent.
 * - `enforce` (opt-in): at >=90% (>=96% emergency), injects a deterministic stop-and-handoff
 *   directive wired directly to `navmark_item_checkpoint` / `navmark handoff` + `navmark resume`.
 * - `off`: completely disabled (0 filesystem reads).
 *
 * Persists cooldown state in `<sessionHotStateDir>/context-pressure.json` (never touching
 * `cursor.json`, preserving `needsHotStateFoldForPrompt()` O(1) fast-path on non-compacted sessions).
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { stripPromptControlChars } from '../shared/redactor.js';
import { logHookError } from './hookErrorLog.js';
import { sessionHotStateDir } from './sessionHotState.js';

export type ContextGateMode = 'off' | 'advisory' | 'enforce';
export type ContextPressureTier = 'warn' | 'emergency';

export interface TranscriptUsageSnapshot {
  tokens: number;
  model: string;
  reportedWindow: number | null;
}

export interface ResolvedContextWindow {
  windowTokens: number;
  inferred: boolean;
}

export interface ContextPressureEvaluation {
  mode: Exclude<ContextGateMode, 'off'>;
  tier: ContextPressureTier;
  pct: number;
  tokens: number;
  windowTokens: number;
  inferred: boolean;
  block: string;
}

interface ContextPressureStateV1 {
  v: 1;
  lastAlertEpoch: number;
  lastAlertTokens: number;
  lastAlertTier: ContextPressureTier;
  updatedAtMs: number;
}

const DEFAULT_TAIL_BYTES = 96 * 1024;
const STANDARD_CONTEXT_WINDOW_TOKENS = 200_000;
const LARGE_CONTEXT_WINDOW_TOKENS = 1_000_000;
const DEFAULT_ADVISORY_PCT = 85;
const DEFAULT_ENFORCE_PCT = 90;
const DEFAULT_EMERGENCY_PCT = 96;
const ADVISORY_RENOTIFY_DELTA_TOKENS = 60_000;

const KNOWN_1M_MODEL_FAMILIES = [
  'claude-opus-5',
  'claude-fable-5',
  'claude-mythos-5',
  'gemini-2.5',
  'gemini-3',
] as const;

function isKnownModelFamilyMatch(model: string, familyId: string): boolean {
  const lower = model.toLowerCase();
  const start = lower.indexOf(familyId);
  if (start === -1) return false;
  if (start > 0 && /[a-z0-9]/.test(lower[start - 1]!)) return false;
  const rest = lower.slice(start + familyId.length);
  return !/^[a-z0-9]/.test(rest) && !/^-[a-z]/.test(rest);
}

function readTailUtf8(filePath: string, tailBytes: number): { text: string; truncated: boolean } | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    const readLen = Math.min(st.size, tailBytes + 1);
    const start = st.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = readSync(fd, buf, offset, readLen - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset <= 0) return null;
    return {
      text: buf.subarray(0, offset).toString('utf8'),
      truncated: start > 0,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function finitePos(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function extractUsageFromRecord(record: Record<string, unknown>): TranscriptUsageSnapshot | null {
  if (record.isSidechain === true) return null;

  // 1. Claude Code JSONL assistant record: `record.message.usage`
  const msg =
    record.message && typeof record.message === 'object' && !Array.isArray(record.message)
      ? (record.message as Record<string, unknown>)
      : null;
  const claudeUsage =
    msg?.usage && typeof msg.usage === 'object' && !Array.isArray(msg.usage)
      ? (msg.usage as Record<string, unknown>)
      : null;
  if (claudeUsage) {
    const total =
      finitePos(claudeUsage.input_tokens) +
      finitePos(claudeUsage.cache_read_input_tokens) +
      finitePos(claudeUsage.cache_creation_input_tokens);
    if (total > 0) {
      return {
        tokens: total,
        model: typeof msg?.model === 'string' ? msg.model : '',
        reportedWindow: null,
      };
    }
  }

  // 2. Codex CLI / Desktop JSONL `event_msg` -> `payload.type === 'token_count'`
  const payload =
    record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
      ? (record.payload as Record<string, unknown>)
      : null;
  if (record.type === 'event_msg' && payload?.type === 'token_count') {
    const info =
      payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info)
        ? (payload.info as Record<string, unknown>)
        : null;
    const last =
      info?.last_token_usage &&
      typeof info.last_token_usage === 'object' &&
      !Array.isArray(info.last_token_usage)
        ? (info.last_token_usage as Record<string, unknown>)
        : null;
    if (last) {
      const tokens = finitePos(last.input_tokens) || finitePos(last.total_tokens);
      const rawWin = info?.model_context_window;
      const reportedWindow =
        typeof rawWin === 'number' && Number.isSafeInteger(rawWin) && rawWin > 0 ? rawWin : null;
      if (tokens > 0) {
        return {
          tokens,
          model: typeof payload.model === 'string' ? payload.model : '',
          reportedWindow,
        };
      }
    }
  }

  return null;
}

/**
 * Scan ONLY the trailing bytes of a session transcript JSONL backwards for the latest
 * non-sidechain context usage snapshot.
 */
export function readLatestTranscriptUsage(
  transcriptPath: string,
  options: { tailBytes?: number } = {},
): TranscriptUsageSnapshot | null {
  if (!transcriptPath || typeof transcriptPath !== 'string') return null;
  const tailBytes =
    Number.isInteger(options.tailBytes) && (options.tailBytes as number) > 0
      ? (options.tailBytes as number)
      : DEFAULT_TAIL_BYTES;
  const tail = readTailUtf8(transcriptPath, tailBytes);
  if (!tail) return null;

  const lines = tail.text.split('\n');
  const firstIdx = tail.truncated ? 1 : 0;
  for (let i = lines.length - 1; i >= firstIdx; i -= 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    // Fast ASCII pre-filter avoids JSON.parse on irrelevant tool/text records
    if (!line.includes('usage') && !line.includes('token_count')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const usage = extractUsageFromRecord(parsed as Record<string, unknown>);
    if (usage) return usage;
  }
  return null;
}

export function resolveContextWindow(
  tokens: number,
  model: string,
  reportedWindow: number | null = null,
  env: Record<string, string | undefined> = process.env,
): ResolvedContextWindow {
  const explicit = Number(env.NAVMARK_CONTEXT_WINDOW_TOKENS ?? '');
  if (Number.isSafeInteger(explicit) && explicit > 0) {
    return { windowTokens: explicit, inferred: false };
  }
  if (reportedWindow !== null && Number.isSafeInteger(reportedWindow) && reportedWindow > 0) {
    return { windowTokens: reportedWindow, inferred: false };
  }
  if (model && /\[1m\]/i.test(model)) {
    return { windowTokens: LARGE_CONTEXT_WINDOW_TOKENS, inferred: false };
  }
  if (model && KNOWN_1M_MODEL_FAMILIES.some((fam) => isKnownModelFamilyMatch(model, fam))) {
    return { windowTokens: LARGE_CONTEXT_WINDOW_TOKENS, inferred: false };
  }
  if (Number.isFinite(tokens) && tokens > STANDARD_CONTEXT_WINDOW_TOKENS) {
    return { windowTokens: LARGE_CONTEXT_WINDOW_TOKENS, inferred: true };
  }
  const autoCompact = Number(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? '');
  if (Number.isSafeInteger(autoCompact) && autoCompact > 0) {
    return { windowTokens: autoCompact, inferred: false };
  }
  return { windowTokens: STANDARD_CONTEXT_WINDOW_TOKENS, inferred: true };
}

export function resolveContextGateConfig(
  env: Record<string, string | undefined> = process.env,
): { mode: ContextGateMode; thresholdPct: number; emergencyPct: number } {
  const rawMode = String(env.NAVMARK_CONTEXT_GATE ?? 'advisory').trim().toLowerCase();
  let mode: ContextGateMode = 'advisory';
  if (['off', '0', 'false', 'disabled', 'disable'].includes(rawMode)) {
    mode = 'off';
  } else if (rawMode === 'enforce') {
    mode = 'enforce';
  }

  const rawPct = env.NAVMARK_CONTEXT_GATE_PCT?.trim();
  const defaultPct = mode === 'enforce' ? DEFAULT_ENFORCE_PCT : DEFAULT_ADVISORY_PCT;
  let thresholdPct = defaultPct;
  if (rawPct !== undefined && rawPct !== '') {
    const parsed = Number.parseInt(rawPct, 10);
    if (parsed === 0) {
      return { mode: 'off', thresholdPct: 0, emergencyPct: DEFAULT_EMERGENCY_PCT };
    }
    if (Number.isInteger(parsed) && parsed >= 50 && parsed <= 99) {
      thresholdPct = parsed;
    }
  }

  const rawEmergency = env.NAVMARK_CONTEXT_GATE_EMERGENCY_PCT?.trim();
  let emergencyPct = DEFAULT_EMERGENCY_PCT;
  if (rawEmergency !== undefined && rawEmergency !== '') {
    const parsed = Number.parseInt(rawEmergency, 10);
    if (Number.isInteger(parsed) && parsed >= 51 && parsed <= 100) {
      emergencyPct = parsed;
    }
  }
  emergencyPct = Math.min(99, Math.max(thresholdPct + 1, emergencyPct));
  return { mode, thresholdPct, emergencyPct };
}

function formatKTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1_000)}k`;
}

function readPressureState(filePath: string): ContextPressureStateV1 | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const s = parsed as Record<string, unknown>;
      if (
        s.v === 1 &&
        typeof s.lastAlertEpoch === 'number' &&
        typeof s.lastAlertTokens === 'number' &&
        (s.lastAlertTier === 'warn' || s.lastAlertTier === 'emergency')
      ) {
        return {
          v: 1,
          lastAlertEpoch: s.lastAlertEpoch,
          lastAlertTokens: s.lastAlertTokens,
          lastAlertTier: s.lastAlertTier,
          updatedAtMs: typeof s.updatedAtMs === 'number' ? s.updatedAtMs : 0,
        };
      }
    }
  } catch {
    // ignore corrupt state file
  }
  return null;
}

function writePressureStateAtomic(filePath: string, state: ContextPressureStateV1): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore platform chmod quirks
  }
  renameSync(tmp, filePath);
}

/**
 * Evaluate current transcript context pressure and return a compact NavMark handoff directive
 * when occupancy crosses the configured threshold. Returns `null` below threshold or during
 * advisory cooldown (0 disk writes when silent).
 */
export function evaluateContextPressure(input: {
  navmarkHome?: string;
  harness: string;
  sessionId: string;
  transcriptPath: string | null;
  compactEpoch: number;
  activeItemId?: string | null;
  nowMs?: number;
  env?: Record<string, string | undefined>;
}): ContextPressureEvaluation | null {
  if (!input.transcriptPath) return null;
  const env = input.env ?? process.env;
  const cfg = resolveContextGateConfig(env);
  if (cfg.mode === 'off') return null;

  const usage = readLatestTranscriptUsage(input.transcriptPath);
  if (!usage) return null;

  const { windowTokens, inferred } = resolveContextWindow(
    usage.tokens,
    usage.model,
    usage.reportedWindow,
    env,
  );
  const pct = Math.floor((usage.tokens / windowTokens) * 100);
  if (pct < cfg.thresholdPct) return null;

  const tier: ContextPressureTier = pct >= cfg.emergencyPct ? 'emergency' : 'warn';
  const statePath = join(
    sessionHotStateDir(input.navmarkHome, input.harness, input.sessionId),
    'context-pressure.json',
  );

  if (cfg.mode === 'advisory') {
    const prev = readPressureState(statePath);
    if (prev && prev.lastAlertEpoch === input.compactEpoch) {
      const escalated = prev.lastAlertTier === 'warn' && tier === 'emergency';
      const grewSignificantly =
        usage.tokens - prev.lastAlertTokens >= ADVISORY_RENOTIFY_DELTA_TOKENS;
      if (!escalated && !grewSignificantly) {
        return null;
      }
    }
    try {
      writePressureStateAtomic(statePath, {
        v: 1,
        lastAlertEpoch: input.compactEpoch,
        lastAlertTokens: usage.tokens,
        lastAlertTier: tier,
        updatedAtMs: input.nowMs ?? Date.now(),
      });
    } catch (err) {
      logHookError(input.navmarkHome, { stage: 'context_pressure_write', error: err });
    }
  }

  const safeItem = input.activeItemId
    ? stripPromptControlChars(input.activeItemId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
    : '';
  const checkpointHint = safeItem
    ? `navmark_item_checkpoint(itemId:"${safeItem}") or \`navmark handoff ${safeItem}\``
    : 'navmark_item_checkpoint (or `navmark handoff <ID>`)';
  const resumeHint = safeItem ? `\`navmark resume ${safeItem}\`` : '`navmark resume`';
  const windowStr = `${formatKTokens(usage.tokens)}/${formatKTokens(windowTokens)}`;
  const inferredAttr = inferred ? ' inferred="true"' : '';
  const inferredNote = inferred
    ? ' (window inferred; set NAVMARK_CONTEXT_WINDOW_TOKENS to override)'
    : '';

  let body: string;
  if (cfg.mode === 'enforce') {
    const urgency =
      tier === 'emergency'
        ? 'EMERGENCY: context is past escalation threshold — checkpoint IMMEDIATELY, even mid-task.'
        : 'Bring only the in-flight edit/check to a clean stopping point; do NOT start new work.';
    const authority = inferred
      ? `Strong recommendation (enforce mode, inferred ${formatKTokens(windowTokens)} window):`
      : 'Enforce-mode handoff protocol (operator opted in):';
    body = [
      `${authority} context at ${pct}% (${windowStr})${inferredNote}.`,
      urgency,
      `1) Persist verified progress, open blockers, and exact nextStep via ${checkpointHint}.`,
      `2) Do not pad with "want to pause?" chatter — tell the user to open a fresh session and run ${resumeHint}.`,
    ].join('\n');
  } else {
    const prefix =
      tier === 'emergency'
        ? `Context critically full (${pct}%, ${windowStr})${inferredNote}.`
        : `Context nearing capacity (${pct}%, ${windowStr})${inferredNote}.`;
    body = `${prefix} Before compaction or starting another work stream, persist verified progress and nextStep via ${checkpointHint} so a fresh session can continue cleanly with ${resumeHint}.`;
  }

  const block = `<navmark_context_pressure mode="${cfg.mode}" tier="${tier}" pct="${pct}%" tokens="${windowStr}"${inferredAttr}>\n${body}\n</navmark_context_pressure>`;
  return {
    mode: cfg.mode,
    tier,
    pct,
    tokens: usage.tokens,
    windowTokens,
    inferred,
    block,
  };
}
