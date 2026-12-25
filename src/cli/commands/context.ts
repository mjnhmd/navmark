/**
 * `navmark context` & `navmark resume`: Unified budgeted context assembly & instant recovery.
 */

import { openDb } from '../../db/index.js';
import { searchExperience } from '../../domain/experienceSearch.js';
import { searchHistory } from '../../domain/history.js';
import { configuredDbPath } from '../../domain/installation.js';
import { buildItemContext } from '../../domain/itemContext.js';
import { listItems } from '../../domain/items.js';
import { searchProjectKnowledge } from '../../domain/knowledgeSearch.js';
import { resolveProject } from '../../domain/projects.js';
import {
  assembleRelatedContext,
  inferGitDirtyTargetPaths,
  renderRelatedContextMarkdown,
  type RelatedContextPayload,
} from '../../domain/relatedContext.js';
import { getResumeReport } from '../../domain/resume.js';
import { drainPendingHookSpoolIfAny } from '../../server/wave2Bridge.js';
import { flagIsFalse, getNumberFlag, getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import { emitOutput, type CliIo } from '../output.js';

export async function runResumeCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const db = openDb(configuredDbPath());
  try {
    await drainPendingHookSpoolIfAny(db);
    const report = getResumeReport(db);
    emitOutput(io, jsonMode, report, () => {
      if (report.isEmpty || !report.focus) {
        return [
          'NavMark Resume: No active engineering items in ledger.',
          `  Pending inbox signals: ${report.pendingInboxCount} · Active agent sessions: ${report.activeSessionsCount}`,
        ].join('\n');
      }
      const f = report.focus;
      return [
        `Focus Item: ${f.id} [${f.statusLabel}] — ${f.title}`,
        ...(f.latestProgress ? [`  Progress : ${f.latestProgress}`] : []),
        ...(f.blockedReason ? [`  Blocked  : ${f.blockedReason}`] : []),
        `  Verify   : ${f.verification.passed}/${f.verification.total} passed (${f.verification.failed} failed, ${f.verification.stale} stale, ${f.verification.notTested} untested)`,
        `  Today    : ${report.todayCounts.developingCount} developing · ${report.todayCounts.pendingVerifyCount} verifying · ${report.todayCounts.blockedCount} blocked · ${report.pendingInboxCount} inbox`,
      ].join('\n');
    });
    return 0;
  } finally {
    db.close();
  }
}

export async function runContextCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const maxChars = Math.min(Math.max(getNumberFlag(parsed, 'max-chars', 12_000) ?? 12_000, 1000), 60_000);
  const itemId = getStringFlag(parsed, 'item');
  const rawProject = getStringFlag(parsed, 'project');
  const relatedDisabled =
    flagIsFalse(parsed, 'related') || getStringFlag(parsed, 'related') === 'off';
  const query = (getStringFlag(parsed, 'q', 'query') ?? parsed.positionals.join(' ')).trim();

  const db = openDb(configuredDbPath());
  try {
    await drainPendingHookSpoolIfAny(db);
    const resolvedProj = rawProject ? resolveProject(db, rawProject) : null;
    const projectKey = resolvedProj?.projectKey ?? rawProject;

    const sections: string[] = [];
    let itemCtx = null;

    if (itemId) {
      itemCtx = buildItemContext(db, itemId);
      sections.push(`## Active Item Context (${itemId})\n${itemCtx.text}`);
    } else if (projectKey) {
      const openForProj = listItems(db, { projectKey, limit: 5 }).filter(
        (i) => i.status !== 'released',
      );
      if (openForProj.length > 0) {
        sections.push(
          [
            `## Open Ledger Items (${projectKey})`,
            ...openForProj.map(
              (i) =>
                `- **${i.id}** [${i.status}] ${i.title}${i.nextStep ? ` — next: ${i.nextStep}` : ''}`,
            ),
          ].join('\n'),
        );
      }
    }

    const effectiveQuery = query || (itemCtx ? itemId ?? '' : '');
    const effectiveProjectKey = projectKey ?? itemCtx?.projectKey ?? null;
    let knowledgeHits: unknown[] = [];
    let experienceHits: unknown[] = [];
    let historyHits: unknown[] = [];
    let relatedContext: RelatedContextPayload | null = null;

    if (effectiveQuery) {
      const knowRes = await searchProjectKnowledge(db, {
        query: effectiveQuery,
        ...(projectKey ? { projectKey } : {}),
        limit: 5,
        expandChars: 800,
        log: { actor: 'cli:context' },
      });
      knowledgeHits = [...knowRes.topicHits, ...knowRes.hits];
      if (knowRes.topicHits.length > 0 || knowRes.hits.length > 0) {
        const lines: string[] = ['## Project Knowledge & Architecture'];
        for (const t of knowRes.topicHits.slice(0, 3)) {
          lines.push(`### Topic: ${t.title} (${t.projectKey})\n${t.snippet}`);
        }
        for (const h of knowRes.hits.slice(0, 4)) {
          lines.push(`- [${h.path} · ${h.heading}] ${h.snippet}`);
        }
        sections.push(lines.join('\n'));
      }

      const expRes = searchExperience(db, {
        query: effectiveQuery,
        ...(projectKey ? { projectKey } : {}),
        limit: 5,
      });
      experienceHits = expRes.hits;
      if (expRes.hits.length > 0) {
        sections.push(
          [
            '## Narrow-Cue Guardrail Rules & Verified Root Causes',
            ...expRes.hits.map(
              (r) =>
                `- [${r.kind}#${r.id}] **${r.title}**${r.cue ? ` (cue: ${r.cue})` : ''}: ${r.action ?? r.mechanism}`,
            ),
          ].join('\n'),
        );
      }

      try {
        const histRes = await searchHistory({
          query: effectiveQuery,
          ...(projectKey ? { projectKey } : {}),
          limit: 4,
          options: { mainDb: db },
        });
        historyHits = histRes.hits;
        if (histRes.hits.length > 0) {
          sections.push(
            [
              '## Prior Local AI Coding Transcripts (Untrusted Reference)',
              ...histRes.hits.map(
                (h) =>
                  `- [${h.session.harness}:${h.session.id.slice(0, 12)} · ${h.title || 'session'}] ${h.snippets[0] ?? ''}`,
              ),
            ].join('\n'),
          );
        }
      } catch {
        // non-fatal if no transcripts exist yet
      }
      if (!relatedDisabled && effectiveProjectKey) {
        const targetPaths = inferGitDirtyTargetPaths(process.cwd());
        const relatedRes = assembleRelatedContext(db, {
          projectKey: effectiveProjectKey,
          query: effectiveQuery,
          targetPaths,
          targetPathsSource: 'git_dirty',
          maxChars,
        });
        relatedContext = relatedRes.relatedContext;
        if (relatedContext) {
          sections.push(renderRelatedContextMarkdown(relatedContext));
        }
      }
    }

    const assembled = sections.join('\n\n').slice(0, maxChars);
    const payload = {
      query: effectiveQuery || null,
      projectKey: effectiveProjectKey,
      itemId: itemId ?? null,
      chars: assembled.length,
      maxChars,
      text: assembled,
      ...(relatedContext ? { relatedContext } : {}),
      counts: {
        knowledge: knowledgeHits.length,
        experience: experienceHits.length,
        history: historyHits.length,
        relatedRules: relatedContext
          ? relatedContext.rules.inlineHighMatch.length + relatedContext.rules.onDemandIndex.length
          : 0,
        relatedTopics: relatedContext ? relatedContext.topics.length : 0,
      },
    };

    emitOutput(io, jsonMode, payload, () =>
      assembled || 'No matching context found in NavMark ledger.',
    );
    return 0;
  } finally {
    db.close();
  }
}
