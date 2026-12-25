import { withTx, type Db } from '../db/index.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { listRelations, normalizeRelationTriggers, saveRelation } from './graph.js';
import { nowIso } from './ids.js';
import { reindexItem } from './items.js';
import { projectSummary, requireProject, setProjectFlags } from './projects.js';
import type { Actor, ProjectRelation, ProjectRelationKind, ProjectSummary } from './types.js';
import { idempotentMutation } from './worklinks.js';

function recordChange(
  db: Db,
  projectKey: string,
  action: string,
  before: unknown,
  after: unknown,
  actor: Actor,
  source: string,
): void {
  const project = requireProject(db, projectKey);
  db.prepare(
    `INSERT INTO project_change (project_id, action, before_json, after_json, actor, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    project.id,
    action,
    JSON.stringify(before),
    JSON.stringify(after),
    actor,
    source,
    nowIso(),
  );
}

export interface ProjectUpdateInput {
  displayName?: string;
  alias?: string | null;
  pinned?: boolean;
  archived?: boolean;
  lifecycleProfile?: string | null;
}

export function updateProject(
  db: Db,
  key: string,
  input: ProjectUpdateInput,
  options: { actor?: Actor; source?: string; idempotencyKey?: string; expectUpdatedAt?: string } = {},
): ProjectSummary {
  const actor = options.actor ?? 'human';
  const source = options.source ?? 'cli:project.update';
  const run = (): ProjectSummary => {
    const before = requireProject(db, key);
    if (options.expectUpdatedAt !== undefined && options.expectUpdatedAt !== before.updatedAt) {
      throw new ConflictError('Project was updated concurrently; refresh first', 0, ['project']);
    }
    const patch: ProjectUpdateInput = {};
    if (input.displayName !== undefined) {
      if (!input.displayName.trim()) throw new ValidationError('Project displayName cannot be empty');
      patch.displayName = input.displayName.trim();
    }
    if (input.alias !== undefined) {
      const alias = input.alias?.trim() || null;
      if (
        alias &&
        db
          .prepare('SELECT 1 FROM project WHERE lower(alias) = lower(?) AND id <> ?')
          .get(alias, before.id)
      ) {
        throw new ValidationError('Alias is already used by another project');
      }
      patch.alias = alias;
    }
    if (input.pinned !== undefined) patch.pinned = input.pinned;
    if (input.archived !== undefined) patch.archived = input.archived;
    if (input.lifecycleProfile !== undefined) patch.lifecycleProfile = input.lifecycleProfile;
    if (Object.keys(patch).length === 0) {
      throw new ValidationError('No project fields provided for update');
    }

    const after = setProjectFlags(db, before.projectKey, patch);
    if (patch.alias !== undefined || patch.displayName !== undefined) {
      for (const row of db
        .prepare<{ item_id: string }>('SELECT item_id FROM item_project WHERE project_id = ?')
        .all(before.id)) {
        reindexItem(db, row.item_id);
      }
    }
    recordChange(db, before.projectKey, 'profile', before, after, actor, source);
    return projectSummary(db, after);
  };

  if (options.idempotencyKey) {
    return idempotentMutation(
      db,
      `project.update:${key}`,
      options.idempotencyKey,
      { input, options },
      run,
    );
  }
  return withTx(db, run);
}

export interface ProjectRelationInput {
  sourceProjectKey: string;
  targetProjectKey: string;
  kind: ProjectRelationKind;
  label: string;
  note?: string | null;
  triggers?: string[];
}

function requireRelation(db: Db, id: number): ProjectRelation {
  const relation = listRelations(db).find((entry) => entry.id === id);
  if (!relation) throw new NotFoundError(`Project relation #${id} not found`);
  return relation;
}

function assertExpected(actual: ProjectRelation, expected: ProjectRelation): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new ConflictError('Project relation was modified concurrently', 0, ['project_relation']);
  }
}

export function createProjectRelation(
  db: Db,
  input: ProjectRelationInput,
  options: { actor?: Actor; source?: string; idempotencyKey?: string } = {},
): ProjectRelation {
  const actor = options.actor ?? 'human';
  const source = options.source ?? 'cli:project.relation.add';
  const run = (): ProjectRelation => {
    const relation = saveRelation(db, input);
    for (const key of [relation.sourceProjectKey, relation.targetProjectKey]) {
      recordChange(db, key, 'relation.create', null, relation, actor, source);
    }
    return relation;
  };
  if (options.idempotencyKey) {
    return idempotentMutation(
      db,
      'project.relation.create',
      options.idempotencyKey,
      { input, options },
      run,
    );
  }
  return withTx(db, run);
}

export function updateProjectRelation(
  db: Db,
  id: number,
  input: Partial<ProjectRelationInput>,
  expected: ProjectRelation,
  options: { actor?: Actor; source?: string; idempotencyKey?: string } = {},
): ProjectRelation {
  const actor = options.actor ?? 'human';
  const operationSource = options.source ?? 'cli:project.relation.update';
  const run = (): ProjectRelation => {
    const old = requireRelation(db, id);
    assertExpected(old, expected);
    let sourceProject = requireProject(db, input.sourceProjectKey ?? old.sourceProjectKey);
    let targetProject = requireProject(db, input.targetProjectKey ?? old.targetProjectKey);
    const kind = input.kind ?? old.kind;
    const label = (input.label ?? old.label).trim();
    if (!label) throw new ValidationError('Relation label cannot be empty');
    if (sourceProject.id === targetProject.id) {
      throw new ValidationError('A project cannot relate to itself');
    }
    if (kind === 'implementation' && sourceProject.id > targetProject.id) {
      [sourceProject, targetProject] = [targetProject, sourceProject];
    }
    const sourceKey = sourceProject.projectKey;
    const targetKey = targetProject.projectKey;
    if (
      listRelations(db).some(
        (relation) =>
          relation.id !== old.id &&
          relation.kind === kind &&
          relation.label === label &&
          ((relation.sourceProjectKey === sourceKey && relation.targetProjectKey === targetKey) ||
            (kind === 'implementation' &&
              relation.sourceProjectKey === targetKey &&
              relation.targetProjectKey === sourceKey)),
      )
    ) {
      throw new ValidationError('Target relation already exists');
    }
    const triggersJson = JSON.stringify(
      input.triggers !== undefined
        ? normalizeRelationTriggers(input.triggers)
        : (old.triggers ?? []),
    );
    db.prepare(
      'UPDATE project_relation SET source_project_id = ?, target_project_id = ?, kind = ?, label = ?, note = ?, triggers_json = ? WHERE id = ?',
    ).run(
      sourceProject.id,
      targetProject.id,
      kind,
      label,
      input.note === undefined ? old.note : input.note,
      triggersJson,
      id,
    );
    const after = requireRelation(db, id);
    for (const key of new Set([
      old.sourceProjectKey,
      old.targetProjectKey,
      after.sourceProjectKey,
      after.targetProjectKey,
    ])) {
      recordChange(db, key, 'relation.update', old, after, actor, operationSource);
    }
    return after;
  };
  if (options.idempotencyKey) {
    return idempotentMutation(
      db,
      `project.relation.update:${id}`,
      options.idempotencyKey,
      { input, expected, options },
      run,
    );
  }
  return withTx(db, run);
}

export function removeProjectRelation(
  db: Db,
  id: number,
  expected: ProjectRelation,
  options: { actor?: Actor; source?: string; idempotencyKey?: string } = {},
): { relation: null; removed: true } {
  const actor = options.actor ?? 'human';
  const operationSource = options.source ?? 'cli:project.relation.remove';
  const run = (): { relation: null; removed: true } => {
    const old = requireRelation(db, id);
    assertExpected(old, expected);
    db.prepare('DELETE FROM project_relation WHERE id = ?').run(id);
    for (const key of new Set([old.sourceProjectKey, old.targetProjectKey])) {
      recordChange(db, key, 'relation.remove', old, null, actor, operationSource);
    }
    return { relation: null, removed: true };
  };
  if (options.idempotencyKey) {
    return idempotentMutation(
      db,
      `project.relation.remove:${id}`,
      options.idempotencyKey,
      { expected, options },
      run,
    );
  }
  return withTx(db, run);
}
