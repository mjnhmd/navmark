import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { EvalMemoryPanel } from '../../web/src/components/EvalMemoryPanel.js';
import { EvalModelComparison } from '../../web/src/components/EvalModelComparison.js';
import { ItemExternalOrigins } from '../../web/src/components/ItemExternalOrigins.js';
import { ItemPlainOverview } from '../../web/src/components/ItemPlainOverview.js';
import { SessionEvalCard } from '../../web/src/components/SessionEvalCard.js';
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
    expect(html).toContain('+0.42 星');
    expect(html).toContain('2 场中暂有 0 场达标');
    expect(html).toContain('2 场待验证');
    expect(html).toContain('还差 2 场');
    expect(html).toContain('确认有效');
    expect(html).toContain('瞎挑刺');
    expect(html).not.toContain('findings_json');
    expect(html).not.toContain('静滤');
    expect(html).not.toContain('N&lt;5');
    applyLocaleToDocument('en');
  });
});
