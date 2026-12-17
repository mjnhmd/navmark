/**
 * `navmark knowledge`: FTS5 BM25 section search, doc sources, deterministic topic outlines, and reindex.
 */

import { openDb } from '../../db/index.js';
import { ValidationError } from '../../domain/errors.js';
import { configuredDbPath } from '../../domain/installation.js';
import {
  listProjectKnowledge,
  readKnowledgeSource,
  reindexKnowledge,
} from '../../domain/knowledge.js';
import { searchProjectKnowledge } from '../../domain/knowledgeSearch.js';
import {
  listTopics,
  proposeTopics,
  showTopic,
  synthesizeDeterministicTopicOutline,
} from '../../domain/topics.js';
import { createPluginContext, getActivePluginSurface } from '../../server/wave2Bridge.js';
import { getNumberFlag, getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

export async function runKnowledgeCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = parsed.positionals[0] ?? 'search';
  const rest = parsed.positionals.slice(1);

  const db = openDb(configuredDbPath());
  try {
    if (sub === 'search') {
      const query = (getStringFlag(parsed, 'q', 'query') ?? rest.join(' ')).trim();
      if (!query) throw new ValidationError('Usage: navmark knowledge search "<query>" [--project <key>]');
      const surface = await getActivePluginSurface();
      const res = await searchProjectKnowledge(db, {
        query,
        projectKey: getStringFlag(parsed, 'project'),
        limit: getNumberFlag(parsed, 'limit', 8) ?? 8,
        expandChars: getNumberFlag(parsed, 'expand', 1200) ?? 1200,
        reranker: surface.reranker
          ? {
              adapter: surface.reranker.adapter,
              ctx: createPluginContext(db, surface.reranker.pluginId),
            }
          : null,
        log: { actor: 'cli:knowledge' },
      });
      emitOutput(io, jsonMode, res, () => {
        const lines: string[] = [];
        if (res.topicHits.length > 0) {
          lines.push('Topics:');
          for (const t of res.topicHits) {
            lines.push(`  [topic#${t.topicId}] ${t.title} (${t.projectKey}) — ${t.snippet.slice(0, 120)}`);
          }
        }
        if (res.hits.length > 0) {
          lines.push('Chunks:');
          for (const h of res.hits) {
            lines.push(`  [source#${h.sourceId} · ${h.path} · ${h.heading}] ${h.snippet.slice(0, 140)}`);
          }
        }
        return lines.join('\n') || 'No matching knowledge sections found.';
      });
      return 0;
    }

    if (sub === 'sources') {
      const projectKey = getStringFlag(parsed, 'project') ?? rest[0];
      if (!projectKey) throw new ValidationError('Usage: navmark knowledge sources --project <key>');
      const docs = listProjectKnowledge(db, projectKey, {
        limit: getNumberFlag(parsed, 'limit', 200) ?? 200,
        includeStale: hasFlag(parsed, 'include-stale'),
      });
      emitOutput(io, jsonMode, { project: projectKey, docs }, () =>
        formatTable(
          ['Source ID', 'Category', 'State', 'Path'],
          docs.map((d) => [String(d.sourceId), d.category, d.state, d.path]),
        ),
      );
      return 0;
    }

    if (sub === 'read') {
      const sourceId = Number(rest[0]);
      if (!Number.isInteger(sourceId) || sourceId <= 0) {
        throw new ValidationError('Usage: navmark knowledge read <sourceId>');
      }
      const source = readKnowledgeSource(db, sourceId, {
        offset: getNumberFlag(parsed, 'offset', 0) ?? 0,
        maxChars: getNumberFlag(parsed, 'max-chars', 30_000) ?? 30_000,
      });
      emitOutput(io, jsonMode, source, () => `# ${source.path} (${source.projectKey})\n\n${source.text}`);
      return 0;
    }

    if (sub === 'topics') {
      const action = rest[0] ?? 'list';
      if (action === 'show') {
        const topicId = Number(rest[1]);
        if (!Number.isInteger(topicId) || topicId <= 0) {
          throw new ValidationError('Usage: navmark knowledge topics show <topicId>');
        }
        let topic = showTopic(db, topicId);
        if (!topic.summary) {
          if (synthesizeDeterministicTopicOutline(db, topicId)) {
            topic = showTopic(db, topicId);
          }
        }
        emitOutput(
          io,
          jsonMode,
          topic,
          () => `# ${topic.title} (${topic.projectKey})\n\n${topic.summary ?? '(no outline)'}`,
        );
        return 0;
      }

      const projectKey = getStringFlag(parsed, 'project') ?? rest[1];
      if (!projectKey) {
        throw new ValidationError('Usage: navmark knowledge topics <list|propose> --project <key>');
      }
      if (action === 'propose') {
        const proposed = proposeTopics(db, projectKey, { synthesizeDeterministic: true });
        for (const t of listTopics(db, projectKey)) {
          if (!t.summary) synthesizeDeterministicTopicOutline(db, t.id);
        }
        emitOutput(
          io,
          jsonMode,
          { project: projectKey, ...proposed },
          () => `Proposed ${proposed.topics} topic(s) (${proposed.created} newly created) for ${projectKey}.`,
        );
        return 0;
      }

      let topics = listTopics(db, projectKey);
      let synthesized = false;
      for (const t of topics) {
        if (!t.summary && synthesizeDeterministicTopicOutline(db, t.id)) {
          synthesized = true;
        }
      }
      if (synthesized) topics = listTopics(db, projectKey);
      emitOutput(io, jsonMode, { project: projectKey, topics }, () =>
        formatTable(
          ['ID', 'Verification', 'Generated By', 'Title'],
          topics.map((t) => [String(t.id), t.verification, t.generatedBy ?? 'deterministic', t.title]),
        ),
      );
      return 0;
    }

    if (sub === 'reindex') {
      const projectKey = getStringFlag(parsed, 'project') ?? rest[0];
      const res = reindexKnowledge(db, projectKey ? { projectKey } : {});
      emitOutput(io, jsonMode, res, () => `Reindexed ${res.sources} knowledge source(s) (${res.chunks} chunks).`);
      return 0;
    }

    throw new ValidationError(
      `Unknown knowledge subcommand '${sub}' (expected: search, sources, read, topics, reindex)`,
    );
  } finally {
    db.close();
  }
}
