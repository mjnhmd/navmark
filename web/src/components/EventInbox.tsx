import { useCallback, useEffect, useState } from 'react';

import { describeError, getObservationEvents, type ObservationEventView } from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';

const KIND_LABEL: Record<ObservationEventView['kind'], { en: string; zh: string }> = {
  git_worktree: { en: 'Worktree', zh: '工作区' },
  doc_change: { en: 'Document', zh: '文档' },
  test_report: { en: 'Test report', zh: '测试报告' },
  message: { en: 'Message', zh: '消息' },
  manual: { en: 'Manual', zh: '手工' },
};

/**
 * 观察事件收件箱：只展示本机扫描到的事实线索。
 * 不自动建事项、不推进状态；要关联事项请通过 CLI `navmark sync` 或工作台显式执行。
 */
export function EventInbox() {
  const { pick } = useI18n();
  const [events, setEvents] = useState<ObservationEventView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ value: unknown } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await getObservationEvents('pending', 20);
      setEvents(result.events);
      setError(null);
    } catch (err) {
      setError({ value: err });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const errorText = error ? describeError(error.value).text : null;

  return (
    <section className="inbox" aria-label={pick('Observation events', '观察事件')}>
      <div className="section-heading">
        <div>
          <span className="eyebrow">OBSERVATIONS</span>
          <h2 className="section-title">{pick(`Observation events (${events.length})`, `观察事件（${events.length}）`)}</h2>
        </div>
        <button type="button" className="btn btn-quiet" onClick={() => void load()}>{pick('Refresh', '刷新')}</button>
      </div>
      <p className="muted">
        {pick(
          'Records worktree, document, and test report changes only. It does not auto-create items, advance status, or infer acceptance from reports.',
          '这里只记录工作区、文档和测试报告变化，不自动创建事项、不推进状态、不把报告推断成验收通过。',
        )}
      </p>
      {loading ? <p className="muted">{pick('Loading...', '正在读取…')}</p> : null}
      {!loading && events.length === 0 ? (
        <p className="muted">
          {pick(
            'No pending observation events. Run `navmark sync` locally and new events will appear here.',
            '暂无待处理观察事件。本机执行 `navmark sync` 后会在此出现。',
          )}
        </p>
      ) : null}
      <ul className="inbox-list">
        {events.map((event) => (
          <li className="inbox-item" key={event.id}>
            <div className="inbox-head">
              <span className="kind-chip">{pick(KIND_LABEL[event.kind].en, KIND_LABEL[event.kind].zh)}</span>
              {event.projectKey ? <code className="mono chip-key">{event.projectKey}</code> : null}
              {event.branchName ? <code className="mono">{event.branchName}</code> : null}
              {event.dirty === true ? <span className="badge badge-warn">{pick('Uncommitted', '未提交')}</span> : null}
              {event.checkoutVerified === false ? <span className="badge badge-warn">{pick('Checkout unverified', '检出未核验')}</span> : null}
              <span className="muted">{formatTime(event.observedAt)}</span>
            </div>
            <p className="inbox-summary">{event.summary}</p>
            <small className="muted">{pick(`Source ${event.source} · Event #${event.id}`, `来源 ${event.source} · 事件 #${event.id}`)}</small>
          </li>
        ))}
      </ul>
      {errorText ? <p className="field-error" role="alert">{errorText}</p> : null}
    </section>
  );
}
