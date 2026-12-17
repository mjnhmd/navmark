import { useState } from 'react';
import type { ItemKeyFact, ItemKind, ItemPlainBrief } from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { useI18n } from '../i18n';

export interface ItemPlainOverviewProps {
  kind: ItemKind;
  brief?: ItemPlainBrief | null;
  fallbackTitle?: string;
  fallbackDescription?: string;
  fallbackProgress?: string | null;
  refreshing?: boolean;
  onRefresh?: () => void;
  compact?: boolean;
  onNotice?: (message: string) => void;
}

interface StoryField {
  id: 'situation' | 'symptom' | 'cause' | 'fix';
  label: string;
  tone: 'neutral' | 'symptom' | 'cause' | 'fix';
  text: string;
}

function cleanFallbackText(raw: string | null | undefined, maxLen = 160): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(
      (line) =>
        !/^(?:Source:|Sender:|Channel:|Ticket:|來源：|来源：|发起人：|会话：|发生：|工单：|分析状态：)/i.test(
          line.trim(),
        ),
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export function ItemPlainOverview({
  kind,
  brief,
  fallbackTitle,
  fallbackDescription,
  fallbackProgress,
  refreshing = false,
  onRefresh,
  compact = false,
  onNotice,
}: ItemPlainOverviewProps) {
  const { t, pick, resolveText } = useI18n();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const isBug = kind === 'bug';
  const keyFacts: ItemKeyFact[] = brief?.keyFacts ?? [];

  const fields: StoryField[] = (() => {
    if (brief) {
      const items: StoryField[] = [
        {
          id: 'situation',
          label: isBug ? t('plain.situation') : t('plain.background'),
          tone: 'neutral',
          text: brief.situation,
        },
        {
          id: 'symptom',
          label: isBug ? t('plain.symptom') : t('plain.goal'),
          tone: 'symptom',
          text: brief.symptom,
        },
        {
          id: 'cause',
          label: isBug ? t('plain.cause') : t('plain.approach'),
          tone: 'cause',
          text: brief.cause,
        },
        {
          id: 'fix',
          label: isBug ? t('plain.fix') : t('plain.currentState'),
          tone: 'fix',
          text: brief.fix,
        },
      ];
      return items.filter((f) => f.text.trim().length > 0);
    }

    const desc = cleanFallbackText(fallbackDescription);
    const progress = cleanFallbackText(fallbackProgress);
    const title = cleanFallbackText(fallbackTitle, 110);
    if (!desc && !progress) return [];

    if (isBug) {
      return [
        ...(title
          ? [{ id: 'situation' as const, label: t('plain.situation'), tone: 'neutral' as const, text: title }]
          : []),
        ...(desc
          ? [{ id: 'symptom' as const, label: t('plain.symptom'), tone: 'symptom' as const, text: desc }]
          : []),
        {
          id: 'cause',
          label: t('plain.cause'),
          tone: 'cause',
          text: pick(
            'Root cause summary not distilled yet. Click Refresh Summary or inspect records below.',
            '暂未整理出原因说明，点击「重新整理」或查看下方记录。',
          ),
        },
        {
          id: 'fix',
          label: t('plain.fix'),
          tone: 'fix',
          text: progress || pick('No fix recorded yet.', '暂未记录修复改动。'),
        },
      ];
    }

    return [
      ...(desc
        ? [{ id: 'situation' as const, label: t('plain.background'), tone: 'neutral' as const, text: desc }]
        : []),
      ...(title
        ? [{ id: 'symptom' as const, label: t('plain.goal'), tone: 'symptom' as const, text: title }]
        : []),
      ...(progress
        ? [{ id: 'fix' as const, label: t('plain.currentState'), tone: 'fix' as const, text: progress }]
        : []),
    ];
  })();

  if (keyFacts.length === 0 && fields.length === 0 && !refreshing) {
    return null;
  }

  const handleCopyFact = async (fact: ItemKeyFact, idx: number) => {
    const labelText = resolveText(fact.label);
    const toCopy = fact.url ? `${labelText}: ${fact.url}` : fact.value;
    const token = `${fact.key}-${idx}`;
    const ok = await writeBrowserClipboard(toCopy);
    if (ok) {
      setCopiedKey(token);
      onNotice?.(pick(`Copied ${labelText}`, `已复制${labelText}`));
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === token ? null : curr));
      }, 1600);
    } else {
      onNotice?.(pick('Copy failed; select manually', '复制失败，请手动选中复制'));
    }
  };

  return (
    <div
      className={`plain-overview${compact ? ' is-compact' : ''}`}
      data-testid="item-plain-overview"
    >
      {fields.length > 0 || refreshing ? (
        <section
          className="plain-story-section"
          id="item-plain-story"
          aria-label={isBug ? t('plain.titleBug') : t('plain.titleReq')}
          data-testid="item-plain-story"
        >
          <div className="plain-section-head">
            <div className="plain-title-group">
              <h2 className="plain-section-title">
                {isBug ? t('plain.titleBug') : t('plain.titleReq')}
              </h2>
              {refreshing ? (
                <span className="plain-status-pill is-loading" role="status">
                  {t('plain.refreshing')}
                </span>
              ) : brief?.source === 'ai' ? (
                <span className="plain-status-pill">{pick('AI Brief', 'AI 整理')}</span>
              ) : brief?.source === 'plugin' ? (
                <span className="plain-status-pill">{pick('Plugin Brief', '插件提取')}</span>
              ) : null}
            </div>
            {onRefresh ? (
              <button
                type="button"
                className="btn btn-quiet plain-refresh-btn"
                disabled={refreshing}
                aria-label={t('plain.refresh')}
                onClick={onRefresh}
              >
                {refreshing ? t('plain.refreshing') : t('plain.refresh')}
              </button>
            ) : null}
          </div>

          {fields.length > 0 ? (
            <dl className="plain-story-grid">
              {fields.map((field) => (
                <div key={field.id} className={`plain-story-card plain-story-${field.tone}`}>
                  <dt className="plain-story-label">
                    <i className="plain-story-dot" aria-hidden="true" />
                    {field.label}
                  </dt>
                  <dd className="plain-story-body">{field.text}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="muted plain-story-loading">{t('plain.refreshing')}</p>
          )}
        </section>
      ) : null}

      {keyFacts.length > 0 ? (
        <section
          className="plain-facts-section"
          aria-label={t('plain.keyFacts')}
          data-testid="item-key-facts"
        >
          <div className="plain-section-head">
            <h2 className="plain-section-title">{t('plain.keyFacts')}</h2>
            <span className="plain-section-hint">{t('plain.keyFactsHint')}</span>
          </div>
          <dl className="plain-facts-grid">
            {keyFacts.map((fact, idx) => {
              const token = `${fact.key}-${idx}`;
              const copied = copiedKey === token;
              const tone = fact.tone ?? 'meta';
              const labelText = resolveText(fact.label);
              return (
                <div key={token} className={`plain-fact-item plain-fact-${tone}`}>
                  <dt className="plain-fact-label">{labelText}</dt>
                  <dd className="plain-fact-value-wrap">
                    {fact.url ? (
                      <a
                        className="plain-fact-link"
                        href={fact.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={fact.url}
                      >
                        {fact.value} <span aria-hidden="true">↗</span>
                      </a>
                    ) : (
                      <button
                        type="button"
                        className="plain-fact-copy-btn"
                        title={`${labelText}: ${fact.value}`}
                        onClick={() => void handleCopyFact(fact, idx)}
                      >
                        <span className="plain-fact-text">{fact.value}</span>
                        <span className="plain-fact-copy-tag" aria-hidden="true">
                          {copied ? t('common.copied') : t('common.copy')}
                        </span>
                      </button>
                    )}
                    {fact.url ? (
                      <button
                        type="button"
                        className="plain-fact-mini-copy"
                        aria-label={`${t('common.copy')} ${labelText}`}
                        onClick={() => void handleCopyFact(fact, idx)}
                      >
                        {copied ? t('common.copied') : t('common.copy')}
                      </button>
                    ) : null}
                  </dd>
                </div>
              );
            })}
          </dl>
        </section>
      ) : null}
    </div>
  );
}
