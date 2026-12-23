import { useCallback, useEffect, useState } from 'react';

import { describeError, listActivity, type ActivityGroup } from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';

export interface ActivityInboxProps {
  onNavigate: (to: string) => void;
  onChanged?: () => void;
  onNotice?: (message: string) => void;
}

/**
 * 「待确认」收件箱：未登记到任何事项的 git 活动。
 * 它只是收件箱视图，不是第六种状态。网页只展示线索；AI 在对话中决定建事项、关联或忽略，
 * 再通过 CLI 写入，避免网页和对话各维护一套判断。
 */
export function ActivityInbox({ onNavigate, onChanged, onNotice }: ActivityInboxProps) {
  const { pick } = useI18n();
  const [activities, setActivities] = useState<ActivityGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ value: unknown } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await listActivity('open');
      setActivities(result.activities);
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
    <section className="inbox" aria-label={pick('Pending activities', '待确认活动')}>
      <h2 className="section-title">{pick('Pending review (unregistered git activity)', '待确认（未登记到事项的 git 活动）')}</h2>
      <p className="muted">
        {pick(
          'Shows collected clues only. Tell AI in chat whether to register as a requirement, link to an existing item, or ignore, so the CLI writes it with a recorded reason.',
          '这里只展示采集线索。请在 AI 对话中说明要登记为需求、关联已有事项或忽略，由 CLI 写入并保留原因。',
        )}
      </p>
      {loading ? <p className="muted">{pick('Loading...', '正在读取…')}</p> : null}
      {!loading && activities.length === 0 ? (
        <p className="muted">
          {pick(
            'No pending activities. Unregistered commits will appear here once collected.',
            '没有待确认的活动。采集到未登记的提交后会出现在这里。',
          )}
        </p>
      ) : null}

      <ul className="inbox-list">
        {activities.map((activity) => (
          <li className="inbox-item" key={activity.id}>
            <div className="inbox-head">
              {activity.projectKey ? <code className="mono chip-key">{activity.projectKey}</code> : null}
              <code className="mono">{activity.branchName}</code>
              <span className="muted">
                {pick(
                  `${activity.commitCount} ${activity.commitCount === 1 ? 'commit' : 'commits'}`,
                  `${activity.commitCount} 个提交`,
                )} · {formatTime(activity.windowStart)} ~ {formatTime(activity.windowEnd)}
              </span>
              {activity.headSha ? <code className="mono">{activity.headSha.slice(0, 12)}</code> : null}
            </div>
            {activity.subjects.length > 0 ? (
              <ul className="inbox-subjects">
                {activity.subjects.slice(0, 5).map((subject) => (
                  <li key={subject}>{subject}</li>
                ))}
              </ul>
            ) : null}

          </li>
        ))}
      </ul>

      {errorText ? (
        <p className="field-error" role="alert">
          {errorText}
        </p>
      ) : null}
    </section>
  );
}
