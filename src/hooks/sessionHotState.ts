/**
 * Zero-SQLite Lock-Free Session Hot-State & Compaction Continuity Engine.
 *
 * Storage layout under `<navmarkHome>/cache/sessions/<sha256(harness + ":" + sessionId).slice(0,24)>/`:
 * - `ev-<nowMs13>-<seq4>-<pid>-<rand4>[-pre_compact].json`: O(1) lock-free per-event files
 *   written independently by parallel hooks (zero read-modify-write races).
 * - `binding.json`: DB-side exclusive projection of the session's confirmed bound item.
 * - `snapshot.json`: Serial-folded working-memory snapshot (`<= 20 KiB` UTF-8, preserving openErrors & editedFiles).
 * - `cursor.json`: Compaction epoch & delivery cursor (`compactEpoch`, `injectedEpoch`, `boundaryTsMs`, `recalledIds`).
 *
 * Strictly Zero-SQLite / zero Hono / zero CLI imports so it stays `<50ms` inside `dist/hook-entry.mjs`.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { tokenizeSearchText } from '../indexer/chunks.js';
import { redactCredentials, stripPromptControlChars } from '../shared/redactor.js';
import { logHookError } from './hookErrorLog.js';

export type HotSessionEventKind =
  | 'prompt'
  | 'edit'
  | 'edit_fail'
  | 'cmd_ok'
  | 'cmd_fail'
  | 'pre_compact'
  | 'item_mention';

export interface HotSessionEventV1 {
  v: 1;
  id: string;
  tsMs: number;
  kind: HotSessionEventKind;
  path?: string;
  errorKey?: string;
  summary: string;
  exitCode?: number | null;
  ref?: string;
}

export interface SessionBindingProjectionV1 {
  v: 1;
  boundItemId: string;
  title: string;
  status: string;
  latestProgress: string | null;
  nextStep: string | null;
  blockedReason: string | null;
  staleOrFailedChecks: string[];
  updatedAt: string;
}

export interface FastProjectActiveItemSummary {
  id: string;
  title: string;
  status: string;
  latestProgress: string | null;
  nextStep: string | null;
  blockedReason: string | null;
  staleOrFailedChecks: string[];
}

export interface HotOpenError {
  errorKey: string;
  kind: 'cmd_fail' | 'edit_fail';
  summary: string;
  path?: string;
  exitCode?: number | null;
  tsMs: number;
}

export interface HotEditedFile {
  path: string;
  count: number;
  lastTsMs: number;
}

export interface HotJournalEntry {
  id: string;
  tsMs: number;
  kind: HotSessionEventKind;
  summary: string;
  path?: string;
  ref?: string;
}

export interface HotSessionSnapshotV1 {
  v: 1;
  openErrors: Record<string, HotOpenError>;
  editedFiles: Record<string, HotEditedFile>;
  journal: HotJournalEntry[];
  lastPreCompactTsMs: number | null;
  lastPreCompactEventId: string | null;
  updatedAtMs: number;
}

export interface SessionCompactCursorV1 {
  v: 1;
  compactEpoch: number;
  injectedEpoch: number;
  boundaryTsMs: number;
  recalledIds: string[];
  foldedUpToFile: string | null;
  lastPreCompactEventId: string | null;
}

export const SNAPSHOT_MAX_BYTES = 20 * 1024;
export const COMPACTION_STATE_MAX_BYTES = 2_048;
export const ACTIVE_ITEM_SECTION_MAX_BYTES = 650;
export const OPEN_ERRORS_SECTION_MAX_BYTES = 600;
export const EDITED_FILES_SECTION_MAX_BYTES = 400;
export const RECALL_BLOCK_MAX_BYTES = 800;
export const MAX_RECALLED_IDS = 96;
const CLEANUP_FILE_THRESHOLD = 40;
const CLEANUP_BYTES_THRESHOLD = 20 * 1024;

let hotEventSeq = 0;

function resolveNavHome(override?: string): string {
  const raw = override?.trim() || process.env.NAVMARK_HOME?.trim();
  if (raw) {
    if (raw === '~') return resolve(homedir());
    if (raw.startsWith('~/')) return resolve(homedir(), raw.slice(2));
    return resolve(raw);
  }
  return resolve(homedir(), '.navmark');
}

export function sessionHotStateBaseDir(navmarkHome?: string): string {
  return join(resolveNavHome(navmarkHome), 'cache', 'sessions');
}

export function sessionHotStateDir(
  navmarkHome: string | undefined,
  harness: string,
  sessionId: string,
): string {
  const digest = createHash('sha256')
    .update(`${harness}:${sessionId}`)
    .digest('hex')
    .slice(0, 24);
  return join(sessionHotStateBaseDir(navmarkHome), digest);
}

function sanitizeLine(raw: string | null | undefined, maxChars: number): string {
  const clean = stripPromptControlChars(redactCredentials(raw ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  const text = `${JSON.stringify(payload)}\n`;
  writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // ignore platform chmod quirks
  }
  renameSync(tmpPath, filePath);
}

function readJsonFileSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Quote-aware command canonicalizer: collapses unquoted whitespace runs to a single space
 * while preserving `cd` prefixes, quoted arguments, and the entire command without truncation.
 */
export function canonicalizeCommand(raw: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let pendingSpace = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaping) {
      if (pendingSpace && out.length > 0) {
        out += ' ';
        pendingSpace = false;
      }
      out += ch;
      escaping = false;
      continue;
    }
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        escaping = true;
        out += ch;
        continue;
      }
      out += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      if (pendingSpace && out.length > 0) {
        out += ' ';
        pendingSpace = false;
      }
      escaping = true;
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (pendingSpace && out.length > 0) {
        out += ' ';
        pendingSpace = false;
      }
      quote = ch;
      out += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && out.length > 0) {
      out += ' ';
      pendingSpace = false;
    }
    out += ch;
  }
  return out.trim();
}

export function normalizeHotRelPath(rawPath: string, checkoutRoot: string): string {
  const normRoot = checkoutRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const altRoot = normRoot.startsWith('/private/') ? normRoot.slice('/private'.length) : `/private${normRoot}`;
  let norm = rawPath.replace(/\\/g, '/').trim();
  if (normRoot && norm.startsWith(`${normRoot}/`)) {
    norm = norm.slice(normRoot.length + 1);
  } else if (altRoot && norm.startsWith(`${altRoot}/`)) {
    norm = norm.slice(altRoot.length + 1);
  }
  norm = norm.replace(/^\.\//, '').replace(/\/+/g, '/');
  return stripPromptControlChars(redactCredentials(norm)).slice(0, 220);
}

export function computeCommandErrorKey(effectiveCwd: string, rawCommand: string): string {
  const normCwd = resolve(effectiveCwd);
  const canonical = canonicalizeCommand(rawCommand);
  const digest = createHash('sha256')
    .update(`${normCwd}\0${canonical}`)
    .digest('hex')
    .slice(0, 16);
  return `cmd:${digest}`;
}

export function computeEditErrorKey(relPath: string): string {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase();
  return `edit:${norm || 'unknown'}`;
}

export function appendHotSessionEvent(
  navmarkHome: string | undefined,
  harness: string,
  sessionId: string,
  input: {
    kind: HotSessionEventKind;
    summary: string;
    path?: string;
    errorKey?: string;
    exitCode?: number | null;
    ref?: string;
    nowMs?: number;
  },
): HotSessionEventV1 | null {
  try {
    const dir = sessionHotStateDir(navmarkHome, harness, sessionId);
    const nowMs = input.nowMs ?? Date.now();
    const seq = String(hotEventSeq++ % 10_000).padStart(4, '0');
    const rand = randomBytes(2).toString('hex');
    const suffix = input.kind === 'pre_compact' ? '-pre_compact' : '';
    const id = `ev-${String(nowMs).padStart(13, '0')}-${seq}-${process.pid}-${rand}${suffix}`;

    const ev: HotSessionEventV1 = {
      v: 1,
      id,
      tsMs: nowMs,
      kind: input.kind,
      ...(input.path ? { path: sanitizeLine(input.path, 220) } : {}),
      ...(input.errorKey ? { errorKey: input.errorKey.slice(0, 120) } : {}),
      summary: sanitizeLine(input.summary, 180),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.ref ? { ref: sanitizeLine(input.ref, 80) } : {}),
    };
    writeJsonAtomic(join(dir, `${id}.json`), ev);
    return ev;
  } catch (err) {
    logHookError(navmarkHome, { stage: 'hot_state_append', event: input.kind, error: err });
    return null;
  }
}

export function writeSessionBindingProjection(
  navmarkHome: string | undefined,
  harness: string,
  sessionId: string,
  projection: Omit<SessionBindingProjectionV1, 'v'>,
): void {
  try {
    const dir = sessionHotStateDir(navmarkHome, harness, sessionId);
    const clean: SessionBindingProjectionV1 = {
      v: 1,
      boundItemId: sanitizeLine(projection.boundItemId, 60),
      title: sanitizeLine(projection.title, 120),
      status: sanitizeLine(projection.status, 32),
      latestProgress: projection.latestProgress ? sanitizeLine(projection.latestProgress, 180) : null,
      nextStep: projection.nextStep ? sanitizeLine(projection.nextStep, 180) : null,
      blockedReason: projection.blockedReason ? sanitizeLine(projection.blockedReason, 120) : null,
      staleOrFailedChecks: (projection.staleOrFailedChecks ?? [])
        .slice(0, 5)
        .map((c) => sanitizeLine(c, 80))
        .filter(Boolean),
      updatedAt: projection.updatedAt,
    };
    writeJsonAtomic(join(dir, 'binding.json'), clean);
  } catch (err) {
    logHookError(navmarkHome, { stage: 'hot_state_binding', error: err });
  }
}

export function readSessionBindingProjection(
  navmarkHome: string | undefined,
  harness: string,
  sessionId: string,
): SessionBindingProjectionV1 | null {
  const dir = sessionHotStateDir(navmarkHome, harness, sessionId);
  const parsed = readJsonFileSafe<SessionBindingProjectionV1>(join(dir, 'binding.json'));
  if (!parsed || parsed.v !== 1 || typeof parsed.boundItemId !== 'string') return null;
  return parsed;
}

/**
 * O(1) fast-path check for `UserPromptSubmit`:
 * returns `false` when neither `cursor.json` nor any `*-pre_compact.json` event file exists,
 * allowing normal non-compacted turns to perform 0 folds, 0 tokenization, and 0 extra output.
 */
export function needsHotStateFoldForPrompt(
  navmarkHome: string | undefined,
  harness: string,
  sessionId: string,
): boolean {
  try {
    const dir = sessionHotStateDir(navmarkHome, harness, sessionId);
    if (!existsSync(dir)) return false;
    if (existsSync(join(dir, 'cursor.json'))) return true;
    const files = readdirSync(dir);
    return files.some((f) => f.startsWith('ev-') && f.endsWith('-pre_compact.json'));
  } catch {
    return false;
  }
}

function emptySnapshot(nowMs: number): HotSessionSnapshotV1 {
  return {
    v: 1,
    openErrors: {},
    editedFiles: {},
    journal: [],
    lastPreCompactTsMs: null,
    lastPreCompactEventId: null,
    updatedAtMs: nowMs,
  };
}

function emptyCursor(): SessionCompactCursorV1 {
  return {
    v: 1,
    compactEpoch: 0,
    injectedEpoch: 0,
    boundaryTsMs: 0,
    recalledIds: [],
    foldedUpToFile: null,
    lastPreCompactEventId: null,
  };
}

export interface FoldedHotStateResult {
  dir: string;
  snapshot: HotSessionSnapshotV1;
  cursor: SessionCompactCursorV1;
  hadNewPreCompact: boolean;
  foldedFileCount: number;
  persisted: boolean;
}

export function foldHotSessionState(
  navmarkHome: string | undefined,
  harness: string,
  sessionId: string,
  nowMs: number = Date.now(),
): FoldedHotStateResult {
  const dir = sessionHotStateDir(navmarkHome, harness, sessionId);
  const snapshotPath = join(dir, 'snapshot.json');
  const cursorPath = join(dir, 'cursor.json');

  const existingSnap = readJsonFileSafe<HotSessionSnapshotV1>(snapshotPath);
  const snapshot: HotSessionSnapshotV1 =
    existingSnap && existingSnap.v === 1
      ? {
          v: 1,
          openErrors: { ...(existingSnap.openErrors ?? {}) },
          editedFiles: { ...(existingSnap.editedFiles ?? {}) },
          journal: Array.isArray(existingSnap.journal) ? [...existingSnap.journal] : [],
          lastPreCompactTsMs:
            typeof existingSnap.lastPreCompactTsMs === 'number'
              ? existingSnap.lastPreCompactTsMs
              : null,
          lastPreCompactEventId:
            typeof existingSnap.lastPreCompactEventId === 'string'
              ? existingSnap.lastPreCompactEventId
              : null,
          updatedAtMs: nowMs,
        }
      : emptySnapshot(nowMs);

  const existingCur = readJsonFileSafe<SessionCompactCursorV1>(cursorPath);
  const cursor: SessionCompactCursorV1 =
    existingCur && existingCur.v === 1
      ? {
          v: 1,
          compactEpoch: Number(existingCur.compactEpoch ?? 0),
          injectedEpoch: Number(existingCur.injectedEpoch ?? 0),
          boundaryTsMs: Number(existingCur.boundaryTsMs ?? 0),
          recalledIds: Array.isArray(existingCur.recalledIds)
            ? existingCur.recalledIds.slice(-MAX_RECALLED_IDS)
            : [],
          foldedUpToFile:
            typeof existingCur.foldedUpToFile === 'string' ? existingCur.foldedUpToFile : null,
          lastPreCompactEventId:
            typeof existingCur.lastPreCompactEventId === 'string'
              ? existingCur.lastPreCompactEventId
              : null,
        }
      : emptyCursor();

  let allEventFiles: string[] = [];
  if (existsSync(dir)) {
    try {
      allEventFiles = readdirSync(dir)
        .filter((f) => f.startsWith('ev-') && f.endsWith('.json'))
        .sort();
    } catch (err) {
      logHookError(navmarkHome, { stage: 'hot_state_readdir', error: err });
    }
  }

  const newFiles = cursor.foldedUpToFile
    ? allEventFiles.filter((f) => f > cursor.foldedUpToFile!)
    : allEventFiles;

  const prevFoldedUpToFile = cursor.foldedUpToFile;
  const prevCompactEpoch = cursor.compactEpoch;
  const prevBoundaryTsMs = cursor.boundaryTsMs;
  const prevLastPreCompactEventId = cursor.lastPreCompactEventId;
  const existingJournalIds = new Set(snapshot.journal.map((j) => j.id));
  const actuallyReadFiles: string[] = [];
  let hadNewPreCompact = false;

  for (const fileName of newFiles) {
    const filePath = join(dir, fileName);
    const ev = readJsonFileSafe<HotSessionEventV1>(filePath);
    actuallyReadFiles.push(fileName);
    if (!ev || ev.v !== 1) continue;

    if (ev.kind === 'cmd_fail' || ev.kind === 'edit_fail') {
      const key = ev.errorKey || ev.id;
      snapshot.openErrors[key] = {
        errorKey: key,
        kind: ev.kind,
        summary: ev.summary,
        ...(ev.path ? { path: ev.path } : {}),
        ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
        tsMs: ev.tsMs,
      };
    } else if (ev.kind === 'cmd_ok') {
      if (ev.errorKey && snapshot.openErrors[ev.errorKey]) {
        delete snapshot.openErrors[ev.errorKey];
      }
    } else if (ev.kind === 'edit') {
      if (ev.errorKey && snapshot.openErrors[ev.errorKey]) {
        delete snapshot.openErrors[ev.errorKey];
      }
      if (ev.path) {
        const prev = snapshot.editedFiles[ev.path];
        snapshot.editedFiles[ev.path] = {
          path: ev.path,
          count: (prev?.count ?? 0) + 1,
          lastTsMs: Math.max(prev?.lastTsMs ?? 0, ev.tsMs),
        };
      }
    } else if (ev.kind === 'pre_compact') {
      snapshot.lastPreCompactTsMs = ev.tsMs;
      snapshot.lastPreCompactEventId = ev.id;
      if (ev.id !== cursor.lastPreCompactEventId) {
        cursor.compactEpoch += 1;
        cursor.boundaryTsMs = ev.tsMs;
        cursor.lastPreCompactEventId = ev.id;
        hadNewPreCompact = true;
      }
    }

    if (ev.kind !== 'pre_compact' && !existingJournalIds.has(ev.id)) {
      existingJournalIds.add(ev.id);
      snapshot.journal.push({
        id: ev.id,
        tsMs: ev.tsMs,
        kind: ev.kind,
        summary: ev.summary,
        ...(ev.path ? { path: ev.path } : {}),
        ...(ev.ref ? { ref: ev.ref } : {}),
      });
    }
  }

  if (actuallyReadFiles.length > 0) {
    cursor.foldedUpToFile = actuallyReadFiles[actuallyReadFiles.length - 1]!;
  }

  // Enforce strict O(N) caps on openErrors, editedFiles, and journal so snapshot stays <= 20 KiB
  // even after 500+ distinct file edits without repeated full-snapshot JSON.stringify loops.
  const MAX_SNAPSHOT_OPEN_ERRORS = 24;
  const MAX_SNAPSHOT_EDITED_FILES = 48;
  const MAX_SNAPSHOT_JOURNAL = 64;

  const openErrorEntries = Object.values(snapshot.openErrors);
  if (openErrorEntries.length > MAX_SNAPSHOT_OPEN_ERRORS) {
    openErrorEntries.sort((a, b) => b.tsMs - a.tsMs);
    const nextOpenErrors: typeof snapshot.openErrors = {};
    for (const item of openErrorEntries.slice(0, MAX_SNAPSHOT_OPEN_ERRORS)) {
      nextOpenErrors[item.errorKey] = item;
    }
    snapshot.openErrors = nextOpenErrors;
  }

  const editedFileEntries = Object.values(snapshot.editedFiles);
  if (editedFileEntries.length > MAX_SNAPSHOT_EDITED_FILES) {
    editedFileEntries.sort((a, b) => b.lastTsMs - a.lastTsMs);
    const nextEditedFiles: typeof snapshot.editedFiles = {};
    for (const item of editedFileEntries.slice(0, MAX_SNAPSHOT_EDITED_FILES)) {
      nextEditedFiles[item.path] = item;
    }
    snapshot.editedFiles = nextEditedFiles;
  }

  if (snapshot.journal.length > MAX_SNAPSHOT_JOURNAL) {
    snapshot.journal = snapshot.journal.slice(-MAX_SNAPSHOT_JOURNAL);
  }

  // Single-pass byte-budget enforcement for openErrors + editedFiles + journal (<= SNAPSHOT_MAX_BYTES)
  const measureBytes = (val: unknown): number => Buffer.byteLength(JSON.stringify(val), 'utf8');
  const emptyJournalSnap = { ...snapshot, journal: [] as typeof snapshot.journal };
  let baseBytes = measureBytes(emptyJournalSnap);

  // Reserve room for journal (at least 6 KiB when available) by trimming oldest editedFiles/openErrors if huge
  const MAX_BASE_BYTES = SNAPSHOT_MAX_BYTES - 6_144;
  if (baseBytes > MAX_BASE_BYTES) {
    const sortedEdits = Object.values(snapshot.editedFiles).sort((a, b) => b.lastTsMs - a.lastTsMs);
    const keptEdits: typeof snapshot.editedFiles = {};
    let editsBudget = 4_096;
    for (const item of sortedEdits) {
      const cost = measureBytes(item) + item.path.length + 6;
      if (editsBudget - cost < 0 && Object.keys(keptEdits).length > 0) break;
      keptEdits[item.path] = item;
      editsBudget -= cost;
    }
    snapshot.editedFiles = keptEdits;

    const sortedErrs = Object.values(snapshot.openErrors).sort((a, b) => b.tsMs - a.tsMs);
    const keptErrs: typeof snapshot.openErrors = {};
    let errsBudget = 6_144;
    for (const item of sortedErrs) {
      const cost = measureBytes(item) + item.errorKey.length + 6;
      if (errsBudget - cost < 0 && Object.keys(keptErrs).length > 0) break;
      keptErrs[item.errorKey] = item;
      errsBudget -= cost;
    }
    snapshot.openErrors = keptErrs;
    baseBytes = measureBytes({ ...snapshot, journal: [] });
  }

  const journalBudget = Math.max(0, SNAPSHOT_MAX_BYTES - baseBytes - 32);
  if (snapshot.journal.length > 0) {
    const keptRev: typeof snapshot.journal = [];
    let used = 0;
    for (let i = snapshot.journal.length - 1; i >= 0; i -= 1) {
      const entry = snapshot.journal[i]!;
      const cost = measureBytes(entry) + 2;
      if (used + cost > journalBudget) break;
      keptRev.push(entry);
      used += cost;
    }
    keptRev.reverse();
    snapshot.journal = keptRev;
  }

  let persisted = false;
  try {
    writeJsonAtomic(snapshotPath, snapshot);
    writeJsonAtomic(cursorPath, cursor);
    persisted = true;
  } catch (err) {
    // I1: Never advance persisted cursor or unlink raw event files when snapshot persistence fails.
    cursor.foldedUpToFile = prevFoldedUpToFile;
    cursor.compactEpoch = prevCompactEpoch;
    cursor.boundaryTsMs = prevBoundaryTsMs;
    cursor.lastPreCompactEventId = prevLastPreCompactEventId;
    logHookError(navmarkHome, { stage: 'hot_state_save', error: err });
  }

  // Safe cleanup of already-folded event files ONLY after snapshot & cursor persisted cleanly
  if (persisted && allEventFiles.length > 0 && cursor.foldedUpToFile) {
    let totalBytes = 0;
    const foldableFiles: string[] = [];
    for (const f of allEventFiles) {
      if (f <= cursor.foldedUpToFile) {
        foldableFiles.push(f);
      }
      try {
        totalBytes += statSync(join(dir, f)).size;
      } catch {
        // ignore concurrent unlink
      }
    }
    if (
      foldableFiles.length > 0 &&
      (allEventFiles.length > CLEANUP_FILE_THRESHOLD || totalBytes > CLEANUP_BYTES_THRESHOLD)
    ) {
      for (const f of foldableFiles) {
        try {
          unlinkSync(join(dir, f));
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    dir,
    snapshot,
    cursor,
    hadNewPreCompact,
    foldedFileCount: actuallyReadFiles.length,
    persisted,
  };
}

export function saveHotSessionCursor(
  navmarkHome: string | undefined,
  harness: string,
  sessionId: string,
  cursor: SessionCompactCursorV1,
): void {
  try {
    const dir = sessionHotStateDir(navmarkHome, harness, sessionId);
    const bounded: SessionCompactCursorV1 = {
      ...cursor,
      recalledIds: [...new Set(cursor.recalledIds)].slice(-MAX_RECALLED_IDS),
    };
    writeJsonAtomic(join(dir, 'cursor.json'), bounded);
  } catch (err) {
    logHookError(navmarkHome, { stage: 'hot_state_cursor_save', error: err });
  }
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function formatActiveItemSection(input: {
  binding: SessionBindingProjectionV1 | null;
  branchItem: FastProjectActiveItemSummary | null;
  candidateItem: FastProjectActiveItemSummary | null;
}): string {
  if (input.binding) {
    const b = input.binding;
    const lines = [
      `Active Item (bound): ${b.boundItemId} [${b.status}] ${b.title}`,
      ...(b.latestProgress ? [`  Progress: ${b.latestProgress}`] : []),
      ...(b.nextStep ? [`  Next: ${b.nextStep}`] : []),
      ...(b.blockedReason ? [`  Blocked: ${b.blockedReason}`] : []),
      ...(b.staleOrFailedChecks.length > 0
        ? [`  Stale/Failed checks: ${b.staleOrFailedChecks.join(', ')}`]
        : []),
    ];
    const full = lines.join('\n');
    if (byteLen(full) <= ACTIVE_ITEM_SECTION_MAX_BYTES) return full;
    return `Active Item (bound): ${b.boundItemId} [${b.status}] — call navmark_drilldown(ref:"item:${b.boundItemId}") for full state.`;
  }

  if (input.branchItem) {
    const item = input.branchItem;
    const lines = [
      `Active Item (branch-matched): ${item.id} [${item.status}] ${item.title}`,
      ...(item.latestProgress ? [`  Progress: ${item.latestProgress}`] : []),
      ...(item.nextStep ? [`  Next: ${item.nextStep}`] : []),
      ...(item.blockedReason ? [`  Blocked: ${item.blockedReason}`] : []),
      ...(item.staleOrFailedChecks.length > 0
        ? [`  Stale/Failed checks: ${item.staleOrFailedChecks.join(', ')}`]
        : []),
    ];
    const full = lines.join('\n');
    if (byteLen(full) <= ACTIVE_ITEM_SECTION_MAX_BYTES) return full;
    return `Active Item (branch-matched): ${item.id} [${item.status}] — call navmark_drilldown(ref:"item:${item.id}") for full state.`;
  }

  if (input.candidateItem) {
    const item = input.candidateItem;
    const compact = `Candidate recent project item (unconfirmed): ${item.id} [${item.status}] ${item.title}`;
    if (byteLen(compact) <= ACTIVE_ITEM_SECTION_MAX_BYTES) return compact;
    return `Candidate recent project item (unconfirmed): ${item.id} [${item.status}] — call navmark_drilldown(ref:"item:${item.id}")`;
  }

  return '';
}

/**
 * Render deterministic `<= 2,048 B` UTF-8 compaction recovery block (no dynamic clocks,
 * never slices mid-sentence).
 */
export function renderCompactionStateBlock(input: {
  projectKey?: string | null;
  branch?: string | null;
  snapshot: HotSessionSnapshotV1;
  boundaryTsMs?: number;
  binding: SessionBindingProjectionV1 | null;
  branchItem: FastProjectActiveItemSummary | null;
  candidateItem: FastProjectActiveItemSummary | null;
}): { block: string | null; surfacedIds: string[] } {
  const safeProject = sanitizeLine(input.projectKey ?? 'workspace', 64).replace(/["<>]/g, '');
  const safeBranch = sanitizeLine(input.branch ?? 'HEAD', 64).replace(/["<>]/g, '');
  const openTag = `<navmark_compaction_state project="${safeProject}" branch="${safeBranch}">`;
  const closeTag = '</navmark_compaction_state>';
  const envelopeBytes = byteLen(`${openTag}\n\n${closeTag}`);
  let remaining = COMPACTION_STATE_MAX_BYTES - envelopeBytes;
  if (remaining <= 64) return { block: null, surfacedIds: [] };

  const sections: string[] = [];
  const surfacedIds: string[] = [];

  const appendSection = (sectionText: string): boolean => {
    if (!sectionText) return false;
    const extra = sections.length > 0 ? 1 + byteLen(sectionText) : byteLen(sectionText);
    if (extra > remaining) return false;
    sections.push(sectionText);
    remaining -= extra;
    return true;
  };

  // 1. Active Item (highest priority, <= 650 B)
  const itemSection = formatActiveItemSection({
    binding: input.binding,
    branchItem: input.branchItem,
    candidateItem: input.candidateItem,
  });
  if (itemSection) {
    appendSection(itemSection);
  }

  // 2. Open Errors (up to 4, <= 600 B, newest first)
  const openErrors = Object.values(input.snapshot.openErrors)
    .sort((a, b) => b.tsMs - a.tsMs)
    .slice(0, 4);
  if (openErrors.length > 0) {
    const header = 'Open Errors:';
    const lines = [header];
    let used = byteLen(header);
    const cap = Math.min(OPEN_ERRORS_SECTION_MAX_BYTES, remaining - (sections.length > 0 ? 1 : 0));
    for (const err of openErrors) {
      const line = `- [${err.kind}] ${err.summary}`;
      const lineBytes = 1 + byteLen(line);
      if (used + lineBytes > cap) break;
      lines.push(line);
      used += lineBytes;
    }
    if (lines.length > 1) {
      appendSection(lines.join('\n'));
    }
  }

  // 3. Edited Files (relative paths + edit counts, <= 400 B)
  const editedFiles = Object.values(input.snapshot.editedFiles).sort(
    (a, b) => b.lastTsMs - a.lastTsMs || a.path.localeCompare(b.path),
  );
  if (editedFiles.length > 0) {
    const cap = Math.min(EDITED_FILES_SECTION_MAX_BYTES, remaining - (sections.length > 0 ? 1 : 0));
    const prefix = 'Edited Files: ';
    const parts: string[] = [];
    let used = byteLen(prefix);
    for (const ef of editedFiles) {
      const token = ef.count > 1 ? `${ef.path} (x${ef.count})` : ef.path;
      const addBytes = (parts.length > 0 ? 2 : 0) + byteLen(token);
      if (used + addBytes > cap) break;
      parts.push(token);
      used += addBytes;
    }
    if (parts.length > 0) {
      appendSection(`${prefix}${parts.join(', ')}`);
    }
  }

  // 4. Recent Journal (remaining bytes, newest first, complete lines only)
  const boundary = input.boundaryTsMs && input.boundaryTsMs > 0 ? input.boundaryTsMs : Infinity;
  const journalCandidates = [...input.snapshot.journal]
    .filter((j) => j.tsMs <= boundary)
    .sort((a, b) => b.tsMs - a.tsMs);
  if (journalCandidates.length > 0 && remaining > 40) {
    const header = 'Recent Session Journal:';
    const lines = [header];
    const cap = remaining - (sections.length > 0 ? 1 : 0);
    let used = byteLen(header);
    for (const entry of journalCandidates) {
      const line = `- [${entry.kind}] ${entry.summary}`;
      const addBytes = 1 + byteLen(line);
      if (used + addBytes > cap) continue;
      lines.push(line);
      used += addBytes;
      surfacedIds.push(entry.id);
      if (lines.length >= 10) break;
    }
    if (lines.length > 1) {
      appendSection(lines.join('\n'));
    }
  }

  if (sections.length === 0) {
    return { block: null, surfacedIds: [] };
  }

  const block = `${openTag}\n${sections.join('\n')}\n${closeTag}`;
  return { block, surfacedIds };
}

/**
 * Post-compaction Turn-boundary Recall (`<= 800 B` UTF-8):
 * Lightweight BM25-lite matching over pre-boundary un-recalled journal entries requiring
 * `>= 2` distinct effective query tokens.
 */
export function buildPostCompactionRecall(
  snapshot: HotSessionSnapshotV1,
  cursor: SessionCompactCursorV1,
  queryText: string,
): { block: string | null; recalledIds: string[] } {
  if (cursor.compactEpoch <= 0 || cursor.boundaryTsMs <= 0) {
    return { block: null, recalledIds: [] };
  }
  const queryTokens = [...new Set(tokenizeSearchText(queryText).filter((t) => t.length >= 2))].slice(
    0,
    40,
  );
  if (queryTokens.length < 2) {
    return { block: null, recalledIds: [] };
  }

  const alreadyRecalled = new Set(cursor.recalledIds);
  const pool = snapshot.journal.filter(
    (j) => j.tsMs <= cursor.boundaryTsMs && !alreadyRecalled.has(j.id),
  );
  if (pool.length === 0) {
    return { block: null, recalledIds: [] };
  }

  // Compute document frequency across pool for lightweight IDF
  const docTokens = pool.map((entry) => {
    const text = `${entry.summary} ${entry.path ?? ''} ${entry.ref ?? ''}`;
    const toks = new Set(tokenizeSearchText(text).filter((t) => t.length >= 2));
    return { entry, toks };
  });

  const df = new Map<string, number>();
  for (const dt of docTokens) {
    for (const tok of dt.toks) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
  }

  const N = pool.length;
  const scored: Array<{ entry: HotJournalEntry; score: number }> = [];
  for (const { entry, toks } of docTokens) {
    let distinctHits = 0;
    let score = 0;
    for (const qt of queryTokens) {
      if (toks.has(qt)) {
        distinctHits += 1;
        const n = df.get(qt) ?? 1;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        score += 1 + idf + (qt.length >= 4 ? 0.4 : 0);
      }
    }
    if (distinctHits >= 2) {
      scored.push({ entry, score });
    }
  }

  if (scored.length === 0) {
    return { block: null, recalledIds: [] };
  }

  scored.sort((a, b) => b.score - a.score || b.entry.tsMs - a.entry.tsMs);

  const openTag = '<navmark_session_recall>';
  const closeTag = '</navmark_session_recall>';
  let used = byteLen(`${openTag}\n\n${closeTag}`);
  const lines: string[] = [];
  const recalledIds: string[] = [];

  for (const { entry } of scored) {
    if (lines.length >= 3) break;
    const line = `- [${entry.kind}] ${entry.summary}`;
    const addBytes = (lines.length > 0 ? 1 : 0) + byteLen(line);
    if (used + addBytes > RECALL_BLOCK_MAX_BYTES) continue;
    lines.push(line);
    used += addBytes;
    recalledIds.push(entry.id);
  }

  if (lines.length === 0) {
    return { block: null, recalledIds: [] };
  }
  return {
    block: `${openTag}\n${lines.join('\n')}\n${closeTag}`,
    recalledIds,
  };
}
