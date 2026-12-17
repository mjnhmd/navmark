import type { RootCause } from '../api';

export interface ItemRootCausesProps {
  causes: RootCause[];
}

/** 技术根因档案默认收拢在底部折叠区，第一屏已经用人话讲清「什么原因」。 */
export function ItemRootCauses({ causes }: ItemRootCausesProps) {
  if (!causes.length) return null;
  const confirmed = causes.filter((c) => c.state === 'confirmed').length;
  return (
    <details className="rootcauses item-rootcauses detail-disclosure" aria-label="根因">
      <summary>
        技术根因记录（{causes.length}）
        {confirmed > 0 ? <span className="badge badge-confirmed">已确认 {confirmed}</span> : null}
      </summary>
      <ol className="rootcause-list rootcause-stack">
        {causes.map((cause) => (
          <li key={cause.id}>
            <article className="rootcause-card">
              <header className="rootcause-card-head">
                <span className={cause.state === 'confirmed' ? 'badge badge-confirmed' : 'badge'}>
                  {cause.state === 'confirmed' ? '已确认根因' : '根因待确认'}
                </span>
                <span className="rootcause-category">{cause.category}</span>
              </header>
              <dl className="rootcause-facts">
                <div className="rootcause-mechanism">
                  <dt>机制</dt>
                  <dd>{cause.mechanism}</dd>
                </div>
                {cause.scope ? (
                  <div>
                    <dt>影响范围</dt>
                    <dd>{cause.scope}</dd>
                  </div>
                ) : null}
                {cause.avoidance ? (
                  <div>
                    <dt>规避方式</dt>
                    <dd>{cause.avoidance}</dd>
                  </div>
                ) : null}
                {cause.verification ? (
                  <div>
                    <dt>验证证据</dt>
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
