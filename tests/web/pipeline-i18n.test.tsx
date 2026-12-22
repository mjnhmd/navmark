import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { applyLocaleToDocument, I18nProvider } from '../../web/src/i18n.js';
import { ExecutionWaterfall } from '../../web/src/components/pipeline/ExecutionWaterfall.js';
import {
  buildEntityLineage,
  buildExecutionWaterfall,
  defaultQuickTags,
  type PipelineCardItem,
  type PipelineInboxEvent,
  type PipelineOverviewSnapshot,
} from '../../web/src/pipeline/pipelineData.js';
import type { ItemWorkbenchDetail } from '../../web/src/api.js';
import type {
  AgentSessionRecord,
  RuleEvaluation,
  SessionHarvest,
} from '../../src/shared/types.js';

const CJK = /[一-鿿]/;

/**
 * Every user-authored field below is deliberately ASCII so that any CJK reaching
 * the rendered output can only have come from the code's own literals.
 */
function makeItem(overrides: Partial<PipelineCardItem> = {}): PipelineCardItem {
  return {
    id: 'BUG-0001',
    kind: 'bug',
    status: 'developing',
    version: 3,
    priority: 1,
    title: 'Token refresh race',
    projectKey: 'github.com/acme/api',
    projectKeys: ['github.com/acme/api'],
    projectLabel: 'api',
    groupId: 'other',
    groupLabel: 'api',
    trackerKey: 'acme/api#42',
    blockedReason: null,
    isBlocked: false,
    latestProgress: null,
    nextStep: null,
    dirtyCount: 0,
    dirtyBranch: null,
    activeBranch: 'fix/token-refresh',
    workstreamId: null,
    workstreamTitle: null,
    triggeredRulesCount: 2,
    agentSession: null,
    harvestSummary: null,
    changedFileCount: 3,
    lastSummary: null,
    updatedAt: '2026-12-22T01:00:00.000Z',
    isActiveNow: true,
    ...overrides,
  };
}

function makeSessionBrief(): NonNullable<PipelineCardItem['agentSession']> {
  return {
    sessionId: 'sess-brief',
    title: 'brief session',
    status: 'completed',
    model: 'claude-opus-5-6',
    cwd: '/repo/api',
    worktreePath: null,
    branch: null,
    projectKey: 'github.com/acme/api',
    repoName: 'api',
    itemId: 'BUG-0001',
    changedFileCount: 1,
    lastAssistantSnippet: 'Done',
    updatedAt: '2026-12-22T00:40:00.000Z',
  };
}

function makeInboxEvent(): PipelineInboxEvent {
  return {
    id: 'evt-0001',
    sourcePlugin: 'github',
    channelType: 'issue',
    channelName: 'acme/api',
    sender: 'octocat',
    title: 'Token refresh race under load',
    kind: 'bug',
    handlingStatus: 'processed',
    handlingSource: 'auto',
    trackerKey: 'acme/api#42',
    trackerUrl: null,
    firstTsMs: 1_767_000_000_000,
    lastTsMs: 1_767_000_100_000,
    messageCount: 4,
    linkedItemId: 'BUG-0001',
    duplicateItemId: null,
    dispatchedSessionId: null,
    lastDispatchFailure: null,
    summary: 'Parallel refresh calls collide',
    updatedAt: '2026-12-22T00:50:00.000Z',
  };
}

function makeSession(role: 'main' | 'forensic' | 'review'): AgentSessionRecord {
  return {
    sessionId: `sess-${role}`,
    parentSessionId: null,
    sessionRole: role,
    runtimePlugin: 'claude-cli',
    origin: 'navmark_auto',
    projectKey: 'github.com/acme/api',
    cwd: '/repo/api',
    worktreePath: role === 'main' ? '/worktrees/api-fix' : null,
    branch: role === 'main' ? 'fix/token-refresh' : null,
    itemId: 'BUG-0001',
    inboxEventRef: null,
    title: `${role} session`,
    status: role === 'main' ? 'running' : 'completed',
    provider: 'anthropic',
    model: 'claude-opus-5-6',
    link: null,
    settled: role !== 'main',
    archiveBlocked: false,
    ephemeralReadonly: false,
    turnCount: 4,
    pendingRequestCount: 0,
    lastUserMessage: null,
    lastAssistantMessage: 'Coalesced the in-flight refresh promise',
    changedFiles: ['src/auth.ts'],
    preRunmark: null,
    runContextDir: null,
    harvestedUpdatedAt: null,
    externalCreatedAt: '2026-12-22T00:10:00.000Z',
    externalUpdatedAt: '2026-12-22T00:40:00.000Z',
    lastSyncedAt: '2026-12-22T00:41:00.000Z',
    metadata: {},
    createdAt: '2026-12-22T00:10:00.000Z',
    updatedAt: '2026-12-22T00:40:00.000Z',
  };
}

function makeHarvest(): SessionHarvest {
  return {
    sessionId: 'sess-main',
    itemId: 'BUG-0001',
    projectKey: 'github.com/acme/api',
    runContextDir: null,
    injectedTopicIds: [],
    forensicSessionId: 'sess-forensic',
    forensicBrief: {
      hypothesis: 'Refresh promise is not single-flight',
      keyEvidence: [],
      suspectFiles: ['src/auth.ts'],
      logSources: [],
    },
    reviewSessionId: 'sess-review',
    reviewVerdict: 'conditional',
    reviewFindings: [{ severity: 'must_fix', file: 'src/auth.ts', summary: 'Missing test' }],
    reworkCommitsCount: 2,
    commandsRan: [
      { cmd: 'npm test', matchedContract: 'test', corroborated: true, passed: true },
      { cmd: 'npm run check', matchedContract: 'check', corroborated: true, passed: false },
    ],
    detours: [],
    commitShas: ['aaa1111', 'bbb2222'],
    finalChangedFiles: ['src/auth.ts', 'src/auth.test.ts'],
    postRunmark: null,
    humanOutcome: 'pending',
    harvestSource: 'hook_events',
    distilledDigest: 'Single-flight refresh added',
    distilledAt: null,
    externalUpdatedAt: null,
    createdAt: '2026-12-22T00:30:00.000Z',
    updatedAt: '2026-12-22T00:45:00.000Z',
  };
}

function makeRuleEvaluation(id: number, verdict: RuleEvaluation['verdict']): RuleEvaluation {
  return {
    id,
    ruleId: id,
    ruleTitle: `Narrow cue ${id}`,
    sessionId: 'sess-main',
    itemId: 'BUG-0001',
    mountTier: id === 1 ? 'inline' : 'on_demand_read',
    cueScore: 0.9,
    actuallyRead: true,
    verdict,
    evidence: null,
    evaluatedAt: '2026-12-22T00:20:00.000Z',
    createdAt: '2026-12-22T00:20:00.000Z',
  };
}

function makeWorkbench(overrides: Partial<ItemWorkbenchDetail> = {}): ItemWorkbenchDetail {
  return {
    item: {
      id: 'BUG-0001',
      kind: 'bug',
      title: 'Token refresh race',
      description: 'desc',
      status: 'developing',
      version: 3,
      priority: 1,
      blockedReason: null,
      latestProgress: null,
      nextStep: null,
      acceptance: null,
      reproductionSteps: null,
      trackerType: 'github',
      trackerKey: 'acme/api#42',
      trackerUrl: null,
      projectKeys: ['github.com/acme/api'],
      updatedAt: '2026-12-22T01:00:00.000Z',
    },
    checkouts: [],
    defaultCwd: '/repo/api',
    defaultProjectKey: 'github.com/acme/api',
    activeBranch: 'fix/token-refresh',
    agentSessions: [makeSession('main'), makeSession('forensic'), makeSession('review')],
    activeSession: makeSession('main'),
    harvest: makeHarvest(),
    staleness: { status: 'stale', whyStale: 'Code changed after the harvest' },
    triggeredRules: [makeRuleEvaluation(1, 'helped'), makeRuleEvaluation(2, 'hurt')],
    verificationChecks: [],
    worktreePolicy: { maxPerRepo: 2, maxGlobal: 4, staleDays: 7, autoCleanCleanFinished: false },
    worktreeQuota: {
      activeManagedWorktrees: 1,
      maxGlobalWorktrees: 4,
      maxPerRepoWorktrees: 2,
      staleDirtyWorktrees: 0,
    },
    runtimeQuota: null,
    plainBrief: null,
    trackerBaseUrl: null,
    trackerLinks: [],
    linkedDocs: [],
    branches: [],
    detectedBranches: [],
    relatedItemsSummary: [],
    externalOrigins: [],
    ...overrides,
  } as ItemWorkbenchDetail;
}

function collectModelText(model: ReturnType<typeof buildExecutionWaterfall>): string {
  return [
    model.threadLabel,
    model.statusBadge,
    ...model.axisTicks,
    ...model.spans.flatMap((s) => [s.label, s.sublabel ?? '', s.durationLabel, s.note]),
  ].join('\n');
}

describe('pipeline execution waterfall is fully localized', () => {
  it('renders every span in English with zero CJK when locale is en', () => {
    applyLocaleToDocument('en');
    const model = buildExecutionWaterfall(
      makeItem({ blockedReason: 'Waiting on upstream', nextStep: 'Ping the platform team' }),
      makeWorkbench(),
      [],
      [makeInboxEvent()],
    );
    const text = collectModelText(model);
    expect(CJK.test(text), `unexpected CJK in en waterfall:\n${text}`).toBe(false);

    // Spot-check the semantic content survived translation.
    expect(text).toContain('External signal fetch & triage');
    expect(text).toContain('Narrow-cue mount · 2 rules');
    expect(text).toContain('Managed worktree sandbox');
    expect(text).toContain('Agent main session · claude-opus-5-6');
    expect(text).toContain('Sub-session forensics · claude-opus-5-6');
    expect(text).toContain('Measured verification commands (1/2)');
    expect(text).toContain('Adversarial review · Conditional pass');
    expect(text).toContain('Orthogonal blocked gate');
    expect(text).toContain('Human outcome: pending');
    // Real durations exist here, so the axis is measured time rather than stage names.
    expect(model.axisTicks[0]).toBe('0s');

    const noDurations = buildExecutionWaterfall(makeItem({ triggeredRulesCount: 0 }), null, [], []);
    expect(noDurations.axisTicks).toEqual(['Intake', 'Rules', 'Workspace', 'Execute', 'Close']);
  });

  it('renders the same spans in Chinese when locale is zh-CN', () => {
    applyLocaleToDocument('zh-CN');
    const model = buildExecutionWaterfall(
      makeItem({ blockedReason: 'Waiting on upstream', nextStep: 'Ping the platform team' }),
      makeWorkbench(),
      [],
      [makeInboxEvent()],
    );
    const text = collectModelText(model);
    expect(text).toContain('外部信号抓取与分诊');
    expect(text).toContain('窄触发挂载 2 条规则');
    expect(text).toContain('受控 Worktree 隔离环境');
    expect(text).toContain('Agent 主会话 · claude-opus-5-6');
    expect(text).toContain('子会话取证 · claude-opus-5-6');
    expect(text).toContain('实测验证命令 (1/2)');
    expect(text).toContain('三方对抗审查 · 有条件通过');
    expect(text).toContain('正交阻塞门控');
    expect(text).toContain('人工结果：待确认');

    const noDurations = buildExecutionWaterfall(makeItem({ triggeredRulesCount: 0 }), null, [], []);
    expect(noDurations.axisTicks).toEqual(['入队', '规则', '工作区', '执行', '收口']);
  });

  it('covers the empty / pending branches in English too', () => {
    applyLocaleToDocument('en');
    const bare = buildExecutionWaterfall(makeItem({ triggeredRulesCount: 0 }), null, [], []);
    const bareText = collectModelText(bare);
    expect(CJK.test(bareText), `unexpected CJK in en bare waterfall:\n${bareText}`).toBe(false);
    expect(bareText).toContain('Ticket intake · acme/api#42');
    expect(bareText).toContain('Working branch · fix/token-refresh');
    expect(bareText).toContain('Branch fix/token-refresh · workspace clean');
    expect(bareText).toContain('Agent execution session · not dispatched');
    expect(bareText).toContain('Harvest & adversarial review · pending');
    expect(bareText).toContain('no Agent session bound');

    const unbound = buildExecutionWaterfall(
      makeItem({ triggeredRulesCount: 0, activeBranch: null, dirtyCount: 0 }),
      null,
      [],
      [],
    );
    const unboundText = collectModelText(unbound);
    expect(CJK.test(unboundText), `unexpected CJK in en unbound waterfall:\n${unboundText}`).toBe(false);
    expect(unboundText).toContain('Working branch / worktree not bound');
    expect(unboundText).toContain('No local branch or managed worktree is linked yet.');

    const summaryOnly = buildExecutionWaterfall(
      makeItem({
        activeBranch: null,
        dirtyCount: 2,
        triggeredRulesCount: 0,
        harvestSummary: {
          sessionId: 'sess-main',
          reviewVerdict: null,
          changedFileCount: 4,
          commitShasCount: 1,
          mustFixOpenCount: 2,
          humanOutcome: 'reworked',
          whyStale: null,
        } as PipelineCardItem['harvestSummary'],
      }),
      null,
      [],
      [],
    );
    const summaryText = collectModelText(summaryOnly);
    expect(CJK.test(summaryText), `unexpected CJK in en summary waterfall:\n${summaryText}`).toBe(false);
    expect(summaryText).toContain('Local checkout workspace');
    expect(summaryText).toContain('Session harvest summary (awaiting verdict)');
    expect(summaryText).toContain('Human outcome: reworked');

    const projectRules = buildExecutionWaterfall(
      makeItem({ triggeredRulesCount: 5 }),
      makeWorkbench({ activeSession: null, agentSessions: [], harvest: null, triggeredRules: [] }),
      [],
      [],
    );
    const projectRulesText = collectModelText(projectRules);
    expect(CJK.test(projectRulesText), `unexpected CJK in en project-rule waterfall:\n${projectRulesText}`).toBe(false);
    expect(projectRulesText).toContain('Mounted 5 project pitfall rules');
    expect(projectRulesText).toContain('This run hit 5 narrow-cue pitfall rules (mounted per project).');

    // The 0-hit span only appears once the item has some execution evidence.
    const zeroHit = buildExecutionWaterfall(
      makeItem({ triggeredRulesCount: 0, agentSession: makeSessionBrief() }),
      makeWorkbench({ activeSession: null, agentSessions: [], harvest: null, triggeredRules: [] }),
      [],
      [],
    );
    const zeroHitText = collectModelText(zeroHit);
    expect(CJK.test(zeroHitText), `unexpected CJK in en zero-hit waterfall:\n${zeroHitText}`).toBe(false);
    expect(zeroHitText).toContain('Narrow-cue rule lookup · 0 hits');

    const checklist = buildExecutionWaterfall(
      makeItem({ triggeredRulesCount: 0, activeBranch: null }),
      makeWorkbench({
        harvest: null,
        activeSession: null,
        agentSessions: [],
        staleness: null,
        triggeredRules: [],
        verificationChecks: [
          { id: 1, checkName: 'unit', result: 'passed' },
          { id: 2, checkName: 'lint', result: 'failed' },
        ] as ItemWorkbenchDetail['verificationChecks'],
      }),
      [],
      [],
    );
    const checklistText = collectModelText(checklist);
    expect(CJK.test(checklistText), `unexpected CJK in en checklist waterfall:\n${checklistText}`).toBe(false);
    expect(checklistText).toContain('Verification checklist (1/2)');
    expect(checklistText).toContain('1/2 passed');
  });

  it('localizes <ExecutionWaterfall /> chrome and honors the locale on re-render', () => {
    const model = buildExecutionWaterfall(makeItem(), makeWorkbench(), [], [makeInboxEvent()]);

    applyLocaleToDocument('en');
    const htmlEn = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ExecutionWaterfall, { model, itemId: 'BUG-0001' })),
    );
    expect(CJK.test(htmlEn), `unexpected CJK in en waterfall markup:\n${htmlEn}`).toBe(false);
    expect(htmlEn).toContain('Execution waterfall');
    expect(htmlEn).toContain('BUG-0001 execution stage list');
    expect(htmlEn).toContain('RUNNING');

    // The rule-jump button only renders for the selected span, so pick the rules span explicitly.
    const rulesIdx = model.spans.findIndex((sp) => sp.meta.kind === 'rules');
    const rulesModel = { ...model, defaultSelectedIndex: rulesIdx };
    const rulesHtmlEn = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ExecutionWaterfall, { model: rulesModel, itemId: 'BUG-0001', onJumpRule: () => {} })),
    );
    expect(rulesHtmlEn).toContain('View RULE-1');

    applyLocaleToDocument('zh-CN');
    const htmlZh = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ExecutionWaterfall, { model, itemId: 'BUG-0001' })),
    );
    expect(htmlZh).toContain('执行瀑布流');
    expect(htmlZh).toContain('BUG-0001 执行阶段列表');
    expect(htmlZh).toContain('运行中');

    const rulesHtmlZh = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ExecutionWaterfall, { model: rulesModel, itemId: 'BUG-0001', onJumpRule: () => {} })),
    );
    expect(rulesHtmlZh).toContain('查看 RULE-1');

    applyLocaleToDocument('en');
  });

  it('localizes lineage chips and the quick-tag fallback', () => {
    const snapshot = {
      intake: { recentEvents: [makeInboxEvent()], pendingEvents: [], ignoredEvents: [] },
      processing: { allItems: [makeItem()] },
      archived: {
        recentReleased: [{ id: 'BUG-0009', title: 'Old fix', status: 'released' }],
      },
      evolution: { activeRules: [], retiredRules: [], candidateRules: [], recentSteps: [] },
      knowledge: { allTopics: [], featuredTopics: [] },
    } as unknown as PipelineOverviewSnapshot;

    applyLocaleToDocument('en');
    const chipsEn = buildEntityLineage(snapshot, { type: 'item', id: 'BUG-0001' }).chips;
    expect(chipsEn.map((c) => c.label)).toContain('Inbox acme/api#42');
    expect(defaultQuickTags()).toEqual([
      'Code not merged / not released',
      'Not a bug / just a question',
      'Routed to the wrong project',
      'Rule too broad / platitude',
    ]);

    applyLocaleToDocument('zh-CN');
    const chipsZh = buildEntityLineage(snapshot, { type: 'item', id: 'BUG-0001' }).chips;
    expect(chipsZh.map((c) => c.label)).toContain('收件箱 acme/api#42');
    expect(defaultQuickTags()[0]).toBe('代码尚未合并/发版');

    // Archived-item lineage chips must be localized too.
    const archivedZh = buildEntityLineage(
      {
        ...snapshot,
        processing: { allItems: [] },
        evolution: {
          activeRules: [{ id: 7, sourceBugs: ['BUG-0009'], status: 'active' }],
          retiredRules: [],
          candidateRules: [],
          recentSteps: [],
        },
      } as unknown as PipelineOverviewSnapshot,
      { type: 'rule', id: 7 },
    ).chips;
    expect(archivedZh.map((c) => c.label)).toContain('BUG-0009 (已上线)');

    applyLocaleToDocument('en');
    const archivedEn = buildEntityLineage(
      {
        ...snapshot,
        processing: { allItems: [] },
        evolution: {
          activeRules: [{ id: 7, sourceBugs: ['BUG-0009'], status: 'active' }],
          retiredRules: [],
          candidateRules: [],
          recentSteps: [],
        },
      } as unknown as PipelineOverviewSnapshot,
      { type: 'rule', id: 7 },
    ).chips;
    expect(archivedEn.map((c) => c.label)).toContain('BUG-0009 (released)');
  });
});
