import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ArchCheckSpec,
  ArchModuleEdge,
  ArchModuleNode,
  ArchSnapshotView,
  Rule,
} from '../../../src/shared/types';
import {
  createProjectArchGuardrailApi,
  describeError,
  getProjectArchitectureApi,
  retireRuleApi,
} from '../api';
import { useI18n } from '../i18n';

export interface ProjectArchitecturePanelProps {
  projectKey: string;
  defaultBranch?: string | null;
}

type ArchLayerKey = 'entry' | 'capability' | 'foundation' | 'isolated';
type ArchViewTab = 'layered' | 'changes';

interface ArchHealthIssue {
  id: string;
  severity: 'danger' | 'warn';
  kind: 'guardrail_violation' | 'cycle' | 'layer_leak';
  sortRank: number;
  title: string;
  detail: string;
  focusModuleId: string;
  samples: Array<{ fromFile: string; toFile?: string; line: number; specifier?: string }>;
  suggestedGuardrail?: {
    label: string;
    spec: ArchCheckSpec;
  };
}

const FOUNDATION_NAME_RE =
  /(^|\/|[_-])(core|shared|common|base|foundation|assets|types|db|sdk|plugin|utils?)($|\/|[_-])/i;

function isFrontendWebModule(id: string): boolean {
  const norm = id.toLowerCase();
  return (
    norm === 'web' ||
    norm.startsWith('web/') ||
    /(^|\/|[_-])web$/.test(norm) ||
    norm.startsWith('frontend/') ||
    norm === 'frontend'
  );
}

function isBackendOnlyModule(id: string): boolean {
  if (isFrontendWebModule(id)) return false;
  const norm = id.toLowerCase();
  if (/(^|\/|[_-])(shared|common|types|dto|protocol|contract)($|\/|[_-])/.test(norm)) {
    return false;
  }
  return /^(src\/(domain|server|db|runtime|cli|mcp|hooks|indexer)|server(\/|$)|backend(\/|$))/.test(
    norm,
  );
}

function sanitizeSpecToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'mod';
}

function buildSafeSpecId(prefix: string, ...parts: string[]): string {
  const joined = [prefix, ...parts.map(sanitizeSpecToken)].join(':');
  if (joined.length <= 78) return joined;
  let hash = 2166136261;
  for (let i = 0; i < joined.length; i++) {
    hash ^= joined.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${joined.slice(0, 66)}:${(hash >>> 0).toString(36)}`;
}

function classifyModuleLayer(mod: ArchModuleNode): ArchLayerKey {
  if (mod.incomingCount === 0 && mod.outgoingCount === 0) {
    return 'isolated';
  }
  if (mod.incomingCount === 0 && mod.outgoingCount > 0) {
    return 'entry';
  }
  if (mod.incomingCount > 0 && mod.outgoingCount === 0) {
    return 'foundation';
  }
  if (
    FOUNDATION_NAME_RE.test(mod.id) &&
    mod.incomingCount >= 2 &&
    mod.incomingCount >= Math.ceil(mod.outgoingCount * 1.4)
  ) {
    return 'foundation';
  }
  return 'capability';
}

function matchesSimpleScopeGlob(relPath: string, glob: string): boolean {
  const cleanPath = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const cleanGlob = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleanGlob || cleanGlob === '**' || cleanGlob === '**/*') return true;
  if (cleanGlob.endsWith('/**')) {
    const prefix = cleanGlob.slice(0, -3);
    return cleanPath === prefix || cleanPath.startsWith(`${prefix}/`);
  }
  if (!cleanGlob.includes('*')) {
    return cleanPath === cleanGlob || cleanPath.startsWith(`${cleanGlob}/`);
  }
  const escaped = cleanGlob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::GLOBSTAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::GLOBSTAR::/g, '.*');
  return new RegExp(`^${escaped}$`).test(cleanPath);
}

function evaluateRuleViolatedInSnapshot(
  rule: Rule,
  snapshot: ArchSnapshotView,
): {
  violated: boolean;
  detailCount: number;
  focusModuleId: string;
  samples: Array<{ fromFile: string; toFile?: string; line: number; specifier?: string }>;
} {
  const spec = rule.checkSpec;
  if (!spec) {
    return { violated: false, detailCount: 0, focusModuleId: '', samples: [] };
  }
  const a = spec.assert;
  if (a.kind === 'forbid_module_edge' || a.kind === 'remove_module_edge') {
    const hit = snapshot.moduleEdges.find(
      (e) => e.fromModule === a.fromModule && e.toModule === a.toModule,
    );
    if (!hit) return { violated: false, detailCount: 0, focusModuleId: a.fromModule, samples: [] };
    if (a.kind === 'forbid_module_edge' && a.allowTypeOnly && hit.runtimeCount === 0) {
      return { violated: false, detailCount: 0, focusModuleId: a.fromModule, samples: [] };
    }
    return {
      violated: true,
      detailCount: hit.fileCount,
      focusModuleId: a.fromModule,
      samples: hit.sampleFiles.map((sf) => ({
        fromFile: sf.fromFile,
        toFile: sf.toFile,
        line: sf.line,
        specifier: sf.specifier,
      })),
    };
  }
  if (a.kind === 'require_module_edge') {
    const hit = snapshot.moduleEdges.find(
      (e) => e.fromModule === a.fromModule && e.toModule === a.toModule,
    );
    return {
      violated: !hit,
      detailCount: hit ? 0 : 1,
      focusModuleId: a.fromModule,
      samples: [],
    };
  }
  if (a.kind === 'forbid_builtin_modules') {
    const globs = spec.scopeGlobs && spec.scopeGlobs.length > 0 ? spec.scopeGlobs : ['**'];
    const hits = snapshot.builtinImports.filter((bi) => {
      if (a.includeTypeImports === false && bi.typeOnly) return false;
      return globs.some((g) => matchesSimpleScopeGlob(bi.file, g));
    });
    return {
      violated: hits.length > 0,
      detailCount: hits.length,
      focusModuleId: hits[0]?.moduleId ?? '',
      samples: hits.slice(0, 5).map((bi) => ({
        fromFile: bi.file,
        line: bi.line,
        specifier: bi.specifier,
      })),
    };
  }
  return { violated: false, detailCount: 0, focusModuleId: '', samples: [] };
}

export function ProjectArchitecturePanel({
  projectKey,
  defaultBranch,
}: ProjectArchitecturePanelProps) {
  const { t, pick } = useI18n();
  const [snapshot, setSnapshot] = useState<ArchSnapshotView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{
    tone: 'ok' | 'error';
    text: string;
  } | null>(null);
  const [busyGuardrailKey, setBusyGuardrailKey] = useState<string | null>(null);

  const [selectedCheckoutId, setSelectedCheckoutId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<ArchViewTab>('layered');
  const [runtimeOnly, setRuntimeOnly] = useState(false);
  const [selectedModuleId, setSelectedModuleId] = useState<string | null>(null);
  const [queryText, setQueryText] = useState('');
  const [allEdgesOpen, setAllEdgesOpen] = useState(false);
  const [showAllIssues, setShowAllIssues] = useState(false);

  const compareParam = (defaultBranch && defaultBranch.trim()) || 'default';
  const compareDisplayLabel =
    (defaultBranch && defaultBranch.trim()) || snapshot?.compareBaseRef || 'main';

  const loadArchitecture = useCallback(
    async (opts: { forceRefresh?: boolean; silent?: boolean } = {}) => {
      if (opts.forceRefresh) setRefreshing(true);
      else if (!opts.silent) setLoading(true);
      try {
        const res = await getProjectArchitectureApi(projectKey, {
          checkoutId: selectedCheckoutId,
          compareBase: compareParam,
          includeTypeEdges: !runtimeOnly,
          refresh: opts.forceRefresh === true,
        });
        setSnapshot(res);
        setError(null);
      } catch (err) {
        setError(describeError(err).text);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [projectKey, selectedCheckoutId, compareParam, runtimeOnly],
  );

  useEffect(() => {
    setSelectedCheckoutId(null);
    setSelectedModuleId(null);
    setQueryText('');
    setActiveTab('layered');
    setActionNotice(null);
    setAllEdgesOpen(false);
    setShowAllIssues(false);
  }, [projectKey]);

  useEffect(() => {
    void loadArchitecture();
  }, [loadArchitecture]);

  const layerByModule = useMemo(() => {
    const map = new Map<string, ArchLayerKey>();
    if (!snapshot) return map;
    for (const mod of snapshot.modules) {
      map.set(mod.id, classifyModuleLayer(mod));
    }
    return map;
  }, [snapshot]);

  const hasAnyTypeEdges = useMemo(() => {
    if (!snapshot) return false;
    return runtimeOnly || snapshot.moduleEdges.some((e) => e.typeOnlyCount > 0);
  }, [snapshot, runtimeOnly]);

  const activeEdgeForbidSet = useMemo(() => {
    const set = new Set<string>();
    if (!snapshot) return set;
    for (const r of snapshot.activeGuardrailRules) {
      const a = r.checkSpec?.assert;
      if (a && (a.kind === 'forbid_module_edge' || a.kind === 'remove_module_edge')) {
        set.add(`${a.fromModule}->${a.toModule}`);
      }
    }
    return set;
  }, [snapshot]);

  const ruleStatusMap = useMemo(() => {
    const map = new Map<number, ReturnType<typeof evaluateRuleViolatedInSnapshot>>();
    if (!snapshot) return map;
    for (const rule of snapshot.activeGuardrailRules) {
      map.set(rule.id, evaluateRuleViolatedInSnapshot(rule, snapshot));
    }
    return map;
  }, [snapshot]);

  const healthIssues = useMemo((): ArchHealthIssue[] => {
    if (!snapshot) return [];
    const issues: ArchHealthIssue[] = [];

    // 1. Active guardrail violations
    for (const rule of snapshot.activeGuardrailRules) {
      const res = ruleStatusMap.get(rule.id);
      if (res?.violated) {
        issues.push({
          id: `rule-${rule.id}`,
          severity: 'danger',
          kind: 'guardrail_violation',
          sortRank: 0,
          title: pick(
            `Guardrail RULE-${rule.id} violated: ${rule.checkSpec?.title || rule.title}`,
            `违反生效架构护栏 RULE-${rule.id}：${rule.checkSpec?.title || rule.title}`,
          ),
          detail: pick(
            `${res.detailCount} violating reference(s) detected in current workspace; enforced items will be blocked from auto-commit.`,
            `当前工作树存在 ${res.detailCount} 处违规引用；开启约束验收的事项将被自动阻断提交。`,
          ),
          focusModuleId: res.focusModuleId,
          samples: res.samples,
        });
      }
    }

    // 2. Mutual cyclic dependencies (A <-> B)
    const edgeByKey = new Map<string, ArchModuleEdge>();
    for (const e of snapshot.moduleEdges) {
      edgeByKey.set(`${e.fromModule}->${e.toModule}`, e);
    }
    const seenPairs = new Set<string>();
    for (const e of snapshot.moduleEdges) {
      if (e.fromModule === e.toModule) continue;
      const pairKey =
        e.fromModule < e.toModule
          ? `${e.fromModule}::${e.toModule}`
          : `${e.toModule}::${e.fromModule}`;
      if (seenPairs.has(pairKey)) continue;
      const reverse = edgeByKey.get(`${e.toModule}->${e.fromModule}`);
      if (!reverse) continue;
      seenPairs.add(pairKey);

      const weaker = e.fileCount <= reverse.fileCount ? e : reverse;
      const stronger = weaker === e ? reverse : e;
      const alreadyGuarded = activeEdgeForbidSet.has(`${weaker.fromModule}->${weaker.toModule}`);

      const touchesVirtualEntry =
        /(^|\/)entry$/i.test(e.fromModule) || /(^|\/)entry$/i.test(e.toModule);

      issues.push({
        id: `cycle-${pairKey}`,
        severity: 'warn',
        kind: 'cycle',
        sortRank: (touchesVirtualEntry ? 3000 : 2000) + Math.min(weaker.fileCount, 900),
        title: pick(
          `Bidirectional cycle: ${stronger.fromModule} ⇄ ${stronger.toModule}`,
          `双向循环依赖：${stronger.fromModule} ⇄ ${stronger.toModule}`,
        ),
        detail: pick(
          `${stronger.fromModule} -> ${stronger.toModule} (${stronger.fileCount} refs) and reverse ${weaker.fromModule} -> ${weaker.toModule} (${weaker.fileCount} refs). Mutual coupling tangles edits and prevents clean extraction.`,
          `${stronger.fromModule} 引用 ${stronger.toModule}（${stronger.fileCount} 处），同时被反向引用（${weaker.fileCount} 处）。互相耦合会导致改一边牵连另一边，建议断开较薄弱的反向边。`,
        ),
        focusModuleId: weaker.fromModule,
        samples: weaker.sampleFiles.map((sf) => ({
          fromFile: sf.fromFile,
          toFile: sf.toFile,
          line: sf.line,
          specifier: sf.specifier,
        })),
        ...(!alreadyGuarded
          ? {
              suggestedGuardrail: {
                label: pick(
                  `Forbid ${weaker.fromModule} -> ${weaker.toModule}`,
                  `禁止 ${weaker.fromModule} → ${weaker.toModule}`,
                ),
                spec: {
                  id: buildSafeSpecId('break-cycle', weaker.fromModule, weaker.toModule),
                  title: pick(
                    `Break cycle: forbid ${weaker.fromModule} -> ${weaker.toModule}`,
                    `解耦循环依赖：禁止 ${weaker.fromModule} → ${weaker.toModule}`,
                  ),
                  scopeGlobs: [`${weaker.fromModule}/**`],
                  assert: {
                    kind: 'forbid_module_edge',
                    fromModule: weaker.fromModule,
                    toModule: weaker.toModule,
                  },
                },
              },
            }
          : {}),
      });
    }

    // 3. Cross-stack / upward boundary leaks
    for (const e of snapshot.moduleEdges) {
      const fromIsWeb = isFrontendWebModule(e.fromModule);
      const toIsBackend = isBackendOnlyModule(e.toModule);
      const fromLayer = layerByModule.get(e.fromModule);
      const toLayer = layerByModule.get(e.toModule);
      const isBaseToEntry = fromLayer === 'foundation' && toLayer === 'entry';

      if (!fromIsWeb || !toIsBackend) {
        if (!isBaseToEntry) continue;
      }
      if (activeEdgeForbidSet.has(`${e.fromModule}->${e.toModule}`)) continue;

      const leakTitle =
        fromIsWeb && toIsBackend
          ? pick(
              `Cross-stack boundary leak: frontend ${e.fromModule} -> backend ${e.toModule} (${e.fileCount} ref(s))`,
              `前后端跨栈越界：前端 ${e.fromModule} 直接引用后端 ${e.toModule}（${e.fileCount} 处）`,
            )
          : pick(
              `Upward layer inversion: foundation ${e.fromModule} -> entry ${e.toModule} (${e.fileCount} ref(s))`,
              `分层逆向依赖：核心底座 ${e.fromModule} 反向引用顶层入口 ${e.toModule}（${e.fileCount} 处）`,
            );
      const leakDetail =
        fromIsWeb && toIsBackend
          ? pick(
              'Frontend code imports internal backend modules directly instead of going through shared types/contracts, risking Node-only transitive bundle breaks.',
              '前端组件直接穿过了共享契约层引用服务端内部模块，极易把仅服务端可用的依赖带入浏览器包，建议下沉纯函数或类型到共享层。',
            )
          : pick(
              'A foundation module imports a top-level entry module, inverting the dependency hierarchy.',
              '底层公共底座反向引用了顶层业务入口，破坏了自顶向下的单向分层架构。',
            );

      issues.push({
        id: `leak-${e.fromModule}->${e.toModule}`,
        severity: 'warn',
        kind: 'layer_leak',
        sortRank: 1000 + Math.min(e.fileCount, 900),
        title: leakTitle,
        detail: leakDetail,
        focusModuleId: e.fromModule,
        samples: e.sampleFiles.map((sf) => ({
          fromFile: sf.fromFile,
          toFile: sf.toFile,
          line: sf.line,
          specifier: sf.specifier,
        })),
        suggestedGuardrail: {
          label: pick(
            `Forbid ${e.fromModule} -> ${e.toModule}`,
            `设为禁令：禁止 ${e.fromModule} → ${e.toModule}`,
          ),
          spec: {
            id: buildSafeSpecId('no-leak', e.fromModule, e.toModule),
            title: pick(
              `Forbid cross-layer import ${e.fromModule} -> ${e.toModule}`,
              `禁止跨层越界引用 ${e.fromModule} → ${e.toModule}`,
            ),
            scopeGlobs: [`${e.fromModule}/**`],
            assert: {
              kind: 'forbid_module_edge',
              fromModule: e.fromModule,
              toModule: e.toModule,
            },
          },
        },
      });
    }

    issues.sort((a, b) => a.sortRank - b.sortRank);
    return issues;
  }, [snapshot, ruleStatusMap, activeEdgeForbidSet, layerByModule, pick]);

  const handleEnableGuardrail = async (spec: ArchCheckSpec) => {
    setBusyGuardrailKey(spec.id);
    setActionNotice(null);
    try {
      const res = await createProjectArchGuardrailApi(projectKey, { checkSpec: spec });
      setActionNotice({
        tone: 'ok',
        text: res.created
          ? pick(
              `Enabled guardrail RULE-${res.rule.id}: ${res.rule.title}. Future enforced AI runs violating this boundary will be blocked automatically.`,
              `已启用架构硬护栏 RULE-${res.rule.id}：${res.rule.title}。后续开启约束验收的 AI 任务若越界将被自动拦截。`,
            )
          : pick(
              `Guardrail RULE-${res.rule.id} is already active.`,
              `架构护栏 RULE-${res.rule.id} 已处于生效状态。`,
            ),
      });
      await loadArchitecture({ silent: true });
    } catch (err) {
      setActionNotice({ tone: 'error', text: describeError(err).text });
    } finally {
      setBusyGuardrailKey(null);
    }
  };

  const handleRetireGuardrail = async (rule: Rule) => {
    setBusyGuardrailKey(`retire:${rule.id}`);
    setActionNotice(null);
    try {
      await retireRuleApi(rule.id, {
        reason: 'Retired from Project Architecture panel',
      });
      setActionNotice({
        tone: 'ok',
        text: pick(
          `Disabled guardrail RULE-${rule.id}.`,
          `已停用架构护栏 RULE-${rule.id}。`,
        ),
      });
      await loadArchitecture({ silent: true });
    } catch (err) {
      setActionNotice({ tone: 'error', text: describeError(err).text });
    } finally {
      setBusyGuardrailKey(null);
    }
  };

  const filteredModules = useMemo(() => {
    if (!snapshot) return [];
    const q = queryText.trim().toLowerCase();
    return snapshot.modules.filter((m) => {
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.rootDir.toLowerCase().includes(q) ||
        (m.topicTitle ?? '').toLowerCase().includes(q)
      );
    });
  }, [snapshot, queryText]);

  const swimlanes = useMemo(() => {
    const groups: Record<ArchLayerKey, ArchModuleNode[]> = {
      entry: [],
      capability: [],
      foundation: [],
      isolated: [],
    };
    for (const mod of filteredModules) {
      const layer = layerByModule.get(mod.id) ?? 'capability';
      groups[layer].push(mod);
    }
    const sortByWeight = (a: ArchModuleNode, b: ArchModuleNode) =>
      b.incomingCount + b.outgoingCount - (a.incomingCount + a.outgoingCount) ||
      b.fileCount - a.fileCount ||
      a.id.localeCompare(b.id);
    groups.entry.sort(sortByWeight);
    groups.capability.sort(sortByWeight);
    groups.foundation.sort(sortByWeight);
    groups.isolated.sort((a, b) => b.fileCount - a.fileCount || a.id.localeCompare(b.id));
    return groups;
  }, [filteredModules, layerByModule]);

  const focusRelations = useMemo(() => {
    const callers = new Map<string, ArchModuleEdge>();
    const callees = new Map<string, ArchModuleEdge>();
    if (!snapshot || !selectedModuleId) {
      return { callers, callees, callerEdges: [] as ArchModuleEdge[], calleeEdges: [] as ArchModuleEdge[] };
    }
    for (const e of snapshot.moduleEdges) {
      if (e.toModule === selectedModuleId && e.fromModule !== selectedModuleId) {
        callers.set(e.fromModule, e);
      }
      if (e.fromModule === selectedModuleId && e.toModule !== selectedModuleId) {
        callees.set(e.toModule, e);
      }
    }
    const callerEdges = [...callers.values()].sort((a, b) => b.fileCount - a.fileCount);
    const calleeEdges = [...callees.values()].sort((a, b) => b.fileCount - a.fileCount);
    return { callers, callees, callerEdges, calleeEdges };
  }, [snapshot, selectedModuleId]);

  const selectedModuleNode = useMemo(
    () => snapshot?.modules.find((m) => m.id === selectedModuleId) ?? null,
    [snapshot, selectedModuleId],
  );

  const filteredAllEdges = useMemo((): ArchModuleEdge[] => {
    if (!snapshot) return [];
    const q = queryText.trim().toLowerCase();
    return snapshot.moduleEdges
      .filter((edge) => {
        if (!q) return true;
        return (
          edge.fromModule.toLowerCase().includes(q) ||
          edge.toModule.toLowerCase().includes(q) ||
          edge.sampleFiles.some(
            (sf) => sf.fromFile.toLowerCase().includes(q) || sf.toFile.toLowerCase().includes(q),
          )
        );
      })
      .sort((a, b) => b.fileCount - a.fileCount || a.fromModule.localeCompare(b.fromModule));
  }, [snapshot, queryText]);

  const branchDeltaEdges = useMemo(() => {
    if (!snapshot) return { added: [] as ArchModuleEdge[], removed: [] as ArchModuleEdge[] };
    const q = queryText.trim().toLowerCase();
    const matchQuery = (edge: ArchModuleEdge) => {
      if (!q) return true;
      return (
        edge.fromModule.toLowerCase().includes(q) ||
        edge.toModule.toLowerCase().includes(q) ||
        edge.sampleFiles.some(
          (sf) => sf.fromFile.toLowerCase().includes(q) || sf.toFile.toLowerCase().includes(q),
        )
      );
    };
    return {
      added: (snapshot.addedModuleEdges ?? []).filter(matchQuery),
      removed: (snapshot.removedModuleEdges ?? []).filter(matchQuery),
    };
  }, [snapshot, queryText]);

  const totalAddedCount = snapshot?.addedModuleEdges?.length ?? 0;
  const totalRemovedCount = snapshot?.removedModuleEdges?.length ?? 0;
  const totalDeltaCount = totalAddedCount + totalRemovedCount;
  const checkouts = snapshot?.checkouts ?? [];

  const describeModuleStats = (mod: ArchModuleNode, layer: ArchLayerKey): string => {
    const filePart = pick(`${mod.fileCount} files`, `${mod.fileCount} 文件`);
    if (layer === 'isolated') {
      return `${filePart} · ${pick('standalone', '独立无耦合')}`;
    }
    if (mod.incomingCount === 0) {
      return `${filePart} · ${pick(`top entry · uses ${mod.outgoingCount}`, `顶层入口 · 依赖 ${mod.outgoingCount} 个`)}`;
    }
    if (mod.outgoingCount === 0) {
      return `${filePart} · ${pick(`used by ${mod.incomingCount} · zero-dep base`, `被 ${mod.incomingCount} 个使用 · 零外调底座`)}`;
    }
    return `${filePart} · ${pick(
      `used by ${mod.incomingCount} · uses ${mod.outgoingCount}`,
      `被 ${mod.incomingCount} 个使用 · 依赖 ${mod.outgoingCount} 个`,
    )}`;
  };

  const renderEdgeCard = (
    edge: ArchModuleEdge,
    opts: { allowLockReverse?: boolean; keyPrefix?: string } = {},
  ) => {
    const edgeKey = `${opts.keyPrefix ?? 'e'}:${edge.fromModule}->${edge.toModule}:${edge.change ?? 'u'}`;
    const directForbidden = activeEdgeForbidSet.has(`${edge.fromModule}->${edge.toModule}`);
    const reverseForbidden = activeEdgeForbidSet.has(`${edge.toModule}->${edge.fromModule}`);
    const reverseExists =
      snapshot?.moduleEdges.some(
        (e) => e.fromModule === edge.toModule && e.toModule === edge.fromModule,
      ) ?? false;

    const directSpec: ArchCheckSpec = {
      id: buildSafeSpecId('forbid', edge.fromModule, edge.toModule),
      title: pick(
        `Forbid ${edge.fromModule} -> ${edge.toModule}`,
        `禁止 ${edge.fromModule} → ${edge.toModule} 依赖`,
      ),
      scopeGlobs: [`${edge.fromModule}/**`],
      assert: {
        kind: 'forbid_module_edge',
        fromModule: edge.fromModule,
        toModule: edge.toModule,
      },
    };

    const reverseSpec: ArchCheckSpec = {
      id: buildSafeSpecId('one-way', edge.toModule, edge.fromModule),
      title: pick(
        `Forbid reverse ${edge.toModule} -> ${edge.fromModule}`,
        `锁死单向边界：禁止 ${edge.toModule} 反向依赖 ${edge.fromModule}`,
      ),
      scopeGlobs: [`${edge.toModule}/**`],
      assert: {
        kind: 'forbid_module_edge',
        fromModule: edge.toModule,
        toModule: edge.fromModule,
      },
    };

    return (
      <li
        key={edgeKey}
        className={`arch-edge-card${edge.change === 'added' ? ' is-added' : edge.change === 'removed' ? ' is-removed' : ''}`}
      >
        <details>
          <summary className="arch-edge-summary">
            <div className="arch-edge-pair mono">
              <strong>{edge.fromModule}</strong>
              <span className="arch-arrow">→</span>
              <strong>{edge.toModule}</strong>
              {edge.change === 'added' ? (
                <span className="arch-change-pill is-added">{pick('+Added', '+新增依赖')}</span>
              ) : edge.change === 'removed' ? (
                <span className="arch-change-pill is-removed">{pick('-Decoupled', '-已解耦')}</span>
              ) : null}
              {directForbidden ? (
                <span className="arch-change-pill is-removed">
                  {pick('Violates Guardrail', '已触犯禁令')}
                </span>
              ) : null}
            </div>

            <div className="arch-edge-metrics">
              <span className="mono">
                {pick(`${edge.fileCount} file ref(s)`, `${edge.fileCount} 处文件引用`)}
              </span>
              {edge.typeOnlyCount > 0 ? (
                <span className="muted mono">
                  ({edge.runtimeCount} val / {edge.typeOnlyCount} type)
                </span>
              ) : null}

              {edge.change !== 'removed' ? (
                <span
                  className="arch-edge-actions"
                  onClick={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                  }}
                >
                  {opts.allowLockReverse && !reverseExists && !reverseForbidden ? (
                    <button
                      type="button"
                      className="arch-mini-action"
                      disabled={busyGuardrailKey !== null}
                      title={pick(
                        `Keep one-way: forbid ${edge.toModule} -> ${edge.fromModule}`,
                        `保持单向依赖：禁止 ${edge.toModule} 反向引用 ${edge.fromModule}`,
                      )}
                      onClick={() => void handleEnableGuardrail(reverseSpec)}
                    >
                      {t('arch.guardrail.lockOneWay')}
                    </button>
                  ) : null}
                  {!directForbidden ? (
                    <button
                      type="button"
                      className="arch-mini-action is-warn"
                      disabled={busyGuardrailKey !== null}
                      title={pick(
                        `Create active guardrail forbidding ${edge.fromModule} -> ${edge.toModule}`,
                        `创建项目级禁令护栏：禁止 ${edge.fromModule} 引用 ${edge.toModule}`,
                      )}
                      onClick={() => void handleEnableGuardrail(directSpec)}
                    >
                      {t('arch.guardrail.forbidEdge')}
                    </button>
                  ) : null}
                </span>
              ) : null}
            </div>
          </summary>

          {edge.sampleFiles.length > 0 ? (
            <ul className="arch-sample-files mono">
              {edge.sampleFiles.map((sf, idx) => (
                <li key={`${sf.fromFile}-${sf.toFile}-${idx}`}>
                  <span>
                    {sf.fromFile}:{sf.line}
                  </span>
                  <span className="arch-arrow">→</span>
                  <span>{sf.toFile}</span>
                  {sf.typeOnly ? <span className="arch-type-tag">type</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </details>
      </li>
    );
  };

  const layerConfigs: Array<{
    key: ArchLayerKey;
    title: string;
    desc: string;
    toneClass: string;
  }> = [
    {
      key: 'entry',
      title: t('arch.layer.entry.title'),
      desc: t('arch.layer.entry.desc'),
      toneClass: 'is-entry',
    },
    {
      key: 'capability',
      title: t('arch.layer.capability.title'),
      desc: t('arch.layer.capability.desc'),
      toneClass: 'is-capability',
    },
    {
      key: 'foundation',
      title: t('arch.layer.foundation.title'),
      desc: t('arch.layer.foundation.desc'),
      toneClass: 'is-foundation',
    },
    {
      key: 'isolated',
      title: t('arch.layer.isolated.title'),
      desc: t('arch.layer.isolated.desc'),
      toneClass: 'is-isolated',
    },
  ];

  const nonEmptyLayers = layerConfigs.filter((lc) => swimlanes[lc.key].length > 0);

  return (
    <section className="proj-panel arch-intra-panel" aria-label={t('arch.intraRepo.title')}>
      <header className="proj-panel-head arch-intra-head">
        <div className="proj-panel-title">
          <span className="hub-dot hub-dot-accent" aria-hidden="true" />
          <h2>{t('arch.intraRepo.title')}</h2>
          {snapshot ? (
            <span className="hub-count mono">
              {pick(
                `${snapshot.modules.length} modules · ${snapshot.moduleEdges.length} links · ${snapshot.fileCount} files`,
                `${snapshot.modules.length} 个模块 · ${snapshot.moduleEdges.length} 条跨模块调用 · ${snapshot.fileCount} 源码文件`,
              )}
            </span>
          ) : null}
        </div>

        <div className="arch-toolbar">
          {checkouts.length > 0 ? (
            <label className="arch-select-wrap">
              <span className="arch-toolbar-label">{t('arch.checkout.label')}</span>
              <select
                className="input arch-checkout-select mono"
                value={selectedCheckoutId ?? snapshot?.checkoutId ?? checkouts[0]?.id ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  setSelectedCheckoutId(val === '' ? null : Number(val));
                  setSelectedModuleId(null);
                }}
              >
                {checkouts.map((co) => {
                  const tag = co.isManagedWorktree
                    ? 'worktree'
                    : co.kind === 'clone'
                      ? pick('primary', '主工作区')
                      : co.kind;
                  const dirtyPart =
                    co.dirtyCount > 0
                      ? pick(` · ${co.dirtyCount} dirty`, ` · ${co.dirtyCount} 未提交`)
                      : '';
                  return (
                    <option key={co.id} value={co.id}>
                      [{tag}] {co.branch || 'detached'}
                      {co.headSha ? ` @ ${co.headSha.slice(0, 7)}` : ''}
                      {dirtyPart}
                    </option>
                  );
                })}
              </select>
            </label>
          ) : null}

          {hasAnyTypeEdges ? (
            <label className="arch-check-toggle">
              <input
                type="checkbox"
                checked={runtimeOnly}
                onChange={(e) => setRuntimeOnly(e.target.checked)}
              />
              <span>{t('arch.runtimeOnly')}</span>
            </label>
          ) : null}

          <input
            type="search"
            className="input arch-filter-input"
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder={pick('Search module or file…', '搜模块名或引用文件…')}
            aria-label={pick('Search module or file', '搜模块名或引用文件')}
          />

          <button
            type="button"
            className="hub-chip-btn"
            disabled={loading || refreshing}
            onClick={() => void loadArchitecture({ forceRefresh: true })}
          >
            {refreshing ? pick('Scanning…', '扫描中…') : t('arch.rescan')}
          </button>
        </div>
      </header>

      <div className="proj-panel-body">
        {error ? (
          <p className="notice notice-error" role="alert">
            {error}
          </p>
        ) : loading && !snapshot ? (
          <p className="muted">{t('app.loading')}</p>
        ) : !snapshot || snapshot.fileCount === 0 ? (
          <p className="hub-empty">
            {pick(
              'No recognizable source or project modules scanned in the selected workspace.',
              '当前选中的工作树中未扫描到可识别的源码或工程模块。',
            )}
          </p>
        ) : (
          <>
            {actionNotice ? (
              <div
                className={`arch-action-toast ${actionNotice.tone === 'error' ? 'is-error' : 'is-ok'}`}
                role="status"
              >
                <span>{actionNotice.text}</span>
                <button
                  type="button"
                  className="hub-inline-link"
                  onClick={() => setActionNotice(null)}
                >
                  {pick('Dismiss', '关闭')}
                </button>
              </div>
            ) : null}

            {/* 1. Architecture Health & Automated Smell Diagnosis */}
            {healthIssues.length === 0 ? (
              <div className="arch-health-banner is-clean">
                <span className="arch-health-icon" aria-hidden="true">
                  ✓
                </span>
                <div className="arch-health-copy">
                  <div className="arch-health-main">
                    <strong>{t('arch.health.clean')}</strong>
                    <span className="arch-auto-guards-note">{t('arch.health.autoGuards')}</span>
                  </div>
                  <span className="mono arch-health-sub">
                    {pick('Branch:', '当前分支：')} {snapshot.branch || 'detached'}
                    {snapshot.headSha ? ` (${snapshot.headSha.slice(0, 7)})` : ''}
                    {snapshot.dirtyCount > 0
                      ? pick(
                          ` · ${snapshot.dirtyCount} uncommitted file(s)`,
                          ` · ${snapshot.dirtyCount} 个未提交修改`,
                        )
                      : ''}
                  </span>
                </div>
              </div>
            ) : (
              <div className="arch-issues-stack">
                <div className="arch-auto-guards-strip">
                  <span>✓ {t('arch.health.autoGuards')}</span>
                </div>
                {(showAllIssues
                  ? healthIssues
                  : healthIssues.slice(
                      0,
                      Math.max(
                        2,
                        healthIssues.filter((i) => i.severity === 'danger').length,
                      ),
                    )
                ).map((issue) => (
                  <div
                    key={issue.id}
                    className={`arch-issue-card ${issue.severity === 'danger' ? 'is-danger' : 'is-warn'}`}
                  >
                    <div className="arch-issue-head">
                      <div className="arch-issue-title-wrap">
                        <span className="arch-issue-badge">
                          {issue.kind === 'guardrail_violation'
                            ? pick('Violation', '护栏违例')
                            : issue.kind === 'cycle'
                              ? pick('Cycle', '循环依赖')
                              : pick('Boundary Leak', '跨层越界')}
                        </span>
                        <strong>{issue.title}</strong>
                      </div>
                      <div className="arch-issue-actions">
                        {issue.focusModuleId ? (
                          <button
                            type="button"
                            className="hub-chip-btn"
                            onClick={() => {
                              setActiveTab('layered');
                              setSelectedModuleId(issue.focusModuleId);
                            }}
                          >
                            {pick('Inspect module', '定位模块影响面')}
                          </button>
                        ) : null}
                        {issue.suggestedGuardrail ? (
                          <button
                            type="button"
                            className="hub-chip-btn is-active-gate"
                            disabled={busyGuardrailKey !== null}
                            onClick={() =>
                              void handleEnableGuardrail(issue.suggestedGuardrail!.spec)
                            }
                          >
                            {issue.suggestedGuardrail.label}
                          </button>
                        ) : null}
                      </div>
                    </div>
                    <p className="arch-issue-detail">{issue.detail}</p>
                    {issue.samples.length > 0 ? (
                      <ul className="arch-issue-samples mono">
                        {issue.samples.slice(0, 3).map((s, idx) => (
                          <li key={`${s.fromFile}-${s.line}-${idx}`}>
                            <span>
                              {s.fromFile}:{s.line}
                            </span>
                            <span className="arch-arrow">→</span>
                            <span>{s.toFile || s.specifier}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ))}
                {healthIssues.length >
                Math.max(2, healthIssues.filter((i) => i.severity === 'danger').length) ? (
                  <button
                    type="button"
                    className="arch-issues-more-btn"
                    onClick={() => setShowAllIssues((curr) => !curr)}
                  >
                    {showAllIssues
                      ? pick(
                          `Collapse extra architecture warnings`,
                          `收起其余架构风险诊断 ▴`,
                        )
                      : pick(
                          `Show ${healthIssues.length - Math.max(2, healthIssues.filter((i) => i.severity === 'danger').length)} more architecture warning(s) ▾`,
                          `展开其余 ${healthIssues.length - Math.max(2, healthIssues.filter((i) => i.severity === 'danger').length)} 项架构风险诊断（循环依赖 / 越界引用）▾`,
                        )}
                  </button>
                ) : null}
              </div>
            )}

            {/* 2. Custom Project Hard Guardrails (only shown when user added custom rules) */}
            {snapshot.activeGuardrailRules.length > 0 ? (
              <div className="arch-guardrail-bar">
                <span className="arch-guardrail-label">
                  {pick('Custom Hard Guardrails:', '自定义架构禁令：')}
                </span>
                {snapshot.activeGuardrailRules.map((rule) => {
                  const st = ruleStatusMap.get(rule.id);
                  const violated = Boolean(st?.violated);
                  return (
                    <span
                      key={rule.id}
                      className={`arch-guardrail-pill mono ${violated ? 'is-violated' : 'is-passing'}`}
                      title={rule.action}
                    >
                      <span>{violated ? '✕' : '✓'}</span>
                      <span>
                        RULE-{rule.id} · {rule.checkSpec?.title || rule.title}
                      </span>
                      <button
                        type="button"
                        className="arch-guardrail-remove"
                        disabled={busyGuardrailKey !== null}
                        title={pick(
                          `Disable guardrail RULE-${rule.id}`,
                          `停用护栏 RULE-${rule.id}`,
                        )}
                        aria-label={pick(
                          `Disable guardrail RULE-${rule.id}`,
                          `停用护栏 RULE-${rule.id}`,
                        )}
                        onClick={() => void handleRetireGuardrail(rule)}
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
              </div>
            ) : null}

            {/* 3. Segmented View Switch: Layered Swimlanes vs Branch Structural Delta */}
            <div className="arch-view-bar">
              <div className="arch-seg-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'layered'}
                  className={`arch-seg-tab${activeTab === 'layered' ? ' is-active' : ''}`}
                  onClick={() => setActiveTab('layered')}
                >
                  <span>{t('arch.view.layered')}</span>
                  <span className="arch-seg-badge mono">{snapshot.modules.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'changes'}
                  className={`arch-seg-tab${activeTab === 'changes' ? ' is-active' : ''}`}
                  onClick={() => setActiveTab('changes')}
                >
                  <span>
                    {t('arch.view.changes')} ({pick('vs', '对比')} {compareDisplayLabel})
                  </span>
                  <span
                    className={`arch-seg-badge mono${totalDeltaCount > 0 ? ' has-delta' : ''}`}
                  >
                    {totalDeltaCount > 0
                      ? `+${totalAddedCount} / -${totalRemovedCount}`
                      : '0'}
                  </span>
                </button>
              </div>

              {activeTab === 'layered' ? (
                <span className="arch-flow-hint">
                  {selectedModuleId ? (
                    <button
                      type="button"
                      className="hub-inline-link"
                      onClick={() => setSelectedModuleId(null)}
                    >
                      {pick(
                        `Clear module focus (${selectedModuleId})`,
                        `取消聚焦（显示全部模块：${selectedModuleId}）`,
                      )}
                    </button>
                  ) : (
                    pick(
                      'Click any module card to highlight its callers, dependencies, and exact file:line imports.',
                      '点击任意模块卡片，即刻高亮谁在调用它、它依赖谁，并展开具体引用文件与行号。',
                    )
                  )}
                </span>
              ) : null}
            </div>

            {activeTab === 'layered' ? (
              <>
                <div className="arch-swimlane-stack">
                  {nonEmptyLayers.map((layer, layerIdx) => {
                    const mods = swimlanes[layer.key];
                    const compactIsolated = layer.key === 'isolated' && mods.length > 6;
                    return (
                      <div key={layer.key} className="arch-swimlane-group">
                        <div className={`arch-swimlane ${layer.toneClass}`}>
                          <div className="arch-swimlane-head">
                            <div className="arch-swimlane-title">
                              <h3>{layer.title}</h3>
                              <span className="hub-count mono">{mods.length}</span>
                            </div>
                            <span className="arch-swimlane-desc">{layer.desc}</span>
                          </div>

                          <div
                            className={`arch-module-cards${compactIsolated ? ' is-compact' : ''}`}
                          >
                            {mods.map((mod) => {
                              const isSelected = selectedModuleId === mod.id;
                              const callerEdge = focusRelations.callers.get(mod.id);
                              const calleeEdge = focusRelations.callees.get(mod.id);
                              const isMutual = Boolean(callerEdge && calleeEdge);
                              const isDimmed =
                                Boolean(selectedModuleId) &&
                                !isSelected &&
                                !callerEdge &&
                                !calleeEdge;

                              const stateClass = isSelected
                                ? ' is-selected'
                                : isMutual
                                  ? ' is-mutual'
                                  : callerEdge
                                    ? ' is-caller'
                                    : calleeEdge
                                      ? ' is-callee'
                                      : isDimmed
                                        ? ' is-dimmed'
                                        : '';

                              return (
                                <button
                                  key={mod.id}
                                  type="button"
                                  className={`arch-mod-card${stateClass}`}
                                  onClick={() =>
                                    setSelectedModuleId((curr) =>
                                      curr === mod.id ? null : mod.id,
                                    )
                                  }
                                >
                                  <div className="arch-mod-card-top">
                                    <code className="mono arch-module-id">{mod.id}</code>
                                    <div className="arch-mod-badges">
                                      {isSelected ? (
                                        <span className="arch-rel-pill is-focus">
                                          {pick('Focused', '当前选中')}
                                        </span>
                                      ) : isMutual ? (
                                        <span className="arch-rel-pill is-mutual">
                                          {pick('⇄ Mutual', '⇄ 双向互调')}
                                        </span>
                                      ) : callerEdge ? (
                                        <span className="arch-rel-pill is-caller">
                                          {pick(
                                            `↖ Caller (${callerEdge.fileCount})`,
                                            `↖ 调用方 (${callerEdge.fileCount} 处)`,
                                          )}
                                        </span>
                                      ) : calleeEdge ? (
                                        <span className="arch-rel-pill is-callee">
                                          {pick(
                                            `↘ Uses (${calleeEdge.fileCount})`,
                                            `↘ 依赖项 (${calleeEdge.fileCount} 处)`,
                                          )}
                                        </span>
                                      ) : null}
                                      {mod.activeRuleIds.length > 0 ? (
                                        <span
                                          className="arch-rule-dot"
                                          title={pick(
                                            `Protected by ${mod.activeRuleIds.map((id) => `RULE-${id}`).join(', ')}`,
                                            `受架构护栏保护：${mod.activeRuleIds.map((id) => `RULE-${id}`).join(', ')}`,
                                          )}
                                        >
                                          {pick(
                                            `${mod.activeRuleIds.length} Guard`,
                                            `${mod.activeRuleIds.length} 护栏`,
                                          )}
                                        </span>
                                      ) : null}
                                    </div>
                                  </div>
                                  <div className="arch-mod-card-meta">
                                    <span>{describeModuleStats(mod, layer.key)}</span>
                                    {mod.topicTitle ? (
                                      <span className="arch-mod-topic"> · {mod.topicTitle}</span>
                                    ) : null}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {layerIdx < nonEmptyLayers.length - 1 &&
                        nonEmptyLayers[layerIdx + 1]?.key !== 'isolated' ? (
                          <div className="arch-layer-connector" aria-hidden="true">
                            <span>
                              {pick(
                                '↓ Intended one-way dependency flow (upper calls lower)',
                                '↓ 正常单向调用流向（上层依赖下层，下层不反向引用上层）',
                              )}
                            </span>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                {/* Focused Module Blast Radius & File:Line Inspector */}
                {selectedModuleNode ? (
                  <div className="arch-focus-inspector">
                    <div className="arch-focus-head">
                      <div>
                        <h3>
                          {pick('Impact & Dependency Inspector: ', '模块影响面与引用明细：')}
                          <code className="mono">{selectedModuleNode.id}</code>
                        </h3>
                        <p className="arch-focus-sub">
                          {pick(
                            `Editing ${selectedModuleNode.id} affects ${focusRelations.callerEdges.length} upstream caller module(s); it directly depends on ${focusRelations.calleeEdges.length} downstream module(s).`,
                            `修改 ${selectedModuleNode.id} 时可能波及 ${focusRelations.callerEdges.length} 个上游调用模块；它自身直接依赖 ${focusRelations.calleeEdges.length} 个下游模块。`,
                          )}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="hub-chip-btn"
                        onClick={() => setSelectedModuleId(null)}
                      >
                        {pick('Close focus', '收起明细')}
                      </button>
                    </div>

                    <div className="arch-grid">
                      <div className="arch-col">
                        <div className="arch-col-head">
                          <h3>
                            {pick(
                              `↖ Who calls ${selectedModuleNode.id} (Blast Radius)`,
                              `↖ 谁在调用 ${selectedModuleNode.id}（改动波及面）`,
                            )}
                          </h3>
                          <span className="muted mono">{focusRelations.callerEdges.length}</span>
                        </div>
                        {focusRelations.callerEdges.length === 0 ? (
                          <p className="muted proj-rel-empty">
                            {pick(
                              'No intra-repo modules import this module (top-level entry or standalone).',
                              '仓内没有其他模块反向引用它（属于顶层入口或独立模块）。',
                            )}
                          </p>
                        ) : (
                          <ul className="arch-edge-list">
                            {focusRelations.callerEdges.map((edge) =>
                              renderEdgeCard(edge, { allowLockReverse: true, keyPrefix: 'in' }),
                            )}
                          </ul>
                        )}
                      </div>

                      <div className="arch-col">
                        <div className="arch-col-head">
                          <h3>
                            {pick(
                              `↘ What ${selectedModuleNode.id} depends on`,
                              `↘ ${selectedModuleNode.id} 依赖了哪些模块`,
                            )}
                          </h3>
                          <span className="muted mono">{focusRelations.calleeEdges.length}</span>
                        </div>
                        {focusRelations.calleeEdges.length === 0 ? (
                          <p className="muted proj-rel-empty">
                            {pick(
                              'Zero outgoing intra-repo dependencies (pure foundation / standalone).',
                              '不依赖仓内任何其他模块（纯底层底座或独立服务）。',
                            )}
                          </p>
                        ) : (
                          <ul className="arch-edge-list">
                            {focusRelations.calleeEdges.map((edge) =>
                              renderEdgeCard(edge, { allowLockReverse: true, keyPrefix: 'out' }),
                            )}
                          </ul>
                        )}
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* Collapsible Full Cross-Module Edges Directory (auto-opens when searching) */}
                {snapshot.moduleEdges.length > 0 ? (
                  <details
                    className="arch-all-edges-box"
                    open={allEdgesOpen || queryText.trim().length > 0}
                    onToggle={(e) =>
                      setAllEdgesOpen((e.currentTarget as HTMLDetailsElement).open)
                    }
                  >
                    <summary className="arch-all-edges-summary">
                      <span>
                        {pick(
                          `All cross-module dependency links (${filteredAllEdges.length})`,
                          `查看全部跨模块调用明细（共 ${filteredAllEdges.length} 条，点击可展开具体代码行或设禁令）`,
                        )}
                      </span>
                    </summary>
                    {filteredAllEdges.length === 0 ? (
                      <p className="muted proj-rel-empty">
                        {pick('No matching cross-module edges.', '当前搜索词下无匹配的跨模块依赖。')}
                      </p>
                    ) : (
                      <ul className="arch-edge-list arch-all-edges-list">
                        {filteredAllEdges.map((edge) =>
                          renderEdgeCard(edge, { allowLockReverse: true, keyPrefix: 'all' }),
                        )}
                      </ul>
                    )}
                  </details>
                ) : null}
              </>
            ) : (
              /* Branch Architecture Delta View: ONLY +Added and -Removed edges! */
              <div className="arch-delta-view">
                {!snapshot.compareBaseSha ? (
                  <p className="muted proj-rel-empty">
                    {pick(
                      `Base branch '${compareDisplayLabel}' could not be resolved in this workspace.`,
                      `当前工作树中未能解析基准分支 ${compareDisplayLabel}。`,
                    )}
                  </p>
                ) : totalDeltaCount === 0 ? (
                  <div className="arch-delta-empty">
                    <strong>
                      {pick(
                        `Zero cross-module structural changes vs ${compareDisplayLabel} (merge-base ${snapshot.compareBaseSha.slice(0, 7)})`,
                        `与基准分支 ${compareDisplayLabel}（分叉基准 ${snapshot.compareBaseSha.slice(0, 7)}）相比，当前工作树（${snapshot.branch || 'detached'}）没有新增或移除任何跨模块依赖关系。`,
                      )}
                    </strong>
                    <p className="muted">
                      {checkouts.length > 1
                        ? pick(
                            'Tip: switch the Workspace selector at top-right to inspect an active feature worktree.',
                            '提示：可在右上角「工作树」下拉框切换正在开发的功能分支 Worktree，查看 AI 改动引入的新增跨模块耦合。',
                          )
                        : pick(
                            'Internal file edits stayed within existing module boundaries.',
                            '所有改动均收敛在既有模块边界内部，架构拓扑保持稳定。',
                          )}
                    </p>
                  </div>
                ) : (
                  <div className="arch-grid">
                    <div className="arch-col">
                      <div className="arch-col-head">
                        <h3 className="arch-diff-add">
                          {pick(
                            `+ Newly Introduced Couplings (${branchDeltaEdges.added.length})`,
                            `+ 本分支新增的跨模块依赖（${branchDeltaEdges.added.length} 条）`,
                          )}
                        </h3>
                      </div>
                      {branchDeltaEdges.added.length === 0 ? (
                        <p className="muted proj-rel-empty">
                          {pick(
                            'No new cross-module dependencies added.',
                            '本分支未引入新的跨模块依赖。',
                          )}
                        </p>
                      ) : (
                        <ul className="arch-edge-list">
                          {branchDeltaEdges.added.map((edge) =>
                            renderEdgeCard(edge, { allowLockReverse: false, keyPrefix: 'add' }),
                          )}
                        </ul>
                      )}
                    </div>

                    <div className="arch-col">
                      <div className="arch-col-head">
                        <h3 className="arch-diff-rem">
                          {pick(
                            `- Removed / Decoupled Links (${branchDeltaEdges.removed.length})`,
                            `- 本分支已解除的跨模块耦合（${branchDeltaEdges.removed.length} 条）`,
                          )}
                        </h3>
                      </div>
                      {branchDeltaEdges.removed.length === 0 ? (
                        <p className="muted proj-rel-empty">
                          {pick(
                            'No existing cross-module dependencies removed.',
                            '本分支未移除既有跨模块依赖。',
                          )}
                        </p>
                      ) : (
                        <ul className="arch-edge-list">
                          {branchDeltaEdges.removed.map((edge) =>
                            renderEdgeCard(edge, { allowLockReverse: false, keyPrefix: 'rem' }),
                          )}
                        </ul>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 4. Low-prominence Scan Coverage Disclosure */}
            {snapshot.coverageGaps.length > 0 ? (
              <details className="arch-gaps-disclosure">
                <summary>
                  {pick(
                    `Static scan notes: ${snapshot.coverageGaps.length} dynamic/skipped reference(s)`,
                    `静态扫描说明：${snapshot.coverageGaps.length} 处动态路径或跳过文件（不影响常规静态依赖分析）`,
                  )}
                </summary>
                <ul className="arch-sample-files mono">
                  {snapshot.coverageGaps.slice(0, 20).map((g, idx) => (
                    <li key={`${g.path}-${idx}`}>
                      <span>
                        {g.path}
                        {g.line ? `:${g.line}` : ''}
                      </span>
                      <span className="muted">
                        [{g.reason}]{g.detail ? ` ${g.detail}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
