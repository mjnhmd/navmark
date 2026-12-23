import { useState } from 'react';
import { ApiError, TimeoutError, changeLinks, describeError, newIdempotencyKey, patchItem, type Item, type LinkAction, type PatchItemBody } from '../api';
import { useI18n } from '../i18n';
import { ConflictNotice } from './ConflictNotice';

interface Pending { value: LinkAction | PatchItemBody; version: number; key: string; links: boolean }
export function useItemWrite(item: Item, onSaved: (saved: Item) => void) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ version: number; current: string } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const execute = async (write: Pending): Promise<boolean> => {
    setBusy(true); setPending(write); setError(null); setConflict(null); setUncertain(false);
    try {
      const saved = write.links
        ? (await changeLinks(item.id, write.value as LinkAction, write.version, write.key)).item
        : await patchItem(item.id, write.value as PatchItemBody, { expectVersion: write.version, idempotencyKey: write.key });
      onSaved(saved); setPending(null); return true;
    } catch (err) {
      if (err instanceof ApiError && err.isVersionConflict) {
        setConflict({ version: err.currentVersion ?? item.version, current: JSON.stringify(err.currentItem ?? { version: err.currentVersion }, null, 2) });
      } else {
        setError(describeError(err).text); setUncertain(err instanceof TimeoutError);
      }
      return false;
    } finally { setBusy(false); }
  };
  return {
    busy, pending, error, conflict, uncertain,
    save: (value: LinkAction | PatchItemBody, links = false) => execute({ value, links, version: item.version, key: newIdempotencyKey() }),
    retry: () => pending ? execute(pending) : Promise.resolve(false),
    resubmit: () => pending && conflict ? execute({ ...pending, version: conflict.version, key: newIdempotencyKey() }) : Promise.resolve(false),
    dismiss: () => { setConflict(null); setPending(null); setError(null); setUncertain(false); },
  };
}
export type ItemWriter = ReturnType<typeof useItemWrite>;
export function ItemWriteFeedback({ writer }: { writer: ItemWriter }) {
  const { pick } = useI18n();
  return <>
    {writer.busy ? <p className="muted" role="status">{pick('Saving…', '正在保存…')}</p> : null}
    {writer.error ? <div className="notice notice-error" role="alert"><p>{writer.error}{writer.uncertain ? pick('; outcome pending confirmation — retry will reuse the original request.', '；结果待确认，重试会使用原请求。') : ''}</p><button className="btn" disabled={writer.busy} onClick={() => void writer.retry()}>{pick('Retry original request', '重试原请求')}</button></div> : null}
    {writer.conflict ? <ConflictNotice fieldLabel={pick('item', '事项')} currentValue={writer.conflict.current} submittedValue={JSON.stringify(writer.pending?.value, null, 2)} currentVersion={writer.conflict.version} onResubmit={() => void writer.resubmit()} onDismiss={writer.dismiss} busy={writer.busy} /> : null}
  </>;
}
