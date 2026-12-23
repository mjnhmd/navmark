import { useCallback, useEffect, useRef, useState } from 'react';

import {
  ApiError,
  TimeoutError,
  describeError,
  getItem,
  newIdempotencyKey,
  patchItem,
  type Item,
  type ItemStatus,
  type PatchItemBody,
} from '../api';
import { useI18n } from '../i18n';
import { FILTER_STATUSES, isBlocked, statusLabel } from '../labels';
import { ConflictNotice } from './ConflictNotice';

export interface StatusEditorProps {
  item: Item;
  /** 乐观更新、回滚、冲突快照与保存成功都通过它同步当前详情显示。 */
  onItemChange: (item: Item) => void;
  /** 服务端确认保存成功后的回调（不因乐观更新或回滚触发，用于同步看板与修改记录）。 */
  onSaved?: (item: Item) => void;
  onNotice?: (message: string) => void;
}

type Phase = 'idle' | 'saving' | 'timeout' | 'failed' | 'conflict';

type PendingNotice =
  | { kind: 'blocked-saved' }
  | { kind: 'blocked-cleared' }
  | { kind: 'undo-status'; status: ItemStatus }
  | { kind: 'undo-generic' };

interface PendingWrite {
  id: string;
  body: PatchItemBody;
  before: Item;
  expectVersion: number;
  idempotencyKey: string;
  submittedStatus?: ItemStatus;
  /** 这次写入是不是在改阻塞标记（决定提示文案与冲突栏对比的是状态还是阻塞原因）。 */
  submittedBlocked: boolean;
  /** 保存成功后的提示类型（重试/冲突重提时按当前语言解析，避免把「解除阻塞」说成「改状态」）。 */
  notice?: PendingNotice;
  isUndo?: boolean;
}

interface ConflictState {
  submittedBlocked: boolean;
  currentBlockedReason: string;
  submittedBlockedReason: string;
  currentStatus: ItemStatus;
  submittedStatus: ItemStatus;
  currentVersion: number | undefined;
  conflictingFields: string[];
}

export function buildBlockedPatch(
  before: Pick<Item, 'nextStep'>,
  blockedReasonDraft: string,
  nextStepDraft: string,
): PatchItemBody | null {
  const reason = blockedReasonDraft.trim();
  if (reason.length === 0) return null;
  const body: PatchItemBody = { blockedReason: reason };
  const nextStep = nextStepDraft.trim();
  if (nextStep.length > 0 && nextStep !== (before.nextStep ?? '').trim()) {
    body.nextStep = nextStep;
  }
  return body;
}

export function buildStatusUndoPatch(
  before: Pick<Item, 'status' | 'blockedReason' | 'nextStep'>,
  after: Pick<Item, 'status' | 'blockedReason' | 'nextStep'>,
  written: PatchItemBody,
): PatchItemBody | null {
  const body: PatchItemBody = {};
  if (written.status !== undefined && before.status !== after.status) {
    body.status = before.status;
  }
  if (written.blockedReason !== undefined && (before.blockedReason ?? null) !== (after.blockedReason ?? null)) {
    body.blockedReason = before.blockedReason ?? null;
  }
  if (written.nextStep !== undefined && (before.nextStep ?? null) !== (after.nextStep ?? null)) {
    body.nextStep = before.nextStep ?? null;
  }
  return Object.keys(body).length > 0 ? body : null;
}

/**
 * 状态修改器：乐观更新 + 失败回滚 + 409 并排对比重提 + 超时待确认（同一幂等键重试）+ 撤销。
 * 所有写入都带 expectVersion 与 Idempotency-Key，不静默覆盖别人的更新。
 *
 * 状态与阻塞是两件事：五段状态走「开发 → 测试 → 上线」主线，
 * 阻塞是正交标记（blockedReason 非空即为阻塞），因此阻塞单独一组控件，不占状态选项。
 */
export function StatusEditor({ item, onItemChange, onSaved, onNotice }: StatusEditorProps) {
  const { pick } = useI18n();
  const [phase, setPhase] = useState<Phase>('idle');
  const [target, setTarget] = useState<ItemStatus>(item.status);
  const [blockedReasonDraft, setBlockedReasonDraft] = useState(item.blockedReason ?? '');
  const [blockedEdit, setBlockedEdit] = useState(false);
  const [nextStepDraft, setNextStepDraft] = useState(item.nextStep ?? '');
  const [failedError, setFailedError] = useState<{ err: unknown } | null>(null);
  const [missingBlockedReason, setMissingBlockedReason] = useState(false);
  const [pending, setPending] = useState<PendingWrite | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [undo, setUndo] = useState<{ before: Item; after: Item; body: PatchItemBody } | null>(null);

  const itemRef = useRef(item);
  itemRef.current = item;

  const blocked = isBlocked(item);

  useEffect(() => {
    setPhase('idle');
    setTarget(item.status);
    setBlockedReasonDraft(item.blockedReason ?? '');
    setNextStepDraft(item.nextStep ?? '');
    setBlockedEdit(false);
    setFailedError(null);
    setMissingBlockedReason(false);
    setPending(null);
    setConflict(null);
    setUndo(null);
  }, [item.id]);

  useEffect(() => {
    setTarget(item.status);
  }, [item.status]);

  // 仅在空闲且未打开阻塞编辑框时与最新事项对齐草稿，失败回滚时保留用户正在输入的内容。
  useEffect(() => {
    if (phase === 'idle' && !blockedEdit) {
      setBlockedReasonDraft(item.blockedReason ?? '');
      setNextStepDraft(item.nextStep ?? '');
    }
  }, [item.blockedReason, item.nextStep, phase, blockedEdit]);

  const latest = useCallback(() => itemRef.current, []);

  const applyResult = useCallback(
    (saved: Item, current: PendingWrite) => {
      onItemChange(saved);
      onSaved?.(saved);
      setBlockedReasonDraft(saved.blockedReason ?? '');
      setNextStepDraft(saved.nextStep ?? '');
      setBlockedEdit(false);
      setUndo(current.isUndo ? null : { before: current.before, after: saved, body: current.body });
      setPending(null);
      setConflict(null);
      setFailedError(null);
      setPhase('idle');
      const noticeText = (() => {
        switch (current.notice?.kind) {
          case 'blocked-saved':
            return pick('Blocked reason saved', '已保存阻塞原因');
          case 'blocked-cleared':
            return pick('Blocker cleared', '已解除阻塞');
          case 'undo-status':
            return pick(
              `Undone, restored to "${statusLabel(current.notice.status)}"`,
              `已撤销，恢复为「${statusLabel(current.notice.status)}」`,
            );
          case 'undo-generic':
            return pick('Undid last change', '已撤销刚才的修改');
          default:
            return pick(`Saved: ${statusLabel(saved.status)}`, `已保存：${statusLabel(saved.status)}`);
        }
      })();
      onNotice?.(noticeText);
    },
    [onItemChange, onNotice, onSaved, pick],
  );

  const handleError = useCallback(
    async (err: unknown, current: PendingWrite) => {
      if (err instanceof TimeoutError) {
        setPending(current);
        setPhase('timeout');
        return;
      }
      if (err instanceof ApiError && err.isVersionConflict) {
        const snapshot = err.currentItem;
        let currentItem: Item = current.before;
        if (snapshot) {
          currentItem = snapshot;
        } else {
          const fetched = await getItem(current.before.id).catch(() => null);
          if (fetched) currentItem = fetched;
        }
        onItemChange(currentItem);
        setPending(current);
        setConflict({
          // 并列展示的是「同一个字段」的新旧值：改状态就对比状态，改阻塞就对比阻塞原因。
          submittedBlocked: current.submittedBlocked,
          currentBlockedReason: currentItem.blockedReason ?? '',
          submittedBlockedReason: current.body.blockedReason ?? '',
          currentStatus: currentItem.status,
          submittedStatus: current.submittedStatus ?? currentItem.status,
          currentVersion: err.currentVersion ?? currentItem.version,
          conflictingFields: err.conflictingFields,
        });
        setPhase('conflict');
        return;
      }
      // 保存失败：回滚到写入前的真实原值，输入内容保留，给出重试入口。
      onItemChange(current.before);
      setTarget(current.before.status);
      setPending(current);
      setFailedError({ err });
      setPhase('failed');
    },
    [onItemChange],
  );

  const write = useCallback(
    async (body: PatchItemBody, options: { notice?: PendingNotice; isUndo?: boolean } = {}) => {
      const before = latest();
      const submittedBlocked = body.blockedReason !== undefined;

      const current: PendingWrite = {
        id: before.id,
        body,
        before,
        expectVersion: before.version,
        idempotencyKey: newIdempotencyKey(),
        submittedBlocked,
        ...(body.status !== undefined ? { submittedStatus: body.status } : {}),
        ...(options.notice !== undefined ? { notice: options.notice } : {}),
        ...(options.isUndo ? { isUndo: true } : {}),
      };

      setPending(current);
      setConflict(null);
      setFailedError(null);
      setMissingBlockedReason(false);
      setPhase('saving');
      // 乐观更新：立刻按新值显示。
      onItemChange({
        ...before,
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.blockedReason !== undefined ? { blockedReason: body.blockedReason } : {}),
        ...(body.nextStep !== undefined ? { nextStep: body.nextStep } : {}),
      });

      try {
        const saved = await patchItem(before.id, body, {
          expectVersion: before.version,
          idempotencyKey: current.idempotencyKey,
        });
        applyResult(saved, current);
      } catch (err) {
        await handleError(err, current);
      }
    },
    [applyResult, handleError, latest, onItemChange],
  );

  const retry = useCallback(async () => {
    if (!pending) return;
    setPhase('saving');
    setFailedError(null);
    try {
      // 重试用同一个幂等键：服务端会把这次当成原请求的重放，不会重复写入。
      const saved = await patchItem(pending.id, pending.body, {
        expectVersion: pending.expectVersion,
        idempotencyKey: pending.idempotencyKey,
      });
      applyResult(saved, pending);
    } catch (err) {
      await handleError(err, pending);
    }
  }, [applyResult, handleError, pending]);

  /** 冲突后按当前版本重新提交（新的幂等键）。 */
  const resubmit = useCallback(async () => {
    if (!pending || !conflict) return;
    const before = latest();
    const key = newIdempotencyKey();
    const next: PendingWrite = {
      ...pending,
      before,
      expectVersion: conflict.currentVersion ?? before.version,
      idempotencyKey: key,
    };
    setPending(next);
    setPhase('saving');
    try {
      const saved = await patchItem(before.id, next.body, {
        expectVersion: next.expectVersion,
        idempotencyKey: key,
      });
      applyResult(saved, next);
    } catch (err) {
      await handleError(err, next);
    }
  }, [applyResult, conflict, handleError, latest, pending]);

  const undoLast = useCallback(() => {
    if (!undo) return;
    const reverseBody = buildStatusUndoPatch(undo.before, undo.after, undo.body);
    setUndo(null);
    if (!reverseBody) return;
    const notice: PendingNotice =
      reverseBody.status !== undefined
        ? { kind: 'undo-status', status: reverseBody.status }
        : { kind: 'undo-generic' };
    void write(reverseBody, { notice, isUndo: true });
  }, [undo, write]);

  const onSelect = (value: string) => {
    const next = value as ItemStatus;
    setTarget(next);
    setMissingBlockedReason(false);
    if (next === latest().status) return;
    // 换阶段不影响阻塞标记：只提交 status，避免在修改记录里留下空变更。
    void write({ status: next });
  };

  const openBlockedForm = () => {
    setBlockedReasonDraft(item.blockedReason ?? '');
    setNextStepDraft(item.nextStep ?? '');
    setMissingBlockedReason(false);
    setBlockedEdit(true);
  };

  const cancelBlockedForm = () => {
    setBlockedReasonDraft(item.blockedReason ?? '');
    setNextStepDraft(item.nextStep ?? '');
    setBlockedEdit(false);
    setMissingBlockedReason(false);
  };

  const submitBlocked = () => {
    const body = buildBlockedPatch(latest(), blockedReasonDraft, nextStepDraft);
    if (!body) {
      setMissingBlockedReason(true);
      return;
    }
    // 只写阻塞相关字段，不重复提交未变化的状态。
    void write(body, { notice: { kind: 'blocked-saved' } });
  };

  const clearBlocked = () => {
    void write({ blockedReason: null }, { notice: { kind: 'blocked-cleared' } });
  };

  const busy = phase === 'saving';
  const dirty =
    busy ||
    phase === 'timeout' ||
    (blockedEdit &&
      (blockedReasonDraft !== (item.blockedReason ?? '') || nextStepDraft !== (item.nextStep ?? '')));

  const currentStageIdx = Math.max(0, FILTER_STATUSES.indexOf(target));
  const errorInfo = phase === 'failed' && failedError ? describeError(failedError.err) : null;

  return (
    <section
      className="status-editor"
      aria-label={pick('Edit status', '修改状态')}
      aria-busy={busy ? 'true' : 'false'}
      data-dirty={dirty}
    >
      <div className="stage-stepper" role="group" aria-label={pick('Five-stage progress', '五段推进进度')}>
        {FILTER_STATUSES.map((status, idx) => {
          const isCurrent = status === target;
          const isCompleted = idx < currentStageIdx;
          const isBlockedHere = isCurrent && blocked;
          return (
            <button
              key={status}
              type="button"
              className={`stage-step${isCurrent ? ' is-current' : ''}${isCompleted ? ' is-done' : ''}${isBlockedHere ? ' is-blocked' : ''}`}
              disabled={busy}
              aria-pressed={isCurrent}
              title={pick(`Switch to "${statusLabel(status)}"`, `切换到「${statusLabel(status)}」`)}
              onClick={() => onSelect(status)}
            >
              <span className="stage-step-dot" aria-hidden="true">
                {isCompleted ? '✓' : idx + 1}
              </span>
              <span className="stage-step-label">{statusLabel(status)}</span>
            </button>
          );
        })}
      </div>

      <div className="status-editor-bar">
        <div className="status-editor-row">
          <label className="status-editor-label" htmlFor={`status-select-${item.id}`}>
            {pick('Status', '状态')}
          </label>
          <select
            id={`status-select-${item.id}`}
            className="select"
            value={target}
            disabled={busy}
            onChange={(event) => onSelect(event.target.value)}
          >
            {FILTER_STATUSES.map((status) => (
              <option key={status} value={status}>
                {statusLabel(status)}
              </option>
            ))}
          </select>
          {busy ? <span className="muted">{pick('Saving...', '正在保存…')}</span> : null}
        </div>

        <div className="status-editor-row status-editor-blocked-row">
          <span className="status-editor-label">{pick('Blocker', '阻塞')}</span>
          {blockedEdit ? null : blocked ? (
            <>
              <span className="badge badge-warn">{pick('Blocked', '阻塞中')}</span>
              <span className="status-editor-blocked-reason">{item.blockedReason}</span>
              <button type="button" className="btn btn-quiet" disabled={busy} onClick={openBlockedForm}>
                {pick('Edit reason / next step', '修改原因 / 下一步')}
              </button>
              <button type="button" className="btn btn-quiet" disabled={busy} onClick={clearBlocked}>
                {pick('Clear blocker', '解除阻塞')}
              </button>
            </>
          ) : (
            <>
              <span className="muted">{pick('Not blocked', '当前未阻塞')}</span>
              <button type="button" className="btn btn-quiet" disabled={busy} onClick={openBlockedForm}>
                {pick('Mark as blocked', '标记为阻塞')}
              </button>
            </>
          )}
        </div>
      </div>

      {blockedEdit ? (
        <div className="status-editor-blocked">
          <label className="field">
            <span className="field-label">{pick('Blocked reason (required)', '阻塞原因（必填）')}</span>
            <textarea
              className="input"
              rows={2}
              value={blockedReasonDraft}
              onChange={(event) => setBlockedReasonDraft(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">
              {pick('Next step (actionable step for blocked item)', '下一步（阻塞项要有可执行动作）')}
            </span>
            <input
              className="input"
              type="text"
              value={nextStepDraft}
              placeholder={pick('e.g., confirm API response fields with upstream', '例如：找上游确认接口返回字段')}
              onChange={(event) => setNextStepDraft(event.target.value)}
            />
          </label>
          <div className="status-editor-actions">
            <button type="button" className="btn btn-primary" onClick={submitBlocked} disabled={busy}>
              {pick('Save blocked reason', '保存阻塞原因')}
            </button>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={cancelBlockedForm}>
              {pick('Cancel', '取消')}
            </button>
          </div>
        </div>
      ) : null}

      {missingBlockedReason ? (
        <p className="field-error" role="alert">
          {pick('Enter a blocked reason before saving.', '阻塞必须填写原因，写好原因再保存。')}
        </p>
      ) : null}

      {phase === 'timeout' ? (
        <div className="notice notice-warn" role="status">
          <p className="notice-title">{pick('Request timed out; result unconfirmed', '请求超时，结果待确认')}</p>
          <p className="notice-meta">
            {pick(
              'The server may have saved it. Click "Retry" to confirm with the same idempotency key without writing twice.',
              '服务端可能已经写入。点「重试」会用同一个幂等键再确认一次，不会重复写入。',
            )}
          </p>
          <div className="notice-actions">
            <button type="button" className="btn btn-primary" onClick={() => void retry()}>
              {pick('Retry', '重试')}
            </button>
          </div>
        </div>
      ) : null}

      {phase === 'failed' && errorInfo ? (
        <div className="notice notice-error" role="alert">
          <p className="notice-title">
            {pick(
              'Save failed; rolled back to previous value (your input was kept)',
              '保存失败，已回滚到原值（输入内容保留）',
            )}
          </p>
          <p className="notice-meta">{errorInfo.text}</p>
          <div className="notice-actions">
            <button type="button" className="btn btn-primary" onClick={() => void retry()}>
              {errorInfo.action === 'reconnect' ? pick('Reconnect', '重连服务') : pick('Retry', '重试')}
            </button>
            {errorInfo.action === 'reconnect' && pending ? (
              <button type="button" className="btn btn-quiet" onClick={() => void retry()}>
                {pick('Retry with same input', '用原样内容重试')}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {phase === 'conflict' && conflict ? (
        <ConflictNotice
          fieldLabel={conflict.submittedBlocked ? pick('blocked reason', '阻塞原因') : pick('status', '状态')}
          currentValue={
            conflict.submittedBlocked
              ? conflict.currentBlockedReason || pick('(Not blocked)', '（无阻塞）')
              : statusLabel(conflict.currentStatus)
          }
          submittedValue={
            conflict.submittedBlocked
              ? conflict.submittedBlockedReason || pick('(Not blocked)', '（无阻塞）')
              : statusLabel(conflict.submittedStatus)
          }
          currentVersion={conflict.currentVersion}
          conflictingFields={conflict.conflictingFields}
          onResubmit={() => void resubmit()}
          onDismiss={() => {
            setConflict(null);
            setPending(null);
            setPhase('idle');
          }}
        />
      ) : null}

      {undo && phase === 'idle' ? (
        <p className="undo-line">
          {pick(
            `Saved change. Current status: "${statusLabel(undo.after.status)}"${isBlocked(undo.after) ? ' (blocked)' : ''}.`,
            `刚保存了一次修改，当前状态「${statusLabel(undo.after.status)}」${isBlocked(undo.after) ? '、且有阻塞原因' : ''}。`,
          )}
          <button type="button" className="btn btn-quiet" onClick={undoLast}>
            {pick('Undo last change', '撤销刚才的修改')}
          </button>
        </p>
      ) : null}
    </section>
  );
}
