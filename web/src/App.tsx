import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  describeError,
  exportUrl,
  getInboxCountsApi,
  getLaunchTargets,
  getOutboxSummaryApi,
  getUniverse,
  registerPluginLaunchTargets,
  updateSystemLocaleApi,
  type InboxCounts,
  type LaunchTarget,
  type OutboxUnreadSummary,
  type PluginLaunchTargetOption,
  type UniverseData,
} from './api';
import { GlobalSearch } from './components/GlobalSearch';
import { Icon, type IconName } from './components/Icon';
import { OutboxDrawer } from './components/OutboxDrawer';
import { ThemeToggle } from './components/ThemeToggle';
import { useI18n } from './i18n';
import { EvolutionPage } from './pages/EvolutionPage';
import { InboxPage } from './pages/InboxPage';
import { ItemDetailPage } from './pages/ItemDetailPage';
import { PipelineOverviewPage } from './pages/PipelineOverviewPage';
import { ProjectPage } from './pages/ProjectPage';
import { SystemPage } from './pages/SystemPage';
import { UniversePage, type OverviewMode } from './pages/UniversePage';
import { WorkbenchPage } from './pages/WorkbenchPage';
import { confirmPendingNavigation, formatBreadcrumb, parseRoute, type Route } from './route';
import { PlanetAnchor, SpaceContext } from './universe/context';
import { buildGraph, firstNeighbors, itemNodeId, localUniverse, projectNodeId } from './universe/model';
import { Starfield } from './universe/Starfield';
import { UniverseScene } from './universe/UniverseScene';

const empty: UniverseData = {
  projects: [],
  items: [],
  workstreams: [],
  itemRelations: [],
  relations: [],
  attributions: [],
};

export function isReadingRouteView(route: Route): boolean {
  return (
    route.name === 'pipeline' ||
    route.name === 'workbench' ||
    route.name === 'inbox' ||
    route.name === 'evolution' ||
    route.name === 'system' ||
    route.name === 'project' ||
    route.name === 'item' ||
    (route.name === 'atlas' && route.subview === 'directory')
  );
}

export function App() {
  const { locale, setLocale, t, pick } = useI18n();
  const [path, setPath] = useState(() => window.location.pathname + window.location.search);
  const [data, setData] = useState<UniverseData>(empty);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, select] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [outboxOpen, setOutboxOpen] = useState(false);
  const [outboxSummary, setOutboxSummary] = useState<OutboxUnreadSummary>({
    latestCursor: 0,
    unreadL1: 0,
    unreadL2: 0,
    pendingCount: 0,
  });
  const [notice, setNotice] = useState<string | null>(null);
  const [inboxPending, setInboxPending] = useState<number | null>(null);
  const [launchTargets, setLaunchTargets] = useState<LaunchTarget[]>([]);
  const [pluginLaunchTargets, setPluginLaunchTargets] = useState<PluginLaunchTargetOption[]>([]);
  const [launchLocal, setLaunchLocal] = useState(true);
  const [revision, setRevision] = useState(0);
  const [autoRotate, setAutoRotate] = useState(
    () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const [focusRequest, setFocusRequest] = useState<{ id: string; serial: number }>({ id: '', serial: 0 });
  const [zoom, setZoom] = useState<{ action: 'in' | 'out' | 'reset'; serial: number }>({
    action: 'reset',
    serial: 0,
  });
  const [overviewMode, setOverviewMode] = useState<OverviewMode>(() => {
    try {
      return window.localStorage.getItem('navmark-overview-mode') === 'architecture'
        ? 'architecture'
        : 'stars';
    } catch {
      return 'stars';
    }
  });
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem('navmark-rail-collapsed') === '1';
    } catch {
      return false;
    }
  });

  const primaryNavigation = useMemo<
    Array<{
      path: string;
      match: (route: Route) => boolean;
      name: string;
      english: string;
      icon: IconName;
    }>
  >(
    () => [
      {
        path: '/',
        match: (r) => r.name === 'pipeline',
        name: t('nav.pipeline'),
        english: 'PIPELINE',
        icon: 'pipeline',
      },
      {
        path: '/workbench',
        match: (r) => r.name === 'workbench',
        name: t('nav.workbench'),
        english: 'WORKBENCH',
        icon: 'board',
      },
      {
        path: '/inbox',
        match: (r) => r.name === 'inbox',
        name: t('nav.inbox'),
        english: 'INBOX',
        icon: 'inbox',
      },
      {
        path: '/atlas',
        match: (r) => r.name === 'atlas' || r.name === 'project',
        name: t('nav.atlas'),
        english: 'ATLAS',
        icon: 'universe',
      },
      {
        path: '/evolution',
        match: (r) => r.name === 'evolution',
        name: t('nav.evolution'),
        english: 'EVOLUTION',
        icon: 'spark',
      },
    ],
    [t],
  );

  const toggleRail = useCallback(() => {
    setRailCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('navmark-rail-collapsed', next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const toggleLocale = useCallback(() => {
    const next = locale === 'zh-CN' ? 'en' : 'zh-CN';
    setLocale(next);
    void updateSystemLocaleApi(next).catch(() => {});
  }, [locale, setLocale]);

  const surface = useRef<HTMLDivElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const outboxButton = useRef<HTMLButtonElement>(null);
  const scrollPositions = useRef(new Map<string, number>());

  const route = useMemo(() => parseRoute(path), [path]);
  const overview = useMemo(() => localUniverse(data), [data]);
  const graph = useMemo(() => buildGraph(overview), [overview, locale]);
  const focalId =
    route.name === 'project'
      ? projectNodeId(route.key)
      : route.name === 'item'
        ? itemNodeId(route.id)
        : null;
  const neighbors = useMemo(() => firstNeighbors(graph, selectedId), [graph, selectedId]);
  const selected = graph.nodes.find((node) => node.id === selectedId);

  const inFlightRefreshRef = useRef(false);
  const refresh = useCallback(async () => {
    if (inFlightRefreshRef.current) return;
    inFlightRefreshRef.current = true;
    try {
      setData(await getUniverse());
      setLoaded(true);
      setError(null);
      setRevision((value) => value + 1);
    } catch (err) {
      setError(describeError(err).text);
    } finally {
      inFlightRefreshRef.current = false;
    }
  }, []);

  const loadOutboxSummary = useCallback(async () => {
    try {
      setOutboxSummary(await getOutboxSummaryApi());
    } catch {
      /* ignore transient fetch errors */
    }
  }, []);

  useEffect(() => {
    void refresh();
    void loadOutboxSummary();
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void refresh();
        void loadOutboxSummary();
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [refresh, loadOutboxSummary]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const counts = await getInboxCountsApi();
        if (!cancelled) setInboxPending(counts.pending);
      } catch {
        if (!cancelled) setInboxPending(null);
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const noteInboxCounts = useCallback(
    (counts: InboxCounts) => setInboxPending(counts.pending),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    getLaunchTargets()
      .then((result) => {
        if (!cancelled) {
          setLaunchLocal(result.local);
          setLaunchTargets(result.local ? result.targets : []);
          const nextPluginTargets = result.local ? (result.pluginTargets ?? []) : [];
          registerPluginLaunchTargets(nextPluginTargets);
          setPluginLaunchTargets(nextPluginTargets);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLaunchLocal(false);
          setLaunchTargets([]);
          setPluginLaunchTargets([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLaunchTargetsChanged = useCallback(
    (targets: LaunchTarget[], nextPluginTargets?: PluginLaunchTargetOption[]) => {
      setLaunchTargets(targets);
      if (nextPluginTargets) {
        registerPluginLaunchTargets(nextPluginTargets);
        setPluginLaunchTargets(nextPluginTargets);
      }
    },
    [],
  );

  const navigate = useCallback((to: string) => {
    const previous = window.location.pathname + window.location.search;
    if (previous === to) return;
    if (!confirmPendingNavigation()) return;
    scrollPositions.current.set(previous, surface.current?.scrollTop ?? 0);
    window.history.pushState({ navmarkFrom: previous }, '', to);
    setPath(to);
  }, []);

  const changeOverviewMode = useCallback(
    (mode: OverviewMode) => {
      try {
        window.localStorage.setItem('navmark-overview-mode', mode);
      } catch {
        /* ignore */
      }
      setOverviewMode(mode);
      navigate(mode === 'architecture' ? '/atlas?view=architecture' : '/atlas');
    },
    [navigate],
  );

  useEffect(() => {
    const query = path.includes('?') ? path.slice(path.indexOf('?') + 1).split('#')[0] ?? '' : '';
    const viewParam = new URLSearchParams(query).get('view');
    if (viewParam === 'stars') {
      setOverviewMode('stars');
    }
  }, [path]);

  const open = useCallback(
    (id: string) => {
      const node = graph.nodes.find((n) => n.id === id);
      if (node) {
        select(id);
        navigate(node.path);
      } else if (id.startsWith('i:')) {
        navigate(`/items/${encodeURIComponent(id.slice(2))}`);
      }
    },
    [graph, navigate],
  );

  const closeDetail = useCallback(() => {
    if (window.history.state?.navmarkFrom) window.history.back();
    else navigate('/workbench');
  }, [navigate]);

  useEffect(() => {
    const pop = () => {
      if (!confirmPendingNavigation()) {
        window.history.pushState({}, '', path);
        return;
      }
      scrollPositions.current.set(path, surface.current?.scrollTop ?? 0);
      setPath(window.location.pathname + window.location.search);
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (document.querySelector('[data-dirty="true"]')) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('popstate', pop);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('popstate', pop);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [path]);

  useEffect(() => {
    if (focalId) select(focalId);
    if (route.name === 'project' && route.docId !== null) return;
    if (surface.current) surface.current.scrollTop = scrollPositions.current.get(path) ?? 0;
  }, [path, focalId, route]);

  const breadcrumbTitle = useMemo(() => formatBreadcrumb(route), [route, locale]);

  useEffect(() => {
    const focalTitle = focalId ? graph.nodes.find((n) => n.id === focalId)?.title : null;
    document.title = `${focalTitle || breadcrumbTitle} · NavMark`;
  }, [focalId, graph, breadcrumbTitle]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key === 'Escape') {
        if (searchOpen) {
          setSearchOpen(false);
          searchButton.current?.focus();
        } else if (route.name === 'workbench' && route.itemId) {
          return;
        } else if (focalId) {
          closeDetail();
        } else {
          select(null);
        }
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [searchOpen, focalId, closeDetail, route]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const openItem = useCallback((id: string) => open(itemNodeId(id)), [open]);
  const isAtlas = route.name === 'atlas';
  const isAtlasMap = isAtlas && route.subview === 'map';
  const isAtlasArchitecture =
    isAtlas && (route.subview === 'architecture' || (route.subview === 'map' && overviewMode === 'architecture'));
  const showStarScene = isAtlasMap && overviewMode === 'stars';
  const atlasMode: OverviewMode = isAtlasArchitecture ? 'architecture' : overviewMode;
  const isReadingRoute = isReadingRouteView(route);
  const zoomAction = (action: 'in' | 'out' | 'reset') =>
    setZoom((z) => ({ action, serial: z.serial + 1 }));

  return (
    <SpaceContext.Provider
      value={{
        data,
        overview,
        graph,
        selectedId,
        select,
        open,
        navigate,
        refresh: () => void refresh(),
        revision,
        focusNode: (id) => {
          select(id);
          setFocusRequest((v) => ({ id, serial: v.serial + 1 }));
        },
      }}
    >
      <div
        className={`app cosmos-app${isReadingRoute ? ' cosmos-app-reading' : ''}${railCollapsed ? ' cosmos-app-rail-collapsed' : ''}`}
      >
        <Starfield />
        {showStarScene ? <div className="space-nebula" aria-hidden="true" /> : null}
        <a className="skip-link" href="#main">
          {t('app.skipToMain')}
        </a>
        <aside className="nav-rail" aria-label={t('app.title')}>
          <div className="rail-header-row">
            <button
              type="button"
              className="space-brand"
              onClick={() => navigate('/')}
              aria-label={t('app.title')}
              title={t('app.title')}
            >
              <Icon name="pipeline" size={24} />
              <span>
                navmark<span className="brand-dot">.</span>
              </span>
            </button>
            <button
              type="button"
              className="rail-collapse-btn"
              onClick={toggleRail}
              aria-label={railCollapsed ? pick('Expand sidebar', '展开侧边栏') : pick('Collapse sidebar', '收起侧边栏')}
              aria-expanded={!railCollapsed}
              title={railCollapsed ? pick('Expand sidebar', '展开侧边栏') : pick('Collapse sidebar', '收起侧边栏')}
            >
              <svg
                width={15}
                height={15}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <line x1="9" y1="4" x2="9" y2="20" />
                {railCollapsed ? (
                  <polyline points="13 9 16 12 13 15" />
                ) : (
                  <polyline points="16 9 13 12 16 15" />
                )}
              </svg>
            </button>
          </div>
          <span className="rail-caption">{t('app.tagline')}</span>
          <nav className="rail-navigation">
            {primaryNavigation.map((entry) => {
              const active = entry.match(route);
              return (
                <button
                  type="button"
                  key={entry.path}
                  className={`rail-link${active ? ' rail-link-on' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  title={entry.name}
                  onClick={() => navigate(entry.path)}
                >
                  <Icon name={entry.icon} size={18} />
                  <span>
                    {entry.name}
                    <small>{entry.english}</small>
                  </span>
                  {entry.path === '/inbox' && inboxPending ? (
                    <span className="rail-badge mono" aria-label={`${inboxPending}`}>
                      {inboxPending > 99 ? '99+' : inboxPending}
                    </span>
                  ) : null}
                  <span className="rail-active-dot" />
                </button>
              );
            })}
          </nav>
          <div className="rail-bottom">
            <button
              type="button"
              className={`rail-link rail-link-system${route.name === 'system' ? ' rail-link-on' : ''}`}
              aria-current={route.name === 'system' ? 'page' : undefined}
              title={t('nav.system')}
              onClick={() => navigate('/system')}
            >
              <Icon name="focus" size={18} />
              <span>
                {t('nav.system')}
                <small>SYSTEM</small>
              </span>
              <span className="rail-active-dot" />
            </button>
            <button
              type="button"
              className="rail-link"
              onClick={toggleLocale}
              title={t('system.languageHint')}
              aria-label={t('system.language')}
            >
              <Icon name="spark" size={16} />
              <span>
                {locale === 'zh-CN' ? '简体中文' : 'English'}
                <small>{locale === 'zh-CN' ? 'SWITCH EN' : '切换中文'}</small>
              </span>
            </button>
            <ThemeToggle />
            <div
              className="rail-status"
              title={error ? t('app.disconnected') : loaded ? t('app.connected') : t('app.connecting')}
            >
              <span className={error ? 'connection-dot connection-error' : 'connection-dot'} />
              <span>
                {error ? t('app.disconnected') : loaded ? t('app.connected') : t('app.connecting')}
                <small>LOCALHOST</small>
              </span>
            </div>
          </div>
        </aside>

        <div className="space-workspace">
          <header className="mission-bar">
            <div className="mission-breadcrumb">
              <span className="mission-mark">✦</span>
              <span>navmark</span>
              <span className="breadcrumb-slash">/</span>
              <strong>{breadcrumbTitle}</strong>
            </div>
            <div className="mission-actions">
              {isAtlas ? (
                <div className="view-switch" role="group" aria-label={t('nav.atlas')}>
                  <button
                    type="button"
                    aria-pressed={isAtlasArchitecture}
                    aria-label={t('atlas.architectureView')}
                    onClick={() => changeOverviewMode('architecture')}
                  >
                    <span className="view-switch-wide">{t('atlas.architectureView')}</span>
                    <span className="view-switch-narrow">{pick('2D', '架构')}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={showStarScene}
                    aria-label={t('atlas.solarView')}
                    onClick={() => changeOverviewMode('stars')}
                  >
                    <span className="view-switch-wide">{t('atlas.solarView')}</span>
                    <span className="view-switch-narrow">{pick('3D', '星图')}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={route.subview === 'directory'}
                    aria-label={t('atlas.directoryView')}
                    onClick={() => navigate('/atlas?view=directory')}
                  >
                    <span className="view-switch-wide">{t('atlas.directoryView')}</span>
                    <span className="view-switch-narrow">{pick('List', '名录')}</span>
                  </button>
                </div>
              ) : null}
              <button
                ref={searchButton}
                type="button"
                className="space-search"
                onClick={() => setSearchOpen(true)}
              >
                <Icon name="search" size={16} />
                <span>{t('app.searchPlaceholder')}</span>
                <kbd>⌘ K</kbd>
              </button>
              <button
                ref={outboxButton}
                type="button"
                className={`icon-button outbox-trigger${outboxOpen ? ' outbox-trigger-open' : ''}`}
                aria-label={pick('Notifications', '提醒中心')}
                aria-expanded={outboxOpen}
                title={
                  outboxSummary.unreadL2 > 0 || outboxSummary.unreadL1 > 0
                    ? pick(
                        `Outbox · ${outboxSummary.unreadL2} attention / ${outboxSummary.unreadL1} updates`,
                        `提醒中心 · ${outboxSummary.unreadL2} 条需关注 / ${outboxSummary.unreadL1} 条动态`,
                      )
                    : pick('Outbox · All quiet', '提醒中心 · 暂无未读')
                }
                onClick={() => setOutboxOpen((v) => !v)}
              >
                <Icon name="bell" size={16} />
                {outboxSummary.unreadL2 > 0 ? (
                  <span className="outbox-badge-l2 mono" aria-hidden="true">
                    {outboxSummary.unreadL2 > 99 ? '99+' : outboxSummary.unreadL2}
                  </span>
                ) : outboxSummary.unreadL1 > 0 ? (
                  <span className="outbox-dot-l1" aria-hidden="true" />
                ) : null}
              </button>
              <button
                type="button"
                className="icon-button"
                onClick={() => {
                  void refresh();
                  void loadOutboxSummary();
                }}
                aria-label={t('app.refresh')}
              >
                <Icon name="refresh" size={17} />
              </button>
              <a
                className="icon-button"
                href={exportUrl('md')}
                download
                aria-label={t('app.export')}
              >
                <Icon name="export" size={17} />
              </a>
            </div>
          </header>

          <main id="main" className="space-stage" tabIndex={-1}>
            <div
              ref={surface}
              className={`route-surface${isAtlasMap || isAtlasArchitecture ? ' route-surface-home' : ''}${showStarScene ? '' : ' route-surface-readable'}`}
            >
              {error ? (
                <div className="connection-banner" role="alert">
                  {error}
                  <button type="button" className="btn" onClick={() => void refresh()}>
                    {t('app.reconnect')}
                  </button>
                </div>
              ) : null}
              {!loaded ? (
                <div className="space-loading" role="status">
                  <span className="loading-orbit" />
                  {t('app.loading')}
                </div>
              ) : null}

              {loaded && route.name === 'pipeline' ? (
                <PipelineOverviewPage
                  onNavigate={navigate}
                  onNotice={setNotice}
                  onOpenItem={openItem}
                  onInboxCountsChanged={noteInboxCounts}
                  refreshSignal={revision}
                />
              ) : null}
              {loaded && isAtlas ? (
                <UniversePage mode={atlasMode} subview={route.subview} />
              ) : null}
              {loaded && route.name === 'workbench' ? (
                <WorkbenchPage
                  activeItemId={route.itemId}
                  view={route.view}
                  drawerItemId={route.itemId}
                  launchTargets={launchTargets}
                  pluginLaunchTargets={pluginLaunchTargets}
                  localLaunchEnabled={launchLocal}
                  onOpen={openItem}
                  onNavigate={navigate}
                  onNotice={setNotice}
                />
              ) : null}
              {loaded && route.name === 'inbox' ? (
                <InboxPage
                  id={route.id}
                  onNavigate={navigate}
                  onNotice={setNotice}
                  onCounts={noteInboxCounts}
                  launchTargets={launchTargets}
                  pluginLaunchTargets={pluginLaunchTargets}
                />
              ) : null}
              {loaded && route.name === 'evolution' ? (
                <EvolutionPage
                  tab={route.tab}
                  localLaunchEnabled={launchLocal}
                  onNavigate={navigate}
                  onNotice={setNotice}
                />
              ) : null}
              {loaded && route.name === 'project' ? (
                <ProjectPage
                  key={route.key}
                  projectKey={route.key}
                  docId={route.docId}
                  tab={route.tab}
                  activeItemId={null}
                  onOpen={openItem}
                  onNavigate={navigate}
                  onNotice={setNotice}
                  launchTargets={launchTargets}
                  pluginLaunchTargets={pluginLaunchTargets}
                />
              ) : null}
              {loaded && route.name === 'item' ? (
                <div className="item-detail-shell">
                  <div className="detail-orbit-icon">
                    <PlanetAnchor id={itemNodeId(route.id)} size={44} />
                  </div>
                  <ItemDetailPage
                    key={route.id}
                    itemId={route.id}
                    onClose={closeDetail}
                    onChanged={() => void refresh()}
                    onNotice={setNotice}
                    launchTargets={launchTargets}
                    pluginLaunchTargets={pluginLaunchTargets}
                  />
                </div>
              ) : null}
              {loaded && route.name === 'system' ? (
                <SystemPage
                  onLaunchTargetsChanged={handleLaunchTargetsChanged}
                  onWorkspacesChanged={() => void refresh()}
                />
              ) : null}
              {route.name === 'unknown' ? (
                <div className="page">
                  <h1>{t('app.notFound')}</h1>
                  <button type="button" className="btn" onClick={() => navigate('/')}>
                    {t('app.backHome')}
                  </button>
                </div>
              ) : null}
            </div>

            <UniverseScene
              graph={graph}
              routeKey={path}
              universe={showStarScene}
              visible={!isAtlasArchitecture}
              selectedId={selectedId}
              onSelect={select}
              onOpen={open}
              zoomRequest={zoom}
              autoRotate={autoRotate}
              focusRequest={focusRequest}
            />

            {showStarScene ? (
              <>
                <div className="universe-legend">
                  <span>
                    <i className="legend-dot legend-project" />
                    {t('atlas.legendProject')}
                  </span>
                  <span>
                    <i className="legend-dot legend-requirement" />
                    {t('atlas.legendRequirement')}
                  </span>
                  <span>
                    <i className="legend-dot legend-bug" />
                    {t('atlas.legendBug')}
                  </span>
                  <span className="legend-divider" />
                  <span>
                    <i className="legend-line" />
                    {t('atlas.legendDependency')}
                  </span>
                  <span>
                    <i className="legend-line legend-dashed" />
                    {t('atlas.legendImplementation')}
                  </span>
                </div>
                <div className="universe-controls">
                  <button
                    type="button"
                    className={`rotation-toggle${autoRotate ? ' rotation-toggle-on' : ''}`}
                    aria-label={t('atlas.rotate')}
                    aria-pressed={autoRotate}
                    onClick={() => setAutoRotate((v) => !v)}
                  >
                    <Icon name="universe" size={16} />
                    {autoRotate ? t('atlas.rotating') : t('atlas.rotate')}
                  </button>
                  <span />
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={pick('Zoom in', '放大关系图')}
                    onClick={() => zoomAction('in')}
                  >
                    <Icon name="plus" />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={pick('Zoom out', '缩小关系图')}
                    onClick={() => zoomAction('out')}
                  >
                    <Icon name="minus" />
                  </button>
                  <span />
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={pick('Reset view', '重置视图')}
                    onClick={() => zoomAction('reset')}
                  >
                    <Icon name="focus" />
                  </button>
                </div>
                {selected ? (
                  <div className="planet-inspector" aria-live="polite">
                    <div>
                      <span className="eyebrow">
                        {selected.kind === 'project'
                          ? 'PROJECT'
                          : selected.kind === 'bug'
                            ? 'BUG'
                            : 'REQUIREMENT'}{' '}
                        · {Math.max(0, neighbors.size - 1)} {pick('direct link(s)', '个直接关联')}
                      </span>
                      <h2>{selected.title}</h2>
                      <p>
                        {selected.item?.latestProgress
                          || selected.project?.projectKey
                          || selected.item?.id}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => open(selected.id)}
                    >
                      {pick('Open detail', '进入详情')}
                      <Icon name="arrow" size={16} />
                    </button>
                    <button
                      type="button"
                      className="icon-button inspector-close"
                      aria-label={t('common.close')}
                      onClick={() => select(null)}
                    >
                      <Icon name="close" size={15} />
                    </button>
                  </div>
                ) : (
                  <div className="universe-hint">
                    <span className="hint-mouse" />
                    {t('atlas.hint')}
                  </div>
                )}
              </>
            ) : null}
          </main>

          <footer className="mission-footer">
            <span className="mono">
              <i className="footer-pulse" />
              {overview.projects.length} {t('footer.localProjects')}
              {data.projects.length > overview.projects.length
                ? ` · +${data.projects.length - overview.projects.length} ${pick('registered', '仅登记')}`
                : ''}{' '}
              · {data.items.length} {t('footer.items')} · {graph.links.length} {t('footer.relations')}
            </span>
            <span>
              <span className="footer-coordinate">{t('footer.localWorkspace')}</span>
              <a
                className="material-credit"
                href="/planets/NOTICE.txt"
                target="_blank"
                rel="noreferrer"
              >
                {t('footer.textureCredits')}
              </a>
            </span>
          </footer>
        </div>

        {notice ? (
          <div className="toast" role="status">
            {notice}
          </div>
        ) : null}
        <GlobalSearch
          open={searchOpen}
          onClose={() => {
            setSearchOpen(false);
            searchButton.current?.focus();
          }}
          onNavigate={(to) => {
            setSearchOpen(false);
            navigate(to);
          }}
        />
        <OutboxDrawer
          open={outboxOpen}
          summary={outboxSummary}
          onClose={() => {
            setOutboxOpen(false);
            outboxButton.current?.focus();
          }}
          onNavigate={(to) => {
            setOutboxOpen(false);
            navigate(to);
          }}
          onSummaryChange={setOutboxSummary}
          onNotice={setNotice}
        />
      </div>
    </SpaceContext.Provider>
  );
}
