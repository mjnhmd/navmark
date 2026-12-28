import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ProjectItems } from '../../web/src/components/ProjectItems.js';
import { ProjectKnowledge } from '../../web/src/components/ProjectKnowledge.js';
import { ProjectOverviewCard } from '../../web/src/components/ProjectOverviewCard.js';
import {
  groupProjectRelations,
  ProjectRelations,
} from '../../web/src/components/ProjectRelations.js';
import { EvolutionPage } from '../../web/src/pages/EvolutionPage.js';
import { applyLocaleToDocument, I18nProvider } from '../../web/src/i18n.js';
import { parseRoute } from '../../web/src/route.js';
import { SpaceContext } from '../../web/src/universe/context.js';
import { buildGraph } from '../../web/src/universe/model.js';

describe('ProjectDetail 4-tab redesign', () => {
  it('parses project workspace tab query params and auto-selects knowledge tab for ?doc deep links', () => {
    expect(parseRoute('/projects/github.com%2Facme%2Fapp')).toEqual({
      name: 'project',
      key: 'github.com/acme/app',
      docId: null,
      tab: 'work',
    });
    expect(parseRoute('/projects/github.com%2Facme%2Fapp?tab=code')).toEqual({
      name: 'project',
      key: 'github.com/acme/app',
      docId: null,
      tab: 'code',
    });
    expect(parseRoute('/projects/github.com%2Facme%2Fapp?tab=relations')).toEqual({
      name: 'project',
      key: 'github.com/acme/app',
      docId: null,
      tab: 'relations',
    });
    expect(parseRoute('/projects/github.com%2Facme%2Fapp?doc=42')).toEqual({
      name: 'project',
      key: 'github.com/acme/app',
      docId: 42,
      tab: 'knowledge',
    });
  });

  it('deduplicates multi-detector project relations by direction + peer while preserving labels and scan notes', () => {
    const nameMap = new Map([
      ['github.com/acme/android', 'Android Host'],
      ['github.com/acme/ota', 'OTA SDK'],
    ]);
    const grouped = groupProjectRelations(
      [
        {
          id: 1,
          sourceProjectKey: 'github.com/acme/android',
          targetProjectKey: 'github.com/acme/core',
          kind: 'dependency',
          label: 'source-module',
          note: 'settings.gradle:27',
        },
        {
          id: 2,
          sourceProjectKey: 'github.com/acme/android',
          targetProjectKey: 'github.com/acme/core',
          kind: 'dependency',
          label: 'gradle-module',
          note: 'Auto-detected: settings.gradle:27',
        },
        {
          id: 3,
          sourceProjectKey: 'github.com/acme/core',
          targetProjectKey: 'github.com/acme/ota',
          kind: 'dependency',
          label: 'ota-sdk',
          note: 'pubspec.yaml',
        },
      ],
      'github.com/acme/core',
      nameMap,
    );

    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toEqual({
      direction: 'depended_by',
      peerKey: 'github.com/acme/android',
      peerName: 'Android Host',
      labels: ['source-module', 'gradle-module'],
      notes: ['settings.gradle:27', 'Auto-detected: settings.gradle:27'],
      rawCount: 2,
    });
    expect(grouped[1]).toEqual({
      direction: 'depends_on',
      peerKey: 'github.com/acme/ota',
      peerName: 'OTA SDK',
      labels: ['ota-sdk'],
      notes: ['pubspec.yaml'],
      rawCount: 1,
    });
  });

  it('renders ProjectItems with scope-accurate kind counts and no PlanetAnchor inside rows', () => {
    applyLocaleToDocument('zh-CN');
    const items = [
      {
        id: 'REQ-0001',
        kind: 'requirement' as const,
        title: 'Active req',
        status: 'developing' as const,
        blocked: false,
        blockedReason: null,
        latestProgress: 'Working on API',
        nextStep: 'Add tests',
        description: null,
        updatedAt: '2026-12-24T00:00:00.000Z',
        version: 1,
        projectKeys: [],
      },
      {
        id: 'BUG-0001',
        kind: 'bug' as const,
        title: 'Blocked bug',
        status: 'testing' as const,
        blocked: true,
        blockedReason: 'Waiting on device',
        latestProgress: null,
        nextStep: null,
        description: null,
        updatedAt: '2026-12-24T01:00:00.000Z',
        version: 1,
        projectKeys: [],
      },
      {
        id: 'BUG-0002',
        kind: 'bug' as const,
        title: 'Released bug',
        status: 'released' as const,
        blocked: false,
        blockedReason: null,
        latestProgress: 'Shipped',
        nextStep: null,
        description: null,
        updatedAt: '2026-12-20T00:00:00.000Z',
        version: 1,
        projectKeys: [],
      },
    ];

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { initialLocale: 'zh-CN', children: null },
        createElement(ProjectItems, {
          items: items as never,
          onOpen: () => {},
        }),
      ),
    );

    // Active scope has 2 items: 1 requirement + 1 bug (NOT 2 bugs including released)
    expect(html).toContain('在办');
    expect(html).toContain('需求 <span class="mono">1</span>');
    expect(html).toContain('Bug <span class="mono">1</span>');
    // Must not render PlanetAnchor inside item rows (prevents 3D ghost-planet bleed)
    expect(html).not.toContain('data-planet-anchor');
    // Collapsed archive bar mentions the 1 released item
    expect(html).toContain('已上线历史归档（1 条）');
    applyLocaleToDocument('en');
  });

  it('renders compact ProjectOverviewCard and deduplicated ProjectRelations with scan evidence notes', () => {
    applyLocaleToDocument('zh-CN');
    const universeData = {
      projects: [
        {
          projectKey: 'github.com/acme/android',
          host: 'github.com',
          owner: 'acme',
          repo: 'android',
          displayName: 'acme/android',
          alias: 'Android Host',
          checkoutCount: 1,
          itemOpen: 0,
          itemTotal: 0,
        },
      ],
      items: [],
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

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { initialLocale: 'zh-CN', children: null },
        createElement(
          SpaceContext.Provider,
          { value: spaceValue },
          createElement(ProjectOverviewCard, {
            overview: 'Core engine overview\n- Structure: root packages\n- Build: gradle',
            fallbackText: 'Fallback',
          }),
          createElement(ProjectRelations, {
            defaultBranch: 'main',
            project: {
              projectKey: 'github.com/acme/core',
              displayName: 'acme/core',
              alias: 'Core',
              repoUrl: 'https://github.com/acme/core',
              refsObservedAt: '2026-12-24T00:00:00.000Z',
              lastFetchAt: '2026-12-24T00:00:00.000Z',
              updatedAt: '2026-12-24T00:00:00.000Z',
              relations: [
                {
                  id: 1,
                  sourceProjectKey: 'github.com/acme/android',
                  targetProjectKey: 'github.com/acme/core',
                  kind: 'dependency',
                  label: 'source-module',
                  note: 'settings.gradle:27',
                },
                {
                  id: 2,
                  sourceProjectKey: 'github.com/acme/android',
                  targetProjectKey: 'github.com/acme/core',
                  kind: 'dependency',
                  label: 'gradle-module',
                  note: 'settings.gradle:27',
                },
              ],
            } as never,
          }),
        ),
      ),
    );

    expect(html).toContain('架构说明（2）▾');
    expect(html).toContain('Android Host');
    expect(html).toContain('source-module');
    expect(html).toContain('gradle-module');
    expect(html).toContain('settings.gradle:27');
    expect(html).toContain('已将 2 条关系按项目去重为 1 个仓库');
    applyLocaleToDocument('en');
  });

  it('renders all project active rules with cross-repo/local badges and no jump link to Evolution', () => {
    applyLocaleToDocument('zh-CN');
    const rules = Array.from({ length: 12 }, (_, idx) => ({
      id: 100 - idx,
      title: `Rule item ${idx + 1}`,
      dimension: (idx % 2 === 0 ? 'dom' : 'inv') as 'dom' | 'inv',
      propagation: (idx < 3 ? 'cross_repo' : 'local') as 'cross_repo' | 'local',
      cue: `cue-keyword-${idx + 1}`,
      cueGlobs: [`src/file_${idx + 1}.ts`],
      mechanism: `Mechanism detail ${idx + 1}`,
      action: `Action step ${idx + 1}`,
      sourceBugs: [`BUG-00${idx + 1}`],
      injectedCount: 4,
      helpedCount: 2,
      hurtCount: 0,
      updatedAt: '2026-12-28T02:00:00.000Z',
    }));

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { initialLocale: 'zh-CN', children: null },
        createElement(ProjectKnowledge, {
          projectKey: 'github.com/acme/classroom',
          initialMode: 'rules',
          activeRules: rules,
          activeRuleCount: rules.length,
        }),
      ),
    );

    // All 12 rules rendered (including rule #12 beyond old 8-item cutoff)
    expect(html).toContain('RULE-100');
    expect(html).toContain('RULE-89');
    expect(html).toContain('Rule item 12');
    // No truncation footer or jump to Evolution page
    expect(html).not.toContain('在自演进页查看全部');
    expect(html).not.toContain('已展示前');
    // Propagation scope filter counts and badges
    expect(html).toContain('跨项目 <span class="mono">3</span>');
    expect(html).toContain('仅本仓 <span class="mono">9</span>');
    // Selected first rule detail shows full context + one-click toggle
    expect(html).toContain('cue-keyword-1');
    expect(html).toContain('Mechanism detail 1');
    expect(html).toContain('Action step 1');
    expect(html).toContain('改为仅本仓');
    applyLocaleToDocument('en');
  });

  it('renders EvolutionPage rules with default all-project scope, project pills, and propagation badges/toggles', () => {
    applyLocaleToDocument('zh-CN');
    const universeData = {
      projects: [],
      items: [],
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

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { initialLocale: 'zh-CN', children: null },
        createElement(
          SpaceContext.Provider,
          { value: spaceValue },
          createElement(EvolutionPage, {
            tab: 'rules',
            onNavigate: () => {},
            initialExperience: {
              rules: [
                {
                  id: 11,
                  projectKey: 'github.com/acme/alpha',
                  projectKeys: ['github.com/acme/alpha'],
                  dimension: 'dom',
                  propagation: 'cross_repo',
                  title: 'Cross-repo contract rule',
                  cue: 'host bridge',
                  cueGlobs: ['src/bridge.ts'],
                  mechanism: 'Host contract mismatch',
                  scope: 'bridge',
                  action: 'Keep bridge schema synced',
                  status: 'active',
                  supersededBy: null,
                  sourceBugs: ['BUG-0011'],
                  evidence: null,
                  confirmedBy: 'human',
                  confirmedAt: '2026-12-28T00:00:00.000Z',
                  injectedCount: 3,
                  helpedCount: 2,
                  hurtCount: 0,
                  createdAt: '2026-12-28T00:00:00.000Z',
                  updatedAt: '2026-12-28T00:00:00.000Z',
                },
                {
                  id: 12,
                  projectKey: 'github.com/acme/beta',
                  projectKeys: ['github.com/acme/beta'],
                  dimension: 'inv',
                  propagation: 'local',
                  title: 'Local-only invariant rule',
                  cue: 'internal reducer',
                  cueGlobs: [],
                  mechanism: 'Internal state leak',
                  scope: 'store',
                  action: 'Reset state on unmount',
                  status: 'active',
                  supersededBy: null,
                  sourceBugs: [],
                  evidence: null,
                  confirmedBy: 'human',
                  confirmedAt: '2026-12-28T00:00:00.000Z',
                  injectedCount: 1,
                  helpedCount: 1,
                  hurtCount: 0,
                  createdAt: '2026-12-28T00:00:00.000Z',
                  updatedAt: '2026-12-28T00:00:00.000Z',
                },
              ],
              candidates: [],
              rootCauses: [],
              promptBudget: { maxRules: 4, maxChars: 900 },
            },
          }),
        ),
      ),
    );

    expect(html).toContain('全部项目');
    expect(html).toContain('alpha');
    expect(html).toContain('beta');
    expect(html).toContain('传播范围：');
    expect(html).toContain('跨项目 <span class="mono muted">1</span>');
    expect(html).toContain('仅本仓 <span class="mono muted">1</span>');
    expect(html).toContain('改为仅本仓');
    expect(html).toContain('设为跨项目');
    applyLocaleToDocument('en');
  });
});
