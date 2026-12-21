/**
 * `navmark stats`: Local-only engineering effectiveness summary (`--days 30`, `--project <key>`, `--json`).
 */

import { existsSync } from 'node:fs';

import { openDb, openHistoryDb } from '../../db/index.js';
import { ValidationError } from '../../domain/errors.js';
import { configuredDbPath, configuredHistoryDbPath } from '../../domain/installation.js';
import { computeNavmarkStats, renderStatsHuman } from '../../domain/statsSummary.js';
import { getNumberFlag, getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import { emitOutput, type CliIo } from '../output.js';

export async function runStatsCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const days = getNumberFlag(parsed, 'days', 30) ?? 30;
  if (!Number.isFinite(days) || days < 1 || days > 365) {
    throw new ValidationError('Invalid --days value (expected integer between 1 and 365).');
  }
  const projectKey = getStringFlag(parsed, 'project') ?? null;

  const dbPath = configuredDbPath();
  if (!existsSync(dbPath)) {
    throw new ValidationError(
      `NavMark database not found at ${dbPath}. Run 'navmark init' first.`,
    );
  }

  const historyPath = configuredHistoryDbPath();
  const db = openDb(dbPath, { readonly: true });
  const historyDb = existsSync(historyPath)
    ? openHistoryDb(historyPath, { readonly: true })
    : null;

  try {
    const stats = computeNavmarkStats(db, historyDb, {
      days: Math.trunc(days),
      projectKey,
    });
    emitOutput(io, jsonMode, stats, () => renderStatsHuman(stats));
    return 0;
  } finally {
    historyDb?.close();
    db.close();
  }
}
