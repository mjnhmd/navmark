import { useEffect, useState } from 'react';

import { describeError, getItemExecutions, type ExecutionView } from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';

const STATUS_LABEL: Record<ExecutionView['status'], { en: string; zh: string }> = {
  running: { en: 'Running', zh: '执行中' },
  succeeded: { en: 'Succeeded', zh: '成功' },
  failed: { en: 'Failed', zh: '失败' },
  interrupted: { en: 'Superseded', zh: '被取代' },
  unknown: { en: 'Unknown', zh: '结果未知' },
};

/** 事项的执行尝试：operation/attempt 分开，旧尝试被取代后保留，不推进事项状态。 */
export function ExecutionHistory({ itemId }: { itemId: string }) {
  useI18n();
  const [executions, setExecutions] = useState<ExecutionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ value: unknown } | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setExecutions([]);
    setError(null);
    void getItemExecutions(itemId).then((result) => {
      if (active) setExecutions(result.executions);
    }).catch((err) => {
      if (active) setError({ value: err });
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [itemId, retry]);

  const errorText = error ? describeError(error.value).text : null;

  return <ExecutionHistoryContent executions={executions} loading={loading} errorText={errorText} onRetry={() => setRetry((value) => value + 1)} />;
}

export function ExecutionHistoryContent({ executions, loading, errorText, onRetry }: {
  executions: ExecutionView[];
  loading: boolean;
  errorText: string | null;
  onRetry: () => void;
}) {
  const { pick } = useI18n();
  if (loading) return null;
  if (errorText) return <div className="execution-load-error" role="alert">
    <span>{pick(`Failed to load AI execution history: ${errorText}`, `AI 处理记录读取失败：${errorText}`)}</span>
    <button type="button" className="btn btn-quiet" onClick={onRetry}>{pick('Retry', '重试')}</button>
  </div>;
  if (!executions.length) return null;
  const running = executions.filter((row) => row.status === 'running').length;
  const failed = executions.filter((row) => row.status === 'failed').length;
  return (
    <details className="execution-history detail-disclosure" aria-label={pick('AI execution history', 'AI 处理记录')} open={running > 0}>
      <summary>
        {pick(`AI execution history (${executions.length})`, `AI 处理记录（${executions.length}）`)}
        {running ? pick(` · ${running} running`, ` · ${running} 项执行中`) : ''}
        {failed ? pick(` · ${failed} failed`, ` · ${failed} 项失败`) : ''}
      </summary>
      <p className="muted">{pick('Records AI execution attempts; a succeeded run does not mean tests or release passed.', '记录 AI 的处理过程；处理成功不代表测试或上线通过。')}</p>
      <ul className="execution-list">
        {executions.map((row) => (
          <li key={row.id} className={`execution-row execution-${row.status}`}>
            <div className="execution-head">
              <span className={`verification-result execution-status execution-status-${row.status}`}>
                {pick(STATUS_LABEL[row.status].en, STATUS_LABEL[row.status].zh)}
              </span>
              <span className="muted">{row.worker}</span>
              <span className="muted">{formatTime(row.startedAt)}</span>
            </div>
            {row.result ? <p className="execution-result">{row.result}</p> : null}
            {row.evidenceRefs.length ? (
              <p className="execution-evidence">
                {pick(`Evidence: ${row.evidenceRefs.join(', ')}`, `证据：${row.evidenceRefs.join('、')}`)}
              </p>
            ) : null}
            <details className="record-technical-details"><summary>{pick('Technical details', '技术详情')}</summary>
              <p className="execution-meta">
                <span>{pick('Operation ID', '任务编号')} <code>{row.operationId}</code></span>
                <span>{pick('Attempt ID', '尝试编号')} <code>{row.attemptId}</code></span>
                {row.inputDigest ? <span>{pick('Input digest', '输入指纹')} <code>{row.inputDigest}</code></span> : null}
              </p>
              {Object.keys(row.targetSnapshot).length ? <pre>{JSON.stringify(row.targetSnapshot, null, 2)}</pre> : null}
            </details>
          </li>
        ))}
      </ul>
    </details>
  );
}
