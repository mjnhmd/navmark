import { projectLabel } from '../format';
import { useEffect, useState } from 'react';
import type { ProjectDetailResponse } from '../api';
import { describeError, getProjectChanges, type ProjectChange } from '../api';
import { formatTime } from '../format';
import { useSpace } from '../universe/context';

/** 项目资料与关系只读展示；名称、别名和关系由 AI 对话或同步任务维护。 */
export function ProjectRelations({ project }: { project: ProjectDetailResponse }) {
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
    <section className="work-editor" aria-label="项目资料与关系">
      <div className="editor-heading">
        <h2 className="section-title">项目资料与关系</h2>
        <span className="muted">由 AI 对话与同步任务维护</span>
      </div>
      <dl className="detail-fields">
        <div className="detail-field">
          <dt>项目名称</dt>
          <dd>{project.displayName}</dd>
        </div>
        <div className="detail-field">
          <dt>常用别名</dt>
          <dd>{project.alias || '尚未设置'}</dd>
        </div>
      </dl>
      <h3 className="section-title">直接关联</h3>
      {project.relations.length === 0 ? (
        <p className="muted">还没有登记项目关系。需要关联的项目请告诉我，由 AI 对话确认后同步。</p>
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
                ? '同业务实现'
                : relation.sourceProjectKey === project.projectKey
                  ? '本项目依赖 →'
                  : '← 被其依赖';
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
        <summary>项目信息与关系修改记录</summary>
        {error ? <p className="notice notice-error" role="alert">{error}</p> : null}
        {changes.length === 0 ? <p className="muted">还没有修改记录。</p> : (
          <ul className="maintenance-list">
            {changes.map((change) => (
              <li key={change.id}>
                <div>
                  {change.action === 'profile' ? '修改项目名称或别名' : change.action === 'relation.remove' ? '移除项目关系' : '保存项目关系'}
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
