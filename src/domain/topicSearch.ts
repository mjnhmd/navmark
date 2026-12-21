import type { Db } from '../db/index.js';
import { tokenizeSearchText } from '../indexer/chunks.js';
import { redactText } from './projectKey.js';
import { requireProject } from './projects.js';
import { showTopic, type TopicVerification } from './topics.js';

const DEFAULT_LIMIT = 5;
const DEFAULT_MAX_CHARS = 6_000;
const MIN_MAX_CHARS = 200;
const MAX_MAX_CHARS = 20_000;
const MAX_EVIDENCE_REFS = 8;
const MAX_CODE_REFS = 8;

export type TopicFreshness = 'fresh' | 'stale' | 'uncompiled';

export interface TopicSearchSourceRef {
  sourceId: number;
  ordinal: number;
  path: string;
  heading: string;
  sourceVersion: string | null;
  observedAt: string;
  role: 'current' | 'proposal' | 'history';
  fresh: boolean;
}

export interface TopicSearchCodeRef {
  projectKey: string;
  checkoutId: number;
  path: string;
  line: number;
  commitSha: string | null;
}

export interface TopicSearchHit {
  topicId: number;
  projectKey: string;
  topicKey: string;
  title: string;
  snippet: string;
  freshness: TopicFreshness;
  verification: TopicVerification;
  conflictNote: string | null;
  generatedBy: string | null;
  generatedAt: string | null;
  promptVersion: string | null;
  evidenceGaps: string[];
  sourceRefs: TopicSearchSourceRef[];
  sourceRefsTruncated: boolean;
  codeRefs: number;
  staleCodeRefs: number;
  codeReferences: TopicSearchCodeRef[];
  codeReferencesTruncated: boolean;
  truncated: boolean;
}

export interface TopicSearchResult {
  query: string;
  hits: TopicSearchHit[];
  searched: number;
  candidates: number;
  skippedByBudget: number;
  usedChars: number;
  maxChars: number;
  warnings: string[];
}

interface TopicCandidateRow {
  id: number;
  project_key: string;
  topic_key: string;
  title: string;
  summary: string | null;
  verification: TopicVerification;
}

function clamp(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const chosen = Number.isInteger(value) ? (value as number) : fallback;
  return Math.min(Math.max(chosen, minimum), maximum);
}

function scoreCandidate(
  row: TopicCandidateRow,
  query: string,
  tokens: string[],
  weights: Map<string, number>,
): { score: number; hasStrongMatch: boolean } {
  const title = row.title.toLowerCase();
  const key = row.topic_key.toLowerCase();
  const summary = (row.summary ?? '').toLowerCase();
  const phrase = query.toLowerCase();
  let score = 0;

  const titleOrKeyPhraseMatch = Boolean(
    phrase && (title.includes(phrase) || key.includes(phrase)),
  );
  if (title === phrase) score += 1_000;
  else if (title.includes(phrase)) score += 500;
  if (key === phrase) score += 400;
  else if (key.includes(phrase)) score += 240;
  if (summary.includes(phrase)) score += 160;

  let matchedTokenCount = 0;
  for (const token of tokens) {
    const lowered = token.toLowerCase();
    const weight = weights.get(token) ?? 1;
    let tokenMatched = false;
    if (title.includes(lowered)) {
      score += 80 * weight;
      tokenMatched = true;
    }
    if (key.includes(lowered)) {
      score += 50 * weight;
      tokenMatched = true;
    }
    if (summary.includes(lowered)) {
      score += 12 * weight;
      tokenMatched = true;
    }
    if (tokenMatched) matchedTokenCount += 1;
  }

  if (row.summary === null) score -= 25;
  if (row.verification === 'conflicted') score -= 10;
  return {
    score,
    hasStrongMatch: titleOrKeyPhraseMatch || matchedTokenCount >= 2,
  };
}

function snippetAround(
  text: string,
  query: string,
  tokens: string[],
  budget: number,
): { snippet: string; truncated: boolean } {
  const clean = redactText(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= budget) return { snippet: clean, truncated: false };

  const lower = clean.toLowerCase();
  const phraseIndex = lower.indexOf(query.toLowerCase());
  const tokenIndexes = tokens
    .map((token) => lower.indexOf(token.toLowerCase()))
    .filter((index) => index >= 0);
  const index =
    phraseIndex >= 0 ? phraseIndex : tokenIndexes.length > 0 ? Math.min(...tokenIndexes) : 0;
  const before = Math.min(100, Math.floor(budget / 4));
  const start = Math.max(0, index - before);
  const end = Math.min(clean.length, start + Math.max(1, budget - 2));
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return {
    snippet: `${prefix}${clean.slice(start, end)}${suffix}`.slice(0, budget),
    truncated: true,
  };
}

function codeReferences(
  db: Db,
  topicId: number,
): { refs: TopicSearchCodeRef[]; truncated: boolean } {
  const rows = db
    .prepare<{
      path: string;
      line: number;
      commit_sha: string | null;
      checkout_id: number;
      project_key: string;
    }>(
      `SELECT r.path, r.line, r.commit_sha, r.checkout_id, p.project_key
         FROM knowledge_topic_code_ref r
         JOIN checkout c ON c.id = r.checkout_id
         JOIN project p ON p.id = c.project_id
        WHERE r.topic_id = ?
        ORDER BY p.project_key, r.path, r.line
        LIMIT ?`,
    )
    .all(topicId, MAX_CODE_REFS + 1);
  return {
    refs: rows.slice(0, MAX_CODE_REFS).map((row) => ({
      projectKey: row.project_key,
      checkoutId: row.checkout_id,
      path: redactText(row.path),
      line: row.line,
      commitSha: row.commit_sha,
    })),
    truncated: rows.length > MAX_CODE_REFS,
  };
}

export function searchTopicKnowledge(
  db: Db,
  options: {
    query: string;
    projectKey?: string;
    limit?: number;
    maxChars?: number;
    minScore?: number;
    requireStrongMatch?: boolean;
  },
): TopicSearchResult {
  const query = redactText(options.query.trim());
  const limit = clamp(options.limit, DEFAULT_LIMIT, 1, 50);
  const maxChars = clamp(options.maxChars, DEFAULT_MAX_CHARS, MIN_MAX_CHARS, MAX_MAX_CHARS);
  const minScore =
    typeof options.minScore === 'number' && Number.isFinite(options.minScore)
      ? Math.max(0, options.minScore)
      : 0;
  const requireStrongMatch = options.requireStrongMatch === true;
  const tokens = tokenizeSearchText(query).slice(0, 80);
  const project = options.projectKey ? requireProject(db, options.projectKey) : null;
  const rows = db
    .prepare<TopicCandidateRow>(
      `SELECT t.id, t.topic_key, t.title, t.summary, t.verification, p.project_key
         FROM knowledge_topic t
         JOIN project p ON p.id = t.project_id
        ${project ? 'WHERE t.project_id = ?' : ''}
        ORDER BY t.id`,
    )
    .all(...(project ? [project.id] : []));

  const weights = new Map(
    tokens.map((token) => {
      const count = rows.filter((row) =>
        `${row.title} ${row.topic_key} ${row.summary ?? ''}`.toLowerCase().includes(token),
      ).length;
      return [token, Math.log(1 + rows.length / (count + 1))];
    }),
  );

  const ranked = query
    ? rows
        .map((row) => {
          const scored = scoreCandidate(row, query, tokens, weights);
          return { row, score: scored.score, hasStrongMatch: scored.hasStrongMatch };
        })
        .filter(
          (entry) =>
            entry.score > 0 &&
            entry.score >= minScore &&
            (!requireStrongMatch || entry.hasStrongMatch),
        )
        .sort(
          (left, right) =>
            right.score - left.score ||
            left.row.project_key.localeCompare(right.row.project_key) ||
            left.row.id - right.row.id,
        )
    : [];

  const cutoff = (ranked[0]?.score ?? 0) * 0.55;
  const candidateLimit = Math.min(ranked.length, limit, Math.ceil(maxChars / 1200));
  const candidates = ranked
    .filter(
      (entry) =>
        entry.score >= cutoff ||
        `${entry.row.title} ${entry.row.topic_key} ${entry.row.summary ?? ''}`
          .toLowerCase()
          .includes(query.toLowerCase()),
    )
    .slice(0, candidateLimit);

  const evaluated = candidates
    .map((candidate) => {
      const topic = showTopic(db, candidate.row.id);
      const freshness: TopicFreshness =
        topic.summary === null ? 'uncompiled' : topic.summaryStale ? 'stale' : 'fresh';
      const penalty = freshness === 'stale' ? 18 : freshness === 'uncompiled' ? 35 : 0;
      return { candidate, topic, freshness, rank: candidate.score - penalty };
    })
    .sort((left, right) => right.rank - left.rank || left.candidate.row.id - right.candidate.row.id);

  const hits: TopicSearchHit[] = [];
  let usedChars = 0;
  let skippedByBudget = 0;

  for (const item of evaluated) {
    if (hits.length >= limit) break;
    const remaining = maxChars - usedChars;
    if (remaining <= 0 || (remaining < 80 && hits.length > 0)) {
      skippedByBudget += 1;
      continue;
    }

    const sourceText = item.topic.summary ?? `${item.topic.title} (${item.topic.topicKey})`;
    const snippetBudget = Math.max(1, Math.min(1_200, remaining));
    const snippet = snippetAround(sourceText, query, tokens, snippetBudget);
    const evidence = item.topic.evidence.slice(0, MAX_EVIDENCE_REFS).map((ref) => {
      const srcMeta = db
        .prepare<{ sourceVersion: string | null; observedAt: string }>(
          'SELECT source_version AS sourceVersion, observed_at AS observedAt FROM source WHERE id = ?',
        )
        .get(ref.sourceId) ?? { sourceVersion: null, observedAt: item.topic.updatedAt };
      return {
        sourceId: ref.sourceId,
        ordinal: ref.ordinal,
        path: redactText(ref.path),
        heading: redactText(ref.heading),
        sourceVersion: srcMeta.sourceVersion,
        observedAt: srcMeta.observedAt,
        role: ref.role,
        fresh: ref.fresh,
      };
    });
    const code = codeReferences(db, item.topic.id);
    const conflictNote = item.topic.conflictNote ? redactText(item.topic.conflictNote) : null;
    const gaps: string[] = [];
    if (item.freshness === 'uncompiled') gaps.push('Topic summary not yet compiled');
    if (item.topic.staleEvidence > 0) gaps.push(`${item.topic.staleEvidence} evidence chunk(s) drifted`);
    if (item.topic.staleCode > 0) gaps.push(`${item.topic.staleCode} code citation(s) drifted`);
    if (item.topic.verification === 'unverified') {
      gaps.push('Unverified against current source code / test execution');
    }

    hits.push({
      topicId: item.topic.id,
      projectKey: item.topic.projectKey,
      topicKey: item.topic.topicKey,
      title: redactText(item.topic.title),
      snippet: snippet.snippet,
      freshness: item.freshness,
      verification: item.topic.verification,
      conflictNote,
      generatedBy: item.topic.generatedBy ? redactText(item.topic.generatedBy) : null,
      generatedAt: item.topic.generatedAt,
      promptVersion: item.topic.promptVersion,
      evidenceGaps: gaps,
      sourceRefs: evidence,
      sourceRefsTruncated: item.topic.evidence.length > MAX_EVIDENCE_REFS,
      codeRefs: item.topic.codeRefs,
      staleCodeRefs: item.topic.staleCode,
      codeReferences: code.refs,
      codeReferencesTruncated: code.truncated,
      truncated: snippet.truncated,
    });
    usedChars += snippet.snippet.length;
  }

  return {
    query,
    hits,
    searched: rows.length,
    candidates: candidates.length,
    skippedByBudget,
    usedChars,
    maxChars,
    warnings: [
      'Topic summaries and outlines are documentation projections; verify against live code and tests.',
    ],
  };
}
