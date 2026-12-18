/**
 * Vendor-neutral session trajectory harvest engine (`session_harvest`).
 *
 * Accepts structured submissions from:
 * - Host-driven `AgentRuntimePlugin` orchestrator (`structured_schema`)
 * - MCP callback (`mcp_callback`)
 * - Passive Claude Code / Codex hooks (`hook_events`)
 * - External control-plane `syncExternalSessions` (`fenced_legacy` / `deterministic`)
 *
 * Unifies main + child (`forensic`, `review`) session outputs into a single `session_harvest` row,
 * diffs `WorkspaceRunmark` cleanly without touching pre-existing user dirty files, records
 * `agent_runtime` token usage idempotently, and triggers rule attribution & root-cause distillation.
 */

import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import type { ExternalHarvestSubmission } from '../shared/pluginSdk.js';
import { getAgentSession } from './agentSessions.js';
import { recordAgentRuntimeUsage } from './automationAudit.js';
import { recordImplicitNegativeSample } from './correctionLoop.js';
import { redactCredentialsPreserveSignedMedia } from './credentialTripwire.js';
import { NotFoundError, ValidationError } from './errors.js';
import { distillBugRootCause } from './experienceDistill.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import { evaluateSessionRules, recordRuleInjections } from './ruleAttribution.js';
import {
  HARVEST_SOURCES,
  HUMAN_OUTCOMES,
  type ForensicBriefPayload,
  type HarvestedCommandRun,
  type HarvestSource,
  type HumanOutcome,
  type ReviewFindingEntry,
  type ReviewVerdict,
  type SessionHarvest,
  type TrajectoryDetour,
} from './types.js';
import { diffWorkspaceRunmark, parseStoredRunmark } from './workspaceRunmark.js';

export function extractLastFencedJson(
  rawText: string,
  fenceTag: string,
): Record<string, unknown> | null {
  if (!rawText) return null;
  const rx = new RegExp('```' + fenceTag + '\\s*([\\s\\S]*?)```', 'gi');
  let lastBody: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(rawText)) !== null) {
    if (match[1]?.trim()) lastBody = match[1].trim();
  }
  if (!lastBody) return null;
  const start = lastBody.indexOf('{');
  const end = lastBody.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(lastBody.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObject<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function mapHarvestRow(row: Record<string, unknown>): SessionHarvest {
  return {
    sessionId: String(row.session_id),
    itemId: row.item_id === null ? null : String(row.item_id),
    projectKey: row.project_key === null ? null : String(row.project_key),
    runContextDir: row.run_context_dir === null ? null : String(row.run_context_dir),
    injectedTopicIds: parseJsonArray<number>(row.injected_topic_ids_json),
    forensicSessionId:
      row.forensic_session_id === null ? null : String(row.forensic_session_id),
    forensicBrief: parseJsonObject<ForensicBriefPayload>(row.forensic_brief_json),
    reviewSessionId: row.review_session_id === null ? null : String(row.review_session_id),
    reviewVerdict: (row.review_verdict as ReviewVerdict | null) ?? null,
    reviewFindings: parseJsonArray<ReviewFindingEntry>(row.review_findings_json),
    reworkCommitsCount: Number(row.rework_commits_count ?? 0),
    commandsRan: parseJsonArray<HarvestedCommandRun>(row.commands_ran_json),
    detours: parseJsonArray<TrajectoryDetour>(row.detours_json),
    commitShas: parseJsonArray<string>(row.commit_shas_json),
    finalChangedFiles: parseJsonArray<string>(row.final_changed_files_json),
    postRunmark: parseStoredRunmark(
      typeof row.post_runmark_json === 'string' ? row.post_runmark_json : null,
    ),
    humanOutcome: (row.human_outcome as HumanOutcome) ?? 'pending',
    harvestSource: (row.harvest_source as HarvestSource) ?? 'deterministic',
    distilledDigest: String(row.distilled_digest ?? ''),
    distilledAt: row.distilled_at === null ? null : String(row.distilled_at),
    externalUpdatedAt:
      row.external_updated_at === null ? null : String(row.external_updated_at),
    metadata: parseJsonObject<Record<string, unknown>>(row.metadata_json) ?? {},
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function computeDistilledDigest(params: {
  commitShas: string[];
  reviewVerdict: ReviewVerdict | null;
  reworkCommitsCount: number;
  humanOutcome: HumanOutcome;
  finalChangedFiles: string[];
}): string {
  return createHash('sha256')
    .update(JSON.stringify(params))
    .digest('hex')
    .slice(0, 20);
}

export function getSessionHarvest(db: Db, sessionId: string): SessionHarvest | null {
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM session_harvest WHERE session_id = ?')
    .get(sessionId);
  return row ? mapHarvestRow(row) : null;
}

export function getLatestItemHarvest(db: Db, itemId: string): SessionHarvest | null {
  const row = db
    .prepare<Record<string, unknown>>(
      'SELECT * FROM session_harvest WHERE item_id = ? ORDER BY updated_at DESC LIMIT 1',
    )
    .get(itemId);
  return row ? mapHarvestRow(row) : null;
}

export function listSessionHarvests(
  db: Db,
  opts: { itemId?: string; projectKey?: string; limit?: number } = {},
): SessionHarvest[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.itemId) {
    clauses.push('item_id = ?');
    params.push(opts.itemId);
  }
  if (opts.projectKey) {
    clauses.push('project_key = ?');
    params.push(opts.projectKey);
  }
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM session_harvest ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(mapHarvestRow);
}

export async function ingestSettledSessionTree(
  db: Db,
  submission: ExternalHarvestSubmission,
  options: {
    injectedTopicIds?: readonly number[];
    triggerEvolution?: boolean;
    runId?: string | null;
  } = {},
): Promise<SessionHarvest> {
  const session = getAgentSession(db, submission.mainSessionId);
  if (!session) {
    throw new NotFoundError(`Main agent session ${submission.mainSessionId} not found`);
  }

  // 1. Idempotent per-turn agent_runtime token accounting
  for (const turn of submission.turnUsages ?? []) {
    recordAgentRuntimeUsage(db, {
      sessionId: session.sessionId,
      turnNumber: turn.turnNumber,
      runtimePlugin: submission.runtimePlugin,
      model: turn.model ?? session.model,
      promptTokens: turn.promptTokens,
      completionTokens: turn.completionTokens,
      cachedTokens: turn.cachedTokens,
      totalTokens: turn.totalTokens,
      estimated: turn.estimated,
      runId: options.runId,
    });
  }

  // 2. Compute clean WorkspaceRunmark diff against PreRunmark
  const workspaceDir = session.worktreePath ?? session.cwd;
  const wsDiff = diffWorkspaceRunmark(workspaceDir, session.preRunmark, {
    inputsFingerprint: session.preRunmark?.inputsFingerprint ?? null,
  });

  const detours: TrajectoryDetour[] = [...(submission.detours ?? [])];
  for (const violatedFile of wsDiff.preDirtyViolations) {
    detours.push({
      kind: 'pre_dirty_violation',
      file: violatedFile,
      detail: `Session modified pre-existing user dirty file: ${violatedFile}`,
    });
  }

  const reviewVerdict: ReviewVerdict | null = submission.reviewVerdict ?? null;
  const reviewFindings: ReviewFindingEntry[] = (submission.reviewFindings ?? []).map((f) => ({
    severity: f.severity,
    file: f.file ?? null,
    summary: redactCredentialsPreserveSignedMedia(f.summary).slice(0, 360),
    fixedInRework: Boolean(
      f.fixedInRework || (reviewVerdict === 'block' && wsDiff.commitShas.length > 1),
    ),
  }));

  if (reviewVerdict === 'block') {
    const blockSummary =
      reviewFindings
        .filter((f) => f.severity === 'must_fix')
        .map((f) => f.summary)
        .join('; ') || 'Adversarial review blocked initial patch';
    detours.push({
      kind: 'review_block',
      detail: blockSummary.slice(0, 300),
    });
    try {
      recordImplicitNegativeSample(db, {
        module: 'agent_execution',
        projectKey: session.projectKey,
        sourceKind: 'review_block',
        sourceRef: `review:${submission.reviewSessionId ?? session.sessionId}`,
        targetKind: session.itemId ? 'item' : 'agent_session',
        targetId: session.itemId ?? session.sessionId,
        aiWrongAction: 'Initial patch blocked by adversarial review',
        humanRightAction: blockSummary.slice(0, 240),
        signalDigest: wsDiff.commitShas.join(',') || session.sessionId,
        counterExample: `Review block (${session.itemId ?? session.title.slice(0, 36)}): ${blockSummary.slice(0, 140)}`,
      });
    } catch {
      // duplicate sample ignored
    }
  }

  // 3. Record on-demand rule reads before attribution
  if (submission.onDemandReadRuleIds && submission.onDemandReadRuleIds.length > 0) {
    recordRuleInjections(db, {
      sessionId: session.sessionId,
      itemId: session.itemId,
      onDemandReadRuleIds: submission.onDemandReadRuleIds,
    });
  }

  const existing = getSessionHarvest(db, session.sessionId);
  const humanOutcome: HumanOutcome = existing?.humanOutcome ?? 'pending';
  const harvestSource: HarvestSource =
    submission.harvestSource &&
    (HARVEST_SOURCES as readonly string[]).includes(submission.harvestSource)
      ? submission.harvestSource
      : 'deterministic';
  const reworkCommitsCount =
    submission.reviewSessionId && wsDiff.commitShas.length > 1
      ? wsDiff.commitShas.length - 1
      : 0;
  const topicIds = options.injectedTopicIds
    ? [...options.injectedTopicIds]
    : (existing?.injectedTopicIds ?? []);
  const distilledDigest = computeDistilledDigest({
    commitShas: wsDiff.commitShas,
    reviewVerdict,
    reworkCommitsCount,
    humanOutcome,
    finalChangedFiles: wsDiff.allChangedFiles,
  });

  const forensicBrief: ForensicBriefPayload | null = submission.forensicBrief
    ? {
        hypothesis: redactCredentialsPreserveSignedMedia(
          submission.forensicBrief.hypothesis,
        ).slice(0, 600),
        keyEvidence: submission.forensicBrief.keyEvidence
          .slice(0, 12)
          .map((e) => redactCredentialsPreserveSignedMedia(e).slice(0, 300)),
        suspectFiles: submission.forensicBrief.suspectFiles.slice(0, 15),
        logSources: submission.forensicBrief.logSources.slice(0, 10),
      }
    : null;

  const commandsRan: HarvestedCommandRun[] = (submission.commandsRan ?? []).map((c) => ({
    cmd: redactText(c.cmd).slice(0, 240),
    matchedContract: c.matchedContract,
    outputExcerpt: c.outputExcerpt ? redactText(c.outputExcerpt).slice(0, 260) : null,
    corroborated: c.corroborated,
    passed: c.passed,
    exitCode: c.exitCode ?? null,
  }));

  const now = nowIso();
  db.prepare(
    `INSERT INTO session_harvest (
       session_id, item_id, project_key, run_context_dir, injected_topic_ids_json,
       forensic_session_id, forensic_brief_json, review_session_id, review_verdict, review_findings_json,
       rework_commits_count, commands_ran_json, detours_json, commit_shas_json,
       final_changed_files_json, post_runmark_json, human_outcome, harvest_source,
       distilled_digest, distilled_at, external_updated_at, metadata_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       item_id = COALESCE(excluded.item_id, session_harvest.item_id),
       project_key = COALESCE(excluded.project_key, session_harvest.project_key),
       run_context_dir = COALESCE(excluded.run_context_dir, session_harvest.run_context_dir),
       injected_topic_ids_json = CASE WHEN excluded.injected_topic_ids_json <> '[]' THEN excluded.injected_topic_ids_json ELSE session_harvest.injected_topic_ids_json END,
       forensic_session_id = COALESCE(excluded.forensic_session_id, session_harvest.forensic_session_id),
       forensic_brief_json = COALESCE(excluded.forensic_brief_json, session_harvest.forensic_brief_json),
       review_session_id = COALESCE(excluded.review_session_id, session_harvest.review_session_id),
       review_verdict = COALESCE(excluded.review_verdict, session_harvest.review_verdict),
       review_findings_json = CASE WHEN excluded.review_findings_json <> '[]' THEN excluded.review_findings_json ELSE session_harvest.review_findings_json END,
       rework_commits_count = MAX(excluded.rework_commits_count, session_harvest.rework_commits_count),
       commands_ran_json = excluded.commands_ran_json,
       detours_json = excluded.detours_json,
       commit_shas_json = excluded.commit_shas_json,
       final_changed_files_json = excluded.final_changed_files_json,
       post_runmark_json = excluded.post_runmark_json,
       harvest_source = excluded.harvest_source,
       distilled_digest = excluded.distilled_digest,
       external_updated_at = excluded.external_updated_at,
       updated_at = excluded.updated_at`,
  ).run(
    session.sessionId,
    session.itemId,
    session.projectKey,
    session.runContextDir,
    JSON.stringify(topicIds),
    submission.forensicSessionId ?? null,
    forensicBrief ? JSON.stringify(forensicBrief) : null,
    submission.reviewSessionId ?? null,
    reviewVerdict,
    JSON.stringify(reviewFindings),
    reworkCommitsCount,
    JSON.stringify(commandsRan),
    JSON.stringify(detours),
    JSON.stringify(wsDiff.commitShas),
    JSON.stringify(wsDiff.allChangedFiles),
    JSON.stringify(wsDiff.postRunmark),
    humanOutcome,
    harvestSource,
    distilledDigest,
    existing?.distilledDigest === distilledDigest ? existing.distilledAt : null,
    submission.externalUpdatedAt ?? session.externalUpdatedAt ?? now,
    now,
    now,
  );

  const canClearArchiveBlocked = wsDiff.sessionDirtyFiles.length === 0 ? 1 : 0;
  db.prepare(
    `UPDATE agent_session
        SET changed_files_json = ?,
            harvested_updated_at = COALESCE(external_updated_at, ?),
            archive_blocked = CASE WHEN ? = 1 THEN 0 ELSE archive_blocked END,
            updated_at = ?
      WHERE session_id = ?`,
  ).run(
    JSON.stringify(wsDiff.allChangedFiles),
    now,
    canClearArchiveBlocked,
    now,
    session.sessionId,
  );

  if (submission.childSessionIds?.length) {
    const placeholders = submission.childSessionIds.map(() => '?').join(',');
    db.prepare(
      `UPDATE agent_session
          SET harvested_updated_at = COALESCE(external_updated_at, ?),
              archive_blocked = CASE WHEN ? = 1 THEN 0 ELSE archive_blocked END,
              updated_at = ?
        WHERE session_id IN (${placeholders})`,
    ).run(now, canClearArchiveBlocked, now, ...submission.childSessionIds);
  }

  const digestChanged = !existing || existing.distilledDigest !== distilledDigest;
  if (session.settled && digestChanged && options.triggerEvolution !== false) {
    try {
      await evaluateSessionRules(db, session.sessionId, { runId: options.runId });
    } catch {
      // deferred to next background patrol if LLM offline
    }
    if (
      session.itemId &&
      (wsDiff.allChangedFiles.length > 0 || reviewVerdict === 'block')
    ) {
      try {
        await distillBugRootCause(db, session.itemId, {
          triggerSource: 'worker',
          runId: options.runId,
        });
      } catch {
        // ignore offline LLM
      }
    }
    db.prepare(
      'UPDATE session_harvest SET distilled_at = ?, updated_at = ? WHERE session_id = ?',
    ).run(nowIso(), nowIso(), session.sessionId);
  }

  return getSessionHarvest(db, session.sessionId)!;
}

export async function updateSessionHumanOutcome(
  db: Db,
  sessionId: string,
  outcome: HumanOutcome,
  options: { reason?: string; reevaluateRules?: boolean } = {},
): Promise<SessionHarvest> {
  if (!(HUMAN_OUTCOMES as readonly string[]).includes(outcome)) {
    throw new ValidationError(`Invalid humanOutcome: ${outcome}`);
  }
  const harvest = getSessionHarvest(db, sessionId);
  if (!harvest) throw new NotFoundError(`Session harvest for ${sessionId} not found`);
  const now = nowIso();
  db.prepare(
    'UPDATE session_harvest SET human_outcome = ?, updated_at = ? WHERE session_id = ?',
  ).run(outcome, now, sessionId);

  if (outcome === 'rolled_back') {
    const reason = options.reason?.trim() || 'User rolled back session edits';
    recordImplicitNegativeSample(db, {
      module: 'agent_execution',
      projectKey: harvest.projectKey,
      sourceKind: 'session_rollback',
      sourceRef: `rollback:${sessionId}`,
      targetKind: harvest.itemId ? 'item' : 'agent_session',
      targetId: harvest.itemId ?? sessionId,
      aiWrongAction: `Session ${sessionId} modified ${harvest.finalChangedFiles.slice(0, 4).join(', ') || 'workspace'}`,
      humanRightAction: `Rolled back: ${reason}`,
      signalDigest: harvest.commitShas.join(',') || sessionId,
      counterExample: `Session ${sessionId} rolled back on ${harvest.itemId ?? 'unbound task'}: ${reason}`,
    });
  }

  if (options.reevaluateRules !== false && (outcome === 'rolled_back' || outcome === 'reworked')) {
    try {
      await evaluateSessionRules(db, sessionId, { forceReevaluate: true });
    } catch {
      // ignore offline LLM
    }
  }

  return getSessionHarvest(db, sessionId)!;
}
