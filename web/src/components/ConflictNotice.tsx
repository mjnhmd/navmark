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
  fieldLabel = '状态',
  currentHeader = '当前值（已保存）',
  submittedHeader = '本次修改（未写入）',
  onResubmit,
  onDismiss,
  busy = false,
}: ConflictNoticeProps) {
  return (
    <div className="notice notice-conflict" role="alert" data-testid="conflict-notice">
      <p className="notice-title">
        这条{fieldLabel}已被别处修改（版本 {currentVersion ?? '未知'}），本次修改没有写入
      </p>
      {conflictingFields && conflictingFields.length > 0 ? (
        <p className="notice-meta">冲突字段：{conflictingFields.join('、')}</p>
      ) : null}
      <table className="conflict-table">
        <thead>
          <tr>
            <th scope="col">{currentHeader}</th>
            <th scope="col">{submittedHeader}</th>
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
            {busy ? '正在重新提交…' : '按当前版本重新提交'}
          </button>
        ) : null}
        {onDismiss ? (
          <button type="button" className="btn btn-quiet" onClick={onDismiss} disabled={busy}>
            放弃本次修改
          </button>
        ) : null}
      </div>
    </div>
  );
}
