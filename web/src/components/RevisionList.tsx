/**
 * 事项详情的「修改记录」。
 *
 * `item_revision` 存的是审计数据（内部动作码 + 原始入参 JSON），直接打印没人看得懂。
 * 这里只显示一行人话摘要（谁 · 什么时候 · 改了什么），机器格式收进「原始记录」折叠区，
 * 需要排查冲突或核对入参时才展开。
 */
import { revisionActorLabel, revisionFieldLabel, revisionText } from '../../../src/domain/revisionText';
import type { RevisionEntry } from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';

export interface RevisionListProps {
  revisions: RevisionEntry[];
}

export function RevisionList({ revisions }: RevisionListProps) {
  const { pick } = useI18n();
  if (revisions.length === 0) {
    return <p className="muted">{pick('No revisions recorded yet.', '这条还没有改过。')}</p>;
  }
  return (
    <ul className="revision-list">
      {revisions.map((revision) => {
        const text = revisionText(revision);
        return (
          <li key={`${revision.version}-${revision.field}-${revision.at}`}>
            <code className="mono">v{revision.version}</code>
            <span className="revision-field">{revisionFieldLabel(revision.field)}</span>
            <span className="revision-detail">{text.detail}</span>
            <span className="muted">
              {revisionActorLabel(revision.actor)} · {formatTime(revision.at)}
            </span>
            {text.raw ? (
              <details className="revision-raw">
                <summary>{pick('Raw payload', '原始记录')}</summary>
                <pre>{text.raw}</pre>
              </details>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
