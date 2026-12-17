import { useState } from 'react';
import type { ItemBranchLink } from '../api';
import { writeBrowserClipboard } from '../clipboard';

/**
 * 关联分支的「查看 diff」入口。
 *
 * 链接由服务端按已登记事实推导（`checkout.remote_url` + 站点类型 + `checkout.default_branch`），
 * 点开就是 GitLab/GitHub 的 compare 页，不在本机拉取、也不展示 diff 正文。
 * 事实不足时不给空链接：直接写出缺什么，避免「点了没反应比没按钮更误导」。
 */
export function BranchDiffLink({ branch }: { branch: ItemBranchLink }) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  if (!branch.compareUrl) {
    const note = branch.compareNote ?? '缺少远端或基线信息，暂时无法生成 diff 链接';
    return <span className="muted branch-diff-gap">暂无 diff 链接：{note}</span>;
  }
  const base = branch.baseBranch ?? '未知';
  const url = branch.compareUrl;
  return (
    <div className="branch-diff">
      <div className="branch-diff-heading">对比：<code>{base}</code> → <code>{branch.branchName}</code></div>
      <div className="branch-diff-actions">
        <a
          className="branch-diff-url"
          href={url}
          target="_blank"
          rel="noreferrer"
          aria-label={`查看 ${branch.branchName} 相对 ${base} 的 diff（在新标签打开远端仓库）`}
        >
          {url}
        </a>
        <button type="button" className="btn btn-quiet" aria-label={`复制 ${branch.branchName} 的 diff 链接`} onClick={async () => {
          setCopyStatus(await writeBrowserClipboard(url) ? 'copied' : 'failed');
        }}>
          {copyStatus === 'copied' ? '已复制' : '复制链接'}
        </button>
      </div>
      {copyStatus === 'failed' ? <span role="alert" className="branch-diff-error">复制失败，请手动选择链接复制</span> : null}
    </div>
  );
}
