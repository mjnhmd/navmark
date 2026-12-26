/**
 * Implicit negative-sample correction loop (`negative_sample` -> `tuning_note`).
 *
 * Captures implicit human corrections (step undo, 2h status rollback, manual inbox override,
 * rule retirement tombstone, workstream ungroup, session rollback, adversarial review block)
 * without requiring an LLM.
 */

import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import type {
  LearnedPolicyDraft,
  LearnedSampleDraft,
  LearningConsolidationRule,
} from '../shared/pluginSdk.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import {
  NEGATIVE_SAMPLE_MODULES,
  NEGATIVE_SAMPLE_SOURCE_KINDS,
  TUNING_CATEGORIES,
  type ItemStatus,
  type LocalizedText,
  type LocaleCode,
  type NegativeSample,
  type NegativeSampleModule,
  type NegativeSampleSourceKind,
  resolveLocalizedText,
} from './types.js';

export function canonicalNegativeModule(raw: string | null | undefined): NegativeSampleModule | null {
  if (!raw) return null;
  const norm = raw.trim().toLowerCase();
  if (norm === 'inbox_triage') return 'inbox';
  if ((NEGATIVE_SAMPLE_MODULES as readonly string[]).includes(norm)) {
    return norm as NegativeSampleModule;
  }
  return null;
}

export function buildLifecycleFeatureSignature(
  itemId: string,
  fromStatus: ItemStatus | string,
  toStatus: ItemStatus | string,
  signalDigest?: string | null,
): string {
  return `lifecycle:${itemId}:${fromStatus}->${toStatus}:${signalDigest ?? 'none'}`;
}

export function buildInboxFeatureSignature(
  sourcePlugin: string,
  channelId: string | null,
  kind: string,
  fingerprint: string,
): string {
  const raw = `${sourcePlugin}|${channelId ?? ''}|${kind}|${fingerprint}`;
  return `inbox:${createHash('sha256').update(raw).digest('hex').slice(0, 20)}`;
}

export function buildRouteCorrectionSignature(
  fromProjectKey: string,
  toProjectKey?: string | null,
): string {
  const raw = `${fromProjectKey.trim().toLowerCase()}->${(toProjectKey ?? 'unknown').trim().toLowerCase()}`;
  return `inbox_route:${createHash('sha256').update(raw).digest('hex').slice(0, 20)}`;
}

const DEFAULT_QUICK_TAGS: Record<NegativeSampleModule, LocalizedText[]> = {
  inbox: [
    { en: 'Noise / automated alert', 'zh-CN': '无关告警 / 噪音' },
    { en: 'Duplicate of existing item', 'zh-CN': '已有重复事项' },
    { en: 'Not owned by this repo', 'zh-CN': '非本仓库职责' },
  ],
  board_lifecycle: [
    { en: 'Merged to dev branch only, not released', 'zh-CN': '仅合入开发分支，尚未发版' },
    { en: 'Pending QA verification', 'zh-CN': '仍待 QA 验收' },
    { en: 'Blocked on upstream dependency', 'zh-CN': '上游依赖阻塞' },
  ],
  board_workstream: [
    { en: 'Unrelated items grouped together', 'zh-CN': '不同目标事项被误并' },
    { en: 'Separate release cadence', 'zh-CN': '发版节奏独立' },
  ],
  experience: [
    { en: 'Overly broad trigger cue', 'zh-CN': '触发线索过宽' },
    { en: 'Outdated after refactor', 'zh-CN': '代码重构后已过时' },
  ],
  knowledge: [
    { en: 'Outdated documentation evidence', 'zh-CN': '文档证据已过期' },
    { en: 'Mismatched code implementation', 'zh-CN': '与当前代码实现不符' },
  ],
  agent_execution: [
    { en: 'Touched unrelated files', 'zh-CN': '误改无关文件' },
    { en: 'Incomplete edge-case fix', 'zh-CN': '边界条件修复不完整' },
  ],
};

export function suggestedQuickTagsForModule(
  module: NegativeSampleModule | string,
  options: { locale?: LocaleCode; pluginTags?: readonly LocalizedText[] } = {},
): string[] {
  const locale = options.locale ?? 'en';
  const mod = canonicalNegativeModule(module) ?? 'board_lifecycle';
  const combined = [...(DEFAULT_QUICK_TAGS[mod] ?? []), ...(options.pluginTags ?? [])];
  return [...new Set(combined.map((entry) => resolveLocalizedText(entry, locale)))];
}

function mapNegativeSample(row: Record<string, unknown>): NegativeSample {
  let snapshot: Record<string, unknown> = {};
  if (typeof row.context_snapshot === 'string' && row.context_snapshot) {
    try {
      const parsed = JSON.parse(row.context_snapshot) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        snapshot = parsed as Record<string, unknown>;
      }
    } catch {
      snapshot = {};
    }
  }
  return {
    id: Number(row.id),
    module: row.module as NegativeSampleModule,
    projectKey: row.project_key === null ? null : String(row.project_key),
    sourceKind: row.source_kind as NegativeSampleSourceKind,
    sourceRef: String(row.source_ref),
    targetKind: String(row.target_kind),
    targetId: String(row.target_id),
    aiWrongAction: String(row.ai_wrong_action),
    humanRightAction: String(row.human_right_action),
    featureSignature: String(row.feature_signature),
    signalDigest: row.signal_digest === null ? null : String(row.signal_digest),
    contextSnapshot: snapshot,
    counterExample: String(row.counter_example),
    userTag: row.user_tag === null ? null : String(row.user_tag),
    active: Number(row.active ?? 1) === 1,
    hitCount: Number(row.hit_count ?? 0),
    consolidatedNoteId:
      row.consolidated_note_id === null ? null : Number(row.consolidated_note_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export interface RecordNegativeSampleInput {
  module: NegativeSampleModule;
  projectKey?: string | null;
  sourceKind: NegativeSampleSourceKind;
  sourceRef: string;
  targetKind: string;
  targetId: string;
  aiWrongAction: string;
  humanRightAction: string;
  featureSignature?: string;
  signalDigest?: string | null;
  contextSnapshot?: Record<string, unknown>;
  counterExample: string;
  userTag?: string | null;
  externalSignalWatermark?: string | null;
}

export function recordImplicitNegativeSample(
  db: Db,
  input: RecordNegativeSampleInput,
): NegativeSample {
  const now = nowIso();
  const featureSignature =
    input.featureSignature ??
    createHash('sha256')
      .update(`${input.module}|${input.targetKind}|${input.targetId}|${input.aiWrongAction}`)
      .digest('hex')
      .slice(0, 24);
  const snapshot = {
    ...(input.contextSnapshot ?? {}),
    ...(input.externalSignalWatermark
      ? { externalSignalWatermark: input.externalSignalWatermark }
      : {}),
  };

  db.prepare(
    `INSERT INTO negative_sample (
       module, project_key, source_kind, source_ref, target_kind, target_id,
       ai_wrong_action, human_right_action, feature_signature, signal_digest,
       context_snapshot, counter_example, user_tag, active, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(source_kind, source_ref) DO UPDATE SET
       human_right_action = excluded.human_right_action,
       counter_example = excluded.counter_example,
       user_tag = COALESCE(excluded.user_tag, negative_sample.user_tag),
       active = 1,
       updated_at = excluded.updated_at`,
  ).run(
    input.module,
    input.projectKey ?? null,
    input.sourceKind,
    input.sourceRef,
    input.targetKind,
    input.targetId,
    redactText(input.aiWrongAction).slice(0, 200),
    redactText(input.humanRightAction).slice(0, 300),
    featureSignature,
    input.signalDigest ?? null,
    JSON.stringify(snapshot),
    redactText(input.counterExample).slice(0, 300),
    input.userTag ? redactText(input.userTag).slice(0, 120) : null,
    now,
    now,
  );

  const row = db
    .prepare<Record<string, unknown>>(
      'SELECT * FROM negative_sample WHERE source_kind = ? AND source_ref = ?',
    )
    .get(input.sourceKind, input.sourceRef)!;
  return mapNegativeSample(row);
}

export function listNegativeSamples(
  db: Db,
  opts: {
    module?: NegativeSampleModule | null;
    projectKey?: string | null;
    activeOnly?: boolean;
    excludeSuppressedPolicies?: boolean;
    limit?: number;
  } = {},
): NegativeSample[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.module) {
    clauses.push('module = ?');
    params.push(opts.module);
  }
  if (opts.projectKey) {
    clauses.push('(project_key = ? OR project_key IS NULL)');
    params.push(opts.projectKey);
  }
  if (opts.activeOnly !== false) {
    clauses.push('active = 1');
  }
  if (opts.excludeSuppressedPolicies) {
    clauses.push(
      `(consolidated_note_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM tuning_note tn
           WHERE tn.id = negative_sample.consolidated_note_id
             AND (tn.status = 'dismissed' OR tn.inject_to_ai = 0)
        ))`,
    );
    clauses.push(
      `NOT EXISTS (
          SELECT 1 FROM negative_sample_consolidation nsc
          JOIN tuning_note tn ON tn.id = nsc.note_id
         WHERE nsc.sample_id = negative_sample.id
           AND (tn.status = 'dismissed' OR tn.inject_to_ai = 0)
        )`,
    );
    clauses.push(
      `COALESCE(json_extract(context_snapshot, '$.disputed'), 0) = 0`,
    );
    clauses.push(
      `COALESCE(json_extract(context_snapshot, '$.pendingReroute'), 0) = 0`,
    );
  }
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM negative_sample ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY updated_at DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(mapNegativeSample);
}

export function tagNegativeSample(
  db: Db,
  id: number,
  patch: { userTag?: string | null; active?: boolean },
): NegativeSample {
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM negative_sample WHERE id = ?')
    .get(id);
  if (!row) throw new NotFoundError(`Negative sample #${id} does not exist`);
  if (patch.userTag === undefined && patch.active === undefined) {
    throw new ValidationError('Provide userTag or active flag');
  }
  const now = nowIso();
  db.prepare(
    `UPDATE negative_sample
        SET user_tag = CASE WHEN ? THEN ? ELSE user_tag END,
            active = COALESCE(?, active),
            updated_at = ?
      WHERE id = ?`,
  ).run(
    patch.userTag !== undefined ? 1 : 0,
    patch.userTag ? redactText(patch.userTag.trim()).slice(0, 120) : null,
    patch.active === undefined ? null : patch.active ? 1 : 0,
    now,
    id,
  );
  return mapNegativeSample(
    db.prepare<Record<string, unknown>>('SELECT * FROM negative_sample WHERE id = ?').get(id)!,
  );
}

export function isBlockedByNegativeSample(
  db: Db,
  params: {
    module: NegativeSampleModule;
    featureSignature?: string;
    signalDigest?: string | null;
    targetId?: string;
    bumpHit?: boolean;
  },
): NegativeSample | null {
  let row: Record<string, unknown> | undefined;
  if (params.featureSignature) {
    row = db
      .prepare<Record<string, unknown>>(
        `SELECT * FROM negative_sample
          WHERE module = ?
            AND feature_signature = ?
            AND active = 1
            AND source_kind NOT IN ('wrong_repo_reroute', 'manual_project_reassign', 'plugin_learning')
          LIMIT 1`,
      )
      .get(params.module, params.featureSignature);
  }
  if (!row && params.targetId && params.signalDigest) {
    row = db
      .prepare<Record<string, unknown>>(
        `SELECT * FROM negative_sample
          WHERE module = ?
            AND target_id = ?
            AND signal_digest = ?
            AND active = 1
            AND source_kind NOT IN ('wrong_repo_reroute', 'manual_project_reassign', 'plugin_learning')
          LIMIT 1`,
      )
      .get(params.module, params.targetId, params.signalDigest);
  }
  if (!row) return null;
  if (params.bumpHit !== false) {
    db.prepare('UPDATE negative_sample SET hit_count = hit_count + 1, updated_at = ? WHERE id = ?').run(
      nowIso(),
      Number(row.id),
    );
  }
  return mapNegativeSample(row);
}

export function negativeSamplesPromptBlock(
  db: Db,
  module: NegativeSampleModule,
  projectKey?: string | null,
  maxItems = 5,
): string {
  const samples = listNegativeSamples(db, {
    module,
    projectKey: projectKey ?? null,
    activeOnly: true,
    excludeSuppressedPolicies: true,
    limit: maxItems,
  });
  if (samples.length === 0) return '';
  return [
    '## Negative Samples (Prior Misjudgments — Do Not Repeat)',
    ...samples.map(
      (s) =>
        `- ${s.counterExample}${s.userTag ? ` [Tag: ${s.userTag}]` : ''}`,
    ),
  ].join('\n');
}

export interface RecordWrongRepoCorrectionInput {
  fromProjectKey: string;
  toProjectKey?: string | null;
  sourceKind?: 'wrong_repo_reroute' | 'manual_project_reassign';
  sourceRef: string;
  itemId?: string | null;
  inboxEventId?: string | null;
  title?: string | null;
  reason?: string | null;
  evidenceVerified?: boolean;
  pendingReroute?: boolean;
  skipConsolidate?: boolean;
  userTag?: string | null;
}

export function attachPendingRerouteSession(
  db: Db,
  sampleId: number,
  reroutedSessionId: string,
): void {
  const sid = reroutedSessionId.trim();
  if (!sid) return;
  const row = db
    .prepare<{ context_snapshot: string }>(
      'SELECT context_snapshot FROM negative_sample WHERE id = ?',
    )
    .get(sampleId);
  if (!row) return;
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(row.context_snapshot || '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (parsed.reroutedSessionId === sid) return;
  parsed.reroutedSessionId = sid;
  db.prepare(
    'UPDATE negative_sample SET context_snapshot = ?, updated_at = ? WHERE id = ?',
  ).run(JSON.stringify(parsed), nowIso(), sampleId);
}

const ACCEPTED_REROUTE_SESSION_STATUSES = new Set([
  'completed',
  'idle',
  'archived',
  'readonly_completed',
]);

/**
 * Reconcile `pendingReroute = true` wrong-repo samples whose outer reroute pipeline died
 * mid-flight (e.g. transient runtime/MCP disconnect) after the target-repo session already
 * launched and eventually settled.
 *
 * Strictly preserves ping-pong & circuit-breaker safety:
 * - Unsettled sessions or failed / circuit_broken / superseded sessions remain pending.
 * - Target sessions settled with `wrong_repo` mark the original sample `disputed = true`.
 * - Target sessions settled cleanly (`completed` / `idle` / `archived`) confirm the sample.
 */
export function reconcilePendingWrongRepoSamples(db: Db): {
  confirmed: number;
  disputed: number;
} {
  const rows = db
    .prepare<{
      id: number;
      context_snapshot: string;
      created_at: string;
    }>(
      `SELECT id, context_snapshot, created_at
         FROM negative_sample
        WHERE module = 'inbox'
          AND active = 1
          AND source_kind = 'wrong_repo_reroute'
          AND COALESCE(json_extract(context_snapshot, '$.pendingReroute'), 0) = 1
          AND COALESCE(json_extract(context_snapshot, '$.disputed'), 0) = 0
        ORDER BY id ASC`,
    )
    .all();

  let confirmed = 0;
  let disputed = 0;

  for (const row of rows) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(row.context_snapshot || '{}') as Record<string, unknown>;
    } catch {
      continue;
    }

    const reroutedSessionId =
      typeof parsed.reroutedSessionId === 'string' && parsed.reroutedSessionId.trim()
        ? parsed.reroutedSessionId.trim()
        : null;
    const itemId =
      typeof parsed.itemId === 'string' && parsed.itemId.trim() ? parsed.itemId.trim() : null;
    const toProjectKey =
      typeof parsed.toProjectKey === 'string' && parsed.toProjectKey.trim()
        ? parsed.toProjectKey.trim()
        : null;

    type TargetSessionRow = {
      session_id: string;
      status: string;
      settled: number;
    };

    let target: TargetSessionRow | undefined;
    if (reroutedSessionId) {
      target = db
        .prepare<TargetSessionRow>(
          `SELECT session_id, status, settled
             FROM agent_session
            WHERE session_id = ?
            LIMIT 1`,
        )
        .get(reroutedSessionId);
    } else if (itemId && toProjectKey) {
      target = db
        .prepare<TargetSessionRow>(
          `SELECT session_id, status, settled
             FROM agent_session
            WHERE item_id = ?
              AND project_key = ?
              AND session_role = 'main'
              AND created_at >= ?
            ORDER BY settled DESC, updated_at DESC, created_at DESC, rowid DESC
            LIMIT 1`,
        )
        .get(itemId, toProjectKey, row.created_at);
    }

    if (!target || Number(target.settled) !== 1) continue;

    if (target.status === 'wrong_repo') {
      markWrongRepoSampleDisputed(
        db,
        Number(row.id),
        `Ping-pong disputed on reconciliation: target session ${target.session_id} also settled as wrong_repo`,
      );
      disputed += 1;
    } else if (ACCEPTED_REROUTE_SESSION_STATUSES.has(target.status)) {
      if (!reroutedSessionId) {
        attachPendingRerouteSession(db, Number(row.id), target.session_id);
      }
      confirmWrongRepoSample(db, Number(row.id));
      confirmed += 1;
    }
  }

  return { confirmed, disputed };
}

export function confirmWrongRepoSample(db: Db, sampleId: number): void {
  const row = db
    .prepare<{ context_snapshot: string }>(
      'SELECT context_snapshot FROM negative_sample WHERE id = ?',
    )
    .get(sampleId);
  if (!row) return;
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(row.context_snapshot || '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  parsed.pendingReroute = false;
  db.prepare(
    'UPDATE negative_sample SET context_snapshot = ?, updated_at = ? WHERE id = ?',
  ).run(JSON.stringify(parsed), nowIso(), sampleId);
}

export function markWrongRepoSampleDisputed(db: Db, sampleId: number, detail?: string): void {
  const row = db
    .prepare<{ context_snapshot: string }>(
      'SELECT context_snapshot FROM negative_sample WHERE id = ?',
    )
    .get(sampleId);
  if (!row) return;
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(row.context_snapshot || '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  parsed.evidenceVerified = false;
  parsed.pendingReroute = false;
  parsed.disputed = true;
  if (detail) parsed.disputedDetail = redactText(detail).slice(0, 220);
  db.prepare(
    'UPDATE negative_sample SET context_snapshot = ?, updated_at = ? WHERE id = ?',
  ).run(JSON.stringify(parsed), nowIso(), sampleId);
}

export interface WrongRepoCorrectionResult {
  sample: NegativeSample;
  consolidatedNoteId: number | null;
}

function shortRepoLabel(projectKey: string): string {
  const parts = projectKey.split('/').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('/') : projectKey;
}

/**
 * Consolidate wrong-repository negative samples into persistent `tuning_note` policies
 * (`category = 'project_mapping'`, `module = 'inbox'`, `inject_to_ai = 1`) so future triage
 * stops repeating the same misrouting pattern.
 *
 * Triggers immediately for source-verified agent detours (`evidenceVerified = true`) or once
 * `>= minClusterSize` (default 2) active samples confirm the same `(from -> to)` pair.
 */
function loadConsolidatedSampleIdsForSlug(db: Db, policySlug: string): Set<number> {
  const rows = db
    .prepare<{ sample_id: number }>(
      'SELECT sample_id FROM negative_sample_consolidation WHERE policy_slug = ?',
    )
    .all(policySlug);
  return new Set(rows.map((r) => Number(r.sample_id)));
}

function recordConsolidatedSamplesForSlug(
  db: Db,
  params: {
    sampleIds: readonly number[];
    policySlug: string;
    noteId: number;
    now: string;
  },
): void {
  if (params.sampleIds.length === 0) return;
  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO negative_sample_consolidation (sample_id, policy_slug, note_id, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (const sid of params.sampleIds) {
    insertStmt.run(sid, params.policySlug, params.noteId, params.now);
  }
  const placeholders = params.sampleIds.map(() => '?').join(', ');
  db.prepare(
    `UPDATE negative_sample
        SET consolidated_note_id = COALESCE(consolidated_note_id, ?),
            updated_at = ?
      WHERE id IN (${placeholders})`,
  ).run(params.noteId, params.now, ...params.sampleIds);
}

export function consolidateWrongRepoPolicies(
  db: Db,
  options: { minClusterSize?: number } = {},
): number {
  const minClusterSize = Math.max(1, options.minClusterSize ?? 2);
  const rows = db
    .prepare<{
      id: number;
      source_kind: string;
      ai_wrong_action: string;
      human_right_action: string;
      counter_example: string;
      context_snapshot: string;
      consolidated_note_id: number | null;
    }>(
      `SELECT id, source_kind, ai_wrong_action, human_right_action,
              counter_example, context_snapshot, consolidated_note_id
         FROM negative_sample
        WHERE module = 'inbox'
          AND active = 1
          AND source_kind IN ('wrong_repo_reroute', 'manual_project_reassign')
          AND ai_wrong_action LIKE 'route_to:%'
          AND human_right_action LIKE 'route_to:%'
        ORDER BY updated_at DESC, id DESC`,
    )
    .all();

  type WrongRepoGroupRow = (typeof rows)[number] & {
    parsedSnapshot: Record<string, unknown>;
  };

  const groups = new Map<
    string,
    { aiWrongAction: string; humanRightAction: string; items: WrongRepoGroupRow[] }
  >();
  for (const r of rows) {
    let parsedSnapshot: Record<string, unknown> = {};
    try {
      parsedSnapshot = JSON.parse(r.context_snapshot || '{}') as Record<string, unknown>;
    } catch {
      parsedSnapshot = {};
    }
    if (parsedSnapshot.disputed === true || parsedSnapshot.pendingReroute === true) continue;
    const key = `${r.ai_wrong_action}\u0000${r.human_right_action}`;
    const bucket = groups.get(key) ?? {
      aiWrongAction: r.ai_wrong_action,
      humanRightAction: r.human_right_action,
      items: [],
    };
    bucket.items.push({ ...r, parsedSnapshot });
    groups.set(key, bucket);
  }

  let touched = 0;
  const now = nowIso();

  for (const grp of groups.values()) {
    const fromKey = grp.aiWrongAction.slice('route_to:'.length).trim();
    const toKey = grp.humanRightAction.slice('route_to:'.length).trim();
    if (!fromKey || !toKey || fromKey === toKey) continue;

    const slug = `auto_route_${createHash('sha256').update(`${fromKey}->${toKey}`).digest('hex').slice(0, 12)}`;
    const existing = db
      .prepare<{ id: number; status: string; inject_to_ai: number; answered_at: string | null }>(
        'SELECT id, status, inject_to_ai, answered_at FROM tuning_note WHERE slug = ?',
      )
      .get(slug);

    const alreadyConsolidated = loadConsolidatedSampleIdsForSlug(db, slug);
    const unconsolidated = grp.items.filter(
      (m) =>
        !alreadyConsolidated.has(Number(m.id)) &&
        !(existing && m.consolidated_note_id === existing.id),
    );
    if (unconsolidated.length === 0) continue;

    const verifiedCount = grp.items.filter(
      (m) =>
        m.source_kind === 'wrong_repo_reroute' &&
        m.parsedSnapshot.evidenceVerified === true &&
        m.parsedSnapshot.disputed !== true,
    ).length;
    if (grp.items.length < minClusterSize && verifiedCount === 0) continue;

    const evidenceBullets = grp.items
      .slice(0, 5)
      .map((m) => {
        const title = typeof m.parsedSnapshot.title === 'string' ? m.parsedSnapshot.title.trim() : '';
        const reason = typeof m.parsedSnapshot.reason === 'string' ? m.parsedSnapshot.reason.trim() : '';
        if (title && reason) return `${title.slice(0, 60)} (${reason.slice(0, 110)})`;
        return m.counter_example.slice(0, 150);
      })
      .filter(Boolean);

    const joinedEvidence = evidenceBullets.join('; ');
    const title = `Routing correction: prefer ${shortRepoLabel(toKey)} over ${shortRepoLabel(fromKey)}`;
    const policyAnswer = redactText(
      `Do NOT route matching issues to ${fromKey}; assign them to ${toKey} instead. Verified cases (${grp.items.length}): ${joinedEvidence}`,
    ).slice(0, 900);
    const contextText = redactText(evidenceBullets.map((b) => `- ${b}`).join('\n')).slice(0, 1200);

    let noteId = existing?.id ?? null;
    if (!existing) {
      const res = db
        .prepare(
          `INSERT INTO tuning_note (
             slug, category, module, priority, title, context_text, question,
             suggested_options_json, evidence_json, status, user_answer, inject_to_ai, answered_at, created_at, updated_at
           ) VALUES (?, 'project_mapping', 'inbox', 'high', ?, ?, 'Auto-learned repository routing boundary from verified misrouting corrections', '[]', '[]', 'applied', ?, 1, NULL, ?, ?)`,
        )
        .run(slug, title, contextText, policyAnswer, now, now);
      noteId = Number(res.lastInsertRowid);
      touched += 1;
    } else if (existing.status === 'dismissed' || existing.inject_to_ai === 0) {
      // Respect user dismissal / opt-out, only record sample linkage below
    } else if (existing.status === 'answered' || existing.answered_at !== null) {
      // Preserve human-authored answer & title (including UI Apply which writes status='applied' + answered_at); only refresh context evidence
      db.prepare(
        `UPDATE tuning_note
            SET context_text = ?,
                updated_at = ?
          WHERE id = ?`,
      ).run(contextText, now, existing.id);
      touched += 1;
    } else {
      db.prepare(
        `UPDATE tuning_note
            SET title = ?,
                context_text = ?,
                user_answer = ?,
                updated_at = ?
          WHERE id = ?`,
      ).run(title, contextText, policyAnswer, now, existing.id);
      touched += 1;
    }

    if (noteId !== null) {
      recordConsolidatedSamplesForSlug(db, {
        sampleIds: unconsolidated.map((m) => Number(m.id)),
        policySlug: slug,
        noteId,
        now,
      });
    }
  }

  return touched;
}

export function recordWrongRepoCorrection(
  db: Db,
  input: RecordWrongRepoCorrectionInput,
): WrongRepoCorrectionResult {
  const fromProjectKey = input.fromProjectKey.trim();
  const toProjectKey = input.toProjectKey?.trim() || null;
  if (!fromProjectKey) {
    throw new ValidationError('fromProjectKey cannot be empty');
  }
  if (toProjectKey && toProjectKey === fromProjectKey) {
    throw new ValidationError('toProjectKey must differ from fromProjectKey');
  }

  const sourceKind = input.sourceKind ?? 'wrong_repo_reroute';
  const cleanTitle = input.title ? redactText(input.title.trim()).slice(0, 100) : '';
  const cleanReason = input.reason ? redactText(input.reason.trim()).slice(0, 220) : '';
  const targetRef = input.itemId ?? input.inboxEventId ?? fromProjectKey;
  const counterExample = toProjectKey
    ? `Wrong repo${input.itemId ? ` (${input.itemId})` : ''}${cleanTitle ? ` "${cleanTitle.slice(0, 64)}"` : ''}: routed to ${fromProjectKey}, actually belongs to ${toProjectKey}${cleanReason ? ` — ${cleanReason.slice(0, 120)}` : ''}`
    : `Wrong repo${input.itemId ? ` (${input.itemId})` : ''}${cleanTitle ? ` "${cleanTitle.slice(0, 64)}"` : ''}: does not belong to ${fromProjectKey}${cleanReason ? ` — ${cleanReason.slice(0, 140)}` : ''}`;

  const sample = recordImplicitNegativeSample(db, {
    module: 'inbox',
    projectKey: fromProjectKey,
    sourceKind,
    sourceRef: input.sourceRef,
    targetKind: input.itemId ? 'item' : 'inbox_event',
    targetId: targetRef,
    aiWrongAction: `route_to:${fromProjectKey}`,
    humanRightAction: toProjectKey ? `route_to:${toProjectKey}` : `not_owned_by:${fromProjectKey}`,
    featureSignature: buildRouteCorrectionSignature(fromProjectKey, toProjectKey),
    signalDigest: input.inboxEventId ?? input.itemId ?? null,
    contextSnapshot: {
      fromProjectKey,
      toProjectKey,
      itemId: input.itemId ?? null,
      inboxEventId: input.inboxEventId ?? null,
      title: cleanTitle || null,
      reason: cleanReason || null,
      evidenceVerified: Boolean(input.evidenceVerified),
      ...(input.pendingReroute ? { pendingReroute: true } : {}),
    },
    counterExample,
    userTag:
      input.userTag ??
      (toProjectKey
        ? `route:${shortRepoLabel(fromProjectKey)}->${shortRepoLabel(toProjectKey)}`
        : 'wrong_repo'),
  });

  if (!input.skipConsolidate) {
    consolidateWrongRepoPolicies(db);
  }
  const refreshed = db
    .prepare<{ consolidated_note_id: number | null }>(
      'SELECT consolidated_note_id FROM negative_sample WHERE id = ?',
    )
    .get(sample.id);
  const consolidatedNoteId =
    refreshed?.consolidated_note_id === null || refreshed?.consolidated_note_id === undefined
      ? null
      : Number(refreshed.consolidated_note_id);

  return {
    sample: { ...sample, consolidatedNoteId },
    consolidatedNoteId,
  };
}

export interface RegisteredConsolidationRule {
  pluginId: string;
  adapterId: string;
  rule: LearningConsolidationRule;
}

export function upsertLearnedTuningPolicy(
  db: Db,
  draft: LearnedPolicyDraft,
  options: { question?: string } = {},
): { noteId: number; created: boolean; skippedDismissed: boolean } {
  const slug = draft.slug.trim().slice(0, 120);
  if (!slug) throw new ValidationError('Learned tuning policy slug cannot be empty');
  const category = (TUNING_CATEGORIES as readonly string[]).includes(draft.category)
    ? draft.category
    : 'improvement';
  const moduleName = draft.module.trim() || 'general';
  const priority =
    draft.priority === 'high' || draft.priority === 'low' ? draft.priority : 'normal';
  const title = redactText(draft.title.trim()).slice(0, 200);
  const contextText = redactText(draft.contextText.trim()).slice(0, 1800);
  const policyAnswer = redactText(draft.policyAnswer.trim()).slice(0, 1800);
  const question = redactText(
    options.question?.trim() || 'Auto-learned policy from plugin self-learning rule',
  ).slice(0, 400);
  const now = nowIso();

  const existing = db
    .prepare<{ id: number; status: string; inject_to_ai: number; answered_at: string | null }>(
      'SELECT id, status, inject_to_ai, answered_at FROM tuning_note WHERE slug = ?',
    )
    .get(slug);

  if (existing) {
    if (existing.status === 'dismissed' || existing.inject_to_ai === 0) {
      return { noteId: existing.id, created: false, skippedDismissed: true };
    }
    if (existing.status === 'answered' || existing.answered_at !== null) {
      db.prepare(
        `UPDATE tuning_note
            SET context_text = ?,
                updated_at = ?
          WHERE id = ?`,
      ).run(contextText, now, existing.id);
      return { noteId: existing.id, created: false, skippedDismissed: false };
    }
    db.prepare(
      `UPDATE tuning_note
          SET category = ?,
              module = ?,
              priority = ?,
              title = ?,
              context_text = ?,
              user_answer = ?,
              updated_at = ?
        WHERE id = ?`,
    ).run(category, moduleName, priority, title, contextText, policyAnswer, now, existing.id);
    return { noteId: existing.id, created: false, skippedDismissed: false };
  }

  const res = db
    .prepare(
      `INSERT INTO tuning_note (
         slug, category, module, priority, title, context_text, question,
         suggested_options_json, evidence_json, status, user_answer, inject_to_ai, answered_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '[]', 'applied', ?, ?, NULL, ?, ?)`,
    )
    .run(
      slug,
      category,
      moduleName,
      priority,
      title,
      contextText,
      question,
      policyAnswer,
      draft.injectToAi === false ? 0 : 1,
      now,
      now,
    );
  return { noteId: Number(res.lastInsertRowid), created: true, skippedDismissed: false };
}

function matchesRulePattern(sample: NegativeSample, pattern: string | RegExp | undefined): boolean {
  if (!pattern) return true;
  const hay = `${sample.aiWrongAction}\n${sample.humanRightAction}\n${sample.counterExample}\n${sample.userTag ?? ''}`;
  if (typeof pattern === 'string') {
    return hay.toLowerCase().includes(pattern.toLowerCase());
  }
  try {
    pattern.lastIndex = 0;
    return pattern.test(hay);
  } catch {
    return false;
  }
}

/**
 * Evaluate plugin-defined declarative `LearningConsolidationRule`s over active `negative_sample`
 * rows and synthesize / update matching `tuning_note` policies while respecting user-dismissed notes.
 */
export function consolidatePluginLearningRules(
  db: Db,
  rules: readonly RegisteredConsolidationRule[],
): number {
  if (rules.length === 0) return 0;
  let touched = 0;
  const now = nowIso();

  for (const entry of rules) {
    const { pluginId, adapterId, rule } = entry;
    if (!(NEGATIVE_SAMPLE_MODULES as readonly string[]).includes(rule.module)) continue;

    const rows = db
      .prepare<Record<string, unknown>>(
        `SELECT * FROM negative_sample
          WHERE module = ?
            AND active = 1
          ORDER BY updated_at DESC, id DESC
          LIMIT 200`,
      )
      .all(rule.module)
      .map(mapNegativeSample)
      .filter((s) => {
        if (rule.sourceKinds && rule.sourceKinds.length > 0 && !rule.sourceKinds.includes(s.sourceKind)) {
          return false;
        }
        return matchesRulePattern(s, rule.matchPattern);
      });

    if (rows.length === 0) continue;

    const clusters = new Map<string, { aiWrongAction: string; humanRightAction: string; samples: NegativeSample[] }>();
    for (const s of rows) {
      const clusterKey = `${s.aiWrongAction}\u0000${s.humanRightAction}`;
      const bucket = clusters.get(clusterKey) ?? {
        aiWrongAction: s.aiWrongAction,
        humanRightAction: s.humanRightAction,
        samples: [],
      };
      bucket.samples.push(s);
      clusters.set(clusterKey, bucket);
    }

    const minSize = Math.max(1, rule.minClusterSize ?? 2);
    for (const cluster of clusters.values()) {
      const eligibleSamples = cluster.samples.filter(
        (s) => s.contextSnapshot?.disputed !== true && s.contextSnapshot?.pendingReroute !== true,
      );
      if (eligibleSamples.length === 0) continue;

      const slugHash = createHash('sha256')
        .update(`${pluginId}:${adapterId}:${rule.id}:${cluster.aiWrongAction}->${cluster.humanRightAction}`)
        .digest('hex')
        .slice(0, 12);
      const slug = `auto_plugin_${slugHash}`;
      const existingNote = db
        .prepare<{ id: number }>('SELECT id FROM tuning_note WHERE slug = ?')
        .get(slug);
      const alreadyConsolidated = loadConsolidatedSampleIdsForSlug(db, slug);
      const unconsolidated = eligibleSamples.filter(
        (s) =>
          !alreadyConsolidated.has(s.id) &&
          !(existingNote && s.consolidatedNoteId === existingNote.id),
      );
      if (unconsolidated.length === 0) continue;

      const hasVerified = eligibleSamples.some(
        (s) => s.contextSnapshot?.evidenceVerified === true,
      );
      if (eligibleSamples.length < minSize && !(rule.immediateOnVerifiedEvidence && hasVerified)) {
        continue;
      }

      let formatted: { title: string; policyAnswer: string; contextText?: string } | null = null;
      if (typeof rule.formatPolicy === 'function') {
        try {
          formatted = rule.formatPolicy({
            aiWrongAction: cluster.aiWrongAction,
            humanRightAction: cluster.humanRightAction,
            samples: eligibleSamples,
          });
        } catch {
          formatted = null;
        }
      }
      if (!formatted) {
        const examples = eligibleSamples
          .slice(0, 5)
          .map((s) => s.counterExample)
          .join('; ');
        formatted = {
          title: `[${adapterId}/${rule.id}] ${cluster.aiWrongAction.slice(0, 64)} -> ${cluster.humanRightAction.slice(0, 64)}`,
          policyAnswer: `Learned policy (${rule.id}, ${eligibleSamples.length} case(s)): avoid "${cluster.aiWrongAction}"; prefer "${cluster.humanRightAction}". Evidence: ${examples.slice(0, 500)}`,
          contextText: eligibleSamples
            .slice(0, 5)
            .map((s) => `- ${s.counterExample}`)
            .join('\n'),
        };
      }

      const res = upsertLearnedTuningPolicy(
        db,
        {
          slug,
          category: rule.targetCategory,
          module: rule.targetModule,
          priority: rule.priority ?? 'normal',
          title: formatted.title,
          contextText: formatted.contextText ?? formatted.policyAnswer,
          policyAnswer: formatted.policyAnswer,
          injectToAi: rule.injectToAi ?? true,
        },
        {
          question: `Auto-consolidated by plugin learning rule ${pluginId}/${adapterId}:${rule.id}`,
        },
      );

      if (!res.skippedDismissed) touched += 1;

      recordConsolidatedSamplesForSlug(db, {
        sampleIds: unconsolidated.map((s) => s.id),
        policySlug: slug,
        noteId: res.noteId,
        now,
      });
    }
  }

  return touched;
}

export function persistPluginLearningDrafts(
  db: Db,
  params: {
    pluginId: string;
    adapterId: string;
    ruleId: string;
    itemId?: string | null;
    projectKey?: string | null;
    sessionId?: string | null;
    samples?: readonly LearnedSampleDraft[];
    policies?: readonly LearnedPolicyDraft[];
    consolidationRules?: readonly RegisteredConsolidationRule[];
  },
): { sampleIds: number[]; policyNoteIds: number[]; consolidatedCount: number } {
  const sampleIds: number[] = [];
  const policyNoteIds: number[] = [];

  for (let i = 0; i < (params.samples ?? []).length; i += 1) {
    const draft = params.samples![i]!;
    if (!(NEGATIVE_SAMPLE_MODULES as readonly string[]).includes(draft.module)) continue;
    const sourceKind: NegativeSampleSourceKind =
      draft.sourceKind && (NEGATIVE_SAMPLE_SOURCE_KINDS as readonly string[]).includes(draft.sourceKind)
        ? draft.sourceKind
        : 'plugin_learning';
    const rawRef =
      draft.sourceRef?.trim() ||
      `plugin:${params.pluginId}:${params.ruleId}:${params.sessionId ?? params.itemId ?? Date.now()}:${i}`;
    const sigHash = createHash('sha256')
      .update(`${params.pluginId}|${params.ruleId}|${draft.module}|${draft.aiWrongAction}|${draft.humanRightAction}`)
      .digest('hex')
      .slice(0, 20);
    const sample = recordImplicitNegativeSample(db, {
      module: draft.module,
      projectKey: draft.projectKey ?? params.projectKey ?? null,
      sourceKind,
      sourceRef: rawRef,
      targetKind: params.itemId ? 'item' : 'agent_session',
      targetId: params.itemId ?? params.sessionId ?? params.ruleId,
      aiWrongAction: draft.aiWrongAction,
      humanRightAction: draft.humanRightAction,
      featureSignature: `plugin_learn:${sigHash}`,
      signalDigest: params.sessionId ?? params.itemId ?? null,
      contextSnapshot: {
        ...(draft.contextSnapshot ?? {}),
        pluginId: params.pluginId,
        adapterId: params.adapterId,
        ruleId: params.ruleId,
        ...(draft.evidenceVerified !== undefined ? { evidenceVerified: draft.evidenceVerified } : {}),
      },
      counterExample: draft.counterExample,
      userTag: draft.userTag ?? `plugin:${params.ruleId}`,
    });
    sampleIds.push(sample.id);
  }

  for (const policy of params.policies ?? []) {
    const safePrefix = `plugin_${params.pluginId.replace(/[^a-z0-9_-]/gi, '_')}_`;
    const slug = policy.slug.startsWith(safePrefix)
      ? policy.slug
      : `${safePrefix}${policy.slug}`;
    const upserted = upsertLearnedTuningPolicy(
      db,
      { ...policy, slug },
      { question: `Learned policy emitted by plugin ${params.pluginId}/${params.adapterId} (${params.ruleId})` },
    );
    if (!upserted.skippedDismissed) {
      policyNoteIds.push(upserted.noteId);
    }
  }

  let consolidatedCount = 0;
  if (params.consolidationRules?.length) {
    consolidatedCount += consolidatePluginLearningRules(db, params.consolidationRules);
  }
  consolidatedCount += consolidateWrongRepoPolicies(db);

  return { sampleIds, policyNoteIds, consolidatedCount };
}

/**
 * Zero-LLM deterministic consolidation: runs plugin-defined learning consolidation rules,
 * wrong-repo routing consolidation, and fallback generic `>= 3` cluster consolidation.
 */
export function consolidateNegativeSamples(
  db: Db,
  minClusterSize = 3,
  pluginRules: readonly RegisteredConsolidationRule[] = [],
): number {
  reconcilePendingWrongRepoSamples(db);
  let consolidated = consolidatePluginLearningRules(db, pluginRules);
  consolidated += consolidateWrongRepoPolicies(db);

  const groups = db
    .prepare<{ module: string; ai_wrong_action: string; cnt: number }>(
      `SELECT module, ai_wrong_action, COUNT(*) AS cnt
         FROM negative_sample
        WHERE active = 1
          AND consolidated_note_id IS NULL
          AND source_kind NOT IN ('wrong_repo_reroute', 'manual_project_reassign', 'plugin_learning')
        GROUP BY module, ai_wrong_action
       HAVING COUNT(*) >= ?`,
    )
    .all(minClusterSize);

  const now = nowIso();

  for (const grp of groups) {
    const slug = `auto_neg_${grp.module}_${createHash('sha256').update(grp.ai_wrong_action).digest('hex').slice(0, 10)}`;
    const existing = db
      .prepare<{ id: number }>('SELECT id FROM tuning_note WHERE slug = ?')
      .get(slug);
    let noteId = existing?.id ?? null;

    if (!noteId) {
      const members = db
        .prepare<{ id: number; counter_example: string; user_tag: string | null }>(
          `SELECT id, counter_example, user_tag FROM negative_sample
            WHERE module = ? AND ai_wrong_action = ? AND active = 1 AND consolidated_note_id IS NULL
              AND source_kind NOT IN ('wrong_repo_reroute', 'manual_project_reassign', 'plugin_learning')
            ORDER BY updated_at DESC LIMIT 5`,
        )
        .all(grp.module, grp.ai_wrong_action);
      const examples = members.map((m) => m.counter_example).join('; ');
      const tags = [...new Set(members.map((m) => m.user_tag).filter(Boolean))].join(', ');
      const policyAnswer = `Avoid premature ${grp.ai_wrong_action} when matching corrected cases (${tags || 'repeated human overrides'}): ${examples.slice(0, 360)}`;

      const res = db
        .prepare(
          `INSERT INTO tuning_note (
             slug, category, module, priority, title, context_text, question,
             suggested_options_json, evidence_json, status, user_answer, inject_to_ai, answered_at, created_at, updated_at
           ) VALUES (?, 'improvement', ?, 'normal', ?, ?, 'Auto-consolidated from repeated corrections', '[]', '[]', 'applied', ?, 1, NULL, ?, ?)`,
        )
        .run(
          slug,
          grp.module,
          `Auto-consolidated policy: ${grp.module} / ${grp.ai_wrong_action}`,
          examples.slice(0, 1000),
          policyAnswer,
          now,
          now,
        );
      noteId = Number(res.lastInsertRowid);
      consolidated += 1;
    }

    db.prepare(
      `UPDATE negative_sample
          SET consolidated_note_id = ?, updated_at = ?
        WHERE module = ? AND ai_wrong_action = ? AND active = 1 AND consolidated_note_id IS NULL
          AND source_kind NOT IN ('wrong_repo_reroute', 'manual_project_reassign', 'plugin_learning')`,
    ).run(noteId, now, grp.module, grp.ai_wrong_action);
  }

  return consolidated;
}
