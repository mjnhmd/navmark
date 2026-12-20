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

export interface ForensicStagePayload extends ForensicBriefPayload {
  openedRuleIds: number[];
  wrongRepository?: WrongRepositoryReport;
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

export function tryParseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // try balanced brace extraction
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const sliced = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
        return sliced as Record<string, unknown>;
      }
    } catch {
      return null;
    }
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

export function validateForensicPayload(
  candidate: unknown,
  fallbackRawText = '',
): ForensicStagePayload | null {
  const obj = tryParseJsonObject(candidate) ?? tryParseJsonObject(fallbackRawText);
  if (!obj) return null;
  const hypothesis = typeof obj.hypothesis === 'string' ? obj.hypothesis.trim() : '';
  const wrongRepository = parseWrongRepository(obj.wrongRepository);
  if (!hypothesis && !wrongRepository?.detected) return null;
  return {
    hypothesis: hypothesis || wrongRepository?.reason || 'Detected wrong repository',
    keyEvidence: toStringArray(obj.keyEvidence, 16),
    suspectFiles: toStringArray(obj.suspectFiles, 20),
    logSources: toStringArray(obj.logSources, 12),
    openedRuleIds: toIntArray(obj.openedRuleIds, 24),
    ...(wrongRepository ? { wrongRepository } : {}),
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
  if (!summary && !Array.isArray(obj.touchedFiles) && !wrongRepository?.detected) return null;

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
    summary: summary || (wrongRepository?.detected ? wrongRepository.reason || 'Detected wrong repository' : 'Completed stage edits'),
    rootCauseMechanism:
      typeof obj.rootCauseMechanism === 'string' ? obj.rootCauseMechanism.trim() : '',
    touchedFiles: toStringArray(obj.touchedFiles, 50),
    openedRuleIds: toIntArray(obj.openedRuleIds, 24),
    detours,
    ...(wrongRepository ? { wrongRepository } : {}),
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
