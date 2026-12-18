/**
 * Schema-driven External Origin Thread viewer (`<ItemExternalOrigins />`).
 *
 * Renders `ExternalOriginThread[]` returned by `InboxSourceAdapter.buildExternalOrigins`
 * (GitHub Issues, generic Webhooks, Slack/Discord/IM plugins) using pure CSS `.origin-*`
 * classes without requiring any plugin-side React compilation.
 */
import { useState } from 'react';
import type { ExternalOriginMessage, ExternalOriginThread } from '../api';
import { copyText } from '../clipboard';
import { useI18n } from '../i18n';
import { DetailText } from './DetailText';
import {
  normalizeOriginImages,
  OriginImageGallery,
  OriginImageLightbox,
  stripInlineImageTags,
  type LightboxImageItem,
  type OriginLightboxState,
} from './OriginMedia';

interface Props {
  threads?: ExternalOriginThread[];
  /** Jump to the full Signal Inbox view for `inboxEventId`. */
  onOpenInbox?: (eventId: string) => void;
  onNotice?: (message: string) => void;
  /** Compact mode for right-side Workbench Drawer (shows fewer messages before fold). */
  compact?: boolean;
}

const DEFAULT_VISIBLE_MESSAGES = 5;
const COMPACT_VISIBLE_MESSAGES = 3;

function formatTsMs(tsMs: number | null, locale: string): string {
  if (!tsMs || !Number.isFinite(tsMs) || tsMs <= 0) return '';
  try {
    const d = new Date(tsMs);
    return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en-US', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return '';
  }
}

function buildCopyPayload(thread: ExternalOriginThread, resolveText: (val: ExternalOriginThread['badgeLabel']) => string): string {
  const header =
    thread.copyHeader?.trim() ||
    `[${resolveText(thread.badgeLabel)} · ${thread.title || 'External Signal'}]`;
  const lines: string[] = [header];
  for (const msg of thread.messages) {
    const time = formatTsMs(msg.tsMs, 'en');
    const prefix = [time, msg.sender].filter(Boolean).join(' ');
    const text = msg.markdownText.trim() || (msg.images?.length ? '[Attachment]' : '');
    lines.push(prefix ? `${prefix}: ${text}` : text);
    if (msg.images && msg.images.length > 0) {
      for (const img of msg.images) {
        lines.push(`  image[${img.index}]: ${window.location.origin}${img.url}`);
      }
    }
  }
  return lines.join('\n');
}

function OriginMessageRow({
  msg,
  onPreviewImages,
  locale,
}: {
  msg: ExternalOriginMessage;
  onPreviewImages: (items: LightboxImageItem[], startIndex: number) => void;
  locale: string;
}) {
  const { pick } = useI18n();
  const timeText = formatTsMs(msg.tsMs, locale);
  const images = normalizeOriginImages(msg.images);
  const displayText = stripInlineImageTags(msg.markdownText, images.length > 0);
  const hasText = displayText.length > 0;

  return (
    <li className={`origin-msg${msg.recalled ? ' origin-msg-recalled' : ''}`}>
      <div className="origin-msg-meta">
        {msg.sender ? <strong className="origin-msg-sender">{msg.sender}</strong> : null}
        {timeText ? <time className="origin-msg-time mono">{timeText}</time> : null}
        {msg.recalled ? (
          <span className="origin-msg-tag">{pick('Recalled', '已撤回')}</span>
        ) : null}
      </div>
      {hasText ? (
        <div className="origin-msg-body">
          <DetailText text={displayText} />
        </div>
      ) : null}
      {images.length > 0 ? (
        <OriginImageGallery
          images={images}
          labelPrefix={`${msg.sender || pick('Signal', '信号')} ${timeText}`.trim()}
          onPreview={onPreviewImages}
        />
      ) : null}
    </li>
  );
}

export function ItemExternalOrigins({
  threads,
  onOpenInbox,
  onNotice,
  compact = false,
}: Props) {
  const { locale, t, pick, resolveText } = useI18n();
  const [expandedThreads, setExpandedThreads] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<OriginLightboxState | null>(null);

  if (!threads || threads.length === 0) return null;

  const limit = compact ? COMPACT_VISIBLE_MESSAGES : DEFAULT_VISIBLE_MESSAGES;

  const handleCopy = async (threadKey: string, thread: ExternalOriginThread) => {
    const ok = await copyText(buildCopyPayload(thread, resolveText));
    if (ok) {
      setCopiedKey(threadKey);
      onNotice?.(pick('Copied signal thread to clipboard', '已复制外部信号原文'));
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === threadKey ? null : curr));
      }, 1800);
    } else {
      onNotice?.(pick('Clipboard unavailable; select text manually', '复制失败，请手动选中复制'));
    }
  };

  return (
    <section
      id="item-external-origin"
      className={`origin-card${compact ? ' origin-card-compact' : ''}`}
      aria-label={t('origins.title')}
    >
      {threads.map((thread, idx) => {
        const key = `${thread.providerId}:${thread.inboxEventId ?? idx}`;
        const isExpanded = Boolean(expandedThreads[key]);
        const total = thread.messages.length;
        const hiddenCount = Math.max(0, total - limit);
        const visibleMessages =
          isExpanded || hiddenCount === 0 ? thread.messages : thread.messages.slice(0, limit);
        const imageCount = thread.messages.reduce((sum, m) => sum + (m.images?.length ?? 0), 0);

        return (
          <div key={key} className="origin-thread">
            <header className="origin-header">
              <div className="origin-title-wrap">
                <span className="origin-badge">{resolveText(thread.badgeLabel)}</span>
                <strong className="origin-session">{thread.title}</strong>
                {thread.subtitle ? (
                  <span className="origin-count muted">{resolveText(thread.subtitle)}</span>
                ) : null}
                <span className="origin-count muted">
                  {pick(`${total} msg(s)`, `${total} 条`)}
                  {imageCount > 0 ? pick(` · ${imageCount} image(s)`, ` · ${imageCount} 张图`) : ''}
                  {thread.sourceKind === 'snapshot'
                    ? pick(' · archived snapshot', ' · 归档快照')
                    : ''}
                </span>
              </div>
              <div className="origin-actions">
                <button
                  type="button"
                  className="btn-ghost btn-compact"
                  onClick={() => void handleCopy(key, thread)}
                >
                  {copiedKey === key ? t('origins.copied') : t('origins.copyAll')}
                </button>
                {thread.externalUrl ? (
                  <a
                    className="btn-ghost btn-compact"
                    href={thread.externalUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    {t('origins.openExternal')} ↗
                  </a>
                ) : null}
                {thread.inboxEventId && onOpenInbox ? (
                  <button
                    type="button"
                    className="btn-ghost btn-compact"
                    onClick={() => onOpenInbox(thread.inboxEventId!)}
                  >
                    {t('origins.viewInInbox')} ↗
                  </button>
                ) : null}
              </div>
            </header>

            <ol className="origin-msg-list">
              {visibleMessages.map((msg, mIdx) => (
                <OriginMessageRow
                  key={`${key}-m-${mIdx}`}
                  msg={msg}
                  locale={locale}
                  onPreviewImages={(items, startIndex) =>
                    setLightbox({ images: items, current: startIndex })
                  }
                />
              ))}
            </ol>

            {hiddenCount > 0 ? (
              <div className="origin-fold-bar">
                <button
                  type="button"
                  className="btn-link"
                  onClick={() =>
                    setExpandedThreads((prev) => ({ ...prev, [key]: !prev[key] }))
                  }
                >
                  {isExpanded
                    ? pick('Collapse messages', '收起更多上下文')
                    : pick(`Expand ${hiddenCount} more message(s)`, `展开其余 ${hiddenCount} 条消息`)}
                </button>
              </div>
            ) : null}
          </div>
        );
      })}

      <OriginImageLightbox lightbox={lightbox} onChange={setLightbox} />
    </section>
  );
}
