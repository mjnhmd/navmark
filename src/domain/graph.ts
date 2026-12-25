import type { Db } from '../db/index.js';
import { listWorkstreams } from './boardIntelligence.js';
import { ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import {
  attachRelationContext,
  listAllItemRelations,
  relationViewsForItem,
} from './itemRelations.js';
import { attachProjectKeys, getItem, getItemDetail } from './items.js';
import { listProjects, requireProject } from './projects.js';
import {
  PROJECT_RELATION_KINDS,
  type CommitRecord,
  type ItemDetail,
  type ProjectRelation,
  type ProjectRelationKind,
  type UniverseAttribution,
  type UniverseData,
} from './types.js';

function parseRelationTriggers(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function normalizeRelationTriggers(triggers: readonly string[] | undefined): string[] {
  if (!triggers) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of triggers) {
    const clean = String(raw).trim().slice(0, 80);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 32) break;
  }
  return out;
}

export function listRelations(db: Db, projectKey?: string): ProjectRelation[] {
  const rows = db
    .prepare<{
      id: number;
      sourceProjectKey: string;
      targetProjectKey: string;
      kind: ProjectRelationKind;
      label: string;
      note: string | null;
      triggers_json?: string | null;
    }>(
      `SELECT r.id, s.project_key AS sourceProjectKey, t.project_key AS targetProjectKey,
              r.kind, r.label, r.note, r.triggers_json
         FROM project_relation r
         JOIN project s ON s.id = r.source_project_id
         JOIN project t ON t.id = r.target_project_id
         ${projectKey ? 'WHERE s.project_key = ? OR t.project_key = ?' : ''}
        ORDER BY r.id`,
    )
    .all(...(projectKey ? [projectKey, projectKey] : []));
  return rows.map((row) => ({
    id: row.id,
    sourceProjectKey: row.sourceProjectKey,
    targetProjectKey: row.targetProjectKey,
    kind: row.kind,
    label: row.label,
    note: row.note,
    triggers: parseRelationTriggers(row.triggers_json),
  }));
}

export function saveRelation(
  db: Db,
  input: {
    sourceProjectKey: string;
    targetProjectKey: string;
    kind: string;
    label: string;
    note?: string | null;
    triggers?: string[];
  },
): ProjectRelation {
  let source = requireProject(db, input.sourceProjectKey);
  let target = requireProject(db, input.targetProjectKey);
  if (source.id === target.id) {
    throw new ValidationError('A project cannot relate to itself');
  }
  if (!(PROJECT_RELATION_KINDS as readonly string[]).includes(input.kind)) {
    throw new ValidationError(
      `Relation kind must be one of: ${PROJECT_RELATION_KINDS.join(' / ')}`,
    );
  }
  const kind = input.kind as ProjectRelationKind;
  const label = input.label.trim();
  if (!label || label.length > 80) {
    throw new ValidationError('Relation label must be 1 to 80 characters');
  }
  if (kind === 'implementation' && source.id > target.id) {
    [source, target] = [target, source];
  }
  const hasExplicitTriggers = input.triggers !== undefined;
  const triggersJson = JSON.stringify(normalizeRelationTriggers(input.triggers));
  db.prepare(
    `INSERT INTO project_relation (source_project_id, target_project_id, kind, label, note, triggers_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_project_id, target_project_id, kind, label)
     DO UPDATE SET
       note = COALESCE(excluded.note, project_relation.note),
       triggers_json = CASE WHEN ? = 1 THEN excluded.triggers_json ELSE project_relation.triggers_json END`,
  ).run(
    source.id,
    target.id,
    kind,
    label,
    input.note ?? null,
    triggersJson,
    nowIso(),
    hasExplicitTriggers ? 1 : 0,
  );

  return listRelations(db, source.projectKey).find(
    (r) =>
      r.sourceProjectKey === source.projectKey &&
      r.targetProjectKey === target.projectKey &&
      r.kind === kind &&
      r.label === label,
  )!;
}

/**
 * OSS core contains zero hardcoded internal repository presets; cross-repo relations are
 * discovered deterministically by `syncProjectDependencies` or added explicitly by the user/plugin.
 */
export function applyKnownRelations(_db: Db): { applied: number; skipped: string[] } {
  return { applied: 0, skipped: [] };
}

function allGraphItems(db: Db) {
  const ids = db
    .prepare<{ id: string }>('SELECT id FROM item ORDER BY updated_at DESC, id')
    .all();
  return ids.flatMap((_, index) =>
    index % 500 === 0
      ? attachRelationContext(
          db,
          attachProjectKeys(
            db,
            ids.slice(index, index + 500).map((row) => getItem(db, row.id)),
          ),
        )
      : [],
  );
}

export function getUniverse(db: Db): UniverseData {
  const attributions = db
    .prepare<UniverseAttribution>(
      `SELECT bug_item_id AS bugItemId, candidate_item_id AS candidateItemId,
              candidate_commit_sha AS candidateCommitSha, level, basis
         FROM attribution ORDER BY id`,
    )
    .all();
  return {
    projects: listProjects(db, { includeArchived: true }),
    items: allGraphItems(db),
    workstreams: listWorkstreams(db, { status: 'active' }),
    itemRelations: listAllItemRelations(db),
    relations: listRelations(db),
    attributions,
  };
}

export function projectHistory(db: Db, projectKey: string, limit = 1000): CommitRecord[] {
  const project = requireProject(db, projectKey);
  return db
    .prepare<CommitRecord>(
      `SELECT commit_sha AS sha, excerpt AS subject, path AS branch, observed_at AS observedAt,
              ? AS projectKey
         FROM source
        WHERE project_id = ? AND kind = 'commit' AND commit_sha IS NOT NULL
        ORDER BY id DESC LIMIT ?`,
    )
    .all(project.projectKey, project.id, limit);
}

export function projectOverview(db: Db, projectKey: string): string | null {
  const project = requireProject(db, projectKey);
  const digest = db
    .prepare<{ summary: string }>(
      `SELECT d.summary FROM doc_digest d JOIN source s ON s.id = d.source_id
        WHERE s.project_id = ? AND s.kind = 'doc' AND s.state = 'available'
          AND d.state = 'succeeded' AND d.summary IS NOT NULL
        ORDER BY CASE
          WHEN s.path = 'README.md' THEN 0
          WHEN s.path = 'ARCHITECTURE.md' THEN 1
          WHEN s.path = 'CLAUDE.md' THEN 2
          WHEN s.path = 'AGENTS.md' THEN 3
          WHEN s.path LIKE 'README%' THEN 4
          ELSE 5 END,
          d.generated_at DESC, d.id DESC LIMIT 1`,
    )
    .get(project.id);
  if (digest?.summary) return digest.summary;

  const row = db
    .prepare<{ summary: string }>(
      `SELECT j.summary FROM summary_job j JOIN source s ON s.id = j.source_id
        WHERE s.project_id = ? AND s.kind = 'doc' AND s.state = 'available'
          AND j.state = 'succeeded' AND j.summary IS NOT NULL AND j.source_version = s.source_version
        ORDER BY j.generated_at DESC, j.id DESC LIMIT 1`,
    )
    .get(project.id);
  if (row?.summary) return row.summary;

  // Zero-LLM fallback: use first available README/doc excerpt
  const excerptRow = db
    .prepare<{ excerpt: string }>(
      `SELECT excerpt FROM source
        WHERE project_id = ? AND kind = 'doc' AND state = 'available' AND excerpt IS NOT NULL AND trim(excerpt) <> ''
        ORDER BY CASE WHEN path = 'README.md' THEN 0 WHEN path LIKE 'README%' THEN 1 ELSE 2 END, id ASC
        LIMIT 1`,
    )
    .get(project.id);
  return excerptRow?.excerpt ?? null;
}

export function graphItemDetail(db: Db, id: string): ItemDetail {
  const detail = getItemDetail(db, id);
  detail.attributions = detail.attributions.map((a) => {
    const row = db
      .prepare<{ project_key: string | null }>(
        `SELECT p.project_key FROM attribution a
           LEFT JOIN source s ON s.id = a.source_id
           LEFT JOIN project p ON p.id = s.project_id
          WHERE a.id = ?`,
      )
      .get(a.id);
    return { ...a, projectKey: row?.project_key ?? null };
  });

  const linkedIds = db
    .prepare<{ id: string }>(
      `SELECT candidate_item_id AS id FROM attribution WHERE bug_item_id = ? AND candidate_item_id IS NOT NULL
       UNION
       SELECT bug_item_id AS id FROM attribution WHERE candidate_item_id = ?`,
    )
    .all(detail.id, detail.id);
  const linked = new Set(linkedIds.map((r) => r.id));

  const commits = db
    .prepare<CommitRecord>(
      `SELECT DISTINCT s.commit_sha AS sha, s.excerpt AS subject, s.path AS branch,
                       s.observed_at AS observedAt, p.project_key AS projectKey
         FROM source s JOIN project p ON p.id = s.project_id
        WHERE s.kind = 'commit' AND s.commit_sha IS NOT NULL AND (
          EXISTS (SELECT 1 FROM item_evidence e WHERE e.item_id = ? AND e.source_id = s.id)
          OR EXISTS (SELECT 1 FROM item_branch b WHERE b.item_id = ?
                     AND b.project_id = s.project_id AND b.commit_sha = s.commit_sha)
        ) ORDER BY s.id DESC`,
    )
    .all(detail.id, detail.id);

  const relations = relationViewsForItem(db, detail.id, getItem);
  const enriched = attachRelationContext(db, [detail])[0]!;

  return {
    ...enriched,
    itemRelations: relations,
    relatedItems: attachProjectKeys(
      db,
      [...new Set([...linked, ...relations.map((r) => r.item.id)])].map((itemId) =>
        getItem(db, itemId),
      ),
    ),
    commits,
  };
}
