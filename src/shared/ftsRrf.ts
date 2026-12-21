/**
 * Shared FTS5 Dual-Index (Porter + Trigram) RRF Fusion, Soft Budget & Fuzzy Fallback Helpers.
 *
 * Used by both `src/domain/knowledge.ts` (`doc_chunk_fts*`) and `src/history/query.ts`
 * (`history_message_fts*`) to deliver sub-80ms narrow-column retrieval with zero body scans
 * during ranking.
 */

export const RRF_K = 60;
export const DEFAULT_FTS_SOFT_BUDGET_MS = 80;

export function escapeFtsToken(raw: string): string {
  return raw.replace(/"/g, '').trim();
}

export function buildFtsBooleanExpr(
  tokens: readonly string[],
  mode: 'AND' | 'OR',
  options: { prefix?: boolean; maxTokens?: number } = {},
): string | null {
  const maxTokens = options.maxTokens ?? 16;
  const cleaned = [...new Set(tokens.map(escapeFtsToken).filter(Boolean))].slice(0, maxTokens);
  if (cleaned.length === 0) return null;
  const suffix = options.prefix ? '*' : '';
  return cleaned.map((tok) => `"${tok}"${suffix}`).join(` ${mode} `);
}

/**
 * Extract raw `>= 3`-char substrings directly from the original query for SQLite FTS5 `trigram`
 * matching (preserves CJK 3+ char phrases, file paths, symbol tokens like `C++`, and error codes).
 */
export function extractTrigramSubstrings(rawQuery: string, maxParts = 4): string[] {
  const rawParts = rawQuery
    .trim()
    .split(/\s+/)
    .map((p) => p.replace(/^["'`()[\]{},;!?]+|["'`()[\]{},;!?]+$/g, '').trim())
    .filter((p) => Array.from(p).length >= 3);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const part of rawParts) {
    const clean = part.replace(/"/g, '').trim();
    if (Array.from(clean).length < 3) continue;
    // Cap overly long unbroken strings so trigram expression stays compact
    const bounded = Array.from(clean).slice(0, 32).join('');
    const key = bounded.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(bounded);
    if (unique.length >= maxParts) break;
  }
  return unique;
}

export function buildTrigramMatchExpr(
  substrings: readonly string[],
  mode: 'AND' | 'OR',
): string | null {
  const cleaned = substrings
    .map((s) => s.replace(/"/g, '').trim())
    .filter((s) => Array.from(s).length >= 3);
  if (cleaned.length === 0) return null;
  return cleaned.map((s) => `"${s}"`).join(` ${mode} `);
}

export interface RrfCandidateInput {
  rankPorter?: number;
  rankTrigram?: number;
  rankRecency?: number;
  fullMatch?: boolean;
  bonus?: number;
}

export function fuseRrfScores<K>(
  candidates: Map<K, RrfCandidateInput>,
  k: number = RRF_K,
): Array<{ key: K; score: number }> {
  const scored: Array<{ key: K; score: number }> = [];
  for (const [key, entry] of candidates.entries()) {
    let score = 0;
    if (entry.rankPorter !== undefined && entry.rankPorter >= 1) {
      score += 1 / (k + entry.rankPorter);
    }
    if (entry.rankTrigram !== undefined && entry.rankTrigram >= 1) {
      score += 0.85 / (k + entry.rankTrigram);
    }
    if (entry.rankRecency !== undefined && entry.rankRecency >= 1) {
      score += 0.25 / (k + entry.rankRecency);
    }
    if (entry.fullMatch) {
      score += 0.008;
    }
    if (entry.bonus) {
      score += entry.bonus;
    }
    scored.push({ key, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/**
 * Exact O(n) check for Optimal String Alignment / Damerau-Levenshtein distance <= 1
 * (single substitution, insertion, deletion, or adjacent character transposition).
 */
export function isDamerauLevenshteinAtMost1(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;

  if (la === lb) {
    let diff1 = -1;
    let diff2 = -1;
    for (let i = 0; i < la; i += 1) {
      if (a[i] !== b[i]) {
        if (diff1 === -1) diff1 = i;
        else if (diff2 === -1) diff2 = i;
        else return false;
      }
    }
    if (diff2 === -1) return true; // single substitution
    // adjacent transposition
    return diff2 === diff1 + 1 && a[diff1] === b[diff2] && a[diff2] === b[diff1];
  }

  // Length differs by 1: single insertion/deletion
  const shorter = la < lb ? a : b;
  const longer = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i += 1;
      j += 1;
    } else if (!skipped) {
      skipped = true;
      j += 1;
    } else {
      return false;
    }
  }
  return true;
}

const FUZZY_ASCII_TOKEN_RE = /^[a-z][a-z0-9_]{3,}$/i;

/**
 * Extract ASCII vocabulary tokens (length >= 4) from a bounded sample of titles/headings/paths.
 */
export function buildVocabularyFromTexts(texts: Iterable<string>, maxTerms = 4000): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) {
    if (!text) continue;
    const expanded = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    for (const raw of expanded.match(/[A-Za-z][A-Za-z0-9_]{3,}/g) ?? []) {
      const lower = raw.toLowerCase();
      counts.set(lower, (counts.get(lower) ?? 0) + 1);
      if (counts.size >= maxTerms) break;
    }
    if (counts.size >= maxTerms) break;
  }
  return counts;
}

/**
 * Attempt single-edit (Damerau-Levenshtein distance == 1) typo correction on ASCII tokens >= 4 chars
 * when primary + trigram search yield 0 hits.
 */
export function suggestFuzzyCorrectedQuery(
  rawQuery: string,
  vocabCounts: Map<string, number>,
): { correctedQuery: string; correctedTokens: string[] } | null {
  if (vocabCounts.size === 0) return null;
  const parts = rawQuery.trim().split(/\s+/).filter(Boolean).slice(0, 12);
  if (parts.length === 0) return null;

  let changed = false;
  const nextParts: string[] = [];
  const correctedTokens: string[] = [];

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (!FUZZY_ASCII_TOKEN_RE.test(lower) || vocabCounts.has(lower)) {
      nextParts.push(part);
      correctedTokens.push(lower);
      continue;
    }

    let bestCandidate: string | null = null;
    let bestFreq = -1;
    for (const [candidate, freq] of vocabCounts.entries()) {
      if (Math.abs(candidate.length - lower.length) > 1) continue;
      if (candidate === lower) continue;
      if (isDamerauLevenshteinAtMost1(lower, candidate)) {
        if (
          freq > bestFreq ||
          (freq === bestFreq && bestCandidate !== null && candidate.length < bestCandidate.length)
        ) {
          bestCandidate = candidate;
          bestFreq = freq;
        }
      }
    }

    if (bestCandidate) {
      changed = true;
      nextParts.push(bestCandidate);
      correctedTokens.push(bestCandidate);
    } else {
      nextParts.push(part);
      correctedTokens.push(lower);
    }
  }

  if (!changed) return null;
  return {
    correctedQuery: nextParts.join(' '),
    correctedTokens: [...new Set(correctedTokens)],
  };
}
