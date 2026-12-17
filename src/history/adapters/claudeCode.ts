/**
 * Built-in `HistoryAdapter` for Claude Code local JSONL transcripts (`~/.claude/projects/**\/*.jsonl`).
 */

import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type {
  HistoryAdapter,
  NormalizedHistoryEntry,
  SessionMetaAccumulator,
} from '../../shared/pluginSdk.js';

const MAX_RAW_LINE_BYTES = 2 * 1024 * 1024;

const SKIP_TYPE_MARKERS = [
  '"type":"api-request-blob"',
  '"type":"api-request-shape"',
  '"type":"api-request"',
  '"type":"attachment"',
  '"type":"atis-latch"',
  '"type":"queue-operation"',
  '"type":"file-history-snapshot"',
  '"type":"progress"',
  '"type": "api-request-blob"',
  '"type": "api-request-shape"',
  '"type": "api-request"',
  '"type": "attachment"',
] as const;

export const REVIEW_REPLAY_MARKERS = [
  'you are an independent code reviewer',
  'adversarial code review',
  'red-team review',
  'review verdict:',
  '蓝军评审',
  '独立代码审查',
] as const;

export function looksLikeReviewReplay(text: string): boolean {
  const lower = text.toLowerCase();
  return REVIEW_REPLAY_MARKERS.some((marker) => lower.includes(marker));
}

async function walkJsonlFiles(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 5) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonlFiles(full, out, depth + 1);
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

function cleanTitleCandidate(text: string): string {
  const stripped = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, 120);
}

function extractTouchedFilesFromInput(input: Record<string, unknown>): string[] {
  const candidates = [input.file_path, input.path, input.filePath, input.notebook_path];
  const files: string[] = [];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) files.push(c.trim());
  }
  return files;
}

export const claudeCodeHistoryAdapter: HistoryAdapter = {
  harness: 'claude-code',

  async discoverFiles(homeDir: string): Promise<string[]> {
    const root = join(homeDir, '.claude', 'projects');
    const files: string[] = [];
    await walkJsonlFiles(root, files);
    return files;
  },

  shouldSkipRawLine(headAscii: string, byteLength: number): boolean {
    if (byteLength <= 2 || byteLength > MAX_RAW_LINE_BYTES) return true;
    for (const marker of SKIP_TYPE_MARKERS) {
      if (headAscii.includes(marker)) return true;
    }
    return false;
  },

  sessionIdFromPath(filePath: string): string | null {
    const base = basename(filePath);
    return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
  },

  parseLine(record: Record<string, unknown>, meta: SessionMetaAccumulator): NormalizedHistoryEntry[] {
    if (typeof record.sessionId === 'string' && record.sessionId.trim()) {
      meta.sessionId = record.sessionId.trim();
    }
    if (typeof record.cwd === 'string' && record.cwd.trim()) {
      meta.cwd = record.cwd.trim();
    }
    if (typeof record.gitBranch === 'string' && record.gitBranch.trim()) {
      meta.gitBranch = record.gitBranch.trim();
    }

    const ts = updateTimestamps(meta, record.timestamp);
    const type = typeof record.type === 'string' ? record.type : '';

    if (type === 'summary' && typeof record.summary === 'string' && record.summary.trim()) {
      if (!meta.title) meta.title = cleanTitleCandidate(record.summary);
      return [];
    }

    if (type === 'last-prompt' && typeof record.lastPrompt === 'string' && record.lastPrompt.trim()) {
      if (!meta.title) meta.title = cleanTitleCandidate(record.lastPrompt);
      return [];
    }

    if (type !== 'user' && type !== 'assistant') return [];

    const msg =
      record.message && typeof record.message === 'object'
        ? (record.message as Record<string, unknown>)
        : null;
    if (!msg) return [];

    if (typeof msg.model === 'string' && msg.model.trim()) {
      meta.model = msg.model.trim();
    }

    const entries: NormalizedHistoryEntry[] = [];
    const role: 'user' | 'assistant' = type === 'user' ? 'user' : 'assistant';
    const content = msg.content;

    if (typeof content === 'string') {
      const trimmed = content.trim();
      if (!trimmed) return [];
      if (role === 'user') {
        if (!meta.title) {
          const candidate = cleanTitleCandidate(trimmed);
          if (candidate) meta.title = candidate;
        }
        if (looksLikeReviewReplay(trimmed)) meta.isReviewReplay = true;
      }
      entries.push({
        ordinal: 0,
        kind: 'message',
        role,
        timestamp: ts,
        text: trimmed,
      });
      return entries;
    }

    if (Array.isArray(content)) {
      const textParts: string[] = [];
      const touchedFiles = new Set<string>();

      for (const item of content) {
        if (!item || typeof item !== 'object') continue;
        const block = item as Record<string, unknown>;
        const blockType = typeof block.type === 'string' ? block.type : '';

        if (blockType === 'text' && typeof block.text === 'string') {
          const t = block.text.trim();
          if (t) textParts.push(t);
          continue;
        }

        if (blockType === 'tool_use') {
          const toolName = typeof block.name === 'string' ? block.name : '';
          const input =
            block.input && typeof block.input === 'object'
              ? (block.input as Record<string, unknown>)
              : {};
          for (const f of extractTouchedFilesFromInput(input)) touchedFiles.add(f);

          const cmd =
            typeof input.command === 'string'
              ? input.command.trim()
              : typeof input.cmd === 'string'
                ? input.cmd.trim()
                : '';
          if (cmd && /^(bash|shell|exec|run)/i.test(toolName)) {
            entries.push({
              ordinal: 0,
              kind: 'command',
              role: 'tool',
              timestamp: ts,
              text: cmd,
              command: cmd,
            });
          } else if (
            /^(edit|write|multi_edit|replace|notebook)/i.test(toolName) &&
            touchedFiles.size > 0
          ) {
            entries.push({
              ordinal: 0,
              kind: 'command',
              role: 'tool',
              timestamp: ts,
              text: `${toolName}: ${[...touchedFiles].join(', ')}`,
              touchedFiles: [...touchedFiles],
            });
          }
          continue;
        }

        if (blockType === 'tool_result') {
          const isError = block.is_error === true;
          const rawResult =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content
                    .map((sub) =>
                      sub && typeof sub === 'object' && typeof (sub as { text?: unknown }).text === 'string'
                        ? (sub as { text: string }).text
                        : '',
                    )
                    .join('\n')
                : '';
          const trimmedResult = rawResult.trim();
          if (trimmedResult && (isError || /(?:error|exception|failed|exit code [1-9])/i.test(trimmedResult))) {
            entries.push({
              ordinal: 0,
              kind: 'error_fix',
              role: 'tool',
              timestamp: ts,
              text: trimmedResult.slice(0, 4000),
              exitCode: isError ? 1 : null,
            });
          }
        }
      }

      if (textParts.length > 0) {
        const joined = textParts.join('\n').trim();
        if (role === 'user') {
          if (!meta.title) {
            const candidate = cleanTitleCandidate(joined);
            if (candidate) meta.title = candidate;
          }
          if (looksLikeReviewReplay(joined)) meta.isReviewReplay = true;
        }
        entries.unshift({
          ordinal: 0,
          kind: 'message',
          role,
          timestamp: ts,
          text: joined,
          ...(touchedFiles.size > 0 ? { touchedFiles: [...touchedFiles] } : {}),
        });
      }
    }

    return entries;
  },
};
