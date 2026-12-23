import { useEffect, useRef, useState } from 'react';
import { describeError, getBranchHistory, getCommit, getHistory, type CommitRecord, type GitCommitDetail, type GitHistoryPage, type ItemBranchLink } from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';
import { Icon } from './Icon';
import { CommitInspection } from './CommitLink';

export function GitBrowser({ projectKey, itemId, branchLink, onLinkCommit }: {
  projectKey: string; itemId?: string; branchLink?: ItemBranchLink;
  onLinkCommit?: (commit: CommitRecord) => void;
}) {
  const { pick } = useI18n();
  const [page, setPage] = useState<GitHistoryPage | null>(null);
  const [commits, setCommits] = useState<CommitRecord[]>([]);
  const [branch, setBranch] = useState('');
  const [checkoutId, setCheckoutId] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [loadingSha, setLoadingSha] = useState<string | null>(null);
  const requestId = useRef(0);
  const load = async (offset = 0) => {
    const token = ++requestId.current;
    setBusy(true); setError(null);
    try {
      const result = branchLink && itemId ? await getBranchHistory(itemId, branchLink.id, offset) : await getHistory(projectKey, { branch: branch || undefined, offset, checkoutId });
      if (token !== requestId.current) return;
      setPage(result); setCommits((prev) => offset ? [...prev, ...result.commits] : result.commits);
    } catch (err) { if (token === requestId.current) setError(describeError(err).text); }
    finally { if (token === requestId.current) setBusy(false); }
  };
  useEffect(() => { setCommits([]); setDetail(null); void load(); return () => { requestId.current++; }; }, [projectKey, branch, branchLink?.id, checkoutId]);
  return <section className="git-browser" aria-label={branchLink ? pick(`Branch commits for ${branchLink.branchName}`, `分支提交 ${branchLink.branchName}`) : pick('Full local Git history', '完整本地 Git 历史')}>
    <div className="editor-heading"><h2 className="section-title"><Icon name="history" size={17} />{branchLink ? `${pick('Branch history', '分支历史')} · ${branchLink.branchName}` : pick('Git history', 'Git 历史')}</h2>
      {!branchLink ? <select className="select" aria-label={pick('Filter history by branch', '历史分支筛选')} value={branch} onChange={(e) => setBranch(e.target.value)}><option value="">{pick('All local refs', '全部本地引用')}</option>{page?.branches.map((b) => <option value={b} key={b}>{b}</option>)}</select> : null}</div>
    <p className="muted">{page?.mode === 'local' ? `${pick('Reading full local history', '读取本地完整历史')} · ${pick('No remote fetch', '不拉取远端')}` : pick('Collected records', '已采集记录')}{page?.scope ? ` · ${page.scope}` : ''}</p>
    {!branchLink && (page?.checkouts?.length ?? 0) > 1 ? <label className="field">{pick('Local checkout (refs may differ across clones)', '本地检出（不同 clone 的引用可能不同）')}<select className="select" aria-label={pick('Select source checkout for history', '选择历史来源检出')} value={checkoutId ?? page?.checkoutId ?? ''} onChange={(e) => { setCheckoutId(Number(e.target.value)); setBranch(''); }}>{page?.checkouts?.map((c) => <option key={c.id} value={c.id}>{c.path}</option>)}</select></label> : null}
    {page?.warning ? <p className="notice notice-warn">{page.warning}</p> : null}
    {error ? <div className="notice notice-error" role="alert">{error}<button className="btn" onClick={() => void load()}>{pick('Retry', '重试读取')}</button></div> : null}
    <ol className="commit-timeline">{commits.map((commit) => <li key={`${commit.projectKey}:${commit.sha}`}><span className="commit-dot" /><div className="commit-main">
      <button className="commit-open" disabled={loadingSha !== null} onClick={async () => {
        setLoadingSha(commit.sha); setError(null);
        try { setDetail(await getCommit(commit.projectKey, commit.sha, commit.checkoutId)); } catch (err) { setError(describeError(err).text); } finally { setLoadingSha(null); }
      }}>{commit.subject}</button><div><code className="commit-sha">{commit.sha.slice(0, 10)}</code><span>{commit.author || pick('Author not collected', '作者未采集')}</span><time>{commit.committedAt ? formatTime(commit.committedAt) : pick(`Collected ${formatTime(commit.observedAt)}`, `采集于 ${formatTime(commit.observedAt)}`)}</time></div>
      {onLinkCommit ? <button className="btn btn-quiet" onClick={() => onLinkCommit(commit)}>{pick('Link to current item', '关联到当前事项')}</button> : null}
    </div></li>)}</ol>
    {!busy && !error && !commits.length ? <p className="muted">{pick('No commits in this scope; explicitly linked historical evidence remains on the item.', '此范围没有提交；已明确关联的历史证据仍保留在事项中。')}</p> : null}
    {busy ? <p role="status" className="muted">{pick('Loading Git history...', '正在读取 Git 历史…')}</p> : page?.nextOffset !== null && page?.nextOffset !== undefined ? <button className="btn" onClick={() => void load(page.nextOffset!)}>{pick('Load earlier commits', '加载更早提交')}</button> : null}
    {detail ? <CommitInspection detail={detail} onClose={() => setDetail(null)} /> : null}
  </section>;
}
