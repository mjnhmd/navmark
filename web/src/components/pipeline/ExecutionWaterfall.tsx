import { useEffect, useState } from 'react';
import { useI18n, type I18nContextValue } from '../../i18n';
import type {
  ExecutionWaterfallModel,
  WaterfallSpan,
  WaterfallSpanStatus,
  WaterfallSpanTone,
} from '../../pipeline/pipelineData';

export interface ExecutionWaterfallProps {
  model: ExecutionWaterfallModel;
  itemId: string;
  blocked?: boolean;
  onJumpRule?: (ruleId: number) => void;
}

function statusDisplayLabel(
  status: WaterfallSpanStatus,
  t: I18nContextValue['t'],
): string {
  switch (status) {
    case 'done':
      return 'DONE';
    case 'inline':
      return 'INLINE';
    case 'isolated':
      return 'ISOLATED';
    case 'running':
      return t('po.wf.status.running');
    case 'waiting':
      return t('po.wf.status.waiting');
    case 'pass':
      return 'PASS';
    case 'blocked':
      return 'BLOCKED';
    case 'conditional':
      return 'COND';
    case 'idle':
      return 'PENDING';
  }
}

function barClassFor(span: WaterfallSpan): string {
  if (span.status === 'running') return 'po-wf-bar po-wf-bar-running';
  switch (span.tone) {
    case 'ok':
      return 'po-wf-bar po-wf-bar-ok';
    case 'accent':
      return 'po-wf-bar po-wf-bar-accent';
    case 'orange':
      return 'po-wf-bar po-wf-bar-orange';
    case 'warn':
      return 'po-wf-bar po-wf-bar-warn';
    case 'slate':
      return 'po-wf-bar po-wf-bar-slate';
  }
}

function stateToneClassFor(tone: WaterfallSpanTone): string {
  switch (tone) {
    case 'ok':
      return 'po-wf-state po-tone-ok';
    case 'accent':
      return 'po-wf-state po-tone-accent';
    case 'orange':
      return 'po-wf-state po-tone-orange';
    case 'warn':
      return 'po-wf-state po-tone-warn';
    case 'slate':
      return 'po-wf-state po-tone-slate';
  }
}

function formatSpanMetaSummary(span: WaterfallSpan): string | null {
  const parts: string[] = [];
  if (typeof span.meta.changedFilesCount === 'number' && span.meta.changedFilesCount > 0) {
    parts.push(`${span.meta.changedFilesCount} files`);
  }
  if (typeof span.meta.commitsCount === 'number' && span.meta.commitsCount > 0) {
    parts.push(`${span.meta.commitsCount} commit`);
  }
  if (parts.length > 0) return parts.join(' · ');
  if (span.meta.branch) return span.meta.branch;
  if (span.meta.model) return span.meta.model;
  if (typeof span.meta.commandsCount === 'number' && span.meta.commandsCount > 0) {
    return `${span.meta.commandsCount} cmds`;
  }
  if (span.meta.stepId) return `STEP #${span.meta.stepId}`;
  return null;
}

export function ExecutionWaterfall({
  model,
  itemId,
  blocked = false,
  onJumpRule,
}: ExecutionWaterfallProps) {
  const { t } = useI18n();
  const [selectedIdx, setSelectedIdx] = useState<number>(model.defaultSelectedIndex);

  useEffect(() => {
    setSelectedIdx(model.defaultSelectedIndex);
  }, [itemId, model.defaultSelectedIndex]);

  if (model.spans.length === 0) return null;

  const safeIdx = Math.min(Math.max(0, selectedIdx), model.spans.length - 1);
  const activeSpan = model.spans[safeIdx] ?? null;
  const hasRunning = model.spans.some((s) => s.status === 'running');
  const ledClass = blocked
    ? 'po-led po-led-orange po-led-sq'
    : hasRunning
      ? 'po-led po-led-orange po-led-heartbeat'
      : 'po-led po-led-ok';

  const firstRuleId = activeSpan?.meta.ruleIds?.[0];
  const metaSummary = activeSpan ? formatSpanMetaSummary(activeSpan) : null;
  const compactThreadLabel = model.threadLabel.replace(/^agent\/mcp:/, 'agent:');
  const fullHeaderMeta = `${model.threadLabel} · ${model.statusBadge}`;

  return (
    <section
      className="po-insp-card po-insp-card-flush"
      aria-label={t('po.wf.title')}
      data-testid="execution-waterfall"
    >
      <div className="po-insp-card-head po-wf-head">
        <span className="po-insp-card-head-left po-wf-head-title">
          <span className={ledClass} aria-hidden="true" />
          <span>{t('po.wf.title')}</span>
        </span>
        <span className="po-insp-card-sub po-wf-head-sub" title={fullHeaderMeta}>
          {compactThreadLabel}
        </span>
      </div>

      <div className="po-wf-ruler" aria-hidden="true">
        <span>STEP / EXECUTION SPAN</span>
        <div className="po-wf-axis">
          {model.axisTicks.map((tick, i) => (
            <span key={`${tick}-${i}`}>{tick}</span>
          ))}
        </div>
        <span className="po-wf-ruler-right">LATENCY</span>
      </div>

      <div className="po-wf-rows" role="listbox" aria-label={t('po.wf.stepsAria', { id: itemId })}>
        {model.spans.map((span, idx) => {
          const isSelected = idx === safeIdx;
          const leftPct = Math.min(94, Math.max(0, span.startPct));
          const widthPct = Math.max(3, Math.min(100 - leftPct, span.widthPct));
          const showTagInside = Boolean(span.sublabel) && widthPct > 26;
          const rowClass = isSelected ? 'po-wf-row po-wf-row-selected' : 'po-wf-row';
          const labelClass = span.isChild ? 'po-wf-label po-wf-label-child' : 'po-wf-label';
          const barClass = barClassFor(span);
          const stateClass = stateToneClassFor(span.tone);

          return (
            <button
              key={`${span.stepNo}-${idx}`}
              type="button"
              role="option"
              aria-selected={isSelected}
              className={rowClass}
              onClick={() => setSelectedIdx(idx)}
            >
              <span className={labelClass}>
                <span className="po-wf-idx">{span.stepNo}</span>
                <span className="po-wf-name" title={span.label}>
                  {span.label}
                </span>
              </span>
              <span className="po-wf-track" aria-hidden="true">
                <span
                  className={barClass}
                  style={{
                    left: `${leftPct.toFixed(1)}%`,
                    width: `${widthPct.toFixed(1)}%`,
                  }}
                  title={`${span.label} (${span.durationLabel})`}
                >
                  {showTagInside ? (
                    <span className="po-wf-bar-tag">{span.sublabel}</span>
                  ) : null}
                </span>
              </span>
              <span className="po-wf-status">
                <span className="po-wf-dur">{span.durationLabel}</span>
                <span className={stateClass}>{statusDisplayLabel(span.status, t)}</span>
              </span>
            </button>
          );
        })}
      </div>

      {activeSpan ? (
        <div className="po-wf-readout" data-testid="wf-readout">
          <div className="po-wf-readout-left">
            <span className="po-badge po-badge-solid-accent po-mono">
              SPAN {activeSpan.stepNo}
            </span>
            <span className="po-wf-readout-note" title={activeSpan.note}>
              {activeSpan.note}
            </span>
          </div>
          {firstRuleId !== undefined && onJumpRule ? (
            <button
              type="button"
              className="po-btn-key po-btn-sm po-btn-accent po-mono"
              onClick={() => onJumpRule(firstRuleId)}
            >
              {t('po.wf.viewRule', { ruleId: firstRuleId })}
            </button>
          ) : metaSummary ? (
            <span className="po-wf-readout-meta">{metaSummary}</span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
