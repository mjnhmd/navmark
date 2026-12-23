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
  type ExperienceResponse,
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
    return pick('Code checkup updated.', '本场体检结果已更新。');
  }
  switch (judgeRun.status) {
    case 'completed': {
      const models = judgeRun.judgeModels.join(', ');
      return models
        ? pick(`Checkup completed (${models}).`, `体检已完成（${models}）。`)
        : pick('Checkup completed.', '体检已完成。');
    }
    case 'partial':
      return pick(
        `Checkup partially completed (${judgeRun.succeeded} succeeded, ${judgeRun.failed + judgeRun.skipped} failed/skipped).`,
        `部分评审模型完成了体检（成功 ${judgeRun.succeeded} 位，失败或跳过 ${judgeRun.failed + judgeRun.skipped} 位）。`,
      );
    case 'disabled':
      return pick(
        'Auto checkup is disabled in System Settings; only baseline records were updated.',
        '自动体检已在系统设置中关闭，本次仅更新了基础检查记录。',
      );
    case 'no_judges':
      return pick(
        'No available judge configured; only baseline checks were kept.',
        '当前没有可用的评委配置，本次未执行体检（可在系统设置中添加评委）。',
      );
    case 'budget_exceeded':
      return pick(
        'Checkup skipped: daily evaluation token budget has been reached.',
        '体检未执行：今日评测 Token 额度已达上限。',
      );
    case 'failed':
      return pick(
        `Judge execution failed${judgeRun.reason ? ` (${judgeRun.reason})` : ''}; previous card was kept.`,
        `评审模型调用失败，未能产出新体检结果${judgeRun.reason ? `（${judgeRun.reason}）` : ''}。`,
      );
    case 'skipped':
    default:
      return pick(
        'Checkup was skipped for this session; baseline record is shown.',
        '本场未执行新的深度体检，当前展示已有记录。',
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

export interface CheckupVerdictBadge {
  tone: 'danger' | 'warn' | 'ok' | 'muted';
  label: string;
  sublabel?: string;
}

export function describeSessionCheckupVerdict(
  input: {
    reviewCount: number;
    activeFindingCount: number;
    mustFixCount: number;
    shouldFixCount: number;
    overallAvg: number | null;
  },
  pick: (en: string, zh: string) => string,
): CheckupVerdictBadge {
  if (input.reviewCount === 0) {
    return {
      tone: 'muted',
      label: pick('Not checked', '未体检'),
    };
  }
  if (input.mustFixCount > 0) {
    const others = Math.max(0, input.activeFindingCount - input.mustFixCount);
    return {
      tone: 'danger',
      label: pick(`${input.mustFixCount} Critical`, `高危隐患 · ${input.mustFixCount} 条`),
      ...(others > 0 ? { sublabel: pick(`+${others} more`, `+ ${others} 条建议`) } : {}),
    };
  }
  if (input.activeFindingCount > 0) {
    return {
      tone: 'warn',
      label: pick(`${input.activeFindingCount} Advisory`, `建议复核 · ${input.activeFindingCount} 条`),
    };
  }
  if (input.overallAvg !== null && input.overallAvg <= 2.0) {
    return {
      tone: 'warn',
      label: pick('Low score note', '有扣分说明'),
    };
  }
  return {
    tone: 'ok',
    label: pick('Passed', '体检通过'),
  };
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
          `Recorded ${evalRec.diffFilesCount} changed file(s) (+${evalRec.linesAdded}/−${evalRec.linesRemoved}). Click "Run Checkup" to inspect with cross-family judges.`,
          `已记录本次代码改动（${evalRec.diffFilesCount} 个文件，+${evalRec.linesAdded}/−${evalRec.linesRemoved} 行），暂未运行深度体检。`,
        ),
        judgeSummaries: [],
      };
    }
    return {
      primaryText: pick(
        'Session recorded; no deep code checkup has been run yet.',
        '本场为常规记录，暂未触发深度代码体检。',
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
        'Checkup passed — no actionable defects were found in this session.',
        '本次体检未发现需要修复的代码隐患。',
      ),
    );
  } else if (mustFixCount > 0) {
    parts.push(
      pick(
        `Detected ${activeFindings.length} issue(s), including ${mustFixCount} critical blocker(s).`,
        `共检出 ${activeFindings.length} 个隐患，其中 ${mustFixCount} 个为高危必须修复，建议优先处理第一条。`,
      ),
    );
  } else if (shouldFixCount > 0) {
    parts.push(
      pick(
        `Detected ${shouldFixCount} recommended fix(es) worth a quick look.`,
        `共检出 ${shouldFixCount} 个建议修复项，可按需交给 AI 核实处理。`,
      ),
    );
  } else {
    parts.push(
      pick(
        `Only ${activeFindings.length} minor suggestion(s) noted; no blocking defects found.`,
        `仅有 ${activeFindings.length} 条轻微建议，未发现阻塞性隐患。`,
      ),
    );
  }

  if (evalRec.reverted) {
    parts.push(pick('Code was later reverted on the main branch.', '改动后续在主分支被回滚。'));
  } else if (!hasTrustedVerify && evalRec.taskKind === 'coding') {
    parts.push(
      pick(
        'No build or test verification log was captured.',
        '未捕获到编译或测试验证记录。',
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
      return pick('Verified by trusted checks', '已通过编译/测试验证');
    case 'human':
      return pick('Confirmed by human review', '已人工确认');
    case 'stale':
      return pick('Edited after last verification', '验证后又有新改动');
    case 'unattested':
    case 'none':
    default:
      return pick('No build/test verification captured', '未捕获编译/测试验证');
  }
}

export function humanOutcomeLabel(
  outcome: HumanOutcome | null | undefined,
  pick: (en: string, zh: string) => string,
): string {
  switch (outcome) {
    case 'accepted':
      return pick('Direct Pass', '直接采用（通过）');
    case 'reworked':
      return pick('Reworked', '后来返工了');
    case 'rolled_back':
      return pick('Rolled Back', '已回滚');
    case 'abandoned':
      return pick('Abandoned', '已放弃');
    case 'pending':
    default:
      return pick('Auto-tracked', '系统自动判断中');
  }
}

function severityLabel(
  sev: EvalReviewFindingItem['severity'],
  pick: (en: string, zh: string) => string,
): string {
  if (sev === 'must_fix') return pick('Critical · Must Fix', '高危 · 必须修复');
  if (sev === 'should_fix') return pick('Recommended Fix', '建议修复');
  return pick('Minor Suggestion', '小建议');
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
      return pick('Pending', '待判定');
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
      `${verificationTierLabel(tierMatch[1], pick)}（解决项上限 3 星）`,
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
    return pick('Investigation only (no code retention metric)', '排查类会话，无代码保留统计');
  }
  if (evalRec.survivalMethod === 'unmerged_pending') {
    return pick('Waiting to merge into main branch', '等待合并到主分支');
  }
  if (evalRec.survivalCheckedAt) {
    return pick('Checked (no attributable 7d retention sample)', '已巡检（本次暂无可归因的 7 天代码样本）');
  }
  return pick('Observing (checked 7 days after merge)', '观察中（合并满 7 天后自动巡检）');
}

function isRawTranscriptExcerpt(text: string): boolean {
  const trimmed = text.trim();
  return /^The user:/i.test(trimmed) || trimmed.includes('[tool:');
}

export function semanticScoreLabel(
  score: 1 | 3 | 5 | null,
  status: 'scored' | 'na' | 'no_judge',
  dimKey: EvalDimensionKey,
  difficultyTier: string | null | undefined,
  pick: (en: string, zh: string) => string,
): string {
  if (score === 5) return pick('Strong', '卓越');
  if (score === 3) return pick('Solid', '合格');
  if (score === 1) return pick('Needs Work', '踩坑');
  if (status === 'na') {
    return dimKey === 'reasoning' && difficultyTier === 'L1'
      ? pick('Not Required', '无需评估')
      : pick('Unscored', '未评');
  }
  return pick('Unreviewed', '未评');
}

function resolveMemoryHumanTitle(
  m: SessionEvalDetail['memories'][number],
  experience: ExperienceResponse | null | undefined,
  pick: (en: string, zh: string) => string,
): string {
  const numId = Number(m.assetId);
  if (m.assetKind === 'rule' && Number.isInteger(numId) && experience) {
    const rule = [...(experience.rules ?? []), ...(experience.candidates ?? [])].find(
      (r) => r.id === numId,
    );
    if (rule?.title) return rule.title;
  }
  if (m.assetKind === 'root_cause' && Number.isInteger(numId) && experience) {
    const rc = (experience.rootCauses ?? []).find((r) => r.id === numId);
    if (rc?.mechanism) return rc.mechanism.slice(0, 72);
  }
  switch (m.assetKind) {
    case 'rule':
      return pick(`Project rule #${m.assetId}`, `项目规则 #${m.assetId}`);
    case 'topic':
      return pick(`Knowledge topic #${m.assetId}`, `项目知识 #${m.assetId}`);
    case 'doc_digest':
      return pick(`Doc digest #${m.assetId}`, `文档摘要 #${m.assetId}`);
    case 'root_cause':
      return pick(`Root cause #${m.assetId}`, `根因记录 #${m.assetId}`);
    case 'handoff':
      return pick(`Session handoff #${m.assetId.slice(0, 8)}`, `会话交接 #${m.assetId.slice(0, 8)}`);
  }
}

export interface SessionEvalCardProps {
  sessionId: string;
  detail: SessionEvalDetail;
  canMarkOutcome?: boolean;
  localLaunchEnabled: boolean;
  localizing?: boolean;
  needsLocalization?: boolean;
  experience?: ExperienceResponse | null;
  hideVerdictBadge?: boolean;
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
  needsLocalization = false,
  experience = null,
  hideVerdictBadge = false,
  onDetailUpdated,
  onOutcomeUpdated,
  onNavigate,
  onNotice,
}: SessionEvalCardProps) {
  const { locale, t, pick } = useI18n();
  const [selectedDim, setSelectedDim] = useState<EvalDimensionKey | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  const addBusy = (key: string) =>
    setBusyKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  const clearBusy = (key: string) =>
    setBusyKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  const isBusy = (key: string) => busyKeys.has(key);

  const evalRec = detail.eval;
  const reviews = detail.reviews;
  const judgeNames = [...new Set(reviews.map((r) => r.judgeModel))];
  const crossFamilyCount = reviews.filter((r) => !r.sameFamily).length;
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
  const activeFindings = sortedFindings.filter((e) => e.finding.userVerdict !== 'false_positive');
  const mustFixCount = activeFindings.filter((e) => e.finding.severity === 'must_fix').length;
  const shouldFixCount = activeFindings.filter((e) => e.finding.severity === 'should_fix').length;
  const overall = computeOverallEvalScore(detail.aggregatedDimensions);
  const verdictBadge = describeSessionCheckupVerdict(
    {
      reviewCount: reviews.length,
      activeFindingCount: activeFindings.length,
      mustFixCount,
      shouldFixCount,
      overallAvg: overall.avg,
    },
    pick,
  );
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
    (needsLocalization ||
      sortedFindings.some(
        ({ finding }) =>
          !finding.title?.trim() &&
          !/[\u4e00-\u9fff]/.test(`${finding.trigger} ${finding.consequence}`),
      ));

  const cleanTaskSummary =
    detail.sessionContext?.taskSummary && !isRawTranscriptExcerpt(detail.sessionContext.taskSummary)
      ? detail.sessionContext.taskSummary.trim()
      : null;

  // L0 behavioral metrics with explicit coverage transparency (#16): distinguish measured 0 vs uncaptured.
  const cov = evalRec.signalCoverage ?? {};
  const isMeasured = (key: string, val: number | boolean | null | undefined) =>
    val !== null && val !== undefined && cov[key] !== 'unavailable';
  const l0Signals: Array<{ label: string; value: string; warn?: boolean }> = [];
  if (isMeasured('readsBeforeFirstEdit', evalRec.readsBeforeFirstEdit)) {
    l0Signals.push({
      label: pick('Reads before edit', '先读后改'),
      value: String(evalRec.readsBeforeFirstEdit),
      warn: evalRec.readsBeforeFirstEdit === 0 && evalRec.diffFilesCount > 0,
    });
  }
  if (isMeasured('readCalls', evalRec.readCalls) || isMeasured('searchCalls', evalRec.searchCalls)) {
    const r = evalRec.readCalls ?? 0;
    const s = evalRec.searchCalls ?? 0;
    l0Signals.push({
      label: pick('Read / Search', '读/搜'),
      value: `${r}/${s}`,
    });
  }
  if (isMeasured('editCalls', evalRec.editCalls)) {
    const fails = evalRec.editFailures ?? 0;
    l0Signals.push({
      label: pick('Edits', '编辑'),
      value: fails > 0 ? `${evalRec.editCalls} (${fails} ${pick('fail', '失败')})` : String(evalRec.editCalls),
      warn: fails > 0,
    });
  }
  if (isMeasured('cmdCalls', evalRec.cmdCalls)) {
    const fails = evalRec.cmdFailures ?? 0;
    l0Signals.push({
      label: pick('Commands', '命令'),
      value: fails > 0 ? `${evalRec.cmdCalls} (${fails} ${pick('fail', '失败')})` : String(evalRec.cmdCalls),
      warn: fails > 0,
    });
  }
  if (isMeasured('humanTurns', evalRec.humanTurns)) {
    const corr = evalRec.correctionTurns ?? 0;
    const intr = evalRec.humanInterrupts ?? 0;
    l0Signals.push({
      label: pick('Turns', '对话轮次'),
      value:
        corr > 0 || intr > 0
          ? `${evalRec.humanTurns} (${pick(`${corr} corr / ${intr} intr`, `纠正 ${corr} / 中断 ${intr}`)})`
          : String(evalRec.humanTurns),
      warn: corr > 0 || intr > 0,
    });
  }
  if (isMeasured('retryLoops', evalRec.retryLoops) && (evalRec.retryLoops ?? 0) > 0) {
    l0Signals.push({
      label: pick('Retry loops', '重试循环'),
      value: String(evalRec.retryLoops),
      warn: true,
    });
  }
  if (evalRec.f2pObserved === true) {
    l0Signals.push({
      label: pick('Fail-to-Pass', '失败转通过'),
      value: pick('Observed', '已观察到'),
    });
  }
  const hasUncapturedSignals =
    Object.keys(cov).length === 0 ||
    Object.values(cov).some((s) => s === 'unavailable') ||
    evalRec.humanTurns === null;

  const handleVerdict = async (
    reviewId: number,
    findingId: string,
    verdict: 'confirmed' | 'false_positive',
    wasFalsePositive = false,
  ) => {
    const key = `verdict:${reviewId}:${findingId}`;
    addBusy(key);
    try {
      const prevScores = Object.fromEntries(
        DIMENSION_ORDER.map((d) => [d, detail.aggregatedDimensions[d].score]),
      ) as Record<EvalDimensionKey, number | null>;

      const res = await submitEvalFindingVerdictApi(sessionId, reviewId, findingId, verdict);
      onDetailUpdated(res.evalDetail);

      if (verdict === 'confirmed') {
        onNotice?.(
          wasFalsePositive
            ? pick('Restored this issue from false positive.', '已撤销误报标记，重新计入体检隐患。')
            : pick(
                'Confirmed as a valid catch — judge reliability updated.',
                '已确认「抓得准」，已计入评委可信度统计。',
              ),
        );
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
              return `${shortDimLabel(d, pick)} ${before}★ -> ${after}★`;
            })
            .join(', ');
          onNotice?.(
            pick(
              `Marked as false positive; model score restored (${changes}).`,
              `已标为误报并划掉，模型评分已恢复（${changes}）。`,
            ),
          );
        } else {
          onNotice?.(
            pick(
              'Marked as false positive and ignored.',
              '已标为误报并忽略。',
            ),
          );
        }
      }
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      clearBusy(key);
    }
  };

  const handleOutcome = async (outcome: HumanOutcome) => {
    const key = `outcome:${outcome}`;
    addBusy(key);
    try {
      const nextDetail = await submitSessionOutcomeAndRefresh(sessionId, outcome, detail);
      onDetailUpdated(nextDetail);
      onOutcomeUpdated?.(outcome);
      onNotice?.(
        pick(
          `Updated model-stat outcome to "${humanOutcomeLabel(outcome, pick)}".`,
          `已将模型统计结果更新为「${humanOutcomeLabel(outcome, pick)}」。`,
        ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      clearBusy(key);
    }
  };

  const handleRunEval = async () => {
    addBusy('run');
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
      clearBusy('run');
    }
  };

  const handleLocalize = async () => {
    addBusy('localize');
    try {
      const res = await localizeSessionEvalApi(sessionId, { locale, force: true });
      onDetailUpdated(res.evalDetail);
      onNotice?.(
        res.localized
          ? pick('Translated checkup into plain language.', '已将本场体检结果转为中文大白话。')
          : pick(
              'Unable to translate automatically (check Brain AI settings in System).',
              '暂无法自动转为中文（请检查系统设置中的大脑 AI 配置）。',
            ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      clearBusy('localize');
    }
  };

  const handleEscalateFinding = async (reviewId: number, findingId: string) => {
    const key = `escalate:${reviewId}:${findingId}`;
    addBusy(key);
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
            `该隐患已关联 ${res.item.id}，可在工作台查看修复进度。`,
          ),
        );
      } else if (res.item) {
        onNotice?.(
          res.dispatchedSessionId
            ? pick(
                `Created ${res.item.id} and launched an agent session to verify & fix.`,
                `已建单 ${res.item.id} 并调起 AI 会话核实源码与修复（不会自动 push）。`,
              )
            : pick(
                `Created ${res.item.id} in Workbench.`,
                `已建单 ${res.item.id} 加入工作台。`,
              ),
        );
      }
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      clearBusy(key);
    }
  };

  const overallTierWord =
    overall.avg === null
      ? null
      : overall.avg >= 4.2
        ? pick('Strong', '卓越')
        : overall.avg <= 2.0
          ? pick('Needs Work', '踩坑')
          : pick('Solid', '合格');

  return (
    <div className="eval-session-detail">
      {/* 1. Objective L0 Facts FIRST (zero hallucination, always visible by default #16) */}
      <div className="eval-facts-bar" aria-label={pick('Session objective facts', '本场客观事实')}>
        <div className="eval-facts-primary">
          <span className="eval-facts-kicker">{pick('What changed', '这场改了什么')}</span>
          <span className="eval-fact-pill mono">
            {evalRec.diffFilesCount} {pick('files', '文件')} · +{evalRec.linesAdded}/−{evalRec.linesRemoved}
          </span>
          <span
            className={`eval-fact-pill${
              evalRec.verificationTier === 'host_attested' ||
              evalRec.verificationTier === 'hook_attested' ||
              evalRec.verificationTier === 'human'
                ? ' is-ok'
                : evalRec.verificationTier === 'stale'
                  ? ' is-warn'
                  : ''
            }`}
          >
            {verificationTierLabel(evalRec.verificationTier, pick)}
          </span>
          <span className="eval-fact-pill">{difficultyGroupLabel(evalRec.difficultyTier, pick)}</span>
          <span className={`eval-fact-pill${evalRec.reverted ? ' is-danger' : ''}`}>
            {describeSurvivalStatus(evalRec, pick)}
          </span>
          {evalRec.preDirtyViolations > 0 ? (
            <span
              className="eval-fact-pill is-warn"
              title={pick(
                'Pre-existing user uncommitted files were excluded from the blind judge diff.',
                '会话开始前用户已存在的未提交文件已从盲审差异中排除，不计入 AI 产出。',
              )}
            >
              {pick(
                `${evalRec.preDirtyViolations} pre-dirty excluded`,
                `已排除 ${evalRec.preDirtyViolations} 个预存脏文件`,
              )}
            </span>
          ) : null}
          {evalRec.rewardHackFlags.length > 0 ? (
            <span className="eval-fact-pill is-danger">
              {pick(
                `Test-skip signal: ${evalRec.rewardHackFlags.join(', ')}`,
                `异常验收信号：${evalRec.rewardHackFlags.join('、')}`,
              )}
            </span>
          ) : null}
        </div>

        {l0Signals.length > 0 || hasUncapturedSignals ? (
          <div className="eval-facts-telemetry">
            {l0Signals.map((sig) => (
              <span
                key={sig.label}
                className={`eval-telemetry-chip mono${sig.warn ? ' is-warn' : ''}`}
              >
                {sig.label}: <strong>{sig.value}</strong>
              </span>
            ))}
            {hasUncapturedSignals ? (
              <span
                className="muted"
                style={{ fontSize: 11.5 }}
                title={pick(
                  'Uncaptured metrics are omitted rather than shown as 0.',
                  '未采集到的运行指标直接留空，不会误显示为 0。',
                )}
              >
                {l0Signals.length === 0
                  ? pick('Runtime telemetry not captured for this session', '本场未采集到工具/对话运行指标')
                  : pick('· Some runtime signals uncaptured', '· 部分运行指标未采集')}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 2. Plain-Language Checkup Takeaway + Controls */}
      <div className={`eval-takeaway-box is-tone-${verdictBadge.tone}`}>
        <div className="eval-takeaway-head">
          <div className="eval-takeaway-main">
            {!hideVerdictBadge ? (
              <span className={`eval-verdict-pill is-${verdictBadge.tone}`}>
                {verdictBadge.label}
              </span>
            ) : (
              <span className="eval-takeaway-kicker">{pick('Summary', '体检结论')}</span>
            )}
            <p className="eval-takeaway-text">{takeaway.primaryText}</p>
          </div>

          <div className="eval-detail-controls">
            {localizing || isBusy('localize') ? (
              <span className="eval-localizing-pill">
                {pick('Translating…', '正在转为中文…')}
              </span>
            ) : hasLegacyEnglishFindings && localLaunchEnabled ? (
              <button
                type="button"
                className="btn btn-quiet"
                disabled={isBusy('localize')}
                onClick={() => void handleLocalize()}
              >
                {pick('Translate to Chinese', '转为中文')}
              </button>
            ) : null}

            {localLaunchEnabled ? (
              <button
                type="button"
                className="btn btn-quiet"
                disabled={isBusy('run')}
                title={pick(
                  'Re-run cross-family checkup for this session',
                  '调用跨家族评审模型重新体检本次改动（消耗少量评测额度）',
                )}
                onClick={() => void handleRunEval()}
              >
                {isBusy('run')
                  ? pick('Checking…', '体检中…')
                  : reviews.length > 0
                    ? pick('Re-check', '重新体检')
                    : pick('Run Checkup', '立即体检')}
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

        {cleanTaskSummary ? (
          <div className="eval-context-line muted">
            <span>{pick('Task', '原始任务')}：</span>
            <span>{cleanTaskSummary}</span>
          </div>
        ) : null}

        {isUncontextualizedMcpBulk ? (
          <div className="eval-mcp-context-note">
            {pick(
              `Note: Passively captured via MCP (${evalRec.diffFilesCount} files) without task context or local build logs, so conclusions are for reference only.`,
              `提示：本条为 MCP 自动捕获的较大改动（${evalRec.diffFilesCount} 个文件），缺少原始任务说明和本地验证记录，因此评分偏低、仅供参考。`,
            )}
          </div>
        ) : null}
      </div>

      {/* 3. Primary Action Area: Detected Issues with 3 Side-by-Side Actions (#6) */}
      {reviews.length > 0 ? (
        <div className="eval-findings-block">
          <div className="eval-findings-head">
            <h4>
              {pick('Detected Issues', '检出的具体隐患')}
              <span className="mono muted" style={{ marginLeft: 6 }}>
                ({activeFindings.length}
                {sortedFindings.length > activeFindings.length
                  ? pick(
                      ` active / ${sortedFindings.length} total`,
                      ` 有效 · 已忽略 ${sortedFindings.length - activeFindings.length}`,
                    )
                  : ''}
                )
              </span>
            </h4>
            {activeFindings.length > 0 && localLaunchEnabled ? (
              <span className="muted eval-findings-hint">
                {pick(
                  'Mark "Valid Catch" or "False Positive" to calibrate judges, or dispatch AI to verify & fix (never pushes).',
                  '点「抓得准 / 这是误报」校准评委可信度；点「交给 AI 核实并修复」会先查源码再修（绝不 push）',
                )}
              </span>
            ) : null}
          </div>
          {sortedFindings.length === 0 ? (
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12.5 }}>
              {pick(
                'No actionable code issues were found in this checkup.',
                '本次体检未发现需要处理的代码隐患。',
              )}
            </p>
          ) : (
            <ul className="eval-findings-list">
              {sortedFindings.map(({ rev, finding, impactedDims, relatedEvidence }) => {
                const isFp = finding.userVerdict === 'false_positive';
                const isConfirmed = finding.userVerdict === 'confirmed';
                const verdictKey = `verdict:${rev.id}:${finding.findingId}`;
                const escalateKey = `escalate:${rev.id}:${finding.findingId}`;
                const explicitTitle = formatFindingHeadline(finding);
                const locText = `${finding.filePath}:${finding.lineStart}${
                  finding.lineEnd && finding.lineEnd !== finding.lineStart
                    ? `–${finding.lineEnd}`
                    : ''
                }`;

                return (
                  <li
                    key={`${rev.id}:${finding.findingId}`}
                    className={`eval-finding-item eval-finding-compact is-sev-${finding.severity}${
                      isFp ? ' is-dismissed' : ''
                    }${finding.escalatedItemId ? ' is-escalated-card' : ''}`}
                  >
                    <div className="eval-finding-top">
                      <span className={`wb-finding-sev wb-finding-${finding.severity}`}>
                        {severityLabel(finding.severity, pick)}
                      </span>
                      {explicitTitle ? (
                        <strong className="eval-finding-inline-title">{explicitTitle}</strong>
                      ) : null}
                      {finding.confidence ? (
                        <span className="badge mono" style={{ fontSize: 10.5 }}>
                          {finding.confidence === 'high'
                            ? pick('High conf', '高置信')
                            : finding.confidence === 'medium'
                              ? pick('Med conf', '中置信')
                              : pick('Low conf', '低置信')}
                        </span>
                      ) : null}
                      {isConfirmed ? (
                        <span className="eval-verdict-tag is-helped">
                          {pick('Valid Catch', '已确认抓得准')}
                        </span>
                      ) : isFp ? (
                        <span className="eval-verdict-tag is-false_trigger">
                          {pick('Dismissed', '已标误报')}
                        </span>
                      ) : null}
                      <span className="eval-finding-meta-right muted">
                        <span className="mono">{rev.judgeModel}</span>
                        {rev.sameFamily ? pick(' (same-family)', '（同系列）') : ''}
                        {impactedDims.length > 0
                          ? ` · ${pick('Affects', '影响')} ${impactedDims
                              .map((d) => shortDimLabel(d, pick))
                              .join('/')}`
                          : ''}
                      </span>
                    </div>

                    <p className="eval-finding-consequence">
                      {pick('Impact: ', '后果：')}
                      {finding.consequence}
                    </p>

                    <div className="eval-finding-foot">
                      <details className="eval-inline-details eval-tech-details">
                        <summary>
                          {pick('Trigger & code location', '查看触发条件与代码位置')}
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
                          {/* Action 1: Confirm Valid Catch (#6) */}
                          {!isFp ? (
                            <button
                              type="button"
                              className={`eval-action-confirm${isConfirmed ? ' is-confirmed' : ''}`}
                              disabled={isBusy(verdictKey) || isConfirmed}
                              title={pick(
                                'Confirm this issue is a valid catch to improve judge reliability stats',
                                '确认这条挑刺抓得准，计入评委人工认可率',
                              )}
                              onClick={() =>
                                void handleVerdict(rev.id, finding.findingId, 'confirmed', false)
                              }
                            >
                              {isConfirmed
                                ? pick('✓ Valid Catch', '✓ 抓得准')
                                : t('eval.finding.confirm')}
                            </button>
                          ) : null}

                          {/* Action 2: False Positive / Undo */}
                          {isFp ? (
                            <button
                              type="button"
                              className="eval-action-ghost"
                              disabled={isBusy(verdictKey)}
                              onClick={() =>
                                void handleVerdict(rev.id, finding.findingId, 'confirmed', true)
                              }
                            >
                              {pick('Undo dismiss', '撤销误报')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="eval-action-ghost"
                              disabled={isBusy(verdictKey)}
                              title={pick(
                                'Dismiss this issue as a false positive and restore any deducted model score',
                                '忽略这条意见并自动恢复被扣除的模型评分',
                              )}
                              onClick={() =>
                                void handleVerdict(rev.id, finding.findingId, 'false_positive', false)
                              }
                            >
                              {t('eval.finding.falsePositive')}
                            </button>
                          )}

                          {/* Action 3: Verify & Fix with AI (disabled + tooltip if no project checkout, never silently vanishes) */}
                          {finding.escalatedItemId ? (
                            <button
                              type="button"
                              className="eval-action-primary is-linked"
                              onClick={() =>
                                onNavigate?.(
                                  `/items/${encodeURIComponent(finding.escalatedItemId!)}`,
                                )
                              }
                            >
                              {pick(
                                `Track ${finding.escalatedItemId} →`,
                                `查看 ${finding.escalatedItemId} 进度 →`,
                              )}
                            </button>
                          ) : !isFp ? (
                            <button
                              type="button"
                              className={`eval-action-primary${
                                finding.severity === 'must_fix' ? ' is-critical' : ''
                              }`}
                              disabled={isBusy(escalateKey) || !evalRec.projectKey}
                              title={
                                !evalRec.projectKey
                                  ? pick(
                                      'Unavailable: this session is not linked to a registered local repository.',
                                      '暂不可用：该会话未关联本地已登记代码仓，无法创建并派发修复单。',
                                    )
                                  : pick(
                                      'Create a real Bug item and launch an isolated session to verify source code and fix (never auto-pushes)',
                                      '转为真实 Bug 并启动独立会话先核实源码，确认无误后自动修复验证（绝不自动 push）',
                                    )
                              }
                              onClick={() =>
                                void handleEscalateFinding(rev.id, finding.findingId)
                              }
                            >
                              {isBusy(escalateKey)
                                ? pick('Creating Bug…', '派单中…')
                                : pick('Verify & Fix with AI', '交给 AI 核实并修复')}
                            </button>
                          ) : null}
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

      {/* 4. Secondary Diagnostic Reference: Model Performance (3-tier semantic words + raw vs guardrail breakdown #5) */}
      <details className="eval-ref-fold" open={selectedDim !== null}>
        <summary className="eval-ref-fold-summary">
          <span>
            {pick('Model performance reference', '模型表现参考')}
            {overallTierWord ? ` · ${overallTierWord}` : ''}
          </span>
          <span className="muted" style={{ fontSize: 12 }}>
            {reviews.length > 0
              ? pick(
                  `${reviews.length} judge${reviews.length > 1 ? 's' : ''} (${crossFamilyCount} cross-family): ${judgeNames.join(' · ')}`,
                  `${reviews.length} 位评委（${crossFamilyCount} 位跨家族）：${judgeNames.join(' · ')}`,
                )
              : pick('Not yet reviewed by judges', '尚未由评委评分')}
          </span>
        </summary>

        <div className="eval-score-strip" aria-label={pick('Model score breakdown', '模型分项表现')}>
          <div className="eval-dim-pills">
            {DIMENSION_ORDER.map((dimKey) => {
              const agg = detail.aggregatedDimensions[dimKey];
              const isSelected = selectedDim === dimKey;
              const label = semanticScoreLabel(
                agg.score,
                agg.status,
                dimKey,
                evalRec.difficultyTier,
                pick,
              );
              const toneClass =
                agg.score === 5
                  ? ' is-hi'
                  : agg.score === 1
                    ? ' is-lo'
                    : agg.score === null
                      ? ' is-muted'
                      : '';

              return (
                <button
                  key={dimKey}
                  type="button"
                  className={`eval-dim-pill${toneClass}${isSelected ? ' is-selected' : ''}`}
                  title={`${t(`eval.dim.${dimKey}`)} · ${pick('Click to view judge rationale & guardrail breakdown', '点击查看评委依据与规则修正明细')}`}
                  aria-expanded={isSelected}
                  onClick={() => setSelectedDim(isSelected ? null : dimKey)}
                >
                  <span className="eval-dim-pill-name">{shortDimLabel(dimKey, pick)}</span>
                  <span className="eval-dim-pill-score">{label}</span>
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
            {reviews.length > 0 && reviews.every((r) => r.sameFamily) ? (
              <span className="eval-constraint-tag">
                {pick('Same-family self-check (half weight)', '仅同系列自评（半权重）')}
              </span>
            ) : null}
          </div>
        </div>

        {/* Expandable per-judge rationale + raw vs derived score adjustments */}
        {selectedDim ? (
          <div className="eval-dim-drilldown">
            <div className="eval-dim-drilldown-head">
              <strong>
                {t(`eval.dim.${selectedDim}`)} ·{' '}
                {semanticScoreLabel(
                  detail.aggregatedDimensions[selectedDim].score,
                  detail.aggregatedDimensions[selectedDim].status,
                  selectedDim,
                  evalRec.difficultyTier,
                  pick,
                )}
              </strong>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => setSelectedDim(null)}
              >
                {pick('Hide', '收起')}
              </button>
            </div>
            {detail.aggregatedDimensions[selectedDim].rawJudgeScore !== undefined &&
            detail.aggregatedDimensions[selectedDim].rawJudgeScore !== null &&
            detail.aggregatedDimensions[selectedDim].rawJudgeScore !==
              detail.aggregatedDimensions[selectedDim].score ? (
              <div className="eval-adjustment-box">
                <span className="muted">
                  {pick('Raw judge assessment:', '评委原始判断：')}{' '}
                  <strong>
                    {semanticScoreLabel(
                      detail.aggregatedDimensions[selectedDim].rawJudgeScore ?? null,
                      'scored',
                      selectedDim,
                      evalRec.difficultyTier,
                      pick,
                    )}
                  </strong>
                  {' -> '}
                  {pick('Derived after objective guardrails:', '叠加硬指标修正后：')}{' '}
                  <strong>
                    {semanticScoreLabel(
                      detail.aggregatedDimensions[selectedDim].score,
                      detail.aggregatedDimensions[selectedDim].status,
                      selectedDim,
                      evalRec.difficultyTier,
                      pick,
                    )}
                  </strong>
                </span>
                {(detail.aggregatedDimensions[selectedDim].adjustments ?? []).length > 0 ? (
                  <ul className="eval-adjustment-list">
                    {(detail.aggregatedDimensions[selectedDim].adjustments ?? []).map((adj, i) => (
                      <li key={i} className="muted">
                        {adj.label}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {reviews.length === 0 ? (
              <p className="muted" style={{ margin: '6px 0 0', fontSize: 12.5 }}>
                {pick(
                  'No judge has scored this session yet.',
                  '本场尚未运行深度体检，可点击上方「立即体检」。',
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
                        {rev.sameFamily ? (
                          <span className="badge">{pick('Same-family', '同系列')}</span>
                        ) : null}
                        <span
                          className={`eval-dim-stars${
                            eff === 5 ? ' is-hi' : eff === 1 ? ' is-lo' : ''
                          }`}
                        >
                          {eff !== null
                            ? semanticScoreLabel(eff, 'scored', selectedDim, evalRec.difficultyTier, pick)
                            : pick('Omitted', '未评')}
                        </span>
                        {entry &&
                        entry.baseAnchorScore !== null &&
                        eff !== null &&
                        eff !== entry.baseAnchorScore ? (
                          <span className="muted" style={{ fontSize: 11.5 }}>
                            {pick(
                              `(judge raw: ${semanticScoreLabel(entry.baseAnchorScore, 'scored', selectedDim, evalRec.difficultyTier, pick)})`,
                              `（评委原判：${semanticScoreLabel(entry.baseAnchorScore, 'scored', selectedDim, evalRec.difficultyTier, pick)}）`,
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
      </details>

      {/* 5. Memories Used (Human-readable titles + conclusions) & Optional Model-Stat Override */}
      <div className="eval-secondary-row">
        {detail.memories.length > 0 ? (
          <details className="eval-inline-details">
            <summary>
              {pick(
                `Memories used in this session (${detail.memories.length})`,
                `本场用到的记忆（${detail.memories.length}）`,
              )}
            </summary>
            <ul className="eval-memory-list" style={{ marginTop: 6 }}>
              {detail.memories.map((m) => {
                const isDriftedOnly = m.codeRefFresh === false && m.verdict === 'pending';
                const tagClass = isDriftedOnly ? 'is-false_trigger' : `is-${m.verdict}`;
                const tagText = isDriftedOnly
                  ? pick('Code refs changed · needs update', '引用代码已变化，需要更新')
                  : memoryVerdictLabel(m.verdict, pick);
                return (
                  <li key={m.id} className="eval-memory-row">
                    <span className={`eval-verdict-tag ${tagClass}`}>{tagText}</span>
                    <strong>{resolveMemoryHumanTitle(m, experience, pick)}</strong>
                    {m.evidence ? <span className="muted">{m.evidence}</span> : null}
                  </li>
                );
              })}
            </ul>
          </details>
        ) : null}

        {localLaunchEnabled && canMarkOutcome ? (
          <details className="eval-inline-details eval-outcome-override-fold">
            <summary>
              {pick(
                `Model-ranking outcome: ${humanOutcomeLabel(detail.humanOutcome, pick)} (optional override)`,
                `模型对比统计结果：${humanOutcomeLabel(detail.humanOutcome, pick)}（可选手动纠偏）`,
              )}
            </summary>
            <div className="eval-outcome-override-panel">
              <p className="muted" style={{ margin: '0 0 8px', fontSize: 12 }}>
                {pick(
                  'NavMark automatically tracks pass/rework from build checks, reverts, and 7-day code retention. Only override here if you want to correct model leaderboard stats.',
                  '系统会根据编译测试验证、后续是否回滚以及 7 天代码保留自动结算模型对比数据，平时无需手动填写；仅在需要纠偏模型统计时点选：',
                )}
              </p>
              <div className="eval-outcome-group" role="group" aria-label={pick('Override outcome', '手动纠偏统计结果')}>
                <button
                  type="button"
                  className={`eval-chip-btn${detail.humanOutcome === 'accepted' ? ' is-ok' : ''}`}
                  disabled={isBusy('outcome:accepted')}
                  onClick={() => void handleOutcome('accepted')}
                >
                  {pick('Direct Pass', '直接采用（通过）')}
                </button>
                <button
                  type="button"
                  className={`eval-chip-btn${detail.humanOutcome === 'reworked' ? ' is-warn' : ''}`}
                  disabled={isBusy('outcome:reworked')}
                  onClick={() => void handleOutcome('reworked')}
                >
                  {pick('Reworked Later', '后来返工了')}
                </button>
                <button
                  type="button"
                  className={`eval-chip-btn${detail.humanOutcome === 'rolled_back' ? ' is-warn' : ''}`}
                  disabled={isBusy('outcome:rolled_back')}
                  onClick={() => void handleOutcome('rolled_back')}
                >
                  {pick('Rolled Back', '已回滚')}
                </button>
                <button
                  type="button"
                  className={`eval-chip-btn${detail.humanOutcome === 'abandoned' ? ' is-warn' : ''}`}
                  disabled={isBusy('outcome:abandoned')}
                  onClick={() => void handleOutcome('abandoned')}
                >
                  {pick('Abandoned', '已放弃')}
                </button>
                {detail.humanOutcome !== 'pending' ? (
                  <button
                    type="button"
                    className="eval-chip-btn"
                    disabled={isBusy('outcome:pending')}
                    onClick={() => void handleOutcome('pending')}
                  >
                    {pick('Back to Auto', '恢复系统自动判断')}
                  </button>
                ) : null}
              </div>
            </div>
          </details>
        ) : null}
      </div>
    </div>
  );
}
