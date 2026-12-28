/**
 * `navmark item` & `navmark verify` & `navmark handoff`:
 * Work-item ledger CRUD, 60-second plain brief, host-attested verification runner, and QA handoff.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { openDb } from '../../db/index.js';
import { deleteItem } from '../../domain/deleteItem.js';
import { ValidationError } from '../../domain/errors.js';
import { inspectWorkspaceGuardrailTampering } from '../../domain/evalSnapshot.js';
import { buildHandoff, writeHandoff } from '../../domain/handoff.js';
import { nowIso } from '../../domain/ids.js';
import { configuredDbPath } from '../../domain/installation.js';
import { pickCheckout } from '../../domain/itemContext.js';
import { copyItemContext } from '../../domain/itemCopy.js';
import {
  addBranchLink,
  addProjectLink,
  createItem,
  getItem,
  getItemDetail,
  listItems,
  updateItem,
} from '../../domain/items.js';
import { getItemPlainBrief, refreshItemPlainBrief } from '../../domain/plainBrief.js';
import { redactText } from '../../domain/projectKey.js';
import {
  formatTrustedCommandLine,
  getProjectTrustedCommands,
  requireProject,
  resolveTrustedExecutable,
} from '../../domain/projects.js';
import {
  ITEM_KINDS,
  ITEM_STATUSES,
  type ItemKind,
  type ItemStatus,
  type ItemVerificationCheck,
  type TrustedCommandSpec,
} from '../../domain/types.js';
import { recordAttestedVerification } from '../../domain/worklinks.js';
import { captureWorkspaceRunmark } from '../../domain/workspaceRunmark.js';
import { drainPendingHookSpoolIfAny } from '../../server/wave2Bridge.js';
import {
  getListFlag,
  getNumberFlag,
  getStringFlag,
  hasFlag,
  type ParsedArgs,
} from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

function runTrustedSubprocess(
  spec: TrustedCommandSpec,
  checkoutRoot: string,
): Promise<{ exitCode: number; output: string; executedCwd: string }> {
  const executedCwd = spec.cwdRel ? resolve(checkoutRoot, spec.cwdRel) : resolve(checkoutRoot);
  const resolved = resolveTrustedExecutable(spec.executable, executedCwd);
  if (resolved.missing) {
    return Promise.resolve({
      exitCode: 127,
      output: `Trusted executable not found at ${resolved.resolvedPath} (cwd=${executedCwd}); check project checkout or cwdRel`,
      executedCwd,
    });
  }
  return new Promise((done) => {
    execFile(
      resolved.resolvedPath,
      spec.args,
      {
        cwd: executedCwd,
        shell: false,
        timeout: 180_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, CI: '1' },
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code)
            : err
              ? 1
              : 0;
        const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
        done({
          exitCode,
          output: combined.slice(-2000),
          executedCwd,
        });
      },
    );
  });
}

export async function runVerifySubcommand(
  itemId: string,
  parsed: ParsedArgs,
  io: CliIo,
): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const db = openDb(configuredDbPath());
  try {
    const detail = getItemDetail(db, itemId);
    const manualCheckName = getStringFlag(parsed, 'check');
    if (manualCheckName) {
      const rawResult = getStringFlag(parsed, 'result') ?? 'passed';
      if (!['passed', 'failed', 'not_tested'].includes(rawResult)) {
        throw new ValidationError('result must be passed, failed, or not_tested');
      }
      const env = getStringFlag(parsed, 'env', 'environment') ?? 'local';
      const round = getStringFlag(parsed, 'round') ?? '';
      const evidence = redactText(getStringFlag(parsed, 'evidence') ?? 'Human CLI verification');
      const acceptanceDigest = createHash('sha256')
        .update((detail.acceptance ?? '').trim())
        .digest('hex');
      const now = nowIso();
      db.prepare(
        `INSERT INTO item_verification (
           item_id, check_name, environment, round, result, attestation_tier,
           evidence, checked_at, acceptance_digest, actor, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'human', ?, ?, ?, 'human', ?, ?)
         ON CONFLICT(item_id, check_name, environment, round) DO UPDATE SET
           result = excluded.result,
           attestation_tier = 'human',
           invalidated_reason = NULL,
           evidence = excluded.evidence,
           checked_at = excluded.checked_at,
           acceptance_digest = excluded.acceptance_digest,
           actor = 'human',
           updated_at = excluded.updated_at`,
      ).run(detail.id, manualCheckName, env, round, rawResult, evidence, now, acceptanceDigest, now, now);

      const updated = getItemDetail(db, detail.id);
      const check = (updated.verificationChecks ?? []).find(
        (c) => c.checkName === manualCheckName && c.environment === env && c.round === round,
      );
      emitOutput(io, jsonMode, { itemId: detail.id, check }, () =>
        `Recorded human verification [${rawResult}] on ${detail.id}: ${manualCheckName}`,
      );
      return rawResult === 'failed' ? 1 : 0;
    }

    const projectKey =
      getStringFlag(parsed, 'project') ?? detail.projects[0]?.projectKey;
    if (!projectKey) {
      throw new ValidationError(
        `Item ${detail.id} has no linked project. Pass --project <key> or --check <name> for manual verification.`,
      );
    }
    const project = requireProject(db, projectKey);
    const specs = getProjectTrustedCommands(db, project.projectKey);
    if (specs.length === 0) {
      throw new ValidationError(
        `Project ${project.projectKey} has no human-configured trusted commands. Configure them with \`navmark project commands set ${project.projectKey}\` or in Web Workbench.`,
      );
    }
    const checkout = pickCheckout(db, project.id);
    if (!checkout || checkout.deviceId) {
      throw new ValidationError(`Project ${project.projectKey} has no local checkout.`);
    }

    const labelFilter = getStringFlag(parsed, 'label');
    const toRun = labelFilter
      ? specs.filter(
          (s) =>
            s.label.toLowerCase() === labelFilter.toLowerCase() ||
            formatTrustedCommandLine(s).toLowerCase() === labelFilter.toLowerCase(),
        )
      : specs.filter((s) => s.kind !== 'setup');

    if (toRun.length === 0) {
      throw new ValidationError(
        `No trusted command matched '${labelFilter ?? '(check/test)'}'. Available: ${specs.map((s) => s.label).join(', ')}`,
      );
    }

    const checks: ItemVerificationCheck[] = [];
    let anyFailed = false;
    for (const spec of toRun) {
      const execRes = await runTrustedSubprocess(spec, checkout.path);
      if (execRes.exitCode !== 0) anyFailed = true;
      const recorded = recordAttestedVerification(db, {
        itemId: detail.id,
        projectKey: project.projectKey,
        attestationTier: 'host_attested',
        executedCommand: { executable: spec.executable, args: spec.args },
        executedCwd: execRes.executedCwd,
        exitCode: execRes.exitCode,
        outputExcerpt: execRes.output || `exit=${execRes.exitCode}`,
        actor: 'cli',
      });
      checks.push(recorded);
    }

    const postRm = captureWorkspaceRunmark(checkout.path);
    const guardrailWarnings = inspectWorkspaceGuardrailTampering(
      checkout.path,
      Object.keys(postRm.dirtyFileHashes),
    );

    emitOutput(
      io,
      jsonMode,
      {
        itemId: detail.id,
        projectKey: project.projectKey,
        allPassed: !anyFailed,
        checks,
        ...(guardrailWarnings.length > 0 ? { guardrailWarnings } : {}),
      },
      () =>
        [
          ...checks.map(
            (c) =>
              `[${c.result.toUpperCase()} · ${c.attestationTier}] ${c.checkName} (sha=${c.runmarkSha?.slice(0, 8) ?? 'n/a'})`,
          ),
          ...guardrailWarnings.map((w) => `[GUARDRAIL WARNING] ${w}`),
        ].join('\n'),
    );
    return anyFailed ? 1 : 0;
  } finally {
    db.close();
  }
}

export async function runHandoffCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const itemIdArg = parsed.positionals[0]?.trim() || null;
  const progress = getStringFlag(parsed, 'progress', 'latest-progress');
  const nextStep = getStringFlag(parsed, 'next', 'next-step');
  const blockedReason = getStringFlag(parsed, 'blocked', 'blocked-reason');
  const statusFlag = getStringFlag(parsed, 'status');
  const out = getStringFlag(parsed, 'out');
  const writeHtml = hasFlag(parsed, 'html') || Boolean(out);

  if (
    !itemIdArg &&
    !writeHtml &&
    (progress !== undefined || nextStep !== undefined || blockedReason !== undefined)
  ) {
    throw new ValidationError(
      'Usage: navmark handoff <itemId> [--progress "..."] [--next "..."] [--status <status>]',
    );
  }

  const db = openDb(configuredDbPath());
  try {
    await drainPendingHookSpoolIfAny(db);

    if (itemIdArg && !writeHtml) {
      if (statusFlag !== undefined && !(ITEM_STATUSES as readonly string[]).includes(statusFlag)) {
        throw new ValidationError(`Invalid status '${statusFlag}'`);
      }
      const existing = getItem(db, itemIdArg);
      const hasMutation =
        progress !== undefined ||
        nextStep !== undefined ||
        blockedReason !== undefined ||
        statusFlag !== undefined ||
        hasFlag(parsed, 'unblock');

      const updated = hasMutation
        ? updateItem(
            db,
            existing.id,
            {
              ...(progress !== undefined ? { latestProgress: progress } : {}),
              ...(nextStep !== undefined ? { nextStep } : {}),
              ...(blockedReason !== undefined ? { blockedReason: blockedReason || null } : {}),
              ...(hasFlag(parsed, 'unblock') ? { blockedReason: null } : {}),
              ...(statusFlag !== undefined ? { status: statusFlag as ItemStatus } : {}),
            },
            { actor: 'cli', source: 'cli:handoff' },
          )
        : existing;

      const workspaceDir = getStringFlag(parsed, 'cwd', 'repo') ?? process.cwd();
      const runmark = captureWorkspaceRunmark(workspaceDir);
      const dirtyCount = Object.keys(runmark.dirtyFileHashes).length;
      const payload = {
        mode: 'checkpoint' as const,
        item: updated,
        runmark,
      };
      emitOutput(io, jsonMode, payload, () =>
        [
          `Handoff checkpoint saved for ${updated.id} [${updated.status}] — ${updated.title}`,
          ...(updated.latestProgress ? [`  Progress : ${updated.latestProgress}`] : []),
          ...(updated.nextStep ? [`  Next     : ${updated.nextStep}`] : []),
          ...(updated.blockedReason ? [`  Blocked  : ${updated.blockedReason}`] : []),
          `  Runmark  : ${runmark.branch ?? '(no git branch)'} · head=${runmark.headSha ? runmark.headSha.slice(0, 12) : '-'} · dirty=${dirtyCount} · fp=${runmark.codeFingerprint}`,
        ].join('\n'),
      );
      return 0;
    }

    const rawStatus = statusFlag ?? 'pending_test';
    if (!(ITEM_STATUSES as readonly string[]).includes(rawStatus)) {
      throw new ValidationError(`Invalid status '${rawStatus}'`);
    }
    if (writeHtml) {
      const written = writeHandoff(db, {
        status: rawStatus as ItemStatus,
        ...(out ? { out } : {}),
      });
      emitOutput(io, jsonMode, written, () =>
        `Wrote QA handoff report (${written.doc.entries.length} items, ${written.bytes} bytes): ${written.path}`,
      );
      return 0;
    }
    const doc = buildHandoff(db, { status: rawStatus as ItemStatus });
    emitOutput(io, jsonMode, doc, () =>
      [
        `Handoff Summary [${doc.status}] — ${doc.stats.total} item(s) (${doc.stats.requirements} req, ${doc.stats.bugs} bug)`,
        ...doc.entries.map(
          (e) =>
            `  - ${e.id}: ${e.title}${e.branches.length > 0 ? ` [${e.branches.map((b) => b.branchName).join(', ')}]` : ''}`,
        ),
      ].join('\n'),
    );
    return 0;
  } finally {
    db.close();
  }
}

export async function runItemCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = parsed.positionals[0] ?? 'list';
  const rest = parsed.positionals.slice(1);

  if (sub === 'verify') {
    const id = rest[0];
    if (!id) throw new ValidationError('Usage: navmark item verify <itemId> [--label <cmd>]');
    return runVerifySubcommand(id, { positionals: rest.slice(1), flags: parsed.flags }, io);
  }
  if (sub === 'handoff') {
    return runHandoffCommand({ positionals: rest, flags: parsed.flags }, io);
  }

  const db = openDb(configuredDbPath());
  try {
    if (sub === 'list' || sub === 'ls' || sub === 'show' || sub === 'get' || sub === 'brief') {
      await drainPendingHookSpoolIfAny(db);
    }
    if (sub === 'list' || sub === 'ls') {
      const statusList = getListFlag(parsed, 'status').filter((s): s is ItemStatus =>
        (ITEM_STATUSES as readonly string[]).includes(s),
      );
      const kindList = getListFlag(parsed, 'kind').filter((k): k is ItemKind =>
        (ITEM_KINDS as readonly string[]).includes(k),
      );
      const items = listItems(db, {
        ...(statusList.length > 0 ? { statuses: statusList } : {}),
        ...(kindList.length > 0 ? { kinds: kindList } : {}),
        ...(getStringFlag(parsed, 'project') ? { projectKey: getStringFlag(parsed, 'project') } : {}),
        ...(getStringFlag(parsed, 'q') ? { q: getStringFlag(parsed, 'q') } : {}),
        limit: getNumberFlag(parsed, 'limit', 50) ?? 50,
      });
      emitOutput(io, jsonMode, { items }, () =>
        formatTable(
          ['ID', 'Kind', 'Status', 'Tracker', 'Title'],
          items.map((i) => [i.id, i.kind, i.status, i.trackerKey ?? '-', i.title]),
        ),
      );
      return 0;
    }

    if (sub === 'show' || sub === 'get') {
      const id = rest[0];
      if (!id) throw new ValidationError('Usage: navmark item show <itemId>');
      const detail = getItemDetail(db, id);
      emitOutput(io, jsonMode, detail, () =>
        [
          `${detail.id} [${detail.kind} · ${detail.status}] — ${detail.title}`,
          ...(detail.trackerKey ? [`  Tracker   : ${detail.trackerKey}${detail.trackerUrl ? ` (${detail.trackerUrl})` : ''}`] : []),
          ...(detail.projects.length > 0
            ? [`  Projects  : ${detail.projects.map((p) => p.projectKey).join(', ')}`]
            : []),
          ...(detail.branches.length > 0
            ? [`  Branches  : ${detail.branches.map((b) => b.branchName).join(', ')}`]
            : []),
          ...(detail.latestProgress ? [`  Progress  : ${detail.latestProgress}`] : []),
          ...(detail.nextStep ? [`  Next Step : ${detail.nextStep}`] : []),
          ...(detail.blockedReason ? [`  Blocked   : ${detail.blockedReason}`] : []),
          `  Checks    : ${(detail.verificationChecks ?? []).length} recorded`,
        ].join('\n'),
      );
      return 0;
    }

    if (sub === 'brief') {
      const id = rest[0];
      if (!id) throw new ValidationError('Usage: navmark item brief <itemId> [--refresh]');
      const brief = hasFlag(parsed, 'refresh')
        ? await refreshItemPlainBrief(db, id, { force: true })
        : getItemPlainBrief(db, id);
      emitOutput(io, jsonMode, brief, () =>
        [
          `60-Second Brief [${brief.itemId} · ${brief.source}]`,
          `  Context : ${brief.situation}`,
          `  Symptom : ${brief.symptom}`,
          `  Cause   : ${brief.cause}`,
          `  Fix     : ${brief.fix}`,
          ...(brief.keyFacts.length > 0
            ? [
                `  Facts   : ${brief.keyFacts.map((f) => `${typeof f.label === 'string' ? f.label : f.label.en}=${f.value}`).join(' · ')}`,
              ]
            : []),
        ].join('\n'),
      );
      return 0;
    }

    if (sub === 'create' || sub === 'new') {
      const rawKind = (getStringFlag(parsed, 'kind') ?? 'requirement') as ItemKind;
      if (!(ITEM_KINDS as readonly string[]).includes(rawKind)) {
        throw new ValidationError(`kind must be one of: ${ITEM_KINDS.join(', ')}`);
      }
      const title = getStringFlag(parsed, 'title') ?? rest.join(' ').trim();
      if (!title) throw new ValidationError('Usage: navmark item create --title "<title>" [--kind bug|requirement]');
      const projects = getListFlag(parsed, 'project', 'projects');
      const created = createItem(db, {
        kind: rawKind,
        title,
        description: getStringFlag(parsed, 'description', 'desc'),
        acceptance: getStringFlag(parsed, 'acceptance'),
        priority: getNumberFlag(parsed, 'priority'),
        reproductionSteps: getStringFlag(parsed, 'repro', 'reproduction-steps'),
        trackerType: getStringFlag(parsed, 'tracker-type'),
        trackerKey: getStringFlag(parsed, 'tracker-key', 'tracker'),
        trackerUrl: getStringFlag(parsed, 'tracker-url'),
        ...(projects.length > 0 ? { projects } : {}),
        actor: 'cli',
      });
      const branch = getStringFlag(parsed, 'branch');
      if (branch && projects[0]) {
        addBranchLink(db, created.item.id, {
          projectKey: projects[0],
          branchName: branch,
        });
      }
      emitOutput(io, jsonMode, created, () => `Created ${created.item.id}: ${created.item.title}`);
      return 0;
    }

    if (sub === 'update') {
      const id = rest[0];
      if (!id) throw new ValidationError('Usage: navmark item update <itemId> [--status ...] [--progress ...]');
      const statusRaw = getStringFlag(parsed, 'status');
      if (statusRaw && !(ITEM_STATUSES as readonly string[]).includes(statusRaw)) {
        throw new ValidationError(`Invalid status '${statusRaw}'`);
      }
      const updated = updateItem(
        db,
        id,
        {
          ...(getStringFlag(parsed, 'title') !== undefined ? { title: getStringFlag(parsed, 'title') } : {}),
          ...(getStringFlag(parsed, 'description', 'desc') !== undefined
            ? { description: getStringFlag(parsed, 'description', 'desc') }
            : {}),
          ...(statusRaw ? { status: statusRaw as ItemStatus } : {}),
          ...(getNumberFlag(parsed, 'priority') !== undefined
            ? { priority: getNumberFlag(parsed, 'priority') }
            : {}),
          ...(getStringFlag(parsed, 'progress', 'latest-progress') !== undefined
            ? { latestProgress: getStringFlag(parsed, 'progress', 'latest-progress') ?? null }
            : {}),
          ...(getStringFlag(parsed, 'next', 'next-step') !== undefined
            ? { nextStep: getStringFlag(parsed, 'next', 'next-step') ?? null }
            : {}),
          ...(getStringFlag(parsed, 'blocked', 'blocked-reason') !== undefined
            ? { blockedReason: getStringFlag(parsed, 'blocked', 'blocked-reason') || null }
            : {}),
          ...(hasFlag(parsed, 'unblock') ? { blockedReason: null } : {}),
          ...(getStringFlag(parsed, 'acceptance') !== undefined
            ? { acceptance: getStringFlag(parsed, 'acceptance') ?? null }
            : {}),
          ...(getStringFlag(parsed, 'test-focus') !== undefined
            ? { testFocus: getStringFlag(parsed, 'test-focus') ?? null }
            : {}),
          ...(getStringFlag(parsed, 'tracker-key', 'tracker') !== undefined
            ? { trackerKey: getStringFlag(parsed, 'tracker-key', 'tracker') ?? null }
            : {}),
          ...(getStringFlag(parsed, 'tracker-url') !== undefined
            ? { trackerUrl: getStringFlag(parsed, 'tracker-url') ?? null }
            : {}),
        },
        { actor: 'cli' },
      );

      const linkProj = getStringFlag(parsed, 'project');
      if (linkProj) {
        addProjectLink(db, updated.id, { projectKey: linkProj });
      }
      const linkBranch = getStringFlag(parsed, 'branch');
      if (linkBranch) {
        addBranchLink(db, updated.id, {
          ...(linkProj ? { projectKey: linkProj } : {}),
          branchName: linkBranch,
        });
      }

      emitOutput(io, jsonMode, updated, () =>
        `Updated ${updated.id} [v${updated.version} · ${updated.status}]: ${updated.title}`,
      );
      return 0;
    }

    if (sub === 'copy') {
      const id = rest[0];
      if (!id) throw new ValidationError('Usage: navmark item copy <itemId>');
      const copied = copyItemContext(db, id);
      emitOutput(io, jsonMode, copied, () => copied.text ?? '');
      return 0;
    }

    if (sub === 'delete' || sub === 'rm') {
      const id = rest[0];
      if (!id) throw new ValidationError('Usage: navmark item delete <itemId>');
      const current = getItem(db, id);
      const expectVersion = getNumberFlag(parsed, 'expect-version') ?? current.version;
      const deleted = deleteItem(db, current.id, expectVersion, `cli-del-${current.id}-${expectVersion}`);
      emitOutput(io, jsonMode, deleted, () => `Deleted ${deleted.id}`);
      return 0;
    }

    throw new ValidationError(
      `Unknown item subcommand '${sub}' (expected: list, show, brief, create, update, verify, copy, delete, handoff)`,
    );
  } finally {
    db.close();
  }
}
