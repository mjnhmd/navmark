/**
 * Built-in `HistoryAdapter` for Codex CLI / Desktop JSONL sessions (`~/.codex/sessions/**\/*.jsonl`).
 *
 * Pre-filters giant `world_state` and `token_usage_record` blobs on raw ASCII prefixes BEFORE
 * UTF-8 decoding or `JSON.parse`, keeping memory flat even on 170MB+ rollout transcripts.
 */

import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type {
  HistoryAdapter,
  NormalizedHistoryEntry,
  SessionMetaAccumulator,
} from '../../shared/pluginSdk.js';
import { looksLikeReviewReplay } from './claudeCode.js';

const MAX_RAW_LINE_BYTES = 2 * 1024 * 1024;

const SKIP_RAW_MARKERS = [
  '"type":"world_state"',
  '"type": "world_state"',
  '"type":"token_usage_record"',
  '"type": "token_usage_record"',
  '"type":"compacted"',
  '"type":"ghost_snapshot"',
] as const;

async function walkCodexJsonlFiles(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 6) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkCodexJsonlFiles(full, out, depth + 1);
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

function stripCodexBoilerplate(text: string): string {
  return text
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, '')
    .replace(/<permissions instructions>[\s\S]*?<\/permissions instructions>/gi, '')
    .replace(/<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi, '')
    .trim();
}

function cleanTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function extractCommandFromArgs(toolName: string, rawArgs: unknown): {
  command: string | null;
  touchedFiles: string[];
} {
  const touchedFiles: string[] = [];
  let parsed: Record<string, unknown> | null = null;
  if (typeof rawArgs === 'string') {
    if (toolName === 'apply_patch') {
      for (const m of rawArgs.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm)) {
        if (m[1]?.trim()) touchedFiles.push(m[1].trim());
      }
      return {
        command: touchedFiles.length > 0 ? `apply_patch: ${touchedFiles.join(', ')}` : 'apply_patch',
        touchedFiles,
      };
    }
    try {
      parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    } catch {
      return { command: null, touchedFiles };
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    parsed = rawArgs as Record<string, unknown>;
  }

  if (!parsed) return { command: null, touchedFiles };

  if (typeof parsed.patch === 'string' || toolName === 'apply_patch') {
    const patchText = typeof parsed.patch === 'string' ? parsed.patch : typeof parsed.input === 'string' ? parsed.input : '';
    for (const m of patchText.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm)) {
      if (m[1]?.trim()) touchedFiles.push(m[1].trim());
    }
    if (touchedFiles.length > 0) {
      return { command: `apply_patch: ${touchedFiles.join(', ')}`, touchedFiles };
    }
  }

  if (typeof parsed.cmd === 'string' && parsed.cmd.trim()) {
    return { command: parsed.cmd.trim(), touchedFiles };
  }
  if (typeof parsed.command === 'string' && parsed.command.trim()) {
    return { command: parsed.command.trim(), touchedFiles };
  }
  if (Array.isArray(parsed.command)) {
    const parts = parsed.command.filter((p): p is string => typeof p === 'string');
    if (
      parts.length >= 3 &&
      (parts[0]?.endsWith('bash') || parts[0]?.endsWith('zsh') || parts[0]?.endsWith('sh')) &&
      parts[1] === '-lc'
    ) {
      return { command: parts[2]!.trim(), touchedFiles };
    }
    if (parts.length > 0) return { command: parts.join(' ').trim(), touchedFiles };
  }

  return { command: null, touchedFiles };
}

function parseExitCodeFromOutput(rawOutput: unknown): { text: string; exitCode: number | null } {
  if (typeof rawOutput !== 'string') return { text: '', exitCode: null };
  let text = rawOutput;
  let exitCode: number | null = null;

  if (rawOutput.startsWith('{')) {
    try {
      const obj = JSON.parse(rawOutput) as {
        output?: unknown;
        metadata?: { exit_code?: unknown };
      };
      if (typeof obj.output === 'string') text = obj.output;
      if (typeof obj.metadata?.exit_code === 'number') exitCode = obj.metadata.exit_code;
    } catch {
      // treat as plain text
    }
  }

  if (exitCode === null) {
    const m = /(?:Exit code|Process exited with code)[:\s]+(-?\d+)/i.exec(text);
    if (m?.[1]) exitCode = Number.parseInt(m[1], 10);
  }
  return { text: text.trim(), exitCode };
}

export const codexHistoryAdapter: HistoryAdapter = {
  harness: 'codex',

  async discoverFiles(homeDir: string): Promise<string[]> {
    const root = join(homeDir, '.codex', 'sessions');
    const files: string[] = [];
    await walkCodexJsonlFiles(root, files);
    return files;
  },

  shouldSkipRawLine(headAscii: string, byteLength: number): boolean {
    if (byteLength <= 2 || byteLength > MAX_RAW_LINE_BYTES) return true;
    for (const marker of SKIP_RAW_MARKERS) {
      if (headAscii.includes(marker)) return true;
    }
    if (headAscii.includes('"type":"event_msg"') && headAscii.includes('"token_count"')) {
      return true;
    }
    return false;
  },

  sessionIdFromPath(filePath: string): string | null {
    const base = basename(filePath, '.jsonl');
    const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
    return uuidMatch?.[1] ?? base;
  },

  parseLine(record: Record<string, unknown>, meta: SessionMetaAccumulator): NormalizedHistoryEntry[] {
    const ts = updateTimestamps(meta, record.timestamp);
    const type = typeof record.type === 'string' ? record.type : '';
    const payload =
      record.payload && typeof record.payload === 'object'
        ? (record.payload as Record<string, unknown>)
        : record;

    if (type === 'session_meta') {
      const id =
        typeof payload.id === 'string'
          ? payload.id
          : typeof payload.session_id === 'string'
            ? payload.session_id
            : null;
      if (id?.trim()) meta.sessionId = id.trim();
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) meta.cwd = payload.cwd.trim();
      if (typeof payload.model === 'string' && payload.model.trim()) meta.model = payload.model.trim();
      if (payload.git && typeof payload.git === 'object') {
        const git = payload.git as Record<string, unknown>;
        if (typeof git.branch === 'string' && git.branch.trim()) {
          meta.gitBranch = git.branch.trim();
        }
      }
      updateTimestamps(meta, payload.timestamp);
      return [];
    }

    if (type === 'turn_context') {
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) meta.cwd = payload.cwd.trim();
      if (typeof payload.model === 'string' && payload.model.trim()) meta.model = payload.model.trim();
      return [];
    }

    if (type === 'response_item' || type === 'message') {
      const itemType = typeof payload.type === 'string' ? payload.type : type;

      if (itemType === 'message' || itemType === 'agent_message') {
        const rawRole = typeof payload.role === 'string' ? payload.role : 'assistant';
        if (rawRole === 'developer' || rawRole === 'system') return [];
        const role: 'user' | 'assistant' = rawRole === 'user' ? 'user' : 'assistant';
        let rawText = '';
        if (typeof payload.content === 'string') {
          rawText = payload.content;
        } else if (Array.isArray(payload.content)) {
          const parts: string[] = [];
          for (const block of payload.content) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if (typeof b.text === 'string' && b.text.trim()) parts.push(b.text);
          }
          rawText = parts.join('\n');
        } else if (typeof payload.message === 'string') {
          rawText = payload.message;
        }

        const cleaned = role === 'user' ? stripCodexBoilerplate(rawText) : rawText.trim();
        if (!cleaned) return [];

        if (role === 'user') {
          if (!meta.title) {
            const title = cleanTitle(cleaned);
            if (title) meta.title = title;
          }
          if (looksLikeReviewReplay(cleaned)) meta.isReviewReplay = true;
        }

        return [
          {
            ordinal: 0,
            kind: 'message',
            role,
            timestamp: ts,
            text: cleaned,
          },
        ];
      }

      if (
        itemType === 'function_call' ||
        itemType === 'custom_tool_call' ||
        itemType === 'local_shell_call'
      ) {
        const toolName =
          typeof payload.name === 'string'
            ? payload.name
            : itemType === 'local_shell_call'
              ? 'local_shell'
              : 'tool';
        const argsSource = payload.arguments ?? payload.input ?? payload.action;
        const { command, touchedFiles } = extractCommandFromArgs(toolName, argsSource);
        if (!command && touchedFiles.length === 0) return [];
        const display = command ?? `${toolName}: ${touchedFiles.join(', ')}`;
        return [
          {
            ordinal: 0,
            kind: 'command',
            role: 'tool',
            timestamp: ts,
            text: display,
            ...(command ? { command } : {}),
            ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
          },
        ];
      }

      if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
        const { text, exitCode } = parseExitCodeFromOutput(payload.output);
        if (!text) return [];
        const failed =
          (exitCode !== null && exitCode !== 0) ||
          /(?:error:|exception:|FAIL\s|ERR!|AssertionError)/i.test(text);
        if (!failed) return [];
        return [
          {
            ordinal: 0,
            kind: 'error_fix',
            role: 'tool',
            timestamp: ts,
            text: text.slice(0, 4000),
            exitCode,
          },
        ];
      }
    }

    return [];
  },
};
