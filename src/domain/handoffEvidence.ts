/**
 * Evidence trust boundaries for item handoff.
 *
 * Summarizes explicitly recorded facts without promoting document/commit references
 * or confirmed root causes into "verification passed".
 */

import { redactText } from './projectKey.js';
import type { Attribution, EvidenceRef, ItemDetail, RootCause } from './types.js';

const DEFAULT_MAX_CHARS = 1000;
const MAX_NAVIGATION_ITEMS = 8;
const NAV_LABEL_CHARS = 80;
const NAV_DETAIL_CHARS = 180;

export type HandoffNavigationKind = 'root-cause' | 'attribution' | 'reference';

export interface HandoffEvidenceNavigation {
  kind: HandoffNavigationKind;
  label: string;
  detail: string;
  state: string;
}

export interface HandoffEvidenceSummary {
  references: {
    current: number;
    stale: number;
    documents: number;
    commits: number;
    implementation: number;
    explicitVerification: number;
  };
  attribution: {
    confirmed: number;
    supported: number;
    candidate: number;
  };
  rootCause: {
    confirmed: number;
    draft: number;
    withRecordedVerificationNote: number;
  };
  verification: {
    passed: number;
    failed: number;
    notTested: number;
    stale: number;
    attestedPassed: number;
  };
  proves: string[];
  doesNotProve: string[];
  gaps: string[];
  navigation: HandoffEvidenceNavigation[];
}

function clip(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function text(value: string | null | undefined): string {
  return redactText(value?.trim() ?? '');
}

function isCurrent(evidence: EvidenceRef): boolean {
  return evidence.state.trim().toLowerCase() === 'available';
}

function referenceDetail(evidence: EvidenceRef): string {
  if (evidence.path?.trim()) return `doc ${text(evidence.path)}`;
  if (evidence.commitSha?.trim()) return `commit ${text(evidence.commitSha).slice(0, 12)}`;
  return `source #${evidence.id}`;
}

function rootCauseNavigation(cause: RootCause): HandoffEvidenceNavigation {
  const parts = [text(cause.mechanism)];
  if (cause.avoidance?.trim()) parts.push(`avoidance: ${text(cause.avoidance)}`);
  if (cause.verification?.trim()) parts.push(`verification note: ${text(cause.verification)}`);
  return {
    kind: 'root-cause',
    label: clip(`Root cause (${cause.state}) · ${text(cause.category) || 'general'}`, NAV_LABEL_CHARS),
    detail: clip(parts.join('; '), NAV_DETAIL_CHARS),
    state: cause.state,
  };
}

function attributionNavigation(attribution: Attribution): HandoffEvidenceNavigation {
  return {
    kind: 'attribution',
    label: `Attribution · ${attribution.level}`,
    detail: clip(text(attribution.basis), NAV_DETAIL_CHARS),
    state: attribution.level,
  };
}

export function summarizeHandoffEvidence(detail: ItemDetail): HandoffEvidenceSummary {
  const current = detail.evidence.filter(isCurrent);
  const stale = detail.evidence.length - current.length;
  const documents = current.filter((evidence) => evidence.kind === 'doc').length;
  const commits = current.filter((evidence) => evidence.kind === 'commit').length;
  const implementation = current.filter((evidence) => evidence.role === 'implementation').length;
  const explicitVerification = current.filter(
    (evidence) =>
      evidence.role === 'verification' || evidence.role === 'test' || evidence.role === 'runtime',
  ).length;

  const confirmedAttributions = detail.attributions.filter((a) => a.level === 'confirmed');
  const supportedAttributions = detail.attributions.filter((a) => a.level === 'supported');
  const candidateAttributions = detail.attributions.filter((a) => a.level === 'candidate');
  const confirmedCauses = detail.rootCauses.filter(
    (c) => c.state === 'confirmed' || c.state === 'auto_verified',
  );
  const draftCauses = detail.rootCauses.filter((c) => c.state === 'draft');
  const verificationChecks = detail.verificationChecks ?? [];
  const verification = {
    passed: verificationChecks.filter((c) => c.result === 'passed').length,
    failed: verificationChecks.filter((c) => c.result === 'failed').length,
    notTested: verificationChecks.filter((c) => c.result === 'not_tested').length,
    stale: verificationChecks.filter((c) => c.result === 'stale').length,
    attestedPassed: verificationChecks.filter(
      (c) =>
        c.result === 'passed' &&
        (c.attestationTier === 'host_attested' ||
          c.attestationTier === 'hook_attested' ||
          c.attestationTier === 'human'),
    ).length,
  };

  const proves: string[] = [];
  if (current.length > 0) {
    proves.push(
      `${current.length} available source(s) (${documents} docs, ${commits} commits; ${implementation} implementation)`,
    );
  }
  if (explicitVerification > 0) {
    proves.push(
      `${explicitVerification} source(s) tagged for verification (inspect contents for actual test scope)`,
    );
  }
  if (confirmedAttributions.length > 0) {
    proves.push(`${confirmedAttributions.length} confirmed attribution(s)`);
  }
  if (confirmedCauses.length > 0) {
    proves.push(`${confirmedCauses.length} verified/confirmed root cause(s)`);
  }
  if (verificationChecks.length > 0) {
    proves.push(
      `${verificationChecks.length} verification check(s) (${verification.passed} passed [${verification.attestedPassed} attested], ${verification.failed} failed, ${verification.notTested} not_tested, ${verification.stale} stale)`,
    );
  }
  if (proves.length === 0) proves.push('No traceable current evidence recorded');

  const doesNotProve = [
    'Document or commit links do not automatically prove conclusions still match current HEAD',
    'Unattested AI verification claims do not prove tests ran on current workspace files',
  ];
  if (confirmedCauses.length > 0) {
    doesNotProve.push(
      'Confirmed root cause records diagnosis only; it does not substitute for passing verification checks',
    );
  }

  const gaps: string[] = [];
  if (detail.evidence.length === 0) gaps.push('No linked document or commit evidence');
  if (stale > 0) gaps.push(`${stale} stale evidence link(s) require re-verification`);
  if (implementation === 0) gaps.push('No implementation evidence recorded');
  if (verificationChecks.length === 0) gaps.push('No verification checks recorded');
  if (verification.failed > 0) gaps.push(`${verification.failed} verification check(s) failed`);
  if (verification.stale > 0) {
    gaps.push(`${verification.stale} verification check(s) invalidated by subsequent code edits`);
  }
  if (verification.notTested > 0) {
    gaps.push(`${verification.notTested} verification check(s) still not_tested`);
  }
  if (detail.unverified) gaps.push('Item lacks current implementation evidence (marked unverified)');
  if (detail.kind === 'bug' && confirmedCauses.length === 0) {
    gaps.push('No confirmed/verified root cause recorded yet');
  }
  for (const cause of confirmedCauses) {
    if (!cause.verification?.trim()) {
      gaps.push(`Root cause "${text(cause.category)}" has no verification note`);
    }
  }

  const navigation: HandoffEvidenceNavigation[] = [
    ...confirmedCauses.map(rootCauseNavigation),
    ...confirmedAttributions.map(attributionNavigation),
    ...supportedAttributions.map(attributionNavigation),
    ...candidateAttributions.map(attributionNavigation),
    ...current
      .filter((e) => ['implementation', 'verification', 'test', 'runtime'].includes(e.role))
      .map((e) => ({
        kind: 'reference' as const,
        label: e.role === 'implementation' ? 'Implementation ref' : 'Verification ref',
        detail: referenceDetail(e),
        state: e.state,
      })),
  ].slice(0, MAX_NAVIGATION_ITEMS);

  return {
    references: {
      current: current.length,
      stale,
      documents,
      commits,
      implementation,
      explicitVerification,
    },
    attribution: {
      confirmed: confirmedAttributions.length,
      supported: supportedAttributions.length,
      candidate: candidateAttributions.length,
    },
    rootCause: {
      confirmed: confirmedCauses.length,
      draft: draftCauses.length,
      withRecordedVerificationNote: detail.rootCauses.filter((c) =>
        Boolean(c.verification?.trim()),
      ).length,
    },
    verification,
    proves,
    doesNotProve,
    gaps: [...new Set(gaps)],
    navigation,
  };
}

function fitLines(lines: string[], maxChars: number): string {
  if (maxChars <= 0) return '';
  if (maxChars < 8) return Array.from('…').slice(0, maxChars).join('');
  const kept: string[] = [];
  for (const line of lines) {
    const next = [...kept, line].join('\n');
    if (Array.from(next).length <= maxChars) {
      kept.push(line);
    } else {
      break;
    }
  }
  if (kept.length === lines.length) return kept.join('\n');
  const suffix = ' (truncated; run `navmark item show` for full evidence)';
  const prefix = clip(kept.join('\n'), Math.max(0, maxChars - Array.from(suffix).length));
  return clip(`${prefix}${suffix}`, maxChars);
}

export function renderHandoffEvidence(
  summary: HandoffEvidenceSummary,
  maxChars = DEFAULT_MAX_CHARS,
): string {
  const limit = Math.max(0, Math.floor(maxChars));
  const lines = [
    '## Handoff Evidence Boundaries',
    '',
    `- Traceable: ${summary.proves.join('; ')}`,
    `- Does not prove: ${summary.doesNotProve.join('; ')}`,
    `- Gaps / verify before shipping: ${summary.gaps.length ? summary.gaps.join('; ') : 'none'}`,
    `- Verification checks: passed ${summary.verification.passed} (attested ${summary.verification.attestedPassed}) / failed ${summary.verification.failed} / stale ${summary.verification.stale} / not_tested ${summary.verification.notTested}`,
  ];
  if (summary.navigation.length > 0) {
    lines.push('- Navigation:');
    for (const entry of summary.navigation) {
      lines.push(`  - [${entry.kind}/${entry.state}] ${entry.label}: ${entry.detail}`);
    }
  }
  return fitLines(lines, limit);
}
