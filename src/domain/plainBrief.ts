/**
 * Plain-language 1-minute item brief & schema-driven key-fact extraction (`item_plain_brief`).
 *
 * Clean OSS core + Plugin Extension Hook (`BriefExtractorAdapter`):
 * - Read path (`getItemPlainBrief`) is strictly 0ms local: returns cached brief when `sourceDigest`
 *   matches, or an instant deterministic engineering brief with zero remote LLM cost.
 * - `extractKeyFactsDeterministic` extracts universal engineering facts (`trackerKey`, linked repos,
 *   target branches, attested verification status, suspect files from `session_harvest`, blocked status)
 *   and merges domain-specific `SchemaKeyFact[]` when a `BriefExtractorAdapter` plugin is registered.
 * - Refresh path (`refreshItemPlainBrief`) deduplicates concurrent calls per `itemId` and invokes the
 *   optional Brain LLM (or falls back cleanly to deterministic/plugin brief when Zero-LLM).
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import type { Db } from '../db/index.js';
import type { LlmTransport } from '../indexer/summarize.js';
import type { BriefExtractionMaterials, BriefExtractorAdapter } from '../shared/pluginSdk.js';
import { aiConfigOf, createAiTransport } from './aiProvider.js';
import {
  computeItemArchContractDigest,
  getItemArchContract,
  listActiveArchitectureRules,
} from './architecture.js';
import { redactCredentialsPreserveSignedMedia } from './credentialTripwire.js';
import { nowIso } from './ids.js';
import { readInstallation } from './installation.js';
import { getItemDetail } from './items.js';
import { redactText, wrapUntrustedSource } from './projectKey.js';
import { reproductionStepsOf } from './reproduction.js';
import { runContextBaseDir } from './runContext.js';
import {
  ITEM_STATUS_LABELS,
  type ItemDetail,
  type ItemPlainBrief,
  type SchemaKeyFact,
} from './types.js';

export interface ExtraBriefSource {
  name: string;
  content: string;
}

export interface RefreshPlainBriefOptions {
  force?: boolean;
  transport?: LlmTransport;
  model?: string;
  extraSources?: ExtraBriefSource[];
  briefExtractor?: BriefExtractorAdapter | null;
  runContextRoot?: string;
}

export interface ItemBriefMaterials extends BriefExtractionMaterials {
  harvestSummary: {
    forensicHypothesis: string | null;
    forensicEvidence: string[];
    suspectFiles: string[];
    reviewVerdict: string | null;
    changedFiles: string[];
    commitCount: number;
  } | null;
  sessionReplies: string[];
  inboxInfo: {
    sender: string | null;
    channelName: string | null;
    sourcePlugin: string | null;
  } | null;
  archMaterials: {
    mode: 'observe' | 'enforce';
    revision: number;
    guardrailTitles: string[];
    clauseTitles: string[];
    waiverNotes: string[];
    rejectedNotes: string[];
  } | null;
  sourceDigest: string;
}

interface StoredPlainBriefRow {
  item_id: string;
  source_digest: string;
  situation: string;
  symptom: string;
  cause: string;
  fix: string;
  key_facts_json: string;
  confirmed_decisions_json?: string | null;
  explored_options_json?: string | null;
  source: 'ai' | 'fallback' | 'plugin';
  model: string | null;
  generated_at: string;
}

const BRIEF_PROMPT_VERSION = 'oss-v1';

const BUG_PLAIN_BRIEF_SYSTEM_PROMPT = `You translate technical bug tickets and debugging notes into a 1-minute plain-language executive & QA brief.
Output a single JSON object:
{
  "situation": "1-2 plain sentences describing the user/system context where the issue occurs (<=140 chars)",
  "symptom": "1-2 plain sentences describing the observable failure symptom (<=160 chars)",
  "cause": "1-2 plain sentences explaining WHY it happened in accessible terms without raw commit SHAs or variable names; if still under investigation, state that clearly (<=180 chars)",
  "fix": "1-2 plain sentences explaining what changed to fix it and current verification/release state (<=180 chars)",
  "keyFacts": [
    {
      "key": "tracker | repo | branch | verification | reporter | environment | link | other",
      "label": "Short readable label (2-20 chars)",
      "value": "Concise copy-friendly value (<=70 chars)",
      "url": "Optional http(s) URL or null"
    }
  ]
}
Rules:
1. Avoid raw commit SHAs and internal variable dumps in the 4 prose sections.
2. Include at most 8 factual keyFacts grounded strictly in the input materials; never guess missing facts.`;

const REQ_PLAIN_BRIEF_SYSTEM_PROMPT = `You translate engineering requirements into a 1-minute plain-language brief.
Output a single JSON object:
{
  "situation": "1-2 plain sentences explaining the background and motivation (<=140 chars)",
  "symptom": "1-2 plain sentences describing the target user-visible capability or outcome (<=160 chars)",
  "cause": "1-2 plain sentences summarizing the core approach without low-level code noise (<=180 chars)",
  "fix": "1-2 plain sentences stating current progress, verification, and remaining steps (<=180 chars)",
  "keyFacts": [
    {
      "key": "tracker | repo | branch | verification | other",
      "label": "Short readable label",
      "value": "Concise factual value",
      "url": null
    }
  ]
}`;

const inFlightRefreshes = new Map<string, Promise<ItemPlainBrief>>();

function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/[),，。；;\]>]+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function stripUntrustedEnvelope(raw: string): string {
  const m = raw.match(/<untrusted-source[^>]*>([\s\S]*?)<\/untrusted-source>/i);
  return (m?.[1] ?? raw).trim();
}

function readUntrustedRunContextFiles(
  runContextDirs: string[],
  allowedRoot: string,
): Array<{ name: string; content: string }> {
  const rootResolved = resolve(allowedRoot);
  const files: Array<{ name: string; content: string }> = [];
  const seenNames = new Set<string>();
  let totalChars = 0;

  for (const rawDir of runContextDirs) {
    if (!rawDir?.trim()) continue;
    const dirResolved = resolve(rawDir.trim());
    if (dirResolved !== rootResolved && !dirResolved.startsWith(`${rootResolved}${sep}`)) continue;
    const untrustedDir = join(dirResolved, 'untrusted');
    if (!existsSync(untrustedDir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(untrustedDir)
        .filter((f) => f.endsWith('.md'))
        .sort();
    } catch {
      continue;
    }
    for (const fileName of entries) {
      if (seenNames.has(fileName) || totalChars >= 9000) continue;
      const fullPath = join(untrustedDir, fileName);
      try {
        const stat = lstatSync(fullPath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const text = stripUntrustedEnvelope(readFileSync(fullPath, 'utf8'));
        const safeText = redactCredentialsPreserveSignedMedia(text).slice(0, 3600);
        if (!safeText) continue;
        seenNames.add(fileName);
        files.push({ name: fileName.replace(/\.md$/i, ''), content: safeText });
        totalChars += safeText.length;
      } catch {
        // auxiliary read failures never block
      }
    }
  }
  return files;
}

export function isPlainBriefAiEnabled(): boolean {
  const ai = readInstallation().config?.ai;
  return Boolean(ai && aiConfigOf(ai));
}

export function collectItemBriefMaterials(
  db: Db,
  itemId: string,
  options: {
    extraSources?: ExtraBriefSource[];
    runContextRoot?: string;
    briefExtractor?: BriefExtractorAdapter | null;
  } = {},
): ItemBriefMaterials {
  const detail = getItemDetail(db, itemId);

  const projectLabels = detail.projects.map((p) => {
    try {
      const row = db
        .prepare<{ display_name?: string; alias?: string | null; repo?: string }>(
          'SELECT display_name, alias, repo FROM project WHERE project_key = ?',
        )
        .get(p.projectKey);
      if (row?.alias?.trim()) {
        return `${row.alias.trim()} (${row.repo ?? p.projectKey.split('/').at(-1) ?? p.projectKey})`;
      }
      if (row?.display_name?.trim()) return row.display_name.trim();
      return row?.repo ?? p.projectKey.split('/').at(-1) ?? p.projectKey;
    } catch {
      return p.projectKey.split('/').at(-1) ?? p.projectKey;
    }
  });

  let sessionRows: Array<{
    title: string;
    branch: string | null;
    status: string;
    last_assistant_message: string | null;
    run_context_dir: string | null;
  }> = [];
  try {
    sessionRows = db
      .prepare<typeof sessionRows[number]>(
        `SELECT title, branch, status, last_assistant_message, run_context_dir
           FROM agent_session
          WHERE item_id = ?
          ORDER BY CASE WHEN session_role = 'main' THEN 0 ELSE 1 END,
                   COALESCE(external_updated_at, updated_at) DESC
          LIMIT 4`,
      )
      .all(detail.id);
  } catch {
    sessionRows = [];
  }

  const runContextDirs = sessionRows
    .map((s) => s.run_context_dir)
    .filter((d): d is string => typeof d === 'string' && d.trim().length > 0);
  const allowedRoot = options.runContextRoot ?? runContextBaseDir();
  const untrustedFiles = readUntrustedRunContextFiles(runContextDirs, allowedRoot);

  for (const extra of options.extraSources ?? []) {
    if (!extra.content.trim()) continue;
    if (untrustedFiles.some((f) => f.name === extra.name)) continue;
    untrustedFiles.push({
      name: extra.name,
      content: redactCredentialsPreserveSignedMedia(extra.content).slice(0, 3600),
    });
  }

  let harvestSummary: ItemBriefMaterials['harvestSummary'] = null;
  try {
    const hRow = db
      .prepare<{
        forensic_brief_json: string | null;
        review_verdict: string | null;
        final_changed_files_json: string;
        commit_shas_json: string;
      }>(
        `SELECT forensic_brief_json, review_verdict, final_changed_files_json, commit_shas_json
           FROM session_harvest
          WHERE item_id = ?
          ORDER BY updated_at DESC
          LIMIT 1`,
      )
      .get(detail.id);
    if (hRow) {
      let forensicHypothesis: string | null = null;
      let forensicEvidence: string[] = [];
      let suspectFiles: string[] = [];
      if (hRow.forensic_brief_json) {
        try {
          const parsed = JSON.parse(hRow.forensic_brief_json) as {
            hypothesis?: string;
            keyEvidence?: string[];
            suspectFiles?: string[];
          };
          forensicHypothesis =
            typeof parsed.hypothesis === 'string' && parsed.hypothesis.trim()
              ? redactCredentialsPreserveSignedMedia(parsed.hypothesis.trim()).slice(0, 800)
              : null;
          if (Array.isArray(parsed.keyEvidence)) {
            forensicEvidence = parsed.keyEvidence
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .slice(0, 6)
              .map((s) => redactCredentialsPreserveSignedMedia(s.trim()).slice(0, 260));
          }
          if (Array.isArray(parsed.suspectFiles)) {
            suspectFiles = parsed.suspectFiles
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .slice(0, 8);
          }
        } catch {
          // ignore
        }
      }
      const changedFiles = (() => {
        try {
          const parsed = JSON.parse(hRow.final_changed_files_json || '[]') as unknown;
          return Array.isArray(parsed)
            ? parsed.filter((x): x is string => typeof x === 'string')
            : [];
        } catch {
          return [];
        }
      })();
      const commits = (() => {
        try {
          const parsed = JSON.parse(hRow.commit_shas_json || '[]') as unknown;
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })();
      harvestSummary = {
        forensicHypothesis,
        forensicEvidence,
        suspectFiles,
        reviewVerdict: hRow.review_verdict,
        changedFiles: changedFiles.slice(0, 20),
        commitCount: commits.length,
      };
    }
  } catch {
    harvestSummary = null;
  }

  let inboxInfo: ItemBriefMaterials['inboxInfo'] = null;
  try {
    const evRow = db
      .prepare<{ sender: string; channel_name: string; source_plugin: string }>(
        `SELECT sender, channel_name, source_plugin
           FROM inbox_event
          WHERE linked_item_id = ?
          ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(detail.id);
    if (evRow) {
      inboxInfo = {
        sender: evRow.sender || null,
        channelName: evRow.channel_name || null,
        sourcePlugin: evRow.source_plugin || null,
      };
    }
  } catch {
    inboxInfo = null;
  }

  const progressHistory: string[] = [];
  const seenProgress = new Set<string>();
  const pushProgress = (raw: string | null | undefined) => {
    const text = raw?.trim();
    if (!text || seenProgress.has(text)) return;
    seenProgress.add(text);
    progressHistory.push(redactCredentialsPreserveSignedMedia(text).slice(0, 800));
  };
  pushProgress(detail.latestProgress);
  for (const rev of detail.revisions) {
    if (rev.field === 'latestProgress' && progressHistory.length < 3) {
      pushProgress(rev.newValue);
    }
  }

  const sessionReplies = sessionRows
    .map((s) => s.last_assistant_message?.trim() ?? '')
    .filter(Boolean)
    .slice(0, 2)
    .map((msg) => redactCredentialsPreserveSignedMedia(msg).slice(0, 900));

  const rootCauses = detail.rootCauses.map(
    (rc) => `[${rc.category}] ${redactText(rc.mechanism)}${rc.avoidance ? ` -> ${redactText(rc.avoidance)}` : ''}`,
  );

  const primaryProjectKey = detail.projects[0]?.projectKey ?? null;
  const archDigest = primaryProjectKey
    ? computeItemArchContractDigest(db, detail.id, primaryProjectKey)
    : null;
  let archMaterials: ItemBriefMaterials['archMaterials'] = null;
  if (primaryProjectKey && archDigest) {
    const contract = getItemArchContract(db, detail.id, primaryProjectKey);
    const guardrails = listActiveArchitectureRules(db, primaryProjectKey);
    archMaterials = {
      mode: contract?.mode ?? 'observe',
      revision: contract?.revision ?? 0,
      guardrailTitles: guardrails.slice(0, 4).map((r) => r.title),
      clauseTitles: (contract?.clauses ?? []).slice(0, 4).map((c) => c.title),
      waiverNotes: (contract?.waivers ?? [])
        .slice(0, 3)
        .map((w) => `${w.targetId}: ${w.reason}`),
      rejectedNotes: (contract?.rejectedNotes ?? []).slice(0, 3),
    };
  }

  const digestPayload = {
    v: BRIEF_PROMPT_VERSION,
    extractor: options.briefExtractor?.id ?? 'core',
    kind: detail.kind,
    status: detail.status,
    title: detail.title,
    description: detail.description,
    latestProgress: detail.latestProgress ?? '',
    blockedReason: detail.blockedReason ?? '',
    trackerKey: detail.trackerKey ?? '',
    rootCauses,
    harvestHypothesis: harvestSummary?.forensicHypothesis ?? '',
    changedFiles: harvestSummary?.changedFiles ?? [],
    untrustedNames: untrustedFiles.map((u) => `${u.name}:${u.content.length}`),
    ...(archDigest ? { archDigest } : {}),
  };
  const sourceDigest = createHash('sha256')
    .update(JSON.stringify(digestPayload))
    .digest('hex')
    .slice(0, 24);

  return {
    item: detail,
    projectLabels,
    untrustedFiles,
    progressHistory,
    forensicHypothesis: harvestSummary?.forensicHypothesis ?? null,
    rootCauses,
    harvestSummary,
    sessionReplies,
    inboxInfo,
    archMaterials,
    sourceDigest,
  };
}

export function extractKeyFactsDeterministic(
  materials: ItemBriefMaterials,
  briefExtractor?: BriefExtractorAdapter | null,
): { facts: SchemaKeyFact[]; usedPlugin: boolean } {
  const { item, projectLabels, harvestSummary, inboxInfo } = materials;
  const facts: SchemaKeyFact[] = [];

  if (item.trackerKey) {
    facts.push({
      key: 'tracker',
      label: { en: 'Tracker', 'zh-CN': '工单' },
      value: item.trackerKey,
      url: safeHttpUrl(item.trackerUrl),
      tone: 'link',
      priority: 1,
    });
  }

  if (projectLabels.length > 0) {
    facts.push({
      key: 'repo',
      label: { en: 'Repositories', 'zh-CN': '关联仓库' },
      value: projectLabels.slice(0, 3).join(', '),
      tone: 'domain',
      priority: 2,
    });
  }

  if (item.branches.length > 0) {
    facts.push({
      key: 'branch',
      label: { en: 'Branch', 'zh-CN': '分支' },
      value: item.branches
        .slice(0, 2)
        .map((b) => b.branchName)
        .join(', '),
      url: safeHttpUrl(item.branches[0]?.compareUrl ?? item.branches[0]?.branchUrl),
      tone: 'meta',
      priority: 3,
    });
  }

  const checks = item.verificationChecks ?? [];
  if (checks.length > 0) {
    const passed = checks.filter((c) => c.result === 'passed').length;
    const attested = checks.filter(
      (c) =>
        c.result === 'passed' &&
        (c.attestationTier === 'host_attested' ||
          c.attestationTier === 'hook_attested' ||
          c.attestationTier === 'human'),
    ).length;
    const failed = checks.filter((c) => c.result === 'failed').length;
    const stale = checks.filter((c) => c.result === 'stale').length;
    facts.push({
      key: 'verification',
      label: { en: 'Verification', 'zh-CN': '验证状态' },
      value: `${passed}/${checks.length} passed (${attested} attested)${failed ? `, ${failed} failed` : ''}${stale ? `, ${stale} stale` : ''}`,
      tone: 'meta',
      priority: 4,
    });
  }

  if (inboxInfo?.sender || inboxInfo?.channelName) {
    facts.push({
      key: 'reporter',
      label: { en: 'Source', 'zh-CN': '来源' },
      value: [inboxInfo.sender, inboxInfo.channelName].filter(Boolean).join(' · ').slice(0, 64),
      tone: 'person',
      priority: 5,
    });
  }

  const files = harvestSummary?.changedFiles.length
    ? harvestSummary.changedFiles
    : (harvestSummary?.suspectFiles ?? []);
  if (files.length > 0) {
    facts.push({
      key: 'files',
      label: { en: 'Touched Files', 'zh-CN': '涉及文件' },
      value:
        files.length <= 2
          ? files.join(', ')
          : `${files.slice(0, 2).join(', ')} (+${files.length - 2})`,
      tone: 'meta',
      priority: 6,
    });
  }

  let usedPlugin = false;
  if (briefExtractor?.extractKeyFacts) {
    try {
      const pluginFacts = briefExtractor.extractKeyFacts(materials);
      if (pluginFacts.length > 0) {
        usedPlugin = true;
        for (const pf of pluginFacts) {
          if (!pf.value?.trim()) continue;
          const dupIdx = facts.findIndex((f) => f.key === pf.key);
          if (dupIdx >= 0) facts[dupIdx] = pf;
          else facts.push(pf);
        }
      }
    } catch {
      // plugin extractor failure isolated
    }
  }

  facts.sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50));
  return { facts: facts.slice(0, 9), usedPlugin };
}

function parseStoredStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => redactText(x).trim().slice(0, 180))
      .slice(0, 8);
  } catch {
    return [];
  }
}

export function extractDecisionsAndOptionsDeterministic(
  materials: ItemBriefMaterials,
): { confirmedDecisions: string[]; exploredOptions: string[] } {
  const { item, harvestSummary, archMaterials } = materials;
  const confirmed: string[] = [];
  const explored: string[] = [];
  const pushUnique = (list: string[], text: string) => {
    const clean = redactText(text).replace(/\s+/g, ' ').trim().slice(0, 180);
    if (clean && !list.includes(clean) && list.length < 6) list.push(clean);
  };

  if (archMaterials) {
    for (const title of archMaterials.clauseTitles) {
      pushUnique(confirmed, `Arch contract (${archMaterials.mode} v${archMaterials.revision}): ${title}`);
    }
    for (const gTitle of archMaterials.guardrailTitles.slice(0, 2)) {
      pushUnique(confirmed, `Arch guardrail: ${gTitle}`);
    }
    for (const w of archMaterials.waiverNotes) {
      pushUnique(confirmed, `Arch waiver: ${w}`);
    }
    for (const rej of archMaterials.rejectedNotes) {
      pushUnique(explored, `Rejected option: ${rej}`);
    }
  }

  if (item.acceptance?.trim()) {
    pushUnique(confirmed, `Acceptance: ${item.acceptance}`);
  }
  for (const rc of item.rootCauses ?? []) {
    if (rc.state === 'confirmed' || rc.state === 'auto_verified') {
      pushUnique(confirmed, `Root cause (${rc.category}): ${rc.mechanism}`);
    } else {
      pushUnique(explored, `Draft root cause (${rc.category}): ${rc.mechanism}`);
    }
  }
  const attestedPasses = (item.verificationChecks ?? []).filter(
    (v) =>
      v.result === 'passed' &&
      (v.attestationTier === 'host_attested' ||
        v.attestationTier === 'hook_attested' ||
        v.attestationTier === 'human'),
  );
  if (attestedPasses.length > 0) {
    pushUnique(
      confirmed,
      `Verified checks (${attestedPasses.length}): ${attestedPasses
        .slice(0, 3)
        .map((v) => v.checkName)
        .join(', ')}`,
    );
  }
  if (harvestSummary?.forensicHypothesis?.trim()) {
    pushUnique(explored, `Forensic hypothesis: ${harvestSummary.forensicHypothesis}`);
  }
  if (item.blockedReason?.trim()) {
    pushUnique(explored, `Open blocker: ${item.blockedReason}`);
  }
  return { confirmedDecisions: confirmed, exploredOptions: explored };
}

export function buildFallbackPlainBrief(
  materials: ItemBriefMaterials,
  briefExtractor?: BriefExtractorAdapter | null,
): ItemPlainBrief {
  const { item, projectLabels, progressHistory, harvestSummary } = materials;
  const cleanText = (raw: string) => {
    const preCleaned = briefExtractor?.cleanSourceText ? briefExtractor.cleanSourceText(raw) : raw;
    return redactText(preCleaned).replace(/\s+/g, ' ').trim();
  };

  const repoScope = projectLabels.length > 0 ? projectLabels.join(', ') : 'unbound repository';
  const desc = cleanText(item.description || '');
  const repro = cleanText(reproductionStepsOf(item) || '');

  const situation =
    item.kind === 'bug'
      ? `Bug reported in ${repoScope} (${ITEM_STATUS_LABELS[item.status]}): ${cleanText(item.title).slice(0, 140)}`
      : `Requirement for ${repoScope} (${ITEM_STATUS_LABELS[item.status]}): ${cleanText(item.title).slice(0, 140)}`;

  const symptom =
    item.kind === 'bug'
      ? (desc || repro || cleanText(item.title)).slice(0, 200)
      : (cleanText(item.acceptance || '') || desc || cleanText(item.title)).slice(0, 200);

  const topRootCause = item.rootCauses[0];
  const cause =
    item.kind === 'bug'
      ? topRootCause
        ? cleanText(topRootCause.mechanism).slice(0, 220)
        : harvestSummary?.forensicHypothesis
          ? cleanText(harvestSummary.forensicHypothesis).slice(0, 220)
          : 'Under investigation; root cause has not been recorded yet.'
      : (desc || cleanText(item.impact || '') || 'Core implementation scope defined in item description.').slice(
          0,
          220,
        );

  const latestProg = progressHistory[0] ? cleanText(progressHistory[0]) : '';
  const fix = latestProg
    ? latestProg.slice(0, 220)
    : item.blockedReason
      ? `Blocked: ${cleanText(item.blockedReason).slice(0, 180)}`
      : harvestSummary && harvestSummary.changedFiles.length > 0
        ? `Updated ${harvestSummary.changedFiles.length} file(s) across ${harvestSummary.commitCount} commit(s); status is ${ITEM_STATUS_LABELS[item.status]}.`
        : `Currently in ${ITEM_STATUS_LABELS[item.status]}${item.nextStep ? `; next: ${cleanText(item.nextStep).slice(0, 140)}` : '.'}`;

  const { facts, usedPlugin } = extractKeyFactsDeterministic(materials, briefExtractor);
  const { confirmedDecisions, exploredOptions } = extractDecisionsAndOptionsDeterministic(materials);

  return {
    itemId: item.id,
    situation,
    symptom,
    cause,
    fix,
    keyFacts: facts,
    confirmedDecisions,
    exploredOptions,
    source: usedPlugin ? 'plugin' : 'fallback',
    sourceDigest: materials.sourceDigest,
    stale: false,
    model: null,
    generatedAt: nowIso(),
  };
}

function parseStoredKeyFacts(raw: string): SchemaKeyFact[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SchemaKeyFact[]) : [];
  } catch {
    return [];
  }
}

export function getItemPlainBrief(
  db: Db,
  itemId: string,
  options: { briefExtractor?: BriefExtractorAdapter | null; runContextRoot?: string } = {},
): ItemPlainBrief {
  const materials = collectItemBriefMaterials(db, itemId, {
    runContextRoot: options.runContextRoot,
    briefExtractor: options.briefExtractor,
  });
  const stored = db
    .prepare<StoredPlainBriefRow>('SELECT * FROM item_plain_brief WHERE item_id = ?')
    .get(materials.item.id);

  if (stored) {
    const derived = extractDecisionsAndOptionsDeterministic(materials);
    const storedConfirmed = parseStoredStringList(stored.confirmed_decisions_json);
    const storedExplored = parseStoredStringList(stored.explored_options_json);
    return {
      itemId: stored.item_id,
      situation: stored.situation,
      symptom: stored.symptom,
      cause: stored.cause,
      fix: stored.fix,
      keyFacts: parseStoredKeyFacts(stored.key_facts_json),
      confirmedDecisions: storedConfirmed.length > 0 ? storedConfirmed : derived.confirmedDecisions,
      exploredOptions: storedExplored.length > 0 ? storedExplored : derived.exploredOptions,
      source: stored.source,
      sourceDigest: stored.source_digest,
      stale: stored.source_digest !== materials.sourceDigest,
      model: stored.model,
      generatedAt: stored.generated_at,
    };
  }

  return buildFallbackPlainBrief(materials, options.briefExtractor);
}

function savePlainBrief(db: Db, brief: ItemPlainBrief): void {
  db.prepare(
    `INSERT INTO item_plain_brief (
       item_id, source_digest, situation, symptom, cause, fix,
       key_facts_json, confirmed_decisions_json, explored_options_json,
       source, model, generated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET
       source_digest = excluded.source_digest,
       situation = excluded.situation,
       symptom = excluded.symptom,
       cause = excluded.cause,
       fix = excluded.fix,
       key_facts_json = excluded.key_facts_json,
       confirmed_decisions_json = excluded.confirmed_decisions_json,
       explored_options_json = excluded.explored_options_json,
       source = excluded.source,
       model = excluded.model,
       generated_at = excluded.generated_at`,
  ).run(
    brief.itemId,
    brief.sourceDigest,
    brief.situation,
    brief.symptom,
    brief.cause,
    brief.fix,
    JSON.stringify(brief.keyFacts),
    JSON.stringify(brief.confirmedDecisions ?? []),
    JSON.stringify(brief.exploredOptions ?? []),
    brief.source,
    brief.model,
    brief.generatedAt,
  );
}

export async function refreshItemPlainBrief(
  db: Db,
  itemId: string,
  options: RefreshPlainBriefOptions = {},
): Promise<ItemPlainBrief> {
  const materials = collectItemBriefMaterials(db, itemId, {
    extraSources: options.extraSources,
    runContextRoot: options.runContextRoot,
    briefExtractor: options.briefExtractor,
  });
  const canonicalId = materials.item.id;

  if (!options.force) {
    const stored = db
      .prepare<StoredPlainBriefRow>('SELECT * FROM item_plain_brief WHERE item_id = ?')
      .get(canonicalId);
    if (stored && stored.source === 'ai' && stored.source_digest === materials.sourceDigest) {
      return {
        itemId: stored.item_id,
        situation: stored.situation,
        symptom: stored.symptom,
        cause: stored.cause,
        fix: stored.fix,
        keyFacts: parseStoredKeyFacts(stored.key_facts_json),
        source: 'ai',
        sourceDigest: stored.source_digest,
        stale: false,
        model: stored.model,
        generatedAt: stored.generated_at,
      };
    }
  }

  const existingPromise = inFlightRefreshes.get(canonicalId);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<ItemPlainBrief> => {
    let transport = options.transport;
    let model = options.model ?? 'gpt-4o-mini';
    if (!transport) {
      const ai = readInstallation().config?.ai;
      const cfg = ai
        ? aiConfigOf(ai, {
            source: 'navmark_brain',
            feature: 'plain_brief',
            targetRef: canonicalId,
          })
        : null;
      if (cfg) {
        transport = createAiTransport({ ...cfg, timeoutMs: 60_000 });
        model = options.model ?? cfg.model;
      }
    }

    const fallback = buildFallbackPlainBrief(materials, options.briefExtractor);
    if (!transport) {
      savePlainBrief(db, fallback);
      return fallback;
    }

    const systemPrompt =
      materials.item.kind === 'bug'
        ? (options.briefExtractor?.systemPromptOverride?.bug ?? BUG_PLAIN_BRIEF_SYSTEM_PROMPT)
        : (options.briefExtractor?.systemPromptOverride?.requirement ??
          REQ_PLAIN_BRIEF_SYSTEM_PROMPT);

    const userPrompt = [
      `Item: ${materials.item.id} (${materials.item.kind}, status=${materials.item.status})`,
      `Title: ${redactText(materials.item.title)}`,
      `Projects: ${materials.projectLabels.join(', ') || 'none'}`,
      materials.item.trackerKey ? `Tracker: ${materials.item.trackerKey}` : '',
      materials.item.description
        ? `Description: ${redactText(materials.item.description).slice(0, 1600)}`
        : '',
      materials.progressHistory.length
        ? `Progress history:\n${materials.progressHistory.map((p) => `- ${p}`).join('\n')}`
        : '',
      materials.rootCauses.length
        ? `Root causes:\n${materials.rootCauses.map((r) => `- ${r}`).join('\n')}`
        : '',
      materials.forensicHypothesis ? `Forensic hypothesis: ${materials.forensicHypothesis}` : '',
      ...materials.untrustedFiles.map((u) => wrapUntrustedSource(u.name, u.content)),
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await transport({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        maxTokens: 4096,
      });
      const start = res.text.indexOf('{');
      const end = res.text.lastIndexOf('}');
      if (start < 0 || end <= start) throw new Error('Invalid JSON');
      const parsed = JSON.parse(res.text.slice(start, end + 1)) as Record<string, unknown>;

      const aiFacts: SchemaKeyFact[] = Array.isArray(parsed.keyFacts)
        ? parsed.keyFacts
            .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object')
            .slice(0, 9)
            .map((f, idx) => ({
              key: String(f.key ?? `fact_${idx}`),
              label: String(f.label ?? 'Info').slice(0, 24),
              value: redactText(String(f.value ?? '')).trim().slice(0, 80),
              url: safeHttpUrl(f.url),
              priority: idx + 1,
            }))
            .filter((f) => f.value.length > 0)
        : [];

      const aiConfirmed = Array.isArray(parsed.confirmedDecisions)
        ? parseStoredStringList(JSON.stringify(parsed.confirmedDecisions))
        : [];
      const aiExplored = Array.isArray(parsed.exploredOptions)
        ? parseStoredStringList(JSON.stringify(parsed.exploredOptions))
        : [];

      const brief: ItemPlainBrief = {
        itemId: canonicalId,
        situation:
          redactText(String(parsed.situation ?? '')).trim().slice(0, 260) || fallback.situation,
        symptom:
          redactText(String(parsed.symptom ?? '')).trim().slice(0, 280) || fallback.symptom,
        cause: redactText(String(parsed.cause ?? '')).trim().slice(0, 300) || fallback.cause,
        fix: redactText(String(parsed.fix ?? '')).trim().slice(0, 300) || fallback.fix,
        keyFacts: aiFacts.length > 0 ? aiFacts : fallback.keyFacts,
        confirmedDecisions:
          aiConfirmed.length > 0 ? aiConfirmed : (fallback.confirmedDecisions ?? []),
        exploredOptions:
          aiExplored.length > 0 ? aiExplored : (fallback.exploredOptions ?? []),
        source: 'ai',
        sourceDigest: materials.sourceDigest,
        stale: false,
        model: res.model || model,
        generatedAt: nowIso(),
      };
      savePlainBrief(db, brief);
      return brief;
    } catch {
      savePlainBrief(db, fallback);
      return fallback;
    }
  })();

  inFlightRefreshes.set(canonicalId, task);
  try {
    return await task;
  } finally {
    inFlightRefreshes.delete(canonicalId);
  }
}
