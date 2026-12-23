import type { ItemDetail, ItemRelationView } from '../api';
import { pickText, useI18n } from '../i18n';
import { evidenceLabel, statusLabel } from '../labels';
import { CommitLink } from './CommitLink';
import { Icon } from './Icon';

export interface ItemOrganizationProps {
  item: ItemDetail;
  onOpenItem?: (id: string) => void;
}

const BUG_ORIGIN_LABELS = {
  independent: { en: 'Independent issue', zh: '独立问题' },
  regression: { en: 'Regression', zh: '回归发现' },
  external_report: { en: 'External report', zh: '外部反馈' },
  monitoring: { en: 'Monitoring', zh: '监控发现' },
} as const;

const RELATION_LABELS = {
  affects: { en: 'Affects', zh: '影响' },
  depends_on: { en: 'Depends on', zh: '依赖' },
  related_to: { en: 'Related to', zh: '相关' },
  duplicate_of: { en: 'Duplicate of', zh: '重复' },
} as const;

function ItemLink({ id, title, onOpen }: { id: string; title: string; onOpen?: (id: string) => void }) {
  return (
    <button
      type="button"
      className="organization-item-link"
      disabled={!onOpen}
      onClick={() => onOpen?.(id)}
    >
      <code>{id}</code>
      <span>{title}</span>
      {onOpen ? <Icon name="arrow" size={14} /> : null}
    </button>
  );
}

function RelationRow({ relation, onOpen }: { relation: ItemRelationView; onOpen?: (id: string) => void }) {
  const { pick } = useI18n();
  const label = RELATION_LABELS[relation.kind];
  return (
    <li className={relation.blocking ? 'is-blocking' : ''}>
      <div className="organization-relation-head">
        <span className="organization-relation-kind">{pick(label.en, label.zh)}</span>
        <span aria-hidden="true">{relation.direction === 'outgoing' ? '→' : '←'}</span>
        {relation.blocking ? <span className="organization-blocking">{pick('Blocks acceptance', '阻塞验收')}</span> : null}
      </div>
      <ItemLink id={relation.item.id} title={relation.item.title} onOpen={onOpen} />
      <p>{relation.basis}</p>
    </li>
  );
}

export function ItemOrganization({ item, onOpenItem }: ItemOrganizationProps) {
  const { pick } = useI18n();
  const affects = item.itemRelations.filter((relation) => relation.kind === 'affects');
  const otherRelations = item.itemRelations.filter((relation) => relation.kind !== 'affects');
  const originEntry = item.kind === 'bug' && item.bugOrigin ? BUG_ORIGIN_LABELS[item.bugOrigin.kind] : null;
  const originLabel = originEntry ? pick(originEntry.en, originEntry.zh) : null;
  const hasAttributions = item.kind === 'bug' && item.attributions.length > 0;
  const relatedItems = (item.relatedItems ?? []).filter((related) => !item.itemRelations.some((relation) => relation.item.id === related.id));
  const blocking = item.itemRelations.filter((relation) => relation.blocking).length;
  if (!originLabel && !item.itemRelations.length && !hasAttributions && !relatedItems.length) return null;

  return (
    <details className="item-organization detail-disclosure" aria-label={pick('Item relations', '事项关联')}>
      <summary>
        {item.kind === 'bug'
          ? pick('Related items & analysis', '相关事项与问题分析')
          : pick('Related items', '相关事项')}
        {blocking ? (
          <span className="organization-blocking">
            {pick(` · ${blocking} blocking acceptance`, ` · ${blocking} 项阻塞验收`)}
          </span>
        ) : null}
      </summary>

      <div className="organization-grid">
        {originLabel ? <article className="organization-panel" aria-label={pick('Report source', '反馈来源')}>
          <header><h3>{pick('Report source', '反馈来源')}</h3></header>
          <p className="organization-source">
            <strong>{originLabel}</strong>
            {item.bugOrigin?.note ? <small>{item.bugOrigin.note}</small> : null}
          </p>
        </article> : null}

        {affects.length || otherRelations.length || relatedItems.length ? <article className="organization-panel" aria-label={pick('Related items', '相关事项')}>
          <header>
            <h3>{pick('Related items', '相关事项')}</h3>
            <span>{affects.length + otherRelations.length + relatedItems.length}</span>
          </header>
          <ul className="organization-relation-list">
            {affects.map((relation) => <RelationRow key={relation.id} relation={relation} onOpen={onOpenItem} />)}
            {otherRelations.map((relation) => <RelationRow key={relation.id} relation={relation} onOpen={onOpenItem} />)}
            {relatedItems.map((related) => <li key={related.id}>
              <ItemLink id={related.id} title={related.title} onOpen={onOpenItem} />
            </li>)}
          </ul>
        </article> : null}

        {hasAttributions ? <article className="organization-panel" aria-label={pick('Change attribution', '引入改动分析')}>
          <header>
            <h3>{pick('Change attribution', '引入改动分析')}</h3>
            <span>{item.attributions.length}</span>
          </header>
              <ul className="organization-attribution-list">
                {item.attributions.map((attribution) => (
                  <li key={attribution.id}>
                    <span className="badge">{evidenceLabel(attribution.level)}</span>
                    <p>{attribution.basis}</p>
                    {attribution.candidateItemId ? (
                      <ItemLink
                        id={attribution.candidateItemId}
                        title={pick(`Candidate source ${attribution.candidateItemId}`, `候选来源 ${attribution.candidateItemId}`)}
                        onOpen={onOpenItem}
                      />
                    ) : null}
                    {attribution.candidateCommitSha ? (
                      <CommitLink
                        projectKey={attribution.projectKey ?? (item.projects.length === 1 ? item.projects[0]?.projectKey : null)}
                        sha={attribution.candidateCommitSha}
                        label={pick(`Introducing commit ${attribution.candidateCommitSha.slice(0, 12)}`, `引入提交 ${attribution.candidateCommitSha.slice(0, 12)}`)}
                      />
                    ) : null}
                    {attribution.counterEvidence ? (
                      <small>{pick(`Counter-evidence: ${attribution.counterEvidence}`, `反证：${attribution.counterEvidence}`)}</small>
                    ) : null}
                    {attribution.missingEvidence ? (
                      <small>{pick(`Missing evidence: ${attribution.missingEvidence}`, `缺少证据：${attribution.missingEvidence}`)}</small>
                    ) : null}
                  </li>
                ))}
              </ul>
        </article> : null}
      </div>
    </details>
  );
}

export function itemOrganizationSummary(item: ItemDetail): string {
  const source = item.kind === 'bug'
    ? item.bugOrigin
      ? pickText(BUG_ORIGIN_LABELS[item.bugOrigin.kind].en, BUG_ORIGIN_LABELS[item.bugOrigin.kind].zh)
      : pickText('Source unrecorded', '来源未登记')
    : pickText('Requirement', '需求');
  return `${statusLabel(item.status)} · ${source}`;
}
