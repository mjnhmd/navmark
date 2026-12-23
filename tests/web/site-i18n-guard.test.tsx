import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseAst } from 'rolldown/parseAst';
import { describe, expect, it } from 'vitest';

import { en } from '../../src/shared/i18n/en.js';
import { zhCN } from '../../src/shared/i18n/zh-CN.js';
import { applyLocaleToDocument, I18nProvider } from '../../web/src/i18n.js';
import {
  describeFreshness,
  formatFreshness,
  formatRelativeTime,
  formatTime,
} from '../../web/src/format.js';
import { createBoardBatch, runBoardBatch } from '../../web/src/boardBatch.js';
import { buildGraph } from '../../web/src/universe/model.js';
import { SpaceContext } from '../../web/src/universe/context.js';
import { BlockedBadge, StatusBadge } from '../../web/src/components/StatusBadge.js';
import { ConflictNotice } from '../../web/src/components/ConflictNotice.js';
import { RevisionList } from '../../web/src/components/RevisionList.js';
import { HistorySection } from '../../web/src/components/HistorySection.js';
import { ProjectOverviewCard } from '../../web/src/components/ProjectOverviewCard.js';
import { EvidenceSection } from '../../web/src/components/EvidenceSection.js';
import { ItemRootCauses } from '../../web/src/components/ItemRootCauses.js';
import { BranchDiffLink } from '../../web/src/components/BranchDiffLink.js';
import { RelatedConstellation } from '../../web/src/components/RelatedConstellation.js';
import { ItemRow } from '../../web/src/components/ItemRow.js';

const CJK_CORE = /[\u4e00-\u9fff]/;
const CJK_OR_CN_PUNCT =
  /[\u4e00-\u9fff\u3001\u3002\u300a\u300b\u300c\u300d\u300e\u300f\u3010\u3011\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f]/;

interface AstNode {
  type: string;
  start?: number;
  end?: number;
  [key: string]: unknown;
}

interface Ancestor {
  node: AstNode;
  key: string;
  index: number;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full);
  }
  return out.sort();
}

function walkAst(node: unknown, ancestors: Ancestor[], cb: (n: AstNode, anc: Ancestor[]) => void) {
  if (!node || typeof node !== 'object') return;
  const astNode = node as AstNode;
  if (typeof astNode.type !== 'string') return;
  cb(astNode, ancestors);
  for (const key of Object.keys(astNode)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') {
      continue;
    }
    const val = astNode[key];
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const child = val[i];
        if (child && typeof child === 'object' && typeof (child as AstNode).type === 'string') {
          ancestors.push({ node: astNode, key, index: i });
          walkAst(child, ancestors, cb);
          ancestors.pop();
        }
      }
    } else if (val && typeof val === 'object' && typeof (val as AstNode).type === 'string') {
      ancestors.push({ node: astNode, key, index: -1 });
      walkAst(val, ancestors, cb);
      ancestors.pop();
    }
  }
}

function lineOf(src: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src.charCodeAt(i) === 10) line++;
  }
  return line;
}

function sliceNode(src: string, node: AstNode | undefined): string {
  if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return '';
  return src.slice(node.start, node.end);
}

function callName(callee: AstNode | undefined): string | null {
  if (!callee) return null;
  if (callee.type === 'Identifier') return String(callee.name);
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    (callee.property as AstNode | undefined)?.type === 'Identifier'
  ) {
    const prop = String((callee.property as AstNode).name);
    if (prop === 'current' && (callee.object as AstNode | undefined)?.type === 'Identifier') {
      return `${String((callee.object as AstNode).name)}.current`;
    }
    return prop;
  }
  return null;
}

function isLocaleCondition(testNode: AstNode | undefined, src: string): boolean {
  const txt = sliceNode(src, testNode);
  return (
    /\b(isZh|zh|isChinese)\b/.test(txt) ||
    /locale\s*[!=]==?\s*['"]zh-CN['"]/.test(txt) ||
    /locale\s*[!=]==?\s*['"]en['"]/.test(txt) ||
    /getCurrentLocale\(\)\s*[!=]==?\s*['"]zh-CN['"]/.test(txt) ||
    /getCurrentLocale\(\)\s*[!=]==?\s*['"]en['"]/.test(txt)
  );
}

function isNegatedZhCondition(testNode: AstNode | undefined, src: string): boolean {
  const txt = sliceNode(src, testNode);
  return (
    /!==\s*['"]zh-CN['"]/.test(txt) ||
    /===\s*['"]en['"]/.test(txt) ||
    /!\s*(?:isZh|zh|isChinese)\b/.test(txt)
  );
}

// Narrow, explicit exemptions for verified non-UI internal literals or intentional language endonyms.
const INTENTIONAL_ALLOWLIST = new Set<string>([
  'web/src/App.tsx::切换中文',
  'web/src/pages/SystemPage.tsx::简体中文',
  'web/src/components/ItemAssociations.tsx::采集于',
  'web/src/components/ItemAssociations.tsx::记录于',
]);

function isExplicitlyBilingualHelper(ancestors: Ancestor[], src: string): boolean {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const { node, key, index } = ancestors[i]!;
    if (node.type === 'CallExpression') {
      const name = callName(node.callee as AstNode | undefined);
      const args = (node.arguments as AstNode[]) ?? [];
      // pipelineData.ts: capture(res, zhLabel, fallback, enLabel)
      if (name === 'capture' && key === 'arguments' && index === 1 && args.length >= 4) {
        return true;
      }
    }
    // Paired *_ZH constant (e.g. SLOT_CONTRACT_LINES_ZH paired with SLOT_CONTRACT_LINES_EN)
    if (node.type === 'VariableDeclarator') {
      const idNode = node.id as AstNode | undefined;
      const idName = idNode?.type === 'Identifier' ? String(idNode.name) : '';
      if (idName.endsWith('_ZH')) {
        const enName = `${idName.slice(0, -3)}_EN`;
        if (src.includes(enName)) return true;
      }
    }
  }
  return false;
}

describe('site-wide web i18n guard', () => {
  it('keeps en.ts and zh-CN.ts in strict key parity with zero unexpected CJK in en.ts', () => {
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zhCN).sort();
    expect(enKeys).toEqual(zhKeys);

    const badEnEntries: string[] = [];
    for (const [k, v] of Object.entries(en)) {
      if (k === 'sys.languageTitle') continue; // intentional bilingual "Language / 界面语言"
      if (CJK_OR_CN_PUNCT.test(v)) {
        badEnEntries.push(`${k}: ${v}`);
      }
    }
    expect(badEnEntries).toEqual([]);
  });

  it('has zero ungated CJK UI literals and zero Chinese punctuation in English pick() branches across web/src', () => {
    const webSrcDir = path.resolve(process.cwd(), 'web/src');
    const files = walkFiles(webSrcDir);
    const violations: string[] = [];

    for (const absFile of files) {
      const relFile = path.relative(process.cwd(), absFile).replace(/\\/g, '/');
      const src = fs.readFileSync(absFile, 'utf8');
      const ast = parseAst(src, { lang: absFile.endsWith('.tsx') ? 'tsx' : 'ts' }, absFile);

      walkAst(ast, [], (node, ancestors) => {
        if (node.type === 'Literal' && node.regex) return;

        // Check arg0 of pick / pickText / tr / pickRef.current has no CJK or Chinese punctuation
        if (node.type === 'CallExpression') {
          const name = callName(node.callee as AstNode | undefined);
          const args = (node.arguments as AstNode[]) ?? [];
          if (
            (name === 'pick' || name === 'pickText' || name === 'tr' || name === 'pickRef.current') &&
            args.length >= 2
          ) {
            const arg0Text = sliceNode(src, args[0]);
            if (CJK_OR_CN_PUNCT.test(arg0Text)) {
              violations.push(
                `${relFile}:${lineOf(src, node.start ?? 0)} [en-arg-cjk] ${arg0Text.slice(0, 80)}`,
              );
            }
          }
        }

        let text: string | null = null;
        if (node.type === 'Literal' && typeof node.value === 'string') {
          text = node.value;
        } else if (node.type === 'JSXText') {
          text = String(node.value ?? '');
        } else if (node.type === 'TemplateElement') {
          const v = node.value as { cooked?: string; raw?: string } | undefined;
          text = v?.cooked ?? v?.raw ?? '';
        }

        if (!text || !CJK_CORE.test(text)) return;
        if (INTENTIONAL_ALLOWLIST.has(`${relFile}::${text.trim()}`)) return;
        if (isExplicitlyBilingualHelper(ancestors, src)) return;

        let gated = false;
        for (let i = ancestors.length - 1; i >= 0; i--) {
          const { node: anc, key, index } = ancestors[i]!;
          if (anc.type === 'CallExpression') {
            const name = callName(anc.callee as AstNode | undefined);
            const args = (anc.arguments as AstNode[]) ?? [];
            if (
              (name === 'pick' || name === 'pickText' || name === 'tr' || name === 'pickRef.current') &&
              args.length >= 2 &&
              key === 'arguments' &&
              index === 1
            ) {
              gated = true;
              break;
            }
          }
          if (anc.type === 'ConditionalExpression' && isLocaleCondition(anc.test as AstNode, src)) {
            const zhKey = isNegatedZhCondition(anc.test as AstNode, src)
              ? 'alternate'
              : 'consequent';
            if (key === zhKey) {
              gated = true;
              break;
            }
          }
          if (anc.type === 'IfStatement' && isLocaleCondition(anc.test as AstNode, src)) {
            const zhKey = isNegatedZhCondition(anc.test as AstNode, src)
              ? 'alternate'
              : 'consequent';
            if (key === zhKey) {
              gated = true;
              break;
            }
          }
          if (anc.type === 'Property' && key === 'value') {
            const k =
              (anc.key as AstNode | undefined)?.type === 'Identifier'
                ? String((anc.key as AstNode).name)
                : (anc.key as AstNode | undefined)?.type === 'Literal'
                  ? String((anc.key as AstNode).value)
                  : '';
            if (k === 'zh-CN' || k === 'zh') {
              const obj = ancestors[i - 1]?.node;
              if (obj?.type === 'ObjectExpression') {
                const props = (obj.properties as AstNode[]) ?? [];
                const hasEn = props.some((p) => {
                  if (p.type !== 'Property') return false;
                  const pk =
                    (p.key as AstNode | undefined)?.type === 'Identifier'
                      ? String((p.key as AstNode).name)
                      : (p.key as AstNode | undefined)?.type === 'Literal'
                        ? String((p.key as AstNode).value)
                        : '';
                  return pk === 'en';
                });
                if (hasEn) {
                  gated = true;
                  break;
                }
              }
            }
          }
        }

        if (!gated) {
          violations.push(
            `${relFile}:${lineOf(src, node.start ?? 0)} [ungated-cjk] ${text.trim().slice(0, 80)}`,
          );
        }
      });
    }

    expect(violations, `Found untranslated CJK in web/src:\n${violations.join('\n')}`).toEqual([]);
  });

  it('localizes format.ts and boardBatch.ts in both en and zh-CN', async () => {
    const recentIso = new Date(Date.now() - 5 * 60_000).toISOString();

    applyLocaleToDocument('en');
    expect(formatTime(null)).toBe('Unknown');
    expect(CJK_CORE.test(describeFreshness(null, null))).toBe(false);
    expect(describeFreshness(null, null)).toContain('Local index: Unknown');
    expect(formatFreshness(recentIso)).toMatch(/^Recorded /);
    expect(formatRelativeTime(recentIso)).toBe('5m ago');

    const { intents } = createBoardBatch(
      [{ id: 'BUG-1', title: 'Race', status: 'developing', version: 2 }],
      'developing',
    );
    const outcomeEn = await runBoardBatch(
      intents,
      async () => {
        throw new Error('should not write');
      },
      async () => ({ id: 'BUG-1', title: 'Race', status: 'testing', version: 3 }) as never,
    );
    expect(outcomeEn.failed[0]?.message).toBe('Item has changed; please refresh and select again.');

    applyLocaleToDocument('zh-CN');
    expect(formatTime(null)).toBe('未知');
    expect(describeFreshness(null, null)).toContain('本地索引时间：未知');
    expect(formatFreshness(recentIso)).toMatch(/^据记录于 /);
    expect(formatRelativeTime(recentIso)).toBe('5 分钟前');

    const outcomeZh = await runBoardBatch(
      intents,
      async () => {
        throw new Error('should not write');
      },
      async () => ({ id: 'BUG-1', title: 'Race', status: 'testing', version: 3 }) as never,
    );
    expect(outcomeZh.failed[0]?.message).toBe('事项已变化，请刷新并重新选择。');

    applyLocaleToDocument('en');
  });

  it('renders localized core components with zero CJK in English and clean Chinese in zh-CN', () => {
    const renderAll = (locale: 'en' | 'zh-CN') => {
      applyLocaleToDocument(locale);
      const universeData = {
        projects: [
          {
            projectKey: 'github.com/acme/web',
            host: 'github.com',
            owner: 'acme',
            repo: 'web',
            displayName: 'acme/web',
            alias: null,
            checkoutCount: 1,
            itemOpen: 2,
            itemTotal: 2,
          },
          {
            projectKey: 'github.com/acme/sdk',
            host: 'github.com',
            owner: 'acme',
            repo: 'sdk',
            displayName: 'acme/sdk',
            alias: null,
            checkoutCount: 1,
            itemOpen: 1,
            itemTotal: 1,
          },
        ],
        items: [],
        relations: [
          {
            id: 1,
            sourceProjectKey: 'github.com/acme/web',
            targetProjectKey: 'github.com/acme/sdk',
            kind: 'dependency',
            label: 'runtime',
          },
        ],
        attributions: [],
      } as never;
      const graph = buildGraph(universeData);
      const spaceValue = {
        data: universeData,
        overview: universeData,
        graph,
        selectedId: null,
        select: () => {},
        open: () => {},
        navigate: () => {},
        refresh: () => {},
        revision: 0,
        focusNode: () => {},
      };

      return renderToStaticMarkup(
        createElement(
          I18nProvider,
          { initialLocale: locale, children: null },
          createElement(
            SpaceContext.Provider,
            { value: spaceValue },
            createElement(StatusBadge, { status: 'developing' }),
            createElement(BlockedBadge, { item: { blockedReason: 'Waiting on API' } }),
            createElement(ConflictNotice, {
              currentValue: 'developing',
              submittedValue: 'testing',
              currentVersion: 4,
              onResubmit: () => {},
              onDismiss: () => {},
            }),
            createElement(RevisionList, { revisions: [] }),
            createElement(HistorySection, {
              itemId: 'BUG-1',
              links: [
                {
                  id: 1,
                  sessionId: 'sess-1',
                  sessionTitle: 'Fix cache race',
                  harness: 'claude-code',
                  deviceId: 'macbook',
                  sessionAt: '2026-12-22T01:00:00.000Z',
                  note: null,
                } as never,
              ],
            }),
            createElement(ProjectOverviewCard, {
              overview: 'Core API gateway\n- Auth: JWT verification\n- Cache: Redis\n- Metrics: Prometheus',
              fallbackText: 'No summary',
            }),
            createElement(EvidenceSection, {
              evidence: [
                {
                  id: 1,
                  kind: 'doc',
                  title: 'Design doc',
                  locator: 'docs/design.md',
                  stale: true,
                  recordedAt: '2026-12-22T01:00:00.000Z',
                  snippet: null,
                } as never,
              ],
            }),
            createElement(ItemRootCauses, {
              causes: [
                {
                  id: 1,
                  summary: 'Missing mutex',
                  state: 'confirmed',
                  mechanism: 'Concurrent map write',
                  impact: 'API crash',
                  workaround: null,
                  evidence: null,
                } as never,
              ],
            }),
            createElement(BranchDiffLink, {
              branch: {
                branchName: 'fix/race',
                baseBranch: 'main',
                compareUrl: 'https://github.com/acme/web/compare/main...fix/race',
                compareNote: null,
              } as never,
            }),
            createElement(RelatedConstellation, { id: 'p:github.com/acme/web' }),
            createElement(ItemRow, {
              item: {
                id: 'BUG-1',
                kind: 'bug',
                title: 'Cache race',
                status: 'developing',
                version: 1,
                blockedReason: 'Waiting on API',
                nextStep: null,
                projectKeys: [],
                updatedAt: '2026-12-22T01:00:00.000Z',
              } as never,
              onOpen: () => {},
            }),
          ),
        ),
      );
    };

    const htmlEn = renderAll('en');
    expect(CJK_CORE.test(htmlEn), `unexpected CJK in en render:\n${htmlEn}`).toBe(false);
    expect(htmlEn).toContain('Blocked');
    expect(htmlEn).toContain('No revisions recorded yet.');
    expect(htmlEn).toContain('Depends on · runtime');
    expect(htmlEn).not.toContain('Depends on · Dependency ·');

    const htmlZh = renderAll('zh-CN');
    expect(htmlZh).toContain('阻塞');
    expect(htmlZh).toContain('这条还没有改过。');
    expect(htmlZh).toContain('依赖 · runtime');
    expect(htmlZh).not.toContain('依赖 · 依赖 ·');

    applyLocaleToDocument('en');
  });
});
