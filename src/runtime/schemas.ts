/**
 * Strict JSON Schemas & runtime validators for Host-Driven `AgentRuntimePlugin` stages
 * (`forensic`, `edit`, `review`).
 *
 * Compatible with both Anthropic (`claude --json-schema`) and OpenAI Structured Outputs
 * (`codex exec --output-schema`: `additionalProperties: false`, all properties listed in `required`).
 */

import type {
  ForensicBriefPayload,
  ReviewFindingEntry,
  ReviewVerdict,
  TrajectoryDetour,
} from '../shared/types.js';

export interface WrongRepositoryReport {
  detected: boolean;
  suggestedProjectKey: string | null;
  reason: string;
}

export type AlreadyHandledDisposition =
  | 'none'
  | 'already_fixed'
  | 'duplicate_in_progress'
  | 'partial_fix_elsewhere';

export interface AlreadyHandledReport {
  detected: boolean;
  disposition: AlreadyHandledDisposition;
  relatedItemIds: string[];
  existingBranches: string[];
  existingCommits: string[];
  reason: string;
}

export interface ForensicStagePayload extends ForensicBriefPayload {
  openedRuleIds: number[];
  wrongRepository?: WrongRepositoryReport;
  alreadyHandled?: AlreadyHandledReport;
}

export interface EditStagePayload {
  summary: string;
  rootCauseMechanism: string;
  touchedFiles: string[];
  openedRuleIds: number[];
  detours: Array<{
    kind: 'failed_cmd' | 'wrong_hypothesis';
    file: string;
    detail: string;
  }>;
  wrongRepository?: WrongRepositoryReport;
  alreadyHandled?: AlreadyHandledReport;
}

export interface ReviewStagePayload {
  verdict: ReviewVerdict;
  summary: string;
  findings: Array<{
    severity: 'must_fix' | 'should_fix' | 'nit';
    file: string;
    summary: string;
  }>;
  openedRuleIds: number[];
}

const WRONG_REPOSITORY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['detected', 'suggestedProjectKey', 'reason'],
  properties: {
    detected: {
      type: 'boolean',
      description:
        'True ONLY when codebase verification proves the task belongs to a different repository than the current workspace.',
    },
    suggestedProjectKey: {
      type: ['string', 'null'],
      description:
        'Exact project_key (or repository name) of the true owning repository if known, otherwise null.',
    },
    reason: {
      type: 'string',
      description:
        'Concrete file/module/architecture evidence explaining why the current repo does not own this task (empty string when detected=false).',
    },
  },
};

const ALREADY_HANDLED_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'detected',
    'disposition',
    'relatedItemIds',
    'existingBranches',
    'existingCommits',
    'reason',
  ],
  properties: {
    detected: {
      type: 'boolean',
      description:
        'True ONLY when codebase/git/ledger inspection proves this bug is already fixed, already being worked on in another open item/branch, or partially fixed on another branch whose prerequisite commits are missing from the current base branch (so editing here would duplicate prior fixes).',
    },
    disposition: {
      type: 'string',
      enum: ['none', 'already_fixed', 'duplicate_in_progress', 'partial_fix_elsewhere'],
      description:
        'none when detected=false; already_fixed when existing code/branch fully fixes the reported symptom (e.g. older client version hitting a fixed bug); duplicate_in_progress when an active fix already covers it; partial_fix_elsewhere when prerequisite fixes live on another branch missing from current base and a gap remains (stop and report instead of rewriting prior commits).',
    },
    relatedItemIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Existing NavMark item IDs (e.g. BUG-0144) that already address or partially address this bug.',
    },
    existingBranches: {
      type: 'array',
      items: { type: 'string' },
      description: 'Git branch names containing the existing or prerequisite fix.',
    },
    existingCommits: {
      type: 'array',
      items: { type: 'string' },
      description: 'Commit SHAs containing the existing or prerequisite fix.',
    },
    reason: {
      type: 'string',
      description:
        'Concrete evidence comparing the reported symptom/client version against existing fixes, branches, commits, and any remaining gap (empty string when detected=false).',
    },
  },
};

export const FORENSIC_STAGE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'hypothesis',
    'keyEvidence',
    'suspectFiles',
    'logSources',
    'openedRuleIds',
    'wrongRepository',
    'alreadyHandled',
  ],
  properties: {
    hypothesis: {
      type: 'string',
      description: 'Concise root-cause or architectural diagnosis backed by file/line evidence.',
    },
    keyEvidence: {
      type: 'array',
      items: { type: 'string' },
      description: 'Factual code or log observations supporting the hypothesis.',
    },
    suspectFiles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Relative repository file paths implicated by the investigation.',
    },
    logSources: {
      type: 'array',
      items: { type: 'string' },
      description: 'Diagnostic sources or test files inspected.',
    },
    openedRuleIds: {
      type: 'array',
      items: { type: 'integer' },
      description: 'Numeric IDs of any rules/RULE-<id>.md files opened during investigation.',
    },
    wrongRepository: WRONG_REPOSITORY_SCHEMA,
    alreadyHandled: ALREADY_HANDLED_SCHEMA,
  },
};

export const EDIT_STAGE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'summary',
    'rootCauseMechanism',
    'touchedFiles',
    'openedRuleIds',
    'detours',
    'wrongRepository',
    'alreadyHandled',
  ],
  properties: {
    summary: {
      type: 'string',
      description: 'Concise summary of code modifications applied in the workspace.',
    },
    rootCauseMechanism: {
      type: 'string',
      description: 'Underlying failure mechanism or requirement implementation rationale.',
    },
    touchedFiles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Relative paths of files created or modified.',
    },
    openedRuleIds: {
      type: 'array',
      items: { type: 'integer' },
      description: 'Numeric IDs of any rules/RULE-<id>.md files opened before or during editing.',
    },
    detours: {
      type: 'array',
      description: 'Dead-end hypotheses or command failures encountered and corrected.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'file', 'detail'],
        properties: {
          kind: {
            type: 'string',
            enum: ['failed_cmd', 'wrong_hypothesis'],
          },
          file: {
            type: 'string',
          },
          detail: {
            type: 'string',
          },
        },
      },
    },
    wrongRepository: WRONG_REPOSITORY_SCHEMA,
    alreadyHandled: ALREADY_HANDLED_SCHEMA,
  },
};

export const REVIEW_STAGE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'findings', 'openedRuleIds'],
  properties: {
    verdict: {
      type: 'string',
      enum: ['pass', 'conditional', 'block'],
      description: 'Adversarial review verdict: block only on real correctness, security, or scope bugs.',
    },
    summary: {
      type: 'string',
      description: 'One-paragraph adversarial review conclusion.',
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'file', 'summary'],
        properties: {
          severity: {
            type: 'string',
            enum: ['must_fix', 'should_fix', 'nit'],
          },
          file: {
            type: 'string',
          },
          summary: {
            type: 'string',
          },
        },
      },
    },
    openedRuleIds: {
      type: 'array',
      items: { type: 'integer' },
      description: 'Numeric IDs of any rules/RULE-<id>.md files checked during review.',
    },
  },
};

function toStringArray(value: unknown, maxItems = 32): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
    .slice(0, maxItems);
}

function toIntArray(value: unknown, maxItems = 32): number[] {
  if (!Array.isArray(value)) return [];
  const nums: number[] = [];
  for (const item of value) {
    const parsed = typeof item === 'number' ? item : Number(item);
    if (Number.isInteger(parsed) && parsed > 0 && !nums.includes(parsed)) {
      nums.push(parsed);
    }
    if (nums.length >= maxItems) break;
  }
  return nums;
}

function extractBalancedJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return candidates;
}

export function tryParseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;

  // Strip reasoning/thought wrappers (e.g. DeepSeek `<think>...</think>`) before extraction
  const stripped = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!stripped) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
    return null;
  };

  // 1. Direct JSON object
  const direct = tryParse(stripped);
  if (direct) return direct;

  // 2. Prefer fenced ```json ... ``` blocks from last to first
  const fenceMatches = [...stripped.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const inner = fenceMatches[i]?.[1]?.trim();
    if (!inner) continue;
    const hit = tryParse(inner);
    if (hit) return hit;
  }

  // 3. Balanced top-level `{ ... }` scan (from last to first, immune to `{ foo }` in prose)
  const balanced = extractBalancedJsonCandidates(stripped);
  for (let i = balanced.length - 1; i >= 0; i -= 1) {
    const hit = tryParse(balanced[i]!);
    if (hit) return hit;
  }

  // 4. Legacy widest-brace fallback
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return tryParse(stripped.slice(start, end + 1));
  }
  return null;
}

function parseWrongRepository(raw: unknown): WrongRepositoryReport | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const detected = rec.detected === true;
  const rawKey = typeof rec.suggestedProjectKey === 'string' ? rec.suggestedProjectKey.trim() : '';
  const suggestedProjectKey =
    rawKey && rawKey.toLowerCase() !== 'null' && rawKey.toLowerCase() !== 'none' ? rawKey : null;
  const reason = typeof rec.reason === 'string' ? rec.reason.trim().slice(0, 400) : '';
  return { detected, suggestedProjectKey, reason };
}

const VALID_ALREADY_HANDLED_DISPOSITIONS = new Set<AlreadyHandledDisposition>([
  'none',
  'already_fixed',
  'duplicate_in_progress',
  'partial_fix_elsewhere',
]);

function parseAlreadyHandled(raw: unknown): AlreadyHandledReport | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const detected = rec.detected === true;
  const rawDisp = typeof rec.disposition === 'string' ? rec.disposition.trim() : '';
  const validDisp = VALID_ALREADY_HANDLED_DISPOSITIONS.has(rawDisp as AlreadyHandledDisposition)
    ? (rawDisp as AlreadyHandledDisposition)
    : null;
  const disposition: AlreadyHandledDisposition = !detected
    ? 'none'
    : validDisp && validDisp !== 'none'
      ? validDisp
      : 'already_fixed';
  const relatedItemIds = [...new Set(toStringArray(rec.relatedItemIds, 10).map((id) => id.toUpperCase()))];
  const existingBranches = [...new Set(toStringArray(rec.existingBranches, 10))];
  const existingCommits = [...new Set(toStringArray(rec.existingCommits, 10))];
  const reason = typeof rec.reason === 'string' ? rec.reason.trim().slice(0, 600) : '';
  return {
    detected,
    disposition,
    relatedItemIds,
    existingBranches,
    existingCommits,
    reason,
  };
}

export function validateForensicPayload(
  candidate: unknown,
  fallbackRawText = '',
): ForensicStagePayload | null {
  const obj = tryParseJsonObject(candidate) ?? tryParseJsonObject(fallbackRawText);
  if (!obj) return null;
  const hypothesis = typeof obj.hypothesis === 'string' ? obj.hypothesis.trim() : '';
  const wrongRepository = parseWrongRepository(obj.wrongRepository);
  const alreadyHandled = parseAlreadyHandled(obj.alreadyHandled);
  if (!hypothesis && !wrongRepository?.detected && !alreadyHandled?.detected) return null;
  return {
    hypothesis:
      hypothesis ||
      wrongRepository?.reason ||
      alreadyHandled?.reason ||
      'Completed forensic inspection',
    keyEvidence: toStringArray(obj.keyEvidence, 16),
    suspectFiles: toStringArray(obj.suspectFiles, 20),
    logSources: toStringArray(obj.logSources, 12),
    openedRuleIds: toIntArray(obj.openedRuleIds, 24),
    ...(wrongRepository ? { wrongRepository } : {}),
    ...(alreadyHandled ? { alreadyHandled } : {}),
  };
}

export function validateEditPayload(
  candidate: unknown,
  fallbackRawText = '',
): EditStagePayload | null {
  const obj = tryParseJsonObject(candidate) ?? tryParseJsonObject(fallbackRawText);
  if (!obj) return null;
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
  const wrongRepository = parseWrongRepository(obj.wrongRepository);
  const alreadyHandled = parseAlreadyHandled(obj.alreadyHandled);
  if (
    !summary &&
    !Array.isArray(obj.touchedFiles) &&
    !wrongRepository?.detected &&
    !alreadyHandled?.detected
  ) {
    return null;
  }

  const detours: EditStagePayload['detours'] = [];
  if (Array.isArray(obj.detours)) {
    for (const item of obj.detours) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const kind =
        rec.kind === 'wrong_hypothesis' ? 'wrong_hypothesis' : 'failed_cmd';
      const detail = typeof rec.detail === 'string' ? rec.detail.trim() : '';
      if (!detail) continue;
      detours.push({
        kind,
        file: typeof rec.file === 'string' ? rec.file.trim() : '',
        detail,
      });
    }
  }

  return {
    summary:
      summary ||
      (wrongRepository?.detected
        ? wrongRepository.reason || 'Detected wrong repository'
        : alreadyHandled?.detected
          ? alreadyHandled.reason || 'Detected already handled issue'
          : 'Completed stage edits'),
    rootCauseMechanism:
      typeof obj.rootCauseMechanism === 'string' ? obj.rootCauseMechanism.trim() : '',
    touchedFiles: toStringArray(obj.touchedFiles, 50),
    openedRuleIds: toIntArray(obj.openedRuleIds, 24),
    detours,
    ...(wrongRepository ? { wrongRepository } : {}),
    ...(alreadyHandled ? { alreadyHandled } : {}),
  };
}

export function validateReviewPayload(
  candidate: unknown,
  fallbackRawText = '',
): ReviewStagePayload | null {
  const obj = tryParseJsonObject(candidate) ?? tryParseJsonObject(fallbackRawText);
  if (!obj) return null;
  const rawVerdict = typeof obj.verdict === 'string' ? obj.verdict.trim() : '';
  let verdict: ReviewVerdict | null = null;
  if (rawVerdict === 'pass' || rawVerdict === 'conditional' || rawVerdict === 'block') {
    verdict = rawVerdict;
  } else if (rawVerdict === 'nit') {
    verdict = 'conditional';
  }
  if (!verdict) {
    return null;
  }

  const findings: ReviewStagePayload['findings'] = [];
  if (Array.isArray(obj.findings)) {
    for (const f of obj.findings) {
      if (!f || typeof f !== 'object') continue;
      const rec = f as Record<string, unknown>;
      const sev =
        rec.severity === 'must_fix' || rec.severity === 'should_fix' || rec.severity === 'nit'
          ? rec.severity
          : 'nit';
      const summary = typeof rec.summary === 'string' ? rec.summary.trim() : '';
      if (!summary) continue;
      findings.push({
        severity: sev,
        file: typeof rec.file === 'string' ? rec.file.trim() : '',
        summary,
      });
    }
  }

  return {
    verdict,
    summary: typeof obj.summary === 'string' ? obj.summary.trim() : '',
    findings,
    openedRuleIds: toIntArray(obj.openedRuleIds, 24),
  };
}

export function editDetoursToTrajectory(detours: EditStagePayload['detours']): TrajectoryDetour[] {
  return detours.map((d) => ({
    kind: d.kind,
    detail: d.detail,
    file: d.file || null,
  }));
}

export function reviewFindingsToEntries(
  findings: ReviewStagePayload['findings'],
  fixedInRework = false,
): ReviewFindingEntry[] {
  return findings.map((f) => ({
    severity: f.severity,
    file: f.file || null,
    summary: f.summary,
    fixedInRework,
  }));
}
