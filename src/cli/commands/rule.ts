/**
 * `navmark rule` & `navmark exp`: Self-evolving narrow-cue guardrail rules & bug root-cause search.
 */

import { openDb } from '../../db/index.js';
import { ValidationError } from '../../domain/errors.js';
import { searchExperience } from '../../domain/experienceSearch.js';
import { distillExperienceWithPlugins } from '../../server/wave2Bridge.js';
import { configuredDbPath } from '../../domain/installation.js';
import { resolveProject } from '../../domain/projects.js';
import {
  auditEmptyCueRules,
  confirmRule,
  createRule,
  listRules,
  retireRule,
  updateRuleCue,
  type RuleStatusFilter,
} from '../../domain/rules.js';
import type { RuleDimension, RulePropagation } from '../../domain/types.js';
import {
  getListFlag,
  getNumberFlag,
  getStringFlag,
  hasFlag,
  type ParsedArgs,
} from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

export async function runExpCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const query = (getStringFlag(parsed, 'q', 'query') ?? parsed.positionals.join(' ')).trim();
  const projectKey = getStringFlag(parsed, 'project');

  const db = openDb(configuredDbPath());
  try {
    if (!query) {
      const active = listRules(db, {
        status: 'active',
        ...(projectKey ? { projectKey } : {}),
      });
      emitOutput(io, jsonMode, { rules: active }, () =>
        formatTable(
          ['ID', 'Dim', 'Project', 'Title', 'Cue'],
          active.map((r) => [
            String(r.id),
            r.dimension ?? 'dom',
            r.projectKey ?? 'GLOBAL',
            r.title,
            r.cue || '-',
          ]),
        ),
      );
      return 0;
    }

    const res = searchExperience(db, {
      query,
      ...(projectKey ? { projectKey } : {}),
      limit: getNumberFlag(parsed, 'limit', 8) ?? 8,
    });
    emitOutput(io, jsonMode, res, () =>
      res.hits.length === 0
        ? 'No matching active rules or verified root causes found.'
        : res.hits
            .map(
              (h) =>
                `[${h.kind}#${h.id} · ${h.state}] ${h.title}${h.cue ? `\n  Cue   : ${h.cue}` : ''}\n  Action: ${h.action ?? h.mechanism}`,
            )
            .join('\n\n'),
    );
    return 0;
  } finally {
    db.close();
  }
}

export async function runRuleCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = parsed.positionals[0] ?? 'list';
  const rest = parsed.positionals.slice(1);

  const db = openDb(configuredDbPath());
  try {
    if (sub === 'list' || sub === 'ls') {
      const rawStatus = (getStringFlag(parsed, 'status') ?? 'all') as RuleStatusFilter;
      const rules = listRules(db, {
        status: rawStatus,
        ...(getStringFlag(parsed, 'project') ? { projectKey: getStringFlag(parsed, 'project') } : {}),
      });
      emitOutput(io, jsonMode, { rules }, () =>
        formatTable(
          ['ID', 'Status', 'Prop', 'Utility', 'Project', 'Title'],
          rules.map((r) => [
            String(r.id),
            r.status,
            r.propagation ?? 'local',
            String(r.utilityScore),
            r.projectKey ?? 'GLOBAL',
            r.title,
          ]),
        ),
      );
      return 0;
    }

    if (sub === 'create' || sub === 'add') {
      const title = getStringFlag(parsed, 'title') ?? rest.join(' ').trim();
      const mechanism = getStringFlag(parsed, 'mechanism');
      const action = getStringFlag(parsed, 'action');
      if (!title || !mechanism || !action) {
        throw new ValidationError(
          'Usage: navmark rule create --title "<title>" --mechanism "<why>" --action "<do>" [--cue "<narrow-cue>"] [--globs a,b] [--project <key>] [--propagation local|cross_repo] [--active]',
        );
      }
      const dimRaw = getStringFlag(parsed, 'dimension', 'dim');
      const dimension: RuleDimension = dimRaw === 'inv' ? 'inv' : 'dom';
      const propRaw = getStringFlag(parsed, 'propagation');
      if (propRaw !== undefined && propRaw !== 'local' && propRaw !== 'cross_repo') {
        throw new ValidationError(
          `Invalid --propagation '${propRaw}' (expected local | cross_repo)`,
        );
      }
      const propagation: RulePropagation = propRaw === 'cross_repo' ? 'cross_repo' : 'local';
      const rawProject = getStringFlag(parsed, 'project');
      const projectKey = rawProject
        ? (resolveProject(db, rawProject)?.projectKey ?? rawProject)
        : null;
      const rule = createRule(db, {
        projectKey,
        dimension,
        propagation,
        title,
        cue: getStringFlag(parsed, 'cue'),
        cueGlobs: getListFlag(parsed, 'globs', 'cue-globs'),
        mechanism,
        action,
        scope: getStringFlag(parsed, 'scope'),
        sourceBugs: getListFlag(parsed, 'bugs', 'source-bugs'),
        status: hasFlag(parsed, 'active') ? 'active' : 'candidate',
        actor: 'human',
      });
      emitOutput(io, jsonMode, { rule }, () =>
        `Created rule #${rule.id} [${rule.status} · ${rule.propagation ?? 'local'}]: ${rule.title}`,
      );
      return 0;
    }

    if (sub === 'update' || sub === 'set-cue') {
      const idRaw = rest[0];
      if (!idRaw) {
        throw new ValidationError(
          'Usage: navmark rule update <ruleId> [--cue "..."] [--globs a,b] [--propagation local|cross_repo] [--project <key>] [--note "..."]',
        );
      }
      const hasCue = parsed.flags.has('cue');
      const hasGlobs = parsed.flags.has('globs') || parsed.flags.has('cue-globs');
      const propRaw = getStringFlag(parsed, 'propagation');
      const rawProject = getStringFlag(parsed, 'project');
      if (!hasCue && !hasGlobs && propRaw === undefined && rawProject === undefined) {
        throw new ValidationError(
          'Specify at least one of --cue, --globs, --propagation, or --project',
        );
      }
      if (propRaw !== undefined && propRaw !== 'local' && propRaw !== 'cross_repo') {
        throw new ValidationError(
          `Invalid --propagation '${propRaw}' (expected local | cross_repo)`,
        );
      }
      const projectKey =
        rawProject !== undefined
          ? (resolveProject(db, rawProject)?.projectKey ?? rawProject)
          : undefined;
      const rule = updateRuleCue(db, idRaw, {
        ...(hasCue ? { cue: getStringFlag(parsed, 'cue') ?? '' } : {}),
        ...(hasGlobs ? { cueGlobs: getListFlag(parsed, 'globs', 'cue-globs') } : {}),
        ...(propRaw !== undefined ? { propagation: propRaw as RulePropagation } : {}),
        ...(projectKey !== undefined ? { projectKey } : {}),
        note: getStringFlag(parsed, 'note'),
      });
      emitOutput(io, jsonMode, { rule }, () =>
        `Updated rule #${rule.id} [${rule.propagation ?? 'local'} · project=${rule.projectKey ?? 'none'}]: cue="${rule.cue || ''}"`,
      );
      return 0;
    }

    if (sub === 'audit-cues') {
      const rawProject = getStringFlag(parsed, 'project');
      const projectKey = rawProject
        ? (resolveProject(db, rawProject)?.projectKey ?? rawProject)
        : undefined;
      const rules = auditEmptyCueRules(db, { projectKey });
      emitOutput(io, jsonMode, { count: rules.length, rules }, () =>
        rules.length === 0
          ? 'All active rules have non-empty narrow trigger cues.'
          : [
              `Found ${rules.length} active rule(s) with empty cue:`,
              formatTable(
                ['ID', 'Prop', 'Project', 'Title', 'Scope'],
                rules.map((r) => [
                  String(r.id),
                  r.propagation ?? 'local',
                  r.projectKey ?? (r.projectKeys?.join(',') || '(unbound)'),
                  r.title,
                  r.scope ?? '-',
                ]),
              ),
              'Tip: run `navmark rule update <id> --cue "<trigger keywords>" [--propagation cross_repo]`',
            ].join('\n'),
      );
      return 0;
    }

    if (sub === 'confirm') {
      const id = Number(rest[0]);
      if (!Number.isInteger(id) || id <= 0) throw new ValidationError('Usage: navmark rule confirm <ruleId>');
      const rule = confirmRule(db, id, 'human');
      emitOutput(io, jsonMode, { rule }, () => `Activated rule #${rule.id}: ${rule.title}`);
      return 0;
    }

    if (sub === 'retire') {
      const id = Number(rest[0]);
      if (!Number.isInteger(id) || id <= 0) throw new ValidationError('Usage: navmark rule retire <ruleId> [--reason ...]');
      const rule = retireRule(db, id, 'human', getStringFlag(parsed, 'reason'));
      emitOutput(io, jsonMode, { rule }, () => `Retired rule #${rule.id} (tombstoned against auto-regeneration).`);
      return 0;
    }

    if (sub === 'distill') {
      const res = await distillExperienceWithPlugins(db, {
        limit: getNumberFlag(parsed, 'limit', 20) ?? 20,
        includeOpenFixed: hasFlag(parsed, 'include-open'),
      });
      emitOutput(
        io,
        jsonMode,
        res,
        () =>
          `Experience distillation completed: ${res.createdRootCauses.length} root cause(s), ${res.createdRules.length} rule(s).`,
      );
      return 0;
    }

    throw new ValidationError(
      `Unknown rule subcommand '${sub}' (expected: list, create, update, audit-cues, confirm, retire, distill)`,
    );
  } finally {
    db.close();
  }
}
