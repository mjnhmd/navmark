import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { describeError, readKnowledge } from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

export interface DocReaderTarget {
  sourceId: number;
  title: string;
  path: string;
  projectKey?: string | null;
}

export interface DocReaderModalProps {
  target: DocReaderTarget | null;
  onClose: () => void;
  onNavigate?: (to: string) => void;
  onNotice?: (message: string) => void;
}

/**
 * 轻量内联文档阅读弹层：点击需求或项目里的仓内文档时直接就地阅读全文，
 * 不必跳转离开当前页面；保留「在项目知识打开」深链。
 */
export function DocReaderModal({ target, onClose, onNavigate, onNotice }: DocReaderModalProps) {
  const { pick } = useI18n();
  const [text, setText] = useState('');
  const [resolvedPath, setResolvedPath] = useState('');
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const loadInitial = useCallback(async (doc: DocReaderTarget) => {
    const seq = ++reqIdRef.current;
    setLoading(true);
    setError(null);
    setText('');
    setResolvedPath(doc.path);
    setNextOffset(null);
    try {
      const page = await readKnowledge(doc.sourceId, { maxChars: 24_000 });
      if (seq !== reqIdRef.current) return;
      setText(page.text);
      setResolvedPath(page.path || doc.path);
      setNextOffset(page.nextOffset);
    } catch (err) {
      if (seq !== reqIdRef.current) return;
      setError(describeError(err).text);
    } finally {
      if (seq === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!target) return;
    void loadInitial(target);
  }, [target, loadInitial]);

  useEffect(() => {
    if (!target || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [target, onClose]);

  const loadMore = async () => {
    if (!target || nextOffset === null || loadingMore) return;
    const seq = reqIdRef.current;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await readKnowledge(target.sourceId, { offset: nextOffset, maxChars: 24_000 });
      if (seq !== reqIdRef.current) return;
      setText((prev) => `${prev}\n${page.text}`);
      setNextOffset(page.nextOffset);
    } catch (err) {
      if (seq !== reqIdRef.current) return;
      setError(describeError(err).text);
    } finally {
      if (seq === reqIdRef.current) setLoadingMore(false);
    }
  };

  if (!target) return null;

  const modal = (
    <div
      className="doc-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="doc-modal"
        role="dialog"
        aria-modal="true"
        aria-label={pick(`Document reader: ${target.title}`, `文档阅读 · ${target.title}`)}
      >
        <header className="doc-modal-head">
          <div className="doc-modal-title-wrap">
            <span className="doc-modal-eyebrow">DOCUMENT READER</span>
            <h2>{target.title}</h2>
            <code className="mono doc-modal-path">{resolvedPath || target.path}</code>
          </div>
          <div className="doc-modal-actions">
            <button
              type="button"
              className="btn btn-quiet"
              onClick={async () => {
                const ok = await writeBrowserClipboard(resolvedPath || target.path);
                onNotice?.(ok ? pick('Document path copied', '已复制文档路径') : pick('Copy failed; please copy manually', '复制失败，请手动复制'));
              }}
            >
              {pick('Copy path', '复制路径')}
            </button>
            {target.projectKey && onNavigate ? (
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => {
                  onClose();
                  onNavigate(`/projects/${encodeURIComponent(target.projectKey!)}?doc=${target.sourceId}`);
                }}
              >
                {pick('Open in project knowledge', '在项目知识中打开')} ↗
              </button>
            ) : null}
            <button
              type="button"
              className="icon-button"
              aria-label={pick('Close document reader', '关闭文档阅读')}
              onClick={onClose}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        <div className="doc-modal-body">
          {loading ? <p className="muted">{pick('Loading document content...', '正在读取文档全文…')}</p> : null}
          {error ? (
            <div className="notice notice-error" role="alert">
              <p className="notice-title">{pick(`Failed to read document: ${error}`, `文档读取失败：${error}`)}</p>
              <button type="button" className="btn btn-quiet" onClick={() => void loadInitial(target)}>
                {pick('Retry', '重试')}
              </button>
            </div>
          ) : null}
          {text ? <pre className="doc-modal-pre">{text}</pre> : null}
          {!loading && !error && !text ? <p className="muted">{pick('Document body is empty.', '文档正文为空。')}</p> : null}
        </div>

        {nextOffset !== null ? (
          <footer className="doc-modal-foot">
            <button
              type="button"
              className="btn btn-primary"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? pick('Loading more content...', '正在读取后续内容…') : pick('Load more content', '继续读取更多内容')}
            </button>
          </footer>
        ) : null}
      </section>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) return modal;
  return createPortal(modal, document.body);
}
