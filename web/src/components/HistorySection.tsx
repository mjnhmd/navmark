import type { ItemHistoryLink } from '../api';
import { formatTime } from '../format';

/**
 * 历史关联只展示定位元数据。正文留在创建关联的设备，网页不伪造「打开会话」入口。
 */
export function HistorySection({ itemId, links }: { itemId: string; links: ItemHistoryLink[] }) {
  if (!links.length) return null;
  return (
    <details className="history-links detail-disclosure" aria-label="相关开发对话">
      <summary>相关开发对话（{links.length}）</summary>
        <ul className="history-link-list">
          {links.map((link) => (
            <li className="history-link-item" key={link.id}>
              <div className="history-link-head">
                <strong>{link.sessionTitle ?? link.sessionId}</strong>
                <span className="badge">{link.harness}</span>
                {link.sessionAt ? <span className="muted">{formatTime(link.sessionAt)}</span> : null}
              </div>
              {link.note ? <p>{link.note}</p> : null}
              <details className="record-technical-details"><summary>查看原文的方式</summary>
                <p className="muted">原文保存在设备 <code>{link.deviceId}</code>，在该设备运行 <code>navmark history read {link.sessionId}</code>。</p>
              </details>
            </li>
          ))}
        </ul>
    </details>
  );
}
