import { projectLabel } from '../format';
import { useEffect, useState } from 'react';
import type { ProjectDetailResponse } from '../api';
import { describeError, getProjectChanges, type ProjectChange } from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';
import { useSpace } from '../universe/context';

/** 项目资料与关系只读展示；名称、别名和关系由 AI 对话或同步任务维护。 */
export function ProjectRelations({ project }: { project: ProjectDetailResponse }) {
  const { pick } = useI18n();
  const { data, navigate } = useSpace();
  const [changes, setChanges] = useState<ProjectChange[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    setChanges([]);
    setError('');
  }, [project.projectKey, project.updatedAt]);
  const loadChanges = () => {
    void getProjectChanges(project.projectKey)
      .then((result) => { setChanges(result.changes); setError(''); })
      .catch((err: unknown) => setError(describeError(err).text));
  };
  const names = new Map(data.projects.map((entry) => [entry.projectKey, projectLabel(entry)]));
  return (
    <section className="work-editor" aria-label={pick('Project profile and relations', '项目资料与关系')}>
      <div className="editor-heading">
        <h2 className="section-title">{pick('Project profile & relations', '项目资料与关系')}</h2>
        <span className="muted">{pick('Maintained via AI conversations and sync jobs', '由 AI 对话与同步任务维护')}</span>
      </div>
      <dl className="detail-fields">
        <div className="detail-field">
          <dt>{pick('Project name', '项目名称')}</dt>
          <dd>{project.displayName}</dd>
        </div>
        <div className="detail-field">
          <dt>{pick('Alias', '常用别名')}</dt>
          <dd>{project.alias || pick('Not set', '尚未设置')}</dd>
        </div>
      </dl>
      <h3 className="section-title">{pick('Direct relations', '直接关联')}</h3>
      {project.relations.length === 0 ? (
        <p className="muted">{pick('No project relations recorded yet. Tell me which projects to link, and they will sync after confirmation in AI chat.', '还没有登记项目关系。需要关联的项目请告诉我，由 AI 对话确认后同步。')}</p>
      ) : (
        <ul className="maintenance-list">
          {project.relations.map((relation) => {
            const peerKey =
              relation.sourceProjectKey === project.projectKey
                ? relation.targetProjectKey
                : relation.sourceProjectKey;
            const peerName = names.get(peerKey) || peerKey;
            const directionText =
              relation.kind === 'implementation'
                ? pick('Shared implementation', '同业务实现')
                : relation.sourceProjectKey === project.projectKey
                  ? `${pick('Depends on', '本项目依赖')} →`
                  : `← ${pick('Depended on by', '被其依赖')}`;
            return (
              <li key={relation.id}>
                <button
                  type="button"
                  className="project-relation-row-btn"
                  onClick={() => navigate(`/projects/${encodeURIComponent(peerKey)}`)}
                >
                  <span className="project-relation-dir">{directionText}</span>
                  <strong>{peerName}</strong>
                  <small>{relation.label}</small>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <details className="maintenance-details" onToggle={(event) => { if (event.currentTarget.open) loadChanges(); }}>
        <summary>{pick('Profile & relation change history', '项目信息与关系修改记录')}</summary>
        {error ? <p className="notice notice-error" role="alert">{error}</p> : null}
        {changes.length === 0 ? <p className="muted">{pick('No change records yet.', '还没有修改记录。')}</p> : (
          <ul className="maintenance-list">
            {changes.map((change) => (
              <li key={change.id}>
                <div>
                  {change.action === 'profile'
                    ? pick('Updated project name or alias', '修改项目名称或别名')
                    : change.action === 'relation.remove'
                      ? pick('Removed project relation', '移除项目关系')
                      : pick('Saved project relation', '保存项目关系')}
                  <small>{change.actor} · {formatTime(change.created_at)}</small>
                </div>
              </li>
            ))}
          </ul>
        )}
      </details>
    </section>
  );
}
