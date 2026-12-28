/**
 * Operational CLI commands (`plugins`, `tracker`, `doctor`, `export`, `backup`, `migrate-from-ppm`, `internal-drain`).
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { openDb } from '../../db/index.js';
import { SCHEMA_VERSION } from '../../db/schema.js';
import { agentHome } from '../../domain/agentIntegration.js';
import { ValidationError } from '../../domain/errors.js';
import { exportJson, exportMarkdown } from '../../domain/export.js';
import {
  configuredDbPath,
  configuredExportDir,
  fastProjectCacheDir,
  navmarkHome,
  readInstallation,
} from '../../domain/installation.js';
import { migrateFromPpm } from '../../domain/migrateFromPpm.js';
import {
  ackOutboxMessage,
  ackOutboxUpToCursor,
  dispatchPendingOutbox,
  getOutboxUnreadSummary,
  listOutboxMessages,
} from '../../domain/outbox.js';
import { runSelfHealPatrol } from '../../domain/selfHeal.js';
import { runAgentSurfaceDoctor } from '../../domain/surfaceDoctor.js';
import { inspectAgentConnectors } from '../../domain/systemSettings.js';
import { resolveLocalizedText } from '../../domain/types.js';
import { archiveHookErrorLogs, summarizeHookErrors } from '../../hooks/hookErrorLog.js';
import {
  checkConfiguredPlugins,
  checkPluginTarget,
  scaffoldPlugin,
  type PluginCheckReport,
} from '../../plugins/scaffolder.js';
import {
  cleanupManagedWorktree,
  getWorktreeQuotaSummary,
  listManagedWorktrees,
  mergeManagedWorktree,
} from '../../runtime/worktreeManager.js';
import {
  drainAndDeliverOutboxWithPlugins,
  drainHookSpoolSafe,
  drainPendingHookSpoolIfAny,
  getActivePluginSurface,
  listTrackerCommentHistoryViaPlugins,
  syncItemTrackerCommentViaPlugins,
} from '../../server/wave2Bridge.js';
import {
  flagIsFalse,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  hasFlag,
  type ParsedArgs,
} from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

function summarizeCheckSlots(slots: PluginCheckReport['slots']): string {
  const parts: string[] = [
    ...slots.inboxSources.map((id) => `inbox:${id}`),
    ...slots.issueTrackers.map((id) => `tracker:${id}`),
    ...slots.agentRuntimes.map((id) => `runtime:${id}`),
    ...slots.historyAdapters.map((id) => `history:${id}`),
    ...(slots.reranker ? [`reranker:${slots.reranker}`] : []),
    ...(slots.briefExtractor ? [`brief:${slots.briefExtractor}`] : []),
    ...(slots.lifecyclePolicy ? [`lifecycle:${slots.lifecyclePolicy}`] : []),
    ...slots.learningPolicies.map((id) => `learning:${id}`),
    ...(slots.projectClassifier ? [`classifier:${slots.projectClassifier}`] : []),
    ...(slots.hasSecurityPolicy ? ['securityPolicy'] : []),
    ...slots.docProviders.map((id) => `doc:${id}`),
    ...slots.launchTargets.map((id) => `launch:${id}`),
    ...(slots.quickTagsCount > 0 ? [`quickTags:${slots.quickTagsCount}`] : []),
  ];
  return parts.join(', ') || '(none)';
}

function renderSinglePluginCheckHuman(report: PluginCheckReport, locale: 'en' | 'zh-CN'): string {
  const titleLabel = report.displayName ? resolveLocalizedText(report.displayName, locale) : '-';
  const lines: string[] = [
    `NavMark Plugin Conformance Check: ${report.ok ? 'PASSED' : 'FAILED'}`,
    `  Target  : ${report.target}${report.resolvedTarget ? ` (${report.resolvedTarget})` : ''}`,
    `  Manifest: ${report.pluginId ?? '(invalid)'}@${report.version ?? '?'} · ${titleLabel}`,
    `  Slots   : ${summarizeCheckSlots(report.slots)}`,
  ];
  if (report.probes.length > 0) {
    lines.push('  Probes  :');
    for (const p of report.probes) {
      lines.push(
        `    ${p.ok ? '✓' : '✕'} ${p.slot}(${p.adapterId}).${p.hook} [${p.durationMs}ms]${p.detail ? ` — ${p.detail}` : ''}`,
      );
    }
  }
  if (report.issues.length > 0) {
    lines.push('  Issues  :');
    for (const iss of report.issues) {
      lines.push(`    [${iss.severity.toUpperCase()}] ${iss.path}: ${iss.message}`);
    }
  }
  return lines.join('\n');
}

export async function runPluginsCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = parsed.positionals[0] ?? 'list';
  const locale = readInstallation().config?.locale ?? 'en';

  if (sub === 'init') {
    const target = parsed.positionals[1];
    if (!target) {
      throw new ValidationError(
        'Usage: navmark plugins init <name-or-dir> [--slots brief,inbox,tracker,lifecycle,runtime] [--register] [--force] [--json]',
      );
    }
    const rawSlots = getListFlag(parsed, 'slots', 'slot');
    const result = scaffoldPlugin({
      target,
      ...(rawSlots.length > 0 ? { slots: rawSlots } : {}),
      register: hasFlag(parsed, 'register'),
      force: hasFlag(parsed, 'force'),
    });
    emitOutput(io, jsonMode, result, () =>
      [
        `Scaffolded NavMark plugin '${result.pluginId}' (${result.packageName}):`,
        `  Directory : ${result.directory}`,
        `  Slots     : ${result.slots.join(', ')}`,
        `  Files     : ${result.files.map((f) => f.slice(result.directory.length + 1)).join(', ')}`,
        `  Registered: ${result.registered ? `yes (${result.configPath})` : 'no (pass --register or add in Web UI /system)'}`,
        'Next steps:',
        `  node "${join(result.directory, 'test.mjs')}"`,
        `  navmark plugins check "${result.directory}"`,
      ].join('\n'),
    );
    return 0;
  }

  if (sub === 'check' && parsed.positionals[1]) {
    const target = parsed.positionals[1];
    const report = await checkPluginTarget(target);
    emitOutput(io, jsonMode, report, () => renderSinglePluginCheckHuman(report, locale));
    return report.ok ? 0 : 1;
  }

  const surface = await getActivePluginSurface(true);

  if (sub === 'list' || sub === 'check') {
    const checks = sub === 'check' ? await checkConfiguredPlugins() : undefined;
    const failedSurface = surface.summaries.filter((s) => s.status === 'failed');
    const failedChecks = (checks ?? []).filter((c) => !c.ok);
    const ok = failedSurface.length === 0 && failedChecks.length === 0;
    const payload = {
      ok,
      plugins: surface.summaries,
      ...(checks ? { checks } : {}),
      builtinAdapters: {
        inboxSources: surface.inboxSources
          .filter((s) => s.pluginId === 'builtin')
          .map((s) => s.adapter.id),
        agentRuntimes: surface.agentRuntimes
          .filter((r) => r.pluginId === 'builtin')
          .map((r) => r.adapter.id),
        issueTrackers: surface.issueTrackers
          .filter((t) => t.pluginId === 'builtin')
          .map((t) => t.adapter.id),
      },
    };
    emitOutput(io, jsonMode, payload, () => {
      if (surface.summaries.length === 0) {
        return [
          'NavMark Plugins: 0 external plugins configured (pure OSS core active).',
          `  Built-in Inbox   : ${payload.builtinAdapters.inboxSources.join(', ')}`,
          `  Built-in Runtimes: ${payload.builtinAdapters.agentRuntimes.join(', ')}`,
        ].join('\n');
      }
      const table = formatTable(
        ['Plugin ID', 'Version', 'Status', 'Name', 'Adapters'],
        surface.summaries.map((p) => [
          p.id,
          p.version,
          p.status,
          resolveLocalizedText(p.displayName, locale),
          [
            ...p.adapters.inboxSources.map((x) => `inbox:${x}`),
            ...p.adapters.issueTrackers.map((x) => `tracker:${x}`),
            ...p.adapters.agentRuntimes.map((x) => `runtime:${x}`),
            ...(p.adapters.hasBriefExtractor ? ['briefExtractor'] : []),
            ...(p.adapters.hasLifecyclePolicy ? ['lifecyclePolicy'] : []),
            ...(p.adapters.learningPolicies ?? []).map((x) => `learning:${x}`),
            ...(p.adapters.hasReranker ? ['reranker'] : []),
          ].join(',') || (p.error ?? '-'),
        ]),
      );
      if (!checks || checks.length === 0) return table;
      const checkDetails = checks.map((c) => renderSinglePluginCheckHuman(c, locale)).join('\n\n');
      return `${table}\n\n${checkDetails}`;
    });
    return ok ? 0 : 1;
  }

  throw new ValidationError(
    `Unknown plugins subcommand '${sub}' (expected: list, init, check)`,
  );
}

export async function runTrackerCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = parsed.positionals[0] ?? 'history';
  const rest = parsed.positionals.slice(1);
  const db = openDb(configuredDbPath());

  try {
    if (sub === 'comment') {
      const itemId = rest[0];
      if (!itemId) {
        throw new ValidationError(
          'Usage: navmark tracker comment <itemId> [--dry-run] [--force] [--body "..."] [--milestone "..."]',
        );
      }
      const res = await syncItemTrackerCommentViaPlugins(db, itemId, {
        dryRun: hasFlag(parsed, 'dry-run'),
        force: hasFlag(parsed, 'force'),
        manualBody: getStringFlag(parsed, 'body'),
        manualMilestone: getStringFlag(parsed, 'milestone'),
        trigger: 'manual',
      });
      emitOutput(io, jsonMode, res, () => {
        if (res.skippedReason) {
          return `Tracker comment skipped for ${res.itemId}: ${res.skippedReason}`;
        }
        if (res.dryRun) {
          return `Tracker comment preview [${res.itemId} -> ${res.trackerKey ?? 'n/a'}]:\n${res.commentBody ?? '(empty)'}`;
        }
        return res.posted
          ? `Posted tracker comment on ${res.trackerKey}: ${res.commentUrl ?? res.commentId ?? 'ok'}`
          : `Tracker comment not posted: ${res.error ?? res.reason ?? 'no changes'}`;
      });
      return res.error ? 1 : 0;
    }

    if (sub === 'history') {
      const itemId = rest[0] ?? getStringFlag(parsed, 'item');
      const entries = await listTrackerCommentHistoryViaPlugins(db, {
        ...(itemId ? { itemId } : {}),
        ...(getStringFlag(parsed, 'tracker-key')
          ? { trackerKey: getStringFlag(parsed, 'tracker-key') }
          : {}),
        limit: getNumberFlag(parsed, 'limit', 20) ?? 20,
      });
      emitOutput(io, jsonMode, { history: entries }, () =>
        formatTable(
          ['Step', 'Item', 'Tracker Key', 'Created At', 'Comment URL'],
          entries.map((e) => [
            String(e.stepId),
            e.itemId ?? '-',
            e.trackerKey,
            e.createdAt,
            e.commentUrl ?? '-',
          ]),
        ),
      );
      return 0;
    }

    throw new ValidationError(`Unknown tracker subcommand '${sub}' (expected: comment, history)`);
  } finally {
    db.close();
  }
}

export async function runDoctorCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const repair = hasFlag(parsed, 'repair') || hasFlag(parsed, 'fix');
  const checkStalePush = hasFlag(parsed, 'check-stale-push');
  const strictMode = hasFlag(parsed, 'strict');
  const install = readInstallation();
  const dbPath = configuredDbPath();
  const dbExists = existsSync(dbPath);
  const db = dbExists ? openDb(dbPath) : null;

  try {
    if (checkStalePush) {
      if (!db) return 0;
      await drainHookSpoolSafe(db);
      const staleChecks = db
        .prepare<{ item_id: string; check_name: string; result: string }>(
          `SELECT iv.item_id, iv.check_name, iv.result
             FROM item_verification iv
             JOIN item i ON i.id = iv.item_id
            WHERE i.status != 'released'
              AND iv.result IN ('stale', 'failed')
            ORDER BY iv.item_id ASC, iv.check_name ASC
            LIMIT 25`,
        )
        .all();
      const payload = {
        ok: staleChecks.length === 0 || !strictMode,
        strict: strictMode,
        staleOrFailedCount: staleChecks.length,
        checks: staleChecks,
      };
      if (staleChecks.length > 0) {
        emitOutput(io, jsonMode, payload, () =>
          [
            `NavMark Pre-Push Verification Check (${strictMode ? 'STRICT' : 'ADVISORY'}):`,
            ...staleChecks.map(
              (c) => `  - ${c.item_id} · ${c.check_name}: ${c.result} (run 'navmark verify ${c.item_id}' to refresh)`,
            ),
          ].join('\n'),
        );
        return strictMode ? 1 : 0;
      }
      if (jsonMode) emitOutput(io, true, payload);
      return 0;
    }

    if (db) {
      await drainPendingHookSpoolIfAny(db);
    }

    const driver =
      db?.driverKind ??
      (process.env.NAVMARK_SQLITE_DRIVER === 'node' ? 'node:sqlite' : 'better-sqlite3');
    const surfaceReport = runAgentSurfaceDoctor({ db, home: agentHome() });
    const connectorStatuses = inspectAgentConnectors(agentHome(), { resolveEnv: false });
    const brokenNativeAgents = connectorStatuses.filter(
      (c) => c.installChannel === 'native_plugin' && !c.nativePluginHealthy,
    );
    const dualHealthyChannelAgents = connectorStatuses.filter(
      (c) => c.installChannel === 'both' && c.nativePluginHealthy,
    );
    const brokenWithFallbackAgents = connectorStatuses.filter(
      (c) => c.installChannel === 'both' && !c.nativePluginHealthy,
    );
    const pluginSurface = await getActivePluginSurface(true);
    const failedPlugins = pluginSurface.summaries.filter((s) => s.status === 'failed');
    const cacheDir = fastProjectCacheDir();
    const cachedProjects = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length
      : 0;
    const selfHeal = db
      ? await runSelfHealPatrol(db, {
          trigger: 'manual',
          dryRun: !repair,
          allowEscalate: false,
        })
      : null;

    const currentHome = navmarkHome();
    let hookErrorArchive: { archived: boolean; removedFiles: number; archivePath: string | null } | null = null;
    if (repair) {
      const preErrors = summarizeHookErrors(currentHome);
      if (preErrors.totalEntries > 0) {
        hookErrorArchive = archiveHookErrorLogs(currentHome);
      }
    }
    const hookErrors = summarizeHookErrors(currentHome);

    type DoctorCheckEntry = {
      id: string;
      status: 'PASS' | 'WARN' | 'FAIL';
      detail: string;
      fix?: string;
    };

    const checks: DoctorCheckEntry[] = [
      {
        id: 'sqlite_driver',
        status: 'PASS',
        detail: `${driver} · schema v${SCHEMA_VERSION}`,
      },
      {
        id: 'database',
        status: dbExists ? 'PASS' : 'WARN',
        detail: dbExists ? dbPath : `Database not found at ${dbPath}`,
        ...(!dbExists ? { fix: 'navmark init' } : {}),
      },
      {
        id: 'fast_cache',
        status: cachedProjects > 0 ? 'PASS' : 'WARN',
        detail: `${cachedProjects} checkout fast-cache file(s)`,
        ...(cachedProjects === 0 ? { fix: 'navmark sync' } : {}),
      },
      {
        id: 'agent_surface',
        status: !surfaceReport.redlineClean || brokenNativeAgents.length > 0
          ? 'FAIL'
          : dualHealthyChannelAgents.length > 0 || brokenWithFallbackAgents.length > 0
            ? 'WARN'
            : 'PASS',
        detail: surfaceReport.summary,
        ...(!surfaceReport.redlineClean
          ? { fix: 'navmark connect --only-detected' }
          : brokenNativeAgents.length > 0
            ? {
                fix: `navmark connect --agents ${brokenNativeAgents.map((a) => a.id).join(',')}`,
              }
            : dualHealthyChannelAgents.length > 0
              ? {
                  fix: `navmark connect --uninstall --agents ${dualHealthyChannelAgents.map((a) => a.id).join(',')}`,
                }
              : brokenWithFallbackAgents.length > 0
                ? {
                    fix: `Repair or reinstall broken native plugin(s): ${brokenWithFallbackAgents.map((a) => a.id).join(', ')} (keep direct config active)`,
                  }
                : {}),
      },
      ...(brokenNativeAgents.length > 0 ||
      dualHealthyChannelAgents.length > 0 ||
      brokenWithFallbackAgents.length > 0
        ? [
            {
              id: 'native_plugins',
              status: brokenNativeAgents.length > 0 ? ('FAIL' as const) : ('WARN' as const),
              detail:
                brokenNativeAgents.length > 0
                  ? `Broken native plugin(s): ${brokenNativeAgents.map((a) => `${a.id} (${a.nativePluginReason ?? 'missing entrypoints'})`).join('; ')}`
                  : dualHealthyChannelAgents.length > 0
                    ? `Duplicate native plugin + direct config on: ${dualHealthyChannelAgents.map((a) => a.id).join(', ')}`
                    : `Broken native plugin(s) falling back to direct config: ${brokenWithFallbackAgents.map((a) => `${a.id} (${a.nativePluginReason ?? 'missing entrypoints'})`).join('; ')}`,
              fix:
                brokenNativeAgents.length > 0
                  ? `navmark connect --agents ${brokenNativeAgents.map((a) => a.id).join(',')}`
                  : dualHealthyChannelAgents.length > 0
                    ? `navmark connect --uninstall --agents ${dualHealthyChannelAgents.map((a) => a.id).join(',')}`
                    : `Repair or reinstall broken native plugin(s): ${brokenWithFallbackAgents.map((a) => a.id).join(', ')} (keep direct config active)`,
            },
          ]
        : []),
      {
        id: 'plugins',
        status: failedPlugins.length === 0 ? 'PASS' : 'FAIL',
        detail: `${pluginSurface.summaries.filter((p) => p.status === 'loaded').length} loaded, ${failedPlugins.length} failed`,
        ...(failedPlugins.length > 0 ? { fix: 'navmark plugins check' } : {}),
      },
      {
        id: 'hook_errors_24h',
        status: hookErrors.recent24hCount === 0 ? 'PASS' : 'WARN',
        detail:
          hookErrors.recent24hCount === 0
            ? hookErrorArchive?.archived
              ? `0 errors in last 24h (archived ${hookErrorArchive.removedFiles} old log file(s))`
              : '0 errors in last 24h'
            : `${hookErrors.recent24hCount} hook error(s) in last 24h (${hookErrors.logPath})`,
        ...(hookErrors.recent24hCount > 0 ? { fix: 'navmark doctor --repair' } : {}),
      },
      ...(selfHeal
        ? [
            {
              id: 'self_heal',
              status:
                selfHeal.status === 'healthy' || selfHeal.status === 'repaired'
                  ? ('PASS' as const)
                  : selfHeal.status === 'escalated'
                    ? ('FAIL' as const)
                    : ('WARN' as const),
              detail: `${selfHeal.status} (${selfHeal.summary})`,
              ...(selfHeal.status !== 'healthy' && selfHeal.status !== 'repaired'
                ? { fix: 'navmark doctor --repair' }
                : {}),
            },
          ]
        : []),
    ];

    const ok =
      surfaceReport.redlineClean &&
      brokenNativeAgents.length === 0 &&
      failedPlugins.length === 0 &&
      (!selfHeal || selfHeal.status === 'healthy' || selfHeal.status === 'repaired');

    const report = {
      ok,
      home: currentHome,
      initialized: install.initialized,
      sqliteDriver: driver,
      schemaVersion: SCHEMA_VERSION,
      dbPath,
      dbExists,
      fastProjectCaches: cachedProjects,
      agentSurface: surfaceReport,
      pluginsLoaded: pluginSurface.summaries.filter((p) => p.status === 'loaded').length,
      pluginsFailed: failedPlugins.length,
      hookErrors,
      ...(hookErrorArchive ? { hookErrorArchive } : {}),
      selfHeal,
      checks,
    };

    emitOutput(io, jsonMode, report, () => {
      const table = formatTable(
        ['Check', 'Status', 'Detail'],
        checks.map((c) => [c.id, c.status, c.detail]),
      );
      const fixHints = checks
        .filter((c) => c.fix)
        .map((c) => `  Fix (${c.id}): ${c.fix}`);
      const latestHookLines =
        hookErrors.latest.length > 0
          ? [
              'Recent Hook Errors (latest 3):',
              ...hookErrors.latest.map(
                (e) =>
                  `  - [${e.ts}] ${e.stage}${e.event ? `(${e.event})` : ''}: ${e.message}`,
              ),
            ]
          : [];
      return [
        `NavMark Doctor: ${ok ? 'HEALTHY' : 'ATTENTION'}`,
        `  Home & Driver : ${report.home} · SQLite=${report.sqliteDriver} · Schema=v${report.schemaVersion}`,
        table,
        ...latestHookLines,
        ...fixHints,
      ].join('\n');
    });
    return ok ? 0 : 1;
  } finally {
    db?.close();
  }
}

export async function runExportCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const format = (getStringFlag(parsed, 'format') ?? (jsonMode ? 'json' : 'md')).toLowerCase();
  if (format !== 'md' && format !== 'json') {
    throw new ValidationError("format must be 'md' or 'json'");
  }
  const outPath = getStringFlag(parsed, 'out');
  const db = openDb(configuredDbPath());
  try {
    const content = format === 'json' ? exportJson(db) : exportMarkdown(db);
    if (outPath) {
      const abs = resolve(outPath);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
      emitOutput(io, jsonMode, { ok: true, format, path: abs, bytes: Buffer.byteLength(content) }, () =>
        `Exported ${format.toUpperCase()} snapshot to ${abs}`,
      );
      return 0;
    }
    io.stdout(content);
    return 0;
  } finally {
    db.close();
  }
}

export async function runBackupCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const defaultDest = join(configuredExportDir(), `navmark-backup-${stamp}.db`);
  const dest = resolve(parsed.positionals[0] ?? getStringFlag(parsed, 'out') ?? defaultDest);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });

  const db = openDb(configuredDbPath());
  try {
    db.backupTo(dest);
    emitOutput(io, jsonMode, { ok: true, backupPath: dest }, () => `Database backed up cleanly to ${dest}`);
    return 0;
  } finally {
    db.close();
  }
}

export async function runMigrateFromPpmCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const dryRun = hasFlag(parsed, 'dry-run');
  const allowOverwrite = hasFlag(parsed, 'allow-overwrite');
  // STRICT SAFETY DEFAULT: cleanLegacyAgentBlocks is false unless explicitly passed!
  const cleanLegacyAgentBlocks = hasFlag(parsed, 'clean-legacy-agent-blocks');

  const result = migrateFromPpm({
    ...(getStringFlag(parsed, 'source-home')
      ? { sourceHome: getStringFlag(parsed, 'source-home') }
      : {}),
    ...(getStringFlag(parsed, 'source-db')
      ? { sourceDbPath: getStringFlag(parsed, 'source-db') }
      : {}),
    ...(getStringFlag(parsed, 'source-live-db')
      ? { sourceLiveDbPath: getStringFlag(parsed, 'source-live-db') }
      : {}),
    ...(getStringFlag(parsed, 'target-home')
      ? { targetHome: getStringFlag(parsed, 'target-home') }
      : {}),
    ...(getStringFlag(parsed, 'target-db')
      ? { targetDbPath: getStringFlag(parsed, 'target-db') }
      : {}),
    ...(getStringFlag(parsed, 'inbox-plugin')
      ? { inboxPluginId: getStringFlag(parsed, 'inbox-plugin') }
      : {}),
    ...(getStringFlag(parsed, 'kv-plugin')
      ? { kvPluginId: getStringFlag(parsed, 'kv-plugin') }
      : {}),
    ...(getStringFlag(parsed, 'runtime-plugin')
      ? { runtimePluginId: getStringFlag(parsed, 'runtime-plugin') }
      : {}),
    ...(getStringFlag(parsed, 'tracker-type')
      ? { trackerType: getStringFlag(parsed, 'tracker-type') }
      : {}),
    dryRun,
    allowOverwrite,
    cleanLegacyAgentBlocks,
  });

  emitOutput(io, jsonMode, result, () =>
    [
      `NavMark Migration from legacy PPM (${result.dryRun ? 'DRY-RUN PREVIEW — 0 bytes written' : 'COMPLETED — source opened strictly read-only'})`,
      `  Source DB     : ${result.sourceDbPath}`,
      ...(result.sourceLiveDbPath ? [`  Source LiveDB : ${result.sourceLiveDbPath}`] : []),
      `  Target DB     : ${result.targetDbPath}`,
      `  Config & Ctx  : config=${result.configMigrated ? 'migrated' : 'skipped'} · run-context=${result.runContextCopied} dir(s)`,
      `  Projects      : ${result.counts.project ?? 0} · Checkouts: ${result.counts.checkout ?? 0}`,
      `  Items         : ${result.counts.item ?? 0} · Verifications: ${result.counts.item_verification ?? 0}`,
      `  Topics & Docs : ${result.counts.knowledge_topic ?? 0} topics · ${result.counts.doc_chunk ?? 0} chunks`,
      `  Rules & Causes: ${result.counts.rule ?? 0} rules · ${result.counts.root_cause ?? 0} root causes`,
      `  Sessions      : ${result.counts.agent_session ?? 0} sessions · ${result.counts.session_harvest ?? 0} harvests`,
      `  Inbox & KV    : ${result.counts.inbox_event ?? 0} events · ${result.counts.inbox_signal ?? 0} signals · ${result.counts.inbox_source_cursor ?? 0} cursors · ${result.counts.plugin_kv ?? 0} kv`,
      `  FK Violations : ${result.foreignKeyViolations}`,
      ...(result.warnings.length > 0 ? [`  Warnings      : ${result.warnings.join('; ')}`] : []),
    ].join('\n'),
  );
  return result.foreignKeyViolations > 0 ? 1 : 0;
}

export async function runInternalDrainCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const dbPath = configuredDbPath();
  if (!existsSync(dbPath)) return 0;
  const db = openDb(dbPath);
  try {
    const drained = await drainHookSpoolSafe(db);
    if (jsonMode) {
      emitOutput(io, true, { ok: true, drained });
    }
    return 0;
  } finally {
    db.close();
  }
}

export async function runWorktreeCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = (parsed.positionals[0] ?? 'list').toLowerCase();
  const rest = parsed.positionals.slice(1);
  const db = openDb(configuredDbPath());
  try {
    if (sub === 'list' || sub === 'ls') {
      const projectKey = getStringFlag(parsed, 'project');
      const includeAll = hasFlag(parsed, 'all');
      const statusFlag = getStringFlag(parsed, 'status');
      let worktrees = listManagedWorktrees(db, {
        ...(projectKey ? { projectKey } : {}),
        status: (statusFlag as 'active' | 'ready_cleanup' | 'stale_dirty' | 'cleaned' | 'missing' | 'all') ?? 'all',
      });
      if (!statusFlag && !includeAll) {
        worktrees = worktrees.filter((w) => w.status !== 'cleaned' && w.status !== 'missing');
      }
      const quota = getWorktreeQuotaSummary(db);
      emitOutput(io, jsonMode, { worktrees, quota }, () => {
        if (worktrees.length === 0) {
          return `No active managed worktrees (${quota.activeManagedWorktrees}/${quota.maxGlobalWorktrees} global quota).`;
        }
        return [
          formatTable(
            ['ID', 'Status', 'Project', 'Branch -> Base', 'Dirty', 'Path'],
            worktrees.map((w) => [
              String(w.id),
              w.status,
              w.projectKey,
              `${w.branch ?? '-'} -> ${w.baseBranch ?? '-'}`,
              String(w.dirtyCount),
              w.worktreePath,
            ]),
          ),
          `Quota: ${quota.activeManagedWorktrees}/${quota.maxGlobalWorktrees} active`,
        ].join('\n');
      });
      return 0;
    }

    if (sub === 'merge') {
      const rawId = rest[0];
      if (!rawId) {
        throw new ValidationError(
          'Usage: navmark worktree merge <worktreeId> [--target <branch>] [--no-cleanup]',
        );
      }
      const idOrPath = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
      const targetBranch = getStringFlag(parsed, 'target', 'base', 'branch');
      const cleanupAfterMerge = !flagIsFalse(parsed, 'cleanup');
      const result = await mergeManagedWorktree(db, idOrPath, {
        ...(targetBranch ? { targetBranch } : {}),
        cleanupAfterMerge,
      });
      const quota = getWorktreeQuotaSummary(db);
      emitOutput(io, jsonMode, { ...result, quota }, () =>
        [
          `Merged worktree #${result.worktree.id} locally: ${result.sourceBranch} -> ${result.targetBranch} (${result.mergedCommitSha.slice(0, 12)})`,
          `  Commits  : ${result.commitsMerged} (${result.fastForward ? 'fast-forward' : 'merge commit'}) · remote untouched`,
          `  Cleanup  : ${result.cleanedUp ? 'removed worktree & merged branch' : 'kept (status=ready_cleanup)'}`,
        ].join('\n'),
      );
      return 0;
    }

    if (sub === 'cleanup' || sub === 'reclaim') {
      const rawId = rest[0];
      if (!rawId) {
        throw new ValidationError('Usage: navmark worktree cleanup <worktreeId> [--force]');
      }
      const idOrPath = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
      const force = hasFlag(parsed, 'force');
      const reason = getStringFlag(parsed, 'reason');
      const worktree = await cleanupManagedWorktree(db, idOrPath, {
        force,
        ...(reason ? { reason } : {}),
      });
      const quota = getWorktreeQuotaSummary(db);
      emitOutput(io, jsonMode, { worktree, quota }, () =>
        `Cleaned managed worktree #${worktree.id} (${worktree.status}).`,
      );
      return 0;
    }

    throw new ValidationError(
      `Unknown worktree subcommand '${sub}' (expected: list, merge, cleanup)`,
    );
  } finally {
    db.close();
  }
}

export async function runOutboxCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = (parsed.positionals[0] ?? 'list').toLowerCase();
  const rest = parsed.positionals.slice(1);
  const db = openDb(configuredDbPath());
  try {
    if (sub === 'summary') {
      const sinceCursor = getNumberFlag(parsed, 'since-cursor', 0) ?? 0;
      const summary = getOutboxUnreadSummary(db, sinceCursor);
      emitOutput(io, jsonMode, summary, () =>
        `Outbox unread: L2=${summary.unreadL2}, L1=${summary.unreadL1}, pending=${summary.pendingCount} (cursor=${summary.latestCursor})`,
      );
      return 0;
    }
    if (sub === 'dispatch') {
      const noDeliver = hasFlag(parsed, 'no-deliver') || flagIsFalse(parsed, 'deliver');
      const res = noDeliver
        ? dispatchPendingOutbox(db)
        : await drainAndDeliverOutboxWithPlugins(db);
      emitOutput(io, jsonMode, res, () => {
        const deliveryInfo =
          'desktopDeliveredCount' in res && 'sinkDeliveredCount' in res
            ? `, desktop=${res.desktopDeliveredCount}, sinks=${res.sinkDeliveredCount}`
            : '';
        return `Outbox dispatched ${res.dispatchedCount} (L2=${res.dispatchedL2}, L1=${res.dispatchedL1}, suppressed=${res.suppressedCount}, paced=${res.deferredByPacingCount}${deliveryInfo})`;
      });
      return 0;
    }
    if (sub === 'ack') {
      const id = rest[0];
      if (!id) throw new ValidationError('Usage: navmark outbox ack <outboxId>');
      const msg = ackOutboxMessage(db, id, { actor: 'cli', device: 'cli' });
      emitOutput(io, jsonMode, { message: msg }, () => `Acked outbox message ${msg.id} [${msg.tier}]`);
      return 0;
    }
    if (sub === 'ack-cursor') {
      const raw = rest[0];
      const cursor = raw !== undefined ? Number(raw) : Number.NaN;
      if (!Number.isFinite(cursor)) {
        throw new ValidationError('Usage: navmark outbox ack-cursor <cursor>');
      }
      const res = ackOutboxUpToCursor(db, cursor, { actor: 'cli', device: 'cli' });
      emitOutput(io, jsonMode, res, () => `Acked ${res.ackedCount} outbox message(s) up to cursor ${res.cursor}`);
      return 0;
    }
    const tier = getStringFlag(parsed, 'tier') as 'L0' | 'L1' | 'L2' | undefined;
    const unackedOnly = hasFlag(parsed, 'unacked');
    const limit = getNumberFlag(parsed, 'limit', 30) ?? 30;
    const messages = listOutboxMessages(db, {
      ...(tier ? { tier } : {}),
      unackedOnly,
      limit,
    });
    const summary = getOutboxUnreadSummary(db);
    emitOutput(io, jsonMode, { messages, summary }, () =>
      messages.length === 0
        ? `Outbox empty (cursor=${summary.latestCursor}).`
        : formatTable(
            ['Cursor', 'Tier', 'Status', 'Category', 'Title', 'ID'],
            messages.map((m) => [
              String(m.deliveryCursor),
              m.tier,
              m.status,
              m.category,
              m.title.slice(0, 48),
              m.id,
            ]),
          ),
    );
    return 0;
  } finally {
    db.close();
  }
}
