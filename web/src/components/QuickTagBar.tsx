import { useEffect, useState } from 'react';
import { describeError, tagNegativeSampleApi } from '../api';
import { useI18n } from '../i18n';

export interface QuickTagFeedback {
  id: number;
  summary: string;
  tags: string[];
}

export interface QuickTagBarProps {
  feedback: QuickTagFeedback | null;
  onDismiss: () => void;
  onTagged?: (tag: string) => void;
  onNotice?: (message: string) => void;
  autoHideMs?: number;
}

export function QuickTagBar({
  feedback,
  onDismiss,
  onTagged,
  onNotice,
  autoHideMs = 8_000,
}: QuickTagBarProps) {
  const { pick } = useI18n();
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setSelectedTag(null);
    setSaving(false);
    if (!feedback || autoHideMs <= 0 || typeof window === 'undefined') return;
    const timer = window.setTimeout(() => {
      onDismiss();
    }, autoHideMs);
    return () => window.clearTimeout(timer);
  }, [feedback, autoHideMs, onDismiss]);

  if (!feedback) return null;

  const handlePick = async (tag: string) => {
    if (saving) return;
    setSaving(true);
    setSelectedTag(tag);
    try {
      if (feedback.id > 0) {
        await tagNegativeSampleApi(feedback.id, tag);
      }
      onTagged?.(tag);
      onNotice?.(
        pick(
          `Recorded correction tag "${tag}"; future automation will avoid this pattern`,
          `已记录纠偏原因「${tag}」，后续同类判断将自动规避`,
        ),
      );
      onDismiss();
    } catch (err) {
      onNotice?.(describeError(err).text);
      setSaving(false);
    }
  };

  return (
    <div className="quick-tag-bar" role="status" aria-live="polite">
      <div className="quick-tag-main">
        <span className="quick-tag-dot" aria-hidden="true" />
        <span className="quick-tag-summary">{feedback.summary}</span>
      </div>
      {feedback.tags.length > 0 ? (
        <div
          className="quick-tag-chips"
          role="group"
          aria-label={pick('Optional correction tags', '可选纠偏原因')}
        >
          <span className="quick-tag-hint">{pick('Tag reason:', '顺手标原因：')}</span>
          {feedback.tags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={`quick-tag-chip${selectedTag === tag ? ' is-selected' : ''}`}
              disabled={saving}
              onClick={() => void handlePick(tag)}
            >
              {tag}
            </button>
          ))}
        </div>
      ) : null}
      <button
        type="button"
        className="quick-tag-close"
        aria-label={pick('Dismiss', '关闭纠偏提示')}
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  );
}
