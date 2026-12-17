import { useEffect, useRef, useState } from 'react';
import type { Item, ItemStatus } from '../api';
import {
  createBoardBatch, createBoardUndo, runBoardBatch,
  type BoardBatchFailure, type BoardBatchIntent, type BoardBatchOutcome, type BoardBatchSelection,
} from '../boardBatch';
import { MOVE_TARGETS, statusLabel } from '../labels';

interface BatchReport extends BoardBatchOutcome {
  kind: 'move' | 'undo';
  priorFailures: BoardBatchFailure[];
}

export function BoardBatch({
  selected, visibleItems, changedItems, allVisibleSelected, onSelectAll, onClearSelection, onSelectionChange,
  onReconfirmChanged,
  onFinished, onLockChange, onExit,
}: {
  selected: BoardBatchSelection[];
  visibleItems: Item[];
  changedItems: Item[];
  allVisibleSelected: boolean;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onSelectionChange: (items: BoardBatchSelection[]) => void;
  onReconfirmChanged: () => void;
  onFinished: (saved: Item[], current: Item[]) => void;
  onLockChange: (locked: boolean) => void;
  onExit: () => void;
}) {
  const [target, setTarget] = useState<ItemStatus | ''>('');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<BatchReport | null>(null);
  const executing = useRef(false);
  const cancellation = useRef<AbortController | null>(null);
  const uncertain = Boolean(report?.uncertain);
  useEffect(() => {
    const cancel = () => cancellation.current?.abort();
    window.addEventListener('navmark:cancel-batch', cancel);
    return () => { window.removeEventListener('navmark:cancel-batch', cancel); cancel(); };
  }, []);

  const execute = async (intents: BoardBatchIntent[], kind: BatchReport['kind'], previous?: BatchReport, priorFailures: BoardBatchFailure[] = []) => {
    if (executing.current) return;
    executing.current = true;
    const controller = new AbortController();
    cancellation.current = controller;
    setBusy(true);
    onLockChange(true);
    try {
      const current = await runBoardBatch(intents, undefined, undefined, controller.signal);
      if (controller.signal.aborted) return;
      const next: BatchReport = {
        ...current,
        kind,
        priorFailures: previous?.priorFailures ?? priorFailures,
        succeeded: [...(previous?.succeeded ?? []), ...current.succeeded],
        skipped: [...(previous?.skipped ?? []), ...current.skipped],
        failed: [...(previous?.failed ?? []), ...current.failed],
      };
      setReport(next);
      if (kind === 'move') {
        onSelectionChange([
          ...next.failed.map((failure) => failure.intent.item),
          ...(next.uncertain ? [next.uncertain.intent.item] : []),
          ...next.waiting.map((intent) => intent.item),
        ]);
      }
      const saved = current.succeeded.map((entry) => entry.saved);
      const conflicts = current.failed.flatMap((entry) => entry.currentItem ? [entry.currentItem] : []);
      if (saved.length || conflicts.length || current.uncertain) onFinished(saved, conflicts);
      onLockChange(Boolean(next.uncertain));
    } finally {
      executing.current = false;
      cancellation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const apply = () => {
    if (!target || selected.length === 0 || busy || uncertain || report || changedItems.length) return;
    const batch = createBoardBatch(selected, target);
    void execute(batch.intents, 'move');
  };
  const retry = () => {
    if (!report?.uncertain || busy) return;
    void execute([report.uncertain.intent, ...report.waiting], report.kind, report);
  };
  const undo = () => {
    if (!report || report.kind !== 'move' || report.uncertain || busy) return;
    void execute(createBoardUndo(report.succeeded), 'undo', undefined, [...report.priorFailures, ...report.failed]);
  };

  return <section className="board-batch" aria-label="看板批量操作" data-dirty={busy || uncertain} data-batch-inflight={busy} data-batch-uncertain={uncertain}>
    <div className="board-batch-controls">
      <strong aria-live="polite">已选 {selected.length} 项</strong>
      <button type="button" className="btn" disabled={busy || uncertain || visibleItems.length === 0} onClick={onSelectAll}>
        {allVisibleSelected ? '取消全选' : '全选当前显示'}
      </button>
      <button type="button" className="btn btn-quiet" disabled={busy || uncertain || selected.length === 0} onClick={onClearSelection}>清空选择</button>
      <label className="board-batch-target">修改状态
        <select className="select" aria-label="批量修改到状态" value={target} disabled={busy || uncertain} onChange={(event) => setTarget(event.target.value as ItemStatus | '')}>
          <option value="">选择状态</option>
          {MOVE_TARGETS.map((status) => <option key={status} value={status}>{statusLabel(status)}</option>)}
        </select>
      </label>
      <button type="button" className="btn btn-primary" disabled={busy || uncertain || Boolean(report) || changedItems.length > 0 || !target || selected.length === 0} onClick={apply}>
        {busy ? '正在更新…' : '批量修改'}
      </button>
      <button type="button" className="btn btn-quiet board-batch-exit" disabled={busy || uncertain} onClick={onExit}>退出多选</button>
    </div>
    <p className="board-batch-hint">只处理已勾选的可见事项；筛选后隐藏的事项会自动取消选择。</p>
    {changedItems.length ? <div className="board-batch-retry" role="alert">
      <span>已选事项发生变化：{changedItems.map((item) => `${item.id}（当前${statusLabel(item.status)}）`).join('、')}；请先确认当前状态。</span>
      <button type="button" className="btn" disabled={busy || uncertain} onClick={onReconfirmChanged}>按当前状态重新选择</button>
    </div> : null}
    {report ? <div className="board-batch-result" aria-live="polite">
      <p role="status">
        {report.kind === 'undo' ? '撤销结果' : '批量修改结果'}：成功 {report.succeeded.length} 项
        {report.skipped.length ? `，已核对为目标状态 ${report.skipped.length} 项（未更新）` : ''}
        {report.failed.length ? `，失败 ${report.failed.length} 项` : ''}
        {report.uncertain ? `，待确认 1 项，未执行 ${report.waiting.length} 项` : ''}。
      </p>
      {report.failed.length ? <ul className="board-batch-failures">
        {report.failed.map((failure) => <li key={failure.intent.item.id}><code>{failure.intent.item.id}</code> {failure.intent.item.title}：{failure.message}</li>)}
      </ul> : null}
      {report.priorFailures.length ? <div><p>原批次未成功的事项：</p><ul className="board-batch-failures">
        {report.priorFailures.map((failure) => <li key={failure.intent.item.id}><code>{failure.intent.item.id}</code> {failure.intent.item.title}：{failure.message}</li>)}
      </ul></div> : null}
      {report.uncertain ? <div className="board-batch-retry" role="alert">
        <span><code>{report.uncertain.intent.item.id}</code> 结果待确认：{report.uncertain.message}；后续事项尚未执行。</span>
        <button type="button" className="btn" disabled={busy} onClick={retry}>重试原请求并继续</button>
      </div> : null}
      {!report.uncertain && report.kind === 'move' && report.succeeded.length ? <button type="button" className="btn" disabled={busy} onClick={undo}>撤销成功的 {report.succeeded.length} 项</button> : null}
      {!report.uncertain ? <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => setReport(null)}>
        {report.kind === 'move' && report.succeeded.length ? '关闭结果（放弃本次撤销）' : '关闭结果'}
      </button> : null}
    </div> : null}
  </section>;
}
