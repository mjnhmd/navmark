import { useI18n } from '../i18n';

export function ProjectRepoLink({ repoUrl }: { repoUrl: string | null | undefined }) {
  const { pick } = useI18n();
  if (repoUrl === undefined) {
    return (
      <span className="muted">
        {pick('Restart navmark serve to inspect remote URL', '重启 navmark 服务后可查看远程仓库')}
      </span>
    );
  }
  if (!repoUrl) {
    return (
      <span className="muted">
        {pick('No browser-openable remote URL registered', '未登记可打开的远程仓库地址')}
      </span>
    );
  }
  return (
    <a className="btn btn-quiet" href={repoUrl} target="_blank" rel="noopener noreferrer">
      {pick('Remote Repo ↗', '远程仓库 ↗')}
    </a>
  );
}
