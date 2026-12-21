/**
 * Zero-SQLite Hook Error Observability Log (`~/.navmark/hook-errors.log`).
 *
 * Security & Reliability Invariants:
 * - Zero SQLite / Hono / CLI imports: safe to bundle into `<50ms` `dist/hook-entry.mjs`.
 * - Redacts credentials and strips prompt control chars before disk write (`message <= 240 chars`).
 * - Single-backup size rotation at `256 KiB` (`.1`).
 * - Strictly fail-open: logging errors are swallowed so hooks never break user sessions.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { redactCredentials, stripPromptControlChars } from '../shared/redactor.js';

export const HOOK_ERROR_LOG_MAX_BYTES = 256 * 1024;
export const HOOK_ERROR_MESSAGE_MAX_CHARS = 240;

export interface HookErrorLogEntry {
  ts: string;
  stage: string;
  event?: string;
  message: string;
}

export interface HookErrorSummary {
  logPath: string;
  totalEntries: number;
  recent24hCount: number;
  latest: HookErrorLogEntry[];
}

function resolveNavHome(override?: string): string {
  const raw = override?.trim() || process.env.NAVMARK_HOME?.trim();
  if (raw) {
    if (raw === '~') return resolve(homedir());
    if (raw.startsWith('~/')) return resolve(homedir(), raw.slice(2));
    return resolve(raw);
  }
  return resolve(homedir(), '.navmark');
}

export function hookErrorLogPath(navmarkHome?: string): string {
  return join(resolveNavHome(navmarkHome), 'hook-errors.log');
}

function sanitizeErrorMessage(raw: unknown): string {
  const text =
    raw instanceof Error
      ? `${raw.name}: ${raw.message}`
      : typeof raw === 'string'
        ? raw
        : String(raw ?? 'unknown hook error');
  return stripPromptControlChars(redactCredentials(text))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, HOOK_ERROR_MESSAGE_MAX_CHARS);
}

export function logHookError(
  navmarkHome: string | undefined,
  input: {
    stage: string;
    event?: string;
    error: unknown;
    nowMs?: number;
  },
): void {
  try {
    const filePath = hookErrorLogPath(navmarkHome);
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });

    if (existsSync(filePath)) {
      try {
        const st = statSync(filePath);
        if (st.size >= HOOK_ERROR_LOG_MAX_BYTES) {
          const backupPath = `${filePath}.1`;
          try {
            if (existsSync(backupPath)) unlinkSync(backupPath);
          } catch {
            // ignore
          }
          renameSync(filePath, backupPath);
        }
      } catch {
        // continue best-effort append
      }
    }

    const entry: HookErrorLogEntry = {
      ts: new Date(input.nowMs ?? Date.now()).toISOString(),
      stage: stripPromptControlChars(input.stage).slice(0, 64) || 'unknown',
      ...(input.event ? { event: stripPromptControlChars(input.event).slice(0, 64) } : {}),
      message: sanitizeErrorMessage(input.error),
    };
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // ignore chmod quirks
    }
  } catch {
    // Strictly fail-open: never throw from hook error logger
  }
}

function parseLogFile(filePath: string): HookErrorLogEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const lines = readFileSync(filePath, 'utf8').split('\n');
    const out: HookErrorLogEntry[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<HookErrorLogEntry>;
        if (typeof parsed.ts === 'string' && typeof parsed.message === 'string') {
          out.push({
            ts: parsed.ts,
            stage: typeof parsed.stage === 'string' ? parsed.stage : 'unknown',
            ...(typeof parsed.event === 'string' ? { event: parsed.event } : {}),
            message: parsed.message.slice(0, HOOK_ERROR_MESSAGE_MAX_CHARS),
          });
        }
      } catch {
        // skip corrupted line
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function summarizeHookErrors(
  navmarkHome?: string,
  options: { windowMs?: number; nowMs?: number; latestLimit?: number } = {},
): HookErrorSummary {
  const filePath = hookErrorLogPath(navmarkHome);
  const backupPath = `${filePath}.1`;
  const windowMs = options.windowMs ?? 24 * 60 * 60 * 1000;
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs = nowMs - windowMs;
  const latestLimit = Math.max(1, options.latestLimit ?? 3);

  const entries = [...parseLogFile(backupPath), ...parseLogFile(filePath)].sort((a, b) =>
    a.ts.localeCompare(b.ts),
  );
  const recent = entries.filter((e) => {
    const ms = Date.parse(e.ts);
    return Number.isFinite(ms) && ms >= cutoffMs;
  });

  return {
    logPath: filePath,
    totalEntries: entries.length,
    recent24hCount: recent.length,
    latest: recent.slice(-latestLimit).reverse(),
  };
}

export function archiveHookErrorLogs(
  navmarkHome?: string,
  nowMs: number = Date.now(),
): { archived: boolean; removedFiles: number; archivePath: string | null } {
  const filePath = hookErrorLogPath(navmarkHome);
  const backupPath = `${filePath}.1`;
  const hasMain = existsSync(filePath);
  const hasBackup = existsSync(backupPath);
  if (!hasMain && !hasBackup) {
    return { archived: false, removedFiles: 0, archivePath: null };
  }

  let removedFiles = 0;
  let archivePath: string | null = null;
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
  const archiveDir = join(resolveNavHome(navmarkHome), 'archive');
  try {
    mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    if (hasMain) {
      archivePath = join(archiveDir, `hook-errors-${stamp}.log`);
      renameSync(filePath, archivePath);
      removedFiles += 1;
    }
    if (hasBackup) {
      try {
        unlinkSync(backupPath);
        removedFiles += 1;
      } catch {
        // ignore
      }
    }
    return { archived: true, removedFiles, archivePath };
  } catch {
    return { archived: false, removedFiles, archivePath: null };
  }
}
