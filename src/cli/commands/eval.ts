/**
 * `navmark eval`: Session capability evaluation, cross-model blind review, reversible
 * finding feedback, and human outcome updates.
 */

import { openDb } from '../../db/index.js';
import { getDualTokenSummary } from '../../domain/automationAudit.js';
import { runCodeSurvivalPatrol } from '../../domain/codeSurvival.js';
import { ValidationError } from '../../domain/errors.js';
import { computeEvalLeaderboard } from '../../domain/evalLeaderboard.js';
import {
  configuredDbPath,
  defaultEvalConfig,
  normalizeEvalConfig,
  readInstallation,
  writeInstallation,
} from '../../domain/installation.js';
import {
  getSessionEvalDetail,
  listLatestSessionEvals,
  probeCliCrossJudges,
  runSessionEvaluation,
  submitFindingFeedback,
  toTransportEvalDetail,
} from '../../domain/sessionEval.js';
import { updateSessionHumanOutcome } from '../../domain/sessionHarvest.js';
import { HUMAN_OUTCOMES, type HumanOutcome } from '../../domain/types.js';
import { drainPendingHookSpoolIfAny } from '../../server/wave2Bridge.js';
import { getNumberFlag, getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

export async function runEvalCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = (parsed.positionals[0] ?? 'status').toLowerCase();

  if (sub === 'enable-cli' || sub === 'disable-cli') {
    const enabled = sub === 'enable-cli';
    const current = readInstallation().config?.eval ?? defaultEvalConfig();
    const nextEval = normalizeEvalConfig({ ...current, cliCrossJudge: enabled });
    writeInstallation({ eval: nextEval });
    const payload = { ok: true, eval: nextEval };
    emitOutput(
      io,
      jsonMode,
      payload,
      () =>
        `CLI cross-judge ${enabled ? 'ENABLED' : 'DISABLED'} (cliCrossJudge=${String(nextEval.cliCrossJudge)}).`,
    );
    return 0;
  }

  const db = openDb(configuredDbPath());
  try {
    await drainPendingHookSpoolIfAny(db);
    if (sub === 'status') {
      const evalCfg = readInstallation().config?.eval ?? defaultEvalConfig();
      const tokens = getDualTokenSummary(db);
      const probe = hasFlag(parsed, 'no-probe') ? null : await probeCliCrossJudges();
      const recent = listLatestSessionEvals(db, { limit: 5 });
      const payload = {
        eval: evalCfg,
        tokenBudget: tokens.sessionEval ?? null,
        cliAvailability: probe,
        evaluatedSessionsSample: recent.length,
      };
      emitOutput(io, jsonMode, payload, () =>
        [
          `Session Eval: enabled=${String(evalCfg.enabled)} | cliCrossJudge=${String(evalCfg.cliCrossJudge)} | customJudges=${evalCfg.judges.length}`,
          `Gate: idleMinutes=${evalCfg.idleMinutes} | minDifficulty=${evalCfg.minDifficultyForJudges} | dailyTokenLimit=${evalCfg.dailyTokenLimit.toLocaleString('en-US')}`,
          tokens.sessionEval
            ? `Today Eval Tokens: ${tokens.sessionEval.todayUsed.toLocaleString('en-US')} / ${tokens.sessionEval.dailyLimit.toLocaleString('en-US')}${tokens.sessionEval.circuitBroken ? ' [CIRCUIT BROKEN]' : ''}`
            : '',
          probe
            ? `Local CLIs: claude=${probe.claudeCli.available ? 'ready' : 'unavailable'} | codex=${probe.codexCli.available ? 'ready' : 'unavailable'}`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
      return 0;
    }

    if (sub === 'list') {
      const projectKey = getStringFlag(parsed, 'project');
      const modelId = getStringFlag(parsed, 'model');
      const limit = getNumberFlag(parsed, 'limit') ?? 20;
      const evals = listLatestSessionEvals(db, {
        ...(projectKey ? { projectKey } : {}),
        ...(modelId ? { modelId } : {}),
        limit,
      });
      emitOutput(io, jsonMode, { evals }, () => {
        if (evals.length === 0) return 'No evaluated sessions yet.';
        return formatTable(
          ['Session', 'Model', 'Diff', 'Verify', 'Outcome', 'Survival 7d'],
          evals.map((e) => [
            e.sessionId.slice(0, 18),
            e.modelId ?? e.harness,
            e.difficultyTier ?? '-',
            e.verificationTier,
            e.humanOutcome ?? 'pending',
            e.survivalRate7d !== null ? `${Math.round(e.survivalRate7d * 100)}%` : '-',
          ]),
        );
      });
      return 0;
    }

    if (sub === 'show') {
      const sessionId = parsed.positionals[1];
      if (!sessionId) throw new ValidationError('Usage: navmark eval show <sessionId>');
      const detail = getSessionEvalDetail(db, sessionId);
      if (!detail) {
        throw new ValidationError(`No evaluation record for session '${sessionId}'. Run 'navmark eval run ${sessionId}' first.`);
      }
      emitOutput(io, jsonMode, { evalDetail: toTransportEvalDetail(detail) }, () =>
        [
          `Session ${detail.eval.sessionId} [${detail.eval.modelId ?? detail.eval.harness}] (${detail.eval.difficultyTier ?? 'N/A'})`,
          `Snapshot: ${detail.eval.snapshotMode} | Verify: ${detail.eval.verificationTier} | Outcome: ${detail.humanOutcome}`,
          `Dimensions: understanding=${detail.aggregatedDimensions.understanding.score ?? detail.aggregatedDimensions.understanding.status} | tool_use=${detail.aggregatedDimensions.tool_use.score ?? detail.aggregatedDimensions.tool_use.status} | reasoning=${detail.aggregatedDimensions.reasoning.score ?? detail.aggregatedDimensions.reasoning.status} | problem_solving=${detail.aggregatedDimensions.problem_solving.score ?? detail.aggregatedDimensions.problem_solving.status}`,
          `Reviews: ${detail.reviews.length} | Memories: ${detail.memories.length}`,
        ].join('\n'),
      );
      return 0;
    }

    if (sub === 'run') {
      const sessionId = parsed.positionals[1];
      if (!sessionId) throw new ValidationError('Usage: navmark eval run <sessionId> [--no-judges]');
      const detail = await runSessionEvaluation(db, sessionId, {
        endReason: 'manual',
        runJudges: !hasFlag(parsed, 'no-judges'),
        forceJudges: true,
      });
      emitOutput(io, jsonMode, { evalDetail: toTransportEvalDetail(detail) }, () =>
        [
          `Evaluated session ${detail.eval.sessionId} (${detail.eval.difficultyTier ?? '-'}, ${detail.eval.snapshotMode})`,
          `Dimensions: understanding=${detail.aggregatedDimensions.understanding.score ?? detail.aggregatedDimensions.understanding.status}, tool_use=${detail.aggregatedDimensions.tool_use.score ?? detail.aggregatedDimensions.tool_use.status}, reasoning=${detail.aggregatedDimensions.reasoning.score ?? detail.aggregatedDimensions.reasoning.status}, problem_solving=${detail.aggregatedDimensions.problem_solving.score ?? detail.aggregatedDimensions.problem_solving.status}`,
          `Reviews: ${detail.reviews.length} | Memory Verdicts: ${detail.memories.length}`,
        ].join('\n'),
      );
      return 0;
    }

    if (sub === 'outcome') {
      const sessionId = parsed.positionals[1];
      const outcome = parsed.positionals[2] as HumanOutcome | undefined;
      if (!sessionId || !outcome || !(HUMAN_OUTCOMES as readonly string[]).includes(outcome)) {
        throw new ValidationError(
          `Usage: navmark eval outcome <sessionId> <${HUMAN_OUTCOMES.join('|')}>`,
        );
      }
      const reason = getStringFlag(parsed, 'reason');
      const harvest = await updateSessionHumanOutcome(db, sessionId, outcome, {
        ...(reason ? { reason } : {}),
      });
      emitOutput(
        io,
        jsonMode,
        { harvest },
        () => `Updated session ${sessionId} human_outcome -> ${harvest.humanOutcome}`,
      );
      return 0;
    }

    if (sub === 'feedback') {
      const reviewId = Number(parsed.positionals[1]);
      const findingId = parsed.positionals[2];
      const verdict = parsed.positionals[3];
      if (
        !Number.isInteger(reviewId) ||
        reviewId <= 0 ||
        !findingId ||
        (verdict !== 'confirmed' && verdict !== 'false_positive')
      ) {
        throw new ValidationError(
          'Usage: navmark eval feedback <reviewId> <findingId> <confirmed|false_positive>',
        );
      }
      const detail = submitFindingFeedback(db, { reviewId, findingId, verdict });
      emitOutput(io, jsonMode, { evalDetail: toTransportEvalDetail(detail) }, () =>
        [
          `Recorded ${verdict} for finding ${findingId} on review #${reviewId}.`,
          `Effective problem_solving=${detail.aggregatedDimensions.problem_solving.score ?? detail.aggregatedDimensions.problem_solving.status}`,
        ].join('\n'),
      );
      return 0;
    }

    if (sub === 'leaderboard') {
      const windowDays = getNumberFlag(parsed, 'days') ?? 30;
      const projectKey = getStringFlag(parsed, 'project');
      const board = computeEvalLeaderboard(db, {
        windowDays,
        ...(projectKey ? { projectKey } : {}),
      });
      emitOutput(io, jsonMode, board, () => {
        const lines: string[] = [
          `Eval Leaderboard (${board.windowDays}d, ${board.totalEvaluatedSessions} unique sessions)`,
        ];
        if (board.routineBoard.length > 0) {
          lines.push(
            '\nRoutine (L1~L2):',
            formatTable(
              ['Model', 'Confirmed', '1st Pass', 'Pending', '7d Surv'],
              board.routineBoard.map((r) => [
                r.modelId,
                String(r.confirmedCount),
                r.firstPassRate !== null ? `${Math.round(r.firstPassRate * 100)}%` : '-',
                String(r.pendingCount),
                r.survivalRate7d !== null ? `${Math.round(r.survivalRate7d * 100)}%` : '-',
              ]),
            ),
          );
        }
        if (board.hardBoard.length > 0) {
          lines.push(
            '\nHard (L3~L4):',
            formatTable(
              ['Model', 'Passed/Total', 'Rescue Wins', '7d Surv'],
              board.hardBoard.map((r) => [
                r.modelId,
                `${r.passedCount}/${r.totalCount}`,
                String(r.rescueWins),
                r.survivalRate7d !== null ? `${Math.round(r.survivalRate7d * 100)}%` : '-',
              ]),
            ),
          );
        }
        return lines.join('\n');
      });
      return 0;
    }

    if (sub === 'patrol') {
      const res = runCodeSurvivalPatrol(db, { ignoreAgeGate: hasFlag(parsed, 'force') });
      emitOutput(
        io,
        jsonMode,
        res,
        () =>
          `Code survival patrol: checked=${res.checked}, reverted=${res.reverted}, unmergedPending=${res.unmergedPending}, fnPenalizedReviews=${res.fnPenalizedReviews}`,
      );
      return 0;
    }

    throw new ValidationError(
      `Unknown eval subcommand '${sub}'. Use: status | list | show | run | outcome | feedback | leaderboard | patrol | enable-cli | disable-cli`,
    );
  } finally {
    db.close();
  }
}
