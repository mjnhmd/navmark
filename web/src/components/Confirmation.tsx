import { useEffect, useRef } from 'react';
import { useI18n } from '../i18n';

export function Confirmation({ title, descriptionId, children, cancelLabel, confirmLabel, busy = false, confirmDisabled = false, danger = false, onCancel, onConfirm }: {
  title: string;
  descriptionId: string;
  children: React.ReactNode;
  cancelLabel?: string;
  confirmLabel: string;
  busy?: boolean;
  confirmDisabled?: boolean;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { pick } = useI18n();
  const resolvedCancelLabel = cancelLabel ?? pick('Cancel', '取消');
  const panel = useRef<HTMLElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancel.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);

  return <div className="confirmation-overlay"><section ref={panel} className="confirmation-panel" role="alertdialog" aria-modal="true" aria-label={title} aria-describedby={descriptionId} onKeyDown={(event) => {
    if (event.key === 'Escape' && !busy) { event.preventDefault(); onCancel(); }
    if (event.key !== 'Tab') return;
    const buttons = panel.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    if (!buttons?.length) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }}>
    <h2>{title}</h2>
    {children}
    <div className="confirmation-actions"><button ref={cancel} type="button" className="btn" disabled={busy} onClick={onCancel}>{resolvedCancelLabel}</button><button type="button" className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={busy || confirmDisabled} onClick={onConfirm}>{confirmLabel}</button></div>
  </section></div>;
}
