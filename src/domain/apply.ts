import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { ConflictError, ValidationError } from './errors.js';
import { graphItemDetail } from './graph.js';
import { itemKindFromId } from './ids.js';
import { createItem, getItem, updateItem, type UpdateItemInput } from './items.js';
import {
  ITEM_KINDS,
  ITEM_STATUSES,
  type Actor,
  type DeliveryEntry,
  type ItemDetail,
  type ItemKind,
  type ItemStatus,
} from './types.js';
import { changeItemLinks, idempotentMutation, type LinkAction } from './worklinks.js';

type Json = Record<string, unknown>;

export interface ApplyItemPayload {
  actor?: Actor;
  source?: string;
  expectVersion?: number;
  itemId?: string;
  create?: {
    kind?: ItemKind;
    reuseId?: string;
    title?: string;
    description?: string;
    status?: ItemStatus;
    priority?: number;
    acceptance?: string;
    latestProgress?: string;
    nextStep?: string;
    blockedReason?: string;
    trackerType?: string;
    trackerKey?: string;
    trackerUrl?: string;
    impact?: string;
    testFocus?: string;
    reproductionSteps?: string;
    idempotencyKey?: string;
  };
  fields?: UpdateItemInput;
  projects?: Array<{
    projectKey: string;
    note?: string | null;
    delivery?: DeliveryEntry[];
  }>;
  projectRemovals?: string[];
  branches?: Array<{
    projectKey: string;
    branchName: string;
    commitSha?: string;
    checkoutId?: number;
  }>;
  branchRemovals?: number[];
  commits?: Array<{ projectKey: string; commitSha: string }>;
  evidence?: Array<{ sourceId: number; role?: string; note?: string }>;
  evidenceRemovals?: number[];
  attributions?: Array<{
    id?: number;
    candidateItemId?: string;
    projectKey?: string;
    commitSha?: string;
    level?: 'candidate' | 'supported' | 'confirmed';
    basis?: string;
    counterEvidence?: string;
    missingEvidence?: string;
  }>;
  attributionRemovals?: number[];
  rootCauses?: Array<{
    id?: number;
    category?: string;
    mechanism?: string;
    scope?: string;
    avoidance?: string;
    verification?: string;
    state?: 'draft' | 'confirmed';
  }>;
  rootCauseRemovals?: number[];
}

export interface ApplyItemResult {
  item: ItemDetail;
  created: boolean;
  reused: boolean;
  idempotentReplay: boolean;
}

const TOP_LEVEL_KEYS = new Set([
  'actor',
  'source',
  'expectVersion',
  'itemId',
  'create',
  'fields',
  'projects',
  'projectRemovals',
  'branches',
  'branchRemovals',
  'commits',
  'evidence',
  'evidenceRemovals',
  'attributions',
  'attributionRemovals',
  'rootCauses',
  'rootCauseRemovals',
]);

const FIELD_KEYS = new Set([
  'title',
  'description',
  'status',
  'priority',
  'acceptance',
  'latestProgress',
  'nextStep',
  'blockedReason',
  'trackerType',
  'trackerKey',
  'trackerUrl',
  'impact',
  'testFocus',
  'reproductionSteps',
]);

function record(value: unknown, label: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(`${label} must be a JSON object`);
  }
  return value as Json;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError(`${label} must be an array`);
  return value;
}

function string(value: unknown, label: string, optional = false): string | undefined {
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function nullableString(value: unknown, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new ValidationError(`${label} must be a string or null`);
  return value;
}

function integer(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ValidationError(`${label} must be a positive integer`);
  }
  return value;
}

function oneOf<T extends string>(value: unknown, label: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError(`${label} must be one of ${allowed.join(' / ')}`);
  }
  return value as T;
}

function delivery(value: unknown, label: string): DeliveryEntry[] {
  return array(value, label).map((entry, index) => {
    const row = record(entry, `${label}[${index}]`);
    const text = string(row.text, `${label}[${index}].text`) as string;
    if (typeof row.done !== 'boolean') {
      throw new ValidationError(`${label}[${index}].done must be boolean`);
    }
    return { text, done: row.done };
  });
}

function rejectUnknown(value: Json, allowed: Set<string>, label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new ValidationError(`${label} contains unsupported fields: ${unknown.join(', ')}`);
  }
}

export function parseApplyPayload(input: unknown): ApplyItemPayload {
  const raw = record(input, 'apply payload');
  rejectUnknown(raw, TOP_LEVEL_KEYS, 'apply payload');
  const payload: ApplyItemPayload = {};

  if (raw.actor !== undefined) {
    payload.actor = oneOf(
      raw.actor,
      'actor',
      ['human', 'ai', 'cli', 'scanner', 'hook', 'mcp', 'plugin'] as const,
    );
  }
  if (raw.source !== undefined) payload.source = string(raw.source, 'source');
  if (raw.expectVersion !== undefined) {
    payload.expectVersion = integer(raw.expectVersion, 'expectVersion');
  }
  if (raw.itemId !== undefined) payload.itemId = string(raw.itemId, 'itemId');

  if (raw.create !== undefined) {
    const create = record(raw.create, 'create');
    rejectUnknown(
      create,
      new Set([
        'kind',
        'reuseId',
        'title',
        'description',
        'status',
        'priority',
        'acceptance',
        'latestProgress',
        'nextStep',
        'blockedReason',
        'trackerType',
        'trackerKey',
        'trackerUrl',
        'impact',
        'testFocus',
        'reproductionSteps',
        'idempotencyKey',
      ]),
      'create',
    );
    payload.create = {};
    if (create.kind !== undefined) payload.create.kind = oneOf(create.kind, 'create.kind', ITEM_KINDS);
    if (create.reuseId !== undefined) payload.create.reuseId = string(create.reuseId, 'create.reuseId');
    if (create.title !== undefined) payload.create.title = string(create.title, 'create.title');
    if (create.description !== undefined) {
      payload.create.description = nullableString(create.description, 'create.description') ?? '';
    }
    if (create.status !== undefined) {
      payload.create.status = oneOf(create.status, 'create.status', ITEM_STATUSES);
    }
    if (create.priority !== undefined) {
      if (typeof create.priority !== 'number' || !Number.isInteger(create.priority)) {
        throw new ValidationError('create.priority must be an integer');
      }
      payload.create.priority = create.priority;
    }
    for (const key of [
      'acceptance',
      'latestProgress',
      'nextStep',
      'blockedReason',
      'trackerType',
      'trackerKey',
      'trackerUrl',
      'impact',
      'testFocus',
      'reproductionSteps',
      'idempotencyKey',
    ] as const) {
      if (create[key] !== undefined) payload.create[key] = string(create[key], `create.${key}`);
    }
  }

  if (raw.fields !== undefined) {
    const fields = record(raw.fields, 'fields');
    rejectUnknown(fields, FIELD_KEYS, 'fields');
    payload.fields = {};
    if (fields.title !== undefined) payload.fields.title = string(fields.title, 'fields.title');
    if (fields.description !== undefined) {
      payload.fields.description = nullableString(fields.description, 'fields.description') ?? '';
    }
    if (fields.status !== undefined) {
      payload.fields.status = oneOf(fields.status, 'fields.status', ITEM_STATUSES);
    }
    if (fields.priority !== undefined) {
      if (typeof fields.priority !== 'number' || !Number.isInteger(fields.priority)) {
        throw new ValidationError('fields.priority must be an integer');
      }
      payload.fields.priority = fields.priority;
    }
    for (const key of [
      'acceptance',
      'latestProgress',
      'nextStep',
      'blockedReason',
      'trackerType',
      'trackerKey',
      'trackerUrl',
      'impact',
      'testFocus',
      'reproductionSteps',
    ] as const) {
      if (fields[key] !== undefined) {
        payload.fields[key] = nullableString(fields[key], `fields.${key}`);
      }
    }
  }

  if (raw.projects !== undefined) {
    payload.projects = array(raw.projects, 'projects').map((entry, index) => {
      const row = record(entry, `projects[${index}]`);
      rejectUnknown(row, new Set(['projectKey', 'note', 'delivery']), `projects[${index}]`);
      return {
        projectKey: string(row.projectKey, `projects[${index}].projectKey`) as string,
        note: nullableString(row.note, `projects[${index}].note`),
        delivery:
          row.delivery === undefined ? undefined : delivery(row.delivery, `projects[${index}].delivery`),
      };
    });
  }
  if (raw.branches !== undefined) {
    payload.branches = array(raw.branches, 'branches').map((entry, index) => {
      const row = record(entry, `branches[${index}]`);
      rejectUnknown(
        row,
        new Set(['projectKey', 'branchName', 'commitSha', 'checkoutId']),
        `branches[${index}]`,
      );
      return {
        projectKey: string(row.projectKey, `branches[${index}].projectKey`) as string,
        branchName: string(row.branchName, `branches[${index}].branchName`) as string,
        commitSha: string(row.commitSha, `branches[${index}].commitSha`, true),
        checkoutId:
          row.checkoutId === undefined
            ? undefined
            : integer(row.checkoutId, `branches[${index}].checkoutId`),
      };
    });
  }
  if (raw.commits !== undefined) {
    payload.commits = array(raw.commits, 'commits').map((entry, index) => {
      const row = record(entry, `commits[${index}]`);
      rejectUnknown(row, new Set(['projectKey', 'commitSha']), `commits[${index}]`);
      return {
        projectKey: string(row.projectKey, `commits[${index}].projectKey`) as string,
        commitSha: string(row.commitSha, `commits[${index}].commitSha`) as string,
      };
    });
  }
  if (raw.evidence !== undefined) {
    payload.evidence = array(raw.evidence, 'evidence').map((entry, index) => {
      const row = record(entry, `evidence[${index}]`);
      rejectUnknown(row, new Set(['sourceId', 'role', 'note']), `evidence[${index}]`);
      return {
        sourceId: integer(row.sourceId, `evidence[${index}].sourceId`),
        role: string(row.role, `evidence[${index}].role`, true),
        note: string(row.note, `evidence[${index}].note`, true),
      };
    });
  }
  if (raw.attributions !== undefined) {
    payload.attributions = array(raw.attributions, 'attributions').map((entry, index) => {
      const row = record(entry, `attributions[${index}]`);
      rejectUnknown(
        row,
        new Set([
          'id',
          'candidateItemId',
          'projectKey',
          'commitSha',
          'level',
          'basis',
          'counterEvidence',
          'missingEvidence',
        ]),
        `attributions[${index}]`,
      );
      return {
        id: row.id === undefined ? undefined : integer(row.id, `attributions[${index}].id`),
        candidateItemId: string(row.candidateItemId, `attributions[${index}].candidateItemId`, true),
        projectKey: string(row.projectKey, `attributions[${index}].projectKey`, true),
        commitSha: string(row.commitSha, `attributions[${index}].commitSha`, true),
        level:
          row.level === undefined
            ? undefined
            : oneOf(
                row.level,
                `attributions[${index}].level`,
                ['candidate', 'supported', 'confirmed'] as const,
              ),
        basis: string(row.basis, `attributions[${index}].basis`, true),
        counterEvidence: string(row.counterEvidence, `attributions[${index}].counterEvidence`, true),
        missingEvidence: string(row.missingEvidence, `attributions[${index}].missingEvidence`, true),
      };
    });
  }
  if (raw.rootCauses !== undefined) {
    payload.rootCauses = array(raw.rootCauses, 'rootCauses').map((entry, index) => {
      const row = record(entry, `rootCauses[${index}]`);
      rejectUnknown(
        row,
        new Set(['id', 'category', 'mechanism', 'scope', 'avoidance', 'verification', 'state']),
        `rootCauses[${index}]`,
      );
      return {
        id: row.id === undefined ? undefined : integer(row.id, `rootCauses[${index}].id`),
        category: string(row.category, `rootCauses[${index}].category`, true),
        mechanism: string(row.mechanism, `rootCauses[${index}].mechanism`, true),
        scope: string(row.scope, `rootCauses[${index}].scope`, true),
        avoidance: string(row.avoidance, `rootCauses[${index}].avoidance`, true),
        verification: string(row.verification, `rootCauses[${index}].verification`, true),
        state:
          row.state === undefined
            ? undefined
            : oneOf(row.state, `rootCauses[${index}].state`, ['draft', 'confirmed'] as const),
      };
    });
  }

  for (const key of [
    'projectRemovals',
    'branchRemovals',
    'evidenceRemovals',
    'attributionRemovals',
    'rootCauseRemovals',
  ] as const) {
    if (raw[key] === undefined) continue;
    if (key === 'projectRemovals') {
      payload.projectRemovals = array(raw[key], key).map(
        (value, index) => string(value, `${key}[${index}]`) as string,
      );
    } else {
      const values = array(raw[key], key).map((value, index) => integer(value, `${key}[${index}]`));
      if (key === 'branchRemovals') payload.branchRemovals = values;
      else if (key === 'evidenceRemovals') payload.evidenceRemovals = values;
      else if (key === 'attributionRemovals') payload.attributionRemovals = values;
      else payload.rootCauseRemovals = values;
    }
  }

  if (!payload.create && !payload.itemId) {
    throw new ValidationError('apply requires either create or itemId');
  }
  if (payload.create && payload.itemId) {
    throw new ValidationError('create and itemId are mutually exclusive');
  }
  if ((!payload.create || payload.create.reuseId) && payload.expectVersion === undefined) {
    throw new ValidationError('Updating an existing item requires expectVersion');
  }
  if (
    !payload.create &&
    !payload.fields &&
    !payload.projects &&
    !payload.branches &&
    !payload.commits &&
    !payload.evidence &&
    !payload.attributions &&
    !payload.rootCauses &&
    !payload.projectRemovals &&
    !payload.branchRemovals &&
    !payload.evidenceRemovals &&
    !payload.attributionRemovals &&
    !payload.rootCauseRemovals
  ) {
    throw new ValidationError('apply payload has no mutations');
  }
  return payload;
}

function internalKey(key: string, index: number): string {
  return `apply-${createHash('sha256').update(key).digest('hex').slice(0, 32)}-${index}`;
}

export function applyItem(
  db: Db,
  payload: ApplyItemPayload,
  options: { idempotencyKey: string },
): ApplyItemResult {
  if (!options.idempotencyKey.trim()) {
    throw new ValidationError('apply requires a non-empty idempotencyKey');
  }
  const actor = payload.actor ?? 'ai';
  const source = payload.source?.trim() || 'cli:item.apply';
  const input = { ...payload, actor, source };

  return idempotentMutation(db, 'item.apply', options.idempotencyKey, input, () =>
    withTx(db, () => {
      let itemId = payload.itemId ?? '';
      let created = false;
      let reused = false;
      if (payload.create) {
        const create = payload.create;
        if (!create.title && !create.reuseId) {
          throw new ValidationError('create requires title or reuseId');
        }
        if (!create.kind && !create.reuseId) {
          throw new ValidationError('create requires kind or reuseId');
        }
        const existing = create.reuseId ? getItem(db, create.reuseId) : null;
        const result = createItem(db, {
          kind: (create.kind ?? existing?.kind ?? itemKindFromId(create.reuseId ?? '')) as ItemKind,
          title: create.title ?? existing?.title ?? '',
          description: create.description,
          status: create.status,
          priority: create.priority,
          acceptance: create.acceptance,
          latestProgress: create.latestProgress,
          nextStep: create.nextStep,
          blockedReason: create.blockedReason,
          trackerType: create.trackerType,
          trackerKey: create.trackerKey,
          trackerUrl: create.trackerUrl,
          impact: create.impact,
          testFocus: create.testFocus,
          reproductionSteps: create.reproductionSteps,
          actor,
          source,
          idempotencyKey: create.idempotencyKey,
          reuseId: create.reuseId,
        });
        itemId = result.item.id;
        created = result.created;
        reused = result.reused;
        if (reused && payload.expectVersion === undefined) {
          throw new ValidationError('Reusing an existing item requires expectVersion');
        }
      }

      let item = getItem(db, itemId);
      if (payload.expectVersion !== undefined && payload.expectVersion !== item.version) {
        throw new ConflictError(
          `Item ${item.id} version conflict: current version is ${item.version}, expected ${payload.expectVersion}`,
          item.version,
          ['version'],
        );
      }

      if (payload.fields && Object.keys(payload.fields).length > 0) {
        item = updateItem(db, item.id, payload.fields, {
          actor,
          source,
          expectVersion: item.version,
          idempotencyKey: internalKey(options.idempotencyKey, 0),
        });
      }

      const actions: LinkAction[] = [];
      for (const id of payload.branchRemovals ?? []) actions.push({ action: 'branch.remove', id });
      for (const sourceId of payload.evidenceRemovals ?? []) {
        actions.push({ action: 'evidence.remove', sourceId });
      }
      for (const id of payload.rootCauseRemovals ?? []) {
        actions.push({ action: 'rootCause.remove', id });
      }
      for (const id of payload.attributionRemovals ?? []) {
        actions.push({ action: 'attribution.remove', id });
      }
      for (const projectKey of payload.projectRemovals ?? []) {
        const project = payload.projects?.find((entry) => entry.projectKey === projectKey);
        if (project?.delivery?.length === 0) {
          actions.push({ action: 'delivery.set', projectKey, delivery: [] });
        } else if (project) {
          throw new ValidationError(
            'Cannot add and remove the same project simultaneously unless delivery is explicitly []',
          );
        }
        actions.push({ action: 'project.remove', projectKey });
      }
      for (const project of payload.projects ?? []) {
        if (payload.projectRemovals?.includes(project.projectKey)) continue;
        actions.push({ action: 'project.add', projectKey: project.projectKey, note: project.note });
        if (project.delivery !== undefined) {
          actions.push({
            action: 'delivery.set',
            projectKey: project.projectKey,
            delivery: project.delivery,
          });
        }
      }
      for (const branch of payload.branches ?? []) actions.push({ action: 'branch.add', ...branch });
      for (const commit of payload.commits ?? []) actions.push({ action: 'commit.add', ...commit });
      for (const evidence of payload.evidence ?? []) {
        actions.push({ action: 'evidence.add', ...evidence });
      }
      for (const attribution of payload.attributions ?? []) {
        if (!attribution.basis) throw new ValidationError('Attribution requires basis');
        actions.push({ action: 'attribution.save', ...attribution });
      }
      for (const rootCause of payload.rootCauses ?? []) {
        if (!rootCause.category || !rootCause.mechanism) {
          throw new ValidationError('Root cause requires category and mechanism');
        }
        actions.push({ action: 'rootCause.save', ...rootCause });
      }

      let detail = graphItemDetail(db, item.id);
      for (const [index, action] of actions.entries()) {
        detail = changeItemLinks(
          db,
          item.id,
          action,
          detail.version,
          internalKey(options.idempotencyKey, index + 1),
          { actor, source },
        );
      }

      return { item: graphItemDetail(db, item.id), created, reused, idempotentReplay: false };
    }),
  );
}
