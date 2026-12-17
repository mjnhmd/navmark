import { ITEM_STATUS_LABELS } from './types.js';

const FIELD_LABELS: Record<string, string> = {
  title: 'Title',
  description: 'Description',
  status: 'Status',
  priority: 'Priority',
  acceptance: 'Acceptance',
  latestProgress: 'Latest Progress',
  nextStep: 'Next Step',
  blockedReason: 'Blocked Reason',
  impact: 'Impact Scope',
  testFocus: 'Test Focus',
  reproductionSteps: 'Reproduction Steps',
  trackerType: 'Tracker Type',
  trackerKey: 'Tracker Key',
  trackerUrl: 'Tracker URL',
  'project.add': 'Link Project',
  'project.remove': 'Unlink Project',
  'branch.add': 'Link Branch',
  'branch.remove': 'Unlink Branch',
  'commit.add': 'Link Commit',
  'evidence.add': 'Add Evidence',
  'evidence.remove': 'Remove Evidence',
  'verification.set': 'Record Verification',
  'verification.remove': 'Remove Verification',
  'history.add': 'Link Session History',
  'history.update': 'Update Session History',
  'history.remove': 'Unlink Session History',
  'attribution.save': 'Save Attribution',
  'attribution.remove': 'Remove Attribution',
  'rootCause.save': 'Save Root Cause',
  'rootCause.remove': 'Remove Root Cause',
  'delivery.set': 'Update Delivery Checklist',
  'activity.evidence': 'Attach Activity Evidence',
};

export function revisionFieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field;
}

const ACTOR_LABELS: Record<string, string> = {
  human: 'Human',
  ai: 'AI',
  cli: 'CLI',
  scanner: 'Scanner',
  hook: 'Hook',
  mcp: 'MCP',
  plugin: 'Plugin',
};

export function revisionActorLabel(actor: string): string {
  return ACTOR_LABELS[actor] ?? actor;
}

export interface RevisionText {
  detail: string;
  raw: string | null;
}

function parseObject(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function strOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function shortProject(key: unknown): string {
  const full = strOr(key, '');
  if (!full) return 'unknown';
  const parts = full.split('/').filter((part) => part.length > 0);
  return parts.length >= 2 ? (parts[parts.length - 1] as string) : full;
}

function shortSha(sha: unknown): string {
  return typeof sha === 'string' && sha.length > 0 ? sha.slice(0, 8) : 'unknown';
}

function statusOrRaw(value: string | null): string {
  if (!value) return '(empty)';
  return (ITEM_STATUS_LABELS as Record<string, string>)[value] ?? value;
}

export function revisionText(entry: {
  field: string;
  oldValue: string | null;
  newValue: string | null;
}): RevisionText {
  const next = parseObject(entry.newValue);
  const oldPlain = entry.oldValue && parseObject(entry.oldValue) === null ? entry.oldValue : null;
  const withRaw = (detail: string): RevisionText => ({
    detail,
    raw: entry.newValue ? entry.newValue : null,
  });

  switch (entry.field) {
    case 'commit.add':
      return withRaw(`Commit ${shortSha(next?.commitSha)} -> ${shortProject(next?.projectKey)}`);
    case 'branch.add':
      return withRaw(`Branch ${strOr(next?.branchName, 'unknown')} -> ${shortProject(next?.projectKey)}`);
    case 'branch.remove':
      return withRaw(`Branch ${oldPlain ?? strOr(next?.branchName, 'unknown')}`);
    case 'project.add':
      return withRaw(`Project ${shortProject(next?.projectKey)}`);
    case 'project.remove':
      return withRaw(`Project ${oldPlain ? shortProject(oldPlain) : shortProject(next?.projectKey)}`);
    case 'verification.set':
      return withRaw(`${strOr(next?.checkName, 'check')}: ${strOr(next?.result, 'unknown')}`);
    case 'status':
      return { detail: `${statusOrRaw(entry.oldValue)} -> ${statusOrRaw(entry.newValue)}`, raw: null };
    default: {
      const oldText = entry.oldValue ?? '(empty)';
      const newText = entry.newValue ?? '(empty)';
      if (newText.length > 80) {
        return {
          detail: `${oldText.length > 20 ? '…' : oldText} -> ${newText.slice(0, 80)}…`,
          raw: newText,
        };
      }
      return { detail: `${oldText} -> ${newText}`, raw: null };
    }
  }
}
