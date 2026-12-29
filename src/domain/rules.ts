import { createHash } from 'node:crypto';

import { withTx, type Db } from '../db/index.js';
import { isNoiseCueGlob, sanitizeCueGlobs } from '../shared/ruleCueNoise.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import type {
  Actor,
  ArchAssertSpec,
  ArchCheckSpec,
  RootCause,
  RootCauseState,
  Rule,
  RuleCodeRef,
  RuleConfidence,
  RuleDimension,
  RulePropagation,
  RuleStatus,
} from './types.js';

export type RuleStatusFilter = RuleStatus | 'all';

interface RuleRow {
  id: number;
  project_key?: string | null;
  dimension?: RuleDimension | null;
  title: string;
  cue?: string | null;
  cue_globs_json?: string | null;
  code_refs_json?: string | null;
  check_spec_json?: string | null;
  mechanism: string;
  scope: string | null;
  action: string;
  confidence?: RuleConfidence | null;
  status: RuleStatus;
  superseded_by: number | null;
  source_bugs: string;
  evidence: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  injected_count?: number | null;
  helped_count?: number | null;
  hurt_count?: number | null;
  false_trigger_count?: number | null;
  in_scope_no_effect_count?: number | null;
  confounded_count?: number | null;
  last_injected_at?: string | null;
  last_helped_at?: string | null;
  negative_fingerprint?: string | null;
  retired_reason?: string | null;
  propagation?: RulePropagation | null;
  created_at: string;
  updated_at: string;
}

interface RootCauseRow {
  id: number;
  bug_item_id: string;
  category: string;
  mechanism: string;
  scope: string | null;
  avoidance: string | null;
  verification: string | null;
  state: RootCauseState;
  trajectory_digest?: string | null;
  created_at: string;
  updated_at: string;
}

function parseStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function parseCodeRefs(raw: string | null | undefined): RuleCodeRef[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is RuleCodeRef =>
        Boolean(
          entry &&
            typeof entry === 'object' &&
            typeof (entry as RuleCodeRef).path === 'string' &&
            typeof (entry as RuleCodeRef).line === 'number' &&
            typeof (entry as RuleCodeRef).fileDigest === 'string',
        ),
    );
  } catch {
    return [];
  }
}

export function validateArchCheckSpec(raw: unknown): ArchCheckSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('Architecture checkSpec must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  if (!id || !/^[A-Za-z0-9._:-]{1,80}$/.test(id)) {
    throw new ValidationError('checkSpec.id must be 1-80 alphanumeric/._:- characters');
  }
  if (!title) {
    throw new ValidationError('checkSpec.title cannot be empty');
  }
  const scopeGlobs = Array.isArray(obj.scopeGlobs)
    ? obj.scopeGlobs
        .filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
        .map((g) => g.trim())
        .slice(0, 24)
    : undefined;

  const rawAssert = obj.assert;
  if (!rawAssert || typeof rawAssert !== 'object' || Array.isArray(rawAssert)) {
    throw new ValidationError('checkSpec.assert must be an object');
  }
  const a = rawAssert as Record<string, unknown>;
  const kind = typeof a.kind === 'string' ? a.kind.trim() : '';
  let assertSpec: ArchAssertSpec;

  if (kind === 'forbid_builtin_modules') {
    if (a.runtime !== undefined && a.runtime !== 'node') {
      throw new ValidationError('forbid_builtin_modules currently supports runtime="node"');
    }
    assertSpec = {
      kind: 'forbid_builtin_modules',
      runtime: 'node',
      includeTypeImports: a.includeTypeImports !== false,
      includeDynamicLiterals: a.includeDynamicLiterals !== false,
    };
  } else if (
    kind === 'forbid_module_edge' ||
    kind === 'require_module_edge' ||
    kind === 'remove_module_edge'
  ) {
    const fromModule = typeof a.fromModule === 'string' ? a.fromModule.trim() : '';
    const toModule = typeof a.toModule === 'string' ? a.toModule.trim() : '';
    if (!fromModule || !toModule) {
      throw new ValidationError(`${kind} requires non-empty fromModule and toModule`);
    }
    if (kind === 'forbid_module_edge') {
      assertSpec = {
        kind,
        fromModule,
        toModule,
        ...(typeof a.allowTypeOnly === 'boolean' ? { allowTypeOnly: a.allowTypeOnly } : {}),
      };
    } else {
      assertSpec = { kind, fromModule, toModule };
    }
  } else if (kind === 'command_with_test_anchor') {
    const trustedCommandKind = a.trustedCommandKind === 'check' ? 'check' : a.trustedCommandKind === 'test' ? 'test' : null;
    const testFile = typeof a.testFile === 'string' ? a.testFile.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
    const anchorText = typeof a.anchorText === 'string' ? a.anchorText.trim() : '';
    if (!trustedCommandKind || !testFile || !anchorText) {
      throw new ValidationError(
        'command_with_test_anchor requires trustedCommandKind ("check"|"test"), testFile, and anchorText',
      );
    }
    assertSpec = {
      kind: 'command_with_test_anchor',
      trustedCommandKind,
      ...(typeof a.commandLabel === 'string' && a.commandLabel.trim()
        ? { commandLabel: a.commandLabel.trim() }
        : {}),
      testFile,
      anchorText,
    };
  } else if (kind === 'require_readonly_capability') {
    const stage = a.stage === 'forensic' || a.stage === 'review' ? a.stage : undefined;
    const adapterGlobs = Array.isArray(a.adapterGlobs)
      ? a.adapterGlobs
          .filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
          .map((g) => g.trim())
          .slice(0, 12)
      : undefined;
    assertSpec = {
      kind: 'require_readonly_capability',
      ...(stage ? { stage } : {}),
      ...(adapterGlobs && adapterGlobs.length > 0 ? { adapterGlobs } : {}),
    };
  } else {
    throw new ValidationError(`Unsupported checkSpec.assert.kind: ${kind}`);
  }

  return {
    id,
    title,
    ...(scopeGlobs && scopeGlobs.length > 0 ? { scopeGlobs } : {}),
    assert: assertSpec,
  };
}

function parseCheckSpec(raw: string | null | undefined): ArchCheckSpec | null {
  if (!raw) return null;
  try {
    return validateArchCheckSpec(JSON.parse(raw));
  } catch {
    return null;
  }
}

function normalizeMachine(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function computeRuleUtility(counts: {
  helpedCount?: number;
  hurtCount?: number;
  inScopeNoEffectCount?: number;
}): number {
  const helped = counts.helpedCount ?? 0;
  const hurt = counts.hurtCount ?? 0;
  const noEffect = counts.inScopeNoEffectCount ?? 0;
  return Number((1.0 + 1.5 * helped - 2.5 * hurt - 0.25 * noEffect).toFixed(3));
}

export function computeRuleNegativeFingerprint(
  projectKey: string | null | undefined,
  mechanism: string,
): string {
  const normProj = (projectKey ?? '').trim().toLowerCase();
  const normMech = normalizeMachine(mechanism);
  return createHash('sha256').update(`${normProj}|${normMech}`).digest('hex').slice(0, 24);
}

export function isRuleTombstoned(
  db: Db,
  projectKey: string | null | undefined,
  mechanism: string,
): { tombstoned: boolean; fingerprint: string; matchedRuleId?: number } {
  const fingerprint = computeRuleNegativeFingerprint(projectKey, mechanism);
  try {
    const retired = db
      .prepare<{ id: number }>(
        `SELECT id FROM rule
          WHERE negative_fingerprint = ? AND status = 'retired'
          LIMIT 1`,
      )
      .get(fingerprint);
    if (retired) {
      return { tombstoned: true, fingerprint, matchedRuleId: retired.id };
    }
    const neg = db
      .prepare<{ id: number }>(
        `SELECT id FROM negative_sample
          WHERE module = 'experience' AND feature_signature = ? AND active = 1
          LIMIT 1`,
      )
      .get(`rule_tombstone:${fingerprint}`);
    if (neg) {
      return { tombstoned: true, fingerprint };
    }
  } catch {
    // minimal fixture fallback
  }
  return { tombstoned: false, fingerprint };
}

function toRule(row: RuleRow): Rule {
  const helpedCount = Number(row.helped_count ?? 0);
  const hurtCount = Number(row.hurt_count ?? 0);
  const inScopeNoEffectCount = Number(row.in_scope_no_effect_count ?? 0);
  const dimension: RuleDimension = row.dimension === 'inv' ? 'inv' : 'dom';
  const propagation: RulePropagation = row.propagation === 'cross_repo' ? 'cross_repo' : 'local';
  const confidence: RuleConfidence =
    row.confidence === 'high' || row.confidence === 'medium' || row.confidence === 'low'
      ? row.confidence
      : row.status === 'active'
        ? 'high'
        : 'low';
  return {
    id: row.id,
    projectKey: row.project_key ?? null,
    dimension,
    propagation,
    title: row.title,
    cue: row.cue ?? '',
    cueGlobs: parseStringList(row.cue_globs_json),
    codeRefs: parseCodeRefs(row.code_refs_json),
    checkSpec: parseCheckSpec(row.check_spec_json),
    mechanism: row.mechanism,
    scope: row.scope,
    action: row.action,
    confidence,
    status: row.status,
    supersededBy: row.superseded_by,
    sourceBugs: parseStringList(row.source_bugs),
    evidence: row.evidence,
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at,
    injectedCount: Number(row.injected_count ?? 0),
    helpedCount,
    hurtCount,
    falseTriggerCount: Number(row.false_trigger_count ?? 0),
    inScopeNoEffectCount,
    confoundedCount: Number(row.confounded_count ?? 0),
    lastInjectedAt: row.last_injected_at ?? null,
    lastHelpedAt: row.last_helped_at ?? null,
    negativeFingerprint: row.negative_fingerprint ?? null,
    retiredReason: row.retired_reason ?? null,
    utilityScore: computeRuleUtility({ helpedCount, hurtCount, inScopeNoEffectCount }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRootCause(row: RootCauseRow): RootCause {
  return {
    id: row.id,
    bugItemId: row.bug_item_id,
    category: row.category,
    mechanism: row.mechanism,
    scope: row.scope,
    avoidance: row.avoidance,
    verification: row.verification,
    state: row.state,
    trajectoryDigest: row.trajectory_digest ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function projectKeysByBugIds(db: Db, bugIds: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const unique = [...new Set(bugIds.filter(Boolean))];
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => '?').join(',');
  const rows = db
    .prepare<{ item_id: string; project_key: string }>(
      `SELECT ip.item_id, p.project_key
         FROM item_project ip
         JOIN project p ON p.id = ip.project_id
        WHERE ip.item_id IN (${placeholders})
        ORDER BY p.project_key`,
    )
    .all(...unique);
  for (const row of rows) {
    const list = map.get(row.item_id) ?? [];
    if (!list.includes(row.project_key)) list.push(row.project_key);
    map.set(row.item_id, list);
  }
  return map;
}

export function listRules(
  db: Db,
  options: {
    status?: RuleStatusFilter;
    projectKey?: string;
    propagation?: RulePropagation;
    excludeGlobal?: boolean;
  } = {},
): Rule[] {
  const status = options.status ?? 'all';
  const rows =
    status === 'all'
      ? db
          .prepare<RuleRow>(
            "SELECT * FROM rule ORDER BY status = 'active' DESC, updated_at DESC, id DESC",
          )
          .all()
      : db
          .prepare<RuleRow>('SELECT * FROM rule WHERE status = ? ORDER BY updated_at DESC, id DESC')
          .all(status);
  let rules = rows.map(toRule);
  if (options.propagation) {
    rules = rules.filter((r) => (r.propagation ?? 'local') === options.propagation);
  }
  const bugProjects = projectKeysByBugIds(
    db,
    rules.flatMap((r) => r.sourceBugs),
  );
  for (const rule of rules) {
    const keys = new Set<string>();
    if (rule.projectKey && rule.projectKey !== 'GLOBAL') keys.add(rule.projectKey);
    for (const bugId of rule.sourceBugs) {
      for (const key of bugProjects.get(bugId) ?? []) keys.add(key);
    }
    rule.projectKeys = [...keys].sort();
  }
  if (options.projectKey) {
    const wanted = options.projectKey.trim();
    return rules.filter((r) => {
      if (r.projectKey === wanted) return true;
      if (!options.excludeGlobal && r.projectKey === 'GLOBAL') return true;
      return (r.projectKeys ?? []).includes(wanted);
    });
  }
  return rules;
}

export function ruleCandidates(db: Db): Rule[] {
  return listRules(db, { status: 'candidate' });
}

export function listRootCauses(
  db: Db,
  options: { state?: RootCauseState | 'reusable' | 'all' } = {},
): RootCause[] {
  const state = options.state ?? 'all';
  const rows =
    state === 'all'
      ? db.prepare<RootCauseRow>('SELECT * FROM root_cause ORDER BY updated_at DESC, id DESC').all()
      : state === 'reusable'
        ? db
            .prepare<RootCauseRow>(
              "SELECT * FROM root_cause WHERE state IN ('confirmed','auto_verified') ORDER BY state = 'confirmed' DESC, updated_at DESC, id DESC",
            )
            .all()
        : db
            .prepare<RootCauseRow>(
              'SELECT * FROM root_cause WHERE state = ? ORDER BY updated_at DESC, id DESC',
            )
            .all(state);
  const causes = rows.map(toRootCause);
  const bugProjects = projectKeysByBugIds(
    db,
    causes.map((c) => c.bugItemId),
  );
  for (const cause of causes) {
    cause.projectKeys = bugProjects.get(cause.bugItemId) ?? [];
  }
  return causes;
}

export function rootCausesForItem(db: Db, itemId: string): RootCause[] {
  const rows = db
    .prepare<RootCauseRow>('SELECT * FROM root_cause WHERE bug_item_id = ? ORDER BY id DESC')
    .all(itemId);
  return rows.map(toRootCause);
}

function requireRule(db: Db, id: number): RuleRow {
  const row = db.prepare<RuleRow>('SELECT * FROM rule WHERE id = ?').get(id);
  if (!row) throw new NotFoundError(`Rule #${id} not found`);
  return row;
}

export interface CreateRuleInput {
  projectKey?: string | null;
  dimension?: RuleDimension;
  propagation?: RulePropagation;
  title: string;
  cue?: string;
  cueGlobs?: string[];
  codeRefs?: RuleCodeRef[];
  checkSpec?: ArchCheckSpec | null;
  mechanism: string;
  action: string;
  scope?: string;
  confidence?: RuleConfidence;
  sourceBugs?: string[];
  evidence?: string;
  status?: 'candidate' | 'active';
  actor?: Actor;
}

export { isNoiseCueGlob, sanitizeCueGlobs };

const SCOPE_NOISE_TOKENS = new Set([
  'android',
  'ios',
  'macos',
  'windows',
  'linux',
  'flutter',
  'electron',
  'webview',
  'webrtc',
  'client',
  'server',
  'frontend',
  'backend',
  'module',
  'service',
  'component',
  'common',
  'utils',
  'helper',
  'config',
  'default',
  'release',
  'branch',
  'debug',
  'error',
  'status',
  'state',
  'index',
  'video',
  'audio',
  'media',
  'render',
]);

/**
 * Deterministically extracts concrete file names, module names, or technical symbols
 * (CamelCase / snake_case / dotted filenames) from a rule's `scope` string.
 */
export function extractNarrowTokensFromScope(
  scope: string | null | undefined,
  max = 6,
): string[] {
  if (!scope || !scope.trim()) return [];
  // Drop leading repo label like `course-classrooom · ...` so repo names do not match every file
  const stripped = scope.replace(/^[a-z0-9_.-]+\s*[·:]\s*/i, '');
  const candidates: string[] = [];

  // 1. Concrete file names with extensions (e.g. ClueDataMapper.xml, repeatable_pager_bar.dart)
  for (const m of stripped.matchAll(
    /\b[A-Za-z0-9_/-]+\.(?:ts|tsx|js|jsx|kt|java|dart|swift|mm|m|cpp|cc|h|hpp|xml|py|go|rs|vue|html|css|sh)\b/g,
  )) {
    candidates.push(m[0]);
  }
  // 2. Dotted symbols like XhsUtils.recognizeMsgList or XBKSodaSDK.init
  for (const m of stripped.matchAll(/\b[A-Za-z][A-Za-z0-9_]{2,}\.[A-Za-z][A-Za-z0-9_]{2,}\b/g)) {
    candidates.push(m[0].split('.')[0]!);
  }
  // 3. CamelCase / PascalCase identifiers or snake_case identifiers with >= 6 chars
  for (const m of stripped.matchAll(/\b(?:[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[a-z0-9]+_[a-z0-9_]+)\b/g)) {
    const tok = m[0];
    if (tok.length >= 5 && !SCOPE_NOISE_TOKENS.has(tok.toLowerCase())) {
      candidates.push(tok);
    }
  }

  return sanitizeCueGlobs(candidates, max);
}

export function createRule(db: Db, input: CreateRuleInput): Rule {
  const title = input.title.trim();
  const mechanism = input.mechanism.trim();
  const action = input.action.trim();
  if (!title) throw new ValidationError('Rule title cannot be empty');
  if (!mechanism) throw new ValidationError('Rule mechanism cannot be empty');
  if (!action) throw new ValidationError('Rule action cannot be empty');

  const now = nowIso();
  const status: RuleStatus = input.status ?? 'candidate';
  const confirmedBy = status === 'active' ? (input.actor ?? 'human') : null;
  const confirmedAt = status === 'active' ? now : null;
  const projectKey = input.projectKey?.trim() || null;
  const dimension: RuleDimension = input.dimension === 'inv' ? 'inv' : 'dom';
  const propagation: RulePropagation = input.propagation === 'cross_repo' ? 'cross_repo' : 'local';
  const cue = (input.cue ?? '').trim();
  const cueGlobs = sanitizeCueGlobs(input.cueGlobs, 16);
  const codeRefs = (input.codeRefs ?? []).slice(0, 16);
  const confidence: RuleConfidence =
    input.confidence === 'high' || input.confidence === 'medium' || input.confidence === 'low'
      ? input.confidence
      : status === 'active'
        ? 'high'
        : 'low';

  if (input.actor !== 'human') {
    const tombstone = isRuleTombstoned(db, projectKey, mechanism);
    if (tombstone.tombstoned) {
      throw new ValidationError(
        `Rule mechanism is tombstoned by prior retirement (${tombstone.fingerprint}) and cannot be auto-regenerated`,
      );
    }
  }

  const dup = db
    .prepare<{ id: number }>(
      "SELECT id FROM rule WHERE lower(trim(mechanism)) = ? AND COALESCE(project_key, '') = COALESCE(?, '') AND status IN ('candidate','active')",
    )
    .get(normalizeMachine(mechanism), projectKey);
  if (dup) throw new ValidationError(`Rule #${dup.id} already covers this mechanism`);

  const info = db
    .prepare(
      `INSERT INTO rule (
         project_key, dimension, propagation, title, cue, cue_globs_json, code_refs_json,
         mechanism, scope, action, confidence, status, source_bugs, evidence,
         confirmed_by, confirmed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      projectKey,
      dimension,
      propagation,
      title,
      cue,
      JSON.stringify(cueGlobs),
      JSON.stringify(codeRefs),
      mechanism,
      input.scope ?? null,
      action,
      confidence,
      status,
      JSON.stringify(input.sourceBugs ?? []),
      input.evidence ?? null,
      confirmedBy,
      confirmedAt,
      now,
      now,
    );
  const newId = Number(info.lastInsertRowid);
  if (input.checkSpec !== undefined) {
    const validated = input.checkSpec ? validateArchCheckSpec(input.checkSpec) : null;
    db.prepare('UPDATE rule SET check_spec_json = ? WHERE id = ?').run(
      validated ? JSON.stringify(validated) : null,
      newId,
    );
  }
  return toRule(requireRule(db, newId));
}

export function updateRuleCheckSpec(
  db: Db,
  idOrPrefix: number | string,
  checkSpec: ArchCheckSpec | null,
): Rule {
  const row = resolveRule(db, idOrPrefix);
  const validated = checkSpec ? validateArchCheckSpec(checkSpec) : null;
  const now = nowIso();
  db.prepare('UPDATE rule SET check_spec_json = ?, updated_at = ? WHERE id = ?').run(
    validated ? JSON.stringify(validated) : null,
    now,
    row.id,
  );
  return toRule(requireRule(db, row.id));
}

export function updateRulePropagation(
  db: Db,
  idOrPrefix: number | string,
  propagation: RulePropagation,
): Rule {
  if (propagation !== 'local' && propagation !== 'cross_repo') {
    throw new ValidationError(`Invalid rule propagation '${String(propagation)}' (expected local | cross_repo)`);
  }
  const row = resolveRule(db, idOrPrefix);
  const now = nowIso();
  db.prepare('UPDATE rule SET propagation = ?, updated_at = ? WHERE id = ?').run(
    propagation,
    now,
    row.id,
  );
  return toRule(requireRule(db, row.id));
}

export function updateRuleCue(
  db: Db,
  idOrPrefix: number | string,
  patch: {
    cue?: string;
    cueGlobs?: string[];
    propagation?: RulePropagation;
    projectKey?: string | null;
    note?: string;
  },
): Rule {
  if (
    patch.propagation !== undefined &&
    patch.propagation !== 'local' &&
    patch.propagation !== 'cross_repo'
  ) {
    throw new ValidationError(
      `Invalid rule propagation '${String(patch.propagation)}' (expected local | cross_repo)`,
    );
  }
  const row = resolveRule(db, idOrPrefix);
  const now = nowIso();
  const nextCue = patch.cue !== undefined ? patch.cue.trim() : (row.cue ?? '');
  const nextGlobs =
    patch.cueGlobs !== undefined
      ? sanitizeCueGlobs(patch.cueGlobs, 16)
      : sanitizeCueGlobs(parseStringList(row.cue_globs_json), 16);
  const nextPropagation: RulePropagation =
    patch.propagation !== undefined
      ? patch.propagation
      : row.propagation === 'cross_repo'
        ? 'cross_repo'
        : 'local';
  const nextProjectKey =
    patch.projectKey !== undefined ? patch.projectKey?.trim() || null : (row.project_key ?? null);
  const evidence = patch.note
    ? [row.evidence, `Cue narrowed: ${patch.note}`].filter(Boolean).join('\n')
    : row.evidence;
  db.prepare(
    `UPDATE rule
        SET cue = ?, cue_globs_json = ?, propagation = ?, project_key = ?, evidence = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    nextCue,
    JSON.stringify(nextGlobs),
    nextPropagation,
    nextProjectKey,
    evidence ?? null,
    now,
    row.id,
  );
  return toRule(requireRule(db, row.id));
}

export function auditEmptyCueRules(
  db: Db,
  options: { projectKey?: string } = {},
): Rule[] {
  return listRules(db, {
    status: 'active',
    ...(options.projectKey ? { projectKey: options.projectKey } : {}),
  }).filter((r) => !(r.cue ?? '').trim());
}

export function confirmRule(db: Db, idOrPrefix: number | string, actor: Actor = 'human'): Rule {
  const row = resolveRule(db, idOrPrefix);
  if (row.status === 'active') return toRule(row);
  if (row.status === 'retired' || row.status === 'superseded') {
    throw new ValidationError(`Rule #${row.id} is ${row.status} and cannot be directly confirmed`);
  }
  const now = nowIso();
  db.prepare(
    "UPDATE rule SET status = 'active', confirmed_by = ?, confirmed_at = ?, updated_at = ? WHERE id = ?",
  ).run(actor, now, now, row.id);
  return toRule(requireRule(db, row.id));
}

export function retireRule(
  db: Db,
  idOrPrefix: number | string,
  actor: Actor = 'human',
  reason?: string,
  options: { lockTombstone?: boolean; recordAudit?: boolean } = {},
): Rule {
  const row = resolveRule(db, idOrPrefix);
  if (row.status === 'retired') return toRule(row);
  if (row.status === 'superseded') {
    throw new ValidationError(`Rule #${row.id} is already superseded`);
  }
  const now = nowIso();
  const cleanReason = reason?.trim() ? redactText(reason.trim()).slice(0, 300) : undefined;
  const evidence = cleanReason
    ? [row.evidence, `Retired: ${cleanReason}`].filter(Boolean).join('\n')
    : row.evidence;

  let inferredProjectKey = row.project_key ?? null;
  if (!inferredProjectKey) {
    const bugs = parseStringList(row.source_bugs);
    const map = projectKeysByBugIds(db, bugs);
    const allKeys = [...new Set(bugs.flatMap((b) => map.get(b) ?? []))];
    if (allKeys.length === 1) inferredProjectKey = allKeys[0]!;
  }
  const shouldTombstone = options.lockTombstone ?? actor === 'human';
  const negativeFp = shouldTombstone
    ? computeRuleNegativeFingerprint(inferredProjectKey, row.mechanism)
    : (row.negative_fingerprint ?? null);

  db.prepare(
    `UPDATE rule
        SET status = 'retired',
            evidence = ?,
            retired_reason = COALESCE(?, retired_reason),
            negative_fingerprint = COALESCE(?, negative_fingerprint),
            updated_at = ?
      WHERE id = ?`,
  ).run(evidence ?? null, cleanReason ?? null, negativeFp, now, row.id);

  if (actor === 'human' && options.recordAudit !== false) {
    try {
      const prevStatus = row.status;
      db.prepare(
        `INSERT INTO automation_step (
           run_id, stage, module, action, target_kind, target_id,
           title, reason, evidence_json, undo_payload_json, status, created_at
         ) VALUES (NULL, 'undo', 'experience', 'manual_retire_rule', 'rule', ?, ?, ?, '[]', ?, 'ok', ?)`,
      ).run(
        `RULE-${row.id}`,
        `Manually retired rule #${row.id}: ${redactText(row.title).slice(0, 80)}`,
        cleanReason ?? 'Retired by user with anti-resurrection tombstone',
        JSON.stringify({ kind: 'rule_status', ruleId: row.id, previousRuleStatus: prevStatus }),
        now,
      );
      if (negativeFp) {
        const counterExample = `Rule "${redactText(row.title).slice(0, 48)}" (${redactText(row.mechanism).slice(0, 64)}) in ${inferredProjectKey ?? 'global'} was retired${cleanReason ? ` (${cleanReason})` : ''}`;
        db.prepare(
          `INSERT INTO negative_sample (
             module, project_key, source_kind, source_ref, target_kind, target_id,
             ai_wrong_action, human_right_action, feature_signature, signal_digest,
             context_snapshot, counter_example, user_tag, active, created_at, updated_at
           ) VALUES ('experience', ?, 'rule_retire', ?, 'rule', ?, 'auto_activate_rule', 'retire_rule', ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(source_kind, source_ref) DO UPDATE SET
             counter_example = excluded.counter_example,
             user_tag = COALESCE(excluded.user_tag, negative_sample.user_tag),
             active = 1,
             updated_at = excluded.updated_at`,
        ).run(
          inferredProjectKey,
          `rule:${row.id}`,
          `RULE-${row.id}`,
          `rule_tombstone:${negativeFp}`,
          negativeFp,
          JSON.stringify({
            ruleId: row.id,
            title: redactText(row.title),
            mechanism: redactText(row.mechanism),
          }),
          counterExample.slice(0, 180),
          cleanReason ?? null,
          now,
          now,
        );
      }
    } catch {
      // minimal fixture fallback
    }
  }

  return toRule(requireRule(db, row.id));
}

export function supersedeRule(
  db: Db,
  idOrPrefix: number | string,
  byId: number,
  _actor: Actor = 'human',
): Rule {
  const row = resolveRule(db, idOrPrefix);
  const next = resolveRule(db, byId);
  if (row.id === next.id) throw new ValidationError('Rule cannot supersede itself');
  if (next.status !== 'active') {
    throw new ValidationError(`Replacement rule #${next.id} must be active`);
  }
  const now = nowIso();
  db.prepare("UPDATE rule SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?").run(
    next.id,
    now,
    row.id,
  );
  return toRule(requireRule(db, row.id));
}

function resolveRule(db: Db, idOrPrefix: number | string): RuleRow {
  if (typeof idOrPrefix === 'number') return requireRule(db, idOrPrefix);
  const value = idOrPrefix.trim();
  if (/^\d+$/.test(value)) return requireRule(db, Number(value));
  const match = /^RULE-?(\d+)$/i.exec(value);
  if (match?.[1]) return requireRule(db, Number(match[1]));
  throw new ValidationError(`Invalid rule identifier: ${idOrPrefix}`);
}

export interface CreateRootCauseInput {
  bugItemId: string;
  category: string;
  mechanism: string;
  scope?: string;
  avoidance?: string;
  verification?: string;
  trajectoryDigest?: string | null;
  state?: RootCauseState;
  replaceId?: number;
  actor?: Actor;
}

function resolveItemId(db: Db, idOrPrefix: string): string {
  const row = db
    .prepare<{ id: string }>(
      'SELECT id FROM item WHERE upper(id) = ? OR upper(id) LIKE ? ORDER BY id LIMIT 1',
    )
    .get(idOrPrefix.toUpperCase(), `${idOrPrefix.toUpperCase()}%`);
  if (!row) throw new NotFoundError(`Item ${idOrPrefix} not found`);
  return row.id;
}

export function createRootCause(db: Db, input: CreateRootCauseInput): RootCause {
  const bugItemId = resolveItemId(db, input.bugItemId);
  const itemRow = db.prepare<{ kind: string }>('SELECT kind FROM item WHERE id = ?').get(bugItemId);
  if (itemRow?.kind !== 'bug') {
    throw new ValidationError('Root causes may only be attached to bug items');
  }
  const category = input.category.trim();
  const mechanism = input.mechanism.trim();
  if (!category) throw new ValidationError('Root cause category cannot be empty');
  if (!mechanism) throw new ValidationError('Root cause mechanism cannot be empty');

  const state: RootCauseState = input.state ?? 'draft';
  if (state === 'confirmed') {
    const confirmed = db
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM attribution WHERE bug_item_id = ? AND level = 'confirmed'",
      )
      .get(bugItemId);
    if ((confirmed?.n ?? 0) === 0) {
      throw new ValidationError('Bug item has no confirmed attribution; save root cause as draft first');
    }
  }

  const now = nowIso();
  if (input.replaceId !== undefined) {
    const existing = db
      .prepare<RootCauseRow>('SELECT * FROM root_cause WHERE id = ? AND bug_item_id = ?')
      .get(input.replaceId, bugItemId);
    if (existing && existing.state !== 'confirmed') {
      db.prepare(
        `UPDATE root_cause
            SET category = ?, mechanism = ?, scope = ?, avoidance = ?, verification = ?,
                state = ?, trajectory_digest = ?, updated_at = ?
          WHERE id = ?`,
      ).run(
        category,
        mechanism,
        input.scope ?? null,
        input.avoidance ?? null,
        input.verification ?? null,
        state,
        input.trajectoryDigest ?? null,
        now,
        existing.id,
      );
      return toRootCause(
        db.prepare<RootCauseRow>('SELECT * FROM root_cause WHERE id = ?').get(existing.id)!,
      );
    }
  }

  const info = db
    .prepare(
      `INSERT INTO root_cause (
         bug_item_id, category, mechanism, scope, avoidance, verification, state,
         trajectory_digest, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      bugItemId,
      category,
      mechanism,
      input.scope ?? null,
      input.avoidance ?? null,
      input.verification ?? null,
      state,
      input.trajectoryDigest ?? null,
      now,
      now,
    );
  const id = Number(info.lastInsertRowid);
  if (state === 'confirmed') maybeDeriveRules(db, [bugItemId]);
  return toRootCause(db.prepare<RootCauseRow>('SELECT * FROM root_cause WHERE id = ?').get(id)!);
}

export function confirmRootCause(
  db: Db,
  id: number,
  actor: Actor = 'human',
  options: { humanDirect?: boolean } = {},
): RootCause {
  const row = db.prepare<RootCauseRow>('SELECT * FROM root_cause WHERE id = ?').get(id);
  if (!row) throw new NotFoundError(`Root cause #${id} not found`);
  if (!(options.humanDirect && actor === 'human')) {
    const confirmed = db
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM attribution WHERE bug_item_id = ? AND level = 'confirmed'",
      )
      .get(row.bug_item_id);
    if ((confirmed?.n ?? 0) === 0) {
      throw new ValidationError('Bug item has no confirmed attribution; cannot confirm root cause');
    }
  }

  if (row.state !== 'confirmed') {
    db.prepare("UPDATE root_cause SET state = 'confirmed', updated_at = ? WHERE id = ?").run(
      nowIso(),
      id,
    );
    maybeDeriveRules(db, [row.bug_item_id]);
  }
  return toRootCause(db.prepare<RootCauseRow>('SELECT * FROM root_cause WHERE id = ?').get(id)!);
}

export function deleteDraftRootCause(db: Db, id: number): { id: number; bugItemId: string } {
  const row = db
    .prepare<{ id: number; bug_item_id: string; state: string }>(
      'SELECT id, bug_item_id, state FROM root_cause WHERE id = ?',
    )
    .get(id);
  if (!row) throw new NotFoundError(`Root cause #${id} not found`);
  if (row.state === 'confirmed') {
    throw new ValidationError('Confirmed root causes cannot be deleted');
  }
  db.prepare('DELETE FROM root_cause WHERE id = ?').run(id);
  return { id: row.id, bugItemId: row.bug_item_id };
}

export function retireCandidateRules(
  db: Db,
  options: { ids?: number[]; projectKey?: string; actor?: Actor; reason?: string } = {},
): { retiredIds: number[] } {
  const candidates = listRules(db, { status: 'candidate' });
  const idSet = options.ids && options.ids.length > 0 ? new Set(options.ids) : null;
  const targets = candidates.filter((rule) => {
    if (idSet && !idSet.has(rule.id)) return false;
    if (options.projectKey && !(rule.projectKeys ?? []).includes(options.projectKey)) return false;
    return true;
  });
  if (targets.length === 0) return { retiredIds: [] };
  const now = nowIso();
  const reason = options.reason?.trim() || 'Bulk retired candidate rules';
  return withTx(db, () => {
    const update = db.prepare(
      "UPDATE rule SET status = 'retired', evidence = ?, updated_at = ? WHERE id = ? AND status = 'candidate'",
    );
    const retiredIds: number[] = [];
    for (const rule of targets) {
      const evidence = [rule.evidence, `Retired: ${reason}`].filter(Boolean).join('\n');
      const info = update.run(evidence, now, rule.id);
      if (info.changes > 0) retiredIds.push(rule.id);
    }
    return { retiredIds };
  });
}

export function clearDraftRootCauses(
  db: Db,
  options: { projectKey?: string } = {},
): { deletedCount: number } {
  const drafts = listRootCauses(db, { state: 'draft' }).filter(
    (cause) => !options.projectKey || (cause.projectKeys ?? []).includes(options.projectKey),
  );
  if (drafts.length === 0) return { deletedCount: 0 };
  return withTx(db, () => {
    const del = db.prepare("DELETE FROM root_cause WHERE id = ? AND state = 'draft'");
    let deletedCount = 0;
    for (const cause of drafts) {
      deletedCount += del.run(cause.id).changes;
    }
    return { deletedCount };
  });
}

export function deriveCandidateRules(db: Db, options: { minBugs?: number } = {}): Rule[] {
  return withTx(db, () => maybeDeriveRules(db, undefined, options.minBugs ?? 2));
}

function maybeDeriveRules(db: Db, onlyBugs?: string[], minBugs = 2): Rule[] {
  const rows = db
    .prepare<RootCauseRow>("SELECT * FROM root_cause WHERE state = 'confirmed'")
    .all();
  const relevant = onlyBugs ? rows.filter((row) => onlyBugs.includes(row.bug_item_id)) : rows;

  const groups = new Map<string, RootCauseRow[]>();
  for (const row of rows) {
    const key = `${normalizeMachine(row.category)}|${normalizeMachine(row.mechanism)}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(row);
    groups.set(key, bucket);
  }

  const created: Rule[] = [];
  for (const [key, bucket] of groups) {
    if (bucket.length < minBugs) continue;
    if (!relevant.some((row) => bucket.includes(row))) continue;
    const existing = db
      .prepare<{ id: number }>(
        "SELECT id FROM rule WHERE lower(trim(mechanism)) = ? AND status IN ('candidate','active')",
      )
      .get(normalizeMachine(bucket[0]!.mechanism));
    if (existing) continue;

    const bugs = [...new Set(bucket.map((row) => row.bug_item_id))].sort();
    if (bugs.length < minBugs) continue;
    const first = bucket[0]!;
    const rule = createRule(db, {
      title: `${first.category}: ${first.mechanism}`.slice(0, 120),
      mechanism: first.mechanism,
      action:
        first.avoidance ??
        `Verify "${first.mechanism}" before shipping (derived from ${bugs.join(', ')})`,
      scope: first.scope ?? undefined,
      sourceBugs: bugs,
      evidence: `Derived from ${bugs.length} confirmed root causes (${key}); awaiting human confirmation.`,
      status: 'candidate',
      actor: 'scanner',
    });
    created.push(rule);
  }
  return created;
}
