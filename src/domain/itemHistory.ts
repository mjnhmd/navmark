import type { Db } from '../db/index.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { getItem } from './items.js';
import { redactText } from './projectKey.js';
import type { Actor, HistoryBackendKind, ItemHistoryLink } from './types.js';
import { idempotentMutation } from './worklinks.js';

export interface HistoryLinkInput {
  backend?: HistoryBackendKind;
  harness: string;
  sessionId: string;
  deviceId: string;
  projectKey?: string | null;
  historyProject?: string | null;
  sessionTitle?: string | null;
  sessionAt?: string | null;
  note?: string | null;
}

export interface HistoryLinkMutation {
  link: ItemHistoryLink;
  created: boolean;
  updated: boolean;
  version: number;
}

export interface HistoryLinkState {
  itemId: string;
  version: number;
  links: ItemHistoryLink[];
}

function clean(
  value: string | null | undefined,
  label: string,
  max: number,
  multiline = false,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ValidationError(`${label} must be a string`);
  const result = redactText(value).trim();
  if (!result) return null;
  if (result.length > max) throw new ValidationError(`${label} cannot exceed ${max} characters`);
  if (result.includes('\0') || (!multiline && /[\r\n]/.test(result))) {
    throw new ValidationError(
      `${label} cannot contain ${multiline ? 'null bytes' : 'newlines or null bytes'}`,
    );
  }
  return result;
}

function required(value: string, label: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value.trim())) {
    throw new ValidationError(`Invalid format for ${label}`);
  }
  return value.trim();
}

function validated(input: HistoryLinkInput): {
  backend: HistoryBackendKind;
  harness: string;
  sessionId: string;
  deviceId: string;
  projectKey: string | null;
  historyProject: string | null;
  sessionTitle: string | null;
  sessionAt: string | null;
  note: string | null;
} {
  const backend: HistoryBackendKind =
    input.backend === 'legacy' || input.backend === 'plugin' ? input.backend : 'builtin';
  const harness = required(input.harness, 'harness', /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/);
  const sessionId = required(input.sessionId, 'sessionId', /^[A-Za-z0-9][A-Za-z0-9._:-]{3,127}$/);
  const deviceId = required(input.deviceId, 'deviceId', /^[A-Za-z0-9_-]{2,128}$/);
  const projectKey = clean(input.projectKey, 'projectKey', 300);
  if (projectKey && !/^[a-z0-9.-]+\/[^/\s]+\/[^/\s]+$/i.test(projectKey)) {
    throw new ValidationError('projectKey must match host/owner/repo');
  }
  const historyProject = clean(input.historyProject, 'historyProject', 1_024);
  const sessionTitle = clean(input.sessionTitle, 'sessionTitle', 500);
  const sessionAt = clean(input.sessionAt, 'sessionAt', 80);
  if (sessionAt && !Number.isFinite(Date.parse(sessionAt))) {
    throw new ValidationError('sessionAt must be a valid ISO timestamp');
  }
  const note = clean(input.note, 'note', 2_000, true);
  return {
    backend,
    harness,
    sessionId,
    deviceId,
    projectKey,
    historyProject,
    sessionTitle,
    sessionAt,
    note,
  };
}

function normalizeBackend(raw: unknown): HistoryBackendKind {
  if (raw === 'legacy' || raw === 'plugin') return raw;
  return 'builtin';
}

function loadById(db: Db, id: number): ItemHistoryLink {
  const row = db
    .prepare<Record<string, string | number | null>>(
      `SELECT id,item_id,backend,harness,session_id,device_id,project_key,history_project,
              session_title,session_at,note,created_at,updated_at
         FROM item_history_link WHERE id=?`,
    )
    .get(id);
  if (!row) throw new NotFoundError('History link does not exist');
  return {
    id: Number(row.id),
    itemId: String(row.item_id),
    backend: normalizeBackend(row.backend),
    harness: String(row.harness),
    sessionId: String(row.session_id),
    deviceId: String(row.device_id),
    projectKey: row.project_key === null ? null : String(row.project_key),
    historyProject: row.history_project === null ? null : String(row.history_project),
    sessionTitle: row.session_title === null ? null : String(row.session_title),
    sessionAt: row.session_at === null ? null : String(row.session_at),
    note: row.note === null ? null : String(row.note),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function listItemHistoryLinks(db: Db, itemIdOrPrefix: string): HistoryLinkState {
  const item = getItem(db, itemIdOrPrefix);
  const rows = db
    .prepare<{ id: number }>(
      `SELECT id FROM item_history_link WHERE item_id=? ORDER BY updated_at DESC,id DESC`,
    )
    .all(item.id);
  return {
    itemId: item.id,
    version: item.version,
    links: rows.map((row) => loadById(db, row.id)),
  };
}

export function getItemHistoryLink(
  db: Db,
  itemIdOrPrefix: string,
  linkId: number,
): ItemHistoryLink {
  const item = getItem(db, itemIdOrPrefix);
  const link = loadById(db, linkId);
  if (link.itemId !== item.id) {
    throw new NotFoundError('History link does not belong to this item');
  }
  return link;
}

export function attachItemHistoryLink(
  db: Db,
  itemIdOrPrefix: string,
  input: HistoryLinkInput,
  options: { expectVersion: number; idempotencyKey: string; actor?: Actor; source?: string },
): HistoryLinkMutation {
  const item = getItem(db, itemIdOrPrefix);
  if (!Number.isInteger(options.expectVersion) || options.expectVersion < 1) {
    throw new ValidationError('expectVersion is required');
  }
  const fields = validated(input);
  return idempotentMutation(
    db,
    `item.history:${item.id}`,
    options.idempotencyKey,
    { action: 'history.attach', input: fields, expectVersion: options.expectVersion },
    () => {
      const current = getItem(db, item.id);
      if (current.version !== options.expectVersion) {
        throw new ConflictError(
          'Item was updated concurrently; reload before linking history',
          current.version,
          ['historyLinks'],
        );
      }
      const existing = db
        .prepare<{ id: number }>(
          'SELECT id FROM item_history_link WHERE item_id=? AND backend=? AND harness=? AND session_id=?',
        )
        .get(item.id, fields.backend, fields.harness, fields.sessionId);
      const now = nowIso();
      if (existing) {
        const before = loadById(db, existing.id);
        const changed =
          before.deviceId !== fields.deviceId ||
          before.projectKey !== fields.projectKey ||
          before.historyProject !== fields.historyProject ||
          before.sessionTitle !== fields.sessionTitle ||
          before.sessionAt !== fields.sessionAt ||
          before.note !== fields.note;
        if (!changed) {
          return { link: before, created: false, updated: false, version: current.version };
        }
        db.prepare(
          `UPDATE item_history_link SET device_id=?,project_key=?,history_project=?,session_title=?,
             session_at=?,note=?,updated_at=? WHERE id=?`,
        ).run(
          fields.deviceId,
          fields.projectKey,
          fields.historyProject,
          fields.sessionTitle,
          fields.sessionAt,
          fields.note,
          now,
          existing.id,
        );
        db.prepare('UPDATE item SET version=version+1,updated_at=? WHERE id=?').run(now, item.id);
        db.prepare(
          `INSERT INTO item_revision(item_id,version,actor,source,field,old_value,new_value,at)
           VALUES(?,?,?,?,?,?,?,?)`,
        ).run(
          item.id,
          current.version + 1,
          options.actor ?? 'ai',
          options.source ?? 'cli:item.history.link',
          'history.update',
          before.sessionTitle,
          JSON.stringify({
            backend: fields.backend,
            harness: fields.harness,
            sessionId: fields.sessionId,
            note: fields.note,
          }),
          now,
        );
        return {
          link: loadById(db, existing.id),
          created: false,
          updated: true,
          version: current.version + 1,
        };
      }
      const result = db
        .prepare(
          `INSERT INTO item_history_link(item_id,backend,harness,session_id,device_id,project_key,
             history_project,session_title,session_at,note,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          item.id,
          fields.backend,
          fields.harness,
          fields.sessionId,
          fields.deviceId,
          fields.projectKey,
          fields.historyProject,
          fields.sessionTitle,
          fields.sessionAt,
          fields.note,
          now,
          now,
        );
      db.prepare('UPDATE item SET version=version+1,updated_at=? WHERE id=?').run(now, item.id);
      db.prepare(
        `INSERT INTO item_revision(item_id,version,actor,source,field,old_value,new_value,at)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).run(
        item.id,
        current.version + 1,
        options.actor ?? 'ai',
        options.source ?? 'cli:item.history.link',
        'history.add',
        null,
        JSON.stringify({
          backend: fields.backend,
          harness: fields.harness,
          sessionId: fields.sessionId,
          note: fields.note,
        }),
        now,
      );
      return {
        link: loadById(db, Number(result.lastInsertRowid)),
        created: true,
        updated: false,
        version: current.version + 1,
      };
    },
  );
}

export function unlinkItemHistoryLink(
  db: Db,
  itemIdOrPrefix: string,
  linkId: number,
  options: { expectVersion: number; idempotencyKey: string; actor?: Actor; source?: string },
): { itemId: string; linkId: number; version: number } {
  const item = getItem(db, itemIdOrPrefix);
  if (!Number.isInteger(linkId) || linkId < 1) {
    throw new ValidationError('Invalid history link ID');
  }
  return idempotentMutation(
    db,
    `item.history:${item.id}`,
    options.idempotencyKey,
    { action: 'history.remove', linkId, expectVersion: options.expectVersion },
    () => {
      const current = getItem(db, item.id);
      if (current.version !== options.expectVersion) {
        throw new ConflictError(
          'Item was updated concurrently; reload before unlinking history',
          current.version,
          ['historyLinks'],
        );
      }
      const link = getItemHistoryLink(db, item.id, linkId);
      db.prepare('DELETE FROM item_history_link WHERE id=?').run(link.id);
      const now = nowIso();
      db.prepare('UPDATE item SET version=version+1,updated_at=? WHERE id=?').run(now, item.id);
      db.prepare(
        `INSERT INTO item_revision(item_id,version,actor,source,field,old_value,new_value,at)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).run(
        item.id,
        current.version + 1,
        options.actor ?? 'ai',
        options.source ?? 'cli:item.history.unlink',
        'history.remove',
        link.sessionTitle ?? `${link.harness}:${link.sessionId}`,
        JSON.stringify({ linkId }),
        now,
      );
      return { itemId: item.id, linkId: link.id, version: current.version + 1 };
    },
  );
}
