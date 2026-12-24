/**
 * Item link mutations & 4-tier anti-hallucination verification engine (`item_verification`).
 *
 * Anti-Hallucination Invariants:
 * 1. `host_attested` / `hook_attested` records MUST match a human-configured `TrustedCommandSpec`
 *    on `project.trusted_commands_json` AND execute in the exact expected checkout `cwd`.
 * 2. Self-reported AI verification without host/hook attestation is stored strictly as `'unattested'`.
 * 3. Any post-test edit (`code_fingerprint` drift) immediately downgrades `result = 'passed'`
 *    rows to `result = 'stale', invalidated_reason = 'superseded_by_edit'`.
 */

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { withTx, type Db } from '../db/index.js';
import { addAttribution } from './attribution.js';
import {
  ConflictError,
  IdempotencyMismatchError,
  NotFoundError,
  ValidationError,
} from './errors.js';
import {
  resolveGitBranch,
  storeCommitEvidence,
  validateRef,
  validateSha,
} from './gitHistory.js';
import { graphItemDetail } from './graph.js';
import { nowIso } from './ids.js';
import {
  removeItemRelation,
  saveItemRelation,
  setBugOrigin,
} from './itemRelations.js';
import {
  addBranchLink,
  addProjectLink,
  getItem,
  linkEvidence,
  reindexItem,
  setDelivery,
} from './items.js';
import { redactText } from './projectKey.js';
import {
  formatTrustedCommandLine,
  getProjectTrustedCommands,
  listCheckouts,
  requireProject,
  syncFastProjectCache,
} from './projects.js';
import { recordMetricEvent } from './metrics.js';
import { confirmRootCause, createRootCause } from './rules.js';
import type {
  Actor,
  AttestationTier,
  BugOriginKind,
  EvidenceLevel,
  ItemDetail,
  ItemRelationKind,
  ItemVerificationCheck,
  TrustedCommandSpec,
  VerificationResult,
} from './types.js';
import { captureWorkspaceRunmark } from './workspaceRunmark.js';

export interface LinkAction {
  action: string;
  projectKey?: string;
  branchName?: string;
  commitSha?: string;
  sourceId?: number;
  note?: string | null;
  role?: string;
  id?: number;
  candidateItemId?: string;
  targetItemId?: string;
  relationKind?: ItemRelationKind;
  blocking?: boolean;
  bugOriginKind?: BugOriginKind;
  level?: EvidenceLevel;
  basis?: string;
  counterEvidence?: string;
  missingEvidence?: string;
  category?: string;
  mechanism?: string;
  scope?: string;
  avoidance?: string;
  verification?: string;
  state?: 'draft' | 'confirmed';
  delivery?: { text: string; done: boolean }[];
  checkoutId?: number;
  checkName?: string;
  environment?: string;
  round?: string;
  result?: VerificationResult;
  attestationTier?: AttestationTier;
  evidence?: string;
  checkedAt?: string;
}

export function idempotentMutation<T>(
  db: Db,
  scope: string,
  key: string,
  payload: unknown,
  mutate: () => T,
): T {
  if (!key || key.length > 200) {
    throw new ValidationError('Valid idempotency key (1-200 chars) is required');
  }
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return withTx(db, () => {
    const old = db
      .prepare<{ request_hash: string; response_json: string }>(
        'SELECT request_hash, response_json FROM idempotency WHERE scope = ? AND key = ?',
      )
      .get(scope, key);
    if (old) {
      if (old.request_hash !== hash) {
        throw new IdempotencyMismatchError(
          'Idempotency key was already used with different request parameters',
        );
      }
      const response = JSON.parse(old.response_json) as T;
      if (scope === 'item.apply') {
        const itemId = (response as { item?: { id?: unknown } }).item?.id;
        if (
          typeof itemId === 'string' &&
          db.prepare('SELECT 1 FROM deleted_item WHERE item_id = ?').get(itemId)
        ) {
          throw new ValidationError(
            `Item ${itemId} from original request was deleted; use a fresh idempotency key`,
          );
        }
      }
      return response;
    }
    const response = mutate();
    db.prepare(
      'INSERT INTO idempotency (scope, key, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(scope, key, hash, JSON.stringify(response), nowIso());
    return response;
  });
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError(`${label} cannot be empty`);
  }
  return value.trim();
}

function owned(
  db: Db,
  table: 'item_branch' | 'root_cause' | 'attribution',
  id: number | undefined,
  itemId: string,
): Record<string, unknown> {
  const column = table === 'item_branch' ? 'item_id' : 'bug_item_id';
  const row = db
    .prepare<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id = ? AND ${column} = ?`)
    .get(id ?? -1, itemId);
  if (!row) throw new NotFoundError('Target record not found on this item');
  return row;
}

function protectActiveRules(db: Db, bugId: string): void {
  const rule = db
    .prepare<{ id: number }>(
      `SELECT r.id FROM rule r, json_each(r.source_bugs) b WHERE r.status = 'active' AND b.value = ? LIMIT 1`,
    )
    .get(bugId);
  if (rule) {
    throw new ValidationError(
      `Root cause backs active rule #${rule.id}; retire the rule before modifying or removing`,
    );
  }
}

export interface AttestedVerificationInput {
  itemId: string;
  projectKey: string;
  attestationTier: 'host_attested' | 'hook_attested';
  executedCommand: { executable: string; args: string[] } | string;
  executedCwd: string;
  exitCode: number;
  outputExcerpt: string;
  environment?: string;
  round?: string;
  actor?: Actor;
}

function normalizeCmdTokens(cmd: { executable: string; args: string[] } | string): string[] {
  if (typeof cmd === 'string') {
    return cmd
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }
  return [cmd.executable.trim(), ...cmd.args.map((a) => a.trim())].filter(Boolean);
}

export function matchTrustedCommandAndCwd(
  db: Db,
  projectKey: string,
  executedCommand: { executable: string; args: string[] } | string,
  executedCwd: string,
  extraAllowedRoots: readonly string[] = [],
): { matched: TrustedCommandSpec; checkoutRoot: string } | null {
  const project = requireProject(db, projectKey);
  const specs = getProjectTrustedCommands(db, project.projectKey);
  if (specs.length === 0) return null;

  const checkouts = listCheckouts(db, project.id)
    .filter((c) => !c.deviceId)
    .map((c) => resolve(c.path));
  const managedWorktrees = db
    .prepare<{ worktree_path: string }>(
      'SELECT worktree_path FROM managed_worktree WHERE project_key = ?',
    )
    .all(project.projectKey)
    .map((r) => resolve(r.worktree_path));

  const roots = [...new Set([...checkouts, ...managedWorktrees, ...extraAllowedRoots.map((r) => resolve(r))])];
  const actualCwd = resolve(executedCwd);
  const tokens = normalizeCmdTokens(executedCommand);
  if (tokens.length === 0) return null;

  for (const spec of specs) {
    const specTokens = [spec.executable, ...spec.args];
    const cmdMatches =
      tokens.length === specTokens.length &&
      tokens.every((tok, idx) => tok === specTokens[idx]);
    if (!cmdMatches) continue;

    for (const root of roots) {
      const expectedCwd = spec.cwdRel ? resolve(root, spec.cwdRel) : root;
      if (actualCwd === expectedCwd) {
        return { matched: spec, checkoutRoot: root };
      }
    }
  }
  return null;
}

/**
 * Record a cryptographically fingerprinted `host_attested` or `hook_attested` verification check.
 * Rejects promotion if `executedCommand` or `executedCwd` fails to match a human-configured
 * `TrustedCommandSpec` on the repository.
 */
export function recordAttestedVerification(
  db: Db,
  input: AttestedVerificationInput & { allowedCheckoutRoots?: readonly string[] },
): ItemVerificationCheck {
  const item = getItem(db, input.itemId);
  const match = matchTrustedCommandAndCwd(
    db,
    input.projectKey,
    input.executedCommand,
    input.executedCwd,
    input.allowedCheckoutRoots ?? [],
  );
  if (!match) {
    throw new ValidationError(
      `Command or working directory does not match any human-configured TrustedCommandSpec for ${input.projectKey}; refusing ${input.attestationTier} promotion`,
    );
  }

  const runmark = captureWorkspaceRunmark(match.checkoutRoot);
  const result: VerificationResult = input.exitCode === 0 ? 'passed' : 'failed';
  const checkName = match.matched.label || formatTrustedCommandLine(match.matched);
  const environment = redactText((input.environment ?? input.attestationTier).trim()).slice(0, 120);
  const round = redactText((input.round ?? '').trim()).slice(0, 120);
  const evidence = redactText(input.outputExcerpt.trim() || `exit=${input.exitCode}`).slice(0, 2000);
  const acceptanceDigest = createHash('sha256')
    .update((item.acceptance ?? '').trim())
    .digest('hex');
  const now = nowIso();
  const actor = input.actor ?? (input.attestationTier === 'host_attested' ? 'cli' : 'hook');

  db.prepare(
    `INSERT INTO item_verification (
       item_id, check_name, environment, round, result, attestation_tier,
       command_spec_json, exit_code, runmark_sha, code_fingerprint, invalidated_reason,
       evidence, checked_at, acceptance_digest, actor, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(item_id, check_name, environment, round) DO UPDATE SET
       result = excluded.result,
       attestation_tier = excluded.attestation_tier,
       command_spec_json = excluded.command_spec_json,
       exit_code = excluded.exit_code,
       runmark_sha = excluded.runmark_sha,
       code_fingerprint = excluded.code_fingerprint,
       invalidated_reason = NULL,
       evidence = excluded.evidence,
       checked_at = excluded.checked_at,
       acceptance_digest = excluded.acceptance_digest,
       actor = excluded.actor,
       updated_at = excluded.updated_at`,
  ).run(
    item.id,
    checkName,
    environment,
    round,
    result,
    input.attestationTier,
    JSON.stringify(match.matched),
    input.exitCode,
    runmark.headSha,
    runmark.codeFingerprint ?? null,
    evidence,
    now,
    acceptanceDigest,
    actor,
    now,
    now,
  );

  try {
    syncFastProjectCache(db, input.projectKey);
  } catch {
    // non-fatal fast cache refresh
  }

  const detail = graphItemDetail(db, item.id);
  return (detail.verificationChecks ?? []).find(
    (c) =>
      c.checkName === checkName &&
      c.environment === environment &&
      c.round === round,
  )!;
}

/**
 * Post-test edit invalidation: whenever source files are edited after a `passed` verification,
 * compare the current workspace `codeFingerprint` against stored `code_fingerprint` and downgrade
 * drifted checks to `result = 'stale', invalidated_reason = 'superseded_by_edit'`.
 */
export function invalidateStaleVerificationsOnEdit(
  db: Db,
  params: {
    itemId?: string;
    workspaceDir: string;
    projectKey?: string | null;
    currentCodeFingerprint?: string;
    forceInvalidate?: boolean;
  },
): number {
  const now = nowIso();
  let affectedItems: string[] = [];
  let changes = 0;

  if (params.forceInvalidate) {
    if (params.itemId) {
      affectedItems = db
        .prepare<{ item_id: string }>(
          `SELECT DISTINCT item_id
             FROM item_verification
            WHERE item_id = ?
              AND result = 'passed'
              AND attestation_tier IN ('hook_attested', 'host_attested')`,
        )
        .all(params.itemId)
        .map((r) => r.item_id);
      const res = db
        .prepare(
          `UPDATE item_verification
              SET result = 'stale',
                  invalidated_reason = 'superseded_by_edit',
                  updated_at = ?
            WHERE item_id = ?
              AND result = 'passed'
              AND attestation_tier IN ('hook_attested', 'host_attested')`,
        )
        .run(now, params.itemId);
      changes = res.changes;
    } else if (params.projectKey?.trim()) {
      const pk = params.projectKey.trim();
      affectedItems = db
        .prepare<{ item_id: string }>(
          `SELECT DISTINCT item_id
             FROM item_verification
            WHERE item_id IN (
                    SELECT ip.item_id
                      FROM item_project ip
                      JOIN project p ON p.id = ip.project_id
                     WHERE p.project_key = ?
                  )
              AND result = 'passed'
              AND attestation_tier IN ('hook_attested', 'host_attested')`,
        )
        .all(pk)
        .map((r) => r.item_id);
      const res = db
        .prepare(
          `UPDATE item_verification
              SET result = 'stale',
                  invalidated_reason = 'superseded_by_edit',
                  updated_at = ?
            WHERE item_id IN (
                    SELECT ip.item_id
                      FROM item_project ip
                      JOIN project p ON p.id = ip.project_id
                     WHERE p.project_key = ?
                  )
              AND result = 'passed'
              AND attestation_tier IN ('hook_attested', 'host_attested')`,
        )
        .run(now, pk);
      changes = res.changes;
    } else {
      affectedItems = db
        .prepare<{ item_id: string }>(
          `SELECT DISTINCT item_id
             FROM item_verification
            WHERE result = 'passed'
              AND attestation_tier IN ('hook_attested', 'host_attested')`,
        )
        .all()
        .map((r) => r.item_id);
      const res = db
        .prepare(
          `UPDATE item_verification
              SET result = 'stale',
                  invalidated_reason = 'superseded_by_edit',
                  updated_at = ?
            WHERE result = 'passed'
              AND attestation_tier IN ('hook_attested', 'host_attested')`,
        )
        .run(now);
      changes = res.changes;
    }
  } else {
    const currentFp =
      params.currentCodeFingerprint ??
      captureWorkspaceRunmark(params.workspaceDir).codeFingerprint ??
      '';

    if (params.itemId) {
      affectedItems = db
        .prepare<{ item_id: string }>(
          `SELECT DISTINCT item_id
             FROM item_verification
            WHERE item_id = ?
              AND result = 'passed'
              AND code_fingerprint IS NOT NULL
              AND code_fingerprint <> ?`,
        )
        .all(params.itemId, currentFp)
        .map((r) => r.item_id);
      const res = db
        .prepare(
          `UPDATE item_verification
              SET result = 'stale',
                  invalidated_reason = 'superseded_by_edit',
                  updated_at = ?
            WHERE item_id = ?
              AND result = 'passed'
              AND code_fingerprint IS NOT NULL
              AND code_fingerprint <> ?`,
        )
        .run(now, params.itemId, currentFp);
      changes = res.changes;
    } else if (params.projectKey?.trim()) {
      const pk = params.projectKey.trim();
      affectedItems = db
        .prepare<{ item_id: string }>(
          `SELECT DISTINCT item_id
             FROM item_verification
            WHERE item_id IN (
                    SELECT ip.item_id
                      FROM item_project ip
                      JOIN project p ON p.id = ip.project_id
                     WHERE p.project_key = ?
                  )
              AND result = 'passed'
              AND code_fingerprint IS NOT NULL
              AND code_fingerprint <> ?`,
        )
        .all(pk, currentFp)
        .map((r) => r.item_id);
      const res = db
        .prepare(
          `UPDATE item_verification
              SET result = 'stale',
                  invalidated_reason = 'superseded_by_edit',
                  updated_at = ?
            WHERE item_id IN (
                    SELECT ip.item_id
                      FROM item_project ip
                      JOIN project p ON p.id = ip.project_id
                     WHERE p.project_key = ?
                  )
              AND result = 'passed'
              AND code_fingerprint IS NOT NULL
              AND code_fingerprint <> ?`,
        )
        .run(now, pk, currentFp);
      changes = res.changes;
    } else {
      affectedItems = db
        .prepare<{ item_id: string }>(
          `SELECT DISTINCT item_id
             FROM item_verification
            WHERE result = 'passed'
              AND code_fingerprint IS NOT NULL
              AND code_fingerprint <> ?`,
        )
        .all(currentFp)
        .map((r) => r.item_id);
      const res = db
        .prepare(
          `UPDATE item_verification
              SET result = 'stale',
                  invalidated_reason = 'superseded_by_edit',
                  updated_at = ?
            WHERE result = 'passed'
              AND code_fingerprint IS NOT NULL
              AND code_fingerprint <> ?`,
        )
        .run(now, currentFp);
      changes = res.changes;
    }
  }

  if (changes > 0) {
    const projectKeys = new Set<string>();
    if (affectedItems.length > 0) {
      try {
        const placeholders = affectedItems.map(() => '?').join(',');
        const rows = db
          .prepare<{ project_key: string }>(
            `SELECT DISTINCT p.project_key
               FROM item_project ip
               JOIN project p ON p.id = ip.project_id
              WHERE ip.item_id IN (${placeholders})`,
          )
          .all(...affectedItems);
        for (const r of rows) projectKeys.add(r.project_key);
      } catch {
        // ignore minimal DB fixtures
      }
    }

    // Resolve the single project where the edit actually occurred so multi-repo items never
    // double-count global `stale_intercept` metrics.
    let editedProjectKey: string | null = params.projectKey?.trim() || null;
    if (!editedProjectKey && params.workspaceDir) {
      const normWs = resolve(params.workspaceDir);
      try {
        const coRow = db
          .prepare<{ project_key: string }>(
            `SELECT p.project_key
               FROM checkout c
               JOIN project p ON p.id = c.project_id
              WHERE c.path = ?
              LIMIT 1`,
          )
          .get(normWs);
        if (coRow?.project_key) {
          editedProjectKey = coRow.project_key;
        } else {
          const wtRow = db
            .prepare<{ project_key: string }>(
              'SELECT project_key FROM managed_worktree WHERE worktree_path = ? LIMIT 1',
            )
            .get(normWs);
          if (wtRow?.project_key) editedProjectKey = wtRow.project_key;
        }
      } catch {
        // ignore minimal DB fixtures
      }
    }
    if (!editedProjectKey && projectKeys.size === 1) {
      editedProjectKey = [...projectKeys][0] ?? null;
    }

    recordMetricEvent(db, {
      kind: 'stale_intercept',
      projectKey: editedProjectKey,
      valueInt: changes,
      meta: {
        itemIds: affectedItems.slice(0, 10),
        ...(projectKeys.size > 0 ? { projectKeys: [...projectKeys] } : {}),
      },
      createdAt: now,
    });

    for (const pk of projectKeys) {
      try {
        syncFastProjectCache(db, pk);
      } catch {
        // non-fatal fast cache refresh
      }
    }
  }

  return changes;
}

export function changeItemLinks(
  db: Db,
  itemId: string,
  input: LinkAction,
  expectVersion: number | undefined,
  key: string,
  options: { actor?: Actor; source?: string } = {},
): ItemDetail {
  const actor = options.actor ?? 'human';
  const source = options.source ?? 'cli:item.link';

  return idempotentMutation(
    db,
    `item.links:${itemId}`,
    key,
    { input, ...(expectVersion !== undefined ? { expectVersion } : {}), actor, source },
    () => {
      const item = getItem(db, itemId);
      if (expectVersion !== undefined && expectVersion !== item.version) {
        throw new ConflictError(
          `Item ${item.id} was updated concurrently (current version ${item.version})`,
          item.version,
          ['links'],
        );
      }

      let auditOld: string | null = null;
      switch (input.action) {
        case 'delivery.set':
          if (
            !Array.isArray(input.delivery) ||
            input.delivery.some(
              (e) => typeof e?.text !== 'string' || !e.text.trim() || typeof e.done !== 'boolean',
            )
          ) {
            throw new ValidationError('Delivery entries require non-empty text and boolean done flag');
          }
          setDelivery(db, item.id, text(input.projectKey, 'projectKey'), input.delivery);
          break;

        case 'project.add':
          addProjectLink(db, item.id, {
            projectKey: text(input.projectKey, 'projectKey'),
            ...(input.note === undefined || input.note === null ? {} : { note: input.note }),
          });
          break;

        case 'project.remove': {
          const p = requireProject(db, text(input.projectKey, 'projectKey'));
          const hasDelivery = db
            .prepare(
              "SELECT 1 FROM item_project WHERE item_id = ? AND project_id = ? AND delivery <> '[]'",
            )
            .get(item.id, p.id);
          if (hasDelivery) {
            throw new ValidationError(
              'Project still has delivery checklist items; clear delivery entries before unlinking',
            );
          }
          const hasLinks = db
            .prepare(
              `SELECT 1 FROM item_branch WHERE item_id = ? AND project_id = ?
               UNION
               SELECT 1 FROM item_evidence e JOIN source s ON s.id = e.source_id
                WHERE e.item_id = ? AND s.project_id = ?`,
            )
            .get(item.id, p.id, item.id, p.id);
          if (hasLinks) {
            throw new ValidationError(
              'Project still has linked branches or evidence; remove those links first',
            );
          }
          db.prepare('DELETE FROM item_project WHERE item_id = ? AND project_id = ?').run(
            item.id,
            p.id,
          );
          auditOld = p.projectKey;
          break;
        }

        case 'branch.add': {
          const projectKey = text(input.projectKey, 'projectKey');
          const branchName = validateRef(text(input.branchName, 'branchName'));
          const resolved = resolveGitBranch(db, projectKey, branchName, input.checkoutId);
          const sha = input.commitSha ? validateSha(input.commitSha) : resolved.sha;
          const evidence = storeCommitEvidence(db, projectKey, sha, resolved.checkoutId);
          addProjectLink(db, item.id, { projectKey });
          addBranchLink(db, item.id, {
            projectKey,
            branchName,
            commitSha: sha,
            checkoutId: resolved.checkoutId,
          });
          linkEvidence(db, item.id, {
            sourceId: evidence.sourceId,
            role: 'implementation',
            note: `Linked branch ${branchName}`,
          });
          break;
        }

        case 'branch.remove': {
          const row = owned(db, 'item_branch', input.id, item.id);
          db.prepare('DELETE FROM item_branch WHERE id = ?').run(input.id);
          auditOld = String(row.branch_name);
          break;
        }

        case 'commit.add': {
          const projectKey = text(input.projectKey, 'projectKey');
          const evidence = storeCommitEvidence(db, projectKey, text(input.commitSha, 'commitSha'));
          addProjectLink(db, item.id, { projectKey });
          linkEvidence(db, item.id, {
            sourceId: evidence.sourceId,
            role: 'implementation',
            note: `${actor === 'human' ? 'Human' : 'AI'} linked commit`,
          });
          break;
        }

        case 'evidence.add': {
          const src = db
            .prepare<{ project_id: number | null }>('SELECT project_id FROM source WHERE id = ?')
            .get(input.sourceId ?? -1);
          if (!src) throw new NotFoundError('Source not found');
          if (src.project_id !== null) {
            const p = db
              .prepare<{ project_key: string }>('SELECT project_key FROM project WHERE id = ?')
              .get(src.project_id);
            if (p) addProjectLink(db, item.id, { projectKey: p.project_key });
          }
          linkEvidence(db, item.id, {
            sourceId: input.sourceId!,
            role: input.role ?? 'context',
            ...(input.note ? { note: input.note } : {}),
          });
          break;
        }

        case 'evidence.remove': {
          const removed = db
            .prepare<{ source_id: number; path: string | null }>(
              `SELECT e.source_id, s.path FROM item_evidence e JOIN source s ON s.id = e.source_id
                WHERE e.item_id = ? AND e.source_id = ?`,
            )
            .get(item.id, input.sourceId ?? -1);
          db.prepare('DELETE FROM item_evidence WHERE item_id = ? AND source_id = ?').run(
            item.id,
            input.sourceId ?? -1,
          );
          auditOld = removed
            ? `#${removed.source_id}${removed.path ? ` ${removed.path}` : ''}`
            : null;
          break;
        }

        case 'verification.set': {
          const checkName = redactText(text(input.checkName, 'checkName'));
          if (checkName.length > 200) {
            throw new ValidationError('checkName cannot exceed 200 characters');
          }
          if (
            input.result !== 'passed' &&
            input.result !== 'failed' &&
            input.result !== 'not_tested'
          ) {
            throw new ValidationError('verification result must be passed / failed / not_tested');
          }
          const evidence = input.evidence?.trim() ? redactText(input.evidence.trim()) : null;
          if (evidence && evidence.length > 2000) {
            throw new ValidationError('evidence cannot exceed 2000 characters');
          }
          if (input.result !== 'not_tested' && !evidence) {
            throw new ValidationError('passed or failed verification requires non-empty evidence');
          }
          if (input.checkedAt && !Number.isFinite(Date.parse(input.checkedAt))) {
            throw new ValidationError('Invalid checkedAt timestamp');
          }
          // Self-reported verification via `verification.set` can never spoof `host_attested`/`hook_attested`
          const tier: AttestationTier = actor === 'human' ? 'human' : 'unattested';
          const at = nowIso();
          const acceptanceDigest = createHash('sha256')
            .update((item.acceptance ?? '').trim())
            .digest('hex');
          const environment = redactText((input.environment ?? '').trim());
          const round = redactText((input.round ?? '').trim());
          if (environment.length > 120) {
            throw new ValidationError('environment cannot exceed 120 characters');
          }
          if (round.length > 120) {
            throw new ValidationError('round cannot exceed 120 characters');
          }
          const previous = db
            .prepare<{ result: string; evidence: string | null }>(
              `SELECT result, evidence FROM item_verification
                WHERE item_id = ? AND check_name = ? AND environment = ? AND round = ?`,
            )
            .get(item.id, checkName, environment, round);

          db.prepare(
            `INSERT INTO item_verification (
               item_id, check_name, environment, round, result, attestation_tier,
               evidence, checked_at, acceptance_digest, actor, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(item_id, check_name, environment, round) DO UPDATE SET
               result = excluded.result,
               attestation_tier = excluded.attestation_tier,
               invalidated_reason = NULL,
               evidence = excluded.evidence,
               checked_at = excluded.checked_at,
               acceptance_digest = excluded.acceptance_digest,
               actor = excluded.actor,
               updated_at = excluded.updated_at`,
          ).run(
            item.id,
            checkName,
            environment,
            round,
            input.result,
            tier,
            evidence,
            input.checkedAt ?? (input.result === 'not_tested' ? null : at),
            acceptanceDigest,
            actor,
            at,
            at,
          );
          auditOld = previous
            ? `${previous.result}${previous.evidence ? `: ${previous.evidence}` : ''}`
            : null;
          break;
        }

        case 'verification.remove': {
          const checkName = text(input.checkName, 'checkName');
          const environment = redactText((input.environment ?? '').trim());
          const round = redactText((input.round ?? '').trim());
          const previous = db
            .prepare<{ result: string; evidence: string | null }>(
              `SELECT result, evidence FROM item_verification
                WHERE item_id = ? AND check_name = ? AND environment = ? AND round = ?`,
            )
            .get(item.id, checkName, environment, round);
          if (!previous) throw new NotFoundError('Verification check not found');
          db.prepare(
            `DELETE FROM item_verification
              WHERE item_id = ? AND check_name = ? AND environment = ? AND round = ?`,
          ).run(item.id, checkName, environment, round);
          auditOld = `${previous.result}${previous.evidence ? `: ${previous.evidence}` : ''}`;
          break;
        }

        case 'attribution.save': {
          if (item.kind !== 'bug') {
            throw new ValidationError('Only bug items may record attributions');
          }
          const basis = text(input.basis, 'basis');
          const level = input.level ?? 'candidate';
          if (!['candidate', 'supported', 'confirmed'].includes(level)) {
            throw new ValidationError('Invalid attribution level');
          }
          const candidateId = input.candidateItemId
            ? getItem(db, input.candidateItemId).id
            : undefined;
          let sourceId: number | undefined;
          if (input.commitSha) {
            const p = text(input.projectKey, 'projectKey');
            sourceId = storeCommitEvidence(db, p, input.commitSha).sourceId;
            addProjectLink(db, item.id, { projectKey: p });
          }
          if (level !== 'candidate' && !sourceId) {
            throw new ValidationError('supported or confirmed attribution requires a commit SHA');
          }
          if (candidateId === item.id) {
            throw new ValidationError('Bug item cannot attribute itself');
          }
          if (!candidateId && !sourceId) {
            throw new ValidationError('Provide candidateItemId or commitSha');
          }
          if (input.id) {
            const old = owned(db, 'attribution', input.id, item.id);
            if (
              old.level === 'confirmed' &&
              (level !== 'confirmed' ||
                old.candidate_item_id !== (candidateId ?? null) ||
                old.source_id !== (sourceId ?? null)) &&
              db
                .prepare("SELECT 1 FROM root_cause WHERE bug_item_id = ? AND state = 'confirmed'")
                .get(item.id)
            ) {
              throw new ValidationError(
                'Demote confirmed root cause to draft before modifying confirmed attribution',
              );
            }
            db.prepare(
              `UPDATE attribution
                  SET candidate_item_id = ?, candidate_commit_sha = ?, source_id = ?,
                      level = ?, basis = ?, counter_evidence = ?, missing_evidence = ?, observed_at = ?
                WHERE id = ?`,
            ).run(
              candidateId ?? null,
              input.commitSha ?? null,
              sourceId ?? null,
              level,
              basis,
              input.counterEvidence ?? null,
              input.missingEvidence ?? null,
              nowIso(),
              input.id,
            );
          } else {
            const duplicate = db
              .prepare(
                `SELECT id FROM attribution
                  WHERE bug_item_id = ? AND candidate_item_id IS ? AND source_id IS ? AND basis = ?`,
              )
              .get(item.id, candidateId ?? null, sourceId ?? null, basis);
            if (!duplicate) {
              addAttribution(db, item.id, {
                candidateItemId: candidateId,
                candidateCommitSha: input.commitSha,
                sourceId,
                level,
                basis,
                counterEvidence: input.counterEvidence,
                missingEvidence: input.missingEvidence,
              });
            }
          }
          break;
        }

        case 'attribution.remove': {
          const row = owned(db, 'attribution', input.id, item.id);
          if (
            row.level === 'confirmed' &&
            db
              .prepare("SELECT 1 FROM root_cause WHERE bug_item_id = ? AND state = 'confirmed'")
              .get(item.id)
          ) {
            throw new ValidationError(
              'Demote confirmed root cause to draft before removing confirmed attribution',
            );
          }
          db.prepare('DELETE FROM attribution WHERE id = ?').run(input.id);
          auditOld = String(row.basis);
          break;
        }

        case 'rootCause.save': {
          if (item.kind !== 'bug') {
            throw new ValidationError('Only bug items may record root causes');
          }
          const mechanism = text(input.mechanism, 'mechanism');
          const category = text(input.category, 'category');
          if (input.state !== undefined && input.state !== 'draft' && input.state !== 'confirmed') {
            throw new ValidationError('Invalid root cause state');
          }
          if (input.state === 'confirmed') text(input.verification, 'verification');
          if (input.id) {
            owned(db, 'root_cause', input.id, item.id);
            protectActiveRules(db, item.id);
            db.prepare(
              `UPDATE root_cause
                  SET category = ?, mechanism = ?, scope = ?, avoidance = ?, verification = ?,
                      state = 'draft', updated_at = ?
                WHERE id = ?`,
            ).run(
              category,
              mechanism,
              input.scope ?? null,
              input.avoidance ?? null,
              input.verification ?? null,
              nowIso(),
              input.id,
            );
            if (input.state === 'confirmed') confirmRootCause(db, input.id);
          } else {
            createRootCause(db, {
              bugItemId: item.id,
              category,
              mechanism,
              scope: input.scope,
              avoidance: input.avoidance,
              verification: input.verification,
              state: input.state ?? 'draft',
            });
          }
          break;
        }

        case 'rootCause.remove': {
          const row = owned(db, 'root_cause', input.id, item.id);
          protectActiveRules(db, item.id);
          db.prepare('DELETE FROM root_cause WHERE id = ?').run(input.id);
          auditOld = String(row.mechanism);
          break;
        }

        case 'relation.add': {
          saveItemRelation(db, {
            sourceItemId: item.id,
            targetItemId: text(input.targetItemId, 'targetItemId'),
            kind: (input.relationKind ?? 'related_to') as ItemRelationKind,
            blocking: input.blocking,
            basis: text(input.basis, 'basis'),
          });
          break;
        }

        case 'relation.remove': {
          removeItemRelation(db, Number(input.id ?? -1));
          break;
        }

        case 'bugOrigin.set': {
          setBugOrigin(db, item.id, {
            kind: text(input.bugOriginKind, 'bugOriginKind') as BugOriginKind,
            note: input.note ?? null,
          });
          break;
        }

        default:
          throw new ValidationError(`Unknown link action: ${input.action}`);
      }

      const now = nowIso();
      reindexItem(db, item.id);
      db.prepare('UPDATE item SET version = version + 1, updated_at = ? WHERE id = ?').run(
        now,
        item.id,
      );
      db.prepare(
        `INSERT INTO item_revision (item_id, version, actor, source, field, old_value, new_value, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        item.id,
        item.version + 1,
        actor,
        source,
        input.action,
        auditOld,
        JSON.stringify(input),
        now,
      );
      return graphItemDetail(db, item.id);
    },
  );
}
