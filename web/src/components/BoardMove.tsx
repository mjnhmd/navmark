import { useEffect, useRef, useState } from 'react';
import type { Item, ItemStatus } from '../api';
import { useI18n } from '../i18n';
import { statusLabel } from '../labels';
import { ItemWriteFeedback, useItemWrite } from './ItemWrite';

/**
 * 看板跨列移动的确认条。
 *
 * 阻塞不在这里处理：它不是看板列，也不是状态值，而是 `blockedReason` 非空这个正交标记，
 * 需要写原因，放在事项详情的状态编辑器里做，避免「拖一下就变成阻塞却没有原因」。
 */
export function BoardMove({ item, target, onSaved, onClose }: {
  item: Item; target: ItemStatus; onSaved: (saved: Item) => void; onClose: () => void;
}) {
  const { pick } = useI18n();
  const [done, setDone] = useState<Item | null>(null);
  const undoing = useRef(false);
  const started = useRef(false);
  // 成功后父组件会 refresh，item 属性会变成新版本；撤销必须回到打开确认条时的旧状态，
  // 不能跟着刷新后的属性走，否则“撤销”写入的还是目标状态，成了空操作。
  // 只提交 status：拖放不碰阻塞原因和下一步，多提交这两个字段只会留下内容没变的空修订记录。
  const original = useRef(item);
  const writer = useItemWrite(done ?? item, (saved) => { onSaved(saved); if (undoing.current) onClose(); else setDone(saved); });
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void writer.save({ status: target });
  }, []);
  return <section className="board-move notice" aria-label={pick('Board status update', '看板状态更新')} data-dirty={writer.busy || writer.uncertain}>
    <div className="editor-heading"><strong>{item.title}</strong><button className="btn btn-quiet" disabled={writer.busy || writer.uncertain} onClick={onClose}>{pick('Close status action', '关闭状态操作')}</button></div>
    {done
      ? <div className="editor-actions"><span role="status">{pick(`Updated to "${statusLabel(done.status)}"`, `已更新为「${statusLabel(done.status)}」`)}</span><button className="btn" disabled={writer.busy} onClick={() => { undoing.current = true; void writer.save({ status: original.current.status }); }}>{pick('Undo move', '撤销这次移动')}</button></div>
      : <p className="muted">{pick(`Moving to "${statusLabel(target)}"; the card will move to that column once saved.`, `正在移动到「${statusLabel(target)}」；保存后卡片会进入对应列。`)}</p>}
    <ItemWriteFeedback writer={writer} />
  </section>;
}
