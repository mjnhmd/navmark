/**
 * `navmark history`: Built-in local AI coding session history search, reader, and insights (`wip|how|fix|blame`).
 */

import { existsSync } from 'node:fs';

import { openDb } from '../../db/index.js';
import { ValidationError } from '../../domain/errors.js';
import {
  historyInsight,
  readHistory,
  refreshHistory,
  searchHistory,
  type HistoryInsightMode,
} from '../../domain/history.js';
import { configuredDbPath } from '../../domain/installation.js';
import { getNumberFlag, getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

export async function runHistoryCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = parsed.positionals[0] ?? 'wip';
  const rest = parsed.positionals.slice(1);
  const dbPath = configuredDbPath();
  // `search` records `metric_event(kind='history_query')` into main DB so `navmark stats` stays accurate.
  const openReadonly = sub !== 'search';
  const db = existsSync(dbPath) ? openDb(dbPath, { readonly: openReadonly }) : null;

  try {
    if (sub === 'refresh') {
      const res = await refreshHistory({
        fastOnly: hasFlag(parsed, 'fast'),
        options: { mainDb: db },
      });
      emitOutput(io, jsonMode, res, () =>
        `History refreshed (${res.status}): ${res.sessionsIndexed} sessions indexed (${res.filesUpdated} updated / ${res.filesDiscovered} discovered)`,
      );
      return 0;
    }

    if (sub === 'search') {
      const query = (getStringFlag(parsed, 'q', 'query') ?? rest.join(' ')).trim();
      if (!query) throw new ValidationError('Usage: navmark history search "<keywords>" [--project <key>]');
      const res = await searchHistory({
        query,
        projectKey: getStringFlag(parsed, 'project'),
        harness: getStringFlag(parsed, 'harness'),
        limit: getNumberFlag(parsed, 'limit', 15) ?? 15,
        contextTurns: getNumberFlag(parsed, 'context', 1) ?? 1,
        includeReviews: hasFlag(parsed, 'include-reviews'),
        options: { mainDb: db },
      });
      emitOutput(io, jsonMode, res, () =>
        formatTable(
          ['Harness', 'Session ID', 'Project', 'Title', 'Snippet'],
          res.hits.map((h) => [
            h.session.harness,
            h.session.id.slice(0, 16),
            h.session.projectKey ?? h.session.project ?? '-',
            h.title || '(untitled)',
            (h.snippets[0] ?? '').replace(/\s+/g, ' ').slice(0, 52),
          ]),
        ),
      );
      return 0;
    }

    if (sub === 'read' || sub === 'show') {
      const sessionId = rest[0];
      if (!sessionId) throw new ValidationError('Usage: navmark history read <sessionId> [--harness claude-code|codex]');
      const res = await readHistory({
        sessionId,
        harness: getStringFlag(parsed, 'harness'),
        offset: getNumberFlag(parsed, 'offset', 0) ?? 0,
        limit: getNumberFlag(parsed, 'limit', 30) ?? 30,
        tail: hasFlag(parsed, 'tail'),
        options: { mainDb: db },
      });
      emitOutput(io, jsonMode, res, () =>
        [
          `Session [${res.session.harness}:${res.session.id}] — ${res.session.title || '(untitled)'}`,
          `  Project: ${res.session.projectKey ?? res.session.project ?? '-'} · Messages: ${res.window.total}`,
          ...res.messages.map(
            (m) => `\n[${m.ordinal ?? '-'} · ${m.role}/${m.kind ?? 'message'} · ${m.time ?? ''}]\n${m.text}`,
          ),
        ].join('\n'),
      );
      return 0;
    }

    if (sub === 'wip' || sub === 'how' || sub === 'fix' || sub === 'blame') {
      const query = (getStringFlag(parsed, 'q', 'query') ?? rest.join(' ')).trim() || null;
      const res = await historyInsight({
        mode: sub as HistoryInsightMode,
        query,
        projectKey: getStringFlag(parsed, 'project') ?? null,
        limit: getNumberFlag(parsed, 'limit', 12) ?? 12,
        options: { mainDb: db },
      });
      emitOutput(io, jsonMode, res, () =>
        [
          `History Insight [${res.mode}] (${res.scope})`,
          JSON.stringify(res.data, null, 2),
        ].join('\n'),
      );
      return 0;
    }

    throw new ValidationError(
      `Unknown history subcommand '${sub}' (expected: search, read, show, wip, how, fix, blame, refresh)`,
    );
  } finally {
    db?.close();
  }
}
