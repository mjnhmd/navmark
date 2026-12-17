/**
 * Bilingual status, kind, evidence, and rule labels (`web/src/labels.ts`).
 */

import type { ItemKind, ItemStatus } from '../../src/shared/types';
import { getCurrentLocale, tGlobal } from './i18n';

export const BOARD_STATUSES: ItemStatus[] = [
  'developing',
  'pending_test',
  'testing',
  'pending_release',
];

export const MOVE_TARGETS: ItemStatus[] = [...BOARD_STATUSES, 'released'];

export const FILTER_STATUSES: ItemStatus[] = [
  'developing',
  'pending_test',
  'testing',
  'pending_release',
  'released',
];

export const ACTIVE_STATUSES: ItemStatus[] = ['developing', 'testing'];

export function statusLabel(status: ItemStatus | string): string {
  switch (status) {
    case 'developing':
      return tGlobal('status.developing');
    case 'pending_test':
      return tGlobal('status.pending_test');
    case 'testing':
      return tGlobal('status.testing');
    case 'pending_release':
      return tGlobal('status.pending_release');
    case 'released':
      return tGlobal('status.released');
    default:
      return status;
  }
}

export function isBlocked(item: { blockedReason?: string | null }): boolean {
  return (item.blockedReason ?? '').trim().length > 0;
}

export function kindLabel(kind: ItemKind): string {
  return kind === 'bug' ? tGlobal('kind.bug') : tGlobal('kind.requirement');
}

export function searchTypeLabel(type: string): string {
  switch (type) {
    case 'item':
      return tGlobal('searchType.item');
    case 'source':
      return tGlobal('searchType.source');
    case 'project':
      return tGlobal('searchType.project');
    default:
      return type;
  }
}

export const SEARCH_TYPE_LABELS: Record<string, string> = new Proxy(
  {},
  {
    get(_target, prop) {
      return typeof prop === 'string' ? searchTypeLabel(prop) : '';
    },
  },
);

export const STATUS_LABELS: Record<ItemStatus, string> = new Proxy(
  {} as Record<ItemStatus, string>,
  {
    get(_target, prop) {
      return typeof prop === 'string' ? statusLabel(prop) : '';
    },
  },
);

export const KIND_LABELS: Record<ItemKind, string> = new Proxy(
  {} as Record<ItemKind, string>,
  {
    get(_target, prop) {
      return prop === 'bug' || prop === 'requirement' ? kindLabel(prop) : String(prop);
    },
  },
);

export function evidenceLabel(level: string): string {
  switch (level) {
    case 'confirmed':
      return tGlobal('evidence.confirmed');
    case 'supported':
      return tGlobal('evidence.supported');
    case 'candidate':
    case 'draft':
    default:
      return tGlobal('evidence.candidate');
  }
}

export function ruleStatusLabel(status: string): string {
  switch (status) {
    case 'candidate':
      return tGlobal('ruleStatus.candidate');
    case 'active':
      return tGlobal('ruleStatus.active');
    case 'retired':
      return tGlobal('ruleStatus.retired');
    case 'superseded':
      return tGlobal('ruleStatus.superseded');
    default:
      return getCurrentLocale() === 'zh-CN' ? status : status;
  }
}
