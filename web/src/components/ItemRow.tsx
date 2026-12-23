import type { Ref } from 'react';

import type { Item } from '../api';
import { formatTime, shortProjectKey } from '../format';
import { useI18n } from '../i18n';
import { isBlocked, kindLabel, statusLabel } from '../labels';
import { BlockedBadge, StatusBadge } from './StatusBadge';

export interface ItemRowProps {
  item: Item;
  /**
   * 该事项关联的项目键；列表里用等宽字体显示，便于识别仓库。
   * null 表示「这项信息当前拿不到」（例如列表接口不带 projects），此时不显示，
   * 不要用「未关联项目」冒充事实；空数组才是真的没有关联项目。
   */
  projectKeys?: string[] | null;
  /** 是否是当前打开的事项（用于 aria-current 与视觉高亮）。 */
  active?: boolean;
  onOpen?: (id: string) => void;
  /** 阻塞但缺下一步时提供的快速补充入口（不自动编造下一步）。 */
  onQuickNextStep?: (id: string) => void;
  buttonRef?: Ref<HTMLButtonElement>;
}

/**
 * 事项列表行：纯展示 + 回调，不发请求，便于 SSR 快照测试。
 */
export function ItemRow({ item, projectKeys = null, active = false, onOpen, onQuickNextStep, buttonRef }: ItemRowProps) {
  const { pick } = useI18n();
  // 阻塞是正交标记：blockedReason 非空即为阻塞，与 status 无关联。
  const blocked = isBlocked(item);
  // 无障碍名字里带上完整项目键：行内为了省地方显示的是 repo 段。
  const projectLabel =
    projectKeys === null
      ? ''
      : pick(
          `, projects: ${projectKeys.length > 0 ? projectKeys.join(', ') : 'No linked projects'}`,
          `，项目 ${projectKeys.length > 0 ? projectKeys.join('、') : '未关联项目'}`,
        );
  return (
    <li className={`row${active ? ' row-active' : ''}`} data-status={item.status} data-item-id={item.id}>
      <button
        type="button"
        className="row-main"
        ref={buttonRef}
        aria-current={active ? 'true' : undefined}
        aria-label={pick(
          `${kindLabel(item.kind)} ${item.id}: ${item.title}, status ${statusLabel(item.status)}${projectLabel}`,
          `${kindLabel(item.kind)} ${item.id}：${item.title}，状态 ${statusLabel(item.status)}${projectLabel}`,
        )}
        onClick={() => onOpen?.(item.id)}
      >
        <span className="row-line">
          <StatusBadge status={item.status} />
          <BlockedBadge item={item} />
          <span className="row-kind">{kindLabel(item.kind)}</span>
          <code className="mono row-id">{item.id}</code>
          <span className="row-title">{item.title}</span>
        </span>
        <span className="row-line row-meta">
          {projectKeys === null ? null : projectKeys.length > 0 ? (
            <span className="row-projects">
              {projectKeys.map((key, index) => (
                <span className="row-project" key={key}>
                  {index > 0 ? (
                    <span className="row-project-sep" aria-hidden="true">
                      ·
                    </span>
                  ) : null}
                  <code className="mono chip-key" title={key}>
                    {shortProjectKey(key)}
                  </code>
                </span>
              ))}
            </span>
          ) : (
            <span className="muted">{pick('No linked projects', '未关联项目')}</span>
          )}
          <span className="muted">{pick(`Updated ${formatTime(item.updatedAt)}`, `更新于 ${formatTime(item.updatedAt)}`)}</span>
        </span>
      </button>

      {blocked ? (
        <div className="row-blocked">
          <dl className="row-blocked-grid">
            <div>
              <dt>{pick('Blocked reason', '阻塞原因')}</dt>
              <dd>
                {item.blockedReason && item.blockedReason.trim().length > 0
                  ? item.blockedReason
                  : pick('Not filled (required to move forward)', '未填写（需要补上才能推进）')}
              </dd>
            </div>
            <div>
              <dt>{pick('Next step', '下一步')}</dt>
              <dd>{item.nextStep && item.nextStep.length > 0 ? item.nextStep : pick('Not filled', '未填写')}</dd>
            </div>
          </dl>
          {(!item.nextStep || item.nextStep.length === 0) && onQuickNextStep ? (
            <button type="button" className="btn btn-quiet" onClick={() => onQuickNextStep(item.id)}>
              {pick('Add next step', '补充下一步')}
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
