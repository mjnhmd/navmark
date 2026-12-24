import type { LocaleCode, SearchHit } from '../../src/shared/types';
import { getCurrentLocale, pickText, tGlobal } from './i18n';

export type WorkbenchView = 'focus' | 'board';
export type AtlasSubview = 'map' | 'architecture' | 'directory';
export type EvolutionTab = 'rules' | 'audit' | 'metrics' | 'eval';
export type ProjectTab = 'work' | 'knowledge' | 'code' | 'relations';

export type Route =
  | { name: 'pipeline' }
  | { name: 'workbench'; view: WorkbenchView; itemId: string | null }
  | { name: 'inbox'; id: string | null }
  | { name: 'atlas'; subview: AtlasSubview }
  | { name: 'evolution'; tab: EvolutionTab }
  | { name: 'system' }
  | { name: 'project'; key: string; docId: number | null; tab: ProjectTab }
  | { name: 'item'; id: string }
  | { name: 'unknown'; path: string };

function splitTarget(target: string): { pathname: string; params: URLSearchParams } {
  const withoutHash = target.split('#')[0] ?? '';
  const cut = withoutHash.indexOf('?');
  const pathname = (cut >= 0 ? withoutHash.slice(0, cut) : withoutHash).replace(/\/+$/, '') || '/';
  return { pathname, params: new URLSearchParams(cut >= 0 ? withoutHash.slice(cut + 1) : '') };
}

function readDocId(params: URLSearchParams): number | null {
  const raw = params.get('doc');
  if (!raw || !/^\d+$/.test(raw)) return null;
  return Number(raw);
}

function readItemParam(params: URLSearchParams): string | null {
  const raw = params.get('item')?.trim();
  return raw && raw.length > 0 ? raw : null;
}

function parseEvolutionTab(raw: string | null): EvolutionTab {
  if (raw === 'audit' || raw === 'logs') return 'audit';
  if (raw === 'metrics' || raw === 'health' || raw === 'knowledge') return 'metrics';
  if (raw === 'eval' || raw === 'leaderboard' || raw === 'models') return 'eval';
  return 'rules';
}

function parseProjectTab(raw: string | null, hasDoc: boolean): ProjectTab {
  if (raw === 'knowledge' || raw === 'docs' || raw === 'rules') return 'knowledge';
  if (raw === 'code' || raw === 'git' || raw === 'branches') return 'code';
  if (raw === 'relations' || raw === 'profile') return 'relations';
  if (raw === 'work' || raw === 'items') return 'work';
  return hasDoc ? 'knowledge' : 'work';
}

export function parseRoute(target: string): Route {
  const { pathname, params } = splitTarget(target);
  if (pathname === '/workbench' || pathname === '/workflow') {
    const view: WorkbenchView = params.get('view') === 'board' ? 'board' : 'focus';
    return { name: 'workbench', view, itemId: readItemParam(params) };
  }
  if (pathname === '/progress') {
    return { name: 'workbench', view: 'board', itemId: readItemParam(params) };
  }
  if (pathname === '/') {
    const viewParam = params.get('view');
    if (viewParam === 'stars') return { name: 'atlas', subview: 'map' };
    if (viewParam === 'architecture') return { name: 'atlas', subview: 'architecture' };
    if (viewParam === 'directory') return { name: 'atlas', subview: 'directory' };
    return { name: 'pipeline' };
  }
  if (pathname === '/pipeline') {
    return { name: 'pipeline' };
  }
  if (pathname === '/atlas') {
    const viewParam = params.get('view');
    const subview: AtlasSubview =
      viewParam === 'directory'
        ? 'directory'
        : viewParam === 'architecture'
          ? 'architecture'
          : 'map';
    return { name: 'atlas', subview };
  }
  if (pathname === '/projects') {
    return { name: 'atlas', subview: 'directory' };
  }
  if (pathname === '/inbox') {
    return { name: 'inbox', id: null };
  }
  if (pathname === '/evolution') {
    return { name: 'evolution', tab: parseEvolutionTab(params.get('tab')) };
  }
  if (pathname === '/experience') {
    return { name: 'evolution', tab: 'rules' };
  }
  if (pathname === '/automation') {
    return { name: 'evolution', tab: 'audit' };
  }
  if (pathname === '/knowledge') {
    return { name: 'evolution', tab: 'metrics' };
  }
  if (pathname === '/system') {
    return { name: 'system' };
  }
  try {
    if (pathname.startsWith('/items/')) return { name: 'item', id: decodeURIComponent(pathname.slice(7)) };
    if (pathname.startsWith('/inbox/')) return { name: 'inbox', id: decodeURIComponent(pathname.slice(7)) };
    if (pathname.startsWith('/projects/')) {
      const docId = readDocId(params);
      return {
        name: 'project',
        key: decodeURIComponent(pathname.slice(10)),
        docId,
        tab: parseProjectTab(params.get('tab'), docId !== null),
      };
    }
  } catch {
    return { name: 'unknown', path: pathname };
  }
  return { name: 'unknown', path: pathname };
}

export function formatBreadcrumb(route: Route, locale: LocaleCode = getCurrentLocale()): string {
  switch (route.name) {
    case 'pipeline':
      return tGlobal('nav.pipeline');
    case 'workbench':
      if (route.itemId) return `${tGlobal('nav.workbench')} · ${route.itemId}`;
      return route.view === 'board'
        ? `${tGlobal('nav.workbench')} · ${tGlobal('wb.viewBoard')}`
        : tGlobal('nav.workbench');
    case 'inbox':
      return route.id
        ? `${tGlobal('inbox.title')} · ${pickText('Detail', '详情', locale)}`
        : tGlobal('inbox.title');
    case 'atlas':
      return route.subview === 'directory'
        ? `${tGlobal('nav.atlas')} · ${tGlobal('atlas.modeDirectory')}`
        : route.subview === 'architecture'
          ? `${tGlobal('nav.atlas')} · ${tGlobal('atlas.modeArchitecture')}`
          : tGlobal('nav.atlas');
    case 'evolution':
      return route.tab === 'eval'
        ? `${tGlobal('nav.evolution')} · ${tGlobal('eval.leaderboard.title')}`
        : route.tab === 'audit'
          ? `${tGlobal('nav.evolution')} · ${tGlobal('evo.tabAudit')}`
          : route.tab === 'metrics'
            ? `${tGlobal('nav.evolution')} · ${tGlobal('evo.tabMetrics')}`
            : `${tGlobal('nav.evolution')} · ${tGlobal('evo.tabRules')}`;
    case 'system':
      return tGlobal('sys.title');
    case 'project':
      return tGlobal('nav.projectDetail', { key: route.key });
    case 'item':
      return tGlobal('nav.itemDetail', { id: route.id });
    case 'unknown':
      return tGlobal('app.notFoundTitle');
  }
}

export function confirmPendingNavigation(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return true;
  if (!document.querySelector('[data-dirty="true"]')) return true;
  const running = Boolean(document.querySelector('[data-batch-inflight="true"]'));
  const uncertain = Boolean(document.querySelector('[data-batch-uncertain="true"]'));
  const message = running
    ? pickText(
        'A batch update is running. Leaving now cancels queued updates; in-flight updates may still commit. Leave anyway?',
        '批量操作正在执行。离开会停止尚未发送的事项，已发出的请求仍可能生效。确定离开？',
      )
    : uncertain
      ? pickText(
          'Some item updates are awaiting confirmation. Leave anyway?',
          '有事项结果待确认。确定离开？',
        )
      : pickText(
          'You have unsaved changes. Leave and discard them?',
          '还有未保存的修改。离开页面并放弃这些修改？',
        );
  if (!window.confirm(message)) return false;
  if (running) window.dispatchEvent(new Event('navmark:cancel-batch'));
  return true;
}

export function hitDestination(hit: SearchHit): string | null {
  if (hit.type === 'item') return `/items/${encodeURIComponent(hit.id)}`;
  if (hit.type === 'project') return `/projects/${encodeURIComponent(hit.id)}`;
  const itemId = hit.itemIds?.[0];
  if (itemId) return `/items/${encodeURIComponent(itemId)}`;
  const projectKey = hit.projects[0];
  if (!projectKey) return null;
  const base = `/projects/${encodeURIComponent(projectKey)}`;
  return hit.openableDoc ? `${base}?doc=${encodeURIComponent(hit.id)}` : base;
}
