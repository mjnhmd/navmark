import { useState } from 'react';
import type { ItemBranchLink, ItemDetail, ItemProjectLink } from '../api';
import { formatTime, projectLabel } from '../format';
import { useSpace } from '../universe/context';
import { BranchDiffLink } from './BranchDiffLink';
import { CommitLink } from './CommitLink';
import { GitBrowser } from './GitBrowser';

interface BranchGroup {
  branch: ItemBranchLink;
  records: ItemBranchLink[];
}

interface ProjectCommit {
  sha: string;
  subject: string | null;
  observedAt: string;
  observation: '采集于' | '记录于';
}

interface ProjectGroup {
  projectKey: string;
  project: ItemProjectLink | null;
  branches: BranchGroup[];
  commits: ProjectCommit[];
}

export function groupItemAssociations(item: ItemDetail): { projects: ProjectGroup[]; unassignedBranches: ItemBranchLink[] } {
  const projects = new Map<string, ProjectGroup>();
  const unassignedBranches: ItemBranchLink[] = [];
  const projectFor = (projectKey: string): ProjectGroup => {
    let project = projects.get(projectKey);
    if (!project) {
      project = { projectKey, project: null, branches: [], commits: [] };
      projects.set(projectKey, project);
    }
    return project;
  };
  const addCommit = (project: ProjectGroup, sha: string, subject: string | null, observedAt: string, observation: ProjectCommit['observation']) => {
    const existing = project.commits.find((entry) => entry.sha === sha);
    if (!existing) project.commits.push({ sha, subject, observedAt, observation });
    else if (!existing.subject && subject) existing.subject = subject;
  };

  for (const link of item.projects) projectFor(link.projectKey).project = link;
  for (const branch of item.branches) {
    if (!branch.projectKey) {
      unassignedBranches.push(branch);
      continue;
    }
    const project = projectFor(branch.projectKey);
    const existing = branch.checkoutId == null ? undefined : project.branches.find((entry) =>
      entry.branch.checkoutId === branch.checkoutId && entry.branch.branchName === branch.branchName);
    if (existing) {
      existing.records.push(branch);
      if (branch.observedAt > existing.branch.observedAt) existing.branch = branch;
    } else {
      project.branches.push({ branch, records: [branch] });
    }
  }
  for (const commit of item.commits ?? []) {
    addCommit(projectFor(commit.projectKey), commit.sha, commit.subject || null, commit.observedAt, '采集于');
  }
  for (const project of projects.values()) {
    for (const group of project.branches) {
      for (const branch of group.records) {
        if (branch.commitSha) addCommit(project, branch.commitSha, null, branch.observedAt, '记录于');
      }
    }
  }

  return { projects: [...projects.values()], unassignedBranches };
}

export function ItemAssociations({ item }: { item: ItemDetail }) {
  const { data, navigate } = useSpace();
  const [browseBranch, setBrowseBranch] = useState<number | null>(null);
  const groups = groupItemAssociations(item);
  const { unassignedBranches } = groups;
  const projects = groups.projects.filter((group) => group.branches.length || group.commits.length || group.project?.note?.trim() || group.project?.delivery.length);
  if (!projects.length && !unassignedBranches.length) return null;
  const projectName = (key: string) => {
    const project = data.projects.find((entry) => entry.projectKey === key);
    return project ? projectLabel(project) : key.split('/').at(-1) || key;
  };

  return (
    <details className="item-associations detail-disclosure" aria-label="代码与交付记录">
      <summary>代码与交付记录</summary>
      <div className="item-projects">
        {projects.map((group) => {
          const name = projectName(group.projectKey);
          return (
            <article className="item-project-card" key={group.projectKey} aria-label={`项目 ${name}`}>
              <div className="item-project-heading">
                <div>
                  <h3>
                    <button type="button" className="item-project-name" onClick={() => navigate(`/projects/${encodeURIComponent(group.projectKey)}`)}>
                      {name}
                    </button>
                  </h3>
                  <code className="item-project-key">{group.projectKey}</code>
                </div>
                {!group.project ? <span className="muted">来自已关联的分支或提交</span> : null}
              </div>
              {group.project?.note ? <p className="item-project-note">{group.project.note}</p> : null}
              {group.branches.length > 0 ? (
                <ul className="item-branch-list">
                  {group.branches.map(({ branch }) => {
                    const ambiguous = group.branches.filter((entry) => entry.branch.branchName === branch.branchName).length > 1;
                    return (
                      <li className="item-branch-row" key={branch.id}>
                        <div className="item-branch-main">
                          <span className="item-branch-label">分支</span>
                          <code>{branch.branchName}</code>
                          {ambiguous ? <span className="muted">{branch.checkoutId == null ? `检出未记录 · 记录 ${branch.id}` : `检出 #${branch.checkoutId}`}</span> : null}
                        </div>
                        <BranchDiffLink branch={branch} />
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {group.project && group.project.delivery.length > 0 ? (
                <div className="item-project-delivery">
                  <span>交付项</span>
                  <ul>{group.project.delivery.map((entry, index) => <li key={index}>{entry.done ? '已完成' : '待完成'} · {entry.text}</li>)}</ul>
                </div>
              ) : null}
              {group.commits.length > 0 || group.branches.length > 0 ? (
                <details className="item-project-commits">
                  <summary>提交历史{group.commits.length > 0 ? `（${group.commits.length} 条已关联）` : ''}</summary>
                  {group.commits.length > 0 ? <p className="muted">已关联到此事项的提交</p> : <p className="muted">尚未记录此事项的提交</p>}
                  <ul className="item-commit-list">
                    {group.commits.map((commit) => (
                      <li className="item-commit-row" key={commit.sha}>
                        {commit.subject ? <span>{commit.subject}</span> : <span className="muted">未采集提交说明</span>}
                        <CommitLink projectKey={group.projectKey} sha={commit.sha} />
                        <span className="muted">{commit.observation} {formatTime(commit.observedAt)}</span>
                      </li>
                    ))}
                  </ul>
                  {group.branches.map(({ branch }) => (
                    <div className="item-branch-history" key={branch.id}>
                      <button type="button" className="btn btn-quiet" aria-expanded={browseBranch === branch.id} onClick={() => setBrowseBranch(browseBranch === branch.id ? null : branch.id)}>
                        {browseBranch === branch.id ? '收起分支提交' : `查看分支提交 · ${branch.branchName}`}
                      </button>
                      {browseBranch === branch.id ? (
                        <div>
                          {branch.commitSha ? <p className="muted">以记录的提交 {branch.commitSha.slice(0, 12)} 为起点</p> : null}
                          <GitBrowser itemId={item.id} branchLink={branch} projectKey={group.projectKey} />
                        </div>
                      ) : null}
                    </div>
                  ))}
                </details>
              ) : null}
            </article>
          );
        })}
      </div>
      {unassignedBranches.length > 0 ? (
        <div className="item-unassigned-branches">
          <h3>未记录所属项目的分支</h3>
          <ul>{unassignedBranches.map((branch) => (
            <li key={branch.id}>
              <div className="item-branch-main"><code>{branch.branchName}</code>{branch.commitSha ? <code>{branch.commitSha.slice(0, 12)}</code> : null}</div>
              <BranchDiffLink branch={branch} />
            </li>
          ))}</ul>
        </div>
      ) : null}
    </details>
  );
}
