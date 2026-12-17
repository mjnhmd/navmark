import type { ReactNode } from 'react';
import { reproductionStepsOf } from '../../../src/shared/reproduction';
import type { AttestationTier, ItemDetail } from '../api';
import { shortProjectKey } from '../format';
import { pickText, useI18n } from '../i18n';
import { isBlocked, kindLabel } from '../labels';
import { resolveItemTrackerChips } from '../trackerLinks';
import { DetailText } from './DetailText';
import { ExpandableDetailText } from './ExpandableDetailText';
import { ItemExternalOrigins } from './ItemExternalOrigins';
import { ItemPlainOverview } from './ItemPlainOverview';
import { BlockedBadge, StatusBadge } from './StatusBadge';

export interface ItemDetailHeaderProps {
  detail: ItemDetail;
  statusControl?: ReactNode;
  onOpenProject?: (projectKey: string) => void;
  onOpenInbox?: (eventId: string) => void;
  onEditDescription?: () => void;
  descriptionEditing?: boolean;
  briefRefreshing?: boolean;
  onRefreshBrief?: () => void;
  onNotice?: (message: string) => void;
}

export function descriptionFieldLabel(kind: ItemDetail['kind']): string {
  return kind === 'bug'
    ? pickText('Issue Description', '问题说明')
    : pickText('Requirement Description', '需求说明');
}

export const EMPTY_DESCRIPTION_HINT = 'Description pending';

function attestationBadgeLabel(
  tier: AttestationTier,
  t: ReturnType<typeof useI18n>['t'],
): string {
  switch (tier) {
    case 'host_attested':
      return t('verification.tier.host_attested');
    case 'hook_attested':
      return t('verification.tier.hook_attested');
    case 'human':
      return t('verification.tier.human');
    case 'unattested':
    default:
      return t('verification.tier.unattested');
  }
}

export function ItemDetailHeader({
  detail,
  statusControl,
  onOpenProject,
  onOpenInbox,
  onEditDescription,
  descriptionEditing = false,
  briefRefreshing = false,
  onRefreshBrief,
  onNotice,
}: ItemDetailHeaderProps) {
  const { t, pick, resolveText } = useI18n();
  const description = detail.description ?? '';
  const hasDescription = description.trim().length > 0;
  const projectLinks = detail.projects;
  const trackerChips = resolveItemTrackerChips(detail);
  const reproductionSteps = reproductionStepsOf(detail);
  const verificationChecks = detail.verificationChecks ?? [];
  const verificationCounts = {
    passed: verificationChecks.filter((check) => check.result === 'passed').length,
    failed: verificationChecks.filter((check) => check.result === 'failed').length,
    notTested: verificationChecks.filter((check) => check.result === 'not_tested').length,
  };
  const staleCount = verificationChecks.filter(
    (check) => check.applicability === 'stale' || check.result === 'stale',
  ).length;
  const unknownCount = verificationChecks.filter(
    (check) => check.applicability !== 'current' && check.applicability !== 'stale',
  ).length;
  const showEnvironment = verificationChecks.some((check) => check.environment?.trim());
  const showRound = verificationChecks.some((check) => check.round?.trim());
  const progressText = detail.latestProgress?.trim() ?? '';
  const nextStepText = detail.nextStep?.trim() ?? '';

  return (
    <header className="detail-header">
      <div className="detail-titlerow">
        <StatusBadge status={detail.status} />
        <BlockedBadge item={detail} />
        <span className="detail-kind">{kindLabel(detail.kind)}</span>
        <code className="mono detail-id">{detail.id}</code>
        {detail.unverified ? (
          <span
            className="badge badge-warn"
            title={pick('Missing attested evidence for current code fingerprint', '缺少当前代码指纹的验证证据')}
          >
            {pick('Unverified', '未验证')}
          </span>
        ) : null}
        {trackerChips.map((chip) =>
          chip.url ? (
            <a
              key={`${chip.trackerId}-${chip.key}`}
              className="mono chip-key detail-tracker-link"
              href={chip.url}
              target="_blank"
              rel="noopener noreferrer"
              title={chip.url}
            >
              {resolveText(chip.label)} {chip.key} <span aria-hidden="true">↗</span>
            </a>
          ) : (
            <code key={`${chip.trackerId}-${chip.key}`} className="mono chip-key">
              {resolveText(chip.label)} {chip.key}
            </code>
          ),
        )}
      </div>

      <h1 className="detail-title">{detail.title}</h1>

      <p className="detail-meta" data-testid="detail-projects">
        <span className="detail-meta-label">{pick('Projects', '所属项目')}</span>
        {projectLinks.length === 0 ? (
          <span className="muted">{pick('No linked project', '未关联项目')}</span>
        ) : (
          projectLinks.map((project, index) => {
            const label = project.alias?.trim() || shortProjectKey(project.projectKey);
            return (
              <span key={project.projectKey} className="detail-meta-item">
                {index > 0 ? (
                  <span className="row-project-sep" aria-hidden="true">
                    ·
                  </span>
                ) : null}
                {onOpenProject ? (
                  <button
                    type="button"
                    className="mono chip-key chip-key-link"
                    title={project.projectKey}
                    onClick={() => onOpenProject(project.projectKey)}
                  >
                    {label}
                  </button>
                ) : (
                  <code className="mono chip-key" title={project.projectKey}>
                    {label}
                  </code>
                )}
              </span>
            );
          })
        )}
      </p>

      {statusControl ?? null}

      {isBlocked(detail) ? (
        <div className="detail-blocked-banner" role="status">
          <strong>{pick('Blocked Reason', '阻塞原因')}</strong>
          <div className="detail-blocked-body">
            {detail.blockedReason && detail.blockedReason.trim().length > 0 ? (
              <DetailText text={detail.blockedReason} />
            ) : (
              <span className="detail-field-empty">
                {pick('Not specified', '未填写（阻塞项必须写明原因）')}
              </span>
            )}
          </div>
        </div>
      ) : null}

      <ItemPlainOverview
        kind={detail.kind}
        brief={detail.plainBrief}
        fallbackTitle={detail.title}
        fallbackDescription={detail.description}
        fallbackProgress={detail.latestProgress}
        refreshing={briefRefreshing}
        onRefresh={onRefreshBrief}
        onNotice={onNotice}
      />

      {reproductionSteps || detail.acceptance?.trim() ? (
        <dl className="detail-fields detail-reference-fields">
          {reproductionSteps ? (
            <div className="detail-field detail-field-reproduction">
              <dt>{pick('Reproduction Steps', '复现路径')}</dt>
              <dd>
                <DetailText text={reproductionSteps} />
              </dd>
            </div>
          ) : null}
          {detail.acceptance?.trim() ? (
            <div className="detail-field" id="item-detail-acceptance">
              <dt>{pick('Acceptance Criteria', '完成标准')}</dt>
              <dd>
                <ExpandableDetailText
                  text={detail.acceptance}
                  label={pick('Acceptance Criteria', '完成标准')}
                />
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      <section
        className="detail-progress-section"
        aria-label={pick('Latest progress & next step', '当前进展与下一步')}
      >
        <div className="detail-glance">
          {progressText ? (
            <dl
              className="glance-card glance-progress"
              id="item-detail-progress"
              aria-label={pick('Latest Progress', '最新进展')}
            >
              <div className="glance-head">
                <dt>{pick('Latest Progress', '最新进展')}</dt>
              </div>
              <dd className="glance-body">
                <ExpandableDetailText text={progressText} label={pick('Progress', '进展')} />
              </dd>
            </dl>
          ) : null}
          {nextStepText ? (
            <dl
              className="glance-card glance-next"
              id="item-detail-next"
              aria-label={pick('Next Step', '下一步')}
            >
              <div className="glance-head">
                <dt>{pick('Next Step', '下一步')}</dt>
              </div>
              <dd className="glance-body">
                <ExpandableDetailText text={nextStepText} label={pick('Next Step', '下一步')} />
              </dd>
            </dl>
          ) : (
            <p className="detail-next-missing">{pick('Next step pending', '下一步待明确')}</p>
          )}
        </div>
      </section>

      <ItemExternalOrigins
        threads={detail.externalOrigins}
        onOpenInbox={onOpenInbox}
        onNotice={onNotice}
      />

      {hasDescription || onEditDescription ? (
        <details
          id="item-detail-description"
          className={
            hasDescription
              ? 'detail-disclosure detail-raw-description'
              : 'detail-disclosure detail-raw-description detail-description-empty'
          }
          open={descriptionEditing || Boolean(onEditDescription && !hasDescription)}
          aria-label={descriptionFieldLabel(detail.kind)}
          data-testid="detail-description"
        >
          <summary className="detail-raw-summary">
            <span>
              {pick('Raw ', '原始')}
              {descriptionFieldLabel(detail.kind)}
            </span>
            {onEditDescription ? (
              <button
                type="button"
                className="btn btn-quiet"
                aria-expanded={descriptionEditing ? 'true' : 'false'}
                onClick={(e) => {
                  e.preventDefault();
                  onEditDescription();
                }}
              >
                {hasDescription
                  ? pick('Edit Description', '修改说明')
                  : pick('Add Description', '补说明')}
              </button>
            ) : null}
          </summary>
          <div className="detail-raw-body">
            {hasDescription ? (
              <ExpandableDetailText text={description} label={pick('Description', '说明')} />
            ) : (
              <p className="detail-description-hint">
                {pick('Description pending', '说明待补充')}
              </p>
            )}
          </div>
        </details>
      ) : null}

      {detail.impact?.trim() || detail.testFocus?.trim() ? (
        <details className="detail-disclosure detail-test-notes">
          <summary>{pick('Impact & Test Focus', '影响与测试说明')}</summary>
          <dl className="detail-fields">
            {detail.impact?.trim() ? (
              <div className="detail-field" id="item-detail-impact">
                <dt>{pick('Impact Scope', '影响范围')}</dt>
                <dd>
                  <DetailText text={detail.impact} />
                </dd>
              </div>
            ) : null}
            {detail.testFocus?.trim() ? (
              <div className="detail-field" id="item-detail-test-focus">
                <dt>{pick('Test Focus', '测试重点')}</dt>
                <dd>
                  <DetailText text={detail.testFocus} />
                </dd>
              </div>
            ) : null}
          </dl>
        </details>
      ) : null}

      {verificationChecks.length > 0 ? (
        <details
          id="item-detail-verification"
          className="detail-verification detail-disclosure"
          aria-label={t('verification.title')}
        >
          <summary>
            <span>
              {t('verification.title')} ({verificationChecks.length})
            </span>
            <span className="detail-verification-counts">
              <span className="verification-passed">
                {t('verification.passed')} {verificationCounts.passed}
              </span>{' '}
              ·{' '}
              <span className="verification-failed">
                {t('verification.failed')} {verificationCounts.failed}
              </span>{' '}
              ·{' '}
              <span className="verification-not_tested">
                {t('verification.notTested')} {verificationCounts.notTested}
              </span>
              {staleCount ? (
                <strong className="verification-stale">
                  {' '}
                  · {staleCount} {t('verification.stale')}
                </strong>
              ) : null}
              {unknownCount ? (
                <span>
                  {' '}
                  · {unknownCount} {pick('scope unverified', '项适用范围待核对')}
                </span>
              ) : null}
            </span>
          </summary>
          <p className="muted verification-scope-note">
            {pick(
              'Verification checks are pinned to workspace codeFingerprint. Any source/dirty-tree drift automatically invalidates passed checks to stale.',
              '验证记录与工作区 codeFingerprint 绑定；一旦源码或未提交补丁发生变化，旧通过记录会自动失效为需重验。',
            )}
          </p>
          <div className="verification-table-wrap">
            <table className="verification-table">
              <thead>
                <tr>
                  <th>{pick('Check', '检查项')}</th>
                  {showEnvironment ? <th>{pick('Env', '环境')}</th> : null}
                  {showRound ? <th>{pick('Round', '轮次')}</th> : null}
                  <th>{pick('Result', '结果')}</th>
                  <th>{pick('Evidence', '证据')}</th>
                  <th>{pick('Date', '日期')}</th>
                </tr>
              </thead>
              <tbody>
                {verificationChecks.map((check) => (
                  <tr key={check.id}>
                    <td>
                      {check.checkName}
                      <span
                        className="badge badge-runtime-verify"
                        title={
                          check.codeFingerprint
                            ? `codeFingerprint: ${check.codeFingerprint}`
                            : check.actor
                        }
                      >
                        {attestationBadgeLabel(check.attestationTier, t)}
                      </span>
                      {check.applicability === 'stale' || check.result === 'stale' ? (
                        <span
                          className="badge badge-warn"
                          title={
                            check.invalidatedReason ||
                            pick('Code fingerprint or acceptance changed', '代码指纹或验收条件已变化')
                          }
                        >
                          {t('verification.stale')}
                        </span>
                      ) : check.applicability !== 'current' ? (
                        <span className="badge">{pick('Check scope', '适用范围待核对')}</span>
                      ) : null}
                    </td>
                    {showEnvironment ? <td>{check.environment?.trim() || '—'}</td> : null}
                    {showRound ? <td>{check.round?.trim() || '—'}</td> : null}
                    <td>
                      <span className={`verification-result verification-${check.result}`}>
                        {check.result === 'passed'
                          ? t('verification.passed')
                          : check.result === 'failed'
                            ? t('verification.failed')
                            : check.result === 'stale'
                              ? t('verification.stale')
                              : t('verification.notTested')}
                      </span>
                    </td>
                    <td>
                      {check.evidence?.trim() || (
                        <span className="detail-field-empty">
                          {pick('No evidence text', '未记录证据')}
                        </span>
                      )}
                    </td>
                    <td>{check.checkedAt?.slice(0, 10) ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </header>
  );
}
