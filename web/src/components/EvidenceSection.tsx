import type { EvidenceRef } from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';
import { EmptyState } from './EmptyState';

/** Collector uses available; present is accepted for older fixtures/imports. */
function isStale(evidence: EvidenceRef): boolean {
  return evidence.state !== 'present' && evidence.state !== 'available';
}

/**
 * 证据区默认折叠（第一屏只放目标/进展/下一步），但失效证据必须能看到状态。
 */
export function EvidenceSection({ evidence }: { evidence: EvidenceRef[] }) {
  const { pick } = useI18n();
  if (!evidence.length) return null;
  const stale = evidence.filter(isStale).length;
  return (
    <details className="evidence detail-disclosure" aria-label={pick('References', '参考资料')}>
      <summary className="evidence-summary">
        {pick(`References (${evidence.length})`, `参考资料（${evidence.length}）`)}
        {stale > 0 ? <span className="badge badge-warn">{pick(`${stale} stale`, `其中 ${stale} 条已失效`)}</span> : null}
      </summary>

        <ul className="evidence-list">
          {evidence.map((item) => (
            <li className="evidence-item" key={item.id} data-state={item.state}>
              <div className="evidence-head">
                <span className="evidence-role">
                  {item.kind === 'doc'
                    ? pick('Project doc', '项目文档')
                    : item.kind === 'commit'
                      ? pick('Commit', '代码提交')
                      : item.kind === 'tracker'
                        ? pick('Tracker', '工单')
                        : pick('Reference', '参考资料')}
                </span>
                {item.path ? <code className="mono">{item.path}</code> : null}
                {item.commitSha ? <code className="mono">{item.commitSha.slice(0, 12)}</code> : null}
                <span className="muted">{pick('Recorded', '记录于')} {formatTime(item.observedAt)}</span>
                {isStale(item) ? (
                  <span className="badge badge-warn">{pick(`Stale (${item.state})`, `已失效（${item.state}）`)}</span>
                ) : null}
              </div>
              {item.excerpt ? <p className="evidence-excerpt">{item.excerpt}</p> : null}
              {item.note ? <p className="muted">{item.note}</p> : null}
            </li>
          ))}
        </ul>

      {stale > 0 ? (
        <EmptyState
          kind="source-stale"
          compact
          hint={pick(
            'The source was deleted or the branch moved. Historical evidence is kept here, but no longer counts as evidence for the current implementation.',
            '来源被删除或分支已移动。历史证据保留在这里，但不再作为当前实现的证据。',
          )}
        />
      ) : null}
    </details>
  );
}
