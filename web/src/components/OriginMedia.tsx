/**
 * Shared attachment image helpers, thumbnail gallery, and lightbox viewer
 * used by Signal Inbox (`/inbox`) and External Origin Threads (`<ItemExternalOrigins />`).
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ExternalOriginImage } from '../api';
import { useI18n } from '../i18n';

const SAFE_ORIGIN_IMAGE_PATH_RE =
  /^\/api\/(?:plugins\/[A-Za-z0-9._%-]+\/assets\/[^\s"'<>\\]+|inbox\/[^\s"'<>\\]+)$/;
const INLINE_IMG_TAG_RE = /\[img\]\s*https?:\/\/[^\s[\]]+\s*\[\/img\]\s*/gi;
const INLINE_IMG_URL_CAPTURE_RE = /\[img\]\s*(https?:\/\/[^\s[\]]+)\s*\[\/img\]/gi;

export interface LightboxImageItem {
  url: string;
  label: string;
}

export interface OriginLightboxState {
  images: LightboxImageItem[];
  current: number;
}

/** Allow only safe same-origin API asset proxy paths; block external URLs and path traversal. */
export function safeOriginImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (trimmed.includes('..') || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (!SAFE_ORIGIN_IMAGE_PATH_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeOriginImages(raw: unknown): ExternalOriginImage[] {
  if (!Array.isArray(raw)) return [];
  const out: ExternalOriginImage[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const url = safeOriginImageUrl(rec.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const index =
      typeof rec.index === 'number' && Number.isInteger(rec.index) && rec.index >= 0
        ? rec.index
        : out.length;
    const alt = typeof rec.alt === 'string' && rec.alt.trim() ? rec.alt.trim() : undefined;
    out.push({ index, url, ...(alt ? { alt } : {}) });
  }
  return out;
}

/** Strip inline `[img]...[/img]` placeholders once proxy thumbnails are rendered alongside the text. */
export function stripInlineImageTags(text: string, hasImages: boolean): string {
  if (!text) return '';
  let out = text;
  if (hasImages) {
    out = out.replace(INLINE_IMG_TAG_RE, '');
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Assign event-level `payload.images` onto message rows when individual messages
 * do not carry their own `images` array (backwards-compatible with older stored events).
 */
export function distributePayloadImages<T extends { text: string; images: ExternalOriginImage[] }>(
  messages: T[],
  payloadImages: ExternalOriginImage[],
): T[] {
  if (messages.length === 0 || payloadImages.length === 0) return messages;
  if (messages.some((m) => m.images.length > 0)) return messages;

  const matchedIndexes = new Set<number>();
  const next = messages.map((msg) => {
    const inlineUrls: string[] = [];
    for (const match of msg.text.matchAll(INLINE_IMG_URL_CAPTURE_RE)) {
      if (match[1]) inlineUrls.push(match[1].trim());
    }
    if (inlineUrls.length === 0) return msg;
    const assigned: ExternalOriginImage[] = [];
    payloadImages.forEach((img, idx) => {
      if (matchedIndexes.has(idx)) return;
      const decoded = decodeSafe(img.url);
      if (inlineUrls.some((rawUrl) => decoded.includes(rawUrl) || img.url.includes(encodeURIComponent(rawUrl)))) {
        matchedIndexes.add(idx);
        assigned.push(img);
      }
    });
    return assigned.length > 0 ? { ...msg, images: assigned } : msg;
  });

  const remaining = payloadImages.filter((_, idx) => !matchedIndexes.has(idx));
  if (remaining.length > 0 && next[0]) {
    next[0] = {
      ...next[0],
      images: [...next[0].images, ...remaining],
    };
  }
  return next;
}

export function OriginImageGallery({
  images,
  labelPrefix,
  onPreview,
}: {
  images: ExternalOriginImage[];
  labelPrefix: string;
  onPreview: (items: LightboxImageItem[], startIndex: number) => void;
}) {
  const { pick } = useI18n();
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const [retries, setRetries] = useState<Record<string, number>>({});

  if (images.length === 0) return null;

  const lightboxItems: LightboxImageItem[] = images.map((img, i) => ({
    url: img.url,
    label: img.alt || `${labelPrefix} #${i + 1}`.trim(),
  }));

  return (
    <div className="origin-msg-images" aria-label={pick('Message attachments', '消息图片')}>
      {images.map((img, imgIdx) => {
        const key = `${imgIdx}:${img.url}`;
        const retry = retries[key] ?? 0;
        const src = retry > 0 ? `${img.url}${img.url.includes('?') ? '&' : '?'}retry=${retry}` : img.url;
        const label = lightboxItems[imgIdx]!.label;

        if (failed[key]) {
          return (
            <div key={key} className="message-image-error">
              <span>{pick('Image unavailable', '图片暂无法加载')}</span>
              <button
                type="button"
                className="btn-ghost btn-compact"
                onClick={() => {
                  setFailed((prev) => ({ ...prev, [key]: false }));
                  setRetries((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }));
                }}
              >
                {pick('Retry', '重试')}
              </button>
              <a
                className="btn-ghost btn-compact"
                href={img.url}
                target="_blank"
                rel="noreferrer noopener"
              >
                {pick('Open ↗', '打开 ↗')}
              </a>
            </div>
          );
        }

        return (
          <button
            key={key}
            type="button"
            className="origin-thumb-btn"
            onClick={() => onPreview(lightboxItems, imgIdx)}
            title={pick('Click to enlarge attachment', '点击查看大图')}
          >
            <img
              src={src}
              alt={label}
              decoding="async"
              className="origin-thumb-img"
              onError={() => setFailed((prev) => ({ ...prev, [key]: true }))}
            />
          </button>
        );
      })}
    </div>
  );
}

export function OriginImageLightbox({
  lightbox,
  onChange,
}: {
  lightbox: OriginLightboxState | null;
  onChange: (next: OriginLightboxState | null) => void;
}) {
  const { t, pick } = useI18n();

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        onChange(null);
      } else if (ev.key === 'ArrowLeft' && lightbox.images.length > 1) {
        onChange({
          ...lightbox,
          current: (lightbox.current - 1 + lightbox.images.length) % lightbox.images.length,
        });
      } else if (ev.key === 'ArrowRight' && lightbox.images.length > 1) {
        onChange({
          ...lightbox,
          current: (lightbox.current + 1) % lightbox.images.length,
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightbox, onChange]);

  if (!lightbox || !lightbox.images[lightbox.current]) return null;
  const active = lightbox.images[lightbox.current]!;

  const dialog = (
    <div
      className="message-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={active.label}
      onClick={() => onChange(null)}
    >
      <div className="message-lightbox-card" onClick={(ev) => ev.stopPropagation()}>
        <div className="message-lightbox-bar">
          <span className="mono">
            {lightbox.images.length > 1
              ? `${active.label} (${lightbox.current + 1}/${lightbox.images.length})`
              : active.label}
          </span>
          <div className="message-lightbox-actions">
            {lightbox.images.length > 1 ? (
              <>
                <button
                  type="button"
                  className="btn-ghost btn-compact"
                  onClick={() =>
                    onChange({
                      ...lightbox,
                      current: (lightbox.current - 1 + lightbox.images.length) % lightbox.images.length,
                    })
                  }
                >
                  {pick('Prev', '上一张')}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-compact"
                  onClick={() =>
                    onChange({
                      ...lightbox,
                      current: (lightbox.current + 1) % lightbox.images.length,
                    })
                  }
                >
                  {pick('Next', '下一张')}
                </button>
              </>
            ) : null}
            <a
              href={active.url}
              target="_blank"
              rel="noreferrer noopener"
              className="btn-ghost btn-compact"
            >
              {pick('Open full image ↗', '新标签页打开原图 ↗')}
            </a>
            <button
              type="button"
              className="btn-ghost btn-compact"
              onClick={() => onChange(null)}
            >
              {t('common.close')}
            </button>
          </div>
        </div>
        <div className="message-lightbox-stage">
          <img src={active.url} alt={active.label} className="message-lightbox-img" />
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}
