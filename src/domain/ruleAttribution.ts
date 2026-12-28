/**
 * Two-tier narrow-cue rule mounting + 4-value causal attribution + Darwinian rule lifecycle.
 *
 * 1. Two-tier mounting:
 *    - Tier A (`inline`): only `cueScore >= 2 && utility > 0` rules are inlined into `MISSION.md`
 *      (`<= 3` rules / `<= 450` chars; `0` matches => `0` inlined rules).
 *    - Tier B (`index_only` -> `RULES_INDEX.md` + `rules/RULE-<id>.md`): zero always-on token cost,
 *      never added to `injected_count` denominator unless actually opened (`on_demand_read`).
 * 2. 4-value attribution (`helped | hurt | no_effect | confounded`):
 *    - 0-Token deterministic pass first (zero file overlap -> `false_trigger_count`, rollback -> `hurt`),
 *      followed by optional Brain LLM or deterministic trajectory fallback.
 * 3. Deterministic Darwinian enforcement (`enforceRuleDarwinism`):
 *    - Fast-kill `hurt` rules, retire deleted-code-ref or 10x in-scope no-effect rules, and auto-narrow
 *      overly broad `cueGlobs` on 5x false triggers without killing valid domain rules.
 */

import { withTx, type Db } from '../db/index.js';
import { tokenizeSearchText } from '../indexer/chunks.js';
import type { LlmTransport } from '../indexer/summarize.js';
import { aiConfigOf, createAiTransport, TokenBudgetExceededError } from './aiProvider.js';
import { recordAutomationStep } from './automationAudit.js';
import { fileDigest, readableCheckouts } from './codeProbe.js';
import { nowIso } from './ids.js';
import { readInstallation } from './installation.js';
import { redactText, stripPromptControlChars } from './projectKey.js';
import {
  computeRuleUtility,
  extractNarrowTokensFromScope,
  isNoiseCueGlob,
  listRules,
  retireRule,
  sanitizeCueGlobs,
  updateRuleCue,
} from './rules.js';
import type {
  Rule,
  RuleEvaluation,
  RuleEvaluationVerdict,
  RuleMountTier,
  RulePropagation,
} from './types.js';

export const INLINE_RULE_MAX_COUNT = 3;
export const INLINE_RULE_MAX_CHARS = 450;
export const INLINE_CUE_SCORE_THRESHOLD = 3.5;
export const INLINE_HEADING = '## High-Match Project Guardrail Rules (details in rules/RULE-<id>.md)';

export interface SelectRulesInput {
  projectKey?: string | null;
  itemId?: string | null;
  queryText?: string | null;
  targetPaths?: string[];
  maxInlineRules?: number;
  maxInlineChars?: number;
  propagationOnly?: RulePropagation;
  excludeGlobal?: boolean;
  excludeRuleIds?: ReadonlySet<number>;
  inlineScoreThreshold?: number;
}

export interface SelectedRulesBundle {
  inlineRules: Rule[];
  indexRules: Rule[];
  allProjectRules: Rule[];
  cueScores: Record<number, number>;
  inlinePromptBlock: string;
  indexMarkdown: string;
  renderRuleMarkdown: (rule: Rule) => string;
}

function clipOneLine(text: string, max: number): string {
  const clean = stripPromptControlChars(redactText(text)).replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

function normalizePathToken(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\*+/g, '').trim().toLowerCase();
}

export interface RuleCueMatchDetails {
  score: number;
  hasStrongAnchor: boolean;
  globMatched: boolean;
  cueAsciiTechMatches: number;
  cueTokenMatches: number;
}

const ASCII_TECH_TOKEN_RE = /^[a-z0-9_]+$/;

const GENERIC_RULE_STOPWORDS = new Set([
  'fix', 'bug', 'error', 'errors', 'issue', 'issues', 'update', 'check', 'test', 'tests',
  'state', 'status', 'data', 'page', 'code', 'config', 'file', 'files', 'build', 'run',
  'init', 'load', 'open', 'close', 'start', 'stop', 'call', 'make', 'need', 'must',
  '修复', '问题', '异常', '错误', '失败', '优化', '处理', '支持', '页面', '状态', '数据',
  '配置', '代码', '测试', '逻辑', '版本', '接口', '日志', '方法', '功能', '模块', '链路',
  '排查', '确认', '修改', '新增', '删除', '避免', '禁止', '必须', '需要', '导致',
]);

export function evaluateRuleCueMatch(
  rule: Rule,
  queryTokens: string[],
  rawQueryLower: string,
  targetPathsLower: string[],
): RuleCueMatchDetails {
  let score = 0;
  let globMatched = false;
  const globs = (rule.cueGlobs ?? [])
    .filter((raw) => !isNoiseCueGlob(raw))
    .map(normalizePathToken)
    .filter((g) => g.length >= 3);
  for (const glob of globs) {
    if (targetPathsLower.some((p) => p.includes(glob) || glob.includes(p))) {
      score += 4;
      globMatched = true;
    } else if (rawQueryLower.includes(glob)) {
      score += 3;
      globMatched = true;
    }
  }

  const cueHay = `${rule.cue ?? ''} ${rule.title} ${rule.scope ?? ''}`.toLowerCase();
  const bodyHay = `${rule.mechanism} ${rule.action}`.toLowerCase();

  let cueAsciiTechMatches = 0;
  let cueTokenMatches = 0;
  for (const tok of queryTokens) {
    if (tok.length < 2) continue;
    const isGeneric = GENERIC_RULE_STOPWORDS.has(tok);
    if (cueHay.includes(tok)) {
      if (isGeneric) {
        score += 0.25;
        continue;
      }
      score += tok.length >= 4 ? 1.5 : 1;
      cueTokenMatches += 1;
      if (tok.length >= 4 && ASCII_TECH_TOKEN_RE.test(tok)) {
        cueAsciiTechMatches += 1;
      }
    } else if (!isGeneric && bodyHay.includes(tok) && tok.length >= 4) {
      score += 0.5;
    }
  }

  const hasStrongAnchor =
    globMatched || cueAsciiTechMatches >= 1 || cueTokenMatches >= 2;

  return {
    score: Number(score.toFixed(2)),
    hasStrongAnchor,
    globMatched,
    cueAsciiTechMatches,
    cueTokenMatches,
  };
}

export function computeRuleCueScore(
  rule: Rule,
  queryTokens: string[],
  rawQueryLower: string,
  targetPathsLower: string[],
): number {
  return evaluateRuleCueMatch(rule, queryTokens, rawQueryLower, targetPathsLower).score;
}

function tokenJaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function isDuplicateInlineRule(candidate: Rule, existing: Rule): boolean {
  const candTitleTokens = tokenizeSearchText(candidate.title);
  const existTitleTokens = tokenizeSearchText(existing.title);
  const titleOverlap = tokenJaccard(candTitleTokens, existTitleTokens);
  if (titleOverlap >= 0.7) return true;

  const candGlobs = (candidate.cueGlobs ?? []).map(normalizePathToken).filter((g) => g.length >= 2);
  const existGlobs = (existing.cueGlobs ?? []).map(normalizePathToken).filter((g) => g.length >= 2);
  if (candGlobs.length === 0 || existGlobs.length === 0) return false;

  const globJaccard = tokenJaccard(candGlobs, existGlobs);
  if (globJaccard < 0.6) return false;

  const candSemTokens = tokenizeSearchText(`${candidate.title} ${candidate.mechanism}`);
  const existSemTokens = tokenizeSearchText(`${existing.title} ${existing.mechanism}`);
  return tokenJaccard(candSemTokens, existSemTokens) >= 0.5;
}

export function renderRuleDetailMarkdown(rule: Rule): string {
  const dimLabel =
    rule.dimension === 'inv'
      ? 'INV (Build / Tooling / Verification Invariant)'
      : 'DOM (Domain / Protocol / Component Mechanism)';
  const lines = [
    `# [RULE-${rule.id}] ${redactText(rule.title)}`,
    '',
    `- **Dimension**: ${dimLabel}`,
    `- **Project**: ${rule.projectKey || (rule.projectKeys ?? []).join(', ') || rule.scope || 'current'}`,
    ...(rule.cue ? [`- **Trigger Cue**: ${redactText(rule.cue)}`] : []),
    ...((rule.cueGlobs?.length ?? 0) > 0
      ? [`- **Paths / Symbols**: \`${rule.cueGlobs!.join('`, `')}\``]
      : []),
    ...(rule.scope ? [`- **Scope**: ${redactText(rule.scope)}`] : []),
    `- **Track Record**: helped ${rule.helpedCount ?? 0} / hurt ${rule.hurtCount ?? 0} / utility ${rule.utilityScore ?? 1}`,
    '',
    '## Failure Mechanism',
    redactText(rule.mechanism),
    '',
    '## Required Guardrail Action',
    redactText(rule.action),
    '',
  ];
  if (rule.sourceBugs.length > 0) {
    lines.push(`- **Source Bugs**: ${rule.sourceBugs.join(', ')}`);
  }
  if (rule.evidence) {
    lines.push(`- **Evidence**: ${redactText(rule.evidence)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function renderRulesIndexMarkdown(projectKey: string, rules: Rule[]): string {
  const header = [
    `# On-Demand Project Rules Index — ${projectKey}`,
    '',
    'Scan the `cue` and path/symbol triggers below. When your investigation or edits touch a matching module, callback, or build step, open `rules/RULE-<id>.md` before modifying code. Unrelated rules need not be opened.',
    '',
  ];
  if (rules.length === 0) {
    header.push('_(No active guardrail rules for this project yet.)_', '');
    return header.join('\n');
  }
  for (const r of rules) {
    const dim = (r.dimension ?? 'dom').toUpperCase();
    const cueText = clipOneLine(r.cue || r.scope || r.title, 96);
    const globs = (r.cueGlobs ?? []).slice(0, 4);
    const globSuffix = globs.length > 0 ? ` [paths/symbols: ${globs.join(', ')}]` : '';
    header.push(`- **[RULE-${r.id}]** (${dim}) cue: ${cueText}${globSuffix} → \`rules/RULE-${r.id}.md\``);
  }
  header.push('');
  return header.join('\n');
}

export function selectRulesForRunContext(db: Db, input: SelectRulesInput): SelectedRulesBundle {
  const projectKey = input.projectKey?.trim() || '';
  if (!projectKey) {
    return {
      inlineRules: [],
      indexRules: [],
      allProjectRules: [],
      cueScores: {},
      inlinePromptBlock: '',
      indexMarkdown: renderRulesIndexMarkdown('unbound', []),
      renderRuleMarkdown: renderRuleDetailMarkdown,
    };
  }

  const allProjectRules = listRules(db, {
    status: 'active',
    projectKey,
    ...(input.propagationOnly ? { propagation: input.propagationOnly } : {}),
    ...(input.excludeGlobal ? { excludeGlobal: true } : {}),
  }).filter((r) => !input.excludeRuleIds?.has(r.id));
  const rawQueryRedacted = redactText((input.queryText ?? '').trim());
  const rawQueryLower = rawQueryRedacted.toLowerCase();
  const queryTokens = rawQueryRedacted
    ? [...new Set(tokenizeSearchText(rawQueryRedacted))].slice(0, 60)
    : [];
  const targetPathsLower = (input.targetPaths ?? []).map(normalizePathToken).filter(Boolean);

  const cueScores: Record<number, number> = {};
  const scored = allProjectRules
    .map((rule) => {
      const match = evaluateRuleCueMatch(rule, queryTokens, rawQueryLower, targetPathsLower);
      const utility = rule.utilityScore ?? computeRuleUtility(rule);
      const isExactProject = rule.projectKey === projectKey ? 1 : 0;
      cueScores[rule.id] = match.score;
      return {
        rule,
        cueScore: match.score,
        hasStrongAnchor: match.hasStrongAnchor,
        globMatched: match.globMatched,
        utility,
        isExactProject,
      };
    })
    .sort(
      (a, b) =>
        b.cueScore - a.cueScore ||
        b.isExactProject - a.isExactProject ||
        b.utility - a.utility ||
        b.rule.updatedAt.localeCompare(a.rule.updatedAt) ||
        b.rule.id - a.rule.id,
    );

  const maxInline = Math.min(Math.max(input.maxInlineRules ?? INLINE_RULE_MAX_COUNT, 0), 5);
  const maxChars = Math.max(input.maxInlineChars ?? INLINE_RULE_MAX_CHARS, 160);
  const scoreThreshold = input.inlineScoreThreshold ?? INLINE_CUE_SCORE_THRESHOLD;

  const inlineRules: Rule[] = [];
  const inlineLines: string[] = [];

  for (const entry of scored) {
    if (inlineRules.length >= maxInline) break;
    // Chronic false-trigger rules (4+ misses with 0 confirmed help) stay in Tier-B index
    // unless explicitly matched by a concrete path/symbol glob, preventing automatic prompt noise.
    const chronicFalseTrigger =
      (entry.rule.falseTriggerCount ?? 0) >= 4 &&
      (entry.rule.helpedCount ?? 0) === 0 &&
      !entry.globMatched;
    if (
      entry.cueScore < scoreThreshold ||
      !entry.hasStrongAnchor ||
      entry.utility <= 0 ||
      chronicFalseTrigger
    ) {
      continue;
    }
    if (inlineRules.some((existing) => isDuplicateInlineRule(entry.rule, existing))) {
      continue;
    }

    const shortCueOrTitle = clipOneLine(entry.rule.cue || entry.rule.title, 42);
    const shortAction = clipOneLine(entry.rule.action, 96);
    const line = `- [RULE-${entry.rule.id}] ${shortCueOrTitle}: ${shortAction} (read rules/RULE-${entry.rule.id}.md)`;
    const candidate = [INLINE_HEADING, ...inlineLines, line].join('\n');
    if (candidate.length <= maxChars || inlineLines.length === 0) {
      inlineRules.push(entry.rule);
      inlineLines.push(
        candidate.length <= maxChars
          ? line
          : clipOneLine(line, maxChars - INLINE_HEADING.length - 2),
      );
    }
  }

  const inlineIds = new Set(inlineRules.map((r) => r.id));
  const indexRules = scored.map((s) => s.rule).filter((r) => !inlineIds.has(r.id));

  const footer =
    indexRules.length > 0
      ? `(${indexRules.length} additional project rule(s) indexed in RULES_INDEX.md; open matching rules/RULE-<id>.md on demand.)`
      : '';
  const inlinePromptBlock =
    inlineLines.length > 0
      ? [INLINE_HEADING, ...inlineLines, ...(footer ? [footer] : [])].join('\n')
      : '';

  return {
    inlineRules,
    indexRules,
    allProjectRules: scored.map((s) => s.rule),
    cueScores,
    inlinePromptBlock,
    indexMarkdown: renderRulesIndexMarkdown(
      projectKey,
      scored.map((s) => s.rule),
    ),
    renderRuleMarkdown: renderRuleDetailMarkdown,
  };
}

function mapRuleEvaluation(row: Record<string, unknown>): RuleEvaluation {
  return {
    id: Number(row.id),
    ruleId: Number(row.rule_id),
    ...(typeof row.rule_title === 'string' ? { ruleTitle: row.rule_title } : {}),
    ...(typeof row.rule_cue === 'string' ? { ruleCue: row.rule_cue } : {}),
    ...(typeof row.rule_action === 'string' ? { ruleAction: row.rule_action } : {}),
    ...(row.rule_dimension === 'inv' || row.rule_dimension === 'dom'
      ? { ruleDimension: row.rule_dimension }
      : {}),
    sessionId: String(row.session_id),
    itemId: row.item_id === null || row.item_id === undefined ? null : String(row.item_id),
    mountTier: (row.mount_tier as RuleMountTier) ?? 'inline',
    cueScore: Number(row.cue_score ?? 0),
    actuallyRead: Number(row.actually_read ?? 0) === 1,
    verdict: (row.verdict as RuleEvaluationVerdict) ?? 'pending',
    evidence: row.evidence === null || row.evidence === undefined ? null : String(row.evidence),
    evaluatedAt:
      row.evaluated_at === null || row.evaluated_at === undefined ? null : String(row.evaluated_at),
    isCrossRepo: Number(row.is_cross_repo ?? 0) === 1,
    createdAt: String(row.created_at),
  };
}

export function listRuleEvaluationsForSession(db: Db, sessionId: string): RuleEvaluation[] {
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT re.*, r.title AS rule_title, r.cue AS rule_cue, r.action AS rule_action, r.dimension AS rule_dimension
         FROM rule_evaluation re
         JOIN rule r ON r.id = re.rule_id
        WHERE re.session_id = ?
        ORDER BY CASE WHEN re.mount_tier = 'inline' THEN 0 ELSE 1 END, re.cue_score DESC, re.id ASC`,
    )
    .all(sessionId);
  return rows.map(mapRuleEvaluation);
}

/** Alias retained for Wave 2 route callers. */
export const listRuleEvaluationsForThread = listRuleEvaluationsForSession;

export function recordRuleInjections(
  db: Db,
  input: {
    sessionId?: string;
    threadId?: string;
    itemId?: string | null;
    inlineRules?: Array<Rule | number>;
    onDemandReadRuleIds?: number[];
    cueScores?: Record<number, number>;
    crossRepoRuleIds?: Iterable<number>;
  },
): RuleEvaluation[] {
  const sessionId = (input.sessionId ?? input.threadId ?? '').trim();
  if (!sessionId) return [];
  const now = nowIso();
  const itemId = input.itemId ?? null;
  const crossRepoSet = new Set<number>(input.crossRepoRuleIds ?? []);

  const insertEval = db.prepare(
    `INSERT INTO rule_evaluation (rule_id, session_id, item_id, mount_tier, cue_score, actually_read, is_cross_repo, verdict, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
     ON CONFLICT(rule_id, session_id) DO UPDATE SET
       item_id = COALESCE(excluded.item_id, rule_evaluation.item_id),
       actually_read = CASE WHEN excluded.actually_read = 1 THEN 1 ELSE rule_evaluation.actually_read END,
       is_cross_repo = CASE WHEN excluded.is_cross_repo = 1 THEN 1 ELSE rule_evaluation.is_cross_repo END`,
  );
  const bumpInjected = db.prepare(
    'UPDATE rule SET injected_count = injected_count + 1, last_injected_at = ?, updated_at = ? WHERE id = ?',
  );
  const checkExisting = db.prepare<{ id: number }>(
    'SELECT id FROM rule_evaluation WHERE rule_id = ? AND session_id = ? LIMIT 1',
  );
  const ruleExists = db.prepare<{ id: number }>('SELECT id FROM rule WHERE id = ? LIMIT 1');

  withTx(db, () => {
    for (const entry of input.inlineRules ?? []) {
      const ruleId = typeof entry === 'number' ? entry : entry.id;
      if (!ruleExists.get(ruleId)) continue;
      const already = Boolean(checkExisting.get(ruleId, sessionId));
      const score = input.cueScores?.[ruleId] ?? 2;
      const isCrossRepo = crossRepoSet.has(ruleId) ? 1 : 0;
      insertEval.run(ruleId, sessionId, itemId, 'inline', score, 1, isCrossRepo, now);
      if (!already) bumpInjected.run(now, now, ruleId);
    }

    for (const rawId of input.onDemandReadRuleIds ?? []) {
      if (!ruleExists.get(rawId)) continue;
      const already = Boolean(checkExisting.get(rawId, sessionId));
      const score = input.cueScores?.[rawId] ?? 1;
      const isCrossRepo = crossRepoSet.has(rawId) ? 1 : 0;
      insertEval.run(rawId, sessionId, itemId, 'on_demand_read', score, 1, isCrossRepo, now);
      if (!already) bumpInjected.run(now, now, rawId);
    }
  });

  return listRuleEvaluationsForSession(db, sessionId);
}

function filesOverlapRuleScope(rule: Rule, touchedFiles: string[], detourText: string): boolean {
  const normFiles = touchedFiles.map(normalizePathToken).filter(Boolean);
  const globs = (rule.cueGlobs ?? []).map(normalizePathToken).filter((g) => g.length >= 2);
  if (globs.length > 0) {
    for (const glob of globs) {
      if (normFiles.some((f) => f.includes(glob) || glob.includes(f))) return true;
      if (detourText.includes(glob)) return true;
    }
    return false;
  }
  const scopeTokens = tokenizeSearchText(`${rule.scope ?? ''} ${rule.cue ?? ''} ${rule.title}`).filter(
    (t) => t.length >= 3,
  );
  if (scopeTokens.length === 0) return normFiles.length > 0;
  const hay = `${normFiles.join(' ')} ${detourText}`;
  return scopeTokens.some((tok) => hay.includes(tok));
}

const ATTRIBUTION_SYSTEM_PROMPT = `You are a causal rule-attribution reviewer. Compare the coding session's real execution trajectory (forensic brief, detours, adversarial review findings, and final changed files) against each triggered project rule, and assign a strict 4-value verdict:
- "helped": edits touched the rule's module, followed its required guardrail, and avoided the failure class cleanly;
- "hurt": following the rule caused a wrong hypothesis, build/test detour, review block, or human rollback;
- "confounded": multiple rules overlapped on the same module or external interruption makes single-rule credit ambiguous (prefer "confounded" whenever uncertain);
- "no_effect": touched adjacent code, but the concrete task was orthogonal to this rule's mechanism.

Return a single JSON object:
{
  "verdicts": [
    { "ruleId": 1, "verdict": "helped | hurt | no_effect | confounded", "evidence": "One-sentence factual citation of touched files, detours, or review findings (<=120 chars)" }
  ]
}`;

export async function evaluateSessionRules(
  db: Db,
  sessionId: string,
  options: {
    transport?: LlmTransport;
    model?: string;
    runId?: string | null;
    forceReevaluate?: boolean;
  } = {},
): Promise<{ evaluated: RuleEvaluation[]; autoRetired: Rule[]; autoNarrowed: Rule[] }> {
  const harvest = db
    .prepare<Record<string, unknown>>('SELECT * FROM session_harvest WHERE session_id = ?')
    .get(sessionId);
  if (!harvest) {
    return {
      evaluated: listRuleEvaluationsForSession(db, sessionId),
      autoRetired: [],
      autoNarrowed: [],
    };
  }

  const evalRows = listRuleEvaluationsForSession(db, sessionId);
  const targets = options.forceReevaluate
    ? evalRows
    : evalRows.filter(
        (e) =>
          e.verdict === 'pending' ||
          harvest.human_outcome === 'rolled_back' ||
          harvest.human_outcome === 'reworked',
      );
  if (targets.length === 0) {
    return { evaluated: evalRows, autoRetired: [], autoNarrowed: [] };
  }

  const rulesMap = new Map<number, Rule>(
    listRules(db, { status: 'all' }).map((r) => [r.id, r]),
  );

  let changedFiles: string[] = [];
  try {
    const parsed = JSON.parse(String(harvest.final_changed_files_json ?? '[]')) as unknown;
    if (Array.isArray(parsed)) changedFiles = parsed.map((f) => String(f));
  } catch {
    changedFiles = [];
  }
  const detourStr = String(harvest.detours_json ?? '[]');
  const reviewStr = String(harvest.review_findings_json ?? '[]');
  const reviewVerdict = harvest.review_verdict ? String(harvest.review_verdict) : null;
  const humanOutcome = String(harvest.human_outcome ?? 'pending');
  const combinedTraceLower = `${changedFiles.join(' ')} ${detourStr} ${reviewStr}`.toLowerCase();

  const now = nowIso();
  const needLlm: Array<{ evalRow: RuleEvaluation; rule: Rule }> = [];

  const applyVerdict = (
    evalRow: RuleEvaluation,
    verdict: RuleEvaluationVerdict,
    evidence: string,
    isFalseTrigger: boolean,
  ) => {
    const prevVerdict = evalRow.verdict;
    db.prepare(
      'UPDATE rule_evaluation SET verdict = ?, evidence = ?, evaluated_at = ? WHERE id = ?',
    ).run(verdict, redactText(evidence).slice(0, 260), now, evalRow.id);

    if (prevVerdict === 'helped') {
      db.prepare('UPDATE rule SET helped_count = MAX(0, helped_count - 1) WHERE id = ?').run(
        evalRow.ruleId,
      );
    } else if (prevVerdict === 'hurt') {
      db.prepare('UPDATE rule SET hurt_count = MAX(0, hurt_count - 1) WHERE id = ?').run(
        evalRow.ruleId,
      );
    } else if (prevVerdict === 'confounded') {
      db.prepare('UPDATE rule SET confounded_count = MAX(0, confounded_count - 1) WHERE id = ?').run(
        evalRow.ruleId,
      );
    }

    if (verdict === 'helped') {
      db.prepare(
        'UPDATE rule SET helped_count = helped_count + 1, last_helped_at = ?, updated_at = ? WHERE id = ?',
      ).run(now, now, evalRow.ruleId);
    } else if (verdict === 'hurt') {
      db.prepare('UPDATE rule SET hurt_count = hurt_count + 1, updated_at = ? WHERE id = ?').run(
        now,
        evalRow.ruleId,
      );
    } else if (verdict === 'confounded') {
      db.prepare(
        'UPDATE rule SET confounded_count = confounded_count + 1, updated_at = ? WHERE id = ?',
      ).run(now, evalRow.ruleId);
    } else if (verdict === 'no_effect') {
      if (isFalseTrigger) {
        db.prepare(
          'UPDATE rule SET false_trigger_count = false_trigger_count + 1, updated_at = ? WHERE id = ?',
        ).run(now, evalRow.ruleId);
      } else {
        db.prepare(
          'UPDATE rule SET in_scope_no_effect_count = in_scope_no_effect_count + 1, updated_at = ? WHERE id = ?',
        ).run(now, evalRow.ruleId);
      }
    }
  };

  // Pass 1: 0-Token deterministic attribution
  for (const ev of targets) {
    const rule = rulesMap.get(ev.ruleId);
    if (!rule) continue;

    if (rule.status === 'retired' && rule.retiredReason) {
      applyVerdict(
        ev,
        'hurt',
        `Rule was manually retired during session (${rule.retiredReason})`,
        false,
      );
      continue;
    }

    const overlaps = filesOverlapRuleScope(rule, changedFiles, combinedTraceLower);
    if (!overlaps && ev.mountTier === 'inline' && !ev.isCrossRepo) {
      applyVerdict(
        ev,
        'no_effect',
        `Changed files (${changedFiles.slice(0, 3).join(', ') || 'none'}) did not touch rule scope; counted as false keyword trigger`,
        true,
      );
      continue;
    }

    if (humanOutcome === 'rolled_back') {
      applyVerdict(
        ev,
        targets.length > 1 ? 'confounded' : 'hurt',
        targets.length > 1
          ? 'Session changes were rolled back by user; marked confounded across multiple rules'
          : 'Session changes touching this rule scope were rolled back by user; marked hurt',
        false,
      );
      continue;
    }

    if (humanOutcome === 'reworked' && ev.verdict === 'helped') {
      applyVerdict(
        ev,
        'confounded',
        'Subsequent rework occurred on this item; downgraded prior helped verdict to confounded',
        false,
      );
      continue;
    }

    // Cross-repo contract rules whose host-repo cueGlobs naturally do not match primary-repo files
    // remain pending (never penalized with false_trigger or zero-LLM no_effect decay).
    if (!overlaps && ev.isCrossRepo) {
      continue;
    }

    needLlm.push({ evalRow: ev, rule });
  }

  // Pass 2: Optional Brain LLM or 0-Token deterministic trajectory fallback
  if (needLlm.length > 0) {
    let transport = options.transport;
    let model = options.model ?? 'gpt-4o-mini';
    if (!transport) {
      const ai = readInstallation().config?.ai;
      const cfg = ai
        ? aiConfigOf(ai, {
            source: 'navmark_brain',
            feature: 'rule_attribution',
            runId: options.runId ?? undefined,
            targetRef: sessionId,
          })
        : null;
      if (cfg) {
        transport = createAiTransport({ ...cfg, timeoutMs: 45_000 });
        model = cfg.model;
      }
    }

    if (transport) {
      const rulesPrompt = needLlm
        .map(
          ({ rule, evalRow }) =>
            `- ruleId=${rule.id} (${evalRow.mountTier}) title: ${redactText(rule.title)} | cue: ${redactText(rule.cue || '')} | mechanism: ${redactText(rule.mechanism)} | action: ${redactText(rule.action)}`,
        )
        .join('\n');
      const trajectorySummary = [
        `Session: ${sessionId} (item: ${String(harvest.item_id ?? 'none')}, project: ${String(harvest.project_key ?? 'unknown')})`,
        `Human outcome: ${humanOutcome} | Review verdict: ${reviewVerdict ?? 'none'} | Rework commits: ${String(harvest.rework_commits_count ?? 0)}`,
        `Final changed files: ${changedFiles.slice(0, 20).join(', ') || 'none'}`,
        harvest.forensic_brief_json
          ? `Forensic brief: ${redactText(String(harvest.forensic_brief_json)).slice(0, 600)}`
          : '',
        `Detours: ${redactText(detourStr).slice(0, 700)}`,
        `Review findings: ${redactText(reviewStr).slice(0, 700)}`,
      ]
        .filter(Boolean)
        .join('\n');

      try {
        const res = await transport({
          model,
          messages: [
            { role: 'system', content: ATTRIBUTION_SYSTEM_PROMPT },
            {
              role: 'user',
              content: `### Triggered Rules\n${rulesPrompt}\n\n### Session Trajectory\n${trajectorySummary}`,
            },
          ],
          maxTokens: 4096,
        });
        const start = res.text.indexOf('{');
        const end = res.text.lastIndexOf('}');
        const parsed =
          start >= 0 && end > start
            ? (JSON.parse(res.text.slice(start, end + 1)) as Record<string, unknown>)
            : {};
        const verdicts = Array.isArray(parsed.verdicts) ? parsed.verdicts : [];
        const byRuleId = new Map<number, { verdict: RuleEvaluationVerdict; evidence: string }>();
        for (const v of verdicts) {
          if (!v || typeof v !== 'object') continue;
          const rec = v as Record<string, unknown>;
          const rid = Number(rec.ruleId);
          const rawV = String(rec.verdict ?? '').trim();
          const validV: RuleEvaluationVerdict =
            rawV === 'helped' || rawV === 'hurt' || rawV === 'no_effect' || rawV === 'confounded'
              ? rawV
              : 'confounded';
          byRuleId.set(rid, {
            verdict: validV,
            evidence: String(rec.evidence ?? 'LLM trajectory comparison'),
          });
        }
        for (const { evalRow } of needLlm) {
          const decided = byRuleId.get(evalRow.ruleId) ?? {
            verdict: needLlm.length > 1 ? 'confounded' : 'no_effect',
            evidence: 'Trajectory showed no single-rule causal signal',
          };
          applyVerdict(evalRow, decided.verdict, decided.evidence, false);
        }
      } catch (err) {
        if (err instanceof TokenBudgetExceededError) throw err;
        for (const { evalRow } of needLlm) {
          applyVerdict(
            evalRow,
            'confounded',
            'Attribution LLM call failed; conservatively marked confounded',
            false,
          );
        }
      }
    } else {
      // Abolished default `helped` whitewashing in Zero-LLM mode:
      // without causal evidence from blind judge or verified feedback, conservatively mark `confounded` / `no_effect`.
      for (const { evalRow } of needLlm) {
        const fallbackVerdict: RuleEvaluationVerdict =
          needLlm.length > 1 ? 'confounded' : 'no_effect';
        applyVerdict(
          evalRow,
          fallbackVerdict,
          'Deterministic trajectory attribution (Zero-LLM mode: no unverified helped credit)',
          false,
        );
      }
    }
  }

  const darwin = enforceRuleDarwinism(db, { runId: options.runId });
  return {
    evaluated: listRuleEvaluationsForSession(db, sessionId),
    autoRetired: darwin.autoRetired,
    autoNarrowed: darwin.autoNarrowed,
  };
}

/**
 * Single writer for externally-submitted rule verdicts (MCP `navmark_feedback`, Web retire).
 *
 * Every caller MUST go through here: it upserts the `rule_evaluation` row and adjusts the rule
 * counters as a DELTA (roll back whatever the previous verdict contributed, then apply the new
 * one). Blind `col = col + 1` writes double-count on repeated calls for the same
 * `(rule_id, session_id)` and let a stale `helped` credit survive a flip to `hurt`, which is
 * exactly the state `enforceRuleDarwinism` fast-kills on.
 */
export function applyRuleVerdict(
  db: Db,
  input: {
    ruleId: number;
    sessionId: string;
    verdict: Exclude<RuleEvaluationVerdict, 'pending'>;
    evidence: string;
    itemId?: string | null;
    isFalseTrigger?: boolean;
    mountTier?: RuleMountTier;
  },
): { applied: boolean; previousVerdict: RuleEvaluationVerdict | null; ruleExists: boolean } {
  const { ruleId, sessionId, verdict } = input;
  if (!Number.isInteger(ruleId) || ruleId <= 0) {
    throw new Error(`Invalid rule id: ${ruleId}`);
  }
  if (!sessionId.trim()) {
    throw new Error('sessionId is required');
  }

  const ruleExists = Boolean(
    db.prepare<{ id: number }>('SELECT id FROM rule WHERE id = ? LIMIT 1').get(ruleId),
  );
  if (!ruleExists) {
    return { applied: false, previousVerdict: null, ruleExists: false };
  }

  const now = nowIso();
  const evidence = redactText(input.evidence).slice(0, 260);
  const mountTier: RuleMountTier = input.mountTier ?? 'on_demand_read';

  return withTx(db, () => {
    const existing = db
      .prepare<{ id: number; verdict: string }>(
        'SELECT id, verdict FROM rule_evaluation WHERE rule_id = ? AND session_id = ? LIMIT 1',
      )
      .get(ruleId, sessionId);

    const prevVerdict = (existing?.verdict as RuleEvaluationVerdict | undefined) ?? null;
    // Re-submitting the same verdict is a no-op: never count the same session twice.
    if (existing && prevVerdict === verdict) {
      return { applied: false, previousVerdict: prevVerdict, ruleExists: true };
    }

    if (existing) {
      db.prepare(
        'UPDATE rule_evaluation SET verdict = ?, evidence = ?, evaluated_at = ? WHERE id = ?',
      ).run(verdict, evidence, now, existing.id);
    } else {
      db.prepare(
        `INSERT INTO rule_evaluation (rule_id, session_id, item_id, mount_tier, cue_score, actually_read, verdict, evidence, evaluated_at, created_at)
         VALUES (?, ?, ?, ?, 2, 1, ?, ?, ?, ?)`,
      ).run(ruleId, sessionId, input.itemId ?? null, mountTier, verdict, evidence, now, now);
    }

    // Roll back the previous verdict's contribution before applying the new one.
    if (prevVerdict !== null) {
      if (prevVerdict === 'helped') {
        db.prepare('UPDATE rule SET helped_count = MAX(0, helped_count - 1) WHERE id = ?').run(ruleId);
      } else if (prevVerdict === 'hurt') {
        db.prepare('UPDATE rule SET hurt_count = MAX(0, hurt_count - 1) WHERE id = ?').run(ruleId);
      } else if (prevVerdict === 'confounded') {
        db.prepare('UPDATE rule SET confounded_count = MAX(0, confounded_count - 1) WHERE id = ?').run(
          ruleId,
        );
      } else if (prevVerdict === 'no_effect') {
        db.prepare(
          'UPDATE rule SET false_trigger_count = MAX(0, false_trigger_count - 1), in_scope_no_effect_count = MAX(0, in_scope_no_effect_count - 1) WHERE id = ?',
        ).run(ruleId);
      }
    }

    if (verdict === 'helped') {
      db.prepare(
        'UPDATE rule SET helped_count = helped_count + 1, last_helped_at = ?, updated_at = ? WHERE id = ?',
      ).run(now, now, ruleId);
    } else if (verdict === 'hurt') {
      db.prepare('UPDATE rule SET hurt_count = hurt_count + 1, updated_at = ? WHERE id = ?').run(
        now,
        ruleId,
      );
    } else if (verdict === 'confounded') {
      db.prepare(
        'UPDATE rule SET confounded_count = confounded_count + 1, updated_at = ? WHERE id = ?',
      ).run(now, ruleId);
    } else if (verdict === 'no_effect') {
      const col = input.isFalseTrigger ? 'false_trigger_count' : 'in_scope_no_effect_count';
      db.prepare(`UPDATE rule SET ${col} = ${col} + 1, updated_at = ? WHERE id = ?`).run(now, ruleId);
    }

    return { applied: true, previousVerdict: prevVerdict, ruleExists: true };
  });
}

function deriveNarrowGlobsFromSourceBugs(db: Db, sourceBugs: string[]): string[] {
  if (sourceBugs.length === 0) return [];
  const placeholders = sourceBugs.map(() => '?').join(',');
  const globs = new Set<string>();
  try {
    const harvestRows = db
      .prepare<{ final_changed_files_json: string }>(
        `SELECT final_changed_files_json FROM session_harvest WHERE item_id IN (${placeholders})`,
      )
      .all(...sourceBugs);
    for (const r of harvestRows) {
      for (const f of JSON.parse(r.final_changed_files_json || '[]') as string[]) {
        const clean = String(f).replace(/\\/g, '/').trim();
        if (clean) globs.add(clean);
      }
    }
    if (globs.size === 0) {
      const sessionRows = db
        .prepare<{ changed_files_json: string }>(
          `SELECT changed_files_json FROM agent_session WHERE item_id IN (${placeholders})`,
        )
        .all(...sourceBugs);
      for (const r of sessionRows) {
        for (const f of JSON.parse(r.changed_files_json || '[]') as string[]) {
          const clean = String(f).replace(/\\/g, '/').trim();
          if (clean) globs.add(clean);
        }
      }
    }
  } catch {
    return [];
  }
  return sanitizeCueGlobs([...globs], 8);
}

function areAllRuleCodeRefsDeleted(db: Db, rule: Rule): boolean {
  const refs = rule.codeRefs ?? [];
  if (refs.length === 0) return false;
  const projectKey = rule.projectKey ?? rule.projectKeys?.[0];
  if (!projectKey) return false;
  const proj = db
    .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
    .get(projectKey);
  if (!proj) return false;
  const checkouts = readableCheckouts(db, proj.id);
  if (checkouts.length === 0) return false;
  return refs.every((ref) => {
    const refProjKey = ref.projectKey ?? projectKey;
    const refProj =
      refProjKey === projectKey
        ? proj
        : db.prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?').get(refProjKey);
    const refCheckouts = refProj ? readableCheckouts(db, refProj.id) : checkouts;
    if (refCheckouts.length === 0) return false;
    return refCheckouts.every((co) => fileDigest(co.root, ref.path) === null);
  });
}

export function enforceRuleDarwinism(
  db: Db,
  options: { runId?: string | null } = {},
): { autoRetired: Rule[]; autoNarrowed: Rule[] } {
  const activeRules = listRules(db, { status: 'active' });
  const autoRetired: Rule[] = [];
  const autoNarrowed: Rule[] = [];

  for (const rule of activeRules) {
    const helped = rule.helpedCount ?? 0;
    const hurt = rule.hurtCount ?? 0;
    const falseTriggers = rule.falseTriggerCount ?? 0;
    const inScopeNoEffect = rule.inScopeNoEffectCount ?? 0;

    // Require >=2 hurt hits for automated signals, OR >=1 hurt with helped=0 backed by an
    // explicit human rollback/rework/feedback record; never tombstone-lock so retired rules
    // remain undoable/recoverable if misattributed.
    const hasHumanBackedHurt =
      hurt >= 1 &&
      helped === 0 &&
      Boolean(
        db
          .prepare<{ hit: number }>(
            `SELECT 1 AS hit
               FROM rule_evaluation re
               LEFT JOIN session_harvest sh ON sh.session_id = re.session_id
              WHERE re.rule_id = ?
                AND re.verdict = 'hurt'
                AND (
                  sh.human_outcome IN ('rolled_back', 'reworked')
                  OR re.session_id LIKE 'human:%'
                  OR EXISTS (
                    SELECT 1 FROM session_memory_eval sme
                     WHERE sme.asset_kind = 'rule'
                       AND sme.asset_id = CAST(re.rule_id AS TEXT)
                       AND sme.session_id = re.session_id
                       AND sme.eval_source = 'user_feedback'
                  )
                )
              LIMIT 1`,
          )
          .get(rule.id),
      );

    if (hurt >= 2 || hasHumanBackedHurt) {
      const reason = `Empirical attribution showed negative impact (hurt=${hurt}, helped=${helped}); auto-retired`;
      const retired = retireRule(db, rule.id, 'ai', reason, {
        lockTombstone: false,
        recordAudit: false,
      });
      autoRetired.push(retired);
      recordAutomationStep(db, {
        runId: options.runId,
        stage: 'decide',
        module: 'experience',
        action: 'auto_retire_hurt_rule',
        targetKind: 'rule',
        targetId: `RULE-${rule.id}`,
        title: `Auto-retired harmful rule #${rule.id}: ${rule.title}`,
        reason,
        undoPayload: { kind: 'rule_status', ruleId: rule.id, previousRuleStatus: 'active' },
        status: 'ok',
      });
      continue;
    }

    if (helped === 0 && areAllRuleCodeRefsDeleted(db, rule)) {
      const reason =
        'All referenced source files in this rule were removed from primary checkout; auto-retired';
      const retired = retireRule(db, rule.id, 'ai', reason, {
        lockTombstone: false,
        recordAudit: false,
      });
      autoRetired.push(retired);
      recordAutomationStep(db, {
        runId: options.runId,
        stage: 'decide',
        module: 'experience',
        action: 'auto_retire_stale_code_rule',
        targetKind: 'rule',
        targetId: `RULE-${rule.id}`,
        title: `Auto-retired stale code rule #${rule.id}: ${rule.title}`,
        reason,
        undoPayload: { kind: 'rule_status', ruleId: rule.id, previousRuleStatus: 'active' },
        status: 'ok',
      });
      continue;
    }

    if (inScopeNoEffect >= 10 && helped === 0) {
      const reason = `Triggered in-scope ${inScopeNoEffect} times with zero positive signal (helped=0); auto-retired to reclaim context budget`;
      const retired = retireRule(db, rule.id, 'ai', reason, {
        lockTombstone: false,
        recordAudit: false,
      });
      autoRetired.push(retired);
      recordAutomationStep(db, {
        runId: options.runId,
        stage: 'decide',
        module: 'experience',
        action: 'auto_retire_no_effect_rule',
        targetKind: 'rule',
        targetId: `RULE-${rule.id}`,
        title: `Auto-retired zero-utility rule #${rule.id}: ${rule.title}`,
        reason,
        undoPayload: { kind: 'rule_status', ruleId: rule.id, previousRuleStatus: 'active' },
        status: 'ok',
      });
      continue;
    }

    if (falseTriggers >= 5 && sanitizeCueGlobs(rule.cueGlobs, 16).length === 0) {
      const derivedGlobs = deriveNarrowGlobsFromSourceBugs(db, rule.sourceBugs);
      const scopeGlobs = extractNarrowTokensFromScope(rule.scope, 6);
      const nextGlobs = derivedGlobs.length > 0 ? derivedGlobs : scopeGlobs;
      if (nextGlobs.length > 0) {
        const updated = updateRuleCue(db, rule.id, {
          cueGlobs: nextGlobs,
          note: `Auto-bound narrow path/symbol globs [${nextGlobs.join(', ')}] after ${falseTriggers} false inline triggers`,
        });
        autoNarrowed.push(updated);
        recordAutomationStep(db, {
          runId: options.runId,
          stage: 'decide',
          module: 'experience',
          action: 'auto_narrow_rule_cue',
          targetKind: 'rule',
          targetId: `RULE-${rule.id}`,
          title: `Auto-narrowed trigger globs for rule #${rule.id}`,
          reason: `Bound globs: ${nextGlobs.join(', ')}`,
          status: 'ok',
        });
      }
    }
  }

  return { autoRetired, autoNarrowed };
}
