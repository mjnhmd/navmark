import { useState } from 'react';
import { describeError, getCommit, type GitCommitDetail } from '../api';
import { formatTime } from '../format';

export function CommitInspection({ detail, onClose }: { detail: GitCommitDetail; onClose: () => void }) {
  return <div className="commit-inspection" role="region" aria-label="提交详情"><div className="editor-heading"><h3>{detail.subject}</h3><button className="btn" onClick={onClose}>关闭提交详情</button></div><code>{detail.sha}</code><p>{detail.author} · 提交于 {formatTime(detail.committedAt ?? null)} · 创作于 {formatTime(detail.authoredAt ?? null)}</p><pre>{detail.message}</pre><h4>变更文件</h4><pre>{detail.files.join('\n') || '无文件变化'}</pre><h4>文件差异（本机展示）</h4><pre className="git-diff">{detail.diff || '无文本差异或二进制文件'}</pre>{detail.truncated ? <p className="notice notice-warn">差异超过展示上限，已截断；本地 Git 中的原始提交完整保留。</p> : null}</div>;
}
export function CommitLink({ projectKey, sha, label }: { projectKey: string | null | undefined; sha: string; label?: string }) {
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return <div className="commit-link"><button className="commit-open mono" disabled={busy || !projectKey} onClick={async () => {
    if (!projectKey) return;
    setBusy(true); setError('');
    try { setDetail(await getCommit(projectKey, sha)); } catch (err) { setError(describeError(err).text); } finally { setBusy(false); }
  }}>{label || sha.slice(0, 12)}{busy ? ' · 读取中…' : ' · 查看提交'}</button>{!projectKey ? <span className="muted">请先补充提交所属项目</span> : null}{error ? <p className="notice notice-error" role="alert">{error}</p> : null}{detail ? <CommitInspection detail={detail} onClose={() => setDetail(null)} /> : null}</div>;
}
