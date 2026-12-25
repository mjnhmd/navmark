/**
 * `navmark project` & `navmark sync`: Repository discovery, dependency graph sync, and trusted commands.
 */

import { existsSync } from 'node:fs';

import { openDb } from '../../db/index.js';
import { ValidationError } from '../../domain/errors.js';
import { listRelations, saveRelation } from '../../domain/graph.js';
import {
  configuredDbPath,
  configuredProjectRoots,
  expandTilde,
} from '../../domain/installation.js';
import {
  addProjectByRemote,
  formatTrustedCommandLine,
  getProjectTrustedCommands,
  listProjects,
  probeProjectCandidateCommands,
  projectSummary,
  requireProject,
  setProjectTrustedCommands,
  syncFastProjectCache,
} from '../../domain/projects.js';
import {
  autoProposeTopics,
  listTopics,
  synthesizeDeterministicTopicOutline,
} from '../../domain/topics.js';
import { syncProjectDependencies } from '../../indexer/dependencies.js';
import { formatFullScanReport, fullScan } from '../../indexer/fullScan.js';
import { getListFlag, getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

export async function runSyncCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const rawRoots = [...parsed.positionals, ...getListFlag(parsed, 'roots', 'root')];
  const roots = (rawRoots.length > 0 ? rawRoots.map((r) => expandTilde(r)) : configuredProjectRoots()).filter(
    (r) => existsSync(r),
  );

  const db = openDb(configuredDbPath());
  try {
    const report = await fullScan(db, { roots, docs: true, activities: true });
    const deps = syncProjectDependencies(db);
    const projectKeys = listProjects(db).map((p) => p.projectKey);
    const topics =
      projectKeys.length > 0
        ? autoProposeTopics(db, projectKeys)
        : { projects: 0, topics: 0, created: 0, errors: [] };
    for (const pk of projectKeys) {
      for (const t of listTopics(db, pk)) {
        if (!t.summary) synthesizeDeterministicTopicOutline(db, t.id);
      }
      syncFastProjectCache(db, pk);
    }

    emitOutput(
      io,
      jsonMode,
      { scan: report, dependencies: deps, topics },
      () =>
        `${formatFullScanReport(report)}\nCross-repo edges: ${deps.applied} · Knowledge topics: ${topics.topics}`,
    );
    return 0;
  } finally {
    db.close();
  }
}

export async function runProjectCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = parsed.positionals[0] ?? 'list';
  const rest = parsed.positionals.slice(1);

  if (sub === 'sync') {
    return runSyncCommand({ positionals: rest, flags: parsed.flags }, io);
  }

  const db = openDb(configuredDbPath());
  try {
    if (sub === 'list' || sub === 'ls') {
      const projects = listProjects(db, { includeArchived: hasFlag(parsed, 'all') });
      emitOutput(io, jsonMode, { projects }, () =>
        formatTable(
          ['Project Key', 'Alias', 'Open Items', 'Checkouts'],
          projects.map((p) => [
            p.projectKey,
            p.alias ?? '-',
            String(p.itemOpen),
            String(p.checkoutCount),
          ]),
        ),
      );
      return 0;
    }

    if (sub === 'show' || sub === 'get') {
      const key = rest[0];
      if (!key) throw new ValidationError('Usage: navmark project show <projectKey|alias>');
      const proj = requireProject(db, key);
      const summary = projectSummary(db, proj);
      const trustedCommands = getProjectTrustedCommands(db, proj.projectKey);
      emitOutput(io, jsonMode, { ...summary, trustedCommands }, () =>
        [
          `${summary.projectKey} (${summary.displayName})`,
          `  Checkouts : ${summary.checkouts.map((c) => c.path).join(', ') || '(none)'}`,
          `  Items     : ${summary.itemOpen} open / ${summary.itemTotal} total (${summary.itemBlocked} blocked)`,
          `  Commands  : ${trustedCommands.map((c) => `${c.label} [${c.kind}]`).join(', ') || '(none configured)'}`,
        ].join('\n'),
      );
      return 0;
    }

    if (sub === 'add') {
      const remoteOrKey = rest[0];
      if (!remoteOrKey) throw new ValidationError('Usage: navmark project add <host/owner/repo|remoteUrl>');
      const project = addProjectByRemote(db, remoteOrKey);
      emitOutput(io, jsonMode, { project }, () => `Registered project ${project.projectKey}`);
      return 0;
    }

    if (sub === 'commands') {
      const action = rest[0] ?? 'list';
      const key = rest[1] ?? getStringFlag(parsed, 'project');
      if (!key) {
        throw new ValidationError(
          'Usage: navmark project commands <list|probe|set> <projectKey> [--adopt-probed]',
        );
      }
      if (action === 'list') {
        const commands = getProjectTrustedCommands(db, key);
        emitOutput(io, jsonMode, { projectKey: key, trustedCommands: commands }, () =>
          formatTable(
            ['Label', 'Kind', 'Command'],
            commands.map((c) => [c.label, c.kind, formatTrustedCommandLine(c)]),
          ),
        );
        return 0;
      }
      if (action === 'probe') {
        const candidates = probeProjectCandidateCommands(db, key);
        if (hasFlag(parsed, 'apply') || hasFlag(parsed, 'adopt') || hasFlag(parsed, 'adopt-probed')) {
          const saved = setProjectTrustedCommands(db, key, candidates, {
            actor: 'human',
            source: 'cli:commands.probe',
          });
          emitOutput(io, jsonMode, { projectKey: key, trustedCommands: saved }, () =>
            `Saved ${saved.length} trusted command(s) for ${key}.`,
          );
          return 0;
        }
        emitOutput(io, jsonMode, { projectKey: key, candidates }, () =>
          formatTable(
            ['Suggested Label', 'Kind', 'Command'],
            candidates.map((c) => [c.label, c.kind, formatTrustedCommandLine(c)]),
          ),
        );
        return 0;
      }
      if (action === 'set') {
        const specJson = getStringFlag(parsed, 'spec-json', 'spec');
        let rawList: unknown[];
        if (specJson) {
          const parsedJson = JSON.parse(specJson) as unknown;
          rawList = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
        } else {
          const executable = getStringFlag(parsed, 'exec', 'executable');
          if (!executable) {
            throw new ValidationError(
              'Pass --spec-json \'[...]\' or --exec <executable> --args <arg1,arg2> [--kind check|test|setup]',
            );
          }
          const args = getListFlag(parsed, 'args');
          const kind = getStringFlag(parsed, 'kind') ?? 'test';
          const label = getStringFlag(parsed, 'label') ?? `${executable} ${args.join(' ')}`.trim();
          const existing = getProjectTrustedCommands(db, key);
          rawList = [...existing.filter((e) => e.label !== label), { label, kind, executable, args }];
        }
        const saved = setProjectTrustedCommands(db, key, rawList, {
          actor: 'human',
          source: 'cli:commands.set',
        });
        emitOutput(io, jsonMode, { projectKey: key, trustedCommands: saved }, () =>
          `Configured ${saved.length} trusted command(s) for ${key}.`,
        );
        return 0;
      }
      throw new ValidationError(`Unknown project commands action '${action}'`);
    }

    if (sub === 'relation' || sub === 'relations') {
      const action = rest[0] ?? 'list';
      if (action === 'list' || action === 'ls') {
        const keyArg = rest[1] ?? getStringFlag(parsed, 'project');
        const resolved = keyArg ? requireProject(db, keyArg).projectKey : undefined;
        const relations = listRelations(db, resolved);
        emitOutput(io, jsonMode, { relations }, () =>
          formatTable(
            ['ID', 'Source', 'Kind', 'Target', 'Label', 'Triggers'],
            relations.map((r) => [
              String(r.id),
              r.sourceProjectKey,
              r.kind,
              r.targetProjectKey,
              r.label,
              (r.triggers ?? []).join(', ') || '-',
            ]),
          ),
        );
        return 0;
      }
      if (action === 'set' || action === 'add') {
        const sourceKey = rest[1] ?? getStringFlag(parsed, 'source');
        const targetKey = rest[2] ?? getStringFlag(parsed, 'target');
        const kind = getStringFlag(parsed, 'kind') ?? 'dependency';
        const label = getStringFlag(parsed, 'label');
        if (!sourceKey || !targetKey || !label) {
          throw new ValidationError(
            'Usage: navmark project relation set <source> <target> --kind <dependency|implementation|workspace_package> --label <label> [--triggers a,b,c] [--note "..."]',
          );
        }
        const hasTriggersFlag = parsed.flags.has('triggers');
        const triggers = hasTriggersFlag ? getListFlag(parsed, 'triggers') : undefined;
        const relation = saveRelation(db, {
          sourceProjectKey: sourceKey,
          targetProjectKey: targetKey,
          kind,
          label,
          note: getStringFlag(parsed, 'note'),
          ...(triggers !== undefined ? { triggers } : {}),
        });
        emitOutput(io, jsonMode, { relation }, () =>
          `Saved relation #${relation.id}: ${relation.sourceProjectKey} (${relation.kind}) -> ${relation.targetProjectKey} [${relation.label}]${
            (relation.triggers?.length ?? 0) > 0 ? ` triggers=[${relation.triggers!.join(', ')}]` : ''
          }`,
        );
        return 0;
      }
      throw new ValidationError(
        `Unknown project relation action '${action}' (expected: list, set)`,
      );
    }

    throw new ValidationError(
      `Unknown project subcommand '${sub}' (expected: list, show, add, sync, commands, relation)`,
    );
  } finally {
    db.close();
  }
}
