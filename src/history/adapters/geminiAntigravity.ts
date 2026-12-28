/**
 * Built-in `HistoryAdapter` for Gemini CLI & Antigravity JSONL transcripts:
 * - `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`
 *   (falls back to `transcript.jsonl` if `transcript_full.jsonl` is absent)
 * - `~/.gemini/tmp/**\/*.jsonl` (standard Gemini CLI local logs)
 */

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type {
  HistoryAdapter,
  NormalizedHistoryEntry,
  SessionMetaAccumulator,
} from '../../shared/pluginSdk.js';
import { looksLikeReviewReplay } from './claudeCode.js';

const MAX_RAW_LINE_BYTES = 2 * 1024 * 1024;

const SKIP_RAW_MARKERS = [
  '"type":"heartbeat"',
  '"type": "heartbeat"',
  '"type":"blob"',
  '"type":"image_data"',
] as const;

async function collectBrainDirs(brainDir: string, results: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const logsDir = join(brainDir, entry.name, '.system_generated', 'logs');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    const compactPath = join(logsDir, 'transcript.jsonl');
    if (existsSync(fullPath)) {
      results.push(fullPath);
    } else if (existsSync(compactPath)) {
      results.push(compactPath);
    }
  }
}

async function discoverAntigravityBrainLogs(homeDir: string): Promise<string[]> {
  const results: string[] = [];
  await collectBrainDirs(join(homeDir, '.gemini', 'antigravity-cli', 'brain'), results);

  // Also discover Kettu-managed Antigravity agent sandboxes (`~/.kettu/agents/*/.gemini/antigravity-cli/brain`)
  const kettuAgentsDir = join(homeDir, '.kettu', 'agents');
  try {
    const agents = await readdir(kettuAgentsDir, { withFileTypes: true });
    for (const agent of agents) {
      if (!agent.isDirectory()) continue;
      await collectBrainDirs(
        join(kettuAgentsDir, agent.name, '.gemini', 'antigravity-cli', 'brain'),
        results,
      );
    }
  } catch {
    // ignore when ~/.kettu/agents is absent
  }

  return [...new Set(results)];
}

async function walkGeminiTmpJsonl(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 4) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkGeminiTmpJsonl(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
}

function updateTimestamps(meta: SessionMetaAccumulator, ts: unknown): string | null {
  if (typeof ts !== 'string' || !ts.trim()) return null;
  const iso = ts.trim();
  if (!meta.startedAt || iso < meta.startedAt) meta.startedAt = iso;
  if (!meta.updatedAt || iso > meta.updatedAt) meta.updatedAt = iso;
  return iso;
}

function cleanTitle(text: string): string {
  return text
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function extractUserRequestBody(raw: string): string {
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (reqMatch?.[1]?.trim()) return reqMatch[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

function inferCwdFromText(text: string): string | null {
  const explicit =
    /(?:You work in|Working directory|Workspace|主工作区位于)\s*[`"'：:]?\s*(\/(?:Users|home|workspace|opt|var)[^\s`"',;）)）]+)/i.exec(
      text,
    );
  if (explicit?.[1]) return explicit[1].replace(/[.,;:]+$/, '');
  return null;
}

function extractPathsFromArgs(args: Record<string, unknown>): string[] {
  const files: string[] = [];
  for (const key of ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'Cwd', 'cwd']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) files.push(val.trim());
  }
  return files;
}

export const geminiAntigravityHistoryAdapter: HistoryAdapter = {
  harness: 'gemini-antigravity',

  async discoverFiles(homeDir: string): Promise<string[]> {
    const files: string[] = [];
    const brainLogs = await discoverAntigravityBrainLogs(homeDir);
    files.push(...brainLogs);
    await walkGeminiTmpJsonl(join(homeDir, '.gemini', 'tmp'), files);
    return files;
  },

  shouldSkipRawLine(headAscii: string, byteLength: number): boolean {
    if (byteLength <= 2 || byteLength > MAX_RAW_LINE_BYTES) return true;
    for (const marker of SKIP_RAW_MARKERS) {
      if (headAscii.includes(marker)) return true;
    }
    return false;
  },

  sessionIdFromPath(filePath: string): string | null {
    const normalized = filePath.replace(/\\/g, '/');
    const brainMatch = /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i.exec(
      normalized,
    );
    if (brainMatch?.[1]) return brainMatch[1];
    const base = basename(filePath, '.jsonl');
    if (base === 'transcript_full' || base === 'transcript') {
      return basename(dirname(filePath)) || base;
    }
    return base || null;
  },

  parseLine(record: Record<string, unknown>, meta: SessionMetaAccumulator): NormalizedHistoryEntry[] {
    const sid =
      (typeof record.conversationId === 'string' && record.conversationId.trim()) ||
      (typeof record.conversation_id === 'string' && record.conversation_id.trim()) ||
      (typeof record.sessionId === 'string' && record.sessionId.trim()) ||
      (typeof record.session_id === 'string' && record.session_id.trim()) ||
      null;
    if (sid) meta.sessionId = sid;

    const cwd =
      (typeof record.cwd === 'string' && record.cwd.trim()) ||
      (typeof record.workspace === 'string' && record.workspace.trim()) ||
      (typeof record.workspaceDir === 'string' && record.workspaceDir.trim()) ||
      null;
    if (cwd) meta.cwd = cwd;

    if (typeof record.gitBranch === 'string' && record.gitBranch.trim()) {
      meta.gitBranch = record.gitBranch.trim();
    } else if (typeof record.branch === 'string' && record.branch.trim()) {
      meta.gitBranch = record.branch.trim();
    }

    const model =
      (typeof record.model === 'string' && record.model.trim()) ||
      (typeof record.modelName === 'string' && record.modelName.trim()) ||
      (typeof record.model_id === 'string' && record.model_id.trim()) ||
      null;
    if (model) meta.model = model;

    const ts = updateTimestamps(
      meta,
      record.timestamp ?? record.createdAt ?? record.created_at ?? record.time,
    );
    const rawRole = typeof record.role === 'string' ? record.role.toLowerCase() : '';
    const rawType = typeof record.type === 'string' ? record.type.toLowerCase() : '';
    const rawSource = typeof record.source === 'string' ? record.source.toLowerCase() : '';

    // Skip system messages and generic raw tool-output echo steps (tool calls themselves are captured on PLANNER_RESPONSE)
    if (rawSource === 'system' || rawType === 'system_message' || rawType === 'generic') {
      return [];
    }

    const entries: NormalizedHistoryEntry[] = [];

    // Tool call / function call record
    const toolName =
      (typeof record.toolName === 'string' && record.toolName.trim()) ||
      (typeof record.tool_name === 'string' && record.tool_name.trim()) ||
      (typeof record.name === 'string' &&
      (rawType.includes('tool') || rawRole === 'tool' || (record.args && typeof record.args === 'object'))
        ? record.name.trim()
        : '');

    if (toolName) {
      const args =
        record.args && typeof record.args === 'object' && !Array.isArray(record.args)
          ? (record.args as Record<string, unknown>)
          : record.input && typeof record.input === 'object' && !Array.isArray(record.input)
            ? (record.input as Record<string, unknown>)
            : record.arguments && typeof record.arguments === 'object' && !Array.isArray(record.arguments)
              ? (record.arguments as Record<string, unknown>)
              : {};

      const touchedFiles = extractPathsFromArgs(args);
      const command =
        (typeof args.CommandLine === 'string' && args.CommandLine.trim()) ||
        (typeof args.command === 'string' && args.command.trim()) ||
        (typeof record.command === 'string' && record.command.trim()) ||
        null;

      const rawExit =
        typeof record.exitCode === 'number'
          ? record.exitCode
          : typeof record.exit_code === 'number'
            ? record.exit_code
            : null;
      const isError =
        record.isError === true ||
        record.is_error === true ||
        (rawExit !== null && rawExit !== 0);

      if (command) {
        entries.push({
          ordinal: 0,
          kind: isError ? 'error_fix' : 'command',
          role: 'tool',
          timestamp: ts,
          text: isError && typeof record.output === 'string' && record.output.trim()
            ? `${command}\n${record.output.trim().slice(0, 2000)}`
            : command,
          command,
          exitCode: rawExit,
          ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
        });
      } else if (touchedFiles.length > 0 || isError) {
        const outputSnippet =
          typeof record.output === 'string' && record.output.trim()
            ? record.output.trim().slice(0, 1500)
            : typeof record.error === 'string' && record.error.trim()
              ? record.error.trim().slice(0, 1500)
              : '';
        entries.push({
          ordinal: 0,
          kind: isError ? 'error_fix' : 'command',
          role: 'tool',
          timestamp: ts,
          text: outputSnippet
            ? `${toolName}: ${touchedFiles.join(', ')}\n${outputSnippet}`
            : `${toolName}: ${touchedFiles.join(', ')}`,
          command: toolName,
          exitCode: rawExit ?? (isError ? 1 : 0),
          ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
        });
      }
      return entries;
    }

    // Tool call list nested inside assistant turn (`toolCalls` camelCase or `tool_calls` snake_case)
    const nestedCalls = Array.isArray(record.toolCalls)
      ? record.toolCalls
      : Array.isArray(record.tool_calls)
        ? record.tool_calls
        : null;
    if (nestedCalls) {
      for (const tc of nestedCalls) {
        if (!tc || typeof tc !== 'object') continue;
        const call = tc as Record<string, unknown>;
        const subEntries = this.parseLine({ ...call, timestamp: ts ?? undefined }, meta);
        entries.push(...subEntries);
      }
    }

    // Extract text message content
    let text = '';
    if (typeof record.text === 'string' && record.text.trim()) {
      text = record.text.trim();
    } else if (typeof record.response === 'string' && record.response.trim()) {
      text = record.response.trim();
    } else if (typeof record.content === 'string' && record.content.trim()) {
      text = record.content.trim();
    } else if (Array.isArray(record.parts)) {
      text = record.parts
        .map((p) => {
          if (typeof p === 'string') return p;
          if (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string') {
            return (p as { text: string }).text;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n')
        .trim();
    } else if (Array.isArray(record.content)) {
      text = record.content
        .map((p) => {
          if (typeof p === 'string') return p;
          if (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string') {
            return (p as { text: string }).text;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n')
        .trim();
    }

    const isUserTurn =
      rawRole === 'user' ||
      rawType === 'user' ||
      rawType === 'user_input' ||
      rawSource === 'user_explicit' ||
      rawSource === 'user';
    const isAssistantTurn =
      rawRole === 'assistant' ||
      rawRole === 'model' ||
      rawType === 'assistant' ||
      rawType === 'planner_response' ||
      (rawSource === 'model' && rawType !== 'generic');

    if (text && (isUserTurn || isAssistantTurn)) {
      const role: 'user' | 'assistant' = isUserTurn ? 'user' : 'assistant';
      const normalizedText = role === 'user' ? extractUserRequestBody(text) : text;
      if (normalizedText) {
        if (role === 'user') {
          if (!meta.cwd) {
            const inferred = inferCwdFromText(normalizedText);
            if (inferred) meta.cwd = inferred;
          }
          if (!meta.title) {
            const title = cleanTitle(normalizedText);
            if (title) meta.title = title;
          }
          if (looksLikeReviewReplay(normalizedText)) meta.isReviewReplay = true;
        }
        entries.unshift({
          ordinal: 0,
          kind: 'message',
          role,
          timestamp: ts,
          text: normalizedText,
        });
      }
    }

    return entries;
  },
};
