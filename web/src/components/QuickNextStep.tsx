import { useState } from 'react';

import { ApiError, describeError, newIdempotencyKey, patchItem, type Item } from '../api';
import { useI18n } from '../i18n';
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
  const { pick } = useI18n();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<{ kind: 'empty' } | { kind: 'api'; err: unknown } | null>(null);
  const [conflict, setConflict] = useState<{ current: string | null; submitted: string; version: number } | null>(null);

  const errorText =
    errorState === null
      ? null
      : errorState.kind === 'empty'
        ? pick('Enter an actionable next step before saving.', '先写下一条可执行的下一步，再保存。')
        : describeError(errorState.err).text;

  const save = async (expectVersion: number) => {
    const text = value.trim();
    if (text.length === 0) {
      setErrorState({ kind: 'empty' });
      return;
    }
    setBusy(true);
    setErrorState(null);
    try {
      const saved = await patchItem(
        item.id,
        { nextStep: text },
        { expectVersion, idempotencyKey: newIdempotencyKey() },
      );
      onSaved(saved);
      onNotice?.(pick(`Next step added: ${text}`, `已补充下一步：${text}`));
    } catch (err) {
      if (err instanceof ApiError && err.isVersionConflict) {
        setConflict({
          current: err.currentItem?.nextStep ?? null,
          submitted: text,
          version: err.currentVersion ?? (err.currentItem?.version ?? item.version),
        });
      } else {
        setErrorState({ kind: 'api', err });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="quick-form" aria-label={pick('Add next step', '补充下一步')}>
      <label className="field">
        <span className="field-label">{pick('Next step (must be actionable for blocked items)', '下一步（阻塞项必须可执行）')}</span>
        <input
          className="input"
          type="text"
          value={value}
          placeholder={pick('e.g., confirm API fields with upstream before updating parser', '例如：等上游确认接口字段后再改解析')}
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
          {busy ? pick('Saving...', '保存中…') : pick('Save next step', '保存下一步')}
        </button>
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={onCancel}>
          {pick('Cancel', '取消')}
        </button>
      </div>
      {conflict ? (
        <ConflictNotice
          fieldLabel={pick('next step', '下一步')}
          currentValue={conflict.current ?? pick('(Empty)', '（空）')}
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
