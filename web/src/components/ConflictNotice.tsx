import { useI18n } from '../i18n';

export interface ConflictNoticeProps {
  /** 服务端当前值（别人已经写入的）。 */
  currentValue: string;
  /** 我这次想写入的值。 */
  submittedValue: string;
  currentVersion?: number | undefined;
  conflictingFields?: string[] | undefined;
  fieldLabel?: string;
  /** 两列表头的文案，默认是「状态」场景的说法。 */
  currentHeader?: string;
  submittedHeader?: string;
  onResubmit?: () => void;
  onDismiss?: () => void;
  /** 正在重新提交。 */
  busy?: boolean;
}

/**
 * 409 版本冲突：并排展示当前值与本次修改，让用户决定是否重提。
 * 不静默覆盖别人的更新，也不用 toast 打发掉。
 */
export function ConflictNotice({
  currentValue,
  submittedValue,
  currentVersion,
  conflictingFields,
  fieldLabel,
  currentHeader,
  submittedHeader,
  onResubmit,
  onDismiss,
  busy = false,
}: ConflictNoticeProps) {
  const { pick } = useI18n();
  const resolvedFieldLabel = fieldLabel ?? pick('status', '状态');
  const resolvedCurrentHeader = currentHeader ?? pick('Current value (saved)', '当前值（已保存）');
  const resolvedSubmittedHeader = submittedHeader ?? pick('Your change (not saved)', '本次修改（未写入）');

  return (
    <div className="notice notice-conflict" role="alert" data-testid="conflict-notice">
      <p className="notice-title">
        {pick(
          `This ${resolvedFieldLabel} was modified elsewhere (version ${currentVersion ?? 'unknown'}); your change was not saved`,
          `这条${resolvedFieldLabel}已被别处修改（版本 ${currentVersion ?? '未知'}），本次修改没有写入`,
        )}
      </p>
      {conflictingFields && conflictingFields.length > 0 ? (
        <p className="notice-meta">
          {pick(
            `Conflicting fields: ${conflictingFields.join(', ')}`,
            `冲突字段：${conflictingFields.join('、')}`,
          )}
        </p>
      ) : null}
      <table className="conflict-table">
        <thead>
          <tr>
            <th scope="col">{resolvedCurrentHeader}</th>
            <th scope="col">{resolvedSubmittedHeader}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>{currentValue}</td>
            <td>{submittedValue}</td>
          </tr>
        </tbody>
      </table>
      <div className="notice-actions">
        {onResubmit ? (
          <button type="button" className="btn btn-primary" onClick={onResubmit} disabled={busy}>
            {busy ? pick('Resubmitting...', '正在重新提交…') : pick('Resubmit on current version', '按当前版本重新提交')}
          </button>
        ) : null}
        {onDismiss ? (
          <button type="button" className="btn btn-quiet" onClick={onDismiss} disabled={busy}>
            {pick('Discard this change', '放弃本次修改')}
          </button>
        ) : null}
      </div>
    </div>
  );
}
