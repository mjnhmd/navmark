import type {
  BugOriginKind,
  Item,
  ItemRelation,
  UniverseAttribution,
} from './api';

export type BugSourceKind = BugOriginKind | 'unknown';
export type BugSourceFilter = 'all' | BugSourceKind;

export interface AffectedRequirement {
  itemId: string;
  title: string;
  blocking: boolean;
}

export interface AttributionSummary {
  total: number;
  candidate: number;
  supported: number;
  confirmed: number;
  requirementIds: string[];
}

export interface BoardItemOrganization {
  affectedRequirements: AffectedRequirement[];
  blockingBugs: AffectedRequirement[];
  attribution: AttributionSummary | null;
  bugOrigin: BugOriginKind | null;
  bugSource: BugSourceKind;
}

export interface BoardOrganization {
  items: Record<string, BoardItemOrganization>;
  relations: ItemRelation[];
}

export interface BoardOrganizationSource {
  items: Item[];
  attributions: UniverseAttribution[];
  itemRelations: ItemRelation[];
}

/**
 * 看板只使用服务端已经附在事项上的显式组织字段。
 *
 * Bug 来源来自 bug_origin；旧批次和轮次不再参与展示或筛选。
 * 共用分支或同一项目不会被推断成任何关系。
 */
export function buildBoardOrganization(source: BoardOrganizationSource): BoardOrganization {
  const itemById = new Map(source.items.map((item) => [item.id, item]));
  const items: Record<string, BoardItemOrganization> = {};

  for (const item of source.items) {
    const blockingIds = new Set(item.blockingItemIds ?? []);
    const affectedRequirements = (item.affectedItemIds ?? []).map((id) => ({
      itemId: id,
      title: itemById.get(id)?.title ?? id,
      blocking: blockingIds.has(id),
    }));
    const blockingBugs = (item.blockedByItemIds ?? []).map((id) => ({
      itemId: id,
      title: itemById.get(id)?.title ?? id,
      blocking: true,
    }));
    const bugOrigin = item.kind === 'bug' ? item.bugOriginKind ?? null : null;
    const bugSource: BugSourceKind = bugOrigin ?? 'unknown';
    items[item.id] = {
      affectedRequirements,
      blockingBugs,
      attribution: null,
      bugOrigin,
      bugSource,
    };
  }

  for (const attribution of source.attributions) {
    const info = items[attribution.bugItemId];
    if (!info) continue;
    const summary = info.attribution ?? {
      total: 0,
      candidate: 0,
      supported: 0,
      confirmed: 0,
      requirementIds: [],
    };
    summary.total += 1;
    summary[attribution.level] += 1;
    if (attribution.candidateItemId && !summary.requirementIds.includes(attribution.candidateItemId)) {
      summary.requirementIds.push(attribution.candidateItemId);
    }
    info.attribution = summary;
  }

  return {
    items,
    relations: source.itemRelations,
  };
}

export function matchesBugSource(
  item: Item,
  source: BugSourceFilter,
  organization: BoardItemOrganization | undefined,
): boolean {
  if (source === 'all') return true;
  if (item.kind !== 'bug') return false;
  if (source === 'unknown') return !organization?.bugOrigin;
  return organization?.bugOrigin === source;
}
