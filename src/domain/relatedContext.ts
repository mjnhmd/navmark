/**
 * Demand-driven, intent-gated cross-repository context router (`relatedContext.ts`).
 *
 * Shared single source of truth for MCP `navmark_context` and CLI `navmark context`.
 *
 * Design invariants:
 * 1. Pure single-repo queries incur ZERO cross-repo queries and ZERO extra tokens.
 * 2. OSS-clean: zero hardcoded business/company repository names; uses `project_relation`
 *    topology, optional `triggers_json`, generic cross-platform/native boundary vocabularies,
 *    and candidate `cross_repo` rules' own narrow cues.
 * 3. Hard noise & budget caps:
 *    - Deduplicates multiple `project_relation` edges between the same pair of repos.
 *    - At most 2 related projects activated per query (`routeScore >= 3.0`).
 *    - Only queries `propagation = 'cross_repo'` active rules (stricter inline threshold `>= 4.0`,
 *      capped at 2 inline / 6 index total) and high-relevance topics (`<= 2` total, snippet `<= 240` chars).
 *    - Never pulls related-repo `history`, `ledger`, or raw `doc_chunks`.
 *    - Enforces an isolated character budget `Math.min(2400, Math.floor(maxChars * 0.22))`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import type { Db } from '../db/index.js';
import { tokenizeSearchText } from '../indexer/chunks.js';
import { redactText } from './projectKey.js';
import {
  evaluateRuleCueMatch,
  selectRulesForRunContext,
} from './ruleAttribution.js';
import { listRules } from './rules.js';
import { searchTopicKnowledge, type TopicFreshness } from './topicSearch.js';
import type { TopicVerification } from './topics.js';
import type { ProjectRelationKind, Rule } from './types.js';

export const RELATED_CONTEXT_ROUTE_THRESHOLD = 3.0;
export const RELATED_CONTEXT_MAX_PROJECTS = 2;
export const RELATED_CONTEXT_INLINE_RULE_THRESHOLD = 4.0;
export const RELATED_CONTEXT_MAX_INLINE_RULES = 2;
export const RELATED_CONTEXT_MAX_INDEX_RULES = 6;
export const RELATED_CONTEXT_MAX_TOPICS = 2;
export const RELATED_CONTEXT_TOPIC_SNIPPET_MAX_CHARS = 240;
export const RELATED_CONTEXT_MAX_BUDGET_CHARS = 2400;
export const RELATED_CONTEXT_BUDGET_RATIO = 0.22;

export type RelatedRelationRole =
  | 'host_dependency'
  | 'dependency'
  | 'host_implementation'
  | 'implementation'
  | 'host_workspace_package'
  | 'workspace_package';

export interface RoutedRelatedProject {
  projectKey: string;
  relation: RelatedRelationRole;
  routeScore: number;
  reason: string;
}

export interface RelatedInlineRuleItem {
  ruleId: number;
  projectKey: string;
  drilldownRef: string;
  title: string;
  cue: string;
  action: string;
  cueScore: number;
}

export interface RelatedIndexRuleItem {
  ruleId: number;
  projectKey: string;
  drilldownRef: string;
  title: string;
  cue: string;
}

export interface RelatedTopicItem {
  topicId: number;
  projectKey: string;
  drilldownRef: string;
  title: string;
  freshness: TopicFreshness;
  verification: TopicVerification;
  snippet: string;
}

export interface RelatedContextPayload {
  budgetChars: number;
  routedProjects: Array<{
    projectKey: string;
    relation: RelatedRelationRole;
    reason: string;
  }>;
  rules: {
    inlineHighMatch: RelatedInlineRuleItem[];
    onDemandIndex: RelatedIndexRuleItem[];
  };
  topics: RelatedTopicItem[];
}

export interface AssembleRelatedContextResult {
  relatedContext: RelatedContextPayload | null;
  cueScores: Record<number, number>;
  routedProjects: RoutedRelatedProject[];
}

const ROLE_PRIORITY: Record<RelatedRelationRole, number> = {
  host_dependency: 6,
  dependency: 5,
  host_implementation: 4,
  implementation: 3,
  host_workspace_package: 2,
  workspace_package: 1,
};

type PlatformFamily = 'android' | 'ios' | 'macos' | 'windows' | 'harmony';

const PLATFORM_TERMS: Record<PlatformFamily, readonly string[]> = {
  android: [
    'android',
    'kotlin',
    'gradle',
    'androidmanifest',
    'apk',
    'aar',
    'mediastore',
    'jetpack',
    '安卓',
  ],
  ios: [
    'ios',
    'iphone',
    'ipad',
    'swift',
    'objc',
    'objective-c',
    'cocoapods',
    'podfile',
    'podspec',
    'uikit',
    'plist',
    'info.plist',
    'xcode',
    'uiviewcontroller',
    'phpicker',
    'phphotolibrary',
  ],
  macos: ['macos', 'darwin', 'appkit', 'cocoa'],
  windows: ['windows', 'win32', 'msvc', 'qt', 'electron'],
  harmony: ['harmony', 'harmonyos', 'ohos', 'arkts', 'arkui', 'hvigor', '鸿蒙'],
};

const PLATFORM_PATH_PATTERNS: Record<PlatformFamily, readonly string[]> = {
  android: ['/android/', 'android/', 'androidmanifest.xml', 'build.gradle', 'settings.gradle', '.kt', '.java'],
  ios: ['/ios/', 'ios/', 'podfile', 'info.plist', '.swift', '.mm', '.m', '.podspec'],
  macos: ['/macos/', 'macos/'],
  windows: ['/windows/', 'windows/', 'cmakelists.txt'],
  harmony: ['/ohos/', 'ohos/', 'hvigorfile', '.ets'],
};

const CROSS_PLATFORM_PATH_HINTS: readonly string[] = [
  'pubspec.yaml',
  'plugin',
  'plugins/',
  'method_channel',
  'methodchannel',
  'bridge',
];

const NATIVE_CAPABILITY_TERMS: readonly string[] = [
  'permission',
  '权限',
  'camera',
  '相机',
  '拍照',
  'photo',
  'album',
  'gallery',
  '相册',
  '选图',
  '选择图片',
  '选图片',
  '图片选择',
  'picker',
  'file_picker',
  'image_picker',
  'audio',
  '音频',
  'mic',
  '麦克风',
  'rtc',
  'webview',
  'orientation',
  '旋转',
  '横竖屏',
  '横屏',
  '竖屏',
  'safearea',
  '安全区',
  'lifecycle',
  '生命周期',
  'crash',
  '崩溃',
  '闪退',
  '卡死',
  'methodchannel',
  'bridge',
  'plugin',
  '插件',
  'native',
  '原生',
  '宿主',
  'manifest',
  'mediastore',
];

const MOBILE_MODIFIER_TERMS: readonly string[] = ['移动端', 'mobile', '真机', '端上'];

interface RawCandidateRow {
  peer_id: number;
  project_key: string;
  display_name: string;
  alias: string | null;
  repo: string;
  kind: ProjectRelationKind;
  label: string;
  note: string | null;
  triggers_json: string | null;
  is_outgoing: number;
}

interface AggregatedCandidate {
  projectKey: string;
  displayName: string;
  alias: string | null;
  repo: string;
  relation: RelatedRelationRole;
  triggers: string[];
  labels: string[];
  notes: string[];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPureAsciiTerm(term: string): boolean {
  return /^[\x20-\x7e]+$/.test(term);
}

function matchesTermInText(hayLower: string, termRaw: string): boolean {
  const term = termRaw.trim().toLowerCase();
  if (!term) return false;
  if (!isPureAsciiTerm(term)) {
    return hayLower.includes(term);
  }
  if (!hayLower.includes(term)) return false;
  const rx = new RegExp(`(?<![a-z0-9_])${escapeRegExp(term)}(?![a-z0-9_])`, 'i');
  return rx.test(hayLower);
}

function normalizePathToken(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase();
}

function parseTriggersJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function detectPlatformsInText(textLower: string): Set<PlatformFamily> {
  const found = new Set<PlatformFamily>();
  for (const [family, terms] of Object.entries(PLATFORM_TERMS) as Array<
    [PlatformFamily, readonly string[]]
  >) {
    if (terms.some((term) => matchesTermInText(textLower, term))) {
      found.add(family);
    }
  }
  return found;
}

function matchedPlatformTerms(textLower: string, family: PlatformFamily): string[] {
  return PLATFORM_TERMS[family].filter((term) => matchesTermInText(textLower, term));
}

function detectPathPlatforms(pathsLower: readonly string[]): {
  platforms: Set<PlatformFamily>;
  matchedPaths: Map<PlatformFamily, string[]>;
  crossPlatformMatched: string[];
} {
  const platforms = new Set<PlatformFamily>();
  const matchedPaths = new Map<PlatformFamily, string[]>();
  const crossPlatformMatched: string[] = [];

  for (const p of pathsLower) {
    for (const [family, patterns] of Object.entries(PLATFORM_PATH_PATTERNS) as Array<
      [PlatformFamily, readonly string[]]
    >) {
      if (patterns.some((pat) => (pat.startsWith('.') ? p.endsWith(pat) : p.includes(pat)))) {
        platforms.add(family);
        const list = matchedPaths.get(family) ?? [];
        list.push(p);
        matchedPaths.set(family, list);
      }
    }
    if (CROSS_PLATFORM_PATH_HINTS.some((hint) => p.includes(hint))) {
      crossPlatformMatched.push(p);
    }
  }

  return { platforms, matchedPaths, crossPlatformMatched };
}

function clipText(text: string, maxChars: number): string {
  const clean = redactText(text).replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

/**
 * Lightweight read-only `git status --porcelain` probe for automatic `targetPaths` awareness.
 * Silently returns `[]` on non-git directories, errors, or timeouts (`<= 500ms`).
 */
export function inferGitDirtyTargetPaths(
  cwd: string | undefined,
  options: { timeoutMs?: number; limit?: number } = {},
): string[] {
  if (!cwd || !existsSync(cwd)) return [];
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 500, 100), 2000);
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  try {
    const res = spawnSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      shell: false,
    });
    if (res.error || res.signal || res.status !== 0 || !res.stdout) return [];
    const paths: string[] = [];
    const seen = new Set<string>();
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      if (rawLine.length < 4) continue;
      let pathPart = rawLine.slice(3).trim();
      const arrowIdx = pathPart.indexOf(' -> ');
      if (arrowIdx >= 0) {
        pathPart = pathPart.slice(arrowIdx + 4).trim();
      }
      if (pathPart.startsWith('"') && pathPart.endsWith('"') && pathPart.length >= 2) {
        pathPart = pathPart.slice(1, -1);
      }
      const norm = pathPart.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '').trim();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      paths.push(norm);
      if (paths.length >= limit) break;
    }
    return paths;
  } catch {
    return [];
  }
}

function loadAggregatedCandidates(db: Db, primaryProjectKey: string): AggregatedCandidate[] {
  const current = db
    .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ? LIMIT 1')
    .get(primaryProjectKey);
  if (!current) return [];

  let rows: RawCandidateRow[] = [];
  try {
    rows = db
      .prepare<RawCandidateRow>(
        `SELECT p.id AS peer_id,
                p.project_key,
                p.display_name,
                p.alias,
                p.repo,
                r.kind,
                r.label,
                r.note,
                r.triggers_json,
                CASE WHEN r.source_project_id = ? THEN 1 ELSE 0 END AS is_outgoing
           FROM project_relation r
           JOIN project p
             ON p.id = CASE WHEN r.source_project_id = ? THEN r.target_project_id ELSE r.source_project_id END
          WHERE (r.source_project_id = ? OR r.target_project_id = ?)
            AND p.archived = 0
            AND p.id <> ?
          ORDER BY r.id ASC`,
      )
      .all(current.id, current.id, current.id, current.id, current.id);
  } catch {
    // Graceful fallback for minimal test schemas without triggers_json or project_relation
    return [];
  }

  const byProject = new Map<string, AggregatedCandidate>();
  for (const row of rows) {
    const role: RelatedRelationRole =
      row.is_outgoing === 1 ? row.kind : (`host_${row.kind}` as RelatedRelationRole);
    const triggers = parseTriggersJson(row.triggers_json);
    const existing = byProject.get(row.project_key);
    if (!existing) {
      byProject.set(row.project_key, {
        projectKey: row.project_key,
        displayName: row.display_name,
        alias: row.alias,
        repo: row.repo,
        relation: role,
        triggers: [...triggers],
        labels: row.label ? [row.label] : [],
        notes: row.note ? [row.note] : [],
      });
      continue;
    }
    if (ROLE_PRIORITY[role] > ROLE_PRIORITY[existing.relation]) {
      existing.relation = role;
    }
    for (const trig of triggers) {
      if (!existing.triggers.some((t) => t.toLowerCase() === trig.toLowerCase())) {
        existing.triggers.push(trig);
      }
    }
    if (row.label && !existing.labels.includes(row.label)) existing.labels.push(row.label);
    if (row.note && !existing.notes.includes(row.note)) existing.notes.push(row.note);
  }

  return [...byProject.values()];
}

function buildCrossRepoRulesByProject(
  db: Db,
  candidateKeys: ReadonlySet<string>,
): Map<string, Rule[]> {
  const byProject = new Map<string, Rule[]>();
  if (candidateKeys.size === 0) return byProject;
  const allCross = listRules(db, { status: 'active', propagation: 'cross_repo' });
  for (const rule of allCross) {
    if (rule.projectKey === 'GLOBAL') continue;
    const owners = new Set<string>();
    if (rule.projectKey) owners.add(rule.projectKey);
    for (const key of rule.projectKeys ?? []) owners.add(key);
    for (const owner of owners) {
      if (!candidateKeys.has(owner)) continue;
      const list = byProject.get(owner) ?? [];
      list.push(rule);
      byProject.set(owner, list);
    }
  }
  return byProject;
}

const NON_CODE_DIRTY_RE = /(?:^|\/)(?:\.codex|\.planning|docs?|node_modules)\/|\.(?:md|html|lock|txt|jsonc)$/i;

/**
 * Narrow auto-inferred `git status` paths before cross-repo routing so a workspace with many
 * leftover dirty files from prior tasks does not cause unrelated cross-repo fan-out.
 */
export function selectRelevantDirtyPathsForCrossRepo(
  paths: readonly string[],
  query: string,
  source: 'explicit' | 'git_dirty' = 'explicit',
): string[] {
  if (paths.length === 0) return [];
  if (source === 'explicit') return [...paths];

  const codePaths = paths.filter((p) => !NON_CODE_DIRTY_RE.test(p.replace(/\\/g, '/')));
  if (codePaths.length === 0) return [];
  // Focused workspace (<= 8 dirty code files): keep all dirty code files as active intent signal
  if (codePaths.length <= 8) return codePaths;

  // Noisy multi-task dirty workspace (> 8 dirty code files): only keep paths overlapping query tokens
  const queryTokens = tokenizeSearchText(redactText(query)).filter((t) => t.length >= 3);
  if (queryTokens.length === 0) return [];
  return codePaths.filter((p) => {
    const lower = p.toLowerCase();
    return queryTokens.some((tok) => lower.includes(tok));
  });
}

/**
 * Deterministic, <2ms intent-gated router choosing at most `maxProjects` (default 2) related repos.
 */
export function resolveRelatedContextTargets(
  db: Db,
  input: {
    projectKey: string;
    query: string;
    targetPaths?: readonly string[];
    targetPathsSource?: 'explicit' | 'git_dirty';
    maxProjects?: number;
  },
): RoutedRelatedProject[] {
  const primaryKey = input.projectKey.trim();
  const rawQuery = redactText(input.query.trim());
  if (!primaryKey || !rawQuery) return [];

  const candidates = loadAggregatedCandidates(db, primaryKey);
  if (candidates.length === 0) return [];

  const maxProjects = Math.min(
    Math.max(input.maxProjects ?? RELATED_CONTEXT_MAX_PROJECTS, 1),
    RELATED_CONTEXT_MAX_PROJECTS,
  );
  const queryLower = rawQuery.toLowerCase();
  const queryTokens = [...new Set(tokenizeSearchText(rawQuery))].slice(0, 60);
  const effectivePaths = selectRelevantDirtyPathsForCrossRepo(
    input.targetPaths ?? [],
    rawQuery,
    input.targetPathsSource ?? 'explicit',
  );
  const targetPathsLower = effectivePaths.map(normalizePathToken).filter(Boolean);

  const explicitQueryPlatforms = detectPlatformsInText(queryLower);
  const pathSignals = detectPathPlatforms(targetPathsLower);
  const matchedCapabilities = NATIVE_CAPABILITY_TERMS.filter((term) =>
    matchesTermInText(queryLower, term),
  );
  const matchedMobileModifiers = MOBILE_MODIFIER_TERMS.filter((term) =>
    matchesTermInText(queryLower, term),
  );

  const candidateKeySet = new Set(candidates.map((c) => c.projectKey));
  const crossRulesByProject = buildCrossRepoRulesByProject(db, candidateKeySet);

  const scored: RoutedRelatedProject[] = [];

  for (const cand of candidates) {
    const crossRules = crossRulesByProject.get(cand.projectKey) ?? [];
    const profileText = [
      cand.projectKey,
      cand.displayName,
      cand.alias ?? '',
      cand.repo,
      ...cand.labels,
      ...cand.notes,
      ...crossRules.flatMap((r) => [...(r.cueGlobs ?? []), r.scope ?? '']),
    ]
      .join(' ')
      .toLowerCase();
    const candidatePlatforms = detectPlatformsInText(profileText);

    let routeScore = 0;
    const reasons: string[] = [];
    let explicitTriggerHit = false;

    // Signal 1: Explicit `project_relation.triggers_json`
    if (cand.triggers.length > 0) {
      const hitQueryTriggers: string[] = [];
      const hitPathTriggers: string[] = [];
      for (const trig of cand.triggers) {
        const trigLower = trig.toLowerCase();
        if (matchesTermInText(queryLower, trigLower)) {
          routeScore += 3;
          hitQueryTriggers.push(trig);
          explicitTriggerHit = true;
        }
        const normTrig = normalizePathToken(trigLower);
        if (
          normTrig.length >= 2 &&
          targetPathsLower.some((p) => p.includes(normTrig) || normTrig.includes(p))
        ) {
          routeScore += 4;
          hitPathTriggers.push(trig);
          explicitTriggerHit = true;
        }
      }
      if (hitQueryTriggers.length > 0) {
        reasons.push(`triggers: ${hitQueryTriggers.slice(0, 4).join(', ')}`);
      }
      if (hitPathTriggers.length > 0) {
        reasons.push(`trigger paths: ${hitPathTriggers.slice(0, 3).join(', ')}`);
      }
    }

    // Platform affinity / conflict analysis (Signal 2)
    const matchedPlatforms: PlatformFamily[] = [];
    const matchedPlatformTokens: string[] = [];
    for (const pf of explicitQueryPlatforms) {
      if (candidatePlatforms.has(pf)) {
        matchedPlatforms.push(pf);
        matchedPlatformTokens.push(...matchedPlatformTerms(queryLower, pf));
      }
    }
    const hasPlatformConflict =
      !explicitTriggerHit &&
      explicitQueryPlatforms.size > 0 &&
      candidatePlatforms.size > 0 &&
      matchedPlatforms.length === 0;

    if (matchedPlatforms.length > 0) {
      const uniqueToks = [...new Set(matchedPlatformTokens)];
      const platformBoost = Math.min(5.5, 3.0 + Math.max(0, uniqueToks.length - 1) * 1.0);
      routeScore += platformBoost;
      reasons.push(`platform: ${uniqueToks.slice(0, 3).join(', ')}`);
    }

    // Generic native capability boundary signals (only when not conflicting with explicit platform)
    const isHostRelation =
      cand.relation === 'host_dependency' || cand.relation === 'host_implementation';
    if (!hasPlatformConflict && matchedCapabilities.length > 0) {
      if (isHostRelation || candidatePlatforms.size > 0) {
        const extraHits = matchedCapabilities.length - 1 + matchedMobileModifiers.length;
        const capScore =
          Math.min(4.5, 2.5 + Math.max(0, extraHits) * 0.75) +
          (cand.relation === 'host_dependency' ? 0.5 : 0);
        routeScore += capScore;
        reasons.push(
          `native boundary: ${[...matchedCapabilities, ...matchedMobileModifiers].slice(0, 4).join(', ')}`,
        );
      } else if (cand.relation === 'dependency' || cand.relation === 'implementation') {
        // Non-host, platform-neutral dependency stays below threshold unless reinforced by another signal
        routeScore += 1.5;
      }
    }

    // Dirty targetPaths native/bridge signals
    let pathBoost = 0;
    const hitPathReasons: string[] = [];
    for (const [pf, paths] of pathSignals.matchedPaths.entries()) {
      if (candidatePlatforms.has(pf)) {
        pathBoost = Math.max(pathBoost, 4.0);
        hitPathReasons.push(paths[0]!);
      }
    }
    if (!hasPlatformConflict && pathSignals.crossPlatformMatched.length > 0) {
      if (cand.relation === 'host_dependency') {
        pathBoost = Math.max(pathBoost, 3.5);
        hitPathReasons.push(pathSignals.crossPlatformMatched[0]!);
      } else if (cand.relation === 'dependency') {
        pathBoost = Math.max(pathBoost, 2.5);
        hitPathReasons.push(pathSignals.crossPlatformMatched[0]!);
      }
    }
    if (pathBoost > 0) {
      routeScore += pathBoost;
      reasons.push(`dirty path: ${hitPathReasons.slice(0, 2).join(', ')}`);
    }

    // Signal 3: Direct strong match against candidate's own `cross_repo` rules
    if (!hasPlatformConflict && crossRules.length > 0) {
      let bestRuleScore = 0;
      let bestRuleTitle = '';
      for (const rule of crossRules) {
        const m = evaluateRuleCueMatch(rule, queryTokens, queryLower, targetPathsLower);
        if (m.score >= RELATED_CONTEXT_INLINE_RULE_THRESHOLD && m.hasStrongAnchor && m.score > bestRuleScore) {
          bestRuleScore = m.score;
          bestRuleTitle = rule.title;
        }
      }
      if (bestRuleScore >= RELATED_CONTEXT_INLINE_RULE_THRESHOLD) {
        routeScore = Math.max(routeScore, bestRuleScore);
        reasons.push(`cross-repo rule: ${clipText(bestRuleTitle, 40)}`);
      }
    }

    if (routeScore >= RELATED_CONTEXT_ROUTE_THRESHOLD) {
      scored.push({
        projectKey: cand.projectKey,
        relation: cand.relation,
        routeScore: Number(routeScore.toFixed(2)),
        reason: reasons.length > 0 ? `matched ${reasons.join('; ')}` : `matched ${cand.relation}`,
      });
    }
  }

  return scored
    .sort(
      (a, b) =>
        b.routeScore - a.routeScore ||
        ROLE_PRIORITY[b.relation] - ROLE_PRIORITY[a.relation] ||
        a.projectKey.localeCompare(b.projectKey),
    )
    .slice(0, maxProjects);
}

function trimRelatedPayloadToBudget(
  payload: RelatedContextPayload,
  budgetChars: number,
): RelatedContextPayload {
  const serializeLen = (p: RelatedContextPayload) => JSON.stringify(p, null, 2).length;
  const working: RelatedContextPayload = {
    budgetChars,
    routedProjects: payload.routedProjects.map((rp) => ({ ...rp })),
    rules: {
      inlineHighMatch: payload.rules.inlineHighMatch.map((r) => ({ ...r })),
      onDemandIndex: payload.rules.onDemandIndex.map((r) => ({ ...r })),
    },
    topics: payload.topics.map((t) => ({ ...t })),
  };

  if (serializeLen(working) <= budgetChars) return working;

  // 1. Trim onDemandIndex first (lowest priority)
  while (working.rules.onDemandIndex.length > 0 && serializeLen(working) > budgetChars) {
    working.rules.onDemandIndex.pop();
  }
  if (serializeLen(working) <= budgetChars) return working;

  // 2. Shrink topic snippets, then drop excess topics
  for (const cap of [160, 100, 60]) {
    if (serializeLen(working) <= budgetChars) return working;
    for (const topic of working.topics) {
      topic.snippet = clipText(topic.snippet, cap);
    }
  }
  while (working.topics.length > 1 && serializeLen(working) > budgetChars) {
    working.topics.pop();
  }
  if (serializeLen(working) <= budgetChars) return working;

  // 3. Compact inline rule cue/action text while preserving ruleId, projectKey, drilldownRef, title
  for (const [cueCap, actionCap] of [
    [90, 140],
    [60, 100],
    [40, 70],
  ] as const) {
    if (serializeLen(working) <= budgetChars) return working;
    for (const rule of working.rules.inlineHighMatch) {
      rule.cue = clipText(rule.cue, cueCap);
      rule.action = clipText(rule.action, actionCap);
    }
    for (const rp of working.routedProjects) {
      rp.reason = clipText(rp.reason, 80);
    }
  }
  if (serializeLen(working) <= budgetChars) return working;

  // 4. Last resort: drop remaining topic before touching the top inline rule
  while (working.topics.length > 0 && serializeLen(working) > budgetChars) {
    working.topics.pop();
  }
  while (working.rules.inlineHighMatch.length > 1 && serializeLen(working) > budgetChars) {
    working.rules.inlineHighMatch.pop();
  }

  return working;
}

/**
 * Retrieve and budget-pack cross-repo `cross_repo` rules + high-relevance topic snippets
 * for routed related repositories. Returns `{ relatedContext: null }` when no related repo
 * is activated or nothing matches.
 */
export function assembleRelatedContext(
  db: Db,
  input: {
    projectKey: string;
    query: string;
    targetPaths?: readonly string[];
    targetPathsSource?: 'explicit' | 'git_dirty';
    maxChars: number;
    excludeRuleIds?: ReadonlySet<number>;
    includeRules?: boolean;
    includeTopics?: boolean;
  },
): AssembleRelatedContextResult {
  const effectivePaths = selectRelevantDirtyPathsForCrossRepo(
    input.targetPaths ?? [],
    input.query,
    input.targetPathsSource ?? 'explicit',
  );
  const routedProjects = resolveRelatedContextTargets(db, {
    projectKey: input.projectKey,
    query: input.query,
    targetPaths: effectivePaths,
    targetPathsSource: 'explicit',
    maxProjects: RELATED_CONTEXT_MAX_PROJECTS,
  });

  if (routedProjects.length === 0) {
    return { relatedContext: null, cueScores: {}, routedProjects: [] };
  }

  const budgetChars = Math.min(
    RELATED_CONTEXT_MAX_BUDGET_CHARS,
    Math.floor(Math.max(input.maxChars, 1000) * RELATED_CONTEXT_BUDGET_RATIO),
  );

  const cueScores: Record<number, number> = {};
  const inlineCandidates: RelatedInlineRuleItem[] = [];
  const indexCandidates: Array<RelatedIndexRuleItem & { score: number }> = [];
  const topicsByProject: RelatedTopicItem[][] = [];
  const seenRuleIds = new Set<number>(input.excludeRuleIds ?? []);

  for (const target of routedProjects) {
    if (input.includeRules !== false) {
      const selected = selectRulesForRunContext(db, {
        projectKey: target.projectKey,
        queryText: input.query,
        targetPaths: effectivePaths,
        propagationOnly: 'cross_repo',
        excludeGlobal: true,
        excludeRuleIds: seenRuleIds,
        inlineScoreThreshold: RELATED_CONTEXT_INLINE_RULE_THRESHOLD,
        maxInlineRules: RELATED_CONTEXT_MAX_INLINE_RULES,
      });

      for (const [idStr, score] of Object.entries(selected.cueScores)) {
        const rid = Number(idStr);
        cueScores[rid] = Math.max(cueScores[rid] ?? 0, score);
      }

      for (const r of selected.inlineRules) {
        if (seenRuleIds.has(r.id)) continue;
        seenRuleIds.add(r.id);
        inlineCandidates.push({
          ruleId: r.id,
          projectKey: target.projectKey,
          drilldownRef: `rule:${r.id}`,
          title: redactText(r.title),
          cue: redactText(r.cue ?? ''),
          action: redactText(r.action),
          cueScore: selected.cueScores[r.id] ?? RELATED_CONTEXT_INLINE_RULE_THRESHOLD,
        });
      }

      for (const r of selected.indexRules) {
        if (seenRuleIds.has(r.id)) continue;
        seenRuleIds.add(r.id);
        indexCandidates.push({
          ruleId: r.id,
          projectKey: target.projectKey,
          drilldownRef: `rule:${r.id}`,
          title: redactText(r.title),
          cue: redactText(r.cue ?? ''),
          score: selected.cueScores[r.id] ?? 0,
        });
      }
    }

    if (input.includeTopics !== false) {
      try {
        // Use maxChars: 2400 so `Math.ceil(maxChars / 1200)` allows 2 candidates inside searchTopicKnowledge,
        // and minScore: 28 so exact title matches survive even in 1-topic repos (where IDF = ln(1.5) ~= 0.405 -> 32.4).
        const topicRes = searchTopicKnowledge(db, {
          query: input.query,
          projectKey: target.projectKey,
          limit: 2,
          maxChars: 2400,
          minScore: 28,
        });
        const hits: RelatedTopicItem[] = topicRes.hits.map((t) => ({
          topicId: t.topicId,
          projectKey: target.projectKey,
          drilldownRef: `topic:${t.topicId}`,
          title: redactText(t.title),
          freshness: t.freshness,
          verification: t.verification,
          snippet: clipText(t.snippet, RELATED_CONTEXT_TOPIC_SNIPPET_MAX_CHARS),
        }));
        if (hits.length > 0) {
          topicsByProject.push(hits);
        }
      } catch {
        // ignore project topic errors
      }
    }
  }

  // Round-robin inline rules across routed projects (by score) so when 2 hosts both match strongly,
  // each gets represented within the global cap of 2 inline rules!
  inlineCandidates.sort((a, b) => b.cueScore - a.cueScore || a.ruleId - b.ruleId);
  const inlineHighMatch: RelatedInlineRuleItem[] = [];
  const usedInlineIds = new Set<number>();
  if (routedProjects.length > 1) {
    for (const target of routedProjects) {
      const topForProject = inlineCandidates.find(
        (r) => r.projectKey === target.projectKey && !usedInlineIds.has(r.ruleId),
      );
      if (topForProject && inlineHighMatch.length < RELATED_CONTEXT_MAX_INLINE_RULES) {
        inlineHighMatch.push(topForProject);
        usedInlineIds.add(topForProject.ruleId);
      }
    }
  }
  for (const r of inlineCandidates) {
    if (inlineHighMatch.length >= RELATED_CONTEXT_MAX_INLINE_RULES) break;
    if (usedInlineIds.has(r.ruleId)) continue;
    inlineHighMatch.push(r);
    usedInlineIds.add(r.ruleId);
  }

  // Remaining inline overflow spills gracefully into onDemandIndex
  for (const r of inlineCandidates) {
    if (usedInlineIds.has(r.ruleId)) continue;
    indexCandidates.push({
      ruleId: r.ruleId,
      projectKey: r.projectKey,
      drilldownRef: r.drilldownRef,
      title: r.title,
      cue: r.cue,
      score: r.cueScore,
    });
  }

  const onDemandIndex: RelatedIndexRuleItem[] = indexCandidates
    .sort((a, b) => b.score - a.score || a.ruleId - b.ruleId)
    .slice(0, RELATED_CONTEXT_MAX_INDEX_RULES)
    .map(({ score: _score, ...item }) => item);

  // Round-robin topics across routed projects, capped at RELATED_CONTEXT_MAX_TOPICS (2)
  const topics: RelatedTopicItem[] = [];
  const seenTopicIds = new Set<number>();
  for (let round = 0; round < RELATED_CONTEXT_MAX_TOPICS && topics.length < RELATED_CONTEXT_MAX_TOPICS; round += 1) {
    for (const list of topicsByProject) {
      const candidate = list[round];
      if (!candidate || seenTopicIds.has(candidate.topicId)) continue;
      seenTopicIds.add(candidate.topicId);
      topics.push(candidate);
      if (topics.length >= RELATED_CONTEXT_MAX_TOPICS) break;
    }
  }

  if (inlineHighMatch.length === 0 && onDemandIndex.length === 0 && topics.length === 0) {
    return { relatedContext: null, cueScores, routedProjects };
  }

  // Keep only routedProjects that actually contributed rules/topics (or keep all routed projects for transparency)
  const contributingKeys = new Set<string>([
    ...inlineHighMatch.map((r) => r.projectKey),
    ...onDemandIndex.map((r) => r.projectKey),
    ...topics.map((t) => t.projectKey),
  ]);
  const activeRouted = routedProjects
    .filter((rp) => contributingKeys.has(rp.projectKey))
    .map((rp) => ({
      projectKey: rp.projectKey,
      relation: rp.relation,
      reason: rp.reason,
    }));

  const rawPayload: RelatedContextPayload = {
    budgetChars,
    routedProjects: activeRouted,
    rules: {
      inlineHighMatch,
      onDemandIndex,
    },
    topics,
  };

  return {
    relatedContext: trimRelatedPayloadToBudget(rawPayload, budgetChars),
    cueScores,
    routedProjects,
  };
}

/**
 * Render a compact Markdown section for `navmark context` CLI output.
 */
export function renderRelatedContextMarkdown(related: RelatedContextPayload): string {
  const lines: string[] = ['## Related Repository Contracts'];
  for (const rp of related.routedProjects) {
    lines.push(`- Routed \`${rp.projectKey}\` [${rp.relation}] (${rp.reason})`);
  }
  for (const r of related.rules.inlineHighMatch) {
    lines.push(
      `- [${r.drilldownRef} · ${r.projectKey}] **${r.title}**${r.cue ? ` (cue: ${r.cue})` : ''}: ${r.action}`,
    );
  }
  for (const r of related.rules.onDemandIndex) {
    lines.push(
      `- [${r.drilldownRef} · ${r.projectKey} · index] ${r.title}${r.cue ? ` (cue: ${r.cue})` : ''}`,
    );
  }
  for (const t of related.topics) {
    lines.push(
      `- [${t.drilldownRef} · ${t.projectKey} · ${t.freshness}/${t.verification}] **${t.title}**: ${t.snippet}`,
    );
  }
  return lines.join('\n');
}
