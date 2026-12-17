/**
 * Implicit negative-sample correction loop (`negative_sample` -> `tuning_note`).
 *
 * Captures implicit human corrections (step undo, 2h status rollback, manual inbox override,
 * rule retirement tombstone, workstream ungroup, session rollback, adversarial review block)
 * without requiring an LLM.
 */

import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import {
  NEGATIVE_SAMPLE_MODULES,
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
          WHERE module = ? AND feature_signature = ? AND active = 1
          LIMIT 1`,
      )
      .get(params.module, params.featureSignature);
  }
  if (!row && params.targetId && params.signalDigest) {
    row = db
      .prepare<Record<string, unknown>>(
        `SELECT * FROM negative_sample
          WHERE module = ? AND target_id = ? AND signal_digest = ? AND active = 1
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

/**
 * Zero-LLM deterministic consolidation: when `>= 3` active negative samples in the same
 * `(module, ai_wrong_action)` cluster remain unconsolidated, synthesize a concrete `tuning_note`
 * policy so future decisions respect the pattern globally.
 */
export function consolidateNegativeSamples(db: Db, minClusterSize = 3): number {
  const groups = db
    .prepare<{ module: string; ai_wrong_action: string; cnt: number }>(
      `SELECT module, ai_wrong_action, COUNT(*) AS cnt
         FROM negative_sample
        WHERE active = 1 AND consolidated_note_id IS NULL
        GROUP BY module, ai_wrong_action
       HAVING COUNT(*) >= ?`,
    )
    .all(minClusterSize);

  let consolidated = 0;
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
           ) VALUES (?, 'improvement', ?, 'normal', ?, ?, 'Auto-consolidated from repeated corrections', '[]', '[]', 'applied', ?, 1, ?, ?, ?)`,
        )
        .run(
          slug,
          grp.module,
          `Auto-consolidated policy: ${grp.module} / ${grp.ai_wrong_action}`,
          examples.slice(0, 1000),
          policyAnswer,
          now,
          now,
          now,
        );
      noteId = Number(res.lastInsertRowid);
      consolidated += 1;
    }

    db.prepare(
      `UPDATE negative_sample
          SET consolidated_note_id = ?, updated_at = ?
        WHERE module = ? AND ai_wrong_action = ? AND active = 1 AND consolidated_note_id IS NULL`,
    ).run(noteId, now, grp.module, grp.ai_wrong_action);
  }

  return consolidated;
}
