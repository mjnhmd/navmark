import { useState } from 'react';

import { ApiError, describeError, newIdempotencyKey, patchItem, type Item } from '../api';
import { ConflictNotice } from './ConflictNotice';

export interface QuickNextStepProps {
  item: Item;
  onSaved: (item: Item) => void;
  onCancel: () => void;
  onNotice?: (message: string) => void;
}

/**
 * 「补充下一步」：只写用户输入的内容，不自动编造下一步。
 * 写入同样带 expectVersion 与幂等键，冲突时并排显示。
 */
export function QuickNextStep({ item, onSaved, onCancel, onNotice }: QuickNextStepProps) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ current: string; submitted: string; version: number } | null>(null);

  const save = async (expectVersion: number) => {
    const text = value.trim();
    if (text.length === 0) {
      setErrorText('先写下一条可执行的下一步，再保存。');
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      const saved = await patchItem(
        item.id,
        { nextStep: text },
        { expectVersion, idempotencyKey: newIdempotencyKey() },
      );
      onSaved(saved);
      onNotice?.(`已补充下一步：${text}`);
    } catch (err) {
      if (err instanceof ApiError && err.isVersionConflict) {
        setConflict({
          current: err.currentItem?.nextStep ?? '（空）',
          submitted: text,
          version: err.currentVersion ?? (err.currentItem?.version ?? item.version),
        });
      } else {
        setErrorText(describeError(err).text);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="quick-form" aria-label="补充下一步">
      <label className="field">
        <span className="field-label">下一步（阻塞项必须可执行）</span>
        <input
          className="input"
          type="text"
          value={value}
          placeholder="例如：等上游确认接口字段后再改解析"
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      {errorText ? (
        <p className="field-error" role="alert">
          {errorText}
        </p>
      ) : null}
      <div className="quick-form-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save(item.version)}>
          {busy ? '保存中…' : '保存下一步'}
        </button>
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
      {conflict ? (
        <ConflictNotice
          fieldLabel="下一步"
          currentValue={conflict.current}
          submittedValue={conflict.submitted}
          currentVersion={conflict.version}
          onResubmit={() => {
            setConflict(null);
            void save(conflict.version);
          }}
          onDismiss={() => setConflict(null)}
          busy={busy}
        />
      ) : null}
    </div>
  );
}
