/**
 * Unified project knowledge search: fresh compiled/deterministic topics first,
 * seamlessly supplemented by FTS5 BM25 section chunks (and optional `RerankerAdapter`).
 */

import type { Db } from '../db/index.js';
import type { PluginContext, RerankerAdapter } from '../shared/pluginSdk.js';
import { searchKnowledgeReranked, type KnowledgeSearchResult } from './knowledge.js';
import { searchTopicKnowledge, type TopicSearchHit } from './topicSearch.js';

export interface UnifiedKnowledgeResult extends KnowledgeSearchResult {
  topicHits: TopicSearchHit[];
}

export async function searchProjectKnowledge(
  db: Db,
  options: {
    query: string;
    projectKey?: string;
    limit?: number;
    expandChars?: number;
    rerank?: boolean;
    reranker?: { adapter: RerankerAdapter; ctx: PluginContext } | null;
    log?: { actor: string };
  },
): Promise<UnifiedKnowledgeResult> {
  const topicRes = searchTopicKnowledge(db, {
    query: options.query,
    projectKey: options.projectKey,
    limit: Math.min(options.limit ?? 5, 10),
  });

  const chunkRes = await searchKnowledgeReranked(db, {
    query: options.query,
    projectKey: options.projectKey,
    limit: options.limit ?? 8,
    expandChars: options.expandChars,
    rerank: options.rerank,
    reranker: options.reranker,
    log: options.log,
  });

  return {
    ...chunkRes,
    topicHits: topicRes.hits,
  };
}
