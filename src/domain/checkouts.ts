import type { Db } from '../db/index.js';

export function primaryCheckoutId(db: Db, projectId: number): number | null {
  const row = db
    .prepare<{ id: number }>(
      `SELECT id FROM checkout
        WHERE project_id = ? AND kind = 'clone' AND state = 'ok'
        ORDER BY observed_at DESC, id DESC LIMIT 1`,
    )
    .get(projectId);
  return row?.id ?? null;
}

export interface CanonicalDocSource {
  id: number;
  project_id: number;
  project_key: string;
  path: string;
  state: string;
  source_version: string | null;
  observed_at: string;
  checkout_id: number | null;
}

export function canonicalDocSources(
  db: Db,
  projectId: number,
  options: { requireBody?: boolean; requireChunks?: boolean } = {},
): CanonicalDocSource[] {
  const primary = primaryCheckoutId(db, projectId);
  const rows = db
    .prepare<CanonicalDocSource & { preference: number }>(
      `SELECT s.id, s.project_id, p.project_key, s.path, s.state, s.source_version,
              s.observed_at, s.checkout_id,
              CASE WHEN s.checkout_id = ? THEN 2
                   WHEN c.kind = 'clone' THEN 1
                   ELSE 0 END AS preference
         FROM source s
         JOIN project p ON p.id = s.project_id
         LEFT JOIN checkout c ON c.id = s.checkout_id
        WHERE s.project_id = ? AND s.kind = 'doc' AND s.state = 'available' AND s.path IS NOT NULL
          ${options.requireBody ? 'AND s.body_text IS NOT NULL AND LENGTH(s.body_text) > 0' : ''}
          ${options.requireChunks ? 'AND EXISTS (SELECT 1 FROM doc_chunk ch WHERE ch.source_id = s.id)' : ''}
        ORDER BY s.path, preference DESC, s.observed_at DESC, s.id DESC`,
    )
    .all(primary, projectId);

  const seen = new Set<string>();
  const out: CanonicalDocSource[] = [];
  for (const row of rows) {
    if (seen.has(row.path)) continue;
    seen.add(row.path);
    const { preference: _preference, ...rest } = row;
    out.push(rest);
  }
  return out;
}
