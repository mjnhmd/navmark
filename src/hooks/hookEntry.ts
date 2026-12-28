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

if (
  process.env.NAVMARK_ACTIVE_PIPELINE === '1' &&
  /(?:^|[\\/])(hook-entry\.mjs|hookEntry\.[jt]s)$/.test(process.argv[1] ?? '')
) {
  if ((process.argv[2] ?? '').startsWith('Antigravity')) {
    process.stdout.write('{}\n');
  }
  process.exit(0);
}

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import { tokenizeSearchText } from '../indexer/chunks.js';
import { redactCredentials, stripPromptControlChars } from '../shared/redactor.js';
import { evaluateContextPressure } from './contextPressure.js';
import { resolveGitWorkspaceFast, type FastGitWorkspaceInfo } from './gitFast.js';
import { logHookError } from './hookErrorLog.js';
import {
  appendHotSessionEvent,
  buildPostCompactionRecall,
  computeCommandErrorKey,
  computeEditErrorKey,
  foldHotSessionState,
  needsHotStateFoldForPrompt,
  normalizeHotRelPath,
  readSessionBindingProjection,
  renderCompactionStateBlock,
  saveHotSessionCursor,
  type FastProjectActiveItemSummary,
} from './sessionHotState.js';

export type SpooledHookEventKind =
  | 'session_start'
  | 'prompt_submit'
  | 'tool_probe'
  | 'file_edit'
  | 'edit_failure'
  | 'command_exec'
  | 'pre_compact'
  | 'session_recall'
  | 'session_stop'
  | 'turn_idle'
  | 'git_commit';

export interface SpooledHookEvent {
  version: 1;
  kind: SpooledHookEventKind;
  harness: 'claude-code' | 'codex' | 'gemini-cli' | 'antigravity' | 'git' | 'generic';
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
  injectedRuleIds?: number[];
  injectedRuleCueScores?: Record<number, number>;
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
  activeItemSummary?: FastProjectActiveItemSummary | null;
  branchItems?: Record<string, FastProjectActiveItemSummary>;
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

const HOST_SYSTEM_ENVELOPE_RE =
  /^\s*<(task-notification|agent-message|system-reminder|teammate-message)\b[\s\S]*<\/\1>\s*$/i;

const PASS_ASSERTION_RE =
  /(?:\b\d+\s+passed\b|Test Files\s+\d+\s+passed|All tests passed|BUILD SUCCESSFUL|No issues found!|0 errors|\bPASS\b\s+\S+|\bok\b\s+\S+\s+\d+(?:\.\d+)?s)/i;
const FAIL_ASSERTION_RE =
  /(?:\b[1-9]\d*\s+failed\b|Test Files\s+[1-9]\d*\s+failed|BUILD FAILED|ERR!|error TS\d+|AssertionError|\bFAIL\b\s+\S+|panicked at)/i;
const ITEM_MENTION_RE = /\b((?:BUG|REQ)-\d{3,6})\b/i;

const SLASH_MAINTENANCE_COMMAND_RE = /^\/(?:compact|clear|reset)\b/i;

const IGNORED_NOISE_TOOLS = new Set([
  'WebSearch',
  'WebFetch',
  'TodoWrite',
]);
const READ_PROBE_TOOLS = new Set(['Read', 'read_file', 'view_file']);
const SEARCH_PROBE_TOOLS = new Set([
  'Grep',
  'Glob',
  'LS',
  'grep_search',
  'glob',
  'list_directory',
  'find_by_name',
  'list_dir',
]);
const FILE_EDIT_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'apply_patch',
  'write_file',
  'replace',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);
const COMMAND_EXEC_TOOLS = new Set([
  'Bash',
  'exec_command',
  'shell',
  'run_shell_command',
  'run_command',
  'mcp_context-mode_ctx_execute',
  'mcp__context-mode__ctx_execute',
]);
const GEMINI_ONLY_EVENTS = new Set(['PreCompress', 'AfterTool', 'BeforeAgent', 'AfterAgent']);
const GEMINI_ONLY_TOOLS = new Set([
  'run_shell_command',
  'write_file',
  'replace',
  'read_file',
  'grep_search',
  'glob',
  'list_directory',
  'mcp_context-mode_ctx_execute',
]);
const ANTIGRAVITY_ONLY_EVENTS = new Set([
  'AntigravitySessionStart',
  'AntigravityPreInvocation',
  'AntigravityPostToolUse',
  'AntigravityStop',
  'PreInvocation',
]);
const ANTIGRAVITY_ONLY_TOOLS = new Set([
  'run_command',
  'edit_file',
  'view_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'find_by_name',
  'list_dir',
]);
const CODEX_ONLY_TOOLS = new Set(['apply_patch', 'exec_command']);
const CODEX_TRANSCRIPT_RE = /(?:^|[\\/])\.codex[\\/]|(?:^|[\\/])rollout-\d{4}-\d{2}-\d{2}T/i;
const VALID_ENV_HARNESSES = new Set(['claude-code', 'codex', 'gemini-cli', 'antigravity']);

function isContextModeExecuteTool(toolName: string): boolean {
  return (
    toolName === 'mcp__context-mode__ctx_execute' || toolName === 'mcp_context-mode_ctx_execute'
  );
}

function isToolPayloadFailure(hookEventName: string, payload: Record<string, unknown>): boolean {
  if (hookEventName === 'PostToolUseFailure') return true;
  if (typeof payload.error === 'string' ? payload.error.trim().length > 0 : Boolean(payload.error)) {
    return true;
  }
  const resp = payload.tool_response;
  if (!resp || typeof resp !== 'object' || Array.isArray(resp)) return false;
  const r = resp as Record<string, unknown>;
  if (r.is_error === true || r.isError === true || r.interrupted === true) return true;
  if (r.error) return true;
  if (typeof r.status === 'string' && r.status.toLowerCase() === 'error') return true;
  return false;
}

function normalizeIncomingHookEvent(rawEvent: string): {
  canonicalEvent: string;
  replyEventName: string;
  fromGeminiEvent: boolean;
  fromAntigravityEvent: boolean;
} {
  switch (rawEvent) {
    case 'PreCompress':
      return {
        canonicalEvent: 'PreCompact',
        replyEventName: 'PreCompress',
        fromGeminiEvent: true,
        fromAntigravityEvent: false,
      };
    case 'AfterTool':
      return {
        canonicalEvent: 'PostToolUse',
        replyEventName: 'AfterTool',
        fromGeminiEvent: true,
        fromAntigravityEvent: false,
      };
    case 'BeforeAgent':
      return {
        canonicalEvent: 'UserPromptSubmit',
        replyEventName: 'BeforeAgent',
        fromGeminiEvent: true,
        fromAntigravityEvent: false,
      };
    case 'AfterAgent':
      return {
        canonicalEvent: 'Stop',
        replyEventName: 'AfterAgent',
        fromGeminiEvent: true,
        fromAntigravityEvent: false,
      };
    case 'AntigravitySessionStart':
      return {
        canonicalEvent: 'SessionStart',
        replyEventName: 'SessionStart',
        fromGeminiEvent: false,
        fromAntigravityEvent: true,
      };
    case 'AntigravityPreInvocation':
    case 'PreInvocation':
      return {
        canonicalEvent: 'UserPromptSubmit',
        replyEventName: 'PreInvocation',
        fromGeminiEvent: false,
        fromAntigravityEvent: true,
      };
    case 'AntigravityPostToolUse':
      return {
        canonicalEvent: 'PostToolUse',
        replyEventName: 'PostToolUse',
        fromGeminiEvent: false,
        fromAntigravityEvent: true,
      };
    case 'AntigravityStop':
      return {
        canonicalEvent: 'Stop',
        replyEventName: 'Stop',
        fromGeminiEvent: false,
        fromAntigravityEvent: true,
      };
    default:
      return {
        canonicalEvent: rawEvent,
        replyEventName: rawEvent,
        fromGeminiEvent: false,
        fromAntigravityEvent: false,
      };
  }
}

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
  for (const key of [
    'file_path',
    'path',
    'target_file',
    'notebook_path',
    'pattern',
    'glob',
    'Path',
    'TargetFile',
    'AbsolutePath',
    'SearchPath',
    'SearchDirectory',
    'DirectoryPath',
    'Pattern',
  ]) {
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
      } catch (err) {
        logHookError(navHome, { stage: 'load_fast_cache', error: err });
        // try next candidate
      }
    }
  }
  return null;
}

const HOOK_INLINE_CUE_THRESHOLD = 3.5;
const HOOK_ASCII_TECH_TOKEN_RE = /^[a-z0-9_]+$/;
const HOOK_NOISE_GLOB_RE =
  /(?:^|\/)(?:\.ds_store|thumbs\.db|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|podfile\.lock|pubspec\.lock|node_modules|dist|build|\.git|\.gradle)(?:\/|$)/i;
const HOOK_GENERIC_STOPWORDS = new Set([
  'fix', 'bug', 'error', 'errors', 'issue', 'issues', 'update', 'check', 'test', 'tests',
  'state', 'status', 'data', 'page', 'code', 'config', 'file', 'files', 'build', 'run',
  '修复', '问题', '异常', '错误', '失败', '优化', '处理', '支持', '页面', '状态', '数据',
  '配置', '代码', '测试', '逻辑', '版本', '接口', '日志', '方法', '功能', '模块', '链路',
]);

interface ScoredCachedRulesResult {
  text: string;
  ruleIds: number[];
  cueScores: Record<number, number>;
}

function scoreCachedRules(
  rules: readonly CachedProjectRule[],
  queryText: string,
  maxRules = 3,
  maxChars = 450,
): ScoredCachedRulesResult {
  if (!rules.length || !queryText.trim()) return { text: '', ruleIds: [], cueScores: {} };
  const lower = queryText.toLowerCase();
  const tokens = tokenizeSearchText(queryText).slice(0, 60);

  const scored: Array<{ rule: CachedProjectRule; score: number }> = [];
  for (const rule of rules) {
    let score = 0;
    let globMatched = false;
    for (const glob of rule.cueGlobs ?? []) {
      const g = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\*+/g, '').trim().toLowerCase();
      if (g.length >= 3 && !HOOK_NOISE_GLOB_RE.test(g) && lower.includes(g)) {
        score += 3;
        globMatched = true;
      }
    }
    const cueHay = `${rule.cue ?? ''} ${rule.title}`.toLowerCase();
    const actHay = (rule.action ?? '').toLowerCase();
    let cueAsciiTechMatches = 0;
    let cueTokenMatches = 0;
    for (const tok of tokens) {
      if (tok.length < 2) continue;
      const isGeneric = HOOK_GENERIC_STOPWORDS.has(tok);
      if (cueHay.includes(tok)) {
        if (isGeneric) {
          score += 0.25;
          continue;
        }
        score += tok.length >= 4 ? 1.5 : 1.0;
        cueTokenMatches += 1;
        if (tok.length >= 4 && HOOK_ASCII_TECH_TOKEN_RE.test(tok)) {
          cueAsciiTechMatches += 1;
        }
      } else if (!isGeneric && actHay.includes(tok) && tok.length >= 4) {
        score += 0.5;
      }
    }
    const hasStrongAnchor =
      globMatched || cueAsciiTechMatches >= 1 || cueTokenMatches >= 2;
    if (score >= HOOK_INLINE_CUE_THRESHOLD && hasStrongAnchor) {
      scored.push({ rule, score: Number(score.toFixed(2)) });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.rule.id - b.rule.id);
  const lines: string[] = [];
  const ruleIds: number[] = [];
  const cueScores: Record<number, number> = {};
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
    ruleIds.push(entry.rule.id);
    cueScores[entry.rule.id] = entry.score;
    usedChars += line.length + 1;
  }
  return { text: lines.join('\n'), ruleIds, cueScores };
}

function writeSpoolEventAtomic(
  navHome: string,
  event: SpooledHookEvent,
  nowMs: number,
): string | null {
  try {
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
    renameSync(tmpPath, finalPath);
    return finalPath;
  } catch (err) {
    logHookError(navHome, { stage: 'write_spool', event: event.kind, error: err, nowMs });
    return null;
  }
}

function extractEditedPaths(toolName: string, toolInput: Record<string, unknown>): string[] {
  const paths = new Set<string>();
  for (const key of [
    'file_path',
    'path',
    'target_file',
    'notebook_path',
    'Path',
    'TargetFile',
    'AbsolutePath',
  ]) {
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

function stringifyGeminiContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .slice(0, 12)
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          if (typeof obj.text === 'string') return obj.text;
          if (typeof obj.content === 'string') return obj.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.message === 'string') return obj.message;
    if (typeof obj.text === 'string') return obj.text;
  }
  return '';
}

function extractCommandSummary(
  toolName: string,
  toolInput: Record<string, unknown>,
  toolResponse: unknown,
  isFailureHook: boolean,
): {
  rawCommand: string;
  command: string;
  exitCode: number | null;
  isFailureEvent: boolean;
  hasPassAssertion: boolean;
  hasFailAssertion: boolean;
  outputExcerpt: string | null;
} {
  let rawCmd = '';
  if (isContextModeExecuteTool(toolName)) {
    const lang =
      typeof toolInput.language === 'string' && toolInput.language.trim()
        ? toolInput.language.trim().slice(0, 24)
        : 'script';
    const intent =
      typeof toolInput.intent === 'string' && toolInput.intent.trim()
        ? toolInput.intent.trim()
        : typeof toolInput.command === 'string' && toolInput.command.trim()
          ? toolInput.command.trim()
          : typeof toolInput.code === 'string'
            ? toolInput.code
                .split('\n')
                .map((l) => l.trim())
                .find((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//')) ?? ''
            : '';
    const conciseIntent = intent.replace(/\s+/g, ' ').trim().slice(0, 180);
    rawCmd = conciseIntent ? `ctx_execute(${lang}): ${conciseIntent}` : `ctx_execute(${lang})`;
  } else {
    rawCmd =
      typeof toolInput.command === 'string'
        ? toolInput.command
        : typeof toolInput.CommandLine === 'string'
          ? toolInput.CommandLine
          : typeof toolInput.cmd === 'string'
            ? toolInput.cmd
            : Array.isArray(toolInput.command)
              ? toolInput.command.map((x) => String(x)).join(' ')
              : '';
  }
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
  let exitCode = rawExit !== null && Number.isInteger(rawExit) ? rawExit : null;

  const combinedOut =
    typeof toolResponse === 'string'
      ? toolResponse
      : [
          typeof respObj?.stdout === 'string' ? respObj.stdout : '',
          typeof respObj?.stderr === 'string' ? respObj.stderr : '',
          typeof respObj?.output === 'string' ? respObj.output : '',
          respObj?.llmContent !== undefined ? stringifyGeminiContent(respObj.llmContent) : '',
          respObj?.returnDisplay !== undefined ? stringifyGeminiContent(respObj.returnDisplay) : '',
          respObj?.error !== undefined ? stringifyGeminiContent(respObj.error) : '',
        ]
          .filter(Boolean)
          .join('\n');

  // Scan bounded tail window in memory, then discard full stdout/stderr before disk write
  const boundedWindow =
    combinedOut.length > 16_384 ? combinedOut.slice(-16_384) : combinedOut;

  // I3: When Gemini CLI returns exit code only in textual llmContent/returnDisplay, parse it
  // (keeping structured exitCode/exit_code/returncode highest priority).
  if (exitCode === null) {
    const exitMatch =
      /(?:^|\n)\s*(?:Command exited with code|Process exited with code|Exit\s*Code)\s*[:=]?\s*(-?\d+)\b/i.exec(
        boundedWindow,
      );
    if (exitMatch?.[1]) {
      const parsed = Number(exitMatch[1]);
      if (Number.isInteger(parsed)) exitCode = parsed;
    }
  }

  const interrupted = respObj?.interrupted === true;
  const hasGeminiError =
    Boolean(respObj?.error) ||
    (typeof respObj?.status === 'string' && respObj.status.toLowerCase() === 'error');
  const isErrorFlag = respObj?.is_error === true || respObj?.isError === true || hasGeminiError;
  const isFailureEvent =
    isFailureHook || interrupted || isErrorFlag || (exitCode !== null && exitCode !== 0);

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
    rawCommand: rawCmd.trim(),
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
  harnessOverride?: 'claude-code' | 'codex' | 'gemini-cli' | 'antigravity' | 'git' | 'generic';
  navmarkHome?: string;
  cwdOverride?: string;
  nowMs?: number;
}

export interface ProcessHookResult {
  stdoutJson: string | null;
  spoolFile: string | null;
  event: SpooledHookEvent | null;
}

function formatContextStdout(
  isAntigravity: boolean,
  replyEventName: string,
  additionalContext: string,
): string | null {
  if (isAntigravity) {
    if (!additionalContext) return '{}';
    return JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: additionalContext,
          },
        },
      ],
    });
  }
  return additionalContext
    ? JSON.stringify({
        hookSpecificOutput: {
          hookEventName: replyEventName,
          additionalContext,
        },
      })
    : null;
}

export function processHookEvent(
  rawStdin: string,
  options: ProcessHookOptions = {},
): ProcessHookResult {
  const isAntigravityOverride =
    options.harnessOverride === 'antigravity' ||
    Boolean(options.eventOverride && ANTIGRAVITY_ONLY_EVENTS.has(options.eventOverride.trim()));
  const noopStdout = (isAgy: boolean): string | null => (isAgy ? '{}' : null);

  if (process.env.NAVMARK_ACTIVE_PIPELINE === '1') {
    return { stdoutJson: noopStdout(isAntigravityOverride), spoolFile: null, event: null };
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

  const rawEventName =
    options.eventOverride?.trim() ||
    (typeof payload.hook_event_name === 'string' && payload.hook_event_name.trim()) ||
    (typeof payload.hookEventName === 'string' && payload.hookEventName.trim()) ||
    (typeof payload.event === 'string' && payload.event.trim()) ||
    '';
  if (!rawEventName) {
    return { stdoutJson: noopStdout(isAntigravityOverride), spoolFile: null, event: null };
  }
  const {
    canonicalEvent: hookEventName,
    replyEventName,
    fromGeminiEvent,
    fromAntigravityEvent,
  } = normalizeIncomingHookEvent(rawEventName);

  const rawToolCall =
    payload.toolCall && typeof payload.toolCall === 'object' && !Array.isArray(payload.toolCall)
      ? (payload.toolCall as Record<string, unknown>)
      : null;
  const rawToolNameForDetect =
    (typeof payload.tool_name === 'string' && payload.tool_name.trim()) ||
    (typeof rawToolCall?.name === 'string' && rawToolCall.name.trim()) ||
    '';

  const transcriptPath = extractTranscriptPath(payload);

  const envHarnessRaw = process.env.NAVMARK_HARNESS?.trim();
  const envHarness =
    envHarnessRaw && VALID_ENV_HARNESSES.has(envHarnessRaw)
      ? (envHarnessRaw as SpooledHookEvent['harness'])
      : undefined;

  const isAntigravityHint =
    fromAntigravityEvent ||
    ANTIGRAVITY_ONLY_EVENTS.has(rawEventName) ||
    ANTIGRAVITY_ONLY_TOOLS.has(rawToolNameForDetect) ||
    typeof payload.conversationId === 'string' ||
    rawToolCall !== null;

  const isGeminiHint =
    !isAntigravityHint &&
    (fromGeminiEvent ||
      GEMINI_ONLY_EVENTS.has(rawEventName) ||
      GEMINI_ONLY_TOOLS.has(rawToolNameForDetect) ||
      Boolean(process.env.GEMINI_CLI || process.env.GEMINI_EXTENSION_PATH));

  const isCodexHint =
    !isAntigravityHint &&
    !isGeminiHint &&
    (Boolean(
      process.env.CODEX_SANDBOX ||
        process.env.CODEX_HOME ||
        process.env.CODEX_THREAD_ID ||
        process.env.CODEX_CLI,
    ) ||
      (typeof payload.thread_id === 'string' && payload.thread_id.trim().length > 0) ||
      CODEX_ONLY_TOOLS.has(rawToolNameForDetect) ||
      (transcriptPath !== null && CODEX_TRANSCRIPT_RE.test(transcriptPath)));

  const harness: SpooledHookEvent['harness'] =
    options.harnessOverride ??
    envHarness ??
    (hookEventName.startsWith('Git')
      ? 'git'
      : isAntigravityHint
        ? 'antigravity'
        : isGeminiHint
          ? 'gemini-cli'
          : isCodexHint
            ? 'codex'
            : 'claude-code');

  const isAntigravityProtocol = harness === 'antigravity' || fromAntigravityEvent;

  // Antigravity PreInvocation fires before EVERY model call in a turn (0, 1, 2...).
  // Gate turn-level context injection & prompt spooling strictly on invocationNum === 0.
  if (
    isAntigravityProtocol &&
    hookEventName === 'UserPromptSubmit' &&
    typeof payload.invocationNum === 'number' &&
    payload.invocationNum > 0
  ) {
    return { stdoutJson: '{}', spoolFile: null, event: null };
  }

  const navHome = resolveNavmarkHome(options.navmarkHome);
  const cwdCandidates: string[] = [];
  if (options.cwdOverride?.trim()) cwdCandidates.push(options.cwdOverride.trim());
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) cwdCandidates.push(payload.cwd.trim());
  if (Array.isArray(payload.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      if (typeof wp === 'string' && wp.trim()) cwdCandidates.push(wp.trim());
    }
  }
  if (cwdCandidates.length === 0) cwdCandidates.push(process.cwd());

  let rawCwd = cwdCandidates[0]!;
  let ws: FastGitWorkspaceInfo | null = null;
  let cache: FastProjectCachePayload | null = null;
  for (const candidateCwd of cwdCandidates) {
    const resolvedWs = resolveGitWorkspaceFast(candidateCwd);
    if (!resolvedWs) continue;
    const candidateCache = loadFastProjectCache(navHome, resolvedWs);
    if (!ws) {
      rawCwd = candidateCwd;
      ws = resolvedWs;
      cache = candidateCache;
    }
    if (candidateCache) {
      rawCwd = candidateCwd;
      ws = resolvedWs;
      cache = candidateCache;
      break;
    }
  }
  if (!ws) {
    return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile: null, event: null };
  }

  const nowMs = options.nowMs ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();

  const rawSessionId =
    (typeof payload.session_id === 'string' && payload.session_id.trim()) ||
    (typeof payload.sessionId === 'string' && payload.sessionId.trim()) ||
    (typeof payload.conversationId === 'string' && payload.conversationId.trim()) ||
    (typeof payload.thread_id === 'string' && payload.thread_id.trim()) ||
    `passive-${harness}-${createHash('sha256').update(`${ws.checkoutRoot}:${ws.branch ?? 'HEAD'}`).digest('hex').slice(0, 12)}`;

  const resolveCacheItemHint = (): {
    branchItem: FastProjectActiveItemSummary | null;
    candidateItem: FastProjectActiveItemSummary | null;
  } => {
    const branchItem =
      ws.branch && cache?.branchItems && cache.branchItems[ws.branch]
        ? cache.branchItems[ws.branch]!
        : null;
    const candidateItem: FastProjectActiveItemSummary | null =
      cache?.activeItemSummary ??
      (cache?.activeItemId
        ? {
            id: cache.activeItemId,
            title: cache.activeItemTitle ?? cache.activeItemId,
            status: 'developing',
            latestProgress: null,
            nextStep: null,
            blockedReason: null,
            staleOrFailedChecks: [],
          }
        : null);
    return { branchItem, candidateItem };
  };

  if (hookEventName === 'PreCompact') {
    appendHotSessionEvent(navHome, harness, rawSessionId, {
      kind: 'pre_compact',
      summary: `PreCompact triggered on ${ws.branch ?? 'HEAD'}`,
      nowMs,
    });
    const spooled: SpooledHookEvent = {
      version: 1,
      kind: 'pre_compact',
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
    };
    const spoolFile = writeSpoolEventAtomic(navHome, spooled, nowMs);
    return { stdoutJson: null, spoolFile, event: spooled };
  }

  if (hookEventName === 'SessionStart') {
    const isCompactResume = payload.source === 'compact' || payload.reason === 'compact';
    const branchMention = ITEM_MENTION_RE.exec(ws.branch ?? '')?.[1]?.toUpperCase() ?? null;
    const matchedRules = cache?.inlineRules
      ? scoreCachedRules(
          cache.inlineRules,
          `${ws.branch ?? ''} ${cache.activeItemTitle ?? ''}`,
        )
      : { text: '', ruleIds: [], cueScores: {} };
    const ruleLines = matchedRules.text;

    const contextParts: string[] = [];

    if (isCompactResume) {
      const folded = foldHotSessionState(navHome, harness, rawSessionId, nowMs);
      const hadPendingPreCompact = folded.cursor.compactEpoch > folded.cursor.injectedEpoch;
      if (!hadPendingPreCompact) {
        folded.cursor.compactEpoch += 1;
        folded.cursor.boundaryTsMs = nowMs;
      }
      if (folded.cursor.injectedEpoch < folded.cursor.compactEpoch) {
        const binding = readSessionBindingProjection(navHome, harness, rawSessionId);
        const { branchItem, candidateItem } = resolveCacheItemHint();
        const rendered = renderCompactionStateBlock({
          projectKey: cache?.projectKey ?? null,
          branch: ws.branch,
          snapshot: folded.snapshot,
          boundaryTsMs: folded.cursor.boundaryTsMs,
          binding,
          branchItem,
          candidateItem,
        });
        folded.cursor.injectedEpoch = folded.cursor.compactEpoch;
        if (rendered.surfacedIds.length > 0) {
          folded.cursor.recalledIds = [...folded.cursor.recalledIds, ...rendered.surfacedIds];
        }
        if (folded.persisted) {
          saveHotSessionCursor(navHome, harness, rawSessionId, folded.cursor);
        }
        if (rendered.block) {
          contextParts.push(rendered.block);
        }
        // If SessionStart(compact) arrived without a preceding PreCompact hook, emit one compaction metric event
        if (!hadPendingPreCompact) {
          writeSpoolEventAtomic(
            navHome,
            {
              version: 1,
              kind: 'pre_compact',
              harness,
              hookEventName: 'SessionStart:compact',
              sessionId: rawSessionId,
              cwd: rawCwd,
              checkoutRoot: ws.checkoutRoot,
              mainRepoRoot: ws.mainRepoRoot,
              branch: ws.branch,
              headSha: ws.headSha,
              projectKey: cache?.projectKey ?? null,
              timestamp,
            },
            nowMs,
          );
        }
      }
    }

    if (cache) {
      const itemHint = branchMention
        ? `Active branch item: ${branchMention}`
        : cache.activeItemId
          ? `Recent open item: ${cache.activeItemId}${cache.activeItemTitle ? ` (${stripPromptControlChars(redactCredentials(cache.activeItemTitle)).slice(0, 80)})` : ''}`
          : '';
      if (!isCompactResume) {
        const metaParts: string[] = [];
        if (itemHint) metaParts.push(itemHint);
        const rulesCount = cache.inlineRules?.length ?? 0;
        if (rulesCount > 0) metaParts.push(`${rulesCount} active guardrail(s)`);
        const checksCount = cache.trustedCommands?.length ?? 0;
        if (checksCount > 0) metaParts.push(`${checksCount} trusted check(s)`);
        if (metaParts.length === 0) metaParts.push('Indexed project');
        contextParts.push(
          `[NavMark ${cache.projectKey}] ${metaParts.join(' · ')} — call navmark_context for topics/rules/history before multi-file changes.`,
        );
      }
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
      ...(matchedRules.ruleIds.length > 0
        ? {
            injectedRuleIds: matchedRules.ruleIds,
            injectedRuleCueScores: matchedRules.cueScores,
          }
        : {}),
    };
    const spoolFile = cache ? writeSpoolEventAtomic(navHome, spooled, nowMs) : null;
    const additionalContext = contextParts.join('\n');
    const stdoutJson = formatContextStdout(isAntigravityProtocol, 'SessionStart', additionalContext);
    return { stdoutJson, spoolFile, event: cache ? spooled : null };
  }

  if (hookEventName === 'UserPromptSubmit') {
    const rawPrompt =
      typeof payload.prompt === 'string'
        ? payload.prompt
        : typeof payload.user_prompt === 'string'
          ? payload.user_prompt
          : typeof payload.lastUserInput === 'string'
            ? payload.lastUserInput
            : typeof payload.message === 'string'
              ? payload.message
              : '';
    if (
      HOST_SYSTEM_ENVELOPE_RE.test(rawPrompt) ||
      SLASH_MAINTENANCE_COMMAND_RE.test(rawPrompt.trim())
    ) {
      return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile: null, event: null };
    }

    const mentionedItemId =
      ITEM_MENTION_RE.exec(rawPrompt)?.[1]?.toUpperCase() ??
      ITEM_MENTION_RE.exec(ws.branch ?? '')?.[1]?.toUpperCase() ??
      null;
    const matchedRules = cache?.inlineRules
      ? scoreCachedRules(cache.inlineRules, `${rawPrompt}\n${ws.branch ?? ''}`)
      : { text: '', ruleIds: [], cueScores: {} };
    const ruleLines = matchedRules.text;

    const contextParts: string[] = [];
    let didInjectCompactionBlock = false;
    let currentCompactEpoch = 0;

    // Fast-path check: 0 folds / 0 tokenization when session has never compacted
    if (needsHotStateFoldForPrompt(navHome, harness, rawSessionId)) {
      const folded = foldHotSessionState(navHome, harness, rawSessionId, nowMs);
      currentCompactEpoch = folded.cursor.compactEpoch;
      if (folded.cursor.compactEpoch > folded.cursor.injectedEpoch) {
        // Fallback compaction state delivery (mutually exclusive with Recall on this turn)
        const binding = readSessionBindingProjection(navHome, harness, rawSessionId);
        const { branchItem, candidateItem } = resolveCacheItemHint();
        const rendered = renderCompactionStateBlock({
          projectKey: cache?.projectKey ?? null,
          branch: ws.branch,
          snapshot: folded.snapshot,
          boundaryTsMs: folded.cursor.boundaryTsMs,
          binding,
          branchItem,
          candidateItem,
        });
        folded.cursor.injectedEpoch = folded.cursor.compactEpoch;
        if (rendered.surfacedIds.length > 0) {
          folded.cursor.recalledIds = [...folded.cursor.recalledIds, ...rendered.surfacedIds];
        }
        if (folded.persisted) {
          saveHotSessionCursor(navHome, harness, rawSessionId, folded.cursor);
        }
        if (rendered.block) {
          contextParts.push(rendered.block);
          didInjectCompactionBlock = true;
        }
      } else if (
        folded.cursor.compactEpoch > 0 &&
        folded.cursor.injectedEpoch === folded.cursor.compactEpoch &&
        rawPrompt.trim().length > 0
      ) {
        // Turn-boundary post-compaction recall (<= 800 B, >= 2 distinct tokens, pre-boundary only)
        const recall = buildPostCompactionRecall(folded.snapshot, folded.cursor, rawPrompt);
        if (recall.block && recall.recalledIds.length > 0) {
          folded.cursor.recalledIds = [...folded.cursor.recalledIds, ...recall.recalledIds];
          saveHotSessionCursor(navHome, harness, rawSessionId, folded.cursor);
          contextParts.push(recall.block);
          writeSpoolEventAtomic(
            navHome,
            {
              version: 1,
              kind: 'session_recall',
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
            },
            nowMs,
          );
        }
      }
    }

    if (!didInjectCompactionBlock && transcriptPath) {
      const binding = readSessionBindingProjection(navHome, harness, rawSessionId);
      const { branchItem } = resolveCacheItemHint();
      const pressureItemId =
        mentionedItemId ?? binding?.boundItemId ?? branchItem?.id ?? cache?.activeItemId ?? null;
      const pressure = evaluateContextPressure({
        navmarkHome: navHome,
        harness,
        sessionId: rawSessionId,
        transcriptPath,
        compactEpoch: currentCompactEpoch,
        activeItemId: pressureItemId,
        nowMs,
      });
      if (pressure) {
        contextParts.push(pressure.block);
      }
    }

    // Record current prompt after any pre-boundary fold so it never leaks into pre-compact recall
    const promptEventTs = nowMs + 1;
    if (rawPrompt.trim()) {
      appendHotSessionEvent(navHome, harness, rawSessionId, {
        kind: 'prompt',
        summary: rawPrompt.trim(),
        ...(mentionedItemId ? { ref: `item:${mentionedItemId}` } : {}),
        nowMs: promptEventTs,
      });
    }
    if (mentionedItemId) {
      appendHotSessionEvent(navHome, harness, rawSessionId, {
        kind: 'item_mention',
        summary: `Referenced ${mentionedItemId}`,
        ref: `item:${mentionedItemId}`,
        nowMs: promptEventTs,
      });
    }

    if (ruleLines) {
      contextParts.push(`[NavMark Guardrails]\n${ruleLines}`);
    }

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
      ...(matchedRules.ruleIds.length > 0
        ? {
            injectedRuleIds: matchedRules.ruleIds,
            injectedRuleCueScores: matchedRules.cueScores,
          }
        : {}),
    };
    const spoolFile = cache ? writeSpoolEventAtomic(navHome, spooled, nowMs) : null;
    const additionalContext = contextParts.join('\n');
    const stdoutJson = formatContextStdout(isAntigravityProtocol, replyEventName, additionalContext);
    return { stdoutJson, spoolFile, event: cache ? spooled : null };
  }

  if (hookEventName === 'PostToolUse' || hookEventName === 'PostToolUseFailure') {
    const toolName = rawToolNameForDetect;
    if (!toolName || IGNORED_NOISE_TOOLS.has(toolName)) {
      return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile: null, event: null };
    }
    const toolInput =
      payload.tool_input && typeof payload.tool_input === 'object' && !Array.isArray(payload.tool_input)
        ? (payload.tool_input as Record<string, unknown>)
        : rawToolCall?.args && typeof rawToolCall.args === 'object' && !Array.isArray(rawToolCall.args)
          ? (rawToolCall.args as Record<string, unknown>)
          : {};

    const toolFailed = isToolPayloadFailure(hookEventName, payload);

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
        ...(toolFailed ? { isFailureEvent: true } : {}),
      };
      const spoolFile = writeSpoolEventAtomic(navHome, spooled, nowMs);
      return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile, event: spooled };
    }

    if (FILE_EDIT_TOOLS.has(toolName)) {
      const filePaths = extractEditedPaths(toolName, toolInput);
      const pathHashes = filePaths.map((fp) => normalizeRepoRelPathHash(fp, ws.checkoutRoot));
      if (toolFailed) {
        const failPaths = filePaths.length > 0 ? filePaths : ['unknown'];
        for (const fp of failPaths.slice(0, 5)) {
          const rel = normalizeHotRelPath(fp, ws.checkoutRoot);
          appendHotSessionEvent(navHome, harness, rawSessionId, {
            kind: 'edit_fail',
            path: rel,
            errorKey: computeEditErrorKey(rel),
            summary: `${toolName} failed on ${rel}`,
            nowMs,
          });
        }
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
        return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile, event: spooled };
      }
      for (const fp of filePaths.slice(0, 8)) {
        const rel = normalizeHotRelPath(fp, ws.checkoutRoot);
        appendHotSessionEvent(navHome, harness, rawSessionId, {
          kind: 'edit',
          path: rel,
          errorKey: computeEditErrorKey(rel),
          summary: `Edited ${rel}`,
          nowMs,
        });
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
      return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile, event: spooled };
    }

    if (COMMAND_EXEC_TOOLS.has(toolName)) {
      const cmdSummary = extractCommandSummary(
        toolName,
        toolInput,
        payload.tool_response ?? payload.error,
        toolFailed,
      );
      if (!cmdSummary.command) {
        return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile: null, event: null };
      }
      // Recognize Gemini CLI `dir_path`, Antigravity `Cwd`, plus `cwd`/`workdir`
      const rawSubDir =
        typeof toolInput.cwd === 'string' && toolInput.cwd.trim()
          ? toolInput.cwd.trim()
          : typeof toolInput.Cwd === 'string' && toolInput.Cwd.trim()
            ? toolInput.Cwd.trim()
            : typeof toolInput.workdir === 'string' && toolInput.workdir.trim()
              ? toolInput.workdir.trim()
              : typeof toolInput.dir_path === 'string' && toolInput.dir_path.trim()
                ? toolInput.dir_path.trim()
                : typeof toolInput.dirPath === 'string' && toolInput.dirPath.trim()
                  ? toolInput.dirPath.trim()
                  : '';
      const cmdCwd = rawSubDir ? resolve(rawCwd, rawSubDir) : rawCwd;

      const isCmdFailed =
        cmdSummary.isFailureEvent ||
        (typeof cmdSummary.exitCode === 'number' && cmdSummary.exitCode !== 0) ||
        cmdSummary.hasFailAssertion;
      appendHotSessionEvent(navHome, harness, rawSessionId, {
        kind: isCmdFailed ? 'cmd_fail' : 'cmd_ok',
        errorKey: computeCommandErrorKey(cmdCwd, cmdSummary.rawCommand),
        exitCode: cmdSummary.exitCode,
        summary: cmdSummary.outputExcerpt
          ? `${cmdSummary.command} -> ${cmdSummary.outputExcerpt}`
          : `${cmdSummary.command} (${isCmdFailed ? 'failed' : 'ok'})`,
        nowMs,
      });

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
      return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile, event: spooled };
    }

    return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile: null, event: null };
  }

  if (hookEventName === 'Stop' || hookEventName === 'SessionEnd') {
    const rawLastMsg =
      typeof payload.last_assistant_message === 'string'
        ? payload.last_assistant_message
        : typeof payload.prompt_response === 'string'
          ? payload.prompt_response
          : typeof payload.response === 'string'
            ? payload.response
            : '';
    // Claude Code / Codex fire `Stop` after EVERY assistant turn, not at session end. Settling on
    // it paid a full harvest (3 git subprocesses) per turn and made `settled` flap every turn.
    // Only `SessionEnd` is a true session boundary for them, so `Stop` becomes a lightweight
    // turn marker. Antigravity / Gemini CLI have no `SessionEnd` in their hook surface, so their
    // `Stop` / `AfterAgent` must keep the settle semantics or sessions would never settle.
    const hasSessionEndEvent = harness === 'claude-code' || harness === 'codex';
    const isTurnMarker = hookEventName === 'Stop' && hasSessionEndEvent;
    const spooled: SpooledHookEvent = {
      version: 1,
      kind: isTurnMarker ? 'turn_idle' : 'session_stop',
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
    return { stdoutJson: noopStdout(isAntigravityProtocol), spoolFile, event: spooled };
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

function readAllStdinSyncOrNull(): string | null {
  if (process.stdin.isTTY) return '';
  const maxBytes = 4 * 1024 * 1024;
  const buf = Buffer.allocUnsafe(16 * 1024);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const n = readSync(0, buf, 0, buf.length, null);
      if (n <= 0) break;
      if (totalBytes < maxBytes) {
        const keep = Math.min(n, maxBytes - totalBytes);
        chunks.push(Buffer.from(buf.subarray(0, keep)));
      }
      totalBytes += n;
    }
    return chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EAGAIN') return null;
    return '';
  }
}

async function readAllStdinAsync(): Promise<string> {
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
if (
  invokedScript === 'hook-entry.mjs' ||
  invokedScript === 'hookEntry.js' ||
  invokedScript === 'hookEntry.ts'
) {
  const eventArg = process.argv[2]?.trim() || undefined;
  const runWithRaw = (raw: string) => {
    const res = processHookEvent(raw, { eventOverride: eventArg });
    if (res.stdoutJson) {
      process.stdout.write(`${res.stdoutJson}\n`);
    }
    process.exit(0);
  };
  try {
    const syncRaw = readAllStdinSyncOrNull();
    if (syncRaw !== null) {
      runWithRaw(syncRaw);
    } else {
      readAllStdinAsync()
        .then(runWithRaw)
        .catch((err) => {
          logHookError(undefined, { stage: 'hook_entry_main', event: eventArg, error: err });
          process.exit(0);
        });
    }
  } catch (err) {
    logHookError(undefined, { stage: 'hook_entry_main', event: eventArg, error: err });
    process.exit(0);
  }
}
