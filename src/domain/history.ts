/**
 * Domain bridge for NavMark's built-in pure-TypeScript local AI coding session history engine.
 *
 * Replaces external history binary invocations with isolated `history.db` WAL + FTS5 queries,
 * preserving untrusted-history framing and 2-pass credential redaction.
 */

import { existsSync } from 'node:fs';

import { defaultDbPath, openDb, openHistoryDb, type Db } from '../db/index.js';
import {
  historyInsight as runHistoryInsight,
  readHistory as runReadHistory,
  refreshHistory as runRefreshHistory,
  searchHistory as runSearchHistory,
  type HistoryInsightOptions,
  type HistoryReadOptions,
  type HistorySearchOptions,
} from '../history/index.js';
import { loadPluginRegistry } from '../plugins/registry.js';
import type { HistoryAdapter } from '../shared/pluginSdk.js';
import { NotFoundError } from './errors.js';
import { navmarkAgentHome } from './installation.js';
import type {
  HistoryInsightMode,
  HistoryInsightResult,
  HistoryReadResult,
  HistoryRefreshResult,
  HistorySearchResult,
} from './types.js';

export type {
  HistoryInsightMode,
  HistoryInsightResult,
  HistoryReadResult,
  HistoryRefreshResult,
  HistorySearchResult,
};

export interface HistoryOptions {
  /** Optional already-open `history.db` handle (otherwise opened & closed automatically). */
  historyDb?: Db;
  /** Optional already-open `navmark.db` handle for Tier-1 `cwd -> projectKey` resolution. */
  mainDb?: Db | null;
  /** Override `history.db` file path when opening automatically. */
  historyDbPath?: string;
  /** Override agent transcript home directory (defaults to `NAVMARK_AGENT_HOME || os.homedir()`). */
  homeDir?: string;
  /** Extra plugin-provided transcript adapters. */
  extraAdapters?: readonly HistoryAdapter[];
}

export function historyProjectLabel(projectKey: string | null | undefined): string | null {
  if (!projectKey) return null;
  const trimmed = projectKey.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('/');
  return parts[parts.length - 1] || trimmed;
}

async function withHistoryHandles<T>(
  opts: HistoryOptions | undefined,
  fn: (ctx: {
    historyDb: Db;
    mainDb: Db | null;
    homeDir: string;
    extraAdapters?: readonly HistoryAdapter[];
  }) => Promise<T>,
): Promise<T> {
  const ownsHistory = !opts?.historyDb;
  const historyDb = opts?.historyDb ?? openHistoryDb(opts?.historyDbPath);

  let mainDb: Db | null = opts?.mainDb ?? null;
  let ownsMain = false;
  if (!mainDb && opts?.mainDb === undefined) {
    const mainPath = defaultDbPath();
    if (existsSync(mainPath)) {
      try {
        mainDb = openDb(mainPath, { readonly: true });
        ownsMain = true;
      } catch {
        mainDb = null;
      }
    }
  }

  try {
    let extraAdapters: readonly HistoryAdapter[] | undefined = opts?.extraAdapters;
    if (!extraAdapters) {
      try {
        const registry = await loadPluginRegistry({
          includeBuiltins: false,
        });
        const pluginAdapters = registry.getHistoryAdapters().map((entry) => entry.adapter);
        if (pluginAdapters.length > 0) {
          extraAdapters = pluginAdapters;
        }
      } catch {
        // non-fatal plugin discovery failure
      }
    }
    return await fn({
      historyDb,
      mainDb,
      homeDir: opts?.homeDir ?? navmarkAgentHome(),
      extraAdapters,
    });
  } finally {
    if (ownsMain && mainDb) {
      try {
        mainDb.close();
      } catch {
        // ignore close errors
      }
    }
    if (ownsHistory) {
      try {
        historyDb.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

export async function searchHistory(
  params: Omit<HistorySearchOptions, 'homeDir' | 'extraAdapters'> & {
    options?: HistoryOptions;
  },
): Promise<HistorySearchResult> {
  return withHistoryHandles(params.options, ({ historyDb, mainDb, homeDir, extraAdapters }) =>
    runSearchHistory(mainDb, historyDb, {
      query: params.query,
      projectKey: params.projectKey,
      cwd: params.cwd,
      harness: params.harness,
      limit: params.limit,
      contextTurns: params.contextTurns,
      includeReviews: params.includeReviews,
      autoSync: params.autoSync,
      homeDir,
      extraAdapters,
    }),
  );
}

export async function readHistory(
  params: Omit<HistoryReadOptions, 'homeDir' | 'extraAdapters'> & {
    options?: HistoryOptions;
  },
): Promise<HistoryReadResult> {
  return withHistoryHandles(params.options, async ({ historyDb, mainDb, homeDir, extraAdapters }) => {
    const res = await runReadHistory(mainDb, historyDb, {
      sessionId: params.sessionId,
      harness: params.harness,
      offset: params.offset,
      limit: params.limit,
      tail: params.tail,
      homeDir,
      extraAdapters,
    });
    if (!res) {
      throw new NotFoundError(`History session "${params.sessionId}" not found`);
    }
    return res;
  });
}

export async function historyInsight(params: {
  mode: HistoryInsightMode;
  query?: string | null;
  projectKey?: string | null;
  cwd?: string | null;
  limit?: number;
  autoSync?: boolean;
  options?: HistoryOptions;
}): Promise<HistoryInsightResult> {
  const insightOpts: Omit<HistoryInsightOptions, 'homeDir' | 'extraAdapters'> = {
    mode: params.mode,
    query: params.query,
    projectKey: params.projectKey,
    cwd: params.cwd,
    limit: params.limit,
    autoSync: params.autoSync,
  };
  return withHistoryHandles(params.options, ({ historyDb, mainDb, homeDir, extraAdapters }) =>
    runHistoryInsight(mainDb, historyDb, {
      ...insightOpts,
      homeDir,
      extraAdapters,
    }),
  );
}

export async function refreshHistory(
  params: {
    fastOnly?: boolean;
    budgetMs?: number;
    options?: HistoryOptions;
  } = {},
): Promise<HistoryRefreshResult> {
  return withHistoryHandles(params.options, ({ historyDb, mainDb, homeDir, extraAdapters }) =>
    runRefreshHistory(mainDb, historyDb, {
      homeDir,
      extraAdapters,
      fastOnly: params.fastOnly,
      budgetMs: params.budgetMs,
    }),
  );
}
