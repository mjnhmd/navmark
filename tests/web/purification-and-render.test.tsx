import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ItemExternalOrigins } from '../../web/src/components/ItemExternalOrigins.js';
import { ItemPlainOverview } from '../../web/src/components/ItemPlainOverview.js';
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
});
