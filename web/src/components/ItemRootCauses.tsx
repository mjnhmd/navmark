import type { RootCause } from '../api';
import { useI18n } from '../i18n';

export interface ItemRootCausesProps {
  causes: RootCause[];
}

/** 技术根因档案默认收拢在底部折叠区，第一屏已经用人话讲清「什么原因」。 */
export function ItemRootCauses({ causes }: ItemRootCausesProps) {
  const { pick } = useI18n();
  if (!causes.length) return null;
  const confirmed = causes.filter((c) => c.state === 'confirmed').length;
  return (
    <details className="rootcauses item-rootcauses detail-disclosure" aria-label={pick('Root causes', '根因')}>
      <summary>
        {pick(`Technical root causes (${causes.length})`, `技术根因记录（${causes.length}）`)}
        {confirmed > 0 ? <span className="badge badge-confirmed">{pick(`${confirmed} confirmed`, `已确认 ${confirmed}`)}</span> : null}
      </summary>
      <ol className="rootcause-list rootcause-stack">
        {causes.map((cause) => (
          <li key={cause.id}>
            <article className="rootcause-card">
              <header className="rootcause-card-head">
                <span className={cause.state === 'confirmed' ? 'badge badge-confirmed' : 'badge'}>
                  {cause.state === 'confirmed' ? pick('Confirmed root cause', '已确认根因') : pick('Unconfirmed root cause', '根因待确认')}
                </span>
                <span className="rootcause-category">{cause.category}</span>
              </header>
              <dl className="rootcause-facts">
                <div className="rootcause-mechanism">
                  <dt>{pick('Mechanism', '机制')}</dt>
                  <dd>{cause.mechanism}</dd>
                </div>
                {cause.scope ? (
                  <div>
                    <dt>{pick('Impact scope', '影响范围')}</dt>
                    <dd>{cause.scope}</dd>
                  </div>
                ) : null}
                {cause.avoidance ? (
                  <div>
                    <dt>{pick('Workaround', '规避方式')}</dt>
                    <dd>{cause.avoidance}</dd>
                  </div>
                ) : null}
                {cause.verification ? (
                  <div>
                    <dt>{pick('Verification evidence', '验证证据')}</dt>
                    <dd>{cause.verification}</dd>
                  </div>
                ) : null}
              </dl>
            </article>
          </li>
        ))}
      </ol>
    </details>
  );
}
