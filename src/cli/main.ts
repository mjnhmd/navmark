#!/usr/bin/env node
/**
 * NavMark CLI (`navmark`) — Multi-repo engineering memory, work-item verification ledger,
 * built-in local AI session history, and Web Workbench 2.0.
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { AppError } from '../domain/errors.js';
import { redactText } from '../domain/projectKey.js';
import { hasFlag, parseArgs } from './args.js';
import { runAiCommand } from './commands/ai.js';
import { runConnectCommand } from './commands/connect.js';
import { runContextCommand, runResumeCommand } from './commands/context.js';
import { runEvalCommand } from './commands/eval.js';
import { runHistoryCommand } from './commands/history.js';
import { runInitCommand } from './commands/init.js';
import {
  runHandoffCommand,
  runItemCommand,
  runVerifySubcommand,
} from './commands/item.js';
import { runKnowledgeCommand } from './commands/knowledge.js';
import { runMcpCommand } from './commands/mcp.js';
import {
  runBackupCommand,
  runDoctorCommand,
  runExportCommand,
  runInternalDrainCommand,
  runMigrateFromPpmCommand,
  runOutboxCommand,
  runPluginsCommand,
  runTrackerCommand,
  runWorktreeCommand,
} from './commands/ops.js';
import { runProjectCommand, runSyncCommand } from './commands/project.js';
import { runRuleCommand, runExpCommand } from './commands/rule.js';
import { runServeCommand } from './commands/serve.js';
import { runStatsCommand } from './commands/stats.js';
import { processHookEvent } from '../hooks/hookEntry.js';
import { logHookError } from '../hooks/hookErrorLog.js';
import { defaultCliIo, type CliIo } from './output.js';

export const NAVMARK_VERSION = '0.1.0';

const HELP_TEXT = `NavMark (v${NAVMARK_VERSION}) — Multi-Repo AI Engineering Memory & Verification Ledger

Usage:
  navmark <command> [options]

Onboarding & Services:
  init [roots...]         <10s Zero-LLM cold-start: index repos, topics, local history & connect agents
  serve [--port 4790]     Start local Web Workbench 2.0 & API server (default 127.0.0.1:4790)
  mcp                     Start stdio Model Context Protocol (MCP) server
  connect [--agents ...]  Connect Claude Code, Codex, Gemini CLI, Cursor, Windsurf (--uninstall, --doctor)
  hook <Event>            Run a fail-open lifecycle hook event against stdin JSON
  ai [status|set|test|off] Configure optional Brain AI presets, 0600 managed key vault & test endpoint

Daily Engineering Workflow:
  context [query]         Assemble budgeted context across items, topics, rules & session history
  resume                  Instant startup recovery: focus item, checks, blockers, next steps
  item <subcommand>       Manage work items (list, show, brief, create, update, verify, copy, delete)
  verify <itemId>         Run human-configured trusted repo commands for host_attested verification
  handoff [itemId]        Checkpoint item progress/runmark, or build QA handoff report (--html)
  worktree <subcommand>   Manage isolated Git worktrees (list, merge <id>, cleanup <id>)

Repositories, Knowledge & Session History:
  project <subcommand>    Manage repositories (list, show, add, sync, commands, relation)
  sync [roots...]         Re-scan Git repositories, cross-repo dependencies & topic outlines
  knowledge <subcommand>  Search & read project docs and topics (search, sources, read, topics, reindex)
  history <subcommand>    Search & inspect local Claude/Codex transcripts (search, read, wip, how, fix, blame)
  rule <subcommand>       Manage narrow-cue guardrail rules (list, create, update, audit-cues, confirm, retire, distill)
  exp [--q <query>]       Query active guardrail rules and verified bug root causes
  eval <subcommand>       Inspect/run session evaluations, cross-model blind review & outcomes

Plugins, Migration & Maintenance:
  outbox <subcommand>     Inspect, dispatch, or ack L0/L1/L2 outbox messages (list, summary, ack, ack-cursor, dispatch)
  plugins <subcommand>    Inspect, scaffold, or validate plugins (list, init <dir>, check [dir])
  tracker <subcommand>    Preview or post tracker progress comments (comment, history)
  doctor [--repair]       Verify SQLite driver, agent surfaces, repo zero-intrusion & self-heal
  stats [--days 30]       Show local verification guard, FTS5 search, compaction & token stats
  export [--format md]    Export full engineering ledger snapshot (md or json)
  backup [dest.db]        Create consistent online SQLite backup via VACUUM INTO
  migrate-from-ppm        Read-only migration from legacy ~/.ppm (--dry-run supported)

Global Flags:
  --json                  Output machine-readable JSON
  --help, -h              Show help
  --version, -v           Print version
`;

export async function runCli(
  argv: readonly string[],
  io: CliIo = defaultCliIo,
): Promise<number> {
  const parsed = parseArgs(argv);
  const cmd = parsed.positionals[0];

  if (hasFlag(parsed, 'version') && !cmd) {
    io.stdout(NAVMARK_VERSION);
    return 0;
  }

  if (!cmd || cmd === 'help' || (hasFlag(parsed, 'help') && !cmd)) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const subParsed = {
    positionals: parsed.positionals.slice(1),
    flags: parsed.flags,
  };

  try {
    if (hasFlag(parsed, 'help')) {
      io.stdout(HELP_TEXT);
      return 0;
    }

    switch (cmd) {
      case 'init':
      case 'setup':
        return await runInitCommand(subParsed, io);
      case 'serve':
        return await runServeCommand(subParsed, io);
      case 'mcp':
        return await runMcpCommand(subParsed, io);
      case 'connect':
      case 'agent':
        return await runConnectCommand(subParsed, io);
      case 'ai':
        return await runAiCommand(subParsed, io);
      case 'context':
        return await runContextCommand(subParsed, io);
      case 'resume':
        return await runResumeCommand(subParsed, io);
      case 'item':
        return await runItemCommand(subParsed, io);
      case 'verify': {
        const id = subParsed.positionals[0];
        if (!id) {
          throw new Error('Usage: navmark verify <itemId> [--label <trustedCmd>]');
        }
        return await runVerifySubcommand(
          id,
          { positionals: subParsed.positionals.slice(1), flags: subParsed.flags },
          io,
        );
      }
      case 'handoff':
        return await runHandoffCommand(subParsed, io);
      case 'worktree':
      case 'wt':
        return await runWorktreeCommand(subParsed, io);
      case 'project':
        return await runProjectCommand(subParsed, io);
      case 'sync':
        return await runSyncCommand(subParsed, io);
      case 'history':
        return await runHistoryCommand(subParsed, io);
      case 'knowledge':
        return await runKnowledgeCommand(subParsed, io);
      case 'rule':
        return await runRuleCommand(subParsed, io);
      case 'exp':
        return await runExpCommand(subParsed, io);
      case 'eval':
        return await runEvalCommand(subParsed, io);
      case 'outbox':
        return await runOutboxCommand(subParsed, io);
      case 'plugins':
        return await runPluginsCommand(subParsed, io);
      case 'tracker':
        return await runTrackerCommand(subParsed, io);
      case 'doctor':
        return await runDoctorCommand(subParsed, io);
      case 'stats':
        return await runStatsCommand(subParsed, io);
      case 'hook': {
        const eventOverride = subParsed.positionals[0]?.trim() || undefined;
        try {
          const rawStdin = await readHookStdinSafe();
          const res = processHookEvent(rawStdin, { eventOverride });
          if (res.stdoutJson) {
            io.stdout(res.stdoutJson);
          }
        } catch (err) {
          logHookError(undefined, { stage: 'cli_hook', event: eventOverride, error: err });
        }
        return 0;
      }
      case 'export':
        return await runExportCommand(subParsed, io);
      case 'backup':
        return await runBackupCommand(subParsed, io);
      case 'migrate-from-ppm':
        return await runMigrateFromPpmCommand(subParsed, io);
      case 'internal-drain':
        return await runInternalDrainCommand(subParsed, io);
      default:
        io.stderr(`Unknown command '${cmd}'. Run 'navmark --help' for available commands.`);
        return 1;
    }
  } catch (err) {
    const message = redactText(err instanceof Error ? err.message : String(err));
    if (hasFlag(parsed, 'json')) {
      const code = err instanceof AppError ? err.code : 'cli_error';
      io.stdout(`${JSON.stringify({ ok: false, code, message }, null, 2)}\n`);
    } else {
      io.stderr(`Error: ${message}`);
    }
    return 1;
  }
}

async function readHookStdinSafe(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 4 * 1024 * 1024;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (totalBytes < maxBytes) {
      chunks.push(buf.subarray(0, maxBytes - totalBytes));
    }
    totalBytes += buf.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return fileURLToPath(import.meta.url) === entry;
  }
}

if (isExecutedDirectly()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
