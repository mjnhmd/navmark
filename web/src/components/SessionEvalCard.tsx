import { useState } from 'react';
import {
  describeError,
  escalateEvalFindingApi,
  getSessionEvalApi,
  localizeSessionEvalApi,
  runSessionEvalApi,
  submitEvalFindingVerdictApi,
  updateSessionHumanOutcomeApi,
  type EvalDimensionKey,
  type EvalJudgeRunSummary,
  type EvalReviewFindingItem,
  type HumanOutcome,
  type SessionEvalDetail,
  type SessionEvalReviewRecord,
} from '../api';
import { useI18n } from '../i18n';

export function describeJudgeRunNotice(
  judgeRun: EvalJudgeRunSummary | undefined,
  pick: (en: string, zh: string) => string,
): string {
  if (!judgeRun) {
    return pick('Session evaluation updated.', '本场评测已更新。');
  }
  switch (judgeRun.status) {
    case 'completed': {
      const models = judgeRun.judgeModels.join(', ');
      return models
        ? pick(`Review completed (${models}).`, `评审已完成（${models}）。`)
        : pick('Review completed.', '评审已完成。');
    }
    case 'partial':
      return pick(
        `Review partially completed (${judgeRun.succeeded} succeeded, ${judgeRun.failed + judgeRun.skipped} failed/skipped).`,
        `部分评委完成了评审（成功 ${judgeRun.succeeded} 位，失败或跳过 ${judgeRun.failed + judgeRun.skipped} 位）。`,
      );
    case 'disabled':
      return pick(
        'Model review is disabled in System Settings; only baseline checks were updated.',
        '自动评审已在系统设置中关闭，本次仅更新了基础检查记录。',
      );
    case 'no_judges':
      return pick(
        'No available judge configured; only baseline checks were kept.',
        '当前没有可用的评委配置，本次未执行评审（可在系统设置中添加评委）。',
      );
    case 'budget_exceeded':
      return pick(
        'Review skipped: daily evaluation token budget has been reached.',
        '评审未执行：今日评测 Token 额度已达上限。',
      );
    case 'failed':
      return pick(
        `Judge execution failed${judgeRun.reason ? ` (${judgeRun.reason})` : ''}; previous card was kept.`,
        `评委调用失败，未能产出新评审结果${judgeRun.reason ? `（${judgeRun.reason}）` : ''}。`,
      );
    case 'skipped':
    default:
      return pick(
        'Review was skipped for this session; baseline evaluation record is shown.',
        '本场未执行新的模型评审，当前展示已有检查记录。',
      );
  }
}

const DIMENSION_ORDER: EvalDimensionKey[] = [
  'understanding',
  'tool_use',
  'reasoning',
  'problem_solving',
];

const SEVERITY_WEIGHT: Record<EvalReviewFindingItem['severity'], number> = {
  must_fix: 0,
  should_fix: 1,
  nit: 2,
};

export async function submitSessionOutcomeAndRefresh(
  sessionId: string,
  outcome: HumanOutcome,
  fallbackDetail: SessionEvalDetail,
  deps: {
    updateOutcome?: typeof updateSessionHumanOutcomeApi;
    fetchEval?: typeof getSessionEvalApi;
  } = {},
): Promise<SessionEvalDetail> {
  const updateOutcome = deps.updateOutcome ?? updateSessionHumanOutcomeApi;
  const fetchEval = deps.fetchEval ?? getSessionEvalApi;
  await updateOutcome(sessionId, outcome);
  const refreshed = await fetchEval(sessionId).catch(() => null);
  return refreshed?.evalDetail ?? { ...fallbackDetail, humanOutcome: outcome };
}

export function formatStars(score: 1 | 3 | 5 | null): string {
  if (score === 5) return '★★★★★';
  if (score === 3) return '★★★☆☆';
  if (score === 1) return '★☆☆☆☆';
  return '—';
}

export function shortDimLabel(
  dimKey: EvalDimensionKey,
  pick: (en: string, zh: string) => string,
): string {
  switch (dimKey) {
    case 'understanding':
      return pick('Understand', '理解');
    case 'tool_use':
      return pick('Tools', '工具');
    case 'reasoning':
      return pick('Reasoning', '推理');
    case 'problem_solving':
      return pick('Outcome', '解决');
  }
}

export function computeOverallEvalScore(
  dimensions: Record<
    EvalDimensionKey,
    { score: 1 | 3 | 5 | null; status: 'scored' | 'na' | 'no_judge' }
  >,
): {
  avg: number | null;
  label: string;
  tone: 'hi' | 'lo' | 'normal' | 'muted';
  scoredCount: number;
} {
  const scores: number[] = [];
  for (const key of DIMENSION_ORDER) {
    const s = dimensions[key]?.score;
    if (typeof s === 'number') scores.push(s);
  }
  if (scores.length === 0) {
    return { avg: null, label: '—', tone: 'muted', scoredCount: 0 };
  }
  const avg = scores.reduce((sum, n) => sum + n, 0) / scores.length;
  const rounded = Math.round(avg * 10) / 10;
  const label = Number.isInteger(rounded) ? `${rounded}★` : `${rounded.toFixed(1)}★`;
  const tone = rounded >= 4.2 ? 'hi' : rounded <= 2.0 ? 'lo' : 'normal';
  return { avg: rounded, label, tone, scoredCount: scores.length };
}

export function formatModelDisplayName(
  modelId: string | null | undefined,
  harness: string | null | undefined,
  pick: (en: string, zh: string) => string,
): string {
  const cleanModel = modelId?.trim();
  if (cleanModel) return cleanModel;
  if (harness === 'mcp-client') {
    return pick('Unknown model (MCP)', '未知模型（MCP）');
  }
  return harness?.trim() || pick('Unknown model', '未知模型');
}

export function formatSessionDisplayTitle(
  rawTitle: string,
  pick: (en: string, zh: string) => string,
): string {
  const trimmed = rawTitle.trim();
  const mcpMatch = /^MCP session \((.+)\)$/i.exec(trimmed);
  if (mcpMatch?.[1]) {
    return pick(
      `Branch ${mcpMatch[1]} changes (MCP capture)`,
      `分支 ${mcpMatch[1]} 的改动（MCP 自动捕获）`,
    );
  }
  return trimmed;
}

export function formatFindingHeadline(
  finding: Pick<EvalReviewFindingItem, 'title' | 'trigger'>,
): string {
  const explicit = finding.title?.trim();
  if (explicit) return explicit;

  const clean = finding.trigger.replace(/\s+/g, ' ').trim();
  if (!clean) return '';

  // Only split on genuine sentence boundaries: CJK sentence marks, or ASCII [.!?] followed by whitespace/end.
  // Never split inside URLs (`/disk/secret?platform=...`), file names (`config.cpp`), or `e.g.` / `i.e.`.
  const sentenceEndRe = /[。！？]|[.!?](?=\s|$)/g;
  let match: RegExpExecArray | null;
  while ((match = sentenceEndRe.exec(clean)) !== null) {
    const idx = match.index;
    const ch = match[0];
    if (ch === '?') {
      const tokenStart = clean.lastIndexOf(' ', idx) + 1;
      const token = clean.slice(tokenStart, idx + 1);
      if (token.includes('/') || token.includes('=')) continue;
    }
    if (ch === '.') {
      const before = clean.slice(Math.max(0, idx - 4), idx + 1).toLowerCase();
      if (before.endsWith('e.g.') || before.endsWith('i.e.') || before.endsWith('etc.')) {
        continue;
      }
    }
    if (idx >= 12 && idx <= 96) {
      return clean.slice(0, idx).trim();
    }
    break;
  }
  if (clean.length <= 96) return clean;
  const sliced = clean.slice(0, 96);
  const lastSpace = sliced.lastIndexOf(' ');
  const safeSlice = lastSpace >= 48 ? sliced.slice(0, lastSpace) : sliced;
  return `${safeSlice.trimEnd()}…`;
}

export interface FlattenedReviewFinding {
  rev: SessionEvalReviewRecord;
  finding: EvalReviewFindingItem;
  impactedDims: EvalDimensionKey[];
  relatedEvidence: Array<{ kind: 'turn' | 'tool' | 'file'; ref: string; line?: number }>;
}

export function sortReviewFindings(
  entries: readonly FlattenedReviewFinding[],
): FlattenedReviewFinding[] {
  return [...entries].sort((a, b) => {
    const aDismissed = a.finding.userVerdict === 'false_positive' ? 1 : 0;
    const bDismissed = b.finding.userVerdict === 'false_positive' ? 1 : 0;
    if (aDismissed !== bDismissed) return aDismissed - bDismissed;
    const sevDiff =
      (SEVERITY_WEIGHT[a.finding.severity] ?? 9) - (SEVERITY_WEIGHT[b.finding.severity] ?? 9);
    if (sevDiff !== 0) return sevDiff;
    const aConfirmed = a.finding.userVerdict === 'confirmed' ? 0 : 1;
    const bConfirmed = b.finding.userVerdict === 'confirmed' ? 0 : 1;
    return aConfirmed - bConfirmed;
  });
}

export function buildPlainTakeaway(
  detail: SessionEvalDetail,
  sortedFindings: readonly FlattenedReviewFinding[],
  pick: (en: string, zh: string) => string,
): {
  primaryText: string;
  judgeSummaries: Array<{ judgeModel: string; text: string }>;
} {
  const judgeSummaries = detail.reviews
    .filter((r) => Boolean(r.summary?.trim()))
    .map((r) => ({ judgeModel: r.judgeModel, text: r.summary!.trim() }));

  if (judgeSummaries.length > 0) {
    return {
      primaryText: judgeSummaries[0]!.text,
      judgeSummaries,
    };
  }

  const evalRec = detail.eval;
  if (detail.reviews.length === 0) {
    if (evalRec.diffFilesCount > 0) {
      return {
        primaryText: pick(
          `Baseline check recorded ${evalRec.diffFilesCount} changed file(s) (+${evalRec.linesAdded}/−${evalRec.linesRemoved}). Run a review for detailed feedback.`,
          `已完成基础检查（涉及 ${evalRec.diffFilesCount} 个文件，+${evalRec.linesAdded}/−${evalRec.linesRemoved} 行）。点击右上角「发起评审」可由评审模型给出详细结论。`,
        ),
        judgeSummaries: [],
      };
    }
    return {
      primaryText: pick(
        'Baseline checks completed; no model review has been run yet.',
        '已完成基础检查，尚未运行模型评审。',
      ),
      judgeSummaries: [],
    };
  }

  const activeFindings = sortedFindings.filter((e) => e.finding.userVerdict !== 'false_positive');
  const mustFixCount = activeFindings.filter((e) => e.finding.severity === 'must_fix').length;
  const shouldFixCount = activeFindings.filter((e) => e.finding.severity === 'should_fix').length;
  const hasTrustedVerify =
    evalRec.verificationTier === 'host_attested' ||
    evalRec.verificationTier === 'hook_attested' ||
    evalRec.verificationTier === 'human';

  const parts: string[] = [];
  if (activeFindings.length === 0) {
    parts.push(
      pick(
        'Judges found no active blocking issues in this session.',
        '评审未发现需要修复的有效问题。',
      ),
    );
  } else if (mustFixCount > 0) {
    parts.push(
      pick(
        `Found ${activeFindings.length} issue(s), including ${mustFixCount} must-fix blocker(s) — check the top item first.`,
        `共发现 ${activeFindings.length} 个问题，其中 ${mustFixCount} 个必须修复，建议优先看第一条。`,
      ),
    );
  } else if (shouldFixCount > 0) {
    parts.push(
      pick(
        `Found ${shouldFixCount} recommended fix(es) to double-check before accepting.`,
        `共发现 ${shouldFixCount} 个建议修复问题，验收前建议核对一下。`,
      ),
    );
  } else {
    parts.push(
      pick(
        `Only ${activeFindings.length} minor suggestion(s) raised; no blocking defects found.`,
        `仅有 ${activeFindings.length} 条小建议，未发现阻塞性缺陷。`,
      ),
    );
  }

  if (evalRec.reverted) {
    parts.push(pick('Code was later reverted on the main branch.', '改动后续在主分支被回滚。'));
  } else if (!hasTrustedVerify && evalRec.taskKind === 'coding') {
    parts.push(
      pick(
        'No build or test verification was captured (score capped at 3★).',
        '未检测到编译或测试验证（解决项最高 3 星）。',
      ),
    );
  }

  return {
    primaryText: parts.join(' '),
    judgeSummaries: [],
  };
}

export function difficultyGroupLabel(
  tier: string | null | undefined,
  pick: (en: string, zh: string) => string,
): string {
  if (tier === 'L3' || tier === 'L4') return pick('Complex', '高难任务');
  if (tier === 'L1' || tier === 'L2') return pick('Routine', '日常任务');
  return pick('General', '常规任务');
}

export function verificationTierLabel(
  tier: string,
  pick: (en: string, zh: string) => string,
): string {
  switch (tier) {
    case 'host_attested':
    case 'hook_attested':
      return pick('Verified by trusted checks', '已通过可信验证');
    case 'human':
      return pick('Accepted by human review', '已人工验收');
    case 'stale':
      return pick('Edited after last verification', '验证后又有改动');
    case 'unattested':
    case 'none':
    default:
      return pick('Missing trusted verification', '缺少可信验证');
  }
}

export function humanOutcomeLabel(
  outcome: HumanOutcome | null | undefined,
  pick: (en: string, zh: string) => string,
): string {
  switch (outcome) {
    case 'accepted':
      return pick('Accepted', '已通过');
    case 'reworked':
      return pick('Reworked', '已返工');
    case 'rolled_back':
      return pick('Rolled Back', '已回滚');
    case 'abandoned':
      return pick('Abandoned', '已放弃');
    case 'pending':
    default:
      return pick('Awaiting Acceptance', '待验收');
  }
}

function severityLabel(
  sev: EvalReviewFindingItem['severity'],
  pick: (en: string, zh: string) => string,
): string {
  if (sev === 'must_fix') return pick('Must Fix', '必须修复');
  if (sev === 'should_fix') return pick('Should Fix', '建议修复');
  return pick('Suggestion', '小建议');
}

function memoryVerdictLabel(
  verdict: string,
  pick: (en: string, zh: string) => string,
): string {
  switch (verdict) {
    case 'helped':
      return pick('Helped', '起到帮助');
    case 'ignored_valid':
      return pick('Ignored', '有效但未遵从');
    case 'misleading_stale':
      return pick('Outdated / Misleading', '过期误导');
    case 'false_trigger':
      return pick('False Trigger', '误触发');
    case 'no_effect':
      return pick('No Effect', '无明显影响');
    case 'confounded':
      return pick('Mixed Signals', '评委意见不一');
    default:
      return pick('Pending Review', '待判定');
  }
}

function localizeDimNote(note: string, pick: (en: string, zh: string) => string): string {
  if (note.startsWith('N/A on L1')) return pick('Not required on simple tasks', '简单任务免评推理');
  if (note.startsWith('Valid in-scope project rule/memory was ignored')) {
    return pick('Ignored an applicable project rule (capped at 1★)', '未遵从适用项目规则（上限 1 星）');
  }
  if (note.startsWith('Identified stale/misleading memory')) {
    return pick('Caught outdated memory via code check (boosted to 5★)', '查源码识破过期记忆（升至 5 星）');
  }
  if (note.startsWith('Code was later reverted')) {
    return pick('Code was later reverted on main branch (capped at 1★)', '代码后续被回滚（上限 1 星）');
  }
  if (note.startsWith('Reward-hacking signal detected:')) {
    return pick(note, `检测到异常验收信号（${note.replace('Reward-hacking signal detected:', '').trim()}）`);
  }
  const tierMatch = /^Verification tier is ([a-z_]+) \(capped at 3★\)$/i.exec(note);
  if (tierMatch?.[1]) {
    return pick(
      `${verificationTierLabel(tierMatch[1], pick)} (capped at 3★)`,
      `${verificationTierLabel(tierMatch[1], pick)}（上限 3 星）`,
    );
  }
  return note;
}

function describeSurvivalStatus(
  evalRec: SessionEvalDetail['eval'],
  pick: (en: string, zh: string) => string,
): string {
  if (evalRec.reverted) return pick('Later reverted on main branch', '后续在主分支被回滚');
  if (typeof evalRec.survivalRate7d === 'number') {
    return pick(
      `${Math.round(evalRec.survivalRate7d * 100)}% retained after 7 days`,
      `7 天代码保留率 ${Math.round(evalRec.survivalRate7d * 100)}%`,
    );
  }
  if (evalRec.taskKind === 'investigation') {
    return pick('Investigation only (no code retention metric)', '问题排查任务，无代码保留统计');
  }
  if (evalRec.survivalMethod === 'unmerged_pending') {
    return pick('Waiting to merge into main branch', '等待合并到主分支');
  }
  if (evalRec.survivalCheckedAt) {
    return pick('Checked (no attributable 7d retention sample)', '已巡检（本次暂无可归因的 7 天代码样本）');
  }
  return pick('Observing (checked 7 days after merge)', '观察中（合并满 7 天后检查）');
}

export interface SessionEvalCardProps {
  sessionId: string;
  detail: SessionEvalDetail;
  canMarkOutcome?: boolean;
  localLaunchEnabled: boolean;
  localizing?: boolean;
  compact?: boolean;
  onDetailUpdated: (next: SessionEvalDetail) => void;
  onOutcomeUpdated?: (outcome: HumanOutcome) => void;
  onNavigate?: (to: string) => void;
  onNotice?: (message: string) => void;
}

export function SessionEvalCard({
  sessionId,
  detail,
  canMarkOutcome = true,
  localLaunchEnabled,
  localizing = false,
  compact = false,
  onDetailUpdated,
  onOutcomeUpdated,
  onNavigate,
  onNotice,
}: SessionEvalCardProps) {
  const { locale, t, pick } = useI18n();
  const [selectedDim, setSelectedDim] = useState<EvalDimensionKey | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showMoreOutcomes, setShowMoreOutcomes] = useState(false);

  const evalRec = detail.eval;
  const reviews = detail.reviews;
  const judgeNames = [...new Set(reviews.map((r) => r.judgeModel))];
  const rawFindings: FlattenedReviewFinding[] = reviews.flatMap((rev) =>
    rev.findings.map((finding) => {
      const impactedDims = rev.dimensions
        .filter((d) => d.penalizedByFindingIds.includes(finding.findingId))
        .map((d) => d.dimension);
      const relatedEvidence = rev.dimensions
        .filter((d) => d.penalizedByFindingIds.includes(finding.findingId))
        .flatMap((d) => d.evidenceRefs);
      return { rev, finding, impactedDims, relatedEvidence };
    }),
  );
  const sortedFindings = sortReviewFindings(rawFindings);
  const overall = computeOverallEvalScore(detail.aggregatedDimensions);
  const takeaway = buildPlainTakeaway(detail, sortedFindings, pick);

  const uniqueNotes = [
    ...new Set(
      DIMENSION_ORDER.flatMap((d) => detail.aggregatedDimensions[d].notes).map((note) =>
        localizeDimNote(note, pick),
      ),
    ),
  ];

  const isUncontextualizedMcpBulk =
    evalRec.harness === 'mcp-client' &&
    !evalRec.modelId &&
    !detail.sessionContext?.taskSummary &&
    evalRec.diffFilesCount >= 20;

  const hasLegacyEnglishFindings =
    locale === 'zh-CN' &&
    sortedFindings.some(
      ({ finding }) =>
        !finding.title?.trim() &&
        !/[\u4e00-\u9fff]/.test(`${finding.trigger} ${finding.consequence}`),
    );

  const handleVerdict = async (
    reviewId: number,
    findingId: string,
    verdict: 'confirmed' | 'false_positive',
  ) => {
    const key = `verdict:${reviewId}:${findingId}`;
    setBusyKey(key);
    try {
      const prevScores = Object.fromEntries(
        DIMENSION_ORDER.map((d) => [d, detail.aggregatedDimensions[d].score]),
      ) as Record<EvalDimensionKey, number | null>;

      const res = await submitEvalFindingVerdictApi(sessionId, reviewId, findingId, verdict);
      onDetailUpdated(res.evalDetail);

      if (verdict === 'confirmed') {
        onNotice?.(pick('Marked judge finding as valid.', '已确认该评委意见有效。'));
      } else {
        const recovered = DIMENSION_ORDER.filter((d) => {
          const before = prevScores[d];
          const after = res.evalDetail.aggregatedDimensions[d].score;
          return typeof before === 'number' && typeof after === 'number' && after > before;
        });
        if (recovered.length > 0) {
          const changes = recovered
            .map((d) => {
              const before = prevScores[d];
              const after = res.evalDetail.aggregatedDimensions[d].score;
              return `${shortDimLabel(d, pick)} ${before}★ → ${after}★`;
            })
            .join('，');
          onNotice?.(
            pick(
              `Marked as false positive; score restored (${changes}).`,
              `已判为误报，评分已恢复（${changes}）。`,
            ),
          );
        } else {
          onNotice?.(
            pick(
              'Marked as false positive; current score is still constrained by other findings or verification rules.',
              '已判为误报，当前评分仍受其他问题或验证条件影响。',
            ),
          );
        }
      }
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleOutcome = async (outcome: HumanOutcome) => {
    setBusyKey(`outcome:${outcome}`);
    try {
      const nextDetail = await submitSessionOutcomeAndRefresh(sessionId, outcome, detail);
      onDetailUpdated(nextDetail);
      onOutcomeUpdated?.(outcome);
      setShowMoreOutcomes(false);
      onNotice?.(
        pick(
          `Updated acceptance status to "${humanOutcomeLabel(outcome, pick)}".`,
          `已将验收状态更新为「${humanOutcomeLabel(outcome, pick)}」。`,
        ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunEval = async () => {
    setBusyKey('run');
    try {
      const res = await runSessionEvalApi(sessionId, {
        runJudges: true,
        forceJudges: true,
        locale,
      });
      onDetailUpdated(res.evalDetail);
      onNotice?.(describeJudgeRunNotice(res.judgeRun, pick));
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleLocalize = async () => {
    setBusyKey('localize');
    try {
      const res = await localizeSessionEvalApi(sessionId, { locale, force: true });
      onDetailUpdated(res.evalDetail);
      onNotice?.(
        res.localized
          ? pick('Translated review into plain language.', '已将本场评审转为中文大白话。')
          : pick(
              'Unable to translate automatically (check Brain AI settings in System).',
              '暂无法自动转为中文（请检查系统设置中的大脑 AI 配置）。',
            ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleEscalateFinding = async (reviewId: number, findingId: string) => {
    const key = `escalate:${reviewId}:${findingId}`;
    setBusyKey(key);
    try {
      const res = await escalateEvalFindingApi(sessionId, {
        reviewId,
        findingId,
        locale,
      });
      if (res.evalDetail) {
        onDetailUpdated(res.evalDetail);
      }
      if (res.alreadyEscalated && res.item) {
        onNotice?.(
          pick(
            `Already linked to ${res.item.id}.`,
            `该问题已关联 ${res.item.id}，可在工作台查看进展。`,
          ),
        );
      } else if (res.item) {
        onNotice?.(
          res.dispatchedSessionId
            ? pick(
                `Created ${res.item.id} and launched an agent session to verify & fix.`,
                `已转为 ${res.item.id} 并调起会话核实与修复。`,
              )
            : pick(
                `Created ${res.item.id} in Workbench.`,
                `已转为 ${res.item.id} 加入工作台。`,
              ),
        );
      }
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className={`eval-session-detail${compact ? ' is-compact' : ''}`}>
      {/* 1. Plain-Language Takeaway + Context */}
      <div className="eval-takeaway-box">
        <div className="eval-takeaway-head">
          <div className="eval-takeaway-main">
            <span className={`eval-overall-badge mono is-${overall.tone}`}>
              {overall.avg !== null ? overall.label : pick('Unreviewed', '未评审')}
            </span>
            <p className="eval-takeaway-text">{takeaway.primaryText}</p>
          </div>

          <div className="eval-detail-controls">
            {localLaunchEnabled && canMarkOutcome ? (
              <div className="eval-outcome-group" role="group" aria-label={pick('Acceptance', '人工验收')}>
                <span className="muted">{pick('Acceptance', '验收')}</span>
                <button
                  type="button"
                  className={`eval-chip-btn${detail.humanOutcome === 'accepted' ? ' is-ok' : ''}`}
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleOutcome('accepted')}
                >
                  {pick('Pass', '通过')}
                </button>
                <button
                  type="button"
                  className={`eval-chip-btn${detail.humanOutcome === 'reworked' ? ' is-warn' : ''}`}
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleOutcome('reworked')}
                >
                  {pick('Rework', '返工')}
                </button>
                <button
                  type="button"
                  className="eval-chip-btn"
                  disabled={Boolean(busyKey)}
                  aria-expanded={showMoreOutcomes}
                  onClick={() => setShowMoreOutcomes((v) => !v)}
                >
                  {pick('More ▾', '更多 ▾')}
                </button>
                {showMoreOutcomes ? (
                  <div className="eval-outcome-more">
                    <button
                      type="button"
                      className={`eval-chip-btn${detail.humanOutcome === 'rolled_back' ? ' is-warn' : ''}`}
                      disabled={Boolean(busyKey)}
                      onClick={() => void handleOutcome('rolled_back')}
                    >
                      {pick('Rolled Back', '已回滚')}
                    </button>
                    <button
                      type="button"
                      className={`eval-chip-btn${detail.humanOutcome === 'abandoned' ? ' is-warn' : ''}`}
                      disabled={Boolean(busyKey)}
                      onClick={() => void handleOutcome('abandoned')}
                    >
                      {pick('Abandoned', '已放弃')}
                    </button>
                    {detail.humanOutcome !== 'pending' ? (
                      <button
                        type="button"
                        className="eval-chip-btn"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleOutcome('pending')}
                      >
                        {pick('Reset to Pending', '恢复待验收')}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : localLaunchEnabled && !canMarkOutcome ? (
              <span className="muted" style={{ fontSize: 12 }}>
                {pick('No acceptance record', '暂缺验收记录')}
              </span>
            ) : null}

            {localLaunchEnabled ? (
              <button
                type="button"
                className="btn btn-quiet"
                disabled={Boolean(busyKey)}
                title={pick(
                  'Runs configured judges in current language and uses daily eval token budget',
                  '调用评审模型按当前语言重新评估本次改动，会消耗评测 Token 额度',
                )}
                onClick={() => void handleRunEval()}
              >
                {busyKey === 'run'
                  ? pick('Reviewing…', '评审中…')
                  : reviews.length > 0
                    ? pick('Re-review', '重新评审')
                    : pick('Run Review', '发起评审')}
              </button>
            ) : null}
          </div>
        </div>

        {takeaway.judgeSummaries.length > 1 ? (
          <ul className="eval-takeaway-extra">
            {takeaway.judgeSummaries.slice(1).map((item) => (
              <li key={item.judgeModel}>
                <span className="eval-judge-pill mono">{item.judgeModel}</span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        ) : null}

        {detail.sessionContext?.taskSummary ? (
          <div className="eval-context-line muted">
            <span>{pick('Task', '本次任务')}：</span>
            <span>{detail.sessionContext.taskSummary}</span>
          </div>
        ) : null}

        {isUncontextualizedMcpBulk ? (
          <div className="eval-mcp-context-note">
            {pick(
              `Note: This record was passively captured via MCP (${evalRec.diffFilesCount} files) without a task description or local build/test log, so scores may be artificially low.`,
              `提示：本条为 MCP 自动捕获的较大改动（${evalRec.diffFilesCount} 个文件），缺少原始任务说明和本地验证记录，因此评分偏低、仅供参考。`,
            )}
          </div>
        ) : null}
      </div>

      {/* 2. Compact Single-Row Score Strip (replaces bulky 4-card grid) */}
      <div className="eval-score-strip" aria-label={pick('Dimension scores', '分项评分')}>
        <div className="eval-dim-pills">
          {DIMENSION_ORDER.map((dimKey) => {
            const agg = detail.aggregatedDimensions[dimKey];
            const isSelected = selectedDim === dimKey;
            const scoreLabel =
              agg.score !== null
                ? `${agg.score}★`
                : agg.status === 'na'
                  ? dimKey === 'reasoning' && evalRec.difficultyTier === 'L1'
                    ? pick('Skip', '免评')
                    : pick('N/S', '未评')
                  : '—';
            const toneClass =
              agg.score === 5 ? ' is-hi' : agg.score === 1 ? ' is-lo' : agg.score === null ? ' is-muted' : '';

            return (
              <button
                key={dimKey}
                type="button"
                className={`eval-dim-pill${toneClass}${isSelected ? ' is-selected' : ''}`}
                title={`${t(`eval.dim.${dimKey}`)} · ${pick('Click to view judge rationale', '点击查看评委理由')}`}
                aria-expanded={isSelected}
                onClick={() => setSelectedDim(isSelected ? null : dimKey)}
              >
                <span className="eval-dim-pill-name">{shortDimLabel(dimKey, pick)}</span>
                <span className="eval-dim-pill-score mono">{scoreLabel}</span>
              </button>
            );
          })}
        </div>

        <div className="eval-score-strip-meta">
          {uniqueNotes.map((note) => (
            <span key={note} className="eval-constraint-tag">
              {note}
            </span>
          ))}
          {reviews.length > 0 ? (
            <span className="muted eval-judges-inline">
              {pick('Judges', '评审模型')}：{judgeNames.join(' · ')}
              {reviews.every((r) => r.sameFamily)
                ? pick(' (same-family half weight)', '（同系列半权重）')
                : ''}
            </span>
          ) : null}
        </div>
      </div>

      {/* Expandable per-judge rationale when a dimension pill is clicked */}
      {selectedDim ? (
        <div className="eval-dim-drilldown">
          <div className="eval-dim-drilldown-head">
            <strong>
              {t(`eval.dim.${selectedDim}`)} ·{' '}
              {detail.aggregatedDimensions[selectedDim].score !== null
                ? pick(
                    `Composite ${detail.aggregatedDimensions[selectedDim].score}★`,
                    `综合 ${detail.aggregatedDimensions[selectedDim].score} 星`,
                  )
                : detail.aggregatedDimensions[selectedDim].status === 'na'
                  ? pick('Not Required', '本项无需评分')
                  : pick('Not Reviewed', '尚未评审')}
            </strong>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setSelectedDim(null)}
            >
              {pick('Hide', '收起')}
            </button>
          </div>
          {reviews.length === 0 ? (
            <p className="muted" style={{ margin: '6px 0 0', fontSize: 12.5 }}>
              {pick(
                'No judge has scored this session yet.',
                '本场尚未有评委打分，可点击上方「发起评审」。',
              )}
            </p>
          ) : (
            <ul className="eval-judge-rationale-list">
              {reviews.map((rev) => {
                const entry = rev.dimensions.find((d) => d.dimension === selectedDim);
                const eff = entry?.effectiveScore ?? entry?.baseAnchorScore ?? null;
                return (
                  <li key={`${rev.id}:${selectedDim}`} className="eval-judge-rationale-item">
                    <div className="eval-judge-rationale-top">
                      <span className="mono">{rev.judgeModel}</span>
                      <span
                        className={`mono eval-dim-stars${
                          eff === 5 ? ' is-hi' : eff === 1 ? ' is-lo' : ''
                        }`}
                      >
                        {eff !== null ? formatStars(eff) : pick('Omitted', '未评分')}
                      </span>
                      {entry &&
                      entry.baseAnchorScore !== null &&
                      eff !== null &&
                      eff !== entry.baseAnchorScore ? (
                        <span className="muted" style={{ fontSize: 11.5 }}>
                          {pick(
                            `(base ${entry.baseAnchorScore}★)`,
                            `（原评 ${entry.baseAnchorScore} 星）`,
                          )}
                        </span>
                      ) : null}
                    </div>
                    <p className="eval-judge-rationale-text">
                      {entry?.rationale?.trim() ||
                        pick('No detailed rationale recorded.', '未记录文字理由。')}
                    </p>
                    {entry && entry.evidenceRefs.length > 0 ? (
                      <div className="eval-evidence-chips">
                        {entry.evidenceRefs.map((ref, idx) => (
                          <code key={idx} className="mono eval-evidence-chip">
                            {ref.kind === 'file'
                              ? `${ref.ref}${ref.line ? `:${ref.line}` : ''}`
                              : `${ref.kind}: ${ref.ref}`}
                          </code>
                        ))}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      {/* 3. Review Findings (sorted by severity: Must Fix -> Should Fix -> Suggestion) */}
      {reviews.length > 0 ? (
        <div className="eval-findings-block">
          <div className="eval-findings-head">
            <h4>
              {pick('Issues Raised by Judges', '评委发现的问题')}
              <span className="mono muted" style={{ marginLeft: 6 }}>
                ({sortedFindings.length})
              </span>
            </h4>
            <div className="eval-findings-head-right">
              {localizing || busyKey === 'localize' ? (
                <span className="eval-localizing-pill">
                  {pick('Translating into plain language…', '正在自动转为中文大白话…')}
                </span>
              ) : hasLegacyEnglishFindings && localLaunchEnabled ? (
                <button
                  type="button"
                  className="eval-chip-btn"
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleLocalize()}
                >
                  转为中文大白话
                </button>
              ) : null}
              {sortedFindings.length > 0 && localLaunchEnabled ? (
                <span className="muted eval-findings-hint">
                  {pick(
                    'Promote real issues to Bug to auto-verify & fix; "False Positive" restores stars.',
                    '高危问题支持转 Bug 调起会话核实修复；点「瞎挑刺」自动恢复被扣星级',
                  )}
                </span>
              ) : null}
            </div>
          </div>
          {sortedFindings.length === 0 ? (
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12.5 }}>
              {pick(
                'No actionable issues were raised in this review.',
                '本场未发现需要处理的问题。',
              )}
            </p>
          ) : (
            <ul className="eval-findings-list">
              {sortedFindings.map(({ rev, finding, impactedDims, relatedEvidence }) => {
                const isConfirmed = finding.userVerdict === 'confirmed';
                const isFp = finding.userVerdict === 'false_positive';
                const explicitTitle = finding.title?.trim() || '';
                const locText = `${finding.filePath}:${finding.lineStart}${
                  finding.lineEnd && finding.lineEnd !== finding.lineStart
                    ? `–${finding.lineEnd}`
                    : ''
                }`;

                return (
                  <li
                    key={`${rev.id}:${finding.findingId}`}
                    className={`eval-finding-item eval-finding-compact${isFp ? ' is-dismissed' : ''}${
                      isConfirmed ? ' is-confirmed' : ''
                    }`}
                  >
                    <div className="eval-finding-top">
                      <span className={`wb-finding-sev wb-finding-${finding.severity}`}>
                        {severityLabel(finding.severity, pick)}
                      </span>
                      {explicitTitle ? (
                        <strong className="eval-finding-inline-title">{explicitTitle}</strong>
                      ) : null}
                      {isConfirmed ? (
                        <span className="eval-verdict-tag is-helped">
                          {pick('Confirmed', '你已确认')}
                        </span>
                      ) : isFp ? (
                        <span className="eval-verdict-tag is-false_trigger">
                          {pick('False Positive', '已判误报')}
                        </span>
                      ) : null}
                      <span className="eval-finding-meta-right muted">
                        {impactedDims.length > 0
                          ? `${pick('Affects', '影响')} ${impactedDims.map((d) => shortDimLabel(d, pick)).join('/')}`
                          : ''}
                        {impactedDims.length > 0 ? ' · ' : ''}
                        <span className="mono">{rev.judgeModel}</span>
                      </span>
                    </div>

                    <p className="eval-finding-consequence">
                      {explicitTitle
                        ? `${pick('Impact: ', '后果：')}${finding.consequence}`
                        : finding.consequence}
                    </p>

                    <div className="eval-finding-foot">
                      <details className="eval-inline-details eval-tech-details">
                        <summary>
                          {pick(
                            'Trigger & code location',
                            '查看触发条件与代码位置',
                          )}
                        </summary>
                        <div className="eval-finding-tech-panel">
                          <div className="eval-finding-tech-row">
                            <span className="eval-finding-tech-label">
                              {pick('Trigger', '触发条件')}
                            </span>
                            <span>{finding.trigger}</span>
                          </div>
                          <div className="eval-finding-tech-row">
                            <span className="eval-finding-tech-label">
                              {pick('Location', '代码位置')}
                            </span>
                            <code className="mono eval-finding-loc">{locText}</code>
                          </div>
                          {relatedEvidence.length > 0 ? (
                            <div className="eval-finding-tech-row">
                              <span className="eval-finding-tech-label">
                                {pick('Evidence', '关联证据')}
                              </span>
                              <div className="eval-evidence-chips">
                                {relatedEvidence.map((ref, idx) => (
                                  <code key={idx} className="mono eval-evidence-chip">
                                    {ref.kind === 'file'
                                      ? `${ref.ref}${ref.line ? `:${ref.line}` : ''}`
                                      : `${ref.kind}: ${ref.ref}`}
                                  </code>
                                ))}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      </details>

                      {localLaunchEnabled ? (
                        <div className="eval-finding-actions">
                          {finding.escalatedItemId ? (
                            <button
                              type="button"
                              className="eval-chip-btn is-escalated"
                              onClick={() =>
                                onNavigate?.(`/items/${encodeURIComponent(finding.escalatedItemId!)}`)
                              }
                            >
                              {pick(
                                `Linked ${finding.escalatedItemId} →`,
                                `已转 ${finding.escalatedItemId} →`,
                              )}
                            </button>
                          ) : !isFp && evalRec.projectKey ? (
                            <button
                              type="button"
                              className={`eval-chip-btn${
                                finding.severity === 'must_fix' ? ' is-escalate' : ''
                              }`}
                              disabled={Boolean(busyKey)}
                              title={pick(
                                'Create a real Bug item and launch an agent session to verify source code and fix if confirmed',
                                '转为真实 Bug 并调起会话先核实源码，确认无误后自动修复验证（绝不自动 push）',
                              )}
                              onClick={() =>
                                void handleEscalateFinding(rev.id, finding.findingId)
                              }
                            >
                              {busyKey === `escalate:${rev.id}:${finding.findingId}`
                                ? pick('Promoting…', '转单中…')
                                : pick('Turn into Bug', '转 Bug 修复')}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className={`eval-chip-btn${isConfirmed ? ' is-ok' : ''}`}
                            disabled={Boolean(busyKey)}
                            onClick={() => void handleVerdict(rev.id, finding.findingId, 'confirmed')}
                          >
                            ✓ {pick('Confirm Valid', '确认有效')}
                          </button>
                          <button
                            type="button"
                            className={`eval-chip-btn${isFp ? ' is-warn' : ''}`}
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              void handleVerdict(rev.id, finding.findingId, 'false_positive')
                            }
                          >
                            ✕ {pick('False Positive', '瞎挑刺')}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      {/* 4. Collapsible Memories & Change/Verification Details */}
      <div className="eval-secondary-row">
        {detail.memories.length > 0 ? (
          <details className="eval-inline-details">
            <summary>
              {pick(
                `Memories used in this session (${detail.memories.length})`,
                `查看本场使用的记忆（${detail.memories.length}）`,
              )}
            </summary>
            <ul className="eval-memory-list" style={{ marginTop: 6 }}>
              {detail.memories.map((m) => (
                <li key={m.id} className="eval-memory-row">
                  <span className={`eval-verdict-tag is-${m.verdict}`}>
                    {memoryVerdictLabel(m.verdict, pick)}
                  </span>
                  <code className="mono">
                    {m.assetKind}#{m.assetId}
                  </code>
                  <span className="muted">{m.evidence ?? m.mountMode}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        <details className="eval-inline-details">
          <summary>{pick('Session verification & change details', '查看验证与改动详情')}</summary>
          <div className="eval-l0-strip">
            <span>{verificationTierLabel(evalRec.verificationTier, pick)}</span>
            <span className="mono">
              {pick('Changes', '代码改动')} +{evalRec.linesAdded}/−{evalRec.linesRemoved}（
              {evalRec.diffFilesCount} {pick('files', '文件')}）
            </span>
            {evalRec.readsBeforeFirstEdit !== null ? (
              <span className="mono">
                {pick('Reads before first edit', '首次修改前阅读')}: {evalRec.readsBeforeFirstEdit}
              </span>
            ) : null}
            {evalRec.retryLoops !== null && evalRec.retryLoops > 0 ? (
              <span className="mono">
                {pick('Retry loops', '重试次数')}: {evalRec.retryLoops}
              </span>
            ) : null}
            <span>{describeSurvivalStatus(evalRec, pick)}</span>
          </div>
        </details>
      </div>
    </div>
  );
}
