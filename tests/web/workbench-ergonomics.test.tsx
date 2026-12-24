/// <reference path="../../web/src/env.d.ts" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App, isReadingRouteView } from '../../web/src/App.js';
import { applyLocaleToDocument, I18nProvider } from '../../web/src/i18n.js';
import {
  createEvolutionRequestGuard,
  EVOLUTION_LOG_DEBOUNCE_MS,
  EvolutionPage,
  scheduleDebouncedEvolutionQuery,
} from '../../web/src/pages/EvolutionPage.js';
import {
  createInboxRequestGuard,
  INBOX_SEARCH_DEBOUNCE_MS,
  InboxPage,
  scheduleDebouncedInboxSearch,
} from '../../web/src/pages/InboxPage.js';
import { resolveSystemLocalUrl } from '../../web/src/pages/SystemPage.js';
import { parseRoute } from '../../web/src/route.js';
import { ThemeProvider } from '../../web/src/theme.js';
import { SpaceContext } from '../../web/src/universe/context.js';
import { buildGraph } from '../../web/src/universe/model.js';

function withMockedWindow<T>(pathnameWithSearch: string, fn: () => T): T {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const qIdx = pathnameWithSearch.indexOf('?');
  const pathname = qIdx >= 0 ? pathnameWithSearch.slice(0, qIdx) : pathnameWithSearch;
  const search = qIdx >= 0 ? pathnameWithSearch.slice(qIdx) : '';

  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: {
        pathname,
        search,
        origin: 'http://127.0.0.1:14799',
      },
      matchMedia: () => ({ matches: false }),
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
      },
    },
  });

  try {
    return fn();
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
    }
  }
}

describe('M3: Web Workbench UI & Ergonomics', () => {
  afterEach(() => {
    vi.useRealTimers();
    applyLocaleToDocument('en');
  });

  it('applies cosmos-app-reading dimming on all reading/triage routes while keeping 3D/architecture atlas undimmed', () => {
    const readingPaths = [
      '/',
      '/pipeline',
      '/workbench',
      '/workbench?view=board',
      '/inbox',
      '/evolution',
      '/system',
      '/projects/github.com%2Facme%2Fapp',
      '/items/BUG-0001',
      '/atlas?view=directory',
      '/projects',
    ];
    for (const p of readingPaths) {
      expect(isReadingRouteView(parseRoute(p)), `expected reading route for ${p}`).toBe(true);
    }

    const spatialPaths = ['/atlas', '/atlas?view=architecture', '/?view=stars', '/?view=architecture'];
    for (const p of spatialPaths) {
      expect(isReadingRouteView(parseRoute(p)), `expected non-reading route for ${p}`).toBe(false);
    }

    expect(isReadingRouteView({ name: 'unknown', path: '/nope' })).toBe(false);

    const renderAppAt = (p: string) =>
      withMockedWindow(p, () =>
        renderToStaticMarkup(
          createElement(
            ThemeProvider,
            null,
            createElement(I18nProvider, null, createElement(App)),
          ),
        ),
      );

    expect(renderAppAt('/workbench?view=board')).toContain('cosmos-app-reading');
    expect(renderAppAt('/projects/github.com%2Facme%2Fapp')).toContain('cosmos-app-reading');
    expect(renderAppAt('/items/BUG-0001')).toContain('cosmos-app-reading');
    expect(renderAppAt('/')).toContain('cosmos-app-reading');
    expect(renderAppAt('/atlas?view=directory')).toContain('cosmos-app-reading');
    expect(renderAppAt('/atlas')).not.toContain('cosmos-app-reading');
    expect(renderAppAt('/atlas?view=architecture')).not.toContain('cosmos-app-reading');
  });

  it('debounces InboxPage searchText (~250ms, immediate when empty) and guards against out-of-order responses', () => {
    vi.useFakeTimers();

    const committed: string[] = [];
    // Empty/whitespace commits immediately without waiting for timer
    const cancelMount = scheduleDebouncedInboxSearch('', (v) => committed.push(v));
    expect(committed).toEqual(['']);
    cancelMount();

    // Rapid typing cancels intermediate timers and commits only the last value after 250ms
    const c1 = scheduleDebouncedInboxSearch('b', (v) => committed.push(v));
    vi.advanceTimersByTime(100);
    c1();
    const c2 = scheduleDebouncedInboxSearch('bu', (v) => committed.push(v));
    vi.advanceTimersByTime(100);
    c2();
    const c3 = scheduleDebouncedInboxSearch('bug', (v) => committed.push(v));
    vi.advanceTimersByTime(INBOX_SEARCH_DEBOUNCE_MS - 1);
    expect(committed).toEqual(['']);
    vi.advanceTimersByTime(1);
    expect(committed).toEqual(['', 'bug']);
    c3();

    // Clearing searchText commits immediately
    const cClear = scheduleDebouncedInboxSearch('   ', (v) => committed.push(v));
    expect(committed).toEqual(['', 'bug', '']);
    cClear();

    // Monotonic request-sequence guard rejects stale responses
    const guard = createInboxRequestGuard();
    const seq1 = guard.next();
    const seq2 = guard.next();
    expect(guard.isCurrent(seq1)).toBe(false);
    expect(guard.isCurrent(seq2)).toBe(true);
    guard.invalidate();
    expect(guard.isCurrent(seq2)).toBe(false);

    // SSR render smoke check
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(InboxPage, {
          id: null,
          onNavigate: () => {},
          onNotice: () => {},
          onCounts: () => {},
          launchTargets: [],
        }),
      ),
    );
    expect(html).toContain('SIGNAL INBOX');
  });

  it('debounces EvolutionPage logQuery, guards request sequence, and decouples listAutomationSteps from loadAll', () => {
    vi.useFakeTimers();

    const committed: string[] = [];
    const c0 = scheduleDebouncedEvolutionQuery('', (v) => committed.push(v));
    expect(committed).toEqual(['']);
    c0();

    const c1 = scheduleDebouncedEvolutionQuery('rule', (v) => committed.push(v));
    vi.advanceTimersByTime(120);
    c1();
    const c2 = scheduleDebouncedEvolutionQuery('RULE-12', (v) => committed.push(v));
    vi.advanceTimersByTime(EVOLUTION_LOG_DEBOUNCE_MS - 1);
    expect(committed).toEqual(['']);
    vi.advanceTimersByTime(1);
    expect(committed).toEqual(['', 'RULE-12']);
    c2();

    const guard = createEvolutionRequestGuard();
    const r1 = guard.next();
    const r2 = guard.next();
    expect(guard.isCurrent(r1)).toBe(false);
    expect(guard.isCurrent(r2)).toBe(true);
    guard.invalidate();
    expect(guard.isCurrent(r2)).toBe(false);

    // Verify EvolutionPage source keeps listAutomationSteps outside loadAll and wired to debouncedLogQuery + manualRefreshTick
    const repoRoot = resolve(import.meta.dirname, '..', '..');
    const evoSrc = readFileSync(resolve(repoRoot, 'web/src/pages/EvolutionPage.tsx'), 'utf8');
    const loadAllMatch = /const loadAll = useCallback\(async \(\) => \{([\s\S]*?)\}, \[([^\]]*)\]\);/.exec(evoSrc);
    expect(loadAllMatch?.[1]).toBeDefined();
    expect(loadAllMatch?.[1]).not.toContain('listAutomationSteps');
    expect(loadAllMatch?.[2]?.trim()).toBe('days');
    expect(evoSrc).toContain('debouncedLogQuery');
    expect(evoSrc).toContain('manualRefreshTick');

    const universeData = {
      projects: [],
      items: [],
      workstreams: [],
      itemRelations: [],
      relations: [],
      attributions: [],
    } as never;
    const spaceValue = {
      data: universeData,
      overview: universeData,
      graph: buildGraph(universeData),
      selectedId: null,
      select: () => {},
      open: () => {},
      navigate: () => {},
      refresh: () => {},
      revision: 0,
      focusNode: () => {},
    };

    // SSR render smoke check with audit tab
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          SpaceContext.Provider,
          { value: spaceValue },
          createElement(EvolutionPage, {
            tab: 'audit',
            onNavigate: () => {},
            initialSteps: [
              {
                id: 7,
                stage: 'decide',
                module: 'triage',
                title: 'Promoted signal',
                reason: 'Matched bug rule',
                targetId: 'BUG-0007',
                canUndo: true,
                undoneAt: null,
                createdAt: '2026-12-24T00:00:00.000Z',
              } as never,
            ],
          }),
        ),
      ),
    );
    expect(html).toContain('Promoted signal');
  });

  it('resolves SystemPage local URL dynamically from window.location.origin with safe SSR fallback and zero hardcoded 4790 URL', () => {
    expect(resolveSystemLocalUrl('http://127.0.0.1:14799')).toBe('http://127.0.0.1:14799/system');
    expect(resolveSystemLocalUrl('http://127.0.0.1:4780/')).toBe('http://127.0.0.1:4780/system');
    expect(resolveSystemLocalUrl(undefined, 14799)).toBe('http://127.0.0.1:14799/system');
    expect(resolveSystemLocalUrl('null', 4780)).toBe('http://127.0.0.1:4780/system');
    expect(resolveSystemLocalUrl(undefined, undefined)).toBe('http://127.0.0.1:4790/system');

    withMockedWindow('/system', () => {
      expect(resolveSystemLocalUrl()).toBe('http://127.0.0.1:14799/system');
    });

    const repoRoot = resolve(import.meta.dirname, '..', '..');
    const systemSrc = readFileSync(resolve(repoRoot, 'web/src/pages/SystemPage.tsx'), 'utf8');
    expect(systemSrc).not.toContain('http://127.0.0.1:4790/system');
  });
});
