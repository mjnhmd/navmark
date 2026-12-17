import type { Db } from '../db/index.js';
import { ValidationError } from './errors.js';
import { resolveProject } from './projects.js';
import type { ItemKind, ItemStatus, SearchHit } from './types.js';

export interface SearchOptions {
  limit?: number;
  statuses?: ItemStatus[];
  kinds?: ItemKind[];
  projectKey?: string;
  types?: Array<SearchHit['type']>;
}

interface RawHit extends SearchHit {
  sortAt: string;
  score: number;
}

function termCount(text: string, term: string): number {
  if (!text || !term) return 0;
  const haystack = text.toLowerCase();
  const needle = term.toLowerCase();
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx >= 0 && count < 50) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function proximityBonus(index: number): number {
  if (index < 0) return 0;
  return Math.max(0, 20 - Math.round(index / 20));
}

function firstIndex(text: string, term: string): number {
  if (!text || !term) return -1;
  return text.toLowerCase().indexOf(term.toLowerCase());
}

/** FTS5 trigram requires at least 3 characters; shorter queries fall back to LIKE substring matching. */
export function ftsQueryFor(term: string): string | null {
  const cleaned = term.trim();
  if (cleaned.length < 3) return null;
  return `"${cleaned.replace(/"/g, '""')}"`;
}

function snippetAround(text: string, term: string, width = 60): string | null {
  if (!text) return null;
  const idx = text.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) return text.slice(0, width);
  const start = Math.max(0, idx - Math.floor(width / 3));
  const end = Math.min(text.length, start + width);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function itemProjectKeys(db: Db, itemId: string): string[] {
  return db
    .prepare<{ project_key: string }>(
      'SELECT p.project_key FROM item_project ip JOIN project p ON p.id = ip.project_id WHERE ip.item_id = ?',
    )
    .all(itemId)
    .map((r) => r.project_key);
}

function sourceItemIds(db: Db, sourceIds: number[]): Map<number, string[]> {
  const result = new Map<number, string[]>();
  if (sourceIds.length === 0) return result;
  const rows = db
    .prepare<{ source_id: number; item_id: string }>(
      `SELECT e.source_id, e.item_id FROM item_evidence e JOIN item i ON i.id = e.item_id
        WHERE e.source_id IN (${sourceIds.map(() => '?').join(',')})
        ORDER BY i.updated_at DESC, e.item_id`,
    )
    .all(...sourceIds);
  for (const row of rows) {
    const list = result.get(row.source_id);
    if (list) list.push(row.item_id);
    else result.set(row.source_id, [row.item_id]);
  }
  return result;
}

/**
 * Hybrid deterministic search: exact ID / tracker key + FTS5 trigram + escaped LIKE substring.
 */
export function searchAll(db: Db, query: string, opts: SearchOptions = {}): SearchHit[] {
  const term = query.trim();
  if (!term) throw new ValidationError('Search query cannot be empty');
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);
  const types = opts.types ?? ['item', 'source', 'project'];
  const hits = new Map<string, RawHit>();

  const add = (hit: RawHit) => {
    const key = `${hit.type}:${hit.id}`;
    const existing = hits.get(key);
    if (!existing) {
      hits.set(key, hit);
      return;
    }
    if (!existing.reason.includes(hit.reason)) {
      existing.reason = `${existing.reason},${hit.reason}`;
    }
    if (hit.score > existing.score) {
      existing.score = hit.score;
    }
  };

  const projectFilter = opts.projectKey ? resolveProject(db, opts.projectKey) : null;
  if (opts.projectKey && !projectFilter) return [];

  if (types.includes('item')) {
    const idPattern = /^(REQ|BUG)[-\s]?(\d{1,5})$/i.exec(term);
    if (idPattern) {
      const id = `${(idPattern[1] ?? '').toUpperCase()}-${String(Number(idPattern[2])).padStart(4, '0')}`;
      const rows = db
        .prepare<Record<string, unknown>>('SELECT * FROM item WHERE id = ?')
        .all(id);
      for (const row of rows) {
        const itemId = String(row.id);
        add({
          type: 'item',
          id: itemId,
          title: String(row.title),
          snippet: String(row.description ?? '').slice(0, 80) || null,
          reason: 'id',
          status: String(row.status),
          projects: itemProjectKeys(db, itemId),
          freshness: String(row.updated_at),
          sortAt: String(row.updated_at),
          score: 300,
        });
      }
    }

    const fts = ftsQueryFor(term);
    if (fts) {
      try {
        const rows = db
          .prepare<Record<string, unknown>>(
            `SELECT i.*, snippet(item_fts, 2, '[', ']', '…', 12) AS snip
             FROM item_fts JOIN item i ON i.id = item_fts.item_id
             WHERE item_fts MATCH ? LIMIT 60`,
          )
          .all(fts);
        for (const row of rows) {
          const itemId = String(row.id);
          add({
            type: 'item',
            id: itemId,
            title: String(row.title),
            snippet: (row.snip as string | null) ?? null,
            reason: 'fts',
            status: String(row.status),
            projects: itemProjectKeys(db, itemId),
            freshness: String(row.updated_at),
            sortAt: String(row.updated_at),
            score: 200 + (String(row.title).toLowerCase().includes(term.toLowerCase()) ? 30 : 0),
          });
        }
      } catch {
        // Fall back cleanly to substring search on malformed FTS syntax.
      }
    }

    const variant = term.replace(/[\\%_]/g, (m) => `\\${m}`);
    const likeEsc = `%${variant}%`;
    const rows = db
      .prepare<Record<string, unknown>>(
        `SELECT * FROM item
         WHERE title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\'
            OR coalesce(tracker_key,'') LIKE ? ESCAPE '\\'
            OR coalesce(acceptance,'') LIKE ? ESCAPE '\\' OR coalesce(latest_progress,'') LIKE ? ESCAPE '\\'
            OR coalesce(reproduction_steps,'') LIKE ? ESCAPE '\\'
         LIMIT 100`,
      )
      .all(likeEsc, likeEsc, likeEsc, likeEsc, likeEsc, likeEsc, likeEsc);
    for (const row of rows) {
      const itemId = String(row.id);
      add({
        type: 'item',
        id: itemId,
        title: String(row.title),
        snippet:
          snippetAround(String(row.description ?? ''), term) ??
          snippetAround(String(row.reproduction_steps ?? ''), term) ??
          snippetAround(String(row.latest_progress ?? ''), term) ??
          (row.tracker_key ? String(row.tracker_key) : null),
        reason: 'substring',
        status: String(row.status),
        projects: itemProjectKeys(db, itemId),
        freshness: String(row.updated_at),
        sortAt: String(row.updated_at),
        score: 180 + (String(row.title).toLowerCase().includes(term.toLowerCase()) ? 40 : 0),
      });
    }
  }

  if (types.includes('source')) {
    const escaped = `%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const rows = db
      .prepare<Record<string, unknown>>(
        `SELECT s.*, p.project_key FROM source s LEFT JOIN project p ON p.id = s.project_id
         WHERE coalesce(s.path,'') LIKE ? ESCAPE '\\' OR coalesce(s.excerpt,'') LIKE ? ESCAPE '\\'
         ORDER BY s.id
         LIMIT 200`,
      )
      .all(escaped, escaped);
    const evidenceItems = sourceItemIds(
      db,
      rows.map((row) => Number(row.id)),
    );
    for (const row of rows) {
      const path = String(row.path ?? '');
      const excerpt = String(row.excerpt ?? '');
      const inPath = path.toLowerCase().includes(term.toLowerCase());
      const count = termCount(excerpt, term);
      add({
        type: 'source',
        id: String(row.id),
        title: String(row.path ?? row.commit_sha ?? `source ${row.id}`),
        snippet: snippetAround(excerpt, term),
        reason: 'source',
        status: String(row.state),
        projects: row.project_key ? [String(row.project_key)] : [],
        freshness: String(row.observed_at),
        sortAt: String(row.observed_at),
        itemIds: (evidenceItems.get(Number(row.id)) ?? []).slice(0, 5),
        openableDoc: row.kind === 'doc' && Boolean(row.body_text),
        score:
          100 +
          Math.min(100, count * 10) +
          (inPath ? 30 : 0) +
          proximityBonus(firstIndex(excerpt, term)),
      });
    }
  }

  if (types.includes('project')) {
    const rows = db
      .prepare<Record<string, unknown>>(
        `SELECT * FROM project WHERE lower(project_key) LIKE ? OR lower(coalesce(alias,'')) LIKE ? OR lower(display_name) LIKE ?`,
      )
      .all(`%${term.toLowerCase()}%`, `%${term.toLowerCase()}%`, `%${term.toLowerCase()}%`);
    for (const row of rows) {
      if (projectFilter && Number(row.id) !== projectFilter.id) continue;
      const key = String(row.project_key);
      const alias = String(row.alias ?? '');
      const name = String(row.display_name);
      const exact = [key, alias, name].some((v) => v.toLowerCase() === term.toLowerCase());
      add({
        type: 'project',
        id: key,
        title: name,
        snippet: key,
        reason: 'project',
        status: row.archived === 1 ? 'archived' : 'active',
        projects: [key],
        freshness: String(row.updated_at),
        sortAt: String(row.updated_at),
        score: exact ? 320 : 60,
      });
    }
  }

  let results = [...hits.values()];
  if (projectFilter) {
    results = results.filter((h) =>
      h.type === 'project'
        ? h.id === projectFilter.projectKey
        : h.projects.includes(projectFilter.projectKey),
    );
  }
  if (opts.statuses?.length) {
    results = results.filter(
      (h) => h.type !== 'item' || (h.status && opts.statuses?.includes(h.status as ItemStatus)),
    );
  }
  if (opts.kinds?.length) {
    const allowedIds = new Set(
      db
        .prepare<{ id: string }>(
          `SELECT id FROM item WHERE kind IN (${opts.kinds.map(() => '?').join(',')})`,
        )
        .all(...opts.kinds)
        .map((r) => r.id),
    );
    results = results.filter((h) => h.type !== 'item' || allowedIds.has(h.id));
  }

  const typeRank: Record<SearchHit['type'], number> = { item: 0, source: 1, project: 2 };
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const t = typeRank[a.type] - typeRank[b.type];
    if (t !== 0) return t;
    return b.sortAt.localeCompare(a.sortAt);
  });

  return results.slice(0, limit).map(({ sortAt: _sortAt, score: _score, ...rest }) => rest);
}
