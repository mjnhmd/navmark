import { useCallback, useEffect, useMemo, useState } from 'react';
import { pickLaunchCheckout, projectLaunchInstruction } from '../../../src/shared/launchLinks';
import type { LaunchTarget, TrustedCommandSpec } from '../../../src/shared/types';
import {
  describeError,
  getProject,
  getProjectKnowledge,
  probeProjectTrustedCommandsApi,
  updateProjectTrustedCommandsApi,
  type KnowledgeSourceSummary,
  type PluginLaunchTargetOption,
  type ProjectDetailResponse,
} from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { DocReaderModal, type DocReaderTarget } from '../components/DocReaderModal';
import { EmptyState } from '../components/EmptyState';
import { GitBrowser } from '../components/GitBrowser';
import { Icon } from '../components/Icon';
import { LaunchButtons } from '../components/LaunchButtons';
import { ProjectItems, type ProjectItemsScope } from '../components/ProjectItems';
import { ProjectKnowledge, type KnowledgeViewMode } from '../components/ProjectKnowledge';
import { ProjectOverviewCard } from '../components/ProjectOverviewCard';
import { ProjectRelations, groupProjectRelations } from '../components/ProjectRelations';
import { ProjectRepoLink } from '../components/ProjectRepoLink';
import { formatTime, projectLabel } from '../format';
import { useI18n } from '../i18n';
import { isBlocked } from '../labels';
import type { ProjectTab } from '../route';
import { PlanetAnchor, useSpace } from '../universe/context';
import { projectNodeId } from '../universe/model';

export interface ProjectPageProps {
  projectKey: string;
  docId?: number | null;
  tab?: ProjectTab;
  activeItemId: string | null;
  onOpen: (id: string) => void;
  onNavigate: (to: string) => void;
  onNotice?: (message: string) => void;
  launchTargets?: LaunchTarget[];
  pluginLaunchTargets?: PluginLaunchTargetOption[];
}

function pickKeyProjectDocs(docs: KnowledgeSourceSummary[]): KnowledgeSourceSummary[] {
  const priority = (doc: KnowledgeSourceSummary): number => {
    const lower = doc.path.toLowerCase();
    if (lower === 'readme.md') return 0;
    if (lower === 'architecture.md') return 1;
    if (lower === 'claude.md') return 2;
    if (lower === 'agents.md') return 3;
    if (doc.category === 'rule') return 4;
    if (doc.category === 'feature') return 5;
    if (doc.category === 'design') return 6;
    return 9;
  };
  return docs
    .filter((d) => d.category !== 'agent' && d.category !== 'vendor')
    .sort((a, b) => {
      const diff = priority(a) - priority(b);
      if (diff !== 0) return diff;
      return a.path.localeCompare(b.path);
    })
    .slice(0, 4);
}

export function ProjectPage({
  projectKey,
  docId,
  tab = 'work',
  onOpen,
  onNavigate,
  onNotice,
  launchTargets = [],
  pluginLaunchTargets,
}: ProjectPageProps) {
  const { locale, t, pick } = useI18n();
  const { data, revision } = useSpace();
  const [project, setProject] = useState<ProjectDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyDocs, setKeyDocs] = useState<KnowledgeSourceSummary[]>([]);
  const [totalDocsCount, setTotalDocsCount] = useState<number>(0);
  const [docTarget, setDocTarget] = useState<DocReaderTarget | null>(null);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [probingCommands, setProbingCommands] = useState(false);

  // Cross-tab quick actions
  const [itemScopeRequest, setItemScopeRequest] = useState<{
    scope: ProjectItemsScope;
    seq: number;
  } | null>(null);
  const [kbModeRequest, setKbModeRequest] = useState<{
    mode: KnowledgeViewMode;
    seq: number;
  } | null>(null);

  // Code tab local filters
  const [branchQuery, setBranchQuery] = useState('');
  const [branchLinkedOnly, setBranchLinkedOnly] = useState(false);
  const [staleCheckoutsOpen, setStaleCheckoutsOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      setProject(await getProject(projectKey));
      setError(null);
    } catch (err) {
      setError(describeError(err).text);
    }
  }, [projectKey]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  useEffect(() => {
    const scroller = document.querySelector('.route-surface-readable');
    if (scroller instanceof HTMLElement) scroller.scrollTop = 0;
  }, [tab]);

  useEffect(() => {
    let cancelled = false;
    void getProjectKnowledge(projectKey)
      .then((res) => {
        if (cancelled) return;
        setTotalDocsCount(res.docs.length);
        setKeyDocs(pickKeyProjectDocs(res.docs));
      })
      .catch(() => {
        if (!cancelled) {
          setTotalDocsCount(0);
          setKeyDocs([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectKey, revision]);

  const projectNameMap = useMemo(
    () => new Map(data.projects.map((entry) => [entry.projectKey, projectLabel(entry)])),
    [data.projects],
  );

  const groupedRelations = useMemo(
    () => (project ? groupProjectRelations(project.relations, project.projectKey, projectNameMap) : []),
    [project, projectNameMap],
  );

  const switchTab = useCallback(
    (nextTab: ProjectTab) => {
      const base = `/projects/${encodeURIComponent(projectKey)}`;
      onNavigate(nextTab === 'work' ? base : `${base}?tab=${nextTab}`);
    },
    [onNavigate, projectKey],
  );

  const copyText = async (token: string, text: string, label: string) => {
    const ok = await writeBrowserClipboard(text);
    if (ok) {
      setCopiedToken(token);
      onNotice?.(pick(`Copied ${label}`, `已复制${label}`));
      window.setTimeout(() => {
        setCopiedToken((curr) => (curr === token ? null : curr));
      }, 1500);
    } else {
      onNotice?.(pick('Copy failed', '复制失败，请手动复制'));
    }
  };

  const handleProbeAndAdoptCommands = async () => {
    if (!project) return;
    setProbingCommands(true);
    try {
      const probed = await probeProjectTrustedCommandsApi(projectKey);
      if (probed.candidates.length === 0) {
        onNotice?.(
          pick(
            'No candidate package/Makefile/Cargo commands detected in checkout',
            '未在检出目录探测到候选命令（package.json / Cargo.toml / Makefile）',
          ),
        );
        return;
      }
      const existing = project.trustedCommands ?? [];
      const mergedMap = new Map<string, TrustedCommandSpec>();
      for (const c of existing) {
        mergedMap.set(`${c.kind}:${c.cwdRel ?? ''}:${c.executable}:${c.args.join(' ')}`, c);
      }
      for (const c of probed.candidates) {
        mergedMap.set(`${c.kind}:${c.cwdRel ?? ''}:${c.executable}:${c.args.join(' ')}`, c);
      }
      const next = [...mergedMap.values()];
      await updateProjectTrustedCommandsApi(projectKey, next);
      await load();
      onNotice?.(
        pick(
          `Saved ${next.length} trusted command(s) for host-attested verification`,
          `已保存 ${next.length} 条可信验证命令（可用于 navmark verify 证明）`,
        ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setProbingCommands(false);
    }
  };

  if (!project) {
    return (
      <div className="page">
        {error ? (
          <EmptyState
            kind="remote-unknown"
            title={pick('Unable to load project', '暂时无法读取项目')}
            hint={error}
            actionLabel={t('app.reconnect')}
            onAction={() => void load()}
          />
        ) : (
          <p className="muted">{t('app.loading')}</p>
        )}
      </div>
    );
  }

  const requirements = project.items.filter((i) => i.kind === 'requirement');
  const bugs = project.items.filter((i) => i.kind === 'bug');
  const blockedCount = project.items.filter((i) => isBlocked(i)).length;

  const launchCheckout = pickLaunchCheckout(project.checkouts);
  const activeCheckouts = project.checkouts.filter((c) => c.exists && c.state === 'ok');
  const inactiveCheckouts = project.checkouts.filter((c) => !c.exists || c.state !== 'ok');
  const primaryCheckout =
    activeCheckouts.find((c) => c.kind === 'clone') ??
    activeCheckouts[0] ??
    launchCheckout ??
    null;
  const defaultBranch =
    primaryCheckout?.defaultBranch ??
    project.checkouts.find((c) => c.defaultBranch)?.defaultBranch ??
    null;

  const activeBranches = project.activeBranches ?? [];
  const activeRules = project.activeRules ?? [];
  const activeRuleCount = project.activeRuleCount ?? activeRules.length;
  const trustedCommands = project.trustedCommands ?? [];

  const branchNeedle = branchQuery.trim().toLowerCase();
  const filteredBranches = activeBranches.filter((br) => {
    if (branchLinkedOnly && br.itemIds.length === 0) return false;
    if (
      branchNeedle &&
      !`${br.branchName} ${br.itemIds.join(' ')}`.toLowerCase().includes(branchNeedle)
    ) {
      return false;
    }
    return true;
  });

  const fallbackOverview = pick(
    `${projectLabel(project)} tracks ${requirements.length} requirement(s) and ${bugs.length} bug(s), with ${groupedRelations.length} linked repo(s). ${
      project.itemOpen
        ? `${project.itemOpen} item(s) currently active${blockedCount ? ` (${blockedCount} blocked)` : ''}.`
        : 'No active items right now.'
    }`,
    `${projectLabel(project)}已登记 ${requirements.length} 个需求、${bugs.length} 个 Bug，与 ${groupedRelations.length} 个仓库关联。${
      project.itemOpen
        ? `目前有 ${project.itemOpen} 项工作在办${blockedCount ? `，其中 ${blockedCount} 项等待解阻` : ''}。`
        : '当前没有进行中的事项。'
    }`,
  );

  return (
    <div className="page project-detail-page project-cockpit-page">
      <header className="proj-header-card">
        <div className="proj-header-main">
          <div className="proj-header-top">
            <PlanetAnchor id={projectNodeId(projectKey)} size={38} />

            <div className="proj-header-identity">
              <div className="proj-header-eyebrow">
                <button
                  type="button"
                  className="proj-back-btn"
                  onClick={() => onNavigate('/projects')}
                >
                  <Icon name="back" size={14} />
                  {t('atlas.directoryView')}
                </button>
                <span className="proj-eyebrow-sep" aria-hidden="true">/</span>
                <span className="eyebrow">PROJECT · {project.repo.toUpperCase()}</span>
                {project.pinned ? (
                  <span className="relationship-pill">{pick('Pinned', '置顶')}</span>
                ) : null}
                {project.archived ? (
                  <span className="relationship-pill">{pick('Archived', '已归档')}</span>
                ) : null}
              </div>

              <h1>{projectLabel(project)}</h1>

              <div className="proj-header-meta">
                {primaryCheckout ? (
                  <span className="proj-meta-item proj-meta-path">
                    <code className="mono proj-meta-code" title={primaryCheckout.path}>
                      {primaryCheckout.path}
                    </code>
                    <button
                      type="button"
                      className="hub-chip-btn"
                      onClick={() =>
                        void copyText(
                          'proj-path',
                          primaryCheckout.path,
                          pick('local path', '本地路径'),
                        )
                      }
                    >
                      {copiedToken === 'proj-path' ? t('common.copied') : t('common.copy')}
                    </button>
                  </span>
                ) : (
                  <span className="proj-meta-item muted">
                    {pick('Remote record only (no local checkout)', '仅远端登记（本机无有效检出）')}
                  </span>
                )}

                {defaultBranch ? (
                  <span className="proj-meta-item">
                    {pick('Branch', '默认分支')}{' '}
                    <code className="mono project-ws-branch">{defaultBranch}</code>
                  </span>
                ) : null}

                <span className="proj-meta-item">
                  {pick('Checkouts', '有效检出')}{' '}
                  <strong className="mono">{activeCheckouts.length}</strong>
                </span>

                <span className="proj-meta-item">
                  {pick('Observed', '同步')}{' '}
                  <span className="mono">{formatTime(project.refsObservedAt)}</span>
                </span>
              </div>
            </div>

            <div className="proj-header-actions">
              <ProjectRepoLink repoUrl={project.repoUrl} />
              <LaunchButtons
                mode="menu"
                targets={launchTargets}
                pluginTargets={pluginLaunchTargets}
                projectKey={projectKey}
                instruction={projectLaunchInstruction(
                  {
                    projectKey,
                    label: projectLabel(project),
                    cwd: launchCheckout?.path ?? null,
                  },
                  locale,
                )}
                cwd={launchCheckout?.path ?? null}
                subjectLabel={projectLabel(project)}
                onNotice={onNotice}
              />
            </div>
          </div>
        </div>

        <nav
          className="proj-ws-tabs"
          role="tablist"
          aria-label={pick('Project workspace tabs', '项目工作区切换')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'work'}
            className={`proj-ws-tab${tab === 'work' ? ' is-active' : ''}`}
            onClick={() => switchTab('work')}
          >
            <span>{pick('Work', '事项推进')}</span>
            <span className="proj-tab-count mono">{project.itemOpen}</span>
            {blockedCount > 0 ? (
              <span
                className="proj-tab-danger mono"
                title={pick('Filter blocked items', '聚焦阻塞事项')}
                onClick={(e) => {
                  e.stopPropagation();
                  if (tab !== 'work') switchTab('work');
                  setItemScopeRequest((prev) => ({ scope: 'blocked', seq: (prev?.seq ?? 0) + 1 }));
                }}
              >
                {blockedCount} {t('status.blocked')}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'knowledge'}
            className={`proj-ws-tab${tab === 'knowledge' ? ' is-active' : ''}`}
            onClick={() => switchTab('knowledge')}
          >
            <span>{pick('Knowledge & Rules', '知识与规则')}</span>
            <span className="proj-tab-count mono">{totalDocsCount}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'code'}
            className={`proj-ws-tab${tab === 'code' ? ' is-active' : ''}`}
            onClick={() => switchTab('code')}
          >
            <span>{pick('Code & Env', '代码与环境')}</span>
            <span className="proj-tab-count mono">
              {activeBranches.length} {pick('branches', '分支')}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'relations'}
            className={`proj-ws-tab${tab === 'relations' ? ' is-active' : ''}`}
            onClick={() => switchTab('relations')}
          >
            <span>{pick('Relations & Profile', '关系与档案')}</span>
            <span className="proj-tab-count mono">{groupedRelations.length}</span>
          </button>
        </nav>
      </header>

      {tab === 'work' ? (
        <div className="project-cockpit-grid">
          <div className="project-main-col">
            <ProjectOverviewCard overview={project.overview} fallbackText={fallbackOverview} />
            <ProjectItems
              items={project.items}
              onOpen={onOpen}
              itemBranches={project.itemBranches}
              trackerBaseUrl={project.trackerBaseUrl}
              repoUrl={project.repoUrl}
              scopeRequest={itemScopeRequest}
              onNotice={onNotice}
            />
          </div>

          <aside
            className="project-rail-col"
            aria-label={pick('Project Quick Context', '项目上下文快捷入口')}
          >
            <section className="hub-card" aria-label={pick('Key Entry Docs', '核心入口文档')}>
              <header className="hub-card-head">
                <div className="hub-card-title-group">
                  <span className="hub-dot hub-dot-ok" aria-hidden="true" />
                  <h2>{pick('Key Docs', '核心入口文档')}</h2>
                </div>
                <button
                  type="button"
                  className="proj-rail-link"
                  onClick={() => {
                    setKbModeRequest((prev) => ({ mode: 'docs', seq: (prev?.seq ?? 0) + 1 }));
                    switchTab('knowledge');
                  }}
                >
                  {pick(`All ${totalDocsCount} →`, `全部 ${totalDocsCount} →`)}
                </button>
              </header>
              {keyDocs.length === 0 ? (
                <p className="hub-empty">
                  {pick('No indexed core docs yet', '暂无已入库核心文档')}
                </p>
              ) : (
                <ul className="proj-rail-list">
                  {keyDocs.map((doc) => {
                    const title = doc.headings[0] || doc.path.split('/').at(-1) || doc.path;
                    return (
                      <li key={doc.sourceId}>
                        <button
                          type="button"
                          className="proj-rail-row-btn"
                          title={doc.path}
                          onClick={() =>
                            setDocTarget({
                              sourceId: doc.sourceId,
                              title,
                              path: doc.path,
                              projectKey,
                            })
                          }
                        >
                          <span className="proj-rail-row-main">
                            <span className="proj-rail-row-name">{title}</span>
                            <code className="mono proj-rail-row-sub">{doc.path}</code>
                          </span>
                          <span className="proj-rail-action-text">{pick('Read', '阅读')}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="hub-card" aria-label={pick('Recent Active Branches', '最近活跃分支')}>
              <header className="hub-card-head">
                <div className="hub-card-title-group">
                  <span className="hub-dot hub-dot-purple" aria-hidden="true" />
                  <h2>{pick('Active Branches', '最近活跃分支')}</h2>
                </div>
                <button
                  type="button"
                  className="proj-rail-link"
                  onClick={() => switchTab('code')}
                >
                  {pick(`All ${activeBranches.length} →`, `全部 ${activeBranches.length} →`)}
                </button>
              </header>
              {activeBranches.length === 0 ? (
                <p className="hub-empty">
                  {pick('No active branches observed', '暂未采集到活跃分支')}
                </p>
              ) : (
                <ul className="proj-rail-list">
                  {activeBranches.slice(0, 4).map((br) => {
                    const copyKey = `rail-br-${br.branchName}`;
                    const copied = copiedToken === copyKey;
                    return (
                      <li key={br.branchName} className="proj-rail-row">
                        <div className="proj-rail-row-main">
                          <code className="mono proj-rail-row-name" title={br.branchName}>
                            {br.branchName}
                          </code>
                          <span className="proj-rail-row-sub">
                            {br.itemIds.length > 0
                              ? br.itemIds.join(' · ')
                              : br.isDefault
                                ? pick('Default branch', '默认分支')
                                : pick('No linked items', '无关联单号')}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="hub-chip-btn"
                          onClick={() =>
                            void copyText(copyKey, br.branchName, pick('branch name', '分支名'))
                          }
                        >
                          {copied ? t('common.copied') : t('common.copy')}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="hub-card" aria-label={pick('Related Repositories', '上下游仓库')}>
              <header className="hub-card-head">
                <div className="hub-card-title-group">
                  <span className="hub-dot hub-dot-accent" aria-hidden="true" />
                  <h2>{pick('Related Repos', '上下游仓库')}</h2>
                  {groupedRelations.length > 0 ? (
                    <span className="hub-count mono">{groupedRelations.length}</span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="proj-rail-link"
                  onClick={() => switchTab('relations')}
                >
                  {pick('Topology →', '拓扑详情 →')}
                </button>
              </header>
              {groupedRelations.length === 0 ? (
                <p className="hub-empty">
                  {pick('No upstream/downstream relations registered', '暂未登记上下游关联仓库')}
                </p>
              ) : (
                <ul className="proj-rail-list">
                  {groupedRelations.slice(0, 5).map((rel) => (
                    <li key={`${rel.direction}-${rel.peerKey}`}>
                      <button
                        type="button"
                        className="proj-rail-row-btn"
                        title={rel.peerKey}
                        onClick={() => onNavigate(`/projects/${encodeURIComponent(rel.peerKey)}`)}
                      >
                        <span
                          className={`proj-dir-badge ${
                            rel.direction === 'depended_by'
                              ? 'is-in'
                              : rel.direction === 'depends_on'
                                ? 'is-out'
                                : 'is-shared'
                          }`}
                        >
                          {rel.direction === 'depended_by'
                            ? pick('← Used by', '← 被依赖')
                            : rel.direction === 'depends_on'
                              ? pick('Depends →', '依赖 →')
                              : pick('Shared ↔', '同业务 ↔')}
                        </span>
                        <span className="proj-rail-row-main">
                          <span className="proj-rail-row-name">{rel.peerName}</span>
                          {rel.labels.length > 0 ? (
                            <span className="proj-rail-row-sub">{rel.labels.join(' · ')}</span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {activeRuleCount > 0 ? (
              <section className="hub-card proj-rail-compact-card" aria-label={t('evolution.rules')}>
                <div className="hub-card-title-group">
                  <span className="hub-dot hub-dot-orange" aria-hidden="true" />
                  <h2>{t('evolution.rules')}</h2>
                  <span className="hub-count mono">{activeRuleCount}</span>
                </div>
                <button
                  type="button"
                  className="proj-rail-link"
                  onClick={() => {
                    setKbModeRequest((prev) => ({ mode: 'rules', seq: (prev?.seq ?? 0) + 1 }));
                    switchTab('knowledge');
                  }}
                >
                  {pick('View rules →', '查看规则 →')}
                </button>
              </section>
            ) : null}
          </aside>
        </div>
      ) : null}

      {tab === 'knowledge' ? (
        <ProjectKnowledge
          projectKey={projectKey}
          focusSourceId={docId ?? null}
          activeRules={activeRules}
          activeRuleCount={activeRuleCount}
          modeRequest={kbModeRequest}
          onRulePropagationUpdated={(ruleId, propagation) =>
            setProject((prev) =>
              prev
                ? {
                    ...prev,
                    activeRules: prev.activeRules?.map((r) =>
                      r.id === ruleId ? { ...r, propagation } : r,
                    ),
                  }
                : prev,
            )
          }
          onNotice={onNotice}
        />
      ) : null}

      {tab === 'code' ? (
        <div className="proj-code-view">
          <div className="proj-code-top-grid">
            <section className="proj-panel" aria-label={pick('Active Branches', '活跃分支')}>
              <header className="proj-panel-head">
                <div className="proj-panel-title">
                  <span className="hub-dot hub-dot-purple" aria-hidden="true" />
                  <h2>{pick('Active Branches', '活跃分支')}</h2>
                  <span className="hub-count mono">
                    {project.totalBranchCount && project.totalBranchCount > activeBranches.length
                      ? `${activeBranches.length}/${project.totalBranchCount}`
                      : activeBranches.length}
                  </span>
                </div>
                {activeBranches.length > 0 ? (
                  <div className="proj-code-filter-tools">
                    <button
                      type="button"
                      className={`project-filter-pill${branchLinkedOnly ? ' is-active' : ''}`}
                      aria-pressed={branchLinkedOnly}
                      onClick={() => setBranchLinkedOnly((v) => !v)}
                    >
                      {pick('Linked only', '仅看关联事项')}
                    </button>
                    <input
                      type="search"
                      className="project-items-search proj-branch-search"
                      value={branchQuery}
                      onChange={(e) => setBranchQuery(e.target.value)}
                      placeholder={pick('Filter branch…', '过滤分支…')}
                      aria-label={pick('Filter active branches', '过滤活跃分支')}
                    />
                  </div>
                ) : null}
              </header>
              <div className="proj-panel-body">
                {filteredBranches.length === 0 ? (
                  <p className="hub-empty">
                    {activeBranches.length === 0
                      ? pick('No active branch observations yet.', '暂未采集到活跃分支记录。')
                      : pick('No branches match the current filter.', '当前过滤条件下无匹配分支。')}
                  </p>
                ) : (
                  <ul className="proj-branch-list">
                    {filteredBranches.map((br) => {
                      const copyKey = `code-br-${br.branchName}`;
                      const copied = copiedToken === copyKey;
                      return (
                        <li key={br.branchName} className="hub-branch-row">
                          <div className="hub-branch-top">
                            <code className="mono hub-branch-name" title={br.branchName}>
                              {br.branchName}
                            </code>
                            <div className="hub-row-actions">
                              <button
                                type="button"
                                className="hub-chip-btn"
                                onClick={() =>
                                  void copyText(
                                    copyKey,
                                    br.branchName,
                                    pick('branch name', '分支名'),
                                  )
                                }
                              >
                                {copied ? t('common.copied') : t('common.copy')}
                              </button>
                              {br.branchUrl ? (
                                <a
                                  className="hub-chip-link"
                                  href={br.branchUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {pick('Branch ↗', '分支 ↗')}
                                </a>
                              ) : null}
                              {br.compareUrl ? (
                                <a
                                  className="hub-chip-link hub-chip-diff"
                                  href={br.compareUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  Diff ↗
                                </a>
                              ) : null}
                            </div>
                          </div>
                          <div className="hub-branch-meta">
                            {br.isDefault ? (
                              <span className="hub-mini-pill hub-pill-accent">
                                {pick('Default', '默认')}
                              </span>
                            ) : null}
                            {br.headSha ? (
                              <code className="mono proj-branch-sha">{br.headSha.slice(0, 8)}</code>
                            ) : null}
                            {br.itemIds.map((id) => (
                              <button
                                key={id}
                                type="button"
                                className="hub-inline-link mono"
                                onClick={() => onOpen(id)}
                              >
                                {id}
                              </button>
                            ))}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </section>

            <div className="proj-code-side-stack">
              <section
                className="proj-panel"
                aria-label={pick('Trusted Verification Commands', '可信验证命令')}
              >
                <header className="proj-panel-head">
                  <div className="proj-panel-title">
                    <span className="hub-dot hub-dot-ok" aria-hidden="true" />
                    <h2>{pick('Trusted Commands', '可信验证命令')}</h2>
                    {trustedCommands.length > 0 ? (
                      <span className="hub-count mono">{trustedCommands.length}</span>
                    ) : null}
                  </div>
                  {primaryCheckout ? (
                    <button
                      type="button"
                      className="hub-chip-btn"
                      disabled={probingCommands}
                      onClick={() => void handleProbeAndAdoptCommands()}
                    >
                      {probingCommands
                        ? pick('Probing…', '探测中…')
                        : pick('Auto-detect', '自动探测')}
                    </button>
                  ) : null}
                </header>
                <div className="proj-panel-body">
                  {trustedCommands.length === 0 ? (
                    <p className="hub-empty">
                      {pick(
                        'No trusted test/typecheck commands configured yet. Click Auto-detect or run `navmark project commands probe` to enable host-attested verification.',
                        '尚未配置可信测试/类型检查命令。点击「自动探测」或运行 `navmark project commands probe` 即可启用宿主执行证明。',
                      )}
                    </p>
                  ) : (
                    <ul className="proj-cmd-list">
                      {trustedCommands.map((spec, idx) => {
                        const cmdText = [spec.executable, ...spec.args].join(' ');
                        const copyCmd = spec.cwdRel ? `cd ${spec.cwdRel} && ${cmdText}` : cmdText;
                        const copyKey = `cmd-${idx}`;
                        return (
                          <li key={`${spec.kind}-${spec.cwdRel ?? ''}-${idx}`} className="proj-cmd-card">
                            <div className="proj-cmd-top">
                              <strong className="proj-cmd-label">
                                {spec.label || cmdText}
                              </strong>
                              <div className="proj-cmd-badges">
                                <span className="hub-mini-pill">{spec.kind}</span>
                                {spec.cwdRel ? (
                                  <code className="mono proj-cmd-cwd" title={spec.cwdRel}>
                                    {spec.cwdRel}
                                  </code>
                                ) : null}
                              </div>
                            </div>
                            <div className="proj-cmd-line">
                              <code className="mono">$ {cmdText}</code>
                              <button
                                type="button"
                                className="hub-chip-btn"
                                onClick={() =>
                                  void copyText(copyKey, copyCmd, pick('command', '验证命令'))
                                }
                              >
                                {copiedToken === copyKey ? t('common.copied') : t('common.copy')}
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </section>

              <section className="proj-panel" aria-label={pick('Local Checkouts', '本地检出目录')}>
                <header className="proj-panel-head">
                  <div className="proj-panel-title">
                    <span className="hub-dot hub-dot-accent" aria-hidden="true" />
                    <h2>{pick('Local Checkouts', '本地检出目录')}</h2>
                    <span className="hub-count mono">
                      {pick(`${activeCheckouts.length} active`, `${activeCheckouts.length} 有效`)}
                    </span>
                  </div>
                  {inactiveCheckouts.length > 0 ? (
                    <button
                      type="button"
                      className="hub-chip-btn"
                      aria-expanded={staleCheckoutsOpen}
                      onClick={() => setStaleCheckoutsOpen((v) => !v)}
                    >
                      {staleCheckoutsOpen
                        ? pick('Hide stale', '收起失效')
                        : pick(`+${inactiveCheckouts.length} stale`, `+${inactiveCheckouts.length} 已失效`)}
                    </button>
                  ) : null}
                </header>
                <div className="proj-panel-body">
                  {activeCheckouts.length === 0 ? (
                    <p className="hub-empty">
                      {pick('No active checkout on this machine.', '当前机器上没有有效检出目录。')}
                    </p>
                  ) : (
                    <ul className="proj-checkout-list">
                      {activeCheckouts.map((c) => {
                        const copyKey = `ck-${c.id}`;
                        return (
                          <li
                            key={c.id}
                            className={`proj-rail-row${c.kind === 'clone' ? ' is-primary-clone' : ''}`}
                          >
                            <div className="proj-rail-row-main">
                              <code className="mono proj-rail-row-name" title={c.path}>
                                {c.path}
                              </code>
                              <span className="proj-rail-row-sub">
                                {c.kind === 'clone' ? pick('Primary clone', '主仓库') : c.kind} ·{' '}
                                {c.defaultBranch || pick('unknown', '未知')}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="hub-chip-btn"
                              onClick={() =>
                                void copyText(copyKey, c.path, pick('checkout path', '检出路径'))
                              }
                            >
                              {copiedToken === copyKey ? t('common.copied') : t('common.copy')}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {staleCheckoutsOpen && inactiveCheckouts.length > 0 ? (
                    <div className="proj-stale-checkouts">
                      <div className="proj-stale-label">
                        {pick(
                          `Stale checkouts (${inactiveCheckouts.length})`,
                          `历史已失效检出（${inactiveCheckouts.length}）`,
                        )}
                      </div>
                      <ul className="proj-checkout-list">
                        {inactiveCheckouts.map((c) => (
                          <li key={c.id} className="proj-rail-row is-stale">
                            <div className="proj-rail-row-main">
                              <code className="mono proj-rail-row-sub" title={c.path}>
                                {c.path}
                              </code>
                            </div>
                            <span className="hub-mini-pill">{c.state}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              </section>
            </div>
          </div>

          <section className="proj-panel" id="project-git" aria-label={pick('Git History', 'Git 提交历史')}>
            <div className="proj-panel-body proj-git-body">
              <GitBrowser projectKey={projectKey} />
            </div>
          </section>
        </div>
      ) : null}

      {tab === 'relations' ? (
        <ProjectRelations project={project} defaultBranch={defaultBranch} />
      ) : null}

      <DocReaderModal
        target={docTarget}
        onClose={() => setDocTarget(null)}
        onNavigate={onNavigate}
        onNotice={onNotice}
      />
    </div>
  );
}
