/**
 * Deterministic experience search across active rules and reusable root causes
 * (`confirmed` + `auto_verified`). Drafts, candidates, and retired rules are excluded.
 */

import type { Db } from '../db/index.js';
import { tokenizeSearchText } from '../indexer/chunks.js';
import { redactText } from './projectKey.js';
import { requireProject } from './projects.js';
import { listRootCauses, listRules } from './rules.js';

export interface ExperienceHit {
  kind: 'rule' | 'root-cause';
  id: number;
  title: string;
  cue?: string | null;
  dimension?: 'inv' | 'dom';
  mechanism: string;
  scope: string | null;
  action: string | null;
  evidence: string | null;
  sourceBugs: string[];
  state: 'active' | 'confirmed' | 'auto_verified';
  updatedAt: string;
}

export function searchExperience(
  db: Db,
  options: { query: string; projectKey?: string; limit?: number },
): { hits: ExperienceHit[]; warnings: string[] } {
  const project = options.projectKey ? requireProject(db, options.projectKey) : null;
  const bugs = project
    ? new Set(
        db
          .prepare<{ item_id: string }>('SELECT item_id FROM item_project WHERE project_id = ?')
          .all(project.id)
          .map((row) => row.item_id),
      )
    : null;
  const clean = (value: string | null | undefined, max = 500): string | null =>
    value ? redactText(value).slice(0, max) : null;

  const rows: ExperienceHit[] = [
    ...listRules(db, { status: 'active' })
      .filter(
        (rule) =>
          !project ||
          rule.projectKey === project.projectKey ||
          rule.projectKey === 'GLOBAL' ||
          (bugs && rule.sourceBugs.some((id) => bugs.has(id))),
      )
      .map(
        (rule): ExperienceHit => ({
          kind: 'rule',
          id: rule.id,
          title: clean(rule.title, 160) ?? '',
          cue: clean(rule.cue, 160),
          dimension: rule.dimension ?? 'dom',
          mechanism: clean(rule.mechanism) ?? '',
          scope: clean(rule.scope, 200),
          action: clean(rule.action),
          evidence: clean(rule.evidence),
          sourceBugs: rule.sourceBugs,
          state: 'active',
          updatedAt: rule.updatedAt,
        }),
      ),
    ...listRootCauses(db, { state: 'reusable' })
      .filter((cause) => !bugs || bugs.has(cause.bugItemId))
      .map(
        (cause): ExperienceHit => ({
          kind: 'root-cause',
          id: cause.id,
          title: `${cause.state === 'auto_verified' ? '[Verified] ' : ''}${clean(cause.category, 140) ?? ''}`,
          mechanism: clean(cause.mechanism) ?? '',
          scope: clean(cause.scope, 200),
          action: clean(cause.avoidance),
          evidence: clean(cause.verification),
          sourceBugs: [cause.bugItemId],
          state: cause.state === 'confirmed' ? 'confirmed' : 'auto_verified',
          updatedAt: cause.updatedAt,
        }),
      ),
  ];

  const query = redactText(options.query.trim()).toLowerCase();
  const tokens = tokenizeSearchText(query).slice(0, 80);
  const limit = Math.min(Math.max(options.limit ?? 5, 1), 20);
  const hits = query
    ? rows
        .map((hit) => {
          const title = hit.title.toLowerCase();
          const cue = (hit.cue ?? '').toLowerCase();
          const body = [
            hit.title,
            hit.cue,
            hit.mechanism,
            hit.scope,
            hit.action,
            hit.evidence,
            ...hit.sourceBugs,
          ]
            .join(' ')
            .toLowerCase();
          const score =
            (title.includes(query) ? 30 : 0) +
            (cue.includes(query) ? 20 : 0) +
            (body.includes(query) ? 10 : 0) +
            tokens.reduce((sum, token) => sum + (body.includes(token) ? 1 : 0), 0);
          return { hit, score };
        })
        .filter((entry) => entry.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score ||
            b.hit.updatedAt.localeCompare(a.hit.updatedAt) ||
            a.hit.id - b.hit.id,
        )
        .slice(0, limit)
        .map((entry) => entry.hit)
    : [];

  return {
    hits,
    warnings: [
      'Includes active narrow-cue rules, human-confirmed root causes, and execution-verified root causes; always verify current code applicability.',
      ...(project
        ? ['Filtered by projectKey and linked source bug items; unbound rules are excluded.']
        : []),
    ],
  };
}
