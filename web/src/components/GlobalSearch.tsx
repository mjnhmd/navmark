import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';

import { describeError, search, type ItemStatus, type SearchHit } from '../api';
import { formatFreshness } from '../format';
import { useI18n } from '../i18n';
import { SEARCH_TYPE_LABELS, STATUS_LABELS } from '../labels';
import { hitDestination } from '../route';
import { EmptyState } from './EmptyState';

export interface GlobalSearchProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (to: string) => void;
}

interface Scope {
  projectKey?: string;
  statuses?: ItemStatus[];
}

/**
 * 来源结果点下去落在哪：先说清楚，别让人点了才发现不是自己想要的那一页。
 * 事项和项目本来就是页面，不额外解释。
 */
function landingHint(hit: SearchHit, pick: (en: string, zh: string) => string): string | null {
  if (hit.type !== 'source') return null;
  const itemId = hit.itemIds?.[0];
  if (itemId) return pick(`Open item ${itemId} referencing it`, `打开引用它的事项 ${itemId}`);
  if (!hit.projects[0]) return pick('No linked project; cannot navigate', '没有关联项目，无法跳转');
  return hit.openableDoc
    ? pick('Open project page and read this document', '打开项目页并直接读这份文档')
    : pick('Open owning project page', '打开所属项目页');
}

/**
 * 全局搜索：Cmd/Ctrl+K 打开；结果显示命中原因、内容类型与来源新鲜度；
 * 无结果时给「扩大范围」入口（去掉项目/状态筛选后再查一次）。
 */
export function GlobalSearch({ open, onClose, onNavigate }: GlobalSearchProps) {
  const { pick } = useI18n();
  const [term, setTerm] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [emptyHint, setEmptyHint] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [scope, setScope] = useState<Scope>({});
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = term.trim();
    if (trimmed.length === 0) {
      setHits([]);
      setEmptyHint(null);
      setErrorText(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      void search(trimmed, { limit: 20, ...scope })
        .then((result) => {
          if (cancelled) return;
          setHits(result.hits);
          setEmptyHint(result.emptyHint);
          setErrorText(null);
          setActiveIndex(0);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setHits([]);
          setErrorText(describeError(err).text);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, term, scope]);

  if (!open) return null;

  const activate = (hit: SearchHit | undefined) => {
    if (!hit) return;
    const to = hitDestination(hit);
    if (to) {
      onNavigate(to);
      onClose();
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((index) => Math.min(index + 1, Math.max(hits.length - 1, 0)));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      activate(hits[activeIndex]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };

  const trimmed = term.trim();
  const scoped = scope.projectKey !== undefined || (scope.statuses?.length ?? 0) > 0;

  return (
    <div className="search-overlay" role="dialog" aria-modal="true" aria-label={pick('Global search', '全局搜索')}>
      <div className="search-panel">
        <div className="search-bar">
          <input
            ref={inputRef}
            className="search-input"
            type="search"
            value={term}
            placeholder={pick('Search by item ID, project alias, short keywords, or full questions...', '搜索事项编号、项目别名、中文短词或长问题…')}
            aria-label={pick('Search query', '搜索关键词')}
            onChange={(event) => setTerm(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pick('Close (Esc)', '关闭（Esc）')}
          </button>
        </div>

        {scoped ? (
          <p className="search-scope muted">
            {pick('Current scope: ', '当前范围：')}
            {scope.projectKey
              ? pick(`Project ${scope.projectKey}`, `项目 ${scope.projectKey}`)
              : pick('All projects', '全部项目')}
            {scope.statuses && scope.statuses.length > 0
              ? ` · ${pick('Status', '状态')} ${scope.statuses.map((s) => STATUS_LABELS[s]).join(pick(', ', '、'))}`
              : ''}
          </p>
        ) : null}

        {loading ? <p className="muted search-status">{pick('Searching...', '正在搜索…')}</p> : null}

        {errorText ? (
          <p className="field-error" role="alert">
            {errorText}
          </p>
        ) : null}

        {!loading && trimmed.length > 0 && hits.length === 0 && !errorText ? (
          <EmptyState
            kind="no-search-results"
            title={pick(`No results for "${trimmed}"`, `没搜到「${trimmed}」`)}
            hint={emptyHint ?? pick('Try shorter keywords, a project alias, or an item ID, or clear filters to broaden the scope.', '试试更短的关键词、项目别名或事项编号；也可以去掉筛选扩大范围。')}
            actionLabel={pick('Broaden search scope', '扩大搜索范围')}
            onAction={() => setScope({})}
          />
        ) : null}

        {trimmed.length === 0 ? (
          <p className="muted search-status">
            {pick(
              'Supports item IDs (e.g. REQ-0001), project aliases, short terms, and keywords from longer questions.',
              '支持事项编号（如 REQ-0001）、项目别名、中文短词（两个字也能搜）和长问题里的关键词。',
            )}
          </p>
        ) : null}

        {hits.length > 0 ? (
          <ul className="search-results" role="listbox" aria-label={pick('Search results', '搜索结果')}>
            {hits.map((hit, index) => {
              const hint = landingHint(hit, pick);
              const destination = hitDestination(hit);
              return (
                <li key={`${hit.type}-${hit.id}`}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === activeIndex}
                    className={`search-hit${index === activeIndex ? ' search-hit-active' : ''}`}
                    disabled={destination === null}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => activate(hit)}
                  >
                    <span className="search-hit-head">
                      <span className="badge">{SEARCH_TYPE_LABELS[hit.type] ?? hit.type}</span>
                      <span className="search-hit-title">{hit.title}</span>
                      {hit.status ? <span className="muted">{STATUS_LABELS[hit.status as ItemStatus] ?? hit.status}</span> : null}
                    </span>
                    {hit.snippet ? <span className="search-hit-snippet">{hit.snippet}</span> : null}
                    <span className="search-hit-meta">
                      <span>{pick(`Match reason: ${hit.reason}`, `命中原因：${hit.reason}`)}</span>
                      {hit.projects.length > 0 ? <span className="mono">{hit.projects.join(' · ')}</span> : null}
                      <span>{pick(`Source freshness: ${formatFreshness(hit.freshness)}`, `来源新鲜度：${formatFreshness(hit.freshness)}`)}</span>
                      {hint ? <span className="search-hit-landing">{pick(`On click: ${hint}`, `点击后：${hint}`)}</span> : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
