/**
 * Unified AI context builder shared by one-click launch (`launch.ts`) and copy-context (`itemCopy.ts`).
 *
 * Strictly read-only: redacts all dynamic ledger strings, never runs git mutations, and never embeds raw source diffs.
 */

import { existsSync } from 'node:fs';

import type { Db } from '../db/index.js';
import { ValidationError } from './errors.js';
import { activeExperienceRulesPromptBlock } from './experienceDistill.js';
import { graphItemDetail } from './graph.js';
import { renderHandoffEvidence, summarizeHandoffEvidence } from './handoffEvidence.js';
import {
  collectPriorWorkSnapshot,
  renderPriorWorkCompactBlock,
} from './priorWork.js';
import { redactText } from './projectKey.js';
import { reproductionStepsOf } from './reproduction.js';
import {
  ITEM_STATUS_LABELS,
  type EvidenceRef,
  type ItemBranchLink,
  type ItemDetail,
  type ItemKind,
  type ItemProjectLink,
  type ItemWorkdir,
} from './types.js';
import {
  selectVerificationHandoff,
  VERIFICATION_APPLICABILITY_NOTICE,
} from './verificationHandoff.js';

export const CONTEXT_MAX_CHARS = 6000;
const MAX_COMMITS = 5;
const MAX_EVIDENCE = 5;
const EXCERPT_CHARS = 200;
const MECHANISM_CHARS = 300;
const BASIS_CHARS = 200;
const FIELD_CHARS = 600;
const TITLE_CHARS = 200;
const MAX_CAUSES = 5;
const MAX_ATTRIBUTIONS = 5;
const MAX_HISTORY = 5;
const EMPTY_FIELD = '(empty)';

export const MISSING_PROJECT_KEY = '(unbound project)';
export const MISSING_PROJECT_CWD =
  '(no linked project: ask the user which working directory to use before starting)';
export const MISSING_CHECKOUT_CWD =
  '(no local checkout for this project: ask the user which directory to use before starting)';

export const GIT_STATE_NOTICE =
  'NavMark never mutates repository Git state: verify your current branch (`git status` / `git branch --show-current`), checkout explicitly when needed, and pause if unexpected uncommitted changes exist.';

export const VERIFICATION_HANDOFF_GUIDE = [
  'Translate acceptance criteria into concrete executable checks before editing; ask the user when ambiguous.',
  'Report passed / failed / not_tested honestly with evidence; unexecuted checks must remain not_tested.',
  'Run configured trusted commands via `navmark verify` or MCP `navmark_run_trusted_check` for host-attested verification.',
].join('\n');

const KIND_LABELS: Record<ItemKind, string> = { requirement: 'Requirement', bug: 'Bug' };

export interface ItemContextFacts {
  projectKey: string;
  cwd: string;
  branchLink: ItemBranchLink | null;
  foreignBranches: ItemBranchLink[];
  deviceId?: string | null;
  activeRulesBlock?: string;
  priorWorkBlock?: string | null;
}

export interface ItemContextText {
  text: string;
  projectKey: string | null;
  cwd: string | null;
  branch: string | null;
  gaps: string[];
}

function rulesBlockForItem(db: Db, projectKey: string, detail: ItemDetail): string {
  const queryText = [detail.title, detail.description, detail.impact, detail.testFocus]
    .filter(Boolean)
    .join('\n');
  return activeExperienceRulesPromptBlock(db, projectKey, { queryText });
}

function priorWorkBlockForItem(
  db: Db,
  projectKey: string,
  detail: ItemDetail,
  repoDir: string | null,
  baseBranch: string | null,
): string | null {
  if (detail.kind !== 'bug') return null;
  const queryText = [detail.title, detail.description, detail.impact, detail.testFocus]
    .filter(Boolean)
    .join('\n');
  const snapshot = collectPriorWorkSnapshot(db, {
    projectKey,
    repoDir: repoDir && existsSync(repoDir) ? repoDir : null,
    targetBaseBranch: baseBranch,
    queryText,
    excludeItemId: detail.id,
    itemLimit: 3,
    commitLimit: 4,
  });
  return renderPriorWorkCompactBlock(snapshot);
}

export function buildItemPromptText(
  db: Db,
  itemId: string,
): { text: string; projectKey: string; cwd: string; branch: string | null } {
  const detail = graphItemDetail(db, itemId);
  if (!detail.projects.length) {
    throw new ValidationError(`Item ${detail.id} has no linked project; cannot resolve working directory`);
  }
  const { project, branchLink, foreignBranches } = pickProjectAndBranch(detail);
  const checkout = pickCheckout(db, project.projectId, branchLink?.checkoutId ?? undefined);
  if (!checkout) {
    throw new ValidationError(`Project ${project.projectKey} has no local checkout`);
  }
  if (checkout.deviceId) {
    throw new ValidationError(
      'Checkout belongs to a remote collector device; copy context instead of launching locally',
    );
  }

  return {
    text: renderItemContext({
      detail,
      projectKey: project.projectKey,
      cwd: checkout.path,
      branchLink,
      foreignBranches,
      activeRulesBlock: rulesBlockForItem(db, project.projectKey, detail),
      priorWorkBlock: priorWorkBlockForItem(
        db,
        project.projectKey,
        detail,
        checkout.path,
        branchLink?.branchName ?? checkout.defaultBranch ?? null,
      ),
    }),
    projectKey: project.projectKey,
    cwd: checkout.path,
    branch: branchLink?.branchName ?? null,
  };
}

export function buildLaunchItemPromptText(
  db: Db,
  itemId: string,
  options: { requireCheckout?: boolean } = {},
): { text: string; projectKey: string | null; cwd: string | null; branch: string | null } {
  if (options.requireCheckout !== false) {
    return buildItemPromptText(db, itemId);
  }
  const detail = graphItemDetail(db, itemId);
  if (!detail.projects.length) {
    const latest = latestOf(detail.branches);
    return {
      text: renderItemContext({
        detail,
        projectKey: MISSING_PROJECT_KEY,
        cwd: MISSING_PROJECT_CWD,
        branchLink: latest,
        foreignBranches: [],
      }),
      projectKey: null,
      cwd: null,
      branch: latest?.branchName ?? null,
    };
  }
  const { project, branchLink, foreignBranches } = pickProjectAndBranch(detail);
  const checkout = pickCheckout(db, project.projectId, branchLink?.checkoutId ?? undefined);
  const localCwd = checkout && !checkout.deviceId ? checkout.path : null;
  return {
    text: renderItemContext({
      detail,
      projectKey: project.projectKey,
      cwd: checkout?.path ?? MISSING_CHECKOUT_CWD,
      branchLink,
      foreignBranches,
      deviceId: checkout?.deviceId,
      activeRulesBlock: rulesBlockForItem(db, project.projectKey, detail),
      priorWorkBlock: priorWorkBlockForItem(
        db,
        project.projectKey,
        detail,
        localCwd,
        branchLink?.branchName ?? checkout?.defaultBranch ?? null,
      ),
    }),
    projectKey: project.projectKey,
    cwd: localCwd,
    branch: branchLink?.branchName ?? null,
  };
}

export function itemWorkdir(db: Db, detail: ItemDetail): ItemWorkdir | null {
  if (!detail.projects.length) return null;
  const { project, branchLink } = pickProjectAndBranch(detail);
  const checkout = pickCheckout(db, project.projectId, branchLink?.checkoutId ?? undefined);
  if (!checkout) return null;
  return {
    projectKey: project.projectKey,
    path: checkout.path,
    branch: branchLink?.branchName ?? null,
    deviceId: checkout.deviceId,
    exists: existsSync(checkout.path),
  };
}

export function buildItemContext(db: Db, itemId: string): ItemContextText {
  const detail = graphItemDetail(db, itemId);
  const gaps: string[] = [];

  if (!detail.projects.length) {
    gaps.push('Item is not linked to any project; working directory is omitted');
    const latest = latestOf(detail.branches);
    return {
      text: renderItemContext({
        detail,
        projectKey: MISSING_PROJECT_KEY,
        cwd: MISSING_PROJECT_CWD,
        branchLink: latest,
        foreignBranches: [],
      }),
      projectKey: null,
      cwd: null,
      branch: latest?.branchName ?? null,
      gaps,
    };
  }

  const { project, branchLink, foreignBranches } = pickProjectAndBranch(detail);
  const checkout = pickCheckout(db, project.projectId, branchLink?.checkoutId ?? undefined);
  if (!checkout) {
    gaps.push(`Project ${project.projectKey} has no local checkout`);
  }
  if (checkout?.deviceId) {
    gaps.push(
      `Checkout originates from device ${checkout.deviceId}; verify local path on this machine`,
    );
  }

  return {
    text: renderItemContext({
      detail,
      projectKey: project.projectKey,
      cwd: checkout?.path ?? MISSING_CHECKOUT_CWD,
      branchLink,
      foreignBranches,
      deviceId: checkout?.deviceId,
      activeRulesBlock: rulesBlockForItem(db, project.projectKey, detail),
      priorWorkBlock: priorWorkBlockForItem(
        db,
        project.projectKey,
        detail,
        checkout && !checkout.deviceId ? checkout.path : null,
        branchLink?.branchName ?? checkout?.defaultBranch ?? null,
      ),
    }),
    projectKey: project.projectKey,
    cwd: checkout?.path ?? null,
    branch: branchLink?.branchName ?? null,
    gaps,
  };
}

export function renderItemContext(input: ItemContextFacts & { detail: ItemDetail }): string {
  const {
    detail,
    projectKey,
    cwd,
    branchLink,
    foreignBranches,
    deviceId,
    activeRulesBlock,
    priorWorkBlock,
  } = input;
  const tail = [cliBlock(detail.id), constraintBlock(), openingLine(detail.id)].join('\n\n');
  const levels = [
    { field: FIELD_CHARS, checks: 6, evidence: 240 },
    { field: 300, checks: 4, evidence: 120 },
    { field: 120, checks: 2, evidence: 60 },
    { field: 40, checks: 1, evidence: 0 },
  ];
  for (const level of levels) {
    const head = [
      headerBlock(detail, projectKey, cwd, deviceId),
      itemBlock(detail, level.field),
      verificationBlock(detail, level.checks, level.evidence),
      branchBlock(branchLink, foreignBranches),
    ].join('\n\n');
    const evidenceBudget = CONTEXT_MAX_CHARS - head.length - tail.length - 4;
    if (evidenceBudget < 0) continue;
    const joined = `${head}\n\n${fitEvidence(evidenceSections(detail, activeRulesBlock, priorWorkBlock), evidenceBudget)}\n\n${tail}`;
    if (joined.length <= CONTEXT_MAX_CHARS) return joined;
  }
  throw new ValidationError(
    'Item handoff exceeds copy budget; run `navmark item brief` for full context',
  );
}

function headerBlock(
  detail: ItemDetail,
  projectKey: string,
  cwd: string,
  deviceId?: string | null,
): string {
  return [
    'You are the engineering agent taking ownership of this work item.',
    '',
    `- Working directory: ${cwd}`,
    ...(deviceId
      ? [`- Collector device: ${deviceId} (verify checkout path on this machine before running commands)`]
      : []),
    `- Project key: ${projectKey}`,
    `- Item ID: ${detail.id}`,
    `- Kind: ${KIND_LABELS[detail.kind]} (${detail.kind})`,
    `- Status: ${ITEM_STATUS_LABELS[detail.status]} (${detail.status})`,
    `- Priority: ${detail.priority}`,
  ].join('\n');
}

function itemBlock(detail: ItemDetail, maxChars = FIELD_CHARS): string {
  const reproductionSteps = reproductionStepsOf(detail);
  const lines = [
    '## Item',
    '',
    `- Title: ${field(detail.title, TITLE_CHARS)}`,
    `- Tracker: ${detail.trackerKey ? text(detail.trackerKey) : 'none'}`,
    `- Description: ${field(detail.description, maxChars)}`,
    ...(reproductionSteps ? [`- Reproduction steps: ${field(reproductionSteps, maxChars)}`] : []),
    `- Acceptance criteria: ${field(detail.acceptance, maxChars)}`,
    `- Impact: ${field(detail.impact, maxChars)}`,
    `- Test focus: ${field(detail.testFocus, maxChars)}`,
    `- Latest progress: ${field(detail.latestProgress, maxChars)}`,
    `- Next step: ${field(detail.nextStep, maxChars)}`,
  ];
  if (detail.blockedReason?.trim()) {
    lines.push(`- Blocked reason: ${field(detail.blockedReason, maxChars)}`);
  }
  return lines.join('\n');
}

function verificationBlock(detail: ItemDetail, limit = 6, evidenceChars = 240): string {
  const { checks, coverage } = selectVerificationHandoff(
    detail.verificationChecks ?? [],
    detail.id,
    limit,
  );
  const { counts, total } = coverage;
  const lines = [
    '## Acceptance & Verification',
    '',
    VERIFICATION_HANDOFF_GUIDE,
    VERIFICATION_APPLICABILITY_NOTICE,
    '',
    '### Recorded Checks',
    '',
    `- Total ${total}: failed ${counts.failed}, stale ${counts.stale}, not_tested ${counts.notTested}, passed ${counts.passed}.`,
    '',
  ];
  if (total === 0) {
    lines.push('- No verification checks recorded yet.');
  } else {
    for (const check of checks) {
      const stale =
        check.result === 'stale' || check.applicability === 'stale'
          ? ' [STALE — re-verify]'
          : check.applicability !== 'current'
            ? ' [applicability unknown]'
            : '';
      const scope = [
        check.environment ? `env=${text(check.environment)}` : '',
        check.round ? `round=${text(check.round)}` : '',
        `tier=${check.attestationTier}`,
      ]
        .filter(Boolean)
        .join(', ');
      const evidence = check.evidence
        ? `; evidence: ${clip(text(check.evidence), evidenceChars)}`
        : '; no evidence recorded';
      lines.push(`- [${check.result}] ${text(check.checkName)} (${scope})${stale}${evidence}`);
    }
    if (coverage.omitted > 0) {
      lines.push(
        `- ${coverage.omitted} additional check(s) omitted; run \`navmark item show ${detail.id}\` for full list.`,
      );
    }
  }
  lines.push(
    '',
    `Record check: \`navmark item verify ${detail.id} --check "<name>" [--environment "<env>"] --result passed|failed|not_tested --evidence "<evidence>" --actor ai --json\``,
  );
  return lines.join('\n');
}

function branchBlock(link: ItemBranchLink | null, foreignBranches: ItemBranchLink[]): string {
  const lines = ['## Branch', ''];
  for (const foreign of foreignBranches) {
    const owner = foreign.projectKey ?? 'unregistered project';
    lines.push(
      `- Foreign branch in ${owner}: ${text(foreign.branchName)} (do not checkout inside current repo)`,
    );
  }
  if (link?.commitSha) lines.push(`- Commit SHA: ${link.commitSha.slice(0, 12)}`);
  lines.push(`- Target branch: ${link ? text(link.branchName) : 'none'}`);
  lines.push(GIT_STATE_NOTICE);
  return lines.join('\n');
}

function cliBlock(itemId: string): string {
  return [
    '## Query & Writeback (NavMark CLI / MCP)',
    '',
    `- Read brief: \`navmark item brief ${itemId} --json\``,
    `- Read detail: \`navmark item show ${itemId} --json\``,
    `- Apply progress: \`navmark item apply --file /tmp/navmark-apply.json --idempotency-key "<key>" --actor ai --json\``,
    '- Reuse the same idempotency key on retry; reload item state on 409 version_conflict before re-submitting.',
  ].join('\n');
}

function constraintBlock(): string {
  return [
    '## Constraints',
    '',
    '- Scope edits strictly to this item; avoid unrelated refactors.',
    '- Never expose credentials or secrets in prompts, logs, or commits.',
    '- Write progress and verification results back to NavMark before finishing.',
  ].join('\n');
}

function openingLine(itemId: string): string {
  return `Start by running \`navmark item brief ${itemId}\` (or MCP \`navmark_get_work_context\`) to confirm context, then outline your plan.`;
}

interface EvidenceSection {
  text: string;
}

function evidenceSections(
  detail: ItemDetail,
  activeRulesBlock?: string,
  priorWorkBlock?: string | null,
): EvidenceSection[] {
  const commits = (detail.commits ?? []).slice(0, MAX_COMMITS);
  const evidence = detail.evidence.slice(0, MAX_EVIDENCE);
  const sections: EvidenceSection[] = [
    { text: renderHandoffEvidence(summarizeHandoffEvidence(detail), 900) },
    ...(priorWorkBlock?.trim() ? [{ text: priorWorkBlock.trim() }] : []),
    ...(activeRulesBlock?.trim() ? [{ text: activeRulesBlock.trim() }] : []),
    {
      text: [
        '## Evidence',
        '',
        '### Recent Commits',
        '',
        ...(commits.length
          ? commits.map((commit) => `- ${commit.sha.slice(0, 12)} ${text(commit.subject)}`)
          : ['- No linked commits yet']),
      ].join('\n'),
    },
    {
      text: [
        '### Sources',
        '',
        ...(evidence.length ? evidence.map(evidenceLine) : ['- No linked sources']),
      ].join('\n'),
    },
  ];
  const history = detail.historyLinks.slice(0, MAX_HISTORY);
  if (history.length) {
    sections.push({
      text: [
        '## Linked Session History',
        '',
        ...history.map((link) =>
          [
            `- ${text(link.sessionTitle ?? link.sessionId)} (${text(link.harness)}${link.sessionAt ? `, ${text(link.sessionAt)}` : ''})`,
            ...(link.note ? [`  - ${clip(text(link.note), 200)}`] : []),
            `  - Local to device ${link.deviceId}; inspect via \`navmark item history show ${detail.id} ${link.id}\``,
          ].join('\n'),
        ),
      ].join('\n'),
    });
  }
  if (detail.kind !== 'bug') return sections;

  const causes = detail.rootCauses
    .filter((cause) => cause.state === 'confirmed' || cause.state === 'auto_verified')
    .slice(0, MAX_CAUSES);
  const attributions = detail.attributions.slice(0, MAX_ATTRIBUTIONS);
  if (!causes.length && !attributions.length) return sections;
  const lines = ['## Root Causes & Attribution', ''];
  if (causes.length) {
    lines.push('### Verified Root Causes', '');
    for (const cause of causes) {
      lines.push(`- [${text(cause.category)}] ${clip(text(cause.mechanism), MECHANISM_CHARS)}`);
    }
  }
  if (attributions.length) {
    lines.push('### Attribution', '');
    for (const attribution of attributions) {
      lines.push(`- ${attribution.level}: ${clip(text(attribution.basis), BASIS_CHARS)}`);
    }
  }
  sections.push({ text: lines.join('\n') });
  return sections;
}

function fitEvidence(sections: EvidenceSection[], budget: number): string {
  const blocks = sections.map((section) => section.text);
  let kept = blocks.length;
  while (kept > 0 && blocks.slice(0, kept).join('\n\n').length > budget) kept -= 1;
  if (kept === 0) return '## Evidence (omitted for budget; run `navmark item show`)';
  const joined = blocks.slice(0, kept).join('\n\n');
  if (joined.length <= budget) return joined;
  return `${clip(joined, Math.max(0, budget - 48))}\n(evidence truncated; run \`navmark item show\`)`;
}

function evidenceLine(evidence: EvidenceRef): string {
  const where = evidence.path
    ? `\`${text(evidence.path)}\``
    : evidence.commitSha
      ? `commit \`${evidence.commitSha.slice(0, 12)}\``
      : `source #${evidence.id}`;
  const excerpt = evidence.excerpt?.trim() ? clip(text(evidence.excerpt), EXCERPT_CHARS) : '(no excerpt)';
  return `- ${where}: ${excerpt}`;
}

export function pickCheckout(
  db: Db,
  projectId: number,
  checkoutId?: number,
): { path: string; defaultBranch: string | null; deviceId: string | null } | null {
  const row = db
    .prepare<{ path: string; default_branch: string | null; device_id: string | null }>(
      `SELECT COALESCE(local_path,path) AS path, default_branch, device_id FROM checkout
       WHERE project_id = ? AND kind <> 'folder'
       ORDER BY id = ? DESC, state = 'ok' DESC, (device_id IS NULL AND path NOT LIKE 'navmark-device://%') DESC, kind = 'clone' DESC, id LIMIT 1`,
    )
    .get(projectId, checkoutId ?? -1);
  return row ? { path: row.path, defaultBranch: row.default_branch, deviceId: row.device_id } : null;
}

export function pickProjectAndBranch(detail: ItemDetail): {
  project: ItemProjectLink;
  branchLink: ItemBranchLink | null;
  foreignBranches: ItemBranchLink[];
} {
  const owned = new Map(detail.projects.map((project) => [project.projectKey, project]));
  const latestOwned = latestOf(
    detail.branches.filter((link) => link.projectKey && owned.has(link.projectKey)),
  );
  const project = latestOwned ? owned.get(latestOwned.projectKey as string)! : detail.projects[0]!;
  const branchLink =
    latestOwned && latestOwned.projectKey === project.projectKey
      ? latestOwned
      : latestOf(detail.branches.filter((link) => link.projectKey === project.projectKey));

  const foreign = new Map<string, ItemBranchLink>();
  for (const link of detail.branches) {
    if (link.projectKey === project.projectKey) continue;
    const key = link.projectKey ?? '';
    const current = foreign.get(key);
    if (!current || newer(link, current)) foreign.set(key, link);
  }
  return {
    project,
    branchLink,
    foreignBranches: [...foreign.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, link]) => link),
  };
}

function newer(candidate: ItemBranchLink, current: ItemBranchLink): boolean {
  return (
    candidate.observedAt > current.observedAt ||
    (candidate.observedAt === current.observedAt && candidate.id > current.id)
  );
}

function latestOf(links: ItemBranchLink[]): ItemBranchLink | null {
  let latest: ItemBranchLink | null = null;
  for (const link of links) {
    if (!latest || newer(link, latest)) latest = link;
  }
  return latest;
}

function field(value: string | null | undefined, max = FIELD_CHARS): string {
  const full = text(value);
  if (full === EMPTY_FIELD) return full;
  const chars = Array.from(full);
  return chars.length <= max
    ? full
    : `${chars.slice(0, max).join('')}… (truncated; run \`navmark item show\`)`;
}

function text(value: string | null | undefined): string {
  const redacted = redactText(value?.trim() ?? '');
  return redacted.length ? redacted.replace(/\s*\n\s*/g, ' ') : EMPTY_FIELD;
}

function clip(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max).join('')}…`;
}
