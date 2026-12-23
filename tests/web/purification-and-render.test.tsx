import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { EvalMemoryPanel } from '../../web/src/components/EvalMemoryPanel.js';
import {
  EvalModelComparison,
  mergeConfiguredJudges,
} from '../../web/src/components/EvalModelComparison.js';
import {
  computePreservedPageLimit,
  createSummaryRequestGuard,
  resolveEvalDrilldownState,
} from '../../web/src/components/EvaluationPanel.js';
import { ItemExternalOrigins } from '../../web/src/components/ItemExternalOrigins.js';
import { ItemKeyHub } from '../../web/src/components/ItemKeyHub.js';
import { ItemPlainOverview } from '../../web/src/components/ItemPlainOverview.js';
import { LaunchButtons } from '../../web/src/components/LaunchButtons.js';
import { resolveDrawerCanMarkOutcome } from '../../web/src/components/ItemWorkbenchDrawer.js';
import {
  computeOverallEvalScore,
  describeJudgeRunNotice,
  formatFindingHeadline,
  formatModelDisplayName,
  formatSessionDisplayTitle,
  SessionEvalCard,
  sortReviewFindings,
  submitSessionOutcomeAndRefresh,
} from '../../web/src/components/SessionEvalCard.js';
import { formatBreadcrumb } from '../../web/src/route.js';
import {
  normalizeOriginImages,
  safeOriginImageUrl,
  stripInlineImageTags,
} from '../../web/src/components/OriginMedia.js';
import { extractPayloadMessages } from '../../web/src/pages/InboxPage.js';
import { applyLocaleToDocument, I18nProvider, useI18n } from '../../web/src/i18n.js';
import {
  buildTrackerTicketUrl,
  extractTrackerKeys,
  resolveItemTrackerChips,
} from '../../web/src/trackerLinks.js';

function collectTextFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'dist' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectTextFiles(full, out);
    } else if (/\.(ts|tsx|css|html|txt|json)$/i.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('web/ Workbench 2.0 purification, schema-driven components & bilingual rendering', () => {
  it('renders schema-driven <ItemPlainOverview /> and <ItemExternalOrigins /> in both en and zh-CN', () => {
    const sampleBrief = {
      itemId: 'BUG-042',
      situation: 'Concurrent token refresh requests collide under load.',
      symptom: 'Intermittent 401 responses on parallel API calls.',
      cause: 'Missing single-flight promise deduplication.',
      fix: 'Coalesced in-flight refresh promise and verified unit tests.',
      keyFacts: [
        {
          key: 'ticket',
          label: { en: 'Issue Key', 'zh-CN': '关联工单' },
          value: 'acme/api#42',
          url: 'https://github.com/acme/api/issues/42',
        },
      ],
      source: 'ai' as const,
      sourceDigest: 'sha-1',
      stale: false,
      model: 'gpt-4.1-mini',
      generatedAt: '2026-04-01T10:00:00.000Z',
    };

    const sampleThreads = [
      {
        providerId: 'github-issues',
        badgeLabel: { en: 'GitHub Issue', 'zh-CN': 'GitHub 工单' },
        title: 'acme/api#42 · Intermittent 401 during token rotation',
        sourceKind: 'live' as const,
        externalUrl: 'https://github.com/acme/api/issues/42',
        messages: [
          {
            sender: 'alice',
            tsMs: 1_743_500_000_000,
            markdownText: 'Reproduced under 16 concurrent workers.',
          },
        ],
      },
    ];

    function ProbeView() {
      const { t } = useI18n();
      return createElement(
        'div',
        null,
        createElement('h1', null, t('nav.workbench')),
        createElement(ItemPlainOverview, { kind: 'bug', brief: sampleBrief }),
        createElement(ItemExternalOrigins, { threads: sampleThreads }),
      );
    }

    applyLocaleToDocument('en');
    const htmlEn = renderToStaticMarkup(createElement(I18nProvider, null, createElement(ProbeView)));
    expect(htmlEn).toContain('Workbench');
    expect(htmlEn).toContain('Issue Key');
    expect(htmlEn).toContain('GitHub Issue');
    expect(htmlEn).toContain('Concurrent token refresh requests collide under load.');

    applyLocaleToDocument('zh-CN');
    const htmlZh = renderToStaticMarkup(createElement(I18nProvider, null, createElement(ProbeView)));
    expect(htmlZh).toContain('<h1>工作台</h1>');
    expect(htmlZh).toContain('一分钟看懂 Bug 简报');
    expect(htmlZh).toContain('关联工单');
    expect(htmlZh).toContain('GitHub 工单');

    // Reset global locale back to default en
    applyLocaleToDocument('en');
  });

  it('extracts proxy images for inbox messages, strips inline [img] tags when thumbnails render, and rejects unsafe image URLs', () => {
    expect(safeOriginImageUrl('/api/plugins/chat/assets/url/https%3A%2F%2Fcdn.example.org%2Fa.png')).toBe(
      '/api/plugins/chat/assets/url/https%3A%2F%2Fcdn.example.org%2Fa.png',
    );
    expect(safeOriginImageUrl('https://evil.example.org/tracker.png')).toBeNull();
    expect(safeOriginImageUrl('/api/plugins/chat/assets/../../etc/passwd')).toBeNull();
    expect(normalizeOriginImages([{ index: 0, url: 'javascript:alert(1)' }])).toEqual([]);

    const legacyEvent = {
      id: 'evt_img_1',
      sourcePlugin: 'chat',
      externalEventId: 'ext-1',
      channelId: 'ch-1',
      channelType: 'group_chat' as const,
      channelName: 'Engineering',
      sender: 'alice',
      title: 'Screenshot attached',
      kind: 'bug' as const,
      handlingStatus: 'pending' as const,
      handlingSource: null,
      handlingReason: null,
      trackerKey: null,
      trackerUrl: null,
      firstTsMs: 1_743_500_000_000,
      lastTsMs: 1_743_500_000_000,
      messageCount: 1,
      inputFingerprint: 'fp-1',
      linkedItemId: null,
      duplicateItemId: null,
      dispatchedSessionId: null,
      payload: {
        images: [
          {
            index: 0,
            url: '/api/plugins/chat/assets/url/https%3A%2F%2Fcdn.example.org%2Fshot1.jpg',
          },
        ],
        messages: [
          {
            sender: 'alice',
            ts_ms: 1_743_500_000_000,
            content: '[img]https://cdn.example.org/shot1.jpg[/img]\nCrash on cold start',
          },
        ],
      },
      createdAt: '2026-04-01T10:00:00.000Z',
      updatedAt: '2026-04-01T10:00:00.000Z',
    };

    const extracted = extractPayloadMessages(legacyEvent);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.images).toEqual([
      {
        index: 0,
        url: '/api/plugins/chat/assets/url/https%3A%2F%2Fcdn.example.org%2Fshot1.jpg',
      },
    ]);
    expect(stripInlineImageTags(extracted[0]!.text, true)).toBe('Crash on cold start');

    const htmlWithImgs = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ItemExternalOrigins, {
          threads: [
            {
              providerId: 'chat',
              badgeLabel: { en: 'Chat', 'zh-CN': '消息' },
              title: 'Engineering',
              sourceKind: 'live',
              messages: [
                {
                  sender: 'alice',
                  tsMs: 1_743_500_000_000,
                  markdownText: '[img]https://cdn.example.org/shot1.jpg[/img]\nCrash on cold start',
                  images: [
                    {
                      index: 0,
                      url: '/api/plugins/chat/assets/url/https%3A%2F%2Fcdn.example.org%2Fshot1.jpg',
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    );
    expect(htmlWithImgs).toContain('Crash on cold start');
    expect(htmlWithImgs).not.toContain('[img]');
    expect(htmlWithImgs).toContain('/api/plugins/chat/assets/url/https%3A%2F%2Fcdn.example.org%2Fshot1.jpg');
  });

  it('resolves vendor-neutral GitHub and generic issue tracker links without hardcoded corporate domains', () => {
    expect(extractTrackerKeys('Fixes acme/api#42 and LIN-204 (related to #99)')).toEqual([
      'acme/api#42',
      'LIN-204',
      '#99',
    ]);

    expect(buildTrackerTicketUrl('acme/api#42')).toBe('https://github.com/acme/api/issues/42');
    expect(
      buildTrackerTicketUrl('#99', { repoUrl: 'https://github.com/acme/web-client' }),
    ).toBe('https://github.com/acme/web-client/issues/99');
    expect(buildTrackerTicketUrl('LIN-204')).toBeNull();
    expect(
      buildTrackerTicketUrl('LIN-204', { trackerBaseUrl: 'https://tracker.example.org' }),
    ).toBe('https://tracker.example.org/browse/LIN-204');

    const chips = resolveItemTrackerChips({
      trackerType: 'github',
      trackerKey: '#15',
      repoUrl: 'https://github.com/acme/navmark',
    });
    expect(chips).toEqual([
      {
        key: '#15',
        trackerId: 'github',
        url: 'https://github.com/acme/navmark/issues/15',
      },
    ]);
  });

  it('contains zero hardcoded private paths, corporate domains, or raw secrets across web/ and preserves CC BY 4.0 planet attribution', () => {
    const repoRoot = resolve(import.meta.dirname, '..', '..');
    const webDir = join(repoRoot, 'web');
    const files = collectTextFiles(webDir);
    expect(files.length).toBeGreaterThan(50);

    const pattern = new RegExp(
      [
        '/Users/[A-Za-z0-9._-]+',
        '/home/[A-Za-z0-9._-]+',
        'https?://[a-z0-9.-]*\\.(?:corp|inner|internal)\\.[a-z0-9.-]+',
        'ghp_[A-Za-z0-9]{20,}',
        'BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY',
      ].join('|'),
      'i',
    );

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      const match = pattern.exec(content);
      if (match) {
        violations.push(`${file}: matched "${match[0]}"`);
      }
    }
    expect(violations).toEqual([]);

    const noticeText = readFileSync(join(webDir, 'public', 'planets', 'NOTICE.txt'), 'utf8');
    expect(noticeText).toContain('Solar System Scope');
    expect(noticeText).toContain('CC BY 4.0');
  });

  it('renders plain-language Model Evaluation components without internal jargon and shows avgScoreDelta, hard breakdown & warming progress', () => {
    applyLocaleToDocument('zh-CN');
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          'div',
          null,
          createElement(EvalModelComparison, {
            windowDays: 30,
            configuredJudges: [
              { id: 'j1', kind: 'openai-compatible', model: 'gpt-6.1-terra-ga', family: 'openai' },
              { id: 'j2', kind: 'openai-compatible', model: 'deepseek-v4-flash', family: 'deepseek' },
            ],
            leaderboard: {
              windowDays: 30,
              totalEvaluatedSessions: 40,
              routineBoard: [
                {
                  modelId: 'gemini-4-neon',
                  modelFamily: 'google',
                  confirmedCount: 0,
                  firstPassCount: 0,
                  firstPassRate: null,
                  pendingCount: 30,
                  survivalRate7d: null,
                  survivalSamples: 0,
                  avgScoreDelta: 0,
                  scoreSamples: 4,
                },
              ],
              hardBoard: [
                {
                  modelId: 'gpt-6.1-terra',
                  modelFamily: 'openai',
                  totalCount: 2,
                  passedCount: 0,
                  awaitingVerificationCount: 2,
                  failedCount: 0,
                  passRate: 0,
                  survivalRate7d: null,
                  survivalSamples: 0,
                  rescueWins: 0,
                  avgScoreDelta: 0.42,
                  scoreSamples: 2,
                },
              ],
              judgeBoard: [
                {
                  judgeModel: 'claude-sonnet-5-5',
                  judgeFamily: 'anthropic',
                  reviewsCount: 3,
                  validFindingsCount: 2,
                  confirmedCount: 1,
                  falsePositiveCount: 0,
                  filteredNoTripleCount: 4,
                  fnPenalizedCount: 0,
                },
              ],
              memoryContrast: [],
              memoryGovernance: { topHelpful: [], staleMisleading: [], noisyFalseTrigger: [] },
            },
            onDrilldown: () => {},
            onOpenSettings: () => {},
          }),
          createElement(EvalMemoryPanel, {
            experience: null,
            localLaunchEnabled: true,
            leaderboard: {
              windowDays: 30,
              totalEvaluatedSessions: 10,
              routineBoard: [],
              hardBoard: [],
              judgeBoard: [],
              memoryContrast: [
                {
                  projectKey: 'github.com/acme/demo',
                  difficultyTier: 'L1',
                  touchedCount: 3,
                  untouchedCount: 1,
                  significant: false,
                  medianReadsBeforeEditTouched: null,
                  medianReadsBeforeEditUntouched: 2,
                  readsBeforeEditDelta: null,
                  avgCorrectionTurnsTouched: null,
                  avgCorrectionTurnsUntouched: null,
                  reworkRateTouched: null,
                  reworkRateUntouched: null,
                  reworkRateDelta: null,
                  survival7dTouched: null,
                  survival7dUntouched: null,
                  survival7dDelta: null,
                },
              ],
              memoryGovernance: {
                topHelpful: [],
                staleMisleading: [
                  {
                    assetKind: 'topic',
                    assetId: '34',
                    projectKey: 'github.com/acme/demo',
                    title: 'video-fallback-fix',
                    helpedCount: 0,
                    ignoredValidCount: 0,
                    misleadingStaleCount: 1,
                    falseTriggerCount: 0,
                    avgSurvival7d: null,
                    codeRefFresh: false,
                  },
                ],
                noisyFalseTrigger: [],
              },
            },
            onRetireRule: async () => {},
            onNavigateSettings: () => {},
            onDrilldown: () => {},
          }),
          createElement(SessionEvalCard, {
            sessionId: 'sess-ui-1',
            localLaunchEnabled: true,
            canMarkOutcome: true,
            onDetailUpdated: () => {},
            detail: {
              humanOutcome: 'pending',
              memories: [],
              reviews: [
                {
                  id: 1,
                  evalId: 1,
                  sessionId: 'sess-ui-1',
                  judgeId: 'j1',
                  judgeRuntime: 'api:openai-compatible',
                  judgeModel: 'gpt-6.1-terra-2026-10-26',
                  judgeFamily: 'openai',
                  sameFamily: false,
                  panelSize: 1,
                  snapshotMode: 'diff_only_snapshot',
                  blindPacketDigest: 'dig',
                  proposedDifficulty: 'L3',
                  dimensions: [
                    { dimension: 'understanding', baseAnchorScore: 5, effectiveScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: '准确理解需求' },
                    { dimension: 'tool_use', baseAnchorScore: 5, effectiveScore: 5, penalizedByFindingIds: [], confidence: 'high', evidenceRefs: [], rationale: '先读后改' },
                    { dimension: 'reasoning', baseAnchorScore: 3, effectiveScore: 3, penalizedByFindingIds: ['F1'], confidence: 'high', evidenceRefs: [], rationale: '边界漏判' },
                    { dimension: 'problem_solving', baseAnchorScore: 3, effectiveScore: 3, penalizedByFindingIds: ['F1'], confidence: 'high', evidenceRefs: [], rationale: '需补修复' },
                  ],
                  findings: [
                    {
                      findingId: 'F1',
                      severity: 'should_fix',
                      filePath: 'src/app.ts',
                      lineStart: 42,
                      trigger: '空数组输入时越界访问',
                      consequence: '导致运行时抛出 TypeError',
                    },
                  ],
                  filteredNoTripleCount: 0,
                  fnPenalized: false,
                  createdAt: '2026-12-21T10:00:00Z',
                  updatedAt: '2026-12-21T10:00:00Z',
                },
              ],
              aggregatedDimensions: {
                understanding: { score: 5, status: 'scored', panelSize: 1, sameFamilyOnly: false, notes: [] },
                tool_use: { score: 5, status: 'scored', panelSize: 1, sameFamilyOnly: false, notes: [] },
                reasoning: { score: 3, status: 'scored', panelSize: 1, sameFamilyOnly: false, notes: [] },
                problem_solving: { score: 3, status: 'scored', panelSize: 1, sameFamilyOnly: false, notes: [] },
              },
              eval: {
                id: 1,
                sessionId: 'sess-ui-1',
                evalEpoch: 'ep-1',
                itemId: null,
                projectKey: 'github.com/acme/demo',
                harness: 'codex-cli',
                modelId: 'claude-opus-5-5',
                modelFamily: 'anthropic',
                effort: null,
                reasoningVisibility: 'unknown',
                taskKind: 'coding',
                endReason: 'idle_lease',
                difficultyTier: 'L3',
                difficultyBasis: {},
                humanTurns: 1,
                humanInterrupts: 0,
                correctionTurns: 0,
                readCalls: 3,
                searchCalls: 1,
                editCalls: 2,
                editFailures: 0,
                cmdCalls: 1,
                cmdFailures: 0,
                retryLoops: 0,
                readsBeforeFirstEdit: 3,
                verificationTier: 'none',
                f2pObserved: null,
                staleAfterPass: false,
                diffFilesCount: 1,
                linesAdded: 12,
                linesRemoved: 3,
                preDirtyViolations: 0,
                unattributableFiles: 0,
                rewardHackFlags: [],
                rescuePrevSessionId: null,
                signalCoverage: {},
                postHeadSha: null,
                postCodeFingerprint: null,
                commitCount: 0,
                uncommittedDirtyCount: 0,
                frozenDiffText: '',
                snapshotMode: 'diff_only_snapshot',
                patchIds: [],
                lineFingerprints: {},
                linesAttributed: 12,
                survivalRate7d: null,
                survivalRate14d: null,
                survivalMethod: null,
                reverted: false,
                followupFixCommits: 0,
                survivalCheckedAt: null,
                evaluatedAt: '2026-12-21T10:00:00Z',
              },
            },
          }),
        ),
      ),
    );
    expect(html).toContain('0.00 星');
    // hardBoard row has scoreSamples=2 (< 3) and 0 settled sessions -> shows 样本不足 & 还在等结果
    expect(html).toContain('样本不足');
    expect(html).toContain('还在等结果');
    expect(html).toContain('2 场待验证');
    expect(html).toContain('还差 2 场');
    expect(html).toContain('这场改了什么');
    expect(html).toContain('抓得准');
    expect(html).toContain('交给 AI 核实并修复');
    expect(html).toContain('这是误报');
    expect(html).not.toContain('去验收 →');
    expect(html).not.toContain('findings_json');
    expect(html).not.toContain('静滤');
    expect(html).not.toContain('N&lt;5');
    applyLocaleToDocument('en');
  });

  it('regression: judge merge keeps unreviewed same-family models, hard breakdown shows abandoned/not-met, drilldown resets project, and outcome refreshes detail', async () => {
    // I9: same-family unreviewed model must NOT be hidden; judge_id & -ga aliases still merge cleanly
    const merged = mergeConfiguredJudges(
      [
        {
          judgeModel: 'family-large',
          judgeFamily: 'google',
          judgeIds: ['j-google-large'],
          reviewsCount: 4,
          validFindingsCount: 2,
          confirmedCount: 1,
          falsePositiveCount: 0,
          filteredNoTripleCount: 0,
          fnPenalizedCount: 0,
        },
        {
          judgeModel: 'deepseek-v4.1-flash-1214',
          judgeFamily: 'deepseek',
          judgeIds: ['j-ds'],
          reviewsCount: 2,
          validFindingsCount: 0,
          confirmedCount: 0,
          falsePositiveCount: 0,
          filteredNoTripleCount: 0,
          fnPenalizedCount: 0,
        },
        {
          judgeModel: 'gpt-6.1-terra-2026-10-26',
          judgeFamily: 'openai',
          judgeIds: ['j-gpt'],
          reviewsCount: 3,
          validFindingsCount: 1,
          confirmedCount: 1,
          falsePositiveCount: 0,
          filteredNoTripleCount: 0,
          fnPenalizedCount: 0,
        },
      ],
      [
        { id: 'j-google-large', kind: 'openai-compatible', model: 'family-large', family: 'google' },
        { id: 'j-google-flash', kind: 'openai-compatible', model: 'family-flash', family: 'google' },
        { id: 'j-ds', kind: 'openai-compatible', model: 'deepseek-v4-flash', family: 'deepseek' },
        { id: 'j-gpt', kind: 'openai-compatible', model: 'gpt-6.1-terra-ga', family: 'openai' },
      ],
    );
    expect(merged.map((m) => m.judgeModel)).toEqual([
      'family-large',
      'deepseek-v4.1-flash-1214',
      'gpt-6.1-terra-2026-10-26',
      'family-flash',
    ]);
    expect(merged.find((m) => m.judgeModel === 'family-flash')?.configuredOnly).toBe(true);

    // I7 + I9 rendering check
    applyLocaleToDocument('zh-CN');
    const compHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(EvalModelComparison, {
          windowDays: 30,
          configuredJudges: [
            { id: 'j-google-large', kind: 'openai-compatible', model: 'family-large', family: 'google' },
            { id: 'j-google-flash', kind: 'openai-compatible', model: 'family-flash', family: 'google' },
          ],
          leaderboard: {
            windowDays: 30,
            totalEvaluatedSessions: 5,
            routineBoard: [],
            hardBoard: [
              {
                modelId: 'gpt-6.1-terra',
                modelFamily: 'openai',
                totalCount: 3,
                passedCount: 1,
                awaitingVerificationCount: 0,
                failedCount: 1,
                abandonedCount: 1,
                passRate: 0.3333,
                survivalRate7d: null,
                survivalSamples: 0,
                rescueWins: 0,
                avgScoreDelta: null,
              },
            ],
            judgeBoard: [
              {
                judgeModel: 'family-large',
                judgeFamily: 'google',
                judgeIds: ['j-google-large'],
                reviewsCount: 2,
                validFindingsCount: 1,
                confirmedCount: 0,
                falsePositiveCount: 0,
                filteredNoTripleCount: 0,
                fnPenalizedCount: 0,
              },
            ],
            memoryContrast: [],
            memoryGovernance: { topHelpful: [], staleMisleading: [], noisyFalseTrigger: [] },
          },
          onDrilldown: () => {},
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(compHtml).toContain('family-flash');
    expect(compHtml).toContain('0 场（轮转待命）');
    expect(compHtml).toContain('1 场未达标');
    expect(compHtml).toContain('1 场已放弃');
    expect(compHtml).not.toContain('返工/回滚');

    // I8: drilldown state sets projectKey + difficultyTier for memory buckets, and clears stale projectKey for global leaderboards
    const memDrill = resolveEvalDrilldownState({
      filter: 'all',
      projectKey: 'github.com/acme/repo-a',
      difficultyTier: 'L3',
    });
    expect(memDrill.projectFilter).toBe('github.com/acme/repo-a');
    expect(memDrill.difficultyTierFilter).toBe('L3');
    expect(memDrill.difficultyGroup).toBe('hard');

    const judgeDrill = resolveEvalDrilldownState({
      filter: 'pending_findings',
      judgeModel: 'judge-A',
      crossFamilyOnly: true,
    });
    expect(judgeDrill.projectFilter).toBe('');
    expect(judgeDrill.difficultyTierFilter).toBe('');
    expect(judgeDrill.judgeCrossFamilyOnly).toBe(true);

    // I4 + I5: preserved page limit & stale request sequence guard
    expect(computePreservedPageLimit(20, 10)).toBe(20);
    expect(computePreservedPageLimit(4, 10)).toBe(10);
    expect(computePreservedPageLimit(140, 10)).toBe(100);
    const guard = createSummaryRequestGuard();
    const r1 = guard.next();
    const r2 = guard.next();
    expect(guard.isCurrent(r1)).toBe(false);
    expect(guard.isCurrent(r2)).toBe(true);

    // I6: drawer canMarkOutcome strictly requires matching session harvest or explicit API flag
    expect(resolveDrawerCanMarkOutcome(null, 'sess-2', 'sess-1')).toBe(false);
    expect(resolveDrawerCanMarkOutcome(null, 'sess-1', 'sess-1')).toBe(true);
    expect(resolveDrawerCanMarkOutcome({ canMarkOutcome: false }, 'sess-1', 'sess-1')).toBe(false);
    expect(resolveDrawerCanMarkOutcome({ canMarkOutcome: true }, 'sess-2', 'sess-1')).toBe(true);

    // I3: outcome update refetches full detail so revoked memory verdicts replace stale 'helped'
    const baseDetail = {
      humanOutcome: 'pending' as const,
      memories: [
        {
          id: 1,
          evalId: 1,
          sessionId: 'sess-rework',
          projectKey: 'github.com/acme/demo',
          assetKind: 'rule' as const,
          assetId: '10',
          mountMode: 'inline' as const,
          codeRefFresh: true,
          scopeOverlapped: true,
          modelComplied: true,
          verdict: 'helped' as const,
          evalSource: 'blind_judge' as const,
          evidence: 'followed',
          evaluatedAt: '2026-12-21T10:00:00Z',
        },
      ],
      reviews: [],
      aggregatedDimensions: {
        understanding: { score: null, status: 'no_judge' as const, panelSize: 0, sameFamilyOnly: false, notes: [] },
        tool_use: { score: null, status: 'no_judge' as const, panelSize: 0, sameFamilyOnly: false, notes: [] },
        reasoning: { score: 5 as const, status: 'scored' as const, panelSize: 1, sameFamilyOnly: false, notes: [] },
        problem_solving: { score: null, status: 'no_judge' as const, panelSize: 0, sameFamilyOnly: false, notes: [] },
      },
      eval: { id: 1, sessionId: 'sess-rework' } as never,
    };
    const refreshedDetail = {
      ...baseDetail,
      humanOutcome: 'reworked' as const,
      memories: [{ ...baseDetail.memories[0]!, verdict: 'confounded' as const }],
      aggregatedDimensions: {
        ...baseDetail.aggregatedDimensions,
        reasoning: { score: 3 as const, status: 'scored' as const, panelSize: 1, sameFamilyOnly: false, notes: [] },
      },
    };
    let fetchedAfterOutcome = false;
    const updatedDetail = await submitSessionOutcomeAndRefresh('sess-rework', 'reworked', baseDetail, {
      updateOutcome: async () => ({ harvest: {} as never }),
      fetchEval: async () => {
        fetchedAfterOutcome = true;
        return { status: 'evaluated', evalDetail: refreshedDetail, stagedCandidate: null };
      },
    });
    expect(fetchedAfterOutcome).toBe(true);
    expect(updatedDetail.humanOutcome).toBe('reworked');
    expect(updatedDetail.memories[0]?.verdict).toBe('confounded');
    expect(updatedDetail.aggregatedDimensions.reasoning.score).toBe(3);

    // Optional #2: judgeRun notices distinguish disabled/no_judges/failed from completed
    const pickZh = (_en: string, zh: string) => zh;
    expect(
      describeJudgeRunNotice(
        { status: 'disabled', attempted: 0, succeeded: 0, failed: 0, skipped: 0, judgeModels: [] },
        pickZh,
      ),
    ).toContain('关闭');
    expect(
      describeJudgeRunNotice(
        { status: 'no_judges', attempted: 0, succeeded: 0, failed: 0, skipped: 0, judgeModels: [] },
        pickZh,
      ),
    ).toContain('没有可用的评委');
    expect(
      describeJudgeRunNotice(
        { status: 'failed', attempted: 1, succeeded: 0, failed: 1, skipped: 0, judgeModels: [], reason: 'HTTP 503' },
        pickZh,
      ),
    ).toContain('失败');
    expect(
      describeJudgeRunNotice(
        { status: 'completed', attempted: 1, succeeded: 1, failed: 0, skipped: 0, judgeModels: ['gpt-6.1-terra'] },
        pickZh,
      ),
    ).toContain('gpt-6.1-terra');

    // Readability & simplification regressions:
    // 1. Evolution eval tab breadcrumb shows "模型评测" rather than "经验规则库"
    applyLocaleToDocument('zh-CN');
    expect(formatBreadcrumb({ name: 'evolution', tab: 'eval' }, 'zh-CN')).toBe('自演进 · 模型评测');
    applyLocaleToDocument('en');
    expect(formatBreadcrumb({ name: 'evolution', tab: 'eval' }, 'en')).toBe('Evolution · Model Evaluation');

    // 2. formatFindingHeadline prefers explicit title and never splits mid-URL `?` or `e.g.`
    expect(
      formatFindingHeadline({
        title: '云端录制拉取 AppKey 失配后放弃重试',
        trigger: 'The /disk/secret?platform=yunxin response returns an AppKey different from app_key_',
      }),
    ).toBe('云端录制拉取 AppKey 失配后放弃重试');
    const urlHeadline = formatFindingHeadline({
      trigger:
        'The /disk/secret?platform=yunxin response returns an AppKey different from RtcEngineNe::app_key_ (e.g. ConfigManager timed out after 2500 ms) while startRecord() is running.',
    });
    expect(urlHeadline).not.toBe('The /disk/secret');
    expect(urlHeadline).toContain('/disk/secret?platform=yunxin');
    // Word-boundary truncation: never slices mid-identifier
    expect(urlHeadline).not.toMatch(/RtcEngineNe::app_k…$/);

    // 3. Friendly formatting for passive MCP placeholders & composite score
    expect(formatSessionDisplayTitle('MCP session (feature/2.18.14-nertc-appkey-config)', pickZh)).toBe(
      '分支 feature/2.18.14-nertc-appkey-config 的改动（MCP 自动捕获）',
    );
    expect(formatModelDisplayName(null, 'mcp-client', pickZh)).toBe('未知模型（MCP）');
    expect(
      computeOverallEvalScore({
        understanding: { score: 3, status: 'scored' },
        tool_use: { score: 1, status: 'scored' },
        reasoning: { score: 1, status: 'scored' },
        problem_solving: { score: 1, status: 'scored' },
      }),
    ).toEqual({ avg: 1.5, label: '1.5★', tone: 'lo', scoredCount: 4 });

    // 4. Findings are sorted by severity (must_fix before should_fix) and false_positive last
    const sorted = sortReviewFindings([
      {
        rev: { id: 1 } as never,
        finding: {
          findingId: 'F-should',
          severity: 'should_fix',
          filePath: 'a.cpp',
          lineStart: 10,
          trigger: 'cond',
          consequence: 'impact',
          userVerdict: null,
        },
        impactedDims: [],
        relatedEvidence: [],
      },
      {
        rev: { id: 1 } as never,
        finding: {
          findingId: 'F-fp',
          severity: 'must_fix',
          filePath: 'b.cpp',
          lineStart: 20,
          trigger: 'cond',
          consequence: 'impact',
          userVerdict: 'false_positive',
        },
        impactedDims: [],
        relatedEvidence: [],
      },
      {
        rev: { id: 2 } as never,
        finding: {
          findingId: 'F-must',
          severity: 'must_fix',
          filePath: 'c.cpp',
          lineStart: 30,
          trigger: 'cond',
          consequence: 'impact',
          userVerdict: null,
        },
        impactedDims: [],
        relatedEvidence: [],
      },
    ]);
    expect(sorted.map((x) => x.finding.findingId)).toEqual(['F-must', 'F-should', 'F-fp']);

    // 5. SessionEvalCard renders plain-language takeaway, compact 4-dim pill strip, must_fix first, and MCP note
    applyLocaleToDocument('zh-CN');
    const cardHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SessionEvalCard, {
          sessionId: 'mcp:1:1',
          localLaunchEnabled: true,
          canMarkOutcome: true,
          onDetailUpdated: () => {},
          detail: {
            humanOutcome: 'pending',
            memories: [],
            sessionContext: {
              title: 'MCP session (feature/nertc)',
              taskSummary: null,
              branch: 'feature/nertc',
              itemId: null,
              projectKey: 'github.com/acme/client',
              origin: 'mcp_passive',
            },
            reviews: [
              {
                id: 1,
                evalId: 10,
                sessionId: 'mcp:1:1',
                judgeId: 'j1',
                judgeRuntime: 'api:openai-compatible',
                judgeModel: 'deepseek-v4',
                judgeFamily: 'deepseek',
                sameFamily: false,
                panelSize: 2,
                snapshotMode: 'live_workspace',
                blindPacketDigest: 'd1',
                proposedDifficulty: 'L4',
                summary: '动态拉取 AppKey 思路正确，但子引擎漏传 app_key 可能导致老师进房失败。',
                dimensions: [
                  { dimension: 'understanding', baseAnchorScore: 3, effectiveScore: 3, penalizedByFindingIds: [], confidence: 'medium', evidenceRefs: [], rationale: '理解基本正确' },
                  { dimension: 'tool_use', baseAnchorScore: 1, effectiveScore: 1, penalizedByFindingIds: [], confidence: 'medium', evidenceRefs: [], rationale: '缺少构建验证' },
                  { dimension: 'reasoning', baseAnchorScore: 3, effectiveScore: 1, penalizedByFindingIds: ['F2'], confidence: 'high', evidenceRefs: [], rationale: '漏了子引擎传参' },
                  { dimension: 'problem_solving', baseAnchorScore: 3, effectiveScore: 1, penalizedByFindingIds: ['F2'], confidence: 'high', evidenceRefs: [], rationale: '需先修复阻塞缺陷' },
                ],
                findings: [
                  {
                    findingId: 'F1',
                    severity: 'should_fix',
                    title: '超时后延迟返回的凭据被直接忽略',
                    filePath: 'src/config.cpp',
                    lineStart: 873,
                    trigger: '超过 2.5 秒后接口才返回成功结果',
                    consequence: '后续录制仍沿用旧默认 Key',
                    escalatedItemId: 'BUG-099',
                  },
                  {
                    findingId: 'F2',
                    severity: 'must_fix',
                    title: '老师端初始化子引擎时漏传 AppKey',
                    filePath: 'src/RtcEngineNe.cpp',
                    lineStart: 185,
                    trigger: '老师进入云信教室初始化辅助引擎时',
                    consequence: '子引擎初始化失败，导致老师无法正常进房',
                  },
                ],
                filteredNoTripleCount: 0,
                fnPenalized: false,
                createdAt: '2026-12-22T01:00:00Z',
                updatedAt: '2026-12-22T01:00:00Z',
              },
            ],
            aggregatedDimensions: {
              understanding: { score: 3, status: 'scored', panelSize: 2, sameFamilyOnly: false, notes: [] },
              tool_use: { score: 1, status: 'scored', panelSize: 2, sameFamilyOnly: false, notes: [] },
              reasoning: { score: 1, status: 'scored', panelSize: 2, sameFamilyOnly: false, notes: [] },
              problem_solving: {
                score: 1,
                status: 'scored',
                panelSize: 2,
                sameFamilyOnly: false,
                notes: ['Verification tier is none (capped at 3★)'],
              },
            },
            eval: {
              id: 10,
              sessionId: 'mcp:1:1',
              evalEpoch: 'ep-10',
              itemId: null,
              projectKey: 'github.com/acme/client',
              harness: 'mcp-client',
              modelId: null,
              modelFamily: 'unknown',
              effort: null,
              reasoningVisibility: 'unknown',
              taskKind: 'coding',
              endReason: 'window_cutover',
              difficultyTier: 'L4',
              difficultyBasis: {},
              humanTurns: 1,
              humanInterrupts: null,
              correctionTurns: null,
              readCalls: null,
              searchCalls: null,
              editCalls: null,
              editFailures: null,
              cmdCalls: null,
              cmdFailures: null,
              retryLoops: null,
              readsBeforeFirstEdit: null,
              verificationTier: 'none',
              f2pObserved: null,
              staleAfterPass: false,
              diffFilesCount: 128,
              linesAdded: 840,
              linesRemoved: 4510,
              preDirtyViolations: 0,
              unattributableFiles: 0,
              rewardHackFlags: [],
              rescuePrevSessionId: null,
              signalCoverage: {},
              postHeadSha: null,
              postCodeFingerprint: null,
              commitCount: 9,
              uncommittedDirtyCount: 0,
              frozenDiffText: '',
              snapshotMode: 'live_workspace',
              patchIds: [],
              lineFingerprints: {},
              linesAttributed: 0,
              survivalRate7d: null,
              survivalRate14d: null,
              survivalMethod: null,
              reverted: false,
              followupFixCommits: 0,
              survivalCheckedAt: null,
              evaluatedAt: '2026-12-22T01:00:00Z',
            },
          },
        }),
      ),
    );
    expect(cardHtml).toContain('动态拉取 AppKey 思路正确，但子引擎漏传 app_key 可能导致老师进房失败。');
    expect(cardHtml).toContain('高危隐患 · 1 条');
    // 3-tier semantic rating replaces decimal stars (1.5★ -> 踩坑)
    expect(cardHtml).toContain('踩坑');
    expect(cardHtml).not.toContain('1.5★');
    expect(cardHtml).toContain('eval-facts-bar');
    expect(cardHtml).toContain('eval-score-strip');
    expect(cardHtml).toContain('缺少原始任务说明和本地验证记录');
    expect(cardHtml).toContain('抓得准');
    expect(cardHtml).toContain('交给 AI 核实并修复');
    expect(cardHtml).toContain('查看 BUG-099 进度 →');
    expect(cardHtml).toContain('这是误报');
    expect(cardHtml).toContain('查看触发条件与代码位置');
    expect(cardHtml).toContain('可选手动纠偏');
    expect(cardHtml).not.toContain('eval-dim-grid-4');
    expect(cardHtml).not.toContain('>点击查看评委理由<');
    expect(cardHtml).not.toContain('重新盲审');
    // Hierarchy: L0 facts -> Findings -> Model performance reference; must-fix before should-fix
    expect(cardHtml.indexOf('eval-facts-bar')).toBeLessThan(
      cardHtml.indexOf('eval-findings-block'),
    );
    expect(cardHtml.indexOf('老师端初始化子引擎时漏传 AppKey')).toBeLessThan(
      cardHtml.indexOf('超时后延迟返回的凭据被直接忽略'),
    );
    expect(cardHtml.indexOf('eval-findings-block')).toBeLessThan(
      cardHtml.indexOf('eval-score-strip'),
    );

    applyLocaleToDocument('en');
  });

  it('collapses LaunchButtons into a single menu trigger in menu mode and renders inline repository linking on unbound ItemKeyHub', () => {
    const unboundDetail = {
      id: 'BUG-0144',
      kind: 'bug' as const,
      title: 'Live room voice scoring error 304',
      description: 'Diagnostic log bundle attached.',
      status: 'developing' as const,
      priority: 2,
      acceptance: null,
      latestProgress: null,
      nextStep: null,
      blockedReason: null,
      impact: null,
      testFocus: null,
      reproductionSteps: null,
      trackerType: 'chat',
      trackerKey: null,
      trackerUrl: null,
      version: 1,
      createdAt: '2026-12-23T11:39:22.000Z',
      updatedAt: '2026-12-23T11:39:22.000Z',
      projects: [],
      branches: [],
      historyLinks: [],
      evidence: [],
      revisions: [],
      attributions: [],
      rootCauses: [],
      itemRelations: [],
      bugOrigin: null,
      unverified: true,
    };

    applyLocaleToDocument('zh-CN');
    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          'div',
          null,
          createElement(LaunchButtons, {
            mode: 'menu',
            targets: ['claude', 'codex', 'cursor', 'windsurf'],
            itemId: 'BUG-0144',
          }),
          createElement(ItemKeyHub, {
            detail: unboundDetail,
            onOpenProject: () => {},
            onOpenItem: () => {},
            onLinkProject: async () => {},
          }),
        ),
      ),
    );
    expect(zhHtml).toContain('外部打开 ▾');
    expect(zhHtml).not.toContain('调起 Claude Code');
    expect(zhHtml).not.toContain('调起 Cursor');
    expect(zhHtml).toContain('+ 关联仓库');

    applyLocaleToDocument('en');
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          'div',
          null,
          createElement(LaunchButtons, {
            mode: 'menu',
            targets: ['claude', 'codex', 'cursor', 'windsurf'],
            itemId: 'BUG-0144',
          }),
          createElement(ItemKeyHub, {
            detail: unboundDetail,
            onOpenProject: () => {},
            onOpenItem: () => {},
            onLinkProject: async () => {},
          }),
        ),
      ),
    );
    expect(enHtml).toContain('Open in ▾');
    expect(enHtml).not.toContain('Open in Claude Code');
    expect(enHtml).toContain('+ Link Repo');
  });
});
