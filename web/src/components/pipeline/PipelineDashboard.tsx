import { useRef, useState } from 'react';
import type { Item, ItemStatus, ProjectSummary } from '../../api';
import { formatRelativeTime, shortProjectKey } from '../../format';
import { useI18n } from '../../i18n';
import { isBlocked, statusLabel } from '../../labels';
import {
  formatCompactTokens,
  formatRelativeTime as relativeTimeZh,
  PIPELINE_STAGE_ORDER,
  type PipelineOverviewSnapshot,
} from '../../pipeline/pipelineData';
import { Starfield } from '../../universe/Starfield';
import { Icon, type IconName } from '../Icon';
import '../../styles/pipeline-dashboard.css';

type Filter = ItemStatus | 'active' | 'blocked' | 'all';
type Entry = Pick<Item, 'id' | 'title' | 'kind' | 'status' | 'projectKeys' | 'latestProgress'>
  & Partial<Pick<Item, 'nextStep' | 'blockedReason'>>
  & { updatedAt: string | null };

interface DashboardProps {
  snapshot: PipelineOverviewSnapshot;
  items?: Entry[];
  projects: { project: ProjectSummary; label: string }[];
  projectKey: string | null;
  onProject: (key: string | null) => void;
  onView: (view: 'focus' | 'circuit') => void;
  onOpen: (id: string) => void;
  loading: boolean;
}

function Meter({ icon, label, used, limit, token = false }: {
  icon: IconName;
  label: string;
  used: number;
  limit: number;
  token?: boolean;
}) {
  const format = token ? formatCompactTokens : String;
  return (
    <div className="pd-meter">
      <div><Icon name={icon} size={16} />{label}
        <span><b>{format(used)}</b> / {format(limit)}</span>
      </div>
      <div className="pd-track" aria-hidden="true"
        style={token || !limit ? undefined : { maskSize: `${100 / limit}% 100%` }}>
        <i style={{ width: limit > 0 ? `${Math.min(100, used / limit * 100)}%` : '0%' }} />
      </div>
    </div>
  );
}

function Resources({ snapshot }: { snapshot: PipelineOverviewSnapshot }) {
  const { pick } = useI18n();
  const quota = snapshot.processing.computeQuota;
  const { brain, agentRuntime } = snapshot.evolution.dualTokens;
  const pulse = snapshot.archived.pulse24h;
  return (
    <div className="pd-aside">
      <section className="pd-panel">
        <header><h2>{pick('Resource usage', '运行资源')}</h2><small>{pick('Workspace', '工作区')}</small></header>
        <div className="pd-meters">
          <Meter icon="focus" label={pick('Agent sessions', 'Agent 会话')}
            used={quota.activeSessions} limit={quota.maxSessions} />
          <Meter icon="pipeline" label={pick('Worktrees', '工作树')}
            used={quota.activeManagedWorktrees} limit={quota.maxGlobalWorktrees} />
          <Meter icon="spark" label={pick('Brain today', '今日 Brain 用量')}
            used={brain.todayUsed} limit={brain.dailyLimit} token />
          <Meter icon="history" label={agentRuntime.estimated
            ? pick('Agent estimate today', '今日 Agent 估算') : pick('Agent today', '今日 Agent 用量')}
            used={agentRuntime.todayUsed} limit={agentRuntime.dailyAutoLimit} token />
        </div>
      </section>
      <section className="pd-panel">
        <header><h2>{pick('Automation', '自动化动态')}</h2><small>{pick('Last 24h', '近 24 小时')}</small></header>
        <div className="pd-stat"><Icon name="inbox" size={16} />{pick('Auto-triaged', '自动分诊')}<b>{pulse.autoInboxResolved}</b></div>
        <div className="pd-stat"><Icon name="pipeline" size={16} />{pick('Stage moves', '阶段流转')}<b>{pulse.autoLifecycleMoved}</b></div>
        <div className="pd-stat"><Icon name="spark" size={16} />{pick('New rules', '新增规则')}<b>{pulse.rulesAutoActivated}</b></div>
      </section>
    </div>
  );
}

function WorkItems({ entries, filter, setFilter, projects, onOpen }: {
  entries: Entry[];
  filter: Filter;
  setFilter: (value: Filter) => void;
} & Pick<DashboardProps, 'projects' | 'onOpen'>) {
  const { pick, isZh, t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [currentId, setCurrentId] = useState('');
  const selected = entries.find(item => item.id === currentId);
  const names = new Map(projects.map(({ project, label }) => [project.projectKey, label]));
  const projectNames = (item: Entry) => item.projectKeys?.map(key => names.get(key) || shortProjectKey(key)).join(' · ')
    || pick('No project', '未关联项目');
  const visible = entries.filter(item => {
    if (filter === 'active') return item.status !== 'released';
    if (filter === 'blocked') return item.status !== 'released' && isBlocked(item);
    return filter === 'all' || item.status === filter;
  });
  const filters = { active: pick('Active', '进行中'), blocked: t('status.blocked'), all: pick('All', '全部') };
  return (
    <section className="pd-panel pd-items">
      <header>
        <h2>{filter in filters ? pick('Work items', '工作事项') : statusLabel(filter)}</h2>
        <span className="pd-total">{visible.length}</span>
        <div className="pd-filters">
          {(Object.keys(filters) as (keyof typeof filters)[]).map(key => (
            <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {filters[key]}
            </button>
          ))}
        </div>
      </header>
      {visible.map(item => {
        const blocked = item.status !== 'released' && isBlocked(item);
        const details = `${item.id} · ${projectNames(item)}`;
        return (
          <button type="button" className="pd-entry" key={item.id}
            onClick={() => { setCurrentId(item.id); dialog.current?.showModal(); }}>
            <span className={`pd-kind pd-${item.kind}`}><Icon name={item.kind === 'bug' ? 'focus' : 'board'} size={16} /></span>
            <span className="pd-text">
              <strong>{item.title}</strong>
              <small title={details}>{details}</small>
            </span>
            <span className={`pd-status pd-${blocked ? 'blocked' : item.status}`}>
              {blocked ? filters.blocked : statusLabel(item.status)}
            </span>
            <small>{isZh ? relativeTimeZh(item.updatedAt) : formatRelativeTime(item.updatedAt)}</small>
            <Icon name="arrow" size={15} />
          </button>
        );
      })}
      {!visible.length && <p className="pd-empty">{pick('No matching items', '暂无匹配事项')}</p>}
      <dialog ref={dialog} className="pd-detail" aria-label={pick('Item details', '事项详情')}
        onClose={() => setCurrentId('')} onClick={event => {
          if (event.clientX < event.currentTarget.getBoundingClientRect().left) event.currentTarget.close();
        }}>
        <header>
          <code>{currentId}</code>
          <button type="button" className="icon-button" aria-label={t('common.close')} onClick={() => dialog.current?.close()}>
            <Icon name="close" size={16} />
          </button>
        </header>
        {selected ? (
          <>
            <h2>{selected.title}</h2>
            <small>{statusLabel(selected.status)} · {projectNames(selected)}</small>
            {selected.blockedReason && <p className="pd-blocked">{filters.blocked} · {selected.blockedReason}</p>}
            {selected.latestProgress && <><h3>{pick('Progress', '最新进展')}</h3><p>{selected.latestProgress}</p></>}
            {selected.nextStep && <><h3>{pick('Next step', '下一步')}</h3><p>{selected.nextStep}</p></>}
            <button type="button" className="btn btn-primary" onClick={() => onOpen(selected.id)}>
              {pick('Full details', '完整详情')} <Icon name="arrow" size={15} />
            </button>
          </>
        ) : <p>{pick('Item unavailable', '事项已移出当前列表')}</p>}
      </dialog>
    </section>
  );
}

export function PipelineDashboard({
  snapshot, items, projects, projectKey, onProject, onView, onOpen, loading,
}: DashboardProps) {
  const { pick, t } = useI18n();
  const [filter, setFilter] = useState<Filter>('active');
  const all: Entry[] = items ?? [...snapshot.processing.allItems, ...snapshot.archived.recentReleased];
  const entries = projectKey ? all.filter(item => item.projectKeys?.includes(projectKey)) : all;
  const active = entries.filter(item => item.status !== 'released');
  const blocked = active.filter(isBlocked).length;
  return (
    <section className="pd-dashboard" aria-label={t('nav.pipeline')}>
      <div className="pd-bar">
        <div className="pd-tabs" role="group" aria-label={t('nav.pipeline')}>
          <button type="button" aria-pressed="true" onClick={() => setFilter('active')}><Icon name="board" size={16} />{pick('Overview', '概览')}</button>
          <button type="button" onClick={() => onView('focus')}><Icon name="inbox" size={16} />{pick('List', '清单')}</button>
          <button type="button" onClick={() => onView('circuit')}><Icon name="pipeline" size={16} />{pick('Topology', '拓扑')}</button>
        </div>
        {snapshot.warnings.length > 0 && (
          <span className="pd-warning" title={snapshot.warnings.join('\n')}>{pick('Partial data', '部分数据缺失')}</span>
        )}
        <label className="pd-picker">
          <Icon name="projects" size={16} />
          <select value={projectKey ?? ''} aria-label={pick('Project', '项目')}
            onChange={event => { onProject(event.target.value || null); setFilter('active'); }}>
            <option value="">{pick('All projects', '全部项目')}</option>
            {projects.map(({ project, label }) => (
              <option key={project.projectKey} value={project.projectKey}>{label}</option>
            ))}
          </select>
        </label>
      </div>
      <section className="pd-hero">
        <Starfield />
        <header>
          <h2>{pick('Delivery progress', '交付进度')}</h2>
          <span>{active.length} {pick('active', '项进行中')}</span>
          <button type="button" aria-pressed={filter === 'blocked'}
            onClick={() => setFilter(filter === 'blocked' ? 'active' : 'blocked')}>
            {blocked} {pick('blocked', '项阻塞')}
          </button>
        </header>
        <div className="pd-path">
          {PIPELINE_STAGE_ORDER.map(stage => (
            <button type="button" key={stage} aria-pressed={filter === stage}
              onClick={() => setFilter(filter === stage ? 'active' : stage)}>
              <span className="pd-orbit" aria-hidden="true"><i className={`pd-globe pd-${stage}`} /></span>
              <strong>{entries.filter(item => item.status === stage).length}</strong>
              <span>{statusLabel(stage)}</span>
            </button>
          ))}
        </div>
      </section>
      <div className="pd-body">
        <WorkItems entries={entries} filter={filter} setFilter={setFilter} projects={projects} onOpen={onOpen} />
        {loading ? <p role="status">{t('app.loading')}</p> : <Resources snapshot={snapshot} />}
      </div>
    </section>
  );
}
