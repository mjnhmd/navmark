import { useCallback, useEffect, useMemo, useState } from 'react';
import { pickLaunchCheckout, projectLaunchInstruction } from '../../../src/shared/launchLinks';
import type { LaunchTarget, TrustedCommandSpec } from '../../../src/shared/types';
import {
  describeError,
  getProject,
  getProjectKnowledge,
  getProjectTopics,
  probeProjectTrustedCommandsApi,
  updateProjectTrustedCommandsApi,
  type ItemStatus,
  type KnowledgeSourceSummary,
  type PluginLaunchTargetOption,
  type ProjectDetailResponse,
  type TopicView,
} from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { DocReaderModal, type DocReaderTarget } from '../components/DocReaderModal';
import { EmptyState } from '../components/EmptyState';
import { GitBrowser } from '../components/GitBrowser';
import { Icon } from '../components/Icon';
import { LaunchButtons } from '../components/LaunchButtons';
import { ProjectItems } from '../components/ProjectItems';
import { ProjectKnowledge } from '../components/ProjectKnowledge';
import { ProjectOverviewCard } from '../components/ProjectOverviewCard';
import { ProjectRelations } from '../components/ProjectRelations';
import { ProjectRepoLink } from '../components/ProjectRepoLink';
import { formatTime, projectLabel, shortProjectKey } from '../format';
import { useI18n } from '../i18n';
import { FILTER_STATUSES, isBlocked, kindLabel, statusLabel } from '../labels';
import { PlanetAnchor, useSpace } from '../universe/context';
import { projectNodeId } from '../universe/model';

export interface ProjectPageProps {
  projectKey: string;
  docId?: number | null;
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
    .slice(0, 6);
}

export function ProjectPage({
  projectKey,
  docId,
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
  const [topics, setTopics] = useState<TopicView[]>([]);
  const [stageFilter, setStageFilter] = useState<ItemStatus | 'blocked' | null>(null);
  const [gitOpen, setGitOpen] = useState(false);
  const [gitInitialized, setGitInitialized] = useState(false);
  const [docTarget, setDocTarget] = useState<DocReaderTarget | null>(null);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [probingCommands, setProbingCommands] = useState(false);

  const load = useCallback(async () => {
    try {
      setProject(await getProject(projectKey));
      setError(null);
    } catch (err) {
      setError(describeError(err).text);
    }
  }, [projectKey]);

  useEffect(() => {
    setStageFilter(null);
    void load();
  }, [load, revision]);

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
    void getProjectTopics(projectKey)
      .then((res) => {
        if (!cancelled) setTopics(res.topics);
      })
      .catch(() => {
        if (!cancelled) setTopics([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectKey, revision]);

  const projectNameMap = useMemo(
    () => new Map(data.projects.map((entry) => [entry.projectKey, projectLabel(entry)])),
    [data.projects],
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
      for (const c of existing) mergedMap.set(`${c.kind}:${c.executable}:${c.args.join(' ')}`, c);
      for (const c of probed.candidates) mergedMap.set(`${c.kind}:${c.executable}:${c.args.join(' ')}`, c);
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
  const openReqs = requirements.filter((i) => i.status !== 'released');
  const openBugs = bugs.filter((i) => i.status !== 'released');
  const blockedItems = project.items.filter((i) => isBlocked(i));
  const releasedCount = project.items.filter((i) => i.status === 'released').length;

  const stageCounts: Record<ItemStatus, number> = {
    developing: 0,
    pending_test: 0,
    testing: 0,
    pending_release: 0,
    released: 0,
  };
  for (const item of project.items) {
    stageCounts[item.status] += 1;
  }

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

  const labels = [...new Set(project.relations.map((r) => r.label))];
  const activeBranches = project.activeBranches ?? [];
  const activeRules = project.activeRules ?? [];
  const activeRuleCount = project.activeRuleCount ?? activeRules.length;
  const compiledTopicsCount = topics.filter((t) => Boolean(t.summary?.trim())).length;
  const trustedCommands = project.trustedCommands ?? [];

  const scrollTo = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const toggleStageFilter = (next: ItemStatus | 'blocked') => {
    setStageFilter((prev) => (prev === next ? null : next));
    scrollTo('project-items');
  };

  const fallbackOverview = pick(
    `${projectLabel(project)} tracks ${requirements.length} requirement(s) and ${bugs.length} bug(s), with ${project.relations.length} direct repository relation(s). ${
      project.itemOpen
        ? `${project.itemOpen} item(s) currently active${project.itemBlocked ? ` (${project.itemBlocked} blocked)` : ''}.`
        : 'No active items right now.'
    }`,
    `${projectLabel(project)}已登记 ${requirements.length} 个需求、${bugs.length} 个 Bug，与 ${project.relations.length} 个项目直接关联。${
      project.itemOpen
        ? `目前有 ${project.itemOpen} 项工作在办${project.itemBlocked ? `，其中 ${project.itemBlocked} 项等待解阻` : ''}。`
        : '当前没有进行中的事项。'
    }`,
  );

  return (
    <div className="page project-detail-page project-cockpit-page">
      <div className="project-topbar">
        <button type="button" className="back-link" onClick={() => onNavigate('/projects')}>
          <Icon name="back" size={16} />
          {t('atlas.directoryView')}
        </button>
        <nav
          className="project-section-nav"
          aria-label={pick('Quick section jump', '项目详情快速定位')}
        >
          <span>{pick('Jump to', '快速定位')}</span>
          <button type="button" onClick={() => scrollTo('project-overview')}>
            {pick('Overview', '项目概况')}
          </button>
          <button type="button" onClick={() => scrollTo('project-items')}>
            {pick('Items', '关联事项')} ({project.itemOpen})
          </button>
          <button type="button" onClick={() => scrollTo('project-knowledge')}>
            {pick('Knowledge', '项目知识')}
            {totalDocsCount ? ` (${totalDocsCount})` : ''}
          </button>
          <button type="button" onClick={() => scrollTo('project-relations')}>
            {pick('Relations', '项目关系')}
          </button>
          <button
            type="button"
            onClick={() => {
              setGitInitialized(true);
              setGitOpen(true);
              scrollTo('project-git');
            }}
          >
            {pick('Git History', 'Git 历史')}
          </button>
          <button
            type="button"
            onClick={() => {
              const checkouts = document.getElementById(
                'project-checkouts',
              ) as HTMLDetailsElement | null;
              if (checkouts) checkouts.open = true;
              scrollTo('project-checkouts');
            }}
          >
            {pick('Checkouts', '本地检出')} ({activeCheckouts.length})
          </button>
        </nav>
      </div>

      <header className="project-hero-card">
        <div className="project-hero-top">
          <PlanetAnchor id={projectNodeId(projectKey)} size={48} />
          <div className="project-hero-identity">
            <div className="project-hero-eyebrow-row">
              <span className="eyebrow">PROJECT / {project.repo.toUpperCase()}</span>
              {project.pinned ? (
                <span className="relationship-pill">{pick('Pinned', '置顶')}</span>
              ) : null}
              {project.archived ? (
                <span className="relationship-pill">{pick('Archived', '已归档')}</span>
              ) : null}
              {labels.map((label) => (
                <span className="relationship-pill" key={label}>
                  {label}
                </span>
              ))}
            </div>
            <h1>{projectLabel(project)}</h1>
            <code className="project-full-key mono">{project.projectKey}</code>
          </div>
          <div className="project-detail-actions">
            <ProjectRepoLink repoUrl={project.repoUrl} />
            <LaunchButtons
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

        <div className="project-workspace-strip">
          {primaryCheckout ? (
            <div className="project-ws-item project-ws-path">
              <span className="project-ws-label">{pick('Local Path', '本地目录')}</span>
              <code className="mono" title={primaryCheckout.path}>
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
            </div>
          ) : (
            <div className="project-ws-item">
              <span className="project-ws-label">{pick('Local Path', '本地目录')}</span>
              <span className="muted">
                {pick('Remote record only (no local checkout)', '仅远端登记（本机无有效检出）')}
              </span>
            </div>
          )}

          {defaultBranch ? (
            <div className="project-ws-item">
              <span className="project-ws-label">{pick('Default Branch', '默认分支')}</span>
              <code className="mono project-ws-branch">{defaultBranch}</code>
            </div>
          ) : null}

          <div className="project-ws-item">
            <span className="project-ws-label">{pick('Observed', '远端观测')}</span>
            <span className="mono project-ws-time">{formatTime(project.refsObservedAt)}</span>
          </div>
        </div>

        <div
          className="project-pulse-strip"
          aria-label={pick('Project progress summary', '项目进度总览')}
        >
          <div className="project-pulse-stats">
            <button
              type="button"
              className={`project-stat-chip${stageFilter === null ? ' is-neutral' : ''}`}
              onClick={() => {
                setStageFilter(null);
                scrollTo('project-items');
              }}
            >
              <span>{pick('Open Items', '在办事项')}</span>
              <strong className="mono">{project.itemOpen}</strong>
              <small>
                {openReqs.length} {kindLabel('requirement')} · {openBugs.length} Bug
              </small>
            </button>

            <button
              type="button"
              className={`project-stat-chip${blockedItems.length > 0 ? ' is-danger' : ''}${stageFilter === 'blocked' ? ' is-active' : ''}`}
              disabled={blockedItems.length === 0}
              onClick={() => toggleStageFilter('blocked')}
            >
              <span>{t('status.blocked')}</span>
              <strong className="mono">{blockedItems.length}</strong>
              <small>
                {blockedItems.length > 0
                  ? pick('Click to focus', '点击聚焦解阻')
                  : pick('Clear', '推进顺畅')}
              </small>
            </button>

            <button
              type="button"
              className={`project-stat-chip${stageFilter === 'released' ? ' is-active' : ''}`}
              disabled={releasedCount === 0}
              onClick={() => toggleStageFilter('released')}
            >
              <span>{t('status.released')}</span>
              <strong className="mono">{releasedCount}</strong>
              <small>{pick('Delivered', '累计交付')}</small>
            </button>

            <button
              type="button"
              className="project-stat-chip"
              onClick={() => scrollTo('project-relations')}
            >
              <span>{pick('Related Repos', '关联项目')}</span>
              <strong className="mono">{project.relations.length}</strong>
              <small>
                {activeBranches.length} {pick('active branch(es)', '活跃分支')}
              </small>
            </button>
          </div>

          {project.items.length > 0 ? (
            <div className="project-stage-track">
              <div className="project-stage-bar" role="img">
                {FILTER_STATUSES.map((st) => {
                  const count = stageCounts[st];
                  if (count === 0) return null;
                  return (
                    <span
                      key={st}
                      className={`project-stage-seg project-stage-seg-${st}`}
                      style={{ width: `${(count / project.items.length) * 100}%` }}
                      title={`${statusLabel(st)}: ${count}`}
                    />
                  );
                })}
              </div>
              <div className="project-stage-pills">
                {FILTER_STATUSES.map((st) => {
                  const count = stageCounts[st];
                  const active = stageFilter === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      disabled={count === 0}
                      className={`project-stage-pill project-stage-pill-${st}${active ? ' is-active' : ''}`}
                      onClick={() => toggleStageFilter(st)}
                    >
                      <i
                        className={`project-stage-dot project-stage-dot-${st}`}
                        aria-hidden="true"
                      />
                      <span>{statusLabel(st)}</span>
                      <strong className="mono">{count}</strong>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </header>

      <div className="project-cockpit-grid">
        <div className="project-main-col">
          <ProjectOverviewCard overview={project.overview} fallbackText={fallbackOverview} />

          <ProjectItems
            items={project.items}
            onOpen={onOpen}
            itemBranches={project.itemBranches}
            trackerBaseUrl={project.trackerBaseUrl}
            repoUrl={project.repoUrl}
            stageFilter={stageFilter}
            onClearStageFilter={() => setStageFilter(null)}
            onNotice={onNotice}
          />

          <div id="project-knowledge">
            <ProjectKnowledge projectKey={projectKey} focusSourceId={docId ?? null} />
          </div>

          <div className="project-tech-disclosures">
            <details
              className="project-git-detail"
              id="project-git"
              open={gitOpen}
              onToggle={(event) => {
                const open = event.currentTarget.open;
                setGitOpen(open);
                if (open) setGitInitialized(true);
              }}
            >
              <summary>{pick('Git History & Commits', 'Git 历史与提交记录')}</summary>
              {gitInitialized ? <GitBrowser projectKey={projectKey} /> : null}
            </details>

            <details className="checkouts" id="project-checkouts">
              <summary>
                {pick(
                  `Local Checkouts · ${activeCheckouts.length} active`,
                  `本地检出与来源信息 · ${activeCheckouts.length} 个有效`,
                )}
                {inactiveCheckouts.length > 0
                  ? pick(
                      ` (+${inactiveCheckouts.length} stale)`,
                      `（另有 ${inactiveCheckouts.length} 个已失效）`,
                    )
                  : ''}
              </summary>
              <p className="muted">
                {pick('Observed ', '远端引用观测于 ')}
                {formatTime(project.refsObservedAt)} · {pick('Last fetch ', '最近拉取 ')}
                {project.lastFetchAt
                  ? formatTime(project.lastFetchAt)
                  : pick('unknown', '未知')}
              </p>
              {activeCheckouts.length > 0 ? (
                <ul className="checkout-list">
                  {activeCheckouts.map((c) => (
                    <li key={c.id} className={c.kind === 'clone' ? 'is-primary-clone' : ''}>
                      <code>{c.path}</code>
                      <span className="muted">
                        {c.kind === 'clone' ? pick('Primary clone', '主仓库') : c.kind} ·{' '}
                        {c.defaultBranch || pick('unknown', '未知')}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">
                  {pick('No active checkout on this machine.', '当前机器上没有处于有效状态的检出目录。')}
                </p>
              )}
              {inactiveCheckouts.length > 0 ? (
                <details className="checkout-stale-group">
                  <summary>
                    {pick(
                      `Stale checkouts (${inactiveCheckouts.length})`,
                      `历史已失效检出（${inactiveCheckouts.length}）`,
                    )}
                  </summary>
                  <ul className="checkout-list">
                    {inactiveCheckouts.map((c) => (
                      <li key={c.id}>
                        <code>{c.path}</code>
                        <span className="muted">
                          {c.kind} · {c.state} · {c.defaultBranch || pick('unknown', '未知')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </details>

            <div id="project-relations">
              <ProjectRelations project={project} />
            </div>
          </div>
        </div>

        <aside className="project-rail-col" aria-label={pick('Project Quick Hub', '项目关键入口')}>
          {blockedItems.length > 0 ? (
            <section
              className="hub-card hub-card-danger"
              aria-label={pick('Blocked Items', '阻塞事项提醒')}
            >
              <header className="hub-card-head">
                <div className="hub-card-title-group">
                  <span className="hub-dot hub-dot-danger" aria-hidden="true" />
                  <h2>{pick('Needs Unblocking', '需要解阻')}</h2>
                  <span className="hub-count mono">{blockedItems.length}</span>
                </div>
              </header>
              <ul className="hub-related-list">
                {blockedItems.slice(0, 5).map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="hub-related-btn is-blocking"
                      onClick={() => onOpen(item.id)}
                    >
                      <div className="hub-related-top">
                        <code className="mono">{item.id}</code>
                        <span className="hub-mini-pill hub-pill-danger">
                          {statusLabel(item.status)}
                        </span>
                        <Icon name="arrow" size={13} />
                      </div>
                      <span className="hub-related-title">{item.title}</span>
                      {item.blockedReason ? (
                        <span className="hub-blocked-note">{item.blockedReason}</span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {/* Trusted Verification Commands Card */}
          <section
            className="hub-card"
            aria-label={pick('Trusted Verification Commands', '可信验证命令')}
          >
            <header className="hub-card-head">
              <div className="hub-card-title-group">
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
            {trustedCommands.length === 0 ? (
              <p className="hub-empty">
                {pick(
                  'No trusted test/typecheck commands configured yet. Click Auto-detect or run `navmark project commands probe` to enable host-attested verification.',
                  '尚未配置可信测试/类型检查命令。点击「自动探测」或运行 `navmark project commands probe` 即可启用宿主执行证明。',
                )}
              </p>
            ) : (
              <ul className="hub-branch-list">
                {trustedCommands.map((spec, idx) => (
                  <li key={`${spec.kind}-${idx}`} className="hub-branch-row">
                    <div className="hub-branch-top">
                      <span className="hub-mini-pill">{spec.kind}</span>
                      <code className="mono hub-branch-name">
                        {[spec.executable, ...spec.args].join(' ')}
                      </code>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="hub-card" aria-label={pick('Active Branches', '活跃分支')}>
            <header className="hub-card-head">
              <div className="hub-card-title-group">
                <span className="hub-dot hub-dot-purple" aria-hidden="true" />
                <h2>{pick('Active Branches', '活跃分支')}</h2>
                {activeBranches.length > 0 ? (
                  <span className="hub-count mono">
                    {project.totalBranchCount && project.totalBranchCount > activeBranches.length
                      ? `${activeBranches.length}/${project.totalBranchCount}`
                      : activeBranches.length}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                className="hub-chip-btn"
                onClick={() => {
                  setGitInitialized(true);
                  setGitOpen(true);
                  scrollTo('project-git');
                }}
              >
                Git ↓
              </button>
            </header>
            {activeBranches.length === 0 ? (
              <p className="hub-empty">
                {pick('No active branch observations yet', '暂未采集到活跃分支记录')}
              </p>
            ) : (
              <ul className="hub-branch-list">
                {activeBranches.slice(0, 8).map((br) => {
                  const copyKey = `pbr-${br.branchName}`;
                  const copied = copiedToken === copyKey;
                  return (
                    <li key={br.branchName} className="hub-branch-row">
                      <div className="hub-branch-top">
                        <code className="mono hub-branch-name" title={br.branchName}>
                          {br.branchName}
                        </code>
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
                      </div>
                      <div className="hub-branch-meta">
                        {br.isDefault ? (
                          <span className="hub-mini-pill hub-pill-accent">
                            {pick('default', '默认')}
                          </span>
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
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="hub-card" aria-label={pick('Related Projects', '关联项目')}>
            <header className="hub-card-head">
              <div className="hub-card-title-group">
                <span className="hub-dot hub-dot-accent" aria-hidden="true" />
                <h2>{pick('Related Projects', '关联项目')}</h2>
                {project.relations.length > 0 ? (
                  <span className="hub-count mono">{project.relations.length}</span>
                ) : null}
              </div>
            </header>
            {project.relations.length === 0 ? (
              <p className="hub-empty">
                {pick('No upstream/downstream relations registered', '暂未登记上下游关联项目')}
              </p>
            ) : (
              <ul className="hub-project-list">
                {project.relations.map((rel) => {
                  const isSource = rel.sourceProjectKey === project.projectKey;
                  const peerKey = isSource ? rel.targetProjectKey : rel.sourceProjectKey;
                  const peerName = projectNameMap.get(peerKey) || shortProjectKey(peerKey);
                  const dirBadge =
                    rel.kind === 'implementation'
                      ? pick('Shared domain ↔', '同业务 ↔')
                      : isSource
                        ? pick('Depends on →', '依赖 →')
                        : pick('← Used by', '← 被依赖');
                  return (
                    <li key={rel.id} className="hub-project-row">
                      <button
                        type="button"
                        className="hub-project-btn"
                        title={peerKey}
                        onClick={() => onNavigate(`/projects/${encodeURIComponent(peerKey)}`)}
                      >
                        <span className="hub-project-name">{peerName}</span>
                        <span className="hub-project-sub">
                          <span className="hub-mini-pill">{dirBadge}</span>
                          <span>{rel.label}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="hub-card" aria-label={pick('Key Docs & Topics', '核心文档与功能主题')}>
            <header className="hub-card-head">
              <div className="hub-card-title-group">
                <span className="hub-dot hub-dot-ok" aria-hidden="true" />
                <h2>{pick('Key Docs', '核心文档')}</h2>
                {totalDocsCount > 0 ? <span className="hub-count mono">{totalDocsCount}</span> : null}
              </div>
              <button
                type="button"
                className="hub-chip-btn"
                onClick={() => scrollTo('project-knowledge')}
              >
                {pick('All ↓', '全部文档 ↓')}
              </button>
            </header>
            {topics.length > 0 ? (
              <button
                type="button"
                className="project-topic-banner"
                onClick={() => scrollTo('project-knowledge')}
              >
                <span>{t('knowledge.topics')}</span>
                <strong className="mono">
                  {compiledTopicsCount}/{topics.length} ↓
                </strong>
              </button>
            ) : null}
            {keyDocs.length === 0 ? (
              <p className="hub-empty">
                {pick('No indexed core docs yet', '暂无已入库核心文档')}
              </p>
            ) : (
              <ul className="hub-doc-list">
                {keyDocs.map((doc) => (
                  <li key={doc.sourceId} className="hub-doc-row">
                    <div className="hub-doc-main">
                      <button
                        type="button"
                        className="hub-doc-title-btn"
                        title={doc.path}
                        onClick={() =>
                          setDocTarget({
                            sourceId: doc.sourceId,
                            title: doc.headings[0] || doc.path.split('/').at(-1) || doc.path,
                            path: doc.path,
                            projectKey,
                          })
                        }
                      >
                        {doc.headings[0] || doc.path.split('/').at(-1) || doc.path}
                      </button>
                      <code className="mono hub-doc-path" title={doc.path}>
                        {doc.path}
                      </code>
                    </div>
                    <button
                      type="button"
                      className="hub-chip-btn hub-chip-primary"
                      onClick={() =>
                        setDocTarget({
                          sourceId: doc.sourceId,
                          title: doc.headings[0] || doc.path.split('/').at(-1) || doc.path,
                          path: doc.path,
                          projectKey,
                        })
                      }
                    >
                      {pick('Read', '阅读')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {activeRules.length > 0 ? (
            <section className="hub-card" aria-label={t('evolution.rules')}>
              <header className="hub-card-head">
                <div className="hub-card-title-group">
                  <span className="hub-dot hub-dot-orange" aria-hidden="true" />
                  <h2>{t('evolution.rules')}</h2>
                  <span className="hub-count mono">{activeRuleCount}</span>
                </div>
                <button
                  type="button"
                  className="hub-chip-btn"
                  onClick={() => onNavigate('/evolution?tab=rules')}
                >
                  {pick('All ↗', '规则库 ↗')}
                </button>
              </header>
              <ul className="hub-rule-list">
                {activeRules.slice(0, 4).map((rule) => (
                  <li key={rule.id} className="hub-rule-row">
                    <div className="hub-rule-head">
                      <code className="mono">RULE-{rule.id}</code>
                      <span className="hub-mini-pill">{rule.dimension.toUpperCase()}</span>
                    </div>
                    <p className="hub-rule-title">{rule.title}</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </aside>
      </div>

      <DocReaderModal
        target={docTarget}
        onClose={() => setDocTarget(null)}
        onNavigate={onNavigate}
        onNotice={onNotice}
      />
    </div>
  );
}
