import { useEffect, useMemo, useState } from 'react';
import type { ProjectDetailResponse, ProjectRelation } from '../api';
import { describeError, getProjectChanges, type ProjectChange } from '../api';
import { formatTime, projectLabel, shortProjectKey } from '../format';
import { useI18n } from '../i18n';
import { useSpace } from '../universe/context';
import { ProjectArchitecturePanel } from './ProjectArchitecturePanel';

export type RelationDirection = 'depended_by' | 'depends_on' | 'shared';

export interface GroupedProjectRelation {
  direction: RelationDirection;
  peerKey: string;
  peerName: string;
  labels: string[];
  notes: string[];
  rawCount: number;
}

/**
 * Deduplicate project relations by (direction, peerKey) while merging distinct labels
 * and preserving scan-evidence notes so multi-detector edges do not duplicate peers.
 */
export function groupProjectRelations(
  relations: ProjectRelation[],
  selfKey: string,
  nameMap: Map<string, string>,
): GroupedProjectRelation[] {
  const byKey = new Map<string, GroupedProjectRelation>();
  for (const rel of relations) {
    const isSource = rel.sourceProjectKey === selfKey;
    const peerKey = isSource ? rel.targetProjectKey : rel.sourceProjectKey;
    const direction: RelationDirection =
      rel.kind === 'implementation'
        ? 'shared'
        : isSource
          ? 'depends_on'
          : 'depended_by';
    const mapKey = `${direction}::${peerKey}`;
    let entry = byKey.get(mapKey);
    if (!entry) {
      entry = {
        direction,
        peerKey,
        peerName: nameMap.get(peerKey) || shortProjectKey(peerKey),
        labels: [],
        notes: [],
        rawCount: 0,
      };
      byKey.set(mapKey, entry);
    }
    entry.rawCount += 1;
    const label = rel.label?.trim();
    if (label && !entry.labels.includes(label)) {
      entry.labels.push(label);
    }
    const note = rel.note?.trim();
    if (note && !entry.notes.includes(note)) {
      entry.notes.push(note);
    }
  }
  return [...byKey.values()];
}

/**
 * Deduplicated upstream/downstream dependency topology & read-only project profile.
 */
export function ProjectRelations({
  project,
  defaultBranch,
}: {
  project: ProjectDetailResponse;
  defaultBranch?: string | null;
}) {
  const { pick } = useI18n();
  const { data, navigate } = useSpace();
  const [changes, setChanges] = useState<ProjectChange[]>([]);
  const [changesLoaded, setChangesLoaded] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setChanges([]);
    setChangesLoaded(false);
    setError('');
  }, [project.projectKey, project.updatedAt]);

  const loadChanges = () => {
    if (changesLoaded) return;
    void getProjectChanges(project.projectKey)
      .then((result) => {
        setChanges(result.changes);
        setChangesLoaded(true);
        setError('');
      })
      .catch((err: unknown) => setError(describeError(err).text));
  };

  const nameMap = useMemo(
    () => new Map(data.projects.map((entry) => [entry.projectKey, projectLabel(entry)])),
    [data.projects],
  );

  const grouped = useMemo(
    () => groupProjectRelations(project.relations, project.projectKey, nameMap),
    [project.relations, project.projectKey, nameMap],
  );

  const dependedBy = grouped.filter((g) => g.direction === 'depended_by');
  const dependsOn = grouped.filter((g) => g.direction === 'depends_on');
  const shared = grouped.filter((g) => g.direction === 'shared');

  const renderPeerCards = (list: GroupedProjectRelation[], emptyText: string) => {
    if (list.length === 0) {
      return <p className="muted proj-rel-empty">{emptyText}</p>;
    }
    return (
      <ul className="proj-rel-card-list">
        {list.map((rel) => (
          <li key={`${rel.direction}-${rel.peerKey}`} className="proj-rel-card">
            <div className="proj-rel-card-head">
              <div className="proj-rel-peer">
                <strong className="proj-rel-peer-name">{rel.peerName}</strong>
                <code className="mono proj-rel-peer-key">{rel.peerKey}</code>
              </div>
              <button
                type="button"
                className="hub-chip-btn"
                onClick={() => navigate(`/projects/${encodeURIComponent(rel.peerKey)}`)}
              >
                {pick('Open →', '打开项目 →')}
              </button>
            </div>
            {rel.labels.length > 0 ? (
              <div className="proj-rel-tags">
                {rel.labels.map((label) => (
                  <span key={label} className="hub-mini-pill hub-pill-accent">
                    {label}
                  </span>
                ))}
              </div>
            ) : null}
            {rel.notes.length > 0 ? (
              <div className="proj-rel-notes">
                {rel.notes.map((note, idx) => (
                  <div key={idx} className="proj-rel-note mono">
                    {note}
                  </div>
                ))}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    );
  };

  const mergedHint =
    project.relations.length > grouped.length
      ? pick(
          `Merged ${project.relations.length} edges into ${grouped.length} repos`,
          `已将 ${project.relations.length} 条关系按项目去重为 ${grouped.length} 个仓库`,
        )
      : null;

  return (
    <div className="proj-relations-view" aria-label={pick('Project relations and profile', '项目关系与档案')}>
      <ProjectArchitecturePanel
        projectKey={project.projectKey}
        defaultBranch={defaultBranch}
      />

      <div className="proj-rel-grid">
        <section className="proj-panel" aria-label={pick('Downstream dependents', '被以下项目依赖')}>
          <header className="proj-panel-head">
            <div className="proj-panel-title">
              <span className="proj-dir-badge is-in">{pick('← Used by', '← 被依赖')}</span>
              <h2>{pick('Downstream Callers', '下游调用方')}</h2>
              <span className="hub-count mono">{dependedBy.length}</span>
            </div>
            {mergedHint ? <span className="proj-panel-hint">{mergedHint}</span> : null}
          </header>
          <div className="proj-panel-body">
            {renderPeerCards(
              dependedBy,
              pick(
                'No downstream repositories depend on this project.',
                '暂无下游仓库依赖本项目。',
              ),
            )}
          </div>
        </section>

        <section className="proj-panel" aria-label={pick('Upstream dependencies', '本项目依赖')}>
          <header className="proj-panel-head">
            <div className="proj-panel-title">
              <span className="proj-dir-badge is-out">{pick('Depends on →', '依赖 →')}</span>
              <h2>{pick('Upstream Dependencies', '上游依赖项目')}</h2>
              <span className="hub-count mono">{dependsOn.length}</span>
            </div>
            <span className="proj-panel-hint">
              {pick('Includes scan evidence notes', '附带依赖扫描出处')}
            </span>
          </header>
          <div className="proj-panel-body">
            {renderPeerCards(
              dependsOn,
              pick(
                'No upstream repository dependencies recorded.',
                '暂无登记的上游依赖项目。',
              ),
            )}
          </div>
        </section>
      </div>

      {shared.length > 0 ? (
        <section className="proj-panel" aria-label={pick('Shared domain implementations', '同业务实现')}>
          <header className="proj-panel-head">
            <div className="proj-panel-title">
              <span className="proj-dir-badge is-shared">{pick('Shared ↔', '同业务 ↔')}</span>
              <h2>{pick('Shared Domain Projects', '同业务关联项目')}</h2>
              <span className="hub-count mono">{shared.length}</span>
            </div>
          </header>
          <div className="proj-panel-body">
            {renderPeerCards(shared, '')}
          </div>
        </section>
      ) : null}

      <section className="proj-panel" aria-label={pick('Project profile', '项目基础档案')}>
        <header className="proj-panel-head">
          <div className="proj-panel-title">
            <h2>{pick('Project Profile', '项目基础档案')}</h2>
          </div>
          <span className="proj-panel-hint">
            {pick('Maintained via AI conversations and sync jobs', '由 AI 对话与同步任务维护')}
          </span>
        </header>
        <div className="proj-panel-body">
          <dl className="proj-profile-kv">
            <div className="proj-kv-item">
              <dt>{pick('Project Name', '项目名称')}</dt>
              <dd className="mono">{project.displayName}</dd>
            </div>
            <div className="proj-kv-item">
              <dt>{pick('Alias', '常用别名')}</dt>
              <dd>{project.alias || pick('Not set', '尚未设置')}</dd>
            </div>
            <div className="proj-kv-item">
              <dt>{pick('Project Key', 'Project Key')}</dt>
              <dd className="mono">{project.projectKey}</dd>
            </div>
            <div className="proj-kv-item">
              <dt>{pick('Remote Repository', '远程仓库')}</dt>
              <dd>
                {project.repoUrl ? (
                  <a
                    className="proj-kv-link mono"
                    href={project.repoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {project.repoUrl}
                  </a>
                ) : (
                  <span className="muted">{pick('Not registered', '未登记')}</span>
                )}
              </dd>
            </div>
            <div className="proj-kv-item">
              <dt>{pick('Default Branch', '默认分支')}</dt>
              <dd className="mono">{defaultBranch || pick('Unknown', '未知')}</dd>
            </div>
            <div className="proj-kv-item">
              <dt>{pick('Refs Observed / Last Fetch', '远端观测 / 最近拉取')}</dt>
              <dd className="mono">
                {formatTime(project.refsObservedAt)} ·{' '}
                {project.lastFetchAt ? formatTime(project.lastFetchAt) : pick('Unknown', '未知')}
              </dd>
            </div>
          </dl>

          <details
            className="proj-changes-disclosure"
            onToggle={(event) => {
              if (event.currentTarget.open) loadChanges();
            }}
          >
            <summary>{pick('Profile & relation change history', '项目信息与关系修改记录')}</summary>
            {error ? (
              <p className="notice notice-error" role="alert">
                {error}
              </p>
            ) : null}
            {changes.length === 0 ? (
              <p className="muted proj-rel-empty">
                {pick('No change records yet.', '还没有修改记录。')}
              </p>
            ) : (
              <ul className="maintenance-list">
                {changes.map((change) => (
                  <li key={change.id}>
                    <div>
                      {change.action === 'profile'
                        ? pick('Updated project name or alias', '修改项目名称或别名')
                        : change.action === 'relation.remove'
                          ? pick('Removed project relation', '移除项目关系')
                          : pick('Saved project relation', '保存项目关系')}
                      <small>
                        {change.actor} · {formatTime(change.created_at)}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </details>
        </div>
      </section>
    </div>
  );
}
