import { withTx, type Db } from '../db/index.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import type { Attribution, EvidenceLevel } from './types.js';

interface AttributionRow {
  id: number;
  bug_item_id: string;
  candidate_item_id: string | null;
  candidate_commit_sha: string | null;
  level: EvidenceLevel;
  basis: string;
  counter_evidence: string | null;
  missing_evidence: string | null;
  source_id: number | null;
  observed_at: string;
}

function toAttribution(row: AttributionRow): Attribution {
  return {
    id: row.id,
    candidateItemId: row.candidate_item_id,
    candidateCommitSha: row.candidate_commit_sha,
    level: row.level,
    basis: row.basis,
    counterEvidence: row.counter_evidence,
    missingEvidence: row.missing_evidence,
    observedAt: row.observed_at,
  };
}

function resolveItemId(db: Db, idOrPrefix: string): string {
  const row = db
    .prepare<{ id: string; kind: string }>(
      'SELECT id, kind FROM item WHERE upper(id) = ? OR upper(id) LIKE ? ORDER BY id LIMIT 1',
    )
    .get(idOrPrefix.toUpperCase(), `${idOrPrefix.toUpperCase()}%`);
  if (!row) throw new NotFoundError(`Item ${idOrPrefix} not found`);
  return row.id;
}

function requireAttribution(db: Db, id: number): AttributionRow {
  const row = db.prepare<AttributionRow>('SELECT * FROM attribution WHERE id = ?').get(id);
  if (!row) throw new NotFoundError(`Attribution #${id} not found`);
  return row;
}

export function listAttributions(db: Db, bugItemId: string): Attribution[] {
  const id = resolveItemId(db, bugItemId);
  const rows = db
    .prepare<AttributionRow>('SELECT * FROM attribution WHERE bug_item_id = ? ORDER BY id DESC')
    .all(id);
  return rows.map(toAttribution);
}

export interface AddAttributionInput {
  candidateItemId?: string;
  candidateCommitSha?: string;
  level?: EvidenceLevel;
  basis: string;
  counterEvidence?: string;
  missingEvidence?: string;
  sourceId?: number;
}

export function addAttribution(db: Db, bugItemId: string, input: AddAttributionInput): Attribution {
  const id = resolveItemId(db, bugItemId);
  const itemRow = db.prepare<{ kind: string }>('SELECT kind FROM item WHERE id = ?').get(id);
  if (itemRow?.kind !== 'bug') {
    throw new ValidationError('Attribution may only be attached to bug items');
  }
  const basis = input.basis.trim();
  if (!basis) throw new ValidationError('Attribution requires a non-empty basis');
  if (!input.candidateItemId && !input.candidateCommitSha) {
    throw new ValidationError('Attribution requires candidateItemId or candidateCommitSha');
  }
  const level: EvidenceLevel = input.level ?? 'candidate';
  if (!['candidate', 'supported', 'confirmed'].includes(level)) {
    throw new ValidationError('Invalid attribution level');
  }
  if (level === 'confirmed' && !input.candidateCommitSha && input.sourceId === undefined) {
    throw new ValidationError('Confirmed attribution requires a verifiable commit SHA or source record');
  }

  const candidateItemId = input.candidateItemId ? resolveItemId(db, input.candidateItemId) : null;
  if (candidateItemId === id) {
    throw new ValidationError('Bug item cannot attribute itself');
  }

  const info = db
    .prepare(
      `INSERT INTO attribution (
         bug_item_id, candidate_item_id, candidate_commit_sha, level, basis,
         counter_evidence, missing_evidence, source_id, observed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      candidateItemId,
      input.candidateCommitSha ?? null,
      level,
      basis,
      input.counterEvidence ?? null,
      input.missingEvidence ?? null,
      input.sourceId ?? null,
      nowIso(),
    );
  return toAttribution(requireAttribution(db, Number(info.lastInsertRowid)));
}

const LEVEL_ORDER: Record<EvidenceLevel, number> = {
  candidate: 0,
  supported: 1,
  confirmed: 2,
};

export function promoteAttribution(
  db: Db,
  attributionId: number,
  level: Exclude<EvidenceLevel, 'candidate'>,
  options: { basis?: string } = {},
): Attribution {
  return withTx(db, () => {
    const row = requireAttribution(db, attributionId);
    if (LEVEL_ORDER[level] <= LEVEL_ORDER[row.level]) {
      throw new ValidationError(`Attribution #${row.id} is already ${row.level}; cannot promote to ${level}`);
    }
    if (LEVEL_ORDER[level] - LEVEL_ORDER[row.level] > 1) {
      throw new ValidationError('Attribution levels must be promoted step-by-step (candidate -> supported -> confirmed)');
    }
    const basis = (options.basis ?? row.basis).trim();
    if (!basis) throw new ValidationError('Promoting attribution requires a non-empty basis');
    if (level === 'confirmed' && !row.candidate_commit_sha && row.source_id === null) {
      throw new ValidationError('Promoting to confirmed requires a commit SHA or source record');
    }
    db.prepare('UPDATE attribution SET level = ?, basis = ?, observed_at = ? WHERE id = ?').run(
      level,
      basis,
      nowIso(),
      row.id,
    );
    return toAttribution(requireAttribution(db, row.id));
  });
}

export function annotateAttribution(
  db: Db,
  attributionId: number,
  patch: { counterEvidence?: string; missingEvidence?: string },
): Attribution {
  const row = requireAttribution(db, attributionId);
  db.prepare(
    'UPDATE attribution SET counter_evidence = ?, missing_evidence = ?, observed_at = ? WHERE id = ?',
  ).run(
    patch.counterEvidence ?? row.counter_evidence,
    patch.missingEvidence ?? row.missing_evidence,
    nowIso(),
    row.id,
  );
  return toAttribution(requireAttribution(db, row.id));
}
