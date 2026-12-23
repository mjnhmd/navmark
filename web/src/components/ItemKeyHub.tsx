import { useState } from 'react';
import type {
  ItemBranchLink,
  ItemDetail,
  ItemDetectedBranch,
  ItemDocRef,
  ItemKind,
  ItemStatus,
  ProjectSummary,
} from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { shortProjectKey } from '../format';
import { useI18n } from '../i18n';
import { statusLabel } from '../labels';
import { resolveItemTrackerChips } from '../trackerLinks';
import type { DocReaderTarget } from './DocReaderModal';
import { Icon } from './Icon';
import { StatusBadge } from './StatusBadge';

export interface ItemKeyHubProps {
  detail: ItemDetail;
  onOpenProject: (projectKey: string) => void;
  onOpenItem: (itemId: string) => void;
  onOpenInbox?: (eventId: string) => void;
  onReadDoc?: (target: DocReaderTarget) => void;
  onJumpToOrigins?: () => void;
  onJumpToVerification?: () => void;
  onNotice?: (message: string) => void;
  availableProjects?: ProjectSummary[];
  onRequestProjects?: () => void;
  onLinkProject?: (projectKey: string) => Promise<void>;
}

interface UnifiedBranchRow {
  key: string;
  branchName: string;
  projectKey: string | null;
  sourceLabel: string | null;
  isRegistered: boolean;
  branchUrl: string | null;
  compareUrl: string | null;
  baseBranch: string | null;
  commitSha: string | null;
}

interface RelatedEntry {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  title: string;
  blocking: boolean;
  relationTag: string | null;
}

export function ItemKeyHub({
  detail,
  onOpenProject,
  onOpenItem,
  onOpenInbox,
  onReadDoc,
  onJumpToOrigins,
  onJumpToVerification,
  onNotice,
  availableProjects = [],
  onRequestProjects,
  onLinkProject,
}: ItemKeyHubProps) {
  const { t, pick, resolveText } = useI18n();
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [linkingProject, setLinkingProject] = useState(false);
  const [selectedLinkProjectKey, setSelectedLinkProjectKey] = useState('');
  const [savingLink, setSavingLink] = useState(false);

  const linkedProjectKeys = new Set(detail.projects.map((p) => p.projectKey));
  const linkableProjects = availableProjects.filter((p) => !linkedProjectKeys.has(p.projectKey));

  const openProjectLinker = () => {
    setLinkingProject(true);
    onRequestProjects?.();
  };

  const submitProjectLink = async () => {
    if (!onLinkProject || !selectedLinkProjectKey || savingLink) return;
    setSavingLink(true);
    try {
      await onLinkProject(selectedLinkProjectKey);
      setSelectedLinkProjectKey('');
      setLinkingProject(false);
    } finally {
      setSavingLink(false);
    }
  };

  const copyText = async (token: string, text: string, label: string) => {
    const ok = await writeBrowserClipboard(text);
    if (ok) {
      setCopiedToken(token);
      onNotice?.(pick(`Copied ${label}`, `已复制${label}`));
      window.setTimeout(() => {
        setCopiedToken((curr) => (curr === token ? null : curr));
      }, 1500);
    } else {
      onNotice?.(pick('Copy failed; select manually', '复制失败，请手动选中复制'));
    }
  };

  const branchSourceLabel = (source: ItemDetectedBranch['source']): string => {
    switch (source) {
      case 'agent_session':
        return pick('Agent session', 'Agent 会话');
      case 'commit':
        return pick('Commit record', '提交记录');
      case 'mentioned':
        return pick('Progress note', '进展提及');
    }
  };

  const docProviderBadge = (doc: ItemDocRef): string => {
    if (doc.providerLabel) return resolveText(doc.providerLabel);
    switch (doc.provider) {
      case 'repo':
        return pick('Repo Doc', '仓内文档');
      case 'github':
        return 'GitHub';
      case 'gitlab':
        return 'GitLab';
      case 'confluence':
        return 'Confluence';
      case 'figma':
        return 'Figma';
      case 'notion':
        return 'Notion';
      case 'google_docs':
        return 'Google Docs';
      case 'web':
        return pick('External URL', '外链');
      default:
        return doc.provider.toUpperCase();
    }
  };

  const relationShortLabel = (kind: string): string | null => {
    switch (kind) {
      case 'affects':
        return pick('Affects', '影响');
      case 'depends_on':
        return pick('Depends on', '依赖');
      case 'related_to':
        return pick('Related', '相关');
      case 'duplicate_of':
        return pick('Duplicate', '重复');
      default:
        return null;
    }
  };

  const unifyBranches = (
    registered: ItemBranchLink[],
    detected: ItemDetectedBranch[] | undefined,
  ): UnifiedBranchRow[] => {
    const rows: UnifiedBranchRow[] = [];
    const seen = new Set<string>();

    for (const b of registered) {
      const dedup = `${b.projectKey ?? ''}::${b.branchName.toLowerCase()}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      rows.push({
        key: `reg-${b.id}`,
        branchName: b.branchName,
        projectKey: b.projectKey,
        sourceLabel: null,
        isRegistered: true,
        branchUrl: b.branchUrl ?? null,
        compareUrl: b.compareUrl ?? null,
        baseBranch: b.baseBranch ?? null,
        commitSha: b.commitSha,
      });
    }

    for (const d of detected ?? []) {
      const dedup = `${d.projectKey ?? ''}::${d.branchName.toLowerCase()}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      rows.push({
        key: `det-${d.source}-${d.branchName}`,
        branchName: d.branchName,
        projectKey: d.projectKey,
        sourceLabel: branchSourceLabel(d.source),
        isRegistered: false,
        branchUrl: d.branchUrl ?? null,
        compareUrl: d.compareUrl ?? null,
        baseBranch: d.baseBranch ?? null,
        commitSha: d.commitSha ?? null,
      });
    }
    return rows;
  };

  const collectRelatedEntries = (): { bugs: RelatedEntry[]; others: RelatedEntry[] } => {
    const byId = new Map<string, RelatedEntry>();

    for (const rel of detail.itemRelations ?? []) {
      const existing = byId.get(rel.item.id);
      const tag = relationShortLabel(rel.kind);
      if (!existing) {
        byId.set(rel.item.id, {
          id: rel.item.id,
          kind: rel.item.kind,
          status: rel.item.status,
          title: rel.item.title,
          blocking: Boolean(rel.blocking),
          relationTag: tag,
        });
      } else {
        if (rel.blocking) existing.blocking = true;
        if (!existing.relationTag && tag) existing.relationTag = tag;
      }
    }

    for (const item of detail.relatedItems ?? []) {
      if (!byId.has(item.id)) {
        byId.set(item.id, {
          id: item.id,
          kind: item.kind,
          status: item.status,
          title: item.title,
          blocking: false,
          relationTag: null,
        });
      }
    }

    const sortEntries = (list: RelatedEntry[]) =>
      list.sort((a, b) => {
        if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
        const aOpen = a.status !== 'released' ? 0 : 1;
        const bOpen = b.status !== 'released' ? 0 : 1;
        if (aOpen !== bOpen) return aOpen - bOpen;
        return a.id.localeCompare(b.id);
      });

    const all = [...byId.values()];
    return {
      bugs: sortEntries(all.filter((entry) => entry.kind === 'bug')),
      others: sortEntries(all.filter((entry) => entry.kind !== 'bug')),
    };
  };

  const docs = detail.linkedDocs ?? [];
  const branches = unifyBranches(detail.branches, detail.detectedBranches);
  const trackerChips = resolveItemTrackerChips(detail);
  const { bugs: relatedBugs, others: relatedOthers } = collectRelatedEntries();
  const openBugsCount = relatedBugs.filter((b) => b.status !== 'released').length;
  const blockingBugsCount = relatedBugs.filter((b) => b.blocking).length;

  const verificationChecks = detail.verificationChecks ?? [];
  const vPassed = verificationChecks.filter((c) => c.result === 'passed').length;
  const vFailed = verificationChecks.filter((c) => c.result === 'failed').length;
  const vUntested = verificationChecks.filter((c) => c.result === 'not_tested').length;
  const vStale = verificationChecks.filter((c) => c.applicability === 'stale').length;
  const vTotal = verificationChecks.length;

  const isRequirement = detail.kind === 'requirement';
  const hasTrackers = trackerChips.length > 0;
  const hasRelated = relatedBugs.length > 0 || relatedOthers.length > 0;

  const externalOrigins = detail.externalOrigins ?? [];
  const originTotalMsgs = externalOrigins.reduce((sum, th) => sum + th.messages.length, 0);
  const originTotalImgs = externalOrigins.reduce(
    (sum, th) => sum + th.messages.reduce((s, m) => s + (m.images?.length ?? 0), 0),
    0,
  );
  const primaryOrigin = externalOrigins[0] ?? null;
  const primaryOriginPreview = primaryOrigin?.messages[0]?.markdownText
    ?.replace(/!\[[^\]]*\]\([^)]+\)/g, '[Image]')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  return (
    <aside className="item-hub" aria-label={pick('Key links & artifacts', '关键入口与档案')} data-testid="item-key-hub">
      {/* 0. External Origin Signal Overview */}
      {primaryOrigin ? (
        <section className="hub-card hub-card-origin" aria-label={t('origins.title')}>
          <header className="hub-card-head">
            <div className="hub-card-title-group">
              <span className="hub-dot hub-dot-accent" aria-hidden="true" />
              <h2>{resolveText(primaryOrigin.badgeLabel)}</h2>
              <span className="hub-count mono">{originTotalMsgs}</span>
              {originTotalImgs > 0 ? (
                <span className="hub-mini-pill hub-pill-accent">
                  {originTotalImgs} {pick('img', '图')}
                </span>
              ) : null}
            </div>
            <div className="hub-row-actions">
              {onJumpToOrigins ? (
                <button
                  type="button"
                  className="hub-chip-btn hub-chip-primary"
                  onClick={onJumpToOrigins}
                >
                  {pick('Thread ↓', '原文 ↓')}
                </button>
              ) : null}
              {primaryOrigin.inboxEventId && onOpenInbox ? (
                <button
                  type="button"
                  className="hub-chip-btn"
                  onClick={() => onOpenInbox(primaryOrigin.inboxEventId!)}
                >
                  {pick('Inbox ↗', '收件箱 ↗')}
                </button>
              ) : null}
            </div>
          </header>
          <div className="hub-origin-meta">
            <strong>{primaryOrigin.title}</strong>
            {primaryOrigin.subtitle ? <span> · {resolveText(primaryOrigin.subtitle)}</span> : null}
          </div>
          {primaryOriginPreview ? (
            <p className="hub-origin-preview">
              {primaryOriginPreview.length > 96
                ? `${primaryOriginPreview.slice(0, 96)}…`
                : primaryOriginPreview}
            </p>
          ) : null}
        </section>
      ) : null}

      {/* 1. Issue Tracker Tickets */}
      {hasTrackers ? (
        <section className="hub-card" aria-label={pick('Tracker Tickets', '关联工单')}>
          <header className="hub-card-head">
            <div className="hub-card-title-group">
              <span className="hub-dot hub-dot-warn" aria-hidden="true" />
              <h2>{pick('Tracker Tickets', '关联工单')}</h2>
            </div>
          </header>
          <div className="hub-tracker-list">
            {trackerChips.map((chip) => {
              const copyKey = `tracker-${chip.key}`;
              const copied = copiedToken === copyKey;
              return (
                <div key={`${chip.trackerId}-${chip.key}`} className="hub-tracker-row">
                  {chip.url ? (
                    <a
                      className="hub-tracker-link mono"
                      href={chip.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={chip.url}
                    >
                      {resolveText(chip.label)} {chip.key} <span aria-hidden="true">↗</span>
                    </a>
                  ) : (
                    <code className="mono hub-tracker-bare">
                      {resolveText(chip.label)} {chip.key}
                    </code>
                  )}
                  <button
                    type="button"
                    className="hub-chip-btn"
                    onClick={() =>
                      void copyText(copyKey, chip.key, pick('ticket key', '工单号'))
                    }
                  >
                    {copied ? t('common.copied') : t('common.copy')}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* 2. Linked Docs */}
      {docs.length > 0 || isRequirement ? (
        <section
          className="hub-card"
          aria-label={
            isRequirement
              ? pick('Specification Docs', '需求文档')
              : pick('Related Docs', '相关文档')
          }
        >
          <header className="hub-card-head">
            <div className="hub-card-title-group">
              <span className="hub-dot hub-dot-ok" aria-hidden="true" />
              <h2>
                {isRequirement
                  ? pick('Specification Docs', '需求文档')
                  : pick('Related Docs', '相关文档')}
              </h2>
              {docs.length > 0 ? <span className="hub-count mono">{docs.length}</span> : null}
            </div>
          </header>
          {docs.length === 0 ? (
            <p className="hub-empty">
              {pick('No linked documents detected yet', '说明与证据中暂未识别到文档链接')}
            </p>
          ) : (
            <ul className="hub-doc-list">
              {docs.map((doc) => {
                const copyKey = `doc-${doc.id}`;
                const copied = copiedToken === copyKey;
                const copyValue = doc.url || doc.path || doc.title;
                return (
                  <li key={doc.id} className="hub-doc-row">
                    <div className="hub-doc-main">
                      <div className="hub-doc-top">
                        <span className={`hub-provider-tag hub-provider-${doc.provider}`}>
                          {docProviderBadge(doc)}
                        </span>
                        {doc.state === 'stale' ? (
                          <span className="hub-mini-pill hub-pill-warn">
                            {pick('Stale', '已过期')}
                          </span>
                        ) : null}
                        {doc.kind === 'external_url' && doc.url ? (
                          <a
                            className="hub-doc-title-link"
                            href={doc.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={doc.url}
                          >
                            {doc.title} <span aria-hidden="true">↗</span>
                          </a>
                        ) : doc.openable && doc.sourceId && onReadDoc ? (
                          <button
                            type="button"
                            className="hub-doc-title-btn"
                            title={doc.path ?? doc.title}
                            onClick={() =>
                              onReadDoc({
                                sourceId: doc.sourceId!,
                                title: doc.title,
                                path: doc.path ?? doc.title,
                                projectKey: doc.projectKey,
                              })
                            }
                          >
                            {doc.title}
                          </button>
                        ) : (
                          <span className="hub-doc-title-text">{doc.title}</span>
                        )}
                      </div>
                      {doc.subtitle ? (
                        <code className="mono hub-doc-path" title={doc.subtitle}>
                          {doc.subtitle}
                        </code>
                      ) : null}
                    </div>
                    <div className="hub-row-actions">
                      {doc.kind === 'repo_doc' && doc.openable && doc.sourceId && onReadDoc ? (
                        <button
                          type="button"
                          className="hub-chip-btn hub-chip-primary"
                          onClick={() =>
                            onReadDoc({
                              sourceId: doc.sourceId!,
                              title: doc.title,
                              path: doc.path ?? doc.title,
                              projectKey: doc.projectKey,
                            })
                          }
                        >
                          {pick('Read', '阅读')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="hub-chip-btn"
                        onClick={() =>
                          void copyText(
                            copyKey,
                            copyValue,
                            doc.kind === 'external_url'
                              ? pick('doc link', '文档链接')
                              : pick('doc path', '文档路径'),
                          )
                        }
                      >
                        {copied ? t('common.copied') : t('common.copy')}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ) : null}

      {/* 3. Branches & Diff */}
      {branches.length > 0 || isRequirement ? (
        <section className="hub-card" aria-label={pick('Branches', '代码分支')}>
          <header className="hub-card-head">
            <div className="hub-card-title-group">
              <span className="hub-dot hub-dot-purple" aria-hidden="true" />
              <h2>{pick('Branches', '代码分支')}</h2>
              {branches.length > 0 ? <span className="hub-count mono">{branches.length}</span> : null}
            </div>
          </header>
          {branches.length === 0 ? (
            <p className="hub-empty">
              {pick('No linked or detected branches yet', '暂无已关联或识别到的分支')}
            </p>
          ) : (
            <ul className="hub-branch-list">
              {branches.map((br) => {
                const copyKey = `br-${br.key}`;
                const copied = copiedToken === copyKey;
                return (
                  <li key={br.key} className="hub-branch-row">
                    <div className="hub-branch-top">
                      <code className="mono hub-branch-name" title={br.branchName}>
                        {br.branchName}
                      </code>
                      <button
                        type="button"
                        className="hub-chip-btn"
                        aria-label={`${t('common.copy')} ${br.branchName}`}
                        onClick={() =>
                          void copyText(copyKey, br.branchName, pick('branch name', '分支名'))
                        }
                      >
                        {copied ? t('common.copied') : t('common.copy')}
                      </button>
                    </div>
                    <div className="hub-branch-meta">
                      {br.projectKey ? (
                        <button
                          type="button"
                          className="hub-inline-link mono"
                          onClick={() => onOpenProject(br.projectKey!)}
                        >
                          {shortProjectKey(br.projectKey)}
                        </button>
                      ) : null}
                      {br.sourceLabel ? (
                        <span className="hub-mini-pill">{br.sourceLabel}</span>
                      ) : null}
                      {br.branchUrl ? (
                        <a
                          className="hub-chip-link"
                          href={br.branchUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {pick('Branch ↗', '分支 ↗')}
                        </a>
                      ) : null}
                      {br.compareUrl ? (
                        <a
                          className="hub-chip-link hub-chip-diff"
                          href={br.compareUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={
                            br.baseBranch
                              ? `${br.baseBranch} → ${br.branchName}`
                              : pick('View remote diff', '查看远端 Diff')
                          }
                        >
                          Diff ↗
                        </a>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ) : null}

      {/* 4. Related Bugs & Items */}
      {hasRelated || isRequirement ? (
        <section className="hub-card" aria-label={pick('Related Items', '关联事项')}>
          <header className="hub-card-head">
            <div className="hub-card-title-group">
              <span
                className={`hub-dot ${blockingBugsCount > 0 ? 'hub-dot-danger' : 'hub-dot-orange'}`}
                aria-hidden="true"
              />
              <h2>
                {isRequirement
                  ? pick('Linked Bugs & Items', '关联 Bug 与事项')
                  : pick('Related Items', '关联事项')}
              </h2>
              {relatedBugs.length + relatedOthers.length > 0 ? (
                <span className="hub-count mono">{relatedBugs.length + relatedOthers.length}</span>
              ) : null}
            </div>
            <div className="hub-head-badges">
              {blockingBugsCount > 0 ? (
                <span className="hub-mini-pill hub-pill-danger">
                  {blockingBugsCount} {pick('blocking', '阻塞')}
                </span>
              ) : null}
              {openBugsCount > 0 ? (
                <span className="hub-mini-pill hub-pill-warn">
                  {openBugsCount} {pick('open', '未闭环')}
                </span>
              ) : null}
            </div>
          </header>

          {!hasRelated ? (
            <p className="hub-empty">
              {pick('No linked bugs or dependencies', '暂无关联 Bug 或前置依赖事项')}
            </p>
          ) : (
            <div className="hub-related-groups">
              {relatedBugs.length > 0 ? (
                <div className="hub-related-group">
                  {relatedOthers.length > 0 ? (
                    <span className="hub-subhead">
                      {pick(`Bugs (${relatedBugs.length})`, `关联 Bug（${relatedBugs.length}）`)}
                    </span>
                  ) : null}
                  <ul className="hub-related-list">
                    {relatedBugs.map((bug) => (
                      <li key={bug.id}>
                        <button
                          type="button"
                          className={`hub-related-btn${bug.blocking ? ' is-blocking' : ''}`}
                          onClick={() => onOpenItem(bug.id)}
                        >
                          <div className="hub-related-top">
                            <StatusBadge status={bug.status} />
                            <code className="mono">{bug.id}</code>
                            {bug.blocking ? (
                              <span className="hub-mini-pill hub-pill-danger">
                                {pick('Blocking', '阻塞验收')}
                              </span>
                            ) : bug.relationTag ? (
                              <span className="hub-mini-pill">{bug.relationTag}</span>
                            ) : null}
                            <Icon name="arrow" size={13} />
                          </div>
                          <span className="hub-related-title">{bug.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {relatedOthers.length > 0 ? (
                <div className="hub-related-group">
                  {relatedBugs.length > 0 ? (
                    <span className="hub-subhead">
                      {pick(
                        `Requirements (${relatedOthers.length})`,
                        `相关需求（${relatedOthers.length}）`,
                      )}
                    </span>
                  ) : null}
                  <ul className="hub-related-list">
                    {relatedOthers.map((entry) => (
                      <li key={entry.id}>
                        <button
                          type="button"
                          className={`hub-related-btn${entry.blocking ? ' is-blocking' : ''}`}
                          onClick={() => onOpenItem(entry.id)}
                        >
                          <div className="hub-related-top">
                            <StatusBadge status={entry.status} />
                            <code className="mono">{entry.id}</code>
                            {entry.relationTag ? (
                              <span className="hub-mini-pill">{entry.relationTag}</span>
                            ) : null}
                            <Icon name="arrow" size={13} />
                          </div>
                          <span className="hub-related-title">{entry.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {/* 5. Linked Projects */}
      <section className="hub-card" aria-label={pick('Projects', '关联项目')}>
        <header className="hub-card-head">
          <div className="hub-card-title-group">
            <span className="hub-dot hub-dot-accent" aria-hidden="true" />
            <h2>{pick('Projects', '关联项目')}</h2>
            {detail.projects.length > 0 ? (
              <span className="hub-count mono">{detail.projects.length}</span>
            ) : null}
          </div>
          {onLinkProject ? (
            <button
              type="button"
              className="hub-chip-btn hub-chip-primary"
              onClick={() => (linkingProject ? setLinkingProject(false) : openProjectLinker())}
            >
              {linkingProject ? pick('Cancel', '取消') : pick('+ Link Repo', '+ 关联仓库')}
            </button>
          ) : null}
        </header>
        {linkingProject && onLinkProject ? (
          <div className="hub-link-project-form">
            <select
              className="select mono hub-link-project-select"
              aria-label={pick('Select repository to link', '选择要关联的代码仓库')}
              value={selectedLinkProjectKey}
              onChange={(e) => setSelectedLinkProjectKey(e.target.value)}
            >
              <option value="">
                {linkableProjects.length > 0
                  ? pick('Select a repository…', '选择要关联的代码仓库…')
                  : pick('No unlinked repositories available', '暂无可关联的代码仓库')}
              </option>
              {linkableProjects.map((p) => {
                const hasLocal = p.checkouts.some((c) => c.exists);
                const label = p.alias
                  ? `${p.alias} (${p.displayName || p.projectKey})`
                  : p.displayName || p.projectKey;
                return (
                  <option key={p.projectKey} value={p.projectKey}>
                    {hasLocal ? label : `${label} · ${pick('no local checkout', '无本地检出')}`}
                  </option>
                );
              })}
            </select>
            <div className="hub-link-project-actions">
              <button
                type="button"
                className="btn btn-primary btn-compact"
                disabled={!selectedLinkProjectKey || savingLink}
                onClick={() => void submitProjectLink()}
              >
                {savingLink ? pick('Linking…', '关联中…') : pick('Link', '确认关联')}
              </button>
            </div>
          </div>
        ) : null}
        {detail.projects.length === 0 ? (
          <p className="hub-empty">
            {pick('No linked code repositories yet', '暂未绑定代码项目')}
          </p>
        ) : (
          <ul className="hub-project-list">
            {detail.projects.map((proj) => {
              const title =
                proj.alias?.trim() || proj.displayName?.trim() || shortProjectKey(proj.projectKey);
              const repoSlug = shortProjectKey(proj.projectKey);
              const doneDelivery = proj.delivery.filter((d) => d.done).length;
              return (
                <li key={proj.projectKey} className="hub-project-row">
                  <button
                    type="button"
                    className="hub-project-btn"
                    title={proj.projectKey}
                    onClick={() => onOpenProject(proj.projectKey)}
                  >
                    <span className="hub-project-name">{title}</span>
                    <span className="hub-project-sub mono">
                      {title !== repoSlug ? repoSlug : proj.projectKey}
                      {proj.defaultBranch ? ` · ${proj.defaultBranch}` : ''}
                    </span>
                    {proj.delivery.length > 0 ? (
                      <span className="hub-mini-pill">
                        {pick(
                          `Delivery ${doneDelivery}/${proj.delivery.length}`,
                          `交付 ${doneDelivery}/${proj.delivery.length}`,
                        )}
                      </span>
                    ) : null}
                  </button>
                  {proj.repoUrl ? (
                    <a
                      className="hub-icon-action"
                      href={proj.repoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={proj.repoUrl}
                      aria-label={proj.repoUrl}
                    >
                      ↗
                    </a>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 6. Verification Progress */}
      {vTotal > 0 ? (
        <section className="hub-card" aria-label={t('verification.title')}>
          <header className="hub-card-head">
            <div className="hub-card-title-group">
              <span
                className={`hub-dot ${vFailed > 0 ? 'hub-dot-danger' : 'hub-dot-ok'}`}
                aria-hidden="true"
              />
              <h2>{t('verification.title')}</h2>
              <span className="hub-count mono">
                {vPassed}/{vTotal}
              </span>
            </div>
            {onJumpToVerification ? (
              <button type="button" className="hub-chip-btn" onClick={onJumpToVerification}>
                {pick('Details ↓', '明细 ↓')}
              </button>
            ) : null}
          </header>
          <div className="hub-verify-bar" role="img" aria-label={`${vPassed}/${vTotal}`}>
            {vPassed > 0 ? (
              <span
                className="hub-vseg hub-vseg-ok"
                style={{ width: `${(vPassed / vTotal) * 100}%` }}
              />
            ) : null}
            {vFailed > 0 ? (
              <span
                className="hub-vseg hub-vseg-fail"
                style={{ width: `${(vFailed / vTotal) * 100}%` }}
              />
            ) : null}
            {vUntested > 0 ? (
              <span
                className="hub-vseg hub-vseg-wait"
                style={{ width: `${(vUntested / vTotal) * 100}%` }}
              />
            ) : null}
          </div>
          <div className="hub-verify-legend mono">
            <span className="verification-passed">
              {t('verification.passed')} {vPassed}
            </span>
            <span className="verification-failed">
              {t('verification.failed')} {vFailed}
            </span>
            <span className="verification-not_tested">
              {t('verification.notTested')} {vUntested}
            </span>
            {vStale > 0 ? (
              <span className="hub-stale-note">
                {vStale} {t('verification.stale')}
              </span>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="hub-foot-meta mono">
        <span>
          {pick('Stage:', '阶段：')} {statusLabel(detail.status)}
        </span>
        <span>v{detail.version}</span>
      </div>
    </aside>
  );
}
