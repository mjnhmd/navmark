/**
 * Pure-TypeScript 64KB chunked streaming transcript indexer + 2-stage cold-start engine.
 *
 * Memory & Security Invariants:
 * - Reads JSONL transcripts via a fixed 64KB `Buffer` (`fs.readSync`), dropping lines > 2MB or
 *   matching `adapter.shouldSkipRawLine(headAscii, byteLength)` BEFORE UTF-8 decoding or `JSON.parse`.
 * - Tracks `(inode, byte_offset)` right after `\n` so partially written trailing lines without `\n`
 *   are safely deferred to the next incremental pass.
 * - Pass-1 Redaction: runs `redactCredentials` on every message, title, and command BEFORE SQLite FTS5 write.
 */

import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';

import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { nowIso } from '../domain/ids.js';
import { tokenizeHistoryForIndex } from '../indexer/chunks.js';
import type {
  HistoryAdapter,
  NormalizedHistoryEntry,
  SessionMetaAccumulator,
} from '../shared/pluginSdk.js';
import { redactCredentials } from '../shared/redactor.js';
import { claudeCodeHistoryAdapter } from './adapters/claudeCode.js';
import { codexHistoryAdapter } from './adapters/codex.js';
import { geminiAntigravityHistoryAdapter } from './adapters/geminiAntigravity.js';
import { HistoryProjectResolver } from './projectResolver.js';

const CHUNK_SIZE = 64 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const HEADER_SCAN_BYTES = 16 * 1024;
const MAX_STAGE_A_FULL_FILE_BYTES = 15 * 1024 * 1024;
const MAX_STORED_MESSAGE_CHARS = 12_000;

export const BUILTIN_HISTORY_ADAPTERS: readonly HistoryAdapter[] = [
  claudeCodeHistoryAdapter,
  codexHistoryAdapter,
  geminiAntigravityHistoryAdapter,
];

export interface DiscoveredTranscriptFile {
  filePath: string;
  adapter: HistoryAdapter;
  inode: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface HistorySyncOptions {
  homeDir?: string;
  extraAdapters?: readonly HistoryAdapter[];
  deviceId?: string;
  maxFiles?: number;
  budgetMs?: number;
  recentFullCount?: number;
}

export interface HistorySyncStats {
  filesDiscovered: number;
  filesUpdated: number;
  filesSkipped: number;
  sessionsIndexed: number;
  headerOnlyCount: number;
  warnings: string[];
}

interface CursorRow {
  file_path: string;
  harness: string;
  inode: string;
  size_bytes: number;
  mtime_ms: number;
  byte_offset: number;
  status: 'header_only' | 'partial' | 'complete' | 'failed';
  session_id: string | null;
}

function emptyMeta(fallbackSessionId: string | null): SessionMetaAccumulator {
  return {
    sessionId: fallbackSessionId,
    cwd: null,
    gitBranch: null,
    title: null,
    model: null,
    startedAt: null,
    updatedAt: null,
    isReviewReplay: false,
  };
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const asciiWords = trimmed.split(/\s+/).filter(Boolean).length;
  const cjkChars = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return asciiWords + cjkChars;
}

/**
 * Stream complete `\n`-delimited lines from `startOffset` up to `endOffset` (or EOF)
 * with O(1) memory overhead. Oversized lines (> 2MB) are drained in place without heap allocation.
 * Returns the exact byte offset immediately following the last processed `\n`.
 */
export function scanJsonlByteRange(
  fd: number,
  startOffset: number,
  maxEndOffset: number,
  adapter: HistoryAdapter,
  onRecord: (record: Record<string, unknown>) => void,
): number {
  const chunkBuf = Buffer.allocUnsafe(CHUNK_SIZE);
  let carryParts: Buffer[] = [];
  let carryBytes = 0;
  let droppingOversized = false;
  let filePos = startOffset;
  let committedOffset = startOffset;

  const processLineBuffer = (lineBuf: Buffer, lineEndOffset: number): void => {
    committedOffset = lineEndOffset;
    const len = lineBuf.length;
    if (len === 0) return;
    const trimmedLen = lineBuf[len - 1] === 0x0d ? len - 1 : len;
    if (trimmedLen <= 2 || trimmedLen > MAX_LINE_BYTES) return;

    const headLen = Math.min(trimmedLen, 256);
    const headAscii = lineBuf.toString('latin1', 0, headLen);
    if (adapter.shouldSkipRawLine(headAscii, trimmedLen)) return;

    const utf8 = lineBuf.toString('utf8', 0, trimmedLen);
    try {
      const parsed = JSON.parse(utf8) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        onRecord(parsed as Record<string, unknown>);
      }
    } catch {
      // Malformed JSONL line is isolated and skipped
    }
  };

  while (filePos < maxEndOffset) {
    const toRead = Math.min(CHUNK_SIZE, maxEndOffset - filePos);
    const bytesRead = readSync(fd, chunkBuf, 0, toRead, filePos);
    if (bytesRead <= 0) break;

    let sliceStart = 0;
    for (let i = 0; i < bytesRead; i += 1) {
      if (chunkBuf[i] === 0x0a) {
        const lineEndOffset = filePos + i + 1;
        const pieceLen = i - sliceStart;

        if (droppingOversized) {
          droppingOversized = false;
          carryParts = [];
          carryBytes = 0;
          committedOffset = lineEndOffset;
        } else if (carryBytes === 0) {
          processLineBuffer(chunkBuf.subarray(sliceStart, i), lineEndOffset);
        } else {
          if (carryBytes + pieceLen <= MAX_LINE_BYTES) {
            if (pieceLen > 0) {
              carryParts.push(Buffer.from(chunkBuf.subarray(sliceStart, i)));
            }
            const fullLine = Buffer.concat(carryParts, carryBytes + pieceLen);
            carryParts = [];
            carryBytes = 0;
            processLineBuffer(fullLine, lineEndOffset);
          } else {
            carryParts = [];
            carryBytes = 0;
            committedOffset = lineEndOffset;
          }
        }
        sliceStart = i + 1;
      }
    }

    if (sliceStart < bytesRead) {
      const remLen = bytesRead - sliceStart;
      if (!droppingOversized) {
        if (carryBytes + remLen > MAX_LINE_BYTES) {
          droppingOversized = true;
          carryParts = [];
          carryBytes = 0;
        } else {
          carryParts.push(Buffer.from(chunkBuf.subarray(sliceStart, bytesRead)));
          carryBytes += remLen;
        }
      }
    }

    filePos += bytesRead;
  }

  // Handle final line at true EOF when file does not end with `\n`, ONLY if it parses as valid JSON
  if (!droppingOversized && carryBytes > 0) {
    const tailBuf = Buffer.concat(carryParts, carryBytes);
    const trimmedLen = tailBuf[tailBuf.length - 1] === 0x0d ? tailBuf.length - 1 : tailBuf.length;
    if (trimmedLen > 2 && trimmedLen <= MAX_LINE_BYTES) {
      const headAscii = tailBuf.toString('latin1', 0, Math.min(trimmedLen, 256));
      if (adapter.shouldSkipRawLine(headAscii, trimmedLen)) {
        // Complete JSON object lines end with `}`
        if (tailBuf[trimmedLen - 1] === 0x7d) {
          committedOffset = filePos;
        }
      } else {
        const utf8 = tailBuf.toString('utf8', 0, trimmedLen);
        try {
          const parsed = JSON.parse(utf8) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            onRecord(parsed as Record<string, unknown>);
            committedOffset = filePos;
          }
        } catch {
          // Incomplete trailing line being actively written: keep `committedOffset` at previous `\n`
        }
      }
    }
  }

  return committedOffset;
}

async function discoverAllFiles(
  homeDir: string,
  adapters: readonly HistoryAdapter[],
  warnings: string[],
): Promise<DiscoveredTranscriptFile[]> {
  const discovered: DiscoveredTranscriptFile[] = [];
  for (const adapter of adapters) {
    let paths: string[] = [];
    try {
      paths = await adapter.discoverFiles(homeDir);
    } catch (error) {
      warnings.push(`History adapter ${adapter.harness} discovery failed: ${(error as Error).message}`);
      continue;
    }
    for (const filePath of paths) {
      try {
        const st = statSync(filePath);
        if (!st.isFile() || st.size === 0) continue;
        discovered.push({
          filePath,
          adapter,
          inode: `${st.dev}:${st.ino}`,
          sizeBytes: st.size,
          mtimeMs: Math.trunc(st.mtimeMs),
        });
      } catch {
        // disappeared between readdir and stat
      }
    }
  }
  discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return discovered;
}

function writeHistoryObservedAt(historyDb: Db, iso: string): void {
  historyDb
    .prepare(
      'INSERT INTO history_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run('last_indexed_at', iso);
}

export function readHistoryObservedAt(historyDb: Db): string | null {
  const row = historyDb
    .prepare<{ value: string }>("SELECT value FROM history_meta WHERE key = 'last_indexed_at'")
    .get();
  return row?.value ?? null;
}

function scanHeaderMetadataOnly(
  file: DiscoveredTranscriptFile,
  resolver: HistoryProjectResolver,
  historyDb: Db,
  deviceId: string,
  now: string,
): string | null {
  const fallbackId = file.adapter.sessionIdFromPath?.(file.filePath) ?? null;
  const meta = emptyMeta(fallbackId);
  let fd: number | null = null;
  try {
    fd = openSync(file.filePath, 'r');
    const headLimit = Math.min(file.sizeBytes, HEADER_SCAN_BYTES);
    scanJsonlByteRange(fd, 0, headLimit, file.adapter, (rec) => {
      file.adapter.parseLine(rec, meta);
    });

    if (file.sizeBytes > HEADER_SCAN_BYTES * 2) {
      // Align tail scan to the first `\n` inside the last 16KB window
      const tailStart = file.sizeBytes - HEADER_SCAN_BYTES;
      const probe = Buffer.allocUnsafe(Math.min(HEADER_SCAN_BYTES, file.sizeBytes - tailStart));
      const readBytes = readSync(fd, probe, 0, probe.length, tailStart);
      const firstNl = probe.subarray(0, readBytes).indexOf(0x0a);
      if (firstNl >= 0 && tailStart + firstNl + 1 < file.sizeBytes) {
        scanJsonlByteRange(fd, tailStart + firstNl + 1, file.sizeBytes, file.adapter, (rec) => {
          file.adapter.parseLine(rec, meta);
        });
      }
    }
  } catch (error) {
    historyDb
      .prepare(
        `INSERT INTO history_source_cursor (
           file_path, harness, inode, size_bytes, mtime_ms, byte_offset, status, session_id, last_indexed_at, error
         ) VALUES (?, ?, ?, ?, ?, 0, 'failed', ?, ?, ?)
         ON CONFLICT(file_path) DO UPDATE SET
           status = 'failed', last_indexed_at = excluded.last_indexed_at, error = excluded.error`,
      )
      .run(
        file.filePath,
        file.adapter.harness,
        file.inode,
        file.sizeBytes,
        file.mtimeMs,
        meta.sessionId,
        now,
        (error as Error).message.slice(0, 300),
      );
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }

  const sessionId = meta.sessionId ?? fallbackId;
  if (!sessionId) return null;

  const resolved = resolver.resolveCwd(meta.cwd);
  const redactedTitle = redactCredentials(meta.title ?? sessionId);
  const mtimeIso = new Date(file.mtimeMs).toISOString();

  withTx(historyDb, () => {
    historyDb
      .prepare(
        `INSERT INTO history_session (
           harness, session_id, device_id, cwd, project_key, history_project, git_branch,
           title, model, started_at, updated_at, is_review_replay, file_path
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(harness, session_id) DO UPDATE SET
           cwd = COALESCE(excluded.cwd, history_session.cwd),
           project_key = COALESCE(excluded.project_key, history_session.project_key),
           history_project = COALESCE(excluded.history_project, history_session.history_project),
           git_branch = COALESCE(excluded.git_branch, history_session.git_branch),
           title = CASE WHEN history_session.title = '' THEN excluded.title ELSE history_session.title END,
           model = COALESCE(excluded.model, history_session.model),
           started_at = COALESCE(history_session.started_at, excluded.started_at),
           updated_at = COALESCE(excluded.updated_at, history_session.updated_at),
           is_review_replay = MAX(history_session.is_review_replay, excluded.is_review_replay),
           file_path = excluded.file_path`,
      )
      .run(
        file.adapter.harness,
        sessionId,
        deviceId,
        meta.cwd,
        resolved.projectKey,
        resolved.historyProject,
        meta.gitBranch,
        redactedTitle,
        meta.model,
        meta.startedAt ?? mtimeIso,
        meta.updatedAt ?? mtimeIso,
        meta.isReviewReplay ? 1 : 0,
        file.filePath,
      );

    historyDb
      .prepare(
        `INSERT INTO history_source_cursor (
           file_path, harness, inode, size_bytes, mtime_ms, byte_offset, status, session_id, last_indexed_at, error
         ) VALUES (?, ?, ?, ?, ?, 0, 'header_only', ?, ?, NULL)
         ON CONFLICT(file_path) DO UPDATE SET
           inode = excluded.inode,
           size_bytes = excluded.size_bytes,
           mtime_ms = excluded.mtime_ms,
           byte_offset = 0,
           status = 'header_only',
           session_id = excluded.session_id,
           last_indexed_at = excluded.last_indexed_at,
           error = NULL`,
      )
      .run(
        file.filePath,
        file.adapter.harness,
        file.inode,
        file.sizeBytes,
        file.mtimeMs,
        sessionId,
        now,
      );
  });

  return sessionId;
}

/**
 * Full or append-delta streaming index of a single JSONL transcript file into `history.db`.
 */
export function indexSingleSessionFile(
  db: Db | null,
  historyDb: Db,
  filePath: string,
  adapter: HistoryAdapter,
  options: {
    resolver?: HistoryProjectResolver;
    deviceId?: string;
    now?: string;
  } = {},
): { updated: boolean; sessionId: string | null } {
  const now = options.now ?? nowIso();
  const deviceId = options.deviceId ?? 'local';
  const resolver = options.resolver ?? new HistoryProjectResolver(db);

  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    const inode = `${st.dev}:${st.ino}`;
    const sizeBytes = st.size;
    const mtimeMs = Math.trunc(st.mtimeMs);

    const existingCursor = historyDb
      .prepare<CursorRow>('SELECT * FROM history_source_cursor WHERE file_path = ?')
      .get(filePath);

    if (
      existingCursor &&
      existingCursor.status === 'complete' &&
      existingCursor.inode === inode &&
      existingCursor.size_bytes === sizeBytes &&
      existingCursor.byte_offset === sizeBytes
    ) {
      return { updated: false, sessionId: existingCursor.session_id };
    }

    const canAppend =
      existingCursor !== undefined &&
      (existingCursor.status === 'complete' || existingCursor.status === 'partial') &&
      existingCursor.inode === inode &&
      sizeBytes >= existingCursor.byte_offset &&
      existingCursor.byte_offset > 0 &&
      existingCursor.session_id !== null;

    const startOffset = canAppend ? existingCursor.byte_offset : 0;
    const fallbackId = adapter.sessionIdFromPath?.(filePath) ?? null;
    const meta = emptyMeta(canAppend ? existingCursor.session_id : fallbackId);

    if (canAppend && existingCursor.session_id) {
      const existingSession = historyDb
        .prepare<{
          cwd: string | null;
          git_branch: string | null;
          title: string;
          model: string | null;
          started_at: string | null;
          updated_at: string | null;
          is_review_replay: number;
        }>(
          `SELECT cwd, git_branch, title, model, started_at, updated_at, is_review_replay
             FROM history_session WHERE harness = ? AND session_id = ?`,
        )
        .get(adapter.harness, existingCursor.session_id);
      if (existingSession) {
        meta.cwd = existingSession.cwd;
        meta.gitBranch = existingSession.git_branch;
        meta.title = existingSession.title || null;
        meta.model = existingSession.model;
        meta.startedAt = existingSession.started_at;
        meta.updatedAt = existingSession.updated_at;
        meta.isReviewReplay = existingSession.is_review_replay === 1;
      }
    }

    const rawEntries: NormalizedHistoryEntry[] = [];
    const newOffset = scanJsonlByteRange(fd, startOffset, sizeBytes, adapter, (record) => {
      const parsed = adapter.parseLine(record, meta);
      for (const entry of parsed) rawEntries.push(entry);
    });

    const sessionId = meta.sessionId ?? fallbackId;
    if (!sessionId) return { updated: false, sessionId: null };

    const resolved = resolver.resolveCwd(meta.cwd);
    const redactedTitle = redactCredentials(meta.title ?? sessionId);
    const mtimeIso = new Date(mtimeMs).toISOString();

    withTx(historyDb, () => {
      if (!canAppend) {
        // Delete existing message + dual FTS rows on full re-index
        historyDb
          .prepare(
            'DELETE FROM history_message_fts WHERE rowid IN (SELECT id FROM history_message WHERE harness = ? AND session_id = ?)',
          )
          .run(adapter.harness, sessionId);
        historyDb
          .prepare(
            'DELETE FROM history_message_fts_trigram WHERE rowid IN (SELECT id FROM history_message WHERE harness = ? AND session_id = ?)',
          )
          .run(adapter.harness, sessionId);
        historyDb
          .prepare('DELETE FROM history_message WHERE harness = ? AND session_id = ?')
          .run(adapter.harness, sessionId);
      }

      const maxOrdRow = canAppend
        ? historyDb
            .prepare<{ max_ord: number | null }>(
              'SELECT MAX(ordinal) AS max_ord FROM history_message WHERE harness = ? AND session_id = ?',
            )
            .get(adapter.harness, sessionId)
        : undefined;
      let nextOrdinal = (maxOrdRow?.max_ord ?? 0) + 1;

      let deltaMessages = 0;
      let deltaCommands = 0;
      let deltaWords = 0;

      historyDb
        .prepare(
          `INSERT INTO history_session (
             harness, session_id, device_id, cwd, project_key, history_project, git_branch,
             title, model, started_at, updated_at, message_count, command_count, word_count,
             is_review_replay, file_path
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
           ON CONFLICT(harness, session_id) DO UPDATE SET
             cwd = COALESCE(excluded.cwd, history_session.cwd),
             project_key = COALESCE(excluded.project_key, history_session.project_key),
             history_project = COALESCE(excluded.history_project, history_session.history_project),
             git_branch = COALESCE(excluded.git_branch, history_session.git_branch),
             title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE history_session.title END,
             model = COALESCE(excluded.model, history_session.model),
             started_at = COALESCE(history_session.started_at, excluded.started_at),
             updated_at = COALESCE(excluded.updated_at, history_session.updated_at),
             is_review_replay = MAX(history_session.is_review_replay, excluded.is_review_replay),
             file_path = excluded.file_path`,
        )
        .run(
          adapter.harness,
          sessionId,
          deviceId,
          meta.cwd,
          resolved.projectKey,
          resolved.historyProject,
          meta.gitBranch,
          redactedTitle,
          meta.model,
          meta.startedAt ?? mtimeIso,
          meta.updatedAt ?? mtimeIso,
          meta.isReviewReplay ? 1 : 0,
          filePath,
        );

      if (!canAppend) {
        historyDb
          .prepare(
            'UPDATE history_session SET message_count = 0, command_count = 0, word_count = 0 WHERE harness = ? AND session_id = ?',
          )
          .run(adapter.harness, sessionId);
      }

      const insertMsg = historyDb.prepare(
        `INSERT INTO history_message (
           harness, session_id, ordinal, role, kind, content_redacted, command_text,
           exit_code, touched_files_json, timestamp, truncated
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = historyDb.prepare(
        `INSERT INTO history_message_fts (
           rowid, message_id, harness, session_id, project_key, title_tokens, body_tokens, command_tokens
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFtsTrigram = historyDb.prepare(
        `INSERT INTO history_message_fts_trigram (
           rowid, message_id, harness, session_id, project_key, title, body, command
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const entry of rawEntries) {
        const truncated = entry.text.length > MAX_STORED_MESSAGE_CHARS ? 1 : 0;
        const rawSlice = truncated
          ? entry.text.slice(0, MAX_STORED_MESSAGE_CHARS)
          : entry.text;
        // Pass-1 redaction BEFORE SQLite persistence
        const redactedBody = redactCredentials(rawSlice);
        const redactedCmd = entry.command ? redactCredentials(entry.command) : null;
        const ordinal = nextOrdinal++;

        const res = insertMsg.run(
          adapter.harness,
          sessionId,
          ordinal,
          entry.role,
          entry.kind,
          redactedBody,
          redactedCmd,
          entry.exitCode ?? null,
          JSON.stringify(entry.touchedFiles ?? []),
          entry.timestamp,
          truncated,
        );
        const msgId = Number(res.lastInsertRowid);
        const titleRaw = ordinal === 1 ? redactedTitle : '';
        const cmdRaw = redactedCmd ?? '';

        insertFts.run(
          msgId,
          String(msgId),
          adapter.harness,
          sessionId,
          resolved.projectKey ?? '',
          tokenizeHistoryForIndex(titleRaw).join(' '),
          tokenizeHistoryForIndex(redactedBody).join(' '),
          tokenizeHistoryForIndex(cmdRaw).join(' '),
        );
        insertFtsTrigram.run(
          msgId,
          String(msgId),
          adapter.harness,
          sessionId,
          resolved.projectKey ?? '',
          titleRaw,
          redactedBody,
          cmdRaw,
        );

        if (entry.kind === 'message') {
          deltaMessages += 1;
          deltaWords += countWords(redactedBody);
        } else {
          deltaCommands += 1;
        }
      }

      historyDb
        .prepare(
          `UPDATE history_session
              SET message_count = message_count + ?,
                  command_count = command_count + ?,
                  word_count = word_count + ?
            WHERE harness = ? AND session_id = ?`,
        )
        .run(deltaMessages, deltaCommands, deltaWords, adapter.harness, sessionId);

      const status: CursorRow['status'] = newOffset >= sizeBytes ? 'complete' : 'partial';
      historyDb
        .prepare(
          `INSERT INTO history_source_cursor (
             file_path, harness, inode, size_bytes, mtime_ms, byte_offset, status, session_id, last_indexed_at, error
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(file_path) DO UPDATE SET
             inode = excluded.inode,
             size_bytes = excluded.size_bytes,
             mtime_ms = excluded.mtime_ms,
             byte_offset = excluded.byte_offset,
             status = excluded.status,
             session_id = excluded.session_id,
             last_indexed_at = excluded.last_indexed_at,
             error = NULL`,
        )
        .run(filePath, adapter.harness, inode, sizeBytes, mtimeMs, newOffset, status, sessionId, now);
    });

    // Idempotently register a lightweight `agent_session` row in main DB so pure JSONL sessions
    // (Gemini / Antigravity / historical Claude & Codex) satisfy `session_eval -> agent_session` FK.
    if (db) {
      try {
        let userTurns = 0;
        let cmdCalls = 0;
        let cmdFailures = 0;
        const touchedFilesSet = new Set<string>();
        for (const entry of rawEntries) {
          if (entry.kind === 'message' && entry.role === 'user') userTurns += 1;
          else if (entry.kind === 'command') cmdCalls += 1;
          else if (entry.kind === 'error_fix') cmdFailures += 1;
          for (const tf of entry.touchedFiles ?? []) {
            if (tf) touchedFilesSet.add(tf);
          }
        }
        const existingMain = db
          .prepare<{
            session_id: string;
            model: string | null;
            turn_count: number;
            changed_files_json: string;
            metadata_json: string;
          }>(
            'SELECT session_id, model, turn_count, changed_files_json, metadata_json FROM agent_session WHERE session_id = ? LIMIT 1',
          )
          .get(sessionId);

        const historyMeta = {
          source: 'history_backfill',
          harness: adapter.harness,
          filePath,
          snapshotAvailability: 'unavailable',
          historyWatermark: `hist:${newOffset}`,
          historySignals: {
            humanTurns: userTurns,
            cmdCalls,
            cmdFailures,
            touchedFilesCount: touchedFilesSet.size,
          },
        };

        if (!existingMain) {
          db.prepare(
            `INSERT OR IGNORE INTO agent_session (
               session_id, session_role, runtime_plugin, origin, project_key, cwd, branch,
               title, status, model, settled, turn_count, changed_files_json,
               external_created_at, external_updated_at, last_synced_at, metadata_json,
               created_at, updated_at
             ) VALUES (?, 'main', ?, 'external', ?, ?, ?, ?, 'idle', ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            sessionId,
            adapter.harness,
            resolved.projectKey,
            meta.cwd ?? resolved.historyProject ?? 'unknown',
            meta.gitBranch,
            redactedTitle.slice(0, 300),
            meta.model,
            userTurns,
            JSON.stringify([...touchedFilesSet].slice(0, 100)),
            meta.startedAt ?? mtimeIso,
            meta.updatedAt ?? mtimeIso,
            now,
            JSON.stringify(historyMeta),
            now,
            now,
          );
        } else {
          let prevMeta: Record<string, unknown> = {};
          try {
            const parsedMeta = JSON.parse(existingMain.metadata_json || '{}') as unknown;
            if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
              prevMeta = parsedMeta as Record<string, unknown>;
            }
          } catch {
            prevMeta = {};
          }
          let prevFiles: string[] = [];
          try {
            const parsedFiles = JSON.parse(existingMain.changed_files_json || '[]') as unknown;
            if (Array.isArray(parsedFiles)) prevFiles = parsedFiles.map((f) => String(f));
          } catch {
            prevFiles = [];
          }
          const freshFiles = [...touchedFilesSet].slice(0, 100);
          const mergedFiles = canAppend
            ? [...new Set([...prevFiles, ...touchedFilesSet])].slice(0, 100)
            : freshFiles;
          const prevHistSig =
            prevMeta.historySignals &&
            typeof prevMeta.historySignals === 'object' &&
            !Array.isArray(prevMeta.historySignals)
              ? (prevMeta.historySignals as Record<string, unknown>)
              : {};
          // Only accumulate onto prior counts on true incremental append (`canAppend === true`).
          // On file truncation, replacement, or full re-index from offset 0, replace counts cleanly
          // so turns/commands/failures never double-count.
          const nextHumanTurns = canAppend
            ? Number(prevHistSig.humanTurns ?? 0) + userTurns
            : userTurns;
          const nextCmdCalls = canAppend
            ? Number(prevHistSig.cmdCalls ?? 0) + cmdCalls
            : cmdCalls;
          const nextCmdFailures = canAppend
            ? Number(prevHistSig.cmdFailures ?? 0) + cmdFailures
            : cmdFailures;
          const nextMeta = {
            ...prevMeta,
            historyWatermark: `hist:${newOffset}`,
            historyFilePath: filePath,
            historySignals: {
              humanTurns: nextHumanTurns,
              cmdCalls: nextCmdCalls,
              cmdFailures: nextCmdFailures,
              touchedFilesCount: mergedFiles.length,
            },
          };
          db.prepare(
            `UPDATE agent_session
                SET model = COALESCE(agent_session.model, ?),
                    turn_count = CASE WHEN ? = 1 THEN MAX(agent_session.turn_count, ?) ELSE ? END,
                    changed_files_json = ?,
                    external_updated_at = COALESCE(?, agent_session.external_updated_at),
                    metadata_json = ?,
                    updated_at = ?
              WHERE session_id = ?`,
          ).run(
            meta.model,
            canAppend ? 1 : 0,
            nextHumanTurns,
            nextHumanTurns,
            JSON.stringify(mergedFiles),
            meta.updatedAt ?? mtimeIso,
            JSON.stringify(nextMeta),
            now,
            sessionId,
          );
        }
      } catch {
        // mainDb may be opened readonly or minimal test fixture without agent_session
      }
    }

    writeHistoryObservedAt(historyDb, now);
    return { updated: true, sessionId };
  } catch (error) {
    historyDb
      .prepare(
        `INSERT INTO history_source_cursor (
           file_path, harness, inode, size_bytes, mtime_ms, byte_offset, status, session_id, last_indexed_at, error
         ) VALUES (?, ?, '0:0', 0, 0, 0, 'failed', NULL, ?, ?)
         ON CONFLICT(file_path) DO UPDATE SET
           status = 'failed', last_indexed_at = excluded.last_indexed_at, error = excluded.error`,
      )
      .run(filePath, adapter.harness, now, (error as Error).message.slice(0, 300));
    return { updated: false, sessionId: null };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Stage-A Fast Cold-Start (`<= 2.5s` budget):
 * 1. Discovers all local JSONL session files across adapters.
 * 2. Full-indexes the most recent `recentFullCount` (default 30, each `<= 15MB`) into FTS5.
 * 3. Header/tail scans remaining unindexed files (16KB head + 16KB tail) so every session
 *    exists in `history_session` immediately without blocking startup.
 */
export async function fastScanHistoryHeaders(
  db: Db | null,
  historyDb: Db,
  options: HistorySyncOptions = {},
): Promise<HistorySyncStats> {
  const startedMs = Date.now();
  const budgetMs = options.budgetMs ?? 2_500;
  const recentFullCount = options.recentFullCount ?? 30;
  const homeDir = options.homeDir ?? homedir();
  const deviceId = options.deviceId ?? 'local';
  const adapters = [...BUILTIN_HISTORY_ADAPTERS, ...(options.extraAdapters ?? [])];
  const warnings: string[] = [];

  const discovered = await discoverAllFiles(homeDir, adapters, warnings);
  const resolver = new HistoryProjectResolver(db, homeDir);
  const existingCursors = new Map<string, CursorRow>();
  for (const row of historyDb.prepare<CursorRow>('SELECT * FROM history_source_cursor').all()) {
    existingCursors.set(row.file_path, row);
  }

  let filesUpdated = 0;
  let filesSkipped = 0;
  let fullIndexed = 0;
  const now = nowIso();

  for (const file of discovered) {
    const cur = existingCursors.get(file.filePath);
    if (
      cur &&
      cur.inode === file.inode &&
      cur.size_bytes === file.sizeBytes &&
      (cur.status === 'complete' || cur.status === 'header_only')
    ) {
      filesSkipped += 1;
      continue;
    }

    const withinBudget = Date.now() - startedMs < budgetMs;
    if (
      fullIndexed < recentFullCount &&
      file.sizeBytes <= MAX_STAGE_A_FULL_FILE_BYTES &&
      withinBudget
    ) {
      const res = indexSingleSessionFile(db, historyDb, file.filePath, file.adapter, {
        resolver,
        deviceId,
        now,
      });
      if (res.updated) {
        filesUpdated += 1;
        fullIndexed += 1;
      }
      continue;
    }

    if (Date.now() - startedMs < budgetMs * 1.5) {
      const sid = scanHeaderMetadataOnly(file, resolver, historyDb, deviceId, now);
      if (sid) filesUpdated += 1;
    }
  }

  writeHistoryObservedAt(historyDb, now);
  const sessionsIndexed =
    historyDb.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM history_session').get()?.n ?? 0;
  const headerOnlyCount =
    historyDb
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM history_source_cursor WHERE status = 'header_only'",
      )
      .get()?.n ?? 0;

  return {
    filesDiscovered: discovered.length,
    filesUpdated,
    filesSkipped,
    sessionsIndexed,
    headerOnlyCount,
    warnings,
  };
}

/**
 * Stage-B Incremental & Background Backfill:
 * Full-indexes any new, appended (`byte_offset < size_bytes`), or `header_only` transcripts.
 */
export async function syncHistoryIncremental(
  db: Db | null,
  historyDb: Db,
  options: HistorySyncOptions = {},
): Promise<HistorySyncStats> {
  const startedMs = Date.now();
  const budgetMs = options.budgetMs ?? 30_000;
  const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
  const homeDir = options.homeDir ?? homedir();
  const deviceId = options.deviceId ?? 'local';
  const adapters = [...BUILTIN_HISTORY_ADAPTERS, ...(options.extraAdapters ?? [])];
  const warnings: string[] = [];

  const discovered = await discoverAllFiles(homeDir, adapters, warnings);
  const resolver = new HistoryProjectResolver(db, homeDir);
  const existingCursors = new Map<string, CursorRow>();
  for (const row of historyDb.prepare<CursorRow>('SELECT * FROM history_source_cursor').all()) {
    existingCursors.set(row.file_path, row);
  }

  let filesUpdated = 0;
  let filesSkipped = 0;
  const now = nowIso();

  for (const file of discovered) {
    if (filesUpdated >= maxFiles || Date.now() - startedMs >= budgetMs) break;

    const cur = existingCursors.get(file.filePath);
    if (
      cur &&
      cur.status === 'complete' &&
      cur.inode === file.inode &&
      cur.size_bytes === file.sizeBytes &&
      cur.byte_offset === file.sizeBytes
    ) {
      filesSkipped += 1;
      continue;
    }

    const res = indexSingleSessionFile(db, historyDb, file.filePath, file.adapter, {
      resolver,
      deviceId,
      now,
    });
    if (res.updated) filesUpdated += 1;
    else filesSkipped += 1;
  }

  writeHistoryObservedAt(historyDb, now);
  const sessionsIndexed =
    historyDb.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM history_session').get()?.n ?? 0;
  const headerOnlyCount =
    historyDb
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM history_source_cursor WHERE status = 'header_only'",
      )
      .get()?.n ?? 0;

  return {
    filesDiscovered: discovered.length,
    filesUpdated,
    filesSkipped,
    sessionsIndexed,
    headerOnlyCount,
    warnings,
  };
}
