/**
 * Experience distillation & narrow-cue rule synthesis engine (`experienceDistill.ts`).
 *
 * Supports BOTH:
 * 1. Zero-LLM deterministic ingestion (`recordStructuredRootCause`, `registerDeterministicRule`,
 *    deterministic multi-bug rule derivation + Darwinian evaluation + negative sample consolidation).
 * 2. Optional Brain LLM distillation (`distillBugRootCause`, `reviewPendingCandidateRules`,
 *    `synthesizeCandidateRules`, `distillExperienceBatch`) when `ai.mode` is enabled.
 */

import { createHash } from 'node:crypto';

import { readMeta, writeMeta, type Db } from '../db/index.js';
import { tokenizeSearchText } from '../indexer/chunks.js';
import type { LlmTransport } from '../indexer/summarize.js';
import {
  aiConfigOf,
  createAiTransport,
  TokenBudgetExceededError,
  UpstreamQuotaExceededError,
} from './aiProvider.js';
import {
  activeTuningPoliciesPromptBlock,
  finishAutomationRun,
  getDailyTokenLimit,
  isUpstreamQuotaTripped,
  recordAutomationStep,
  startAutomationRun,
  todayBrainTokensUsed,
} from './automationAudit.js';
import { parseCodeCitations, resolveCodeCitationsIn } from './codeProbe.js';
import {
  consolidateNegativeSamples,
  negativeSamplesPromptBlock,
  type RegisteredConsolidationRule,
} from './correctionLoop.js';
import { nowIso } from './ids.js';
import { readInstallation } from './installation.js';
import { getItemDetail } from './items.js';
import { redactText, stripPromptControlChars, wrapUntrustedSource } from './projectKey.js';
import { enforceRuleDarwinism, evaluateSessionRules } from './ruleAttribution.js';
import {
  confirmRule,
  createRootCause,
  createRule,
  isRuleTombstoned,
  listRootCauses,
  listRules,
  retireRule,
  rootCausesForItem,
  sanitizeCueGlobs,
} from './rules.js';
import type {
  Actor,
  RootCause,
  RootCauseState,
  Rule,
  RuleCodeRef,
  RuleDimension,
  RulePropagation,
} from './types.js';

export const EXPERIENCE_RULES_HEADING = '## Confirmed Project Guardrail Rules';
export const EXPERIENCE_PROMPT_MAX_RULES = 4;
export const EXPERIENCE_PROMPT_MAX_CHARS = 900;

export interface ExperiencePromptOptions {
  queryText?: string | null;
  maxRules?: number;
  maxChars?: number;
}

export interface DistillOptions {
  transport?: LlmTransport;
  model?: string;
  runId?: string | null;
  limit?: number;
  concurrency?: number;
  includeOpenFixed?: boolean;
  triggerSource?: 'manual' | 'poll' | 'worker';
  reviewExistingCandidates?: boolean;
  extraPromptGuidance?: string | null;
  resolvePluginGuidance?: (projectKey: string) => Promise<string | null> | string | null;
  pluginConsolidationRules?: readonly RegisteredConsolidationRule[];
}

export interface DistillBatchResult {
  runId: string;
  scannedBugs: number;
  createdRootCauses: RootCause[];
  createdRules: Rule[];
  autoActivatedRules: Rule[];
  autoRetiredRules: Rule[];
  skipped: number;
  failed: number;
  budgetExceeded: boolean;
}

/**
 * Zero-LLM structured root cause recording (used by MCP `navmark_record_root_cause` & CLI).
 */
export function recordStructuredRootCause(
  db: Db,
  input: {
    bugItemId: string;
    category: string;
    mechanism: string;
    scope?: string;
    avoidance?: string;
    verification?: string;
    state?: RootCauseState;
    actor?: Actor;
  },
): RootCause {
  const detail = getItemDetail(db, input.bugItemId);
  const existing = rootCausesForItem(db, detail.id);
  const hasAttestedPass = (detail.verificationChecks ?? []).some(
    (v) =>
      v.result === 'passed' &&
      (v.attestationTier === 'host_attested' ||
        v.attestationTier === 'hook_attested' ||
        v.attestationTier === 'human'),
  );
  const defaultState: RootCauseState =
    detail.status === 'released' || hasAttestedPass ? 'auto_verified' : 'draft';
  return createRootCause(db, {
    bugItemId: detail.id,
    category: redactText(input.category).trim().slice(0, 80),
    mechanism: redactText(input.mechanism).trim().slice(0, 300),
    scope: input.scope ? redactText(input.scope).trim().slice(0, 160) : undefined,
    avoidance: input.avoidance ? redactText(input.avoidance).trim().slice(0, 300) : undefined,
    verification: input.verification
      ? redactText(input.verification).trim().slice(0, 260)
      : undefined,
    state: input.state ?? defaultState,
    replaceId: existing[0]?.state !== 'confirmed' ? existing[0]?.id : undefined,
    actor: input.actor ?? 'mcp',
  });
}

/**
 * Zero-LLM deterministic narrow-cue rule creation with `codeProbe` verification & tombstone check.
 */
export function registerDeterministicRule(
  db: Db,
  input: {
    projectKey?: string | null;
    dimension?: RuleDimension;
    propagation?: RulePropagation;
    title: string;
    cue: string;
    cueGlobs?: string[];
    mechanism: string;
    action: string;
    scope?: string;
    sourceBugs?: string[];
    evidence?: string;
    status?: 'candidate' | 'active';
    actor?: Actor;
  },
): Rule {
  const projectKey = input.projectKey?.trim() || null;
  let verifiedCodeRefs: RuleCodeRef[] = [];
  if (projectKey) {
    const projRow = db
      .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
      .get(projectKey);
    if (projRow) {
      const citations = parseCodeCitations(`${input.mechanism}\n${input.action}`);
      if (citations.length > 0) {
        const resolved = resolveCodeCitationsIn(db, projRow.id, citations);
        if (!resolved.error && resolved.refs.length > 0) {
          verifiedCodeRefs = resolved.refs.map((r) => ({
            projectKey: r.projectKey,
            path: r.path,
            line: r.line,
            fileDigest: r.fileDigest,
          }));
        }
      }
    }
  }
  return createRule(db, {
    projectKey,
    dimension: input.dimension ?? 'dom',
    propagation: input.propagation ?? 'local',
    title: redactText(input.title).trim().slice(0, 100),
    cue: redactText(input.cue).trim().slice(0, 140),
    cueGlobs: (input.cueGlobs ?? []).map((g) => redactText(g).trim().slice(0, 80)),
    codeRefs: verifiedCodeRefs,
    mechanism: redactText(input.mechanism).trim().slice(0, 260),
    action: redactText(input.action).trim().slice(0, 300),
    scope: input.scope ? redactText(input.scope).trim().slice(0, 120) : undefined,
    confidence: input.status === 'active' ? 'high' : 'medium',
    sourceBugs: input.sourceBugs ?? [],
    evidence: input.evidence ? redactText(input.evidence).trim().slice(0, 400) : undefined,
    status: input.status ?? 'active',
    actor: input.actor ?? 'human',
  });
}

const ROOT_CAUSE_SYSTEM_PROMPT = `You are a principal software architect distilling resolved bug items into reusable engineering root-cause records.
Given the bug title, description, latest progress, linked repositories, and agent trajectory harvest, output a single JSON object:
{
  "extractable": true/false,
  "category": "State/Lifecycle | Rendering/Media | Auth/Security | Cache/Storage | Concurrency/Race | Build/Config | API/Contract | Third-Party SDK | Tooling/Automation",
  "mechanism": "Concrete underlying technical failure mechanism and trigger condition (no generic platitudes, <=140 chars)",
  "scope": "Specific module or subsystem scope",
  "avoidance": "Concrete, executable engineering check to prevent recurrence (<=140 chars)",
  "verification": "Regression test or negative case verification step (<=120 chars)"
}
Rules:
- Set extractable=false when materials describe only a user symptom with zero technical cause or fix signal.
- Never fabricate filenames, line numbers, or symbols not grounded in the provided materials.`;

const RULE_SYNTHESIS_SYSTEM_PROMPT = `You are a principal software architect synthesizing high-signal, narrow-cue project guardrail rules (INV / DOM) for a SINGLE repository from verified bug root causes.
High-confidence rules with concrete narrow cues auto-activate immediately; generic textbook advice is strictly rejected.
Output a single JSON object:
{
  "rules": [
    {
      "dimension": "dom | inv",
      "propagation": "local | cross_repo",
      "title": "Concise title naming the exact project pitfall (<=48 chars)",
      "cue": "Required narrow trigger cue (>=8 chars): specify WHICH module/component/callback/boundary mechanism triggers this rule (<=100 chars)",
      "cueGlobs": ["relative path fragment or core symbol, e.g. src/db/driver.ts, DatabaseSync"],
      "mechanism": "Concrete failure mechanism in this repository (<=140 chars)",
      "scope": "Module or subsystem in this repository (<=60 chars)",
      "action": "Mandatory check when editing matching code (<=150 chars; cite [code:path:line] if verified)",
      "sourceBugs": ["BUG-0001"],
      "evidence": "One sentence linking sourceBugs or trajectory detours to this rule",
      "confidence": "high | medium | low"
    }
  ]
}
Hard constraints:
1. NEVER emit generic textbook advice ("check null", "add logging", "handle concurrency") or unowned GLOBAL catch-all rules. Return {"rules":[]} if bugs share no concrete project-specific mechanism.
2. Mark propagation="cross_repo" ONLY when this single-project rule defines an external boundary contract that constrains related host/plugin/downstream repositories (e.g. manifest/Info.plist permissions, min OS version, native container lifecycle/orientation/camera/audio bridge, public RPC/MethodChannel/schema contracts). Otherwise ALWAYS set propagation="local".
3. Mark confidence="high" ONLY when anchored to specific components, protocols, or build invariants of this repository with a concrete non-empty narrow cue (>=8 chars).
4. Never duplicate existing active rules or resurrect retired tombstones. sourceBugs must come strictly from input bugItemIds.
5. Maximum 3 rules per repository.`;

const CANDIDATE_REVIEW_SYSTEM_PROMPT = `You are reviewing candidate rules to decide which auto-activate and which retire.
Output a single JSON object:
{
  "decisions": [
    {
      "id": 1,
      "decision": "activate | retire",
      "confidence": "high | medium | low",
      "reason": "One-sentence justification (<=100 chars)"
    }
  ]
}
Retire vague multi-project/GLOBAL catch-all rules, generic textbook platitudes, duplicates, or medium/low confidence entries. Activate only high-confidence single-project rules (including single-project boundary contracts with propagation="cross_repo") that have concrete narrow module/mechanism cues (>=8 chars) and executable actions.`;

function parseJsonObject(raw: string): Record<string, unknown> {
  let text = raw.trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('No JSON object found in model output');
  const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Model output root must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function buildTransport(
  options: DistillOptions,
  feature: string,
  targetRef?: string,
): { transport: LlmTransport; model: string } | null {
  if (options.transport) {
    return { transport: options.transport, model: options.model ?? 'gpt-4o-mini' };
  }
  const ai = readInstallation().config?.ai;
  const cfg = ai
    ? aiConfigOf(ai, {
        source: 'navmark_brain',
        feature,
        runId: options.runId ?? undefined,
        targetRef,
      })
    : null;
  if (!cfg) return null;
  return {
    transport: createAiTransport({ ...cfg, timeoutMs: 60_000 }),
    model: options.model ?? cfg.model,
  };
}

export async function distillBugRootCause(
  db: Db,
  bugItemId: string,
  options: DistillOptions & { forceRedistill?: boolean } = {},
): Promise<RootCause | null> {
  const detail = getItemDetail(db, bugItemId);
  if (detail.kind !== 'bug') return null;

  let harvestRows: Array<{
    session_id: string;
    forensic_brief_json: string | null;
    review_verdict: string | null;
    review_findings_json: string;
    rework_commits_count: number;
    detours_json: string;
    commit_shas_json: string;
    final_changed_files_json: string;
    commands_ran_json: string;
    human_outcome: string;
    distilled_digest: string;
  }> = [];
  try {
    harvestRows = db
      .prepare<typeof harvestRows[number]>(
        `SELECT session_id, forensic_brief_json, review_verdict, review_findings_json,
                rework_commits_count, detours_json, commit_shas_json, final_changed_files_json,
                commands_ran_json, human_outcome, distilled_digest
           FROM session_harvest
          WHERE item_id = ?
          ORDER BY updated_at DESC
          LIMIT 3`,
      )
      .all(detail.id);
  } catch {
    harvestRows = [];
  }

  const sessionNotes = db
    .prepare<{ title: string; branch: string | null; last_assistant_message: string }>(
      `SELECT title, branch, last_assistant_message
         FROM agent_session
        WHERE item_id = ? AND last_assistant_message IS NOT NULL
        ORDER BY COALESCE(external_updated_at, updated_at) DESC
        LIMIT 3`,
    )
    .all(detail.id)
    .map(
      (r) =>
        `- Session[${r.branch ?? '-'}] ${redactText(r.title)}: ${redactText(r.last_assistant_message).slice(0, 600)}`,
    );

  const trajectoryDigest = createHash('sha256')
    .update(
      JSON.stringify({
        status: detail.status,
        latestProgress: detail.latestProgress ?? '',
        harvests: harvestRows.map(
          (h) => `${h.session_id}:${h.distilled_digest}:${h.human_outcome}:${h.rework_commits_count}`,
        ),
      }),
    )
    .digest('hex')
    .slice(0, 16);

  const existing = rootCausesForItem(db, bugItemId);
  if (existing.length > 0 && !options.forceRedistill) {
    const top = existing[0]!;
    if (top.state === 'confirmed') return top;
    if (top.trajectoryDigest && top.trajectoryDigest === trajectoryDigest) return top;
    if (!top.trajectoryDigest && harvestRows.length === 0) return top;
  }

  const harvestLines: string[] = [];
  let hasVerifiedExecution = detail.status === 'released';
  for (const h of harvestRows) {
    if (h.human_outcome === 'rolled_back') {
      harvestLines.push(
        `- [Rolled-back session ${h.session_id}] Reverted by user (avoid repeating its false hypothesis): files=${redactText(h.final_changed_files_json).slice(0, 240)}`,
      );
      continue;
    }
    const commits = JSON.parse(h.commit_shas_json || '[]') as unknown[];
    if (commits.length > 0 || h.review_verdict === 'pass' || h.review_verdict === 'conditional') {
      hasVerifiedExecution = true;
    }
    const parts = [
      `Session ${h.session_id} (outcome=${h.human_outcome}, review=${h.review_verdict ?? 'none'}, reworkCommits=${h.rework_commits_count})`,
      h.forensic_brief_json ? `  Forensic brief: ${redactText(h.forensic_brief_json).slice(0, 700)}` : '',
      h.detours_json && h.detours_json !== '[]'
        ? `  Detours: ${redactText(h.detours_json).slice(0, 700)}`
        : '',
      h.review_findings_json && h.review_findings_json !== '[]'
        ? `  Review findings: ${redactText(h.review_findings_json).slice(0, 700)}`
        : '',
      h.final_changed_files_json && h.final_changed_files_json !== '[]'
        ? `  Changed files: ${redactText(h.final_changed_files_json).slice(0, 400)}`
        : '',
    ].filter(Boolean);
    harvestLines.push(wrapUntrustedSource(`session-harvest:${h.session_id}`, parts.join('\n')));
  }

  const progressRevs = detail.revisions
    .filter((r) => r.field === 'latestProgress' && r.newValue)
    .slice(0, 4)
    .map((r) => `- ${redactText(r.newValue ?? '').slice(0, 300)}`);

  const combinedLen =
    (detail.description || '').trim().length +
    (detail.latestProgress || '').trim().length +
    harvestLines.join('').length +
    sessionNotes.join('').length;
  if (combinedLen < 12 && detail.title.trim().length < 15) return null;

  const llm = buildTransport(options, 'experience_distill', detail.id);
  if (!llm) return null;

  const projects = detail.projects.map((p) => p.projectKey).join(', ') || 'unbound';
  const branches = detail.branches.map((b) => b.branchName).join(', ') || 'none';
  const userPrompt = [
    `Bug ID: ${detail.id} (status: ${detail.status})`,
    `Title: ${redactText(detail.title)}`,
    `Projects: ${projects}`,
    `Branches: ${branches}`,
    detail.trackerKey ? `Tracker key: ${detail.trackerKey}` : '',
    detail.description ? `Description: ${redactText(detail.description).slice(0, 1200)}` : '',
    detail.latestProgress ? `Latest progress: ${redactText(detail.latestProgress).slice(0, 1000)}` : '',
    detail.testFocus ? `Test focus: ${redactText(detail.testFocus).slice(0, 400)}` : '',
    ...(harvestLines.length ? ['Structured execution trajectories:', ...harvestLines] : []),
    ...(progressRevs.length ? ['Progress history:', ...progressRevs] : []),
    ...(sessionNotes.length ? ['Linked agent session notes:', ...sessionNotes] : []),
  ]
    .filter(Boolean)
    .join('\n');

  const startedMs = Date.now();
  const res = await llm.transport({
    model: llm.model,
    messages: [
      { role: 'system', content: ROOT_CAUSE_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ],
    maxTokens: 16_384,
  });
  const parsed = parseJsonObject(res.text);
  if (parsed.extractable === false) {
    recordAutomationStep(db, {
      runId: options.runId,
      stage: 'analyze',
      module: 'experience',
      action: 'distill_root_cause_skipped',
      targetKind: 'item',
      targetId: detail.id,
      title: `Skipped ${detail.id} (insufficient engineering root-cause evidence)`,
      model: res.model || llm.model,
      totalTokens: res.usage?.totalTokens ?? 0,
      durationMs: Date.now() - startedMs,
      status: 'skipped',
    });
    return null;
  }

  const category =
    redactText(String(parsed.category ?? 'Engineering')).trim().slice(0, 60) || 'Engineering';
  const mechanism = redactText(String(parsed.mechanism ?? '')).trim().slice(0, 260);
  if (mechanism.length < 8) return null;
  const scope =
    typeof parsed.scope === 'string' && parsed.scope.trim()
      ? redactText(parsed.scope.trim()).slice(0, 140)
      : projects;
  const avoidance =
    typeof parsed.avoidance === 'string' && parsed.avoidance.trim()
      ? redactText(parsed.avoidance.trim()).slice(0, 260)
      : undefined;
  const verification =
    typeof parsed.verification === 'string' && parsed.verification.trim()
      ? redactText(parsed.verification.trim()).slice(0, 220)
      : undefined;

  const targetState: RootCauseState = hasVerifiedExecution ? 'auto_verified' : 'draft';
  const created = createRootCause(db, {
    bugItemId: detail.id,
    category,
    mechanism,
    scope,
    avoidance,
    verification,
    trajectoryDigest,
    state: targetState,
    replaceId: existing[0]?.id,
    actor: 'ai',
  });

  if (harvestRows.length > 0) {
    const markNow = nowIso();
    const updHarvest = db.prepare(
      'UPDATE session_harvest SET distilled_at = ?, updated_at = ? WHERE session_id = ?',
    );
    for (const h of harvestRows) {
      updHarvest.run(markNow, markNow, h.session_id);
    }
  }

  recordAutomationStep(db, {
    runId: options.runId,
    stage: 'decide',
    module: 'experience',
    action: 'distill_root_cause',
    targetKind: 'item',
    targetId: detail.id,
    title: `${existing.length > 0 ? 'Updated' : 'Distilled'} root cause "${category}" (${targetState}) <- ${detail.id}`,
    reason: mechanism,
    evidence: [{ label: 'Avoidance', detail: avoidance ?? 'none' }],
    model: res.model || llm.model,
    totalTokens: res.usage?.totalTokens ?? 0,
    durationMs: Date.now() - startedMs,
    status: 'ok',
  });

  return created;
}

function normalizeConfidence(value: unknown): 'high' | 'medium' | 'low' {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (s === 'high') return 'high';
  if (s === 'medium') return 'medium';
  return 'low';
}

export async function reviewPendingCandidateRules(
  db: Db,
  options: DistillOptions = {},
): Promise<{ activated: Rule[]; retired: Rule[] }> {
  const candidates = listRules(db, { status: 'candidate' });
  if (candidates.length === 0) return { activated: [], retired: [] };

  const activated: Rule[] = [];
  const retired: Rule[] = [];
  const toReview: Rule[] = [];

  for (const rule of candidates) {
    const projectKeys = rule.projectKeys ?? [];
    if (projectKeys.length > 1) {
      const reason = `Multi-project candidate (${projectKeys.length} repos) retired under single-project isolation`;
      const updated = retireRule(db, rule.id, 'ai', reason);
      updated.projectKeys = projectKeys;
      retired.push(updated);
      recordAutomationStep(db, {
        runId: options.runId,
        stage: 'decide',
        module: 'experience',
        action: 'auto_retire_rule',
        targetKind: 'rule',
        targetId: `RULE-${rule.id}`,
        title: `Auto-retired multi-project candidate #${rule.id}: ${rule.title}`,
        reason,
        evidence: [{ label: 'Projects', detail: projectKeys.join(', ') }],
        undoPayload: { kind: 'rule_status', ruleId: rule.id, previousRuleStatus: 'candidate' },
        status: 'ok',
      });
    } else {
      toReview.push(rule);
    }
  }

  if (toReview.length === 0) return { activated, retired };

  const llm = buildTransport(options, 'experience_review', 'candidate_rules');
  if (!llm) return { activated, retired };

  const activeRules = listRules(db, { status: 'active' });
  const activeLines = activeRules.length
    ? activeRules
        .slice(0, 30)
        .map(
          (r) =>
            `- #${r.id} [${(r.projectKeys ?? []).join(',') || r.scope || 'general'}] ${r.title}: ${r.mechanism}`,
        )
        .join('\n')
    : '(none)';

  const candidateLines = toReview
    .map((r) =>
      JSON.stringify({
        id: r.id,
        title: redactText(r.title),
        projectKeys: r.projectKeys ?? [],
        propagation: r.propagation ?? 'local',
        cue: redactText(r.cue ?? ''),
        scope: redactText(r.scope ?? ''),
        mechanism: redactText(r.mechanism),
        action: redactText(r.action),
        sourceBugs: r.sourceBugs,
        evidence: redactText(r.evidence ?? ''),
      }),
    )
    .join('\n');

  const startedMs = Date.now();
  const res = await llm.transport({
    model: llm.model,
    messages: [
      { role: 'system', content: CANDIDATE_REVIEW_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          '### Existing Active Rules',
          activeLines,
          '',
          `### Candidate Rules (${toReview.length})`,
          candidateLines,
        ].join('\n'),
      },
    ],
    maxTokens: 8192,
  });

  const parsed = parseJsonObject(res.text);
  const decisions = Array.isArray(parsed.decisions) ? parsed.decisions : [];
  const byId = new Map<number, Rule>(toReview.map((r) => [r.id, r]));
  const decidedIds = new Set<number>();

  for (const entry of decisions) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === 'number' ? rec.id : Number(rec.id);
    const rule = byId.get(id);
    if (!rule || decidedIds.has(id)) continue;
    decidedIds.add(id);

    const decision =
      typeof rec.decision === 'string' ? rec.decision.trim().toLowerCase() : 'retire';
    const confidence = normalizeConfidence(rec.confidence);
    const reason =
      typeof rec.reason === 'string' && rec.reason.trim()
        ? redactText(rec.reason.trim()).slice(0, 200)
        : decision === 'activate'
          ? 'High-confidence project-specific guardrail rule'
          : 'Insufficient specificity or confidence';

    const hasValidCue = (rule.cue ?? '').trim().length >= 8;
    if (decision === 'activate' && confidence === 'high' && (rule.projectKeys?.length ?? 0) <= 1) {
      if (!hasValidCue) {
        // Keep as candidate waiting for a narrow trigger cue instead of silently activating with empty cue.
        continue;
      }
      const updated = confirmRule(db, rule.id, 'ai');
      updated.projectKeys = rule.projectKeys;
      activated.push(updated);
      recordAutomationStep(db, {
        runId: options.runId,
        stage: 'decide',
        module: 'experience',
        action: 'auto_activate_rule',
        targetKind: 'rule',
        targetId: `RULE-${rule.id}`,
        title: `Auto-activated high-confidence rule #${rule.id}: ${rule.title}`,
        reason,
        evidence: [
          { label: 'Source Bugs', detail: rule.sourceBugs.join(', ') || 'none' },
          { label: 'Action', detail: rule.action },
        ],
        undoPayload: { kind: 'rule_status', ruleId: rule.id, previousRuleStatus: 'candidate' },
        model: res.model || llm.model,
        totalTokens: res.usage?.totalTokens ?? 0,
        durationMs: Date.now() - startedMs,
        status: 'ok',
      });
    } else {
      const updated = retireRule(db, rule.id, 'ai', reason);
      updated.projectKeys = rule.projectKeys;
      retired.push(updated);
      recordAutomationStep(db, {
        runId: options.runId,
        stage: 'decide',
        module: 'experience',
        action: 'auto_retire_rule',
        targetKind: 'rule',
        targetId: `RULE-${rule.id}`,
        title: `Auto-retired low-confidence candidate #${rule.id}: ${rule.title}`,
        reason,
        evidence: [{ label: 'Source Bugs', detail: rule.sourceBugs.join(', ') || 'none' }],
        undoPayload: { kind: 'rule_status', ruleId: rule.id, previousRuleStatus: 'candidate' },
        model: res.model || llm.model,
        totalTokens: res.usage?.totalTokens ?? 0,
        durationMs: Date.now() - startedMs,
        status: 'ok',
      });
    }
  }

  return { activated, retired };
}

export async function synthesizeCandidateRules(
  db: Db,
  options: DistillOptions & { projectKey?: string } = {},
): Promise<Rule[]> {
  const causes = listRootCauses(db, { state: 'all' });
  if (causes.length < 2) return [];

  const llm = buildTransport(options, 'experience_rules', options.projectKey ?? 'rules');
  if (!llm) return [];

  const byProject = new Map<string, RootCause[]>();
  for (const cause of causes) {
    for (const key of cause.projectKeys ?? []) {
      if (options.projectKey && key !== options.projectKey) continue;
      const bucket = byProject.get(key) ?? [];
      bucket.push(cause);
      byProject.set(key, bucket);
    }
  }

  const eligibleProjects = [...byProject.entries()]
    .filter(([, bucket]) => bucket.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 8);
  if (eligibleProjects.length === 0) return [];

  const allRulesSnapshot = listRules(db, { status: 'all' });
  const allExistingRules = allRulesSnapshot.filter(
    (r) => r.status === 'active' || r.status === 'candidate',
  );
  const allRetiredTombstones = allRulesSnapshot.filter(
    (r) => r.status === 'retired' && Boolean(r.negativeFingerprint),
  );
  const created: Rule[] = [];

  for (const [projectKey, projectCauses] of eligibleProjects) {
    const repoName = projectKey.split('/').pop() || projectKey;
    const validBugIds = new Set(projectCauses.map((c) => c.bugItemId));
    const existingForProject = allExistingRules.filter(
      (r) =>
        r.projectKey === projectKey ||
        (r.projectKeys ?? []).includes(projectKey) ||
        scopeMatchesProject(r.scope, projectKey),
    );
    const retiredForProject = allRetiredTombstones.filter(
      (r) => r.projectKey === projectKey || (r.projectKeys ?? []).includes(projectKey),
    );
    const counterExamples = negativeSamplesPromptBlock(db, 'experience', projectKey);
    const tuningGuidance = activeTuningPoliciesPromptBlock(db, 'experience');
    const resolvedGuidanceParts: string[] = [];
    if (options.extraPromptGuidance?.trim()) {
      resolvedGuidanceParts.push(options.extraPromptGuidance.trim());
    }
    if (options.resolvePluginGuidance) {
      try {
        const dynamicGuide = await options.resolvePluginGuidance(projectKey);
        if (typeof dynamicGuide === 'string' && dynamicGuide.trim()) {
          resolvedGuidanceParts.push(dynamicGuide.trim());
        }
      } catch {
        // plugin guidance errors are isolated from rule synthesis
      }
    }
    const pluginGuidanceBlock =
      resolvedGuidanceParts.length > 0
        ? `### Plugin Experience Guidance\n${redactText(resolvedGuidanceParts.join('\n\n')).slice(0, 1800)}`
        : '';
    const projRow = db
      .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
      .get(projectKey);

    const causeLines = projectCauses
      .slice(0, 25)
      .map(
        (c) =>
          `- [${c.bugItemId}] (${c.category}${c.state === 'auto_verified' ? ', verified' : ''}) mechanism: ${redactText(c.mechanism)} | scope: ${redactText(c.scope ?? repoName)} | avoidance: ${redactText(c.avoidance ?? 'none')}`,
      )
      .join('\n');

    const existingLines = existingForProject.length
      ? existingForProject.map((r) => `- #${r.id} [${r.status}] ${r.title}: ${r.mechanism}`).join('\n')
      : '(none)';
    const retiredLines = retiredForProject.length
      ? retiredForProject
          .slice(0, 10)
          .map(
            (r) =>
              `- [Retired Tombstone — Do Not Regenerate] ${r.title}: ${r.mechanism}${r.retiredReason ? ` (reason: ${r.retiredReason})` : ''}`,
          )
          .join('\n')
      : '';

    const startedMs = Date.now();
    let res: Awaited<ReturnType<LlmTransport>>;
    try {
      res = await llm.transport({
        model: llm.model,
        messages: [
          { role: 'system', content: RULE_SYNTHESIS_SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              `### Target Project: ${projectKey} (repo: ${repoName})`,
              '',
              '### Existing Rules (Do Not Duplicate)',
              existingLines,
              ...(retiredLines ? ['', '### Retired Tombstones', retiredLines] : []),
              ...(counterExamples ? ['', counterExamples] : []),
              ...(tuningGuidance ? ['', tuningGuidance] : []),
              ...(pluginGuidanceBlock ? ['', pluginGuidanceBlock] : []),
              '',
              `### Project Bug Root Causes (${projectCauses.length})`,
              causeLines,
            ].join('\n'),
          },
        ],
        maxTokens: 16_384,
      });
    } catch (err) {
      if (err instanceof TokenBudgetExceededError) throw err;
      recordAutomationStep(db, {
        runId: options.runId,
        stage: 'analyze',
        module: 'experience',
        action: 'synthesize_candidate_rules_failed',
        targetKind: 'project',
        targetId: projectKey,
        title: `Rule synthesis failed for ${repoName} (skipped)`,
        reason: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedMs,
        status: 'failed',
      });
      continue;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = parseJsonObject(res.text);
    } catch (err) {
      recordAutomationStep(db, {
        runId: options.runId,
        stage: 'analyze',
        module: 'experience',
        action: 'synthesize_candidate_rules_failed',
        targetKind: 'project',
        targetId: projectKey,
        title: `Invalid JSON output during rule synthesis for ${repoName}`,
        reason: err instanceof Error ? err.message : String(err),
        model: res.model || llm.model,
        totalTokens: res.usage?.totalTokens ?? 0,
        durationMs: Date.now() - startedMs,
        status: 'failed',
      });
      continue;
    }

    const rawRules = Array.isArray(parsed.rules) ? parsed.rules : [];
    const createdForProject: Rule[] = [];
    let skippedLowConfidence = 0;

    for (const entry of rawRules.slice(0, 3)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const confidence = normalizeConfidence(rec.confidence);
      if (confidence !== 'high') {
        skippedLowConfidence += 1;
        continue;
      }

      const title = redactText(String(rec.title ?? '')).trim().slice(0, 100);
      const mechanism = redactText(String(rec.mechanism ?? '')).trim().slice(0, 260);
      const action = redactText(String(rec.action ?? '')).trim().slice(0, 300);
      if (!title || !mechanism || !action) continue;

      if (isRuleTombstoned(db, projectKey, mechanism).tombstoned) {
        skippedLowConfidence += 1;
        continue;
      }

      const rawDim =
        typeof rec.dimension === 'string' ? rec.dimension.trim().toLowerCase() : 'dom';
      const dimension: RuleDimension = rawDim === 'inv' ? 'inv' : 'dom';
      const rawPropagation =
        typeof rec.propagation === 'string' ? rec.propagation.trim().toLowerCase() : 'local';
      const propagation: RulePropagation =
        rawPropagation === 'cross_repo' ? 'cross_repo' : 'local';
      const rawScope =
        typeof rec.scope === 'string' && rec.scope.trim()
          ? redactText(rec.scope.trim()).slice(0, 100)
          : '';
      const scope = rawScope
        ? rawScope.toLowerCase().includes(repoName.toLowerCase())
          ? rawScope
          : `${repoName} · ${rawScope}`
        : repoName;
      const cue =
        typeof rec.cue === 'string' ? redactText(rec.cue.trim()).slice(0, 140) : '';
      const hasValidCue = cue.length >= 8;
      const cueGlobs = Array.isArray(rec.cueGlobs)
        ? sanitizeCueGlobs(
            rec.cueGlobs
              .filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
              .map((g) => redactText(g.trim()).slice(0, 80)),
            10,
          )
        : [];
      const baseEvidence =
        typeof rec.evidence === 'string' && rec.evidence.trim()
          ? redactText(rec.evidence.trim()).slice(0, 400)
          : `Synthesized from ${repoName} bug root causes.`;
      const evidence = hasValidCue
        ? baseEvidence
        : `${baseEvidence} (Held as candidate: missing narrow trigger cue >= 8 chars.)`.slice(0, 400);
      const targetStatus: 'active' | 'candidate' = hasValidCue ? 'active' : 'candidate';
      const sourceBugs = Array.isArray(rec.sourceBugs)
        ? [
            ...new Set(
              rec.sourceBugs
                .map((b) => String(b).trim().toUpperCase())
                .filter((b) => validBugIds.has(b)),
            ),
          ]
        : [];
      if (sourceBugs.length === 0) continue;

      let verifiedCodeRefs: RuleCodeRef[] = [];
      if (projRow) {
        const citations = parseCodeCitations(`${mechanism}\n${action}`);
        if (citations.length > 0) {
          const resolved = resolveCodeCitationsIn(db, projRow.id, citations);
          if (!resolved.error && resolved.refs.length > 0) {
            verifiedCodeRefs = resolved.refs.map((r) => ({
              projectKey: r.projectKey,
              path: r.path,
              line: r.line,
              fileDigest: r.fileDigest,
            }));
          }
        }
      }

      try {
        const rule = createRule(db, {
          projectKey,
          dimension,
          propagation,
          title,
          cue,
          cueGlobs,
          codeRefs: verifiedCodeRefs,
          mechanism,
          action,
          scope: scope.slice(0, 120),
          confidence: hasValidCue ? 'high' : 'medium',
          sourceBugs,
          evidence,
          status: targetStatus,
          actor: 'ai',
        });
        rule.projectKeys = [projectKey];
        created.push(rule);
        createdForProject.push(rule);
        allExistingRules.push(rule);

        recordAutomationStep(db, {
          runId: options.runId,
          stage: 'decide',
          module: 'experience',
          action: hasValidCue ? 'auto_activate_rule' : 'stage_candidate_rule_missing_cue',
          targetKind: 'rule',
          targetId: `RULE-${rule.id}`,
          title: hasValidCue
            ? `Auto-activated rule #${rule.id} (${repoName}): ${rule.title}`
            : `Staged candidate rule #${rule.id} (${repoName}, missing narrow cue): ${rule.title}`,
          reason: evidence,
          evidence: [
            { label: 'Cue', detail: cue || '(empty)' },
            { label: 'Propagation', detail: propagation },
            { label: 'Source Bugs', detail: sourceBugs.join(', ') },
            { label: 'Action', detail: action },
          ],
          undoPayload: {
            kind: 'rule_status',
            ruleId: rule.id,
            previousRuleStatus: 'retired',
            projectKey,
          },
          model: res.model || llm.model,
          totalTokens: res.usage?.totalTokens ?? 0,
          durationMs: Date.now() - startedMs,
          status: 'ok',
        });
      } catch {
        // Duplicate mechanism or tombstoned rule skipped
      }
    }

    recordAutomationStep(db, {
      runId: options.runId,
      stage: 'analyze',
      module: 'experience',
      action: 'synthesize_candidate_rules',
      targetKind: 'project',
      targetId: projectKey,
      title: `Synthesized ${createdForProject.length} active rule(s) for ${repoName}${skippedLowConfidence > 0 ? ` (skipped ${skippedLowConfidence} low-confidence)` : ''}`,
      reason: createdForProject.map((r) => r.title).join('; ') || 'No new high-confidence rules',
      model: res.model || llm.model,
      totalTokens: res.usage?.totalTokens ?? 0,
      durationMs: Date.now() - startedMs,
      status: 'ok',
    });
  }

  return created;
}

export async function distillExperienceBatch(
  db: Db,
  options: DistillOptions = {},
): Promise<DistillBatchResult> {
  const triggerSource = options.triggerSource ?? 'manual';
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 60);
  const concurrency = Math.min(Math.max(options.concurrency ?? 4, 1), 6);

  const dailyLimit = getDailyTokenLimit(db);
  const budgetBroken = dailyLimit > 0 && todayBrainTokensUsed(db) >= dailyLimit;
  if (triggerSource === 'poll' && budgetBroken) {
    return {
      runId: '',
      scannedBugs: 0,
      createdRootCauses: [],
      createdRules: [],
      autoActivatedRules: [],
      autoRetiredRules: [],
      skipped: 0,
      failed: 0,
      budgetExceeded: true,
    };
  }

  const statuses = options.includeOpenFixed
    ? "('released','pending_release','testing','pending_test')"
    : "('released','pending_release')";
  const rows = db
    .prepare<{ id: string }>(
      `SELECT DISTINCT i.id
         FROM item i
        WHERE i.kind = 'bug'
          AND (
            (i.status IN ${statuses} AND NOT EXISTS (SELECT 1 FROM root_cause rc WHERE rc.bug_item_id = i.id))
            OR EXISTS (
              SELECT 1 FROM session_harvest sh
               WHERE sh.item_id = i.id AND sh.distilled_at IS NULL
            )
          )
        ORDER BY i.updated_at DESC
        LIMIT ?`,
    )
    .all(limit);

  const bugIds = rows.map((r) => r.id);
  const candidateRuleIds =
    options.reviewExistingCandidates !== false
      ? listRules(db, { status: 'candidate' }).map((r) => r.id)
      : [];
  const hasCandidates = candidateRuleIds.length > 0;

  let pendingEvalSessions: Array<{ session_id: string }> = [];
  let hasConsolidatableNegatives = false;
  try {
    pendingEvalSessions = db
      .prepare<{ session_id: string }>(
        `SELECT DISTINCT re.session_id
           FROM rule_evaluation re
           JOIN session_harvest sh ON sh.session_id = re.session_id
          WHERE re.verdict = 'pending'
            AND NOT EXISTS (SELECT 1 FROM session_memory_eval sme WHERE sme.session_id = re.session_id)
            AND NOT EXISTS (SELECT 1 FROM session_eval se WHERE se.session_id = re.session_id)
            AND json_extract(sh.metadata_json, '$.evalCandidate.evalEpoch') IS NULL
          LIMIT 12`,
      )
      .all();
    const negCluster = db
      .prepare(
        `SELECT 1 FROM negative_sample
          WHERE active = 1 AND consolidated_note_id IS NULL
          GROUP BY module, ai_wrong_action
         HAVING COUNT(*) >= 3
          LIMIT 1`,
      )
      .get();
    hasConsolidatableNegatives = Boolean(negCluster);
  } catch {
    pendingEvalSessions = [];
    hasConsolidatableNegatives = false;
  }

  const distillDigest = createHash('sha256')
    .update(
      JSON.stringify({
        bugs: bugIds,
        candidates: candidateRuleIds,
        pendingEvals: pendingEvalSessions.map((r) => r.session_id),
        neg: hasConsolidatableNegatives,
      }),
    )
    .digest('hex')
    .slice(0, 20);

  if (
    triggerSource === 'poll' &&
    ((bugIds.length === 0 &&
      !hasCandidates &&
      pendingEvalSessions.length === 0 &&
      !hasConsolidatableNegatives) ||
      readMeta(db, 'experience_distill_last_digest') === distillDigest ||
      (!options.transport && isUpstreamQuotaTripped(db)))
  ) {
    return {
      runId: '',
      scannedBugs: 0,
      createdRootCauses: [],
      createdRules: [],
      autoActivatedRules: [],
      autoRetiredRules: [],
      skipped: 0,
      failed: 0,
      budgetExceeded: !options.transport && isUpstreamQuotaTripped(db),
    };
  }

  const runId = startAutomationRun(db, {
    module: 'experience',
    triggerSource,
    title: `Experience distillation & rule evolution (up to ${limit} bugs)`,
  });

  const createdRootCauses: RootCause[] = [];
  let skipped = 0;
  let failed = 0;
  let budgetExceeded = false;
  let cursor = 0;

  const worker = async () => {
    while (cursor < bugIds.length && !budgetExceeded) {
      const idx = cursor++;
      const bugId = bugIds[idx];
      if (!bugId) break;
      try {
        const rc = await distillBugRootCause(db, bugId, { ...options, runId });
        if (rc) createdRootCauses.push(rc);
        else skipped += 1;
      } catch (err) {
        if (err instanceof TokenBudgetExceededError || err instanceof UpstreamQuotaExceededError) {
          budgetExceeded = true;
          break;
        }
        failed += 1;
      }
    }
  };

  if (bugIds.length > 0) {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, bugIds.length) }, () => worker()),
    );
  }

  const autoActivatedRules: Rule[] = [];
  const autoRetiredRules: Rule[] = [];
  if (!budgetExceeded && hasCandidates) {
    try {
      const reviewed = await reviewPendingCandidateRules(db, { ...options, runId });
      autoActivatedRules.push(...reviewed.activated);
      autoRetiredRules.push(...reviewed.retired);
    } catch (err) {
      if (err instanceof TokenBudgetExceededError || err instanceof UpstreamQuotaExceededError) {
        budgetExceeded = true;
      } else failed += 1;
    }
  }

  let createdRules: Rule[] = [];
  const shouldSynthesizeRules = triggerSource !== 'poll' || createdRootCauses.length > 0;
  if (!budgetExceeded && shouldSynthesizeRules) {
    try {
      createdRules = await synthesizeCandidateRules(db, { ...options, runId });
      autoActivatedRules.push(...createdRules);
    } catch (err) {
      if (err instanceof TokenBudgetExceededError || err instanceof UpstreamQuotaExceededError) {
        budgetExceeded = true;
      } else failed += 1;
    }
  }

  if (!budgetExceeded) {
    try {
      for (const row of pendingEvalSessions) {
        // Sessions already governed by `session_eval` / `session_memory_eval` (including the 20m staging
        // candidate window before `session_eval` commits) settle exclusively through the new engine.
        const hasModernEval = db
          .prepare(
            `SELECT 1 FROM session_memory_eval WHERE session_id = ?
             UNION ALL
             SELECT 1 FROM session_eval WHERE session_id = ?
             UNION ALL
             SELECT 1 FROM session_harvest
               WHERE session_id = ?
                 AND json_extract(metadata_json, '$.evalCandidate.evalEpoch') IS NOT NULL
             LIMIT 1`,
          )
          .get(row.session_id, row.session_id, row.session_id);
        if (hasModernEval) continue;
        const res = await evaluateSessionRules(db, row.session_id, {
          transport: options.transport,
          model: options.model,
          runId,
        });
        autoRetiredRules.push(...res.autoRetired);
      }
      if (pendingEvalSessions.length === 0) {
        const darwin = enforceRuleDarwinism(db, { runId });
        autoRetiredRules.push(...darwin.autoRetired);
      }
      if (hasConsolidatableNegatives || triggerSource !== 'poll') {
        consolidateNegativeSamples(db, 3, options.pluginConsolidationRules ?? []);
      }
    } catch (err) {
      if (err instanceof TokenBudgetExceededError || err instanceof UpstreamQuotaExceededError) {
        budgetExceeded = true;
      } else {
        failed += 1;
      }
    }
  }

  if (!budgetExceeded && failed === 0 && triggerSource === 'poll') {
    writeMeta(db, 'experience_distill_last_digest', distillDigest);
  }

  const summary = `Scanned ${bugIds.length} bug(s): ${createdRootCauses.length} root cause(s), ${autoActivatedRules.length} activated rule(s), ${autoRetiredRules.length} retired rule(s) (skipped ${skipped}, failed ${failed})`;
  finishAutomationRun(db, runId, {
    status: budgetExceeded
      ? 'circuit_broken'
      : failed > 0 &&
          createdRootCauses.length === 0 &&
          autoActivatedRules.length === 0 &&
          autoRetiredRules.length === 0
        ? 'failed'
        : failed > 0
          ? 'partial'
          : 'succeeded',
    summary,
  });

  return {
    runId,
    scannedBugs: bugIds.length,
    createdRootCauses,
    createdRules,
    autoActivatedRules,
    autoRetiredRules,
    skipped,
    failed,
    budgetExceeded,
  };
}

function clipInline(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scopeMatchesProject(scope: string | null | undefined, projectKey: string): boolean {
  if (!scope?.trim()) return false;
  const hay = scope.toLowerCase();
  const full = projectKey.toLowerCase();
  if (hay.includes(full)) return true;
  const repo = full.split('/').pop() ?? '';
  if (repo.length < 3) return false;
  const re = new RegExp(`(^|[^a-z0-9_-])${escapeRegExp(repo)}($|[^a-z0-9_-])`, 'i');
  return re.test(hay);
}

function ruleMatchesProject(rule: Rule, projectKey: string): boolean {
  if (rule.projectKey) {
    return rule.projectKey === projectKey || rule.projectKey === 'GLOBAL';
  }
  if (rule.sourceBugs.length > 0) {
    return (rule.projectKeys ?? []).includes(projectKey);
  }
  return scopeMatchesProject(rule.scope, projectKey);
}

export function activeExperienceRulesPromptBlock(
  db: Db,
  projectKey?: string | null,
  options: ExperiencePromptOptions = {},
): string {
  const key = projectKey?.trim();
  if (!key) return '';
  try {
    const matched = listRules(db, { status: 'active' }).filter((r) => ruleMatchesProject(r, key));
    if (matched.length === 0) return '';

    const query = options.queryText?.trim()
      ? redactText(options.queryText.trim()).toLowerCase()
      : '';
    const tokens = query ? [...new Set(tokenizeSearchText(query))].slice(0, 60) : [];

    const scored = matched
      .map((rule) => {
        if (tokens.length === 0) return { rule, score: 1 };
        const hay =
          `${rule.title} ${rule.cue ?? ''} ${(rule.cueGlobs ?? []).join(' ')} ${rule.mechanism} ${rule.action} ${rule.scope ?? ''}`.toLowerCase();
        const score = tokens.reduce((sum, token) => sum + (hay.includes(token) ? 1 : 0), 0);
        return { rule, score };
      })
      .filter((entry) => (tokens.length > 0 ? entry.score > 0 : true))
      .sort(
        (a, b) =>
          b.score - a.score ||
          (b.rule.utilityScore ?? 1) - (a.rule.utilityScore ?? 1) ||
          b.rule.updatedAt.localeCompare(a.rule.updatedAt) ||
          b.rule.id - a.rule.id,
      )
      .map((entry) => entry.rule);

    if (scored.length === 0) return '';

    const maxRules = Math.min(Math.max(options.maxRules ?? EXPERIENCE_PROMPT_MAX_RULES, 1), 8);
    const maxChars = Math.max(options.maxChars ?? EXPERIENCE_PROMPT_MAX_CHARS, 160);
    const footerFor = (omitted: number): string =>
      omitted > 0
        ? `(${omitted} more active rule(s) available via \`navmark exp --project ${key} --q "<query>"\`)`
        : '';

    const lines: string[] = [];
    for (const rule of scored.slice(0, maxRules)) {
      const safeTitle = clipInline(stripPromptControlChars(redactText(rule.title)), 44);
      const safeAction = clipInline(stripPromptControlChars(redactText(rule.action)), 150);
      const line = `- [RULE-${rule.id}] ${safeTitle}: ${safeAction}`;
      const omittedAfter = matched.length - (lines.length + 1);
      const footer = footerFor(omittedAfter);
      const candidate = [
        EXPERIENCE_RULES_HEADING,
        ...lines,
        line,
        ...(footer ? [footer] : []),
      ].join('\n');
      if (candidate.length <= maxChars) {
        lines.push(line);
      } else if (lines.length === 0) {
        const overhead =
          EXPERIENCE_RULES_HEADING.length + 1 + (footer ? footer.length + 1 : 0);
        const room = maxChars - overhead;
        if (room >= 24) lines.push(clipInline(line, room));
        break;
      } else {
        break;
      }
    }
    if (lines.length === 0) return '';
    const omitted = matched.length - lines.length;
    const footer = footerFor(omitted);
    return [EXPERIENCE_RULES_HEADING, ...lines, ...(footer ? [footer] : [])].join('\n');
  } catch {
    return '';
  }
}
