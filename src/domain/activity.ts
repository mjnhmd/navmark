import { withTx, writeMeta, type Db } from '../db/index.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { addBranchLink, addProjectLink, createItem, getItem, linkEvidence } from './items.js';
import { requireProject } from './projects.js';
import type { ActivityGroup, Item, ItemKind } from './types.js';

export type ActivityState = 'open' | 'linked' | 'created' | 'ignored';
export type ActivityStateFilter = ActivityState | 'all';

interface ActivityRow {
  id: number;
  checkout_id: number;
  checkout_path: string;
  project_key: string | null;
  branch_name: string;
  window_start: string;
  window_end: string;
  commit_count: number;
  head_sha: string | null;
  subjects: string;
  files: string;
  state: ActivityState;
  item_id: string | null;
  ignore_reason: string | null;
  payload_digest: string;
  created_at: string;
  updated_at: string;
}

const SELECT_ACTIVITY = `
  SELECT a.id, a.checkout_id, COALESCE(c.local_path, c.path) AS checkout_path, p.project_key,
         a.branch_name, a.window_start, a.window_end, a.commit_count, a.head_sha,
         a.subjects, a.files, a.state, a.item_id, a.ignore_reason,
         a.payload_digest, a.created_at, a.updated_at
    FROM activity a
    JOIN checkout c ON c.id = a.checkout_id
    LEFT JOIN project p ON p.id = c.project_id
`;

function parseStringList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function toGroup(row: ActivityRow): ActivityGroup {
  return {
    id: row.id,
    projectKey: row.project_key,
    checkoutPath: row.checkout_path,
    branchName: row.branch_name,
    windowStart: row.window_start,
    windowEnd: row.window_end,
    commitCount: row.commit_count,
    headSha: row.head_sha,
    subjects: parseStringList(row.subjects),
    files: parseStringList(row.files),
    state: row.state,
    itemId: row.item_id,
    ignoreReason: row.ignore_reason,
    updatedAt: row.updated_at,
  };
}

function requireActivity(db: Db, id: number): ActivityRow {
  const row = db.prepare<ActivityRow>(`${SELECT_ACTIVITY} WHERE a.id = ?`).get(id);
  if (!row) throw new NotFoundError(`Unlinked activity #${id} not found`);
  return row;
}

function loadGroup(db: Db, id: number): ActivityGroup {
  return toGroup(requireActivity(db, id));
}

export function listActivities(
  db: Db,
  options: { state?: ActivityStateFilter; limit?: number } = {},
): ActivityGroup[] {
  const state = options.state ?? 'open';
  const limit = options.limit ?? 100;
  const rows =
    state === 'all'
      ? db
          .prepare<ActivityRow>(`${SELECT_ACTIVITY} ORDER BY a.window_end DESC, a.id DESC LIMIT ?`)
          .all(limit)
      : db
          .prepare<ActivityRow>(
            `${SELECT_ACTIVITY} WHERE a.state = ? ORDER BY a.window_end DESC, a.id DESC LIMIT ?`,
          )
          .all(state, limit);
  return rows.map(toGroup);
}

export function ignoreActivity(db: Db, id: number, reason: string): ActivityGroup {
  const trimmed = reason.trim();
  if (!trimmed) throw new ValidationError('Ignoring an activity requires a non-empty reason');
  const row = requireActivity(db, id);
  if (row.state === 'created' || row.state === 'linked') {
    throw new ValidationError('Activity is already linked or promoted to an item');
  }
  db.prepare('UPDATE activity SET state = ?, ignore_reason = ?, updated_at = ? WHERE id = ?').run(
    'ignored',
    trimmed,
    nowIso(),
    id,
  );
  return loadGroup(db, id);
}

export function linkActivity(db: Db, id: number, itemIdOrPrefix: string): ActivityGroup {
  const activity = requireActivity(db, id);
  const item = getItem(db, itemIdOrPrefix);
  if (activity.state !== 'open' && activity.item_id && activity.item_id !== item.id) {
    throw new ValidationError('Activity is already linked to a different item');
  }
  return withTx(db, () => {
    persistActivityLinks(db, activity, item.id);
    db.prepare('UPDATE activity SET state = ?, item_id = ?, updated_at = ? WHERE id = ?').run(
      'linked',
      item.id,
      nowIso(),
      id,
    );
    return loadGroup(db, id);
  });
}

export interface CreateItemFromActivityInput {
  kind: ItemKind;
  title: string;
  projectKey?: string;
  nextStep?: string;
}

export function createItemFromActivity(
  db: Db,
  id: number,
  input: CreateItemFromActivityInput,
): { item: Item; activity: ActivityGroup } {
  const row = requireActivity(db, id);
  if (row.state === 'created' && row.item_id) {
    const existing = getItem(db, row.item_id);
    persistActivityLinks(db, row, existing.id);
    return { item: getItem(db, existing.id), activity: toGroup(row) };
  }
  if (row.state !== 'open') {
    throw new ValidationError('Activity has already been processed');
  }

  const projectKey = input.projectKey ?? row.project_key ?? undefined;
  if (projectKey) requireProject(db, projectKey);

  const subjects = parseStringList(row.subjects);
  const description = [
    `Promoted from ${row.commit_count} unlinked commit(s) on branch ${row.branch_name} (${row.window_start} ~ ${row.window_end}).`,
    subjects.length > 0 ? `Commit subjects: ${subjects.slice(0, 5).join('; ')}` : '',
  ]
    .filter((line) => line.length > 0)
    .join('\n');

  return withTx(db, () => {
    const { item } = createItem(db, {
      kind: input.kind,
      title: input.title,
      description,
      status: 'developing',
      nextStep: input.nextStep,
      actor: 'human',
      idempotencyKey: `activity:${id}`,
      projects: projectKey ? [{ projectKey }] : [],
    });
    persistActivityLinks(db, { ...row, project_key: projectKey ?? null }, item.id);
    db.prepare('UPDATE activity SET state = ?, item_id = ?, updated_at = ? WHERE id = ?').run(
      'created',
      item.id,
      nowIso(),
      id,
    );
    return { item: getItem(db, item.id), activity: loadGroup(db, id) };
  });
}

function persistActivityLinks(db: Db, row: ActivityRow, itemId: string): void {
  if (!row.project_key) return;
  const item = getItem(db, itemId);
  const before = db
    .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM item_branch WHERE item_id = ?')
    .get(item.id)!;
  const beforeEvidence = db
    .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM item_evidence WHERE item_id = ?')
    .get(item.id)!;
  addProjectLink(db, item.id, { projectKey: row.project_key });
  addBranchLink(db, item.id, {
    projectKey: row.project_key,
    branchName: row.branch_name,
    commitSha: row.head_sha ?? undefined,
    checkoutId: row.checkout_id,
  });
  if (row.head_sha) {
    const project = requireProject(db, row.project_key);
    const source = db
      .prepare<{ id: number }>(
        "SELECT id FROM source WHERE project_id = ? AND kind = 'commit' AND commit_sha = ?",
      )
      .get(project.id, row.head_sha);
    const sourceId =
      source?.id ??
      Number(
        db
          .prepare(
            `INSERT INTO source (kind, project_id, checkout_id, commit_sha, excerpt, source_version, observed_at, state)
             VALUES ('commit', ?, ?, ?, ?, ?, ?, 'available')`,
          )
          .run(
            project.id,
            row.checkout_id,
            row.head_sha,
            `Branch head commit recorded by activity #${row.id}`,
            row.head_sha,
            row.updated_at,
          ).lastInsertRowid,
      );
    linkEvidence(db, item.id, {
      sourceId,
      role: 'implementation',
      note: `Linked branch ${row.branch_name} head commit from activity #${row.id}`,
    });
  }
  const after = db
    .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM item_branch WHERE item_id = ?')
    .get(item.id)!;
  const afterEvidence = db
    .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM item_evidence WHERE item_id = ?')
    .get(item.id)!;
  if (before.n !== after.n || beforeEvidence.n !== afterEvidence.n) {
    const now = nowIso();
    db.prepare('UPDATE item SET version = version + 1, updated_at = ? WHERE id = ?').run(
      now,
      item.id,
    );
    db.prepare(
      'INSERT INTO item_revision (item_id, version, actor, field, old_value, new_value, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      item.id,
      item.version + 1,
      'scanner',
      'activity.evidence',
      null,
      JSON.stringify({ activityId: row.id, branch: row.branch_name, sha: row.head_sha }),
      now,
    );
  }
}

export function recoverActivityLinks(db: Db): {
  repaired: number;
  failures: { activityId: number; message: string }[];
} {
  const rows = db
    .prepare<ActivityRow>(
      `${SELECT_ACTIVITY} WHERE a.state IN ('created','linked') AND a.item_id IS NOT NULL ORDER BY a.id`,
    )
    .all();
  let repaired = 0;
  const failures: { activityId: number; message: string }[] = [];
  for (const row of rows) {
    try {
      const version = getItem(db, row.item_id!).version;
      withTx(db, () => persistActivityLinks(db, row, row.item_id!));
      if (getItem(db, row.item_id!).version !== version) repaired += 1;
    } catch (err) {
      failures.push({
        activityId: row.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { repaired, failures };
}

export function countOpenActivities(db: Db): number {
  const row = db
    .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM activity WHERE state = 'open'")
    .get();
  return row?.n ?? 0;
}

export function stampIndexTimes(db: Db, at: string = nowIso()): void {
  writeMeta(db, 'last_index_at', at);
  writeMeta(db, 'last_refs_observed_at', at);
}
