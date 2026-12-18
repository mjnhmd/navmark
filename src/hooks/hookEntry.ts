/**
 * Zero-SQLite `<50ms` Standalone Lifecycle Hook Entrypoint (`dist/hook-entry.mjs`).
 *
 * Security & Performance Invariants:
 * 1. Line-1 `NAVMARK_ACTIVE_PIPELINE === '1'` `0ms` short-circuit prevents Active -> Passive
 *    recursive double-accounting when `PipelineRunner` launches `claude -p` or `codex exec`.
 * 2. Zero SQLite / Hono / CLI imports: only `node:crypto`, `node:fs`, `node:os`, `node:path`,
 *    `gitFast.ts`, and `shared/redactor.ts`.
 * 3. `PostToolUse` ignores `Read`/`Grep`/`Glob`, strips raw `tool_response` payloads in memory
 *    (`<2KB` projection), applies Pass-1 credential redaction BEFORE disk write, and atomically
 *    renames `0o600` spool files into `<navmarkHome>/spool/events/`.
 */

if (process.env.NAVMARK_ACTIVE_PIPELINE === '1') {
  process.exit(0);
}

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { redactCredentials, stripPromptControlChars } from '../shared/redactor.js';
import { resolveGitWorkspaceFast, type FastGitWorkspaceInfo } from './gitFast.js';

export type SpooledHookEventKind =
  | 'session_start'
  | 'prompt_submit'
  | 'tool_probe'
  | 'file_edit'
  | 'edit_failure'
  | 'command_exec'
  | 'session_stop'
  | 'git_commit';

export interface SpooledHookEvent {
  version: 1;
  kind: SpooledHookEventKind;
  harness: 'claude-code' | 'codex' | 'git' | 'generic';
  hookEventName?: string;
  sessionId: string;
  cwd?: string;
  checkoutRoot: string;
  mainRepoRoot?: string;
  branch?: string | null;
  headSha?: string | null;
  projectKey?: string | null;
  timestamp: string;
  transcriptPath?: string | null;
  promptExcerpt?: string;
  mentionedItemId?: string | null;
  toolName?: string;
  toolCategory?: 'read' | 'search';
  pathHashes?: string[];
  filePaths?: string[];
  command?: string;
  exitCode?: number | null;
  isFailureEvent?: boolean;
  hasPassAssertion?: boolean;
  hasFailAssertion?: boolean;
  outputExcerpt?: string | null;
  lastAssistantExcerpt?: string | null;
}

interface CachedProjectRule {
  id: number;
  title: string;
  cue: string;
  cueGlobs?: string[];
  action: string;
  dimension?: string;
}

interface FastProjectCachePayload {
  projectKey: string;
  cwd: string;
  activeItemId: string | null;
  activeItemTitle: string | null;
  trustedCommands?: Array<{
    label: string;
    kind: string;
    executable: string;
    args: string[];
    cwdRel?: string;
  }>;
  inlineRules?: CachedProjectRule[];
  updatedAt?: string;
}

const PASS_ASSERTION_RE =
  /(?:\b\d+\s+passed\b|Test Files\s+\d+\s+passed|All tests passed|BUILD SUCCESSFUL|No issues found!|0 errors|\bPASS\b\s+\S+|\bok\b\s+\S+\s+\d+(?:\.\d+)?s)/i;
const FAIL_ASSERTION_RE =
  /(?:\b[1-9]\d*\s+failed\b|Test Files\s+[1-9]\d*\s+failed|BUILD FAILED|ERR!|error TS\d+|AssertionError|\bFAIL\b\s+\S+|panicked at)/i;
const ITEM_MENTION_RE = /\b((?:BUG|REQ)-\d{3,6})\b/i;

const IGNORED_NOISE_TOOLS = new Set([
  'WebSearch',
  'WebFetch',
  'TodoWrite',
]);
const READ_PROBE_TOOLS = new Set(['Read']);
const SEARCH_PROBE_TOOLS = new Set(['Grep', 'Glob', 'LS']);
const FILE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const COMMAND_EXEC_TOOLS = new Set(['Bash', 'exec_command', 'shell']);

let inProcessSpoolSeq = 0;

export function normalizeRepoRelPathHash(rawPath: string, checkoutRoot: string): string {
  const normRoot = checkoutRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  let norm = rawPath.replace(/\\/g, '/').trim();
  if (normRoot && norm.startsWith(`${normRoot}/`)) {
    norm = norm.slice(normRoot.length + 1);
  }
  norm = norm.replace(/^\.\//, '').replace(/\/+/g, '/');
  return createHash('sha256').update(norm.toLowerCase()).digest('hex').slice(0, 12);
}

function extractProbePathHashes(
  toolInput: Record<string, unknown>,
  checkoutRoot: string,
): string[] {
  const hashes = new Set<string>();
  for (const key of ['file_path', 'path', 'target_file', 'notebook_path', 'pattern', 'glob']) {
    const val = toolInput[key];
    if (typeof val === 'string' && val.trim()) {
      hashes.add(normalizeRepoRelPathHash(val.trim(), checkoutRoot));
    }
  }
  return [...hashes].slice(0, 12);
}

function extractTranscriptPath(payload: Record<string, unknown>): string | null {
  const raw =
    typeof payload.transcript_path === 'string'
      ? payload.transcript_path.trim()
      : typeof payload.transcriptPath === 'string'
        ? payload.transcriptPath.trim()
        : '';
  return raw ? raw.slice(0, 400) : null;
}

function resolveNavmarkHome(override?: string): string {
  const raw = override?.trim() || process.env.NAVMARK_HOME?.trim();
  if (raw) {
    if (raw === '~') return resolve(homedir());
    if (raw.startsWith('~/')) return resolve(homedir(), raw.slice(2));
    return resolve(raw);
  }
  return resolve(homedir(), '.navmark');
}

function loadFastProjectCache(
  navHome: string,
  ws: FastGitWorkspaceInfo,
): FastProjectCachePayload | null {
  const candidates = [
    resolve(ws.mainRepoRoot),
    resolve(ws.logicalMainRepoRoot),
    resolve(ws.checkoutRoot),
  ];
  const cacheDir = join(navHome, 'cache', 'projects');
  for (const candidate of candidates) {
    const hash24 = createHash('sha256').update(candidate).digest('hex').slice(0, 24);
    const cachePath = join(cacheDir, `${hash24}.json`);
    if (existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as FastProjectCachePayload;
        }
      } catch {
        // try next candidate
      }
    }
  }
  return null;
}

function scoreCachedRules(
  rules: readonly CachedProjectRule[],
  queryText: string,
  maxRules = 3,
  maxChars = 450,
): string {
  if (!rules.length || !queryText.trim()) return '';
  const lower = queryText.toLowerCase();
  const tokens = [
    ...new Set(
      lower
        .split(/[^a-z0-9_\u4e00-\u9fa5./-]+/i)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2),
    ),
  ].slice(0, 60);

  const scored: Array<{ rule: CachedProjectRule; score: number }> = [];
  for (const rule of rules) {
    let score = 0;
    for (const glob of rule.cueGlobs ?? []) {
      const g = glob.replace(/\*+/g, '').trim().toLowerCase();
      if (g.length >= 2 && lower.includes(g)) score += 3;
    }
    const cueHay = `${rule.cue ?? ''} ${rule.title}`.toLowerCase();
    const actHay = (rule.action ?? '').toLowerCase();
    for (const tok of tokens) {
      if (cueHay.includes(tok)) {
        score += tok.length >= 4 ? 1.5 : 1.0;
      } else if (actHay.includes(tok) && tok.length >= 4) {
        score += 0.5;
      }
    }
    if (score >= 2) {
      scored.push({ rule, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.rule.id - b.rule.id);
  const lines: string[] = [];
  let usedChars = 0;
  for (const entry of scored) {
    if (lines.length >= maxRules) break;
    const cueLabel = stripPromptControlChars(
      redactCredentials((entry.rule.cue || entry.rule.title).replace(/\s+/g, ' ').trim()),
    ).slice(0, 56);
    const actLabel = stripPromptControlChars(
      redactCredentials(entry.rule.action.replace(/\s+/g, ' ').trim()),
    ).slice(0, 92);
    const line = `- [RULE-${entry.rule.id}] ${cueLabel} -> ${actLabel}`;
    if (lines.length > 0 && usedChars + line.length + 1 > maxChars) break;
    lines.push(line);
    usedChars += line.length + 1;
  }
  return lines.join('\n');
}

function writeSpoolEventAtomic(navHome: string, event: SpooledHookEvent, nowMs: number): string {
  const eventsDir = join(navHome, 'spool', 'events');
  const tmpDir = join(navHome, 'spool', 'tmp');
  mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const rand = randomBytes(4).toString('hex');
  const seq = String(inProcessSpoolSeq++ % 10_000).padStart(4, '0');
  const fileName = `${String(nowMs).padStart(13, '0')}-${seq}-${process.pid}-${rand}.json`;
  const tmpPath = join(tmpDir, fileName);
  const finalPath = join(eventsDir, fileName);

  const jsonText = `${JSON.stringify(event)}\n`;
  writeFileSync(tmpPath, jsonText, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // ignore platform chmod quirks
  }
  renameSync(tmpPath, finalPath);
  return finalPath;
}

function extractEditedPaths(toolName: string, toolInput: Record<string, unknown>): string[] {
  const paths = new Set<string>();
  for (const key of ['file_path', 'path', 'target_file', 'notebook_path']) {
    const val = toolInput[key];
    if (typeof val === 'string' && val.trim()) {
      paths.add(redactCredentials(val.trim()).slice(0, 260));
    }
  }
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits.slice(0, 20)) {
      if (edit && typeof edit === 'object') {
        const fp = (edit as Record<string, unknown>).file_path ?? (edit as Record<string, unknown>).path;
        if (typeof fp === 'string' && fp.trim()) {
          paths.add(redactCredentials(fp.trim()).slice(0, 260));
        }
      }
    }
  }
  if (toolName === 'apply_patch') {
    const patchText =
      typeof toolInput.patch === 'string'
        ? toolInput.patch
        : typeof toolInput.input === 'string'
          ? toolInput.input
          : '';
    for (const m of patchText.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) {
      if (m[1]?.trim()) {
        paths.add(redactCredentials(m[1].trim()).slice(0, 260));
      }
    }
  }
  return [...paths].slice(0, 30);
}

function extractCommandSummary(
  toolInput: Record<string, unknown>,
  toolResponse: unknown,
  isFailureHook: boolean,
): {
  command: string;
  exitCode: number | null;
  isFailureEvent: boolean;
  hasPassAssertion: boolean;
  hasFailAssertion: boolean;
  outputExcerpt: string | null;
} {
  const rawCmd =
    typeof toolInput.command === 'string'
      ? toolInput.command
      : typeof toolInput.cmd === 'string'
        ? toolInput.cmd
        : Array.isArray(toolInput.command)
          ? toolInput.command.map((x) => String(x)).join(' ')
          : '';
  const command = redactCredentials(rawCmd.trim()).slice(0, 500);

  const respObj =
    toolResponse && typeof toolResponse === 'object' && !Array.isArray(toolResponse)
      ? (toolResponse as Record<string, unknown>)
      : null;

  const rawExit =
    typeof respObj?.exit_code === 'number'
      ? respObj.exit_code
      : typeof respObj?.exitCode === 'number'
        ? respObj.exitCode
        : typeof respObj?.returncode === 'number'
          ? respObj.returncode
          : null;
  const exitCode = rawExit !== null && Number.isInteger(rawExit) ? rawExit : null;

  const interrupted = respObj?.interrupted === true;
  const isErrorFlag = respObj?.is_error === true || respObj?.isError === true;
  const isFailureEvent =
    isFailureHook || interrupted || isErrorFlag || (exitCode !== null && exitCode !== 0);

  const combinedOut =
    typeof toolResponse === 'string'
      ? toolResponse
      : [
          typeof respObj?.stdout === 'string' ? respObj.stdout : '',
          typeof respObj?.stderr === 'string' ? respObj.stderr : '',
          typeof respObj?.output === 'string' ? respObj.output : '',
        ]
          .filter(Boolean)
          .join('\n');

  // Scan bounded tail window in memory, then discard full stdout/stderr before disk write
  const boundedWindow =
    combinedOut.length > 16_384 ? combinedOut.slice(-16_384) : combinedOut;
  const hasPassAssertion = PASS_ASSERTION_RE.test(boundedWindow);
  const hasFailAssertion = FAIL_ASSERTION_RE.test(boundedWindow);

  const matchedLine = boundedWindow
    .split('\n')
    .map((l) => l.trim())
    .find((l) => FAIL_ASSERTION_RE.test(l) || PASS_ASSERTION_RE.test(l));
  const fallbackLine = boundedWindow
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  const chosenExcerpt = matchedLine ?? fallbackLine ?? '';
  const outputExcerpt = chosenExcerpt
    ? stripPromptControlChars(redactCredentials(chosenExcerpt)).slice(0, 240)
    : null;

  return {
    command,
    exitCode,
    isFailureEvent,
    hasPassAssertion,
    hasFailAssertion,
    outputExcerpt,
  };
}

export interface ProcessHookOptions {
  eventOverride?: string;
  harnessOverride?: 'claude-code' | 'codex' | 'git' | 'generic';
  navmarkHome?: string;
  cwdOverride?: string;
  nowMs?: number;
}

export interface ProcessHookResult {
  stdoutJson: string | null;
  spoolFile: string | null;
  event: SpooledHookEvent | null;
}

export function processHookEvent(
  rawStdin: string,
  options: ProcessHookOptions = {},
): ProcessHookResult {
  if (process.env.NAVMARK_ACTIVE_PIPELINE === '1') {
    return { stdoutJson: null, spoolFile: null, event: null };
  }

  let payload: Record<string, unknown> = {};
  if (rawStdin.trim()) {
    try {
      const parsed = JSON.parse(rawStdin) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
  }

  const hookEventName =
    options.eventOverride?.trim() ||
    (typeof payload.hook_event_name === 'string' && payload.hook_event_name.trim()) ||
    (typeof payload.event === 'string' && payload.event.trim()) ||
    '';
  if (!hookEventName) {
    return { stdoutJson: null, spoolFile: null, event: null };
  }

  const rawCwd =
    options.cwdOverride?.trim() ||
    (typeof payload.cwd === 'string' && payload.cwd.trim()) ||
    process.cwd();
  const ws = resolveGitWorkspaceFast(rawCwd);
  if (!ws) {
    return { stdoutJson: null, spoolFile: null, event: null };
  }

  const navHome = resolveNavmarkHome(options.navmarkHome);
  const cache = loadFastProjectCache(navHome, ws);
  const nowMs = options.nowMs ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();

  const harness: SpooledHookEvent['harness'] =
    options.harnessOverride ??
    (hookEventName.startsWith('Git')
      ? 'git'
      : process.env.CODEX_SANDBOX || process.env.CODEX_HOME
        ? 'codex'
        : 'claude-code');

  const rawSessionId =
    (typeof payload.session_id === 'string' && payload.session_id.trim()) ||
    (typeof payload.sessionId === 'string' && payload.sessionId.trim()) ||
    (typeof payload.thread_id === 'string' && payload.thread_id.trim()) ||
    `passive-${harness}-${createHash('sha256').update(`${ws.checkoutRoot}:${ws.branch ?? 'HEAD'}`).digest('hex').slice(0, 12)}`;

  const transcriptPath = extractTranscriptPath(payload);

  if (hookEventName === 'SessionStart') {
    const branchMention = ITEM_MENTION_RE.exec(ws.branch ?? '')?.[1]?.toUpperCase() ?? null;
    const ruleLines = cache?.inlineRules
      ? scoreCachedRules(
          cache.inlineRules,
          `${ws.branch ?? ''} ${cache.activeItemTitle ?? ''}`,
        )
      : '';

    const contextParts: string[] = [];
    if (cache) {
      const itemHint = branchMention
        ? `Active branch item: ${branchMention}`
        : cache.activeItemId
          ? `Recent open item: ${cache.activeItemId}${cache.activeItemTitle ? ` (${stripPromptControlChars(redactCredentials(cache.activeItemTitle)).slice(0, 80)})` : ''}`
          : '';
      if (itemHint) contextParts.push(`[NavMark ${cache.projectKey}] ${itemHint}`);
      if (ruleLines) {
        contextParts.push(`Project guardrails:\n${ruleLines}`);
      }
    }

    const spooled: SpooledHookEvent = {
      version: 1,
      kind: 'session_start',
      harness,
      hookEventName,
      sessionId: rawSessionId,
      cwd: rawCwd,
      checkoutRoot: ws.checkoutRoot,
      mainRepoRoot: ws.mainRepoRoot,
      branch: ws.branch,
      headSha: ws.headSha,
      projectKey: cache?.projectKey ?? null,
      timestamp,
      ...(transcriptPath ? { transcriptPath } : {}),
      mentionedItemId: branchMention,
    };
    const spoolFile = cache ? writeSpoolEventAtomic(navHome, spooled, nowMs) : null;
    const additionalContext = contextParts.join('\n');
    const stdoutJson = additionalContext
      ? JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext,
          },
        })
      : null;
    return { stdoutJson, spoolFile, event: cache ? spooled : null };
  }

  if (hookEventName === 'UserPromptSubmit') {
    const rawPrompt = typeof payload.prompt === 'string' ? payload.prompt : '';
    const mentionedItemId =
      ITEM_MENTION_RE.exec(rawPrompt)?.[1]?.toUpperCase() ??
      ITEM_MENTION_RE.exec(ws.branch ?? '')?.[1]?.toUpperCase() ??
      null;
    const ruleLines = cache?.inlineRules
      ? scoreCachedRules(cache.inlineRules, `${rawPrompt}\n${ws.branch ?? ''}`)
      : '';

    const spooled: SpooledHookEvent = {
      version: 1,
      kind: 'prompt_submit',
      harness,
      hookEventName,
      sessionId: rawSessionId,
      cwd: rawCwd,
      checkoutRoot: ws.checkoutRoot,
      mainRepoRoot: ws.mainRepoRoot,
      branch: ws.branch,
      headSha: ws.headSha,
      projectKey: cache?.projectKey ?? null,
      timestamp,
      ...(transcriptPath ? { transcriptPath } : {}),
      promptExcerpt: stripPromptControlChars(redactCredentials(rawPrompt.trim())).slice(0, 240),
      mentionedItemId,
    };
    const spoolFile = cache ? writeSpoolEventAtomic(navHome, spooled, nowMs) : null;
    const stdoutJson = ruleLines
      ? JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: `[NavMark Guardrails]\n${ruleLines}`,
          },
        })
      : null;
    return { stdoutJson, spoolFile, event: cache ? spooled : null };
  }

  if (hookEventName === 'PostToolUse' || hookEventName === 'PostToolUseFailure') {
    const toolName = typeof payload.tool_name === 'string' ? payload.tool_name.trim() : '';
    if (!toolName || IGNORED_NOISE_TOOLS.has(toolName)) {
      return { stdoutJson: null, spoolFile: null, event: null };
    }
    const toolInput =
      payload.tool_input && typeof payload.tool_input === 'object' && !Array.isArray(payload.tool_input)
        ? (payload.tool_input as Record<string, unknown>)
        : {};

    if (READ_PROBE_TOOLS.has(toolName) || SEARCH_PROBE_TOOLS.has(toolName)) {
      const toolCategory: 'read' | 'search' = READ_PROBE_TOOLS.has(toolName) ? 'read' : 'search';
      const pathHashes = extractProbePathHashes(toolInput, ws.checkoutRoot);
      const spooled: SpooledHookEvent = {
        version: 1,
        kind: 'tool_probe',
        harness,
        sessionId: rawSessionId,
        checkoutRoot: ws.checkoutRoot,
        ...(ws.mainRepoRoot !== ws.checkoutRoot ? { mainRepoRoot: ws.mainRepoRoot } : {}),
        ...(ws.branch ? { branch: ws.branch } : {}),
        ...(cache?.projectKey ? { projectKey: cache.projectKey } : {}),
        timestamp,
        ...(transcriptPath ? { transcriptPath } : {}),
        toolName,
        toolCategory,
        ...(pathHashes.length > 0 ? { pathHashes } : {}),
        ...(hookEventName === 'PostToolUseFailure' ? { isFailureEvent: true } : {}),
      };
      const spoolFile = writeSpoolEventAtomic(navHome, spooled, nowMs);
      return { stdoutJson: null, spoolFile, event: spooled };
    }

    if (FILE_EDIT_TOOLS.has(toolName)) {
      const filePaths = extractEditedPaths(toolName, toolInput);
      const pathHashes = filePaths.map((fp) => normalizeRepoRelPathHash(fp, ws.checkoutRoot));
      if (hookEventName === 'PostToolUseFailure') {
        const spooled: SpooledHookEvent = {
          version: 1,
          kind: 'edit_failure',
          harness,
          hookEventName,
          sessionId: rawSessionId,
          cwd: rawCwd,
          checkoutRoot: ws.checkoutRoot,
          mainRepoRoot: ws.mainRepoRoot,
          branch: ws.branch,
          headSha: ws.headSha,
          projectKey: cache?.projectKey ?? null,
          timestamp,
          ...(transcriptPath ? { transcriptPath } : {}),
          toolName,
          ...(pathHashes.length > 0 ? { pathHashes } : {}),
          isFailureEvent: true,
        };
        const spoolFile = writeSpoolEventAtomic(navHome, spooled, nowMs);
        return { stdoutJson: null, spoolFile, event: spooled };
      }
      const spooled: SpooledHookEvent = {
        version: 1,
        kind: 'file_edit',
        harness,
        hookEventName,
        sessionId: rawSessionId,
        cwd: rawCwd,
        checkoutRoot: ws.checkoutRoot,
        mainRepoRoot: ws.mainRepoRoot,
        branch: ws.branch,
        headSha: ws.headSha,
        projectKey: cache?.projectKey ?? null,
        timestamp,
        ...(transcriptPath ? { transcriptPath } : {}),
        toolName,
        ...(pathHashes.length > 0 ? { pathHashes } : {}),
        filePaths,
      };
      const spoolFile = writeSpoolEventAtomic(navHome, spooled, nowMs);
      return { stdoutJson: null, spoolFile, event: spooled };
    }

    if (COMMAND_EXEC_TOOLS.has(toolName)) {
      const cmdSummary = extractCommandSummary(
        toolInput,
        payload.tool_response ?? payload.error,
        hookEventName === 'PostToolUseFailure',
      );
      if (!cmdSummary.command) {
        return { stdoutJson: null, spoolFile: null, event: null };
      }
      const cmdCwd =
        typeof toolInput.cwd === 'string' && toolInput.cwd.trim()
          ? toolInput.cwd.trim()
          : typeof toolInput.workdir === 'string' && toolInput.workdir.trim()
            ? toolInput.workdir.trim()
            : rawCwd;

      const spooled: SpooledHookEvent = {
        version: 1,
        kind: 'command_exec',
        harness,
        hookEventName,
        sessionId: rawSessionId,
        cwd: cmdCwd,
        checkoutRoot: ws.checkoutRoot,
        mainRepoRoot: ws.mainRepoRoot,
        branch: ws.branch,
        headSha: ws.headSha,
        projectKey: cache?.projectKey ?? null,
        timestamp,
        ...(transcriptPath ? { transcriptPath } : {}),
        command: cmdSummary.command,
        exitCode: cmdSummary.exitCode,
        isFailureEvent: cmdSummary.isFailureEvent,
        hasPassAssertion: cmdSummary.hasPassAssertion,
        hasFailAssertion: cmdSummary.hasFailAssertion,
        outputExcerpt: cmdSummary.outputExcerpt,
      };
      const spoolFile = writeSpoolEventAtomic(navHome, spooled, nowMs);
      return { stdoutJson: null, spoolFile, event: spooled };
    }

    return { stdoutJson: null, spoolFile: null, event: null };
  }

  if (hookEventName === 'Stop') {
    const rawLastMsg =
      typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
    const spooled: SpooledHookEvent = {
      version: 1,
      kind: 'session_stop',
      harness,
      hookEventName,
      sessionId: rawSessionId,
      cwd: rawCwd,
      checkoutRoot: ws.checkoutRoot,
      mainRepoRoot: ws.mainRepoRoot,
      branch: ws.branch,
      headSha: ws.headSha,
      projectKey: cache?.projectKey ?? null,
      timestamp,
      ...(transcriptPath ? { transcriptPath } : {}),
      lastAssistantExcerpt: rawLastMsg
        ? stripPromptControlChars(redactCredentials(rawLastMsg.trim())).slice(0, 360)
        : null,
    };
    const spoolFile = writeSpoolEventAtomic(navHome, spooled, nowMs);
    return { stdoutJson: null, spoolFile, event: spooled };
  }

  if (hookEventName === 'GitPostCommit') {
    const spooled: SpooledHookEvent = {
      version: 1,
      kind: 'git_commit',
      harness: 'git',
      hookEventName,
      sessionId: `git-${ws.headSha?.slice(0, 12) ?? nowMs}`,
      cwd: rawCwd,
      checkoutRoot: ws.checkoutRoot,
      mainRepoRoot: ws.mainRepoRoot,
      branch: ws.branch,
      headSha: ws.headSha,
      projectKey: cache?.projectKey ?? null,
      timestamp,
    };
    const spoolFile = writeSpoolEventAtomic(navHome, spooled, nowMs);
    return { stdoutJson: null, spoolFile, event: spooled };
  }

  return { stdoutJson: null, spoolFile: null, event: null };
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 4 * 1024 * 1024;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (totalBytes < maxBytes) {
      chunks.push(buf.subarray(0, maxBytes - totalBytes));
    }
    totalBytes += buf.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}

const invokedScript = process.argv[1] ? basename(process.argv[1]) : '';
const selfScript = basename(fileURLToPath(import.meta.url));
if (
  invokedScript === 'hook-entry.mjs' ||
  invokedScript === 'hookEntry.js' ||
  invokedScript === 'hookEntry.ts' ||
  invokedScript === selfScript
) {
  const eventArg = process.argv[2]?.trim() || undefined;
  readAllStdin()
    .then((raw) => {
      const res = processHookEvent(raw, { eventOverride: eventArg });
      if (res.stdoutJson) {
        process.stdout.write(`${res.stdoutJson}\n`);
      }
      process.exit(0);
    })
    .catch(() => {
      // Never block or break the user's coding agent on hook errors
      process.exit(0);
    });
}
