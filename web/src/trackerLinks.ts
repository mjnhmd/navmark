/**
 * Vendor-neutral external issue tracker key extraction & URL resolution (`web/src/trackerLinks.ts`).
 *
 * Works with GitHub Issues (`owner/repo#123` or `#123` against GitHub repoUrl), Linear/Jira-style
 * uppercase ticket keys (`PROJ-1234`) when `trackerBaseUrl` or `trackerUrl` is provided by a plugin
 * or item field — zero hardcoded enterprise domains.
 */

import type { ExternalTrackerLink } from '../../src/shared/types';

export interface ResolvedTrackerChip {
  key: string;
  url: string | null;
  trackerId?: string | null;
  label?: string;
}

const TICKET_KEY_RE = /\b([A-Z][A-Z0-9_]{1,15}-\d{1,7})\b/g;
const GITHUB_FULL_ISSUE_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,7})\b/g;
const GITHUB_SHORT_ISSUE_RE = /(?:^|[\s(])#(\d{1,7})\b/g;

export function normalizeTrackerBaseUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function buildTrackerTicketUrl(
  key: string,
  options: {
    explicitUrl?: string | null;
    trackerBaseUrl?: string | null;
    repoUrl?: string | null;
  } = {},
): string | null {
  const cleanKey = key.trim();
  if (!cleanKey) return null;

  if (options.explicitUrl) {
    try {
      const u = new URL(options.explicitUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
    } catch {
      // ignore invalid URL
    }
  }

  const ghMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(cleanKey);
  if (ghMatch) {
    return `https://github.com/${ghMatch[1]}/issues/${ghMatch[2]}`;
  }

  const shortMatch = /^#(\d+)$/.exec(cleanKey);
  if (shortMatch && options.repoUrl) {
    const base = normalizeTrackerBaseUrl(options.repoUrl);
    if (base && (base.includes('github.com') || base.includes('gitlab'))) {
      const seg = base.includes('gitlab') ? '-/issues' : 'issues';
      return `${base}/${seg}/${shortMatch[1]}`;
    }
  }

  const base = normalizeTrackerBaseUrl(options.trackerBaseUrl);
  if (base && /^[A-Z][A-Z0-9_]{1,15}-\d{1,7}$/i.test(cleanKey)) {
    return `${base}/browse/${encodeURIComponent(cleanKey.toUpperCase())}`;
  }

  return null;
}

export function extractTrackerKeys(
  ...sources: Array<string | null | undefined>
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const src of sources) {
    if (!src) continue;
    for (const m of src.matchAll(GITHUB_FULL_ISSUE_RE)) {
      const k = `${m[1]}#${m[2]}`;
      if (!seen.has(k.toLowerCase())) {
        seen.add(k.toLowerCase());
        out.push(k);
      }
    }
    for (const m of src.matchAll(TICKET_KEY_RE)) {
      const k = (m[1] ?? '').toUpperCase();
      if (k && !k.startsWith('REQ-') && !k.startsWith('BUG-') && !seen.has(k.toLowerCase())) {
        seen.add(k.toLowerCase());
        out.push(k);
      }
    }
    for (const m of src.matchAll(GITHUB_SHORT_ISSUE_RE)) {
      const k = `#${m[1]}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(k);
      }
    }
  }

  return out;
}

export function resolveItemTrackerChips(input: {
  trackerType?: string | null;
  trackerKey?: string | null;
  trackerUrl?: string | null;
  trackerBaseUrl?: string | null;
  trackerLinks?: ExternalTrackerLink[];
  repoUrl?: string | null;
  title?: string | null;
  description?: string | null;
  texts?: Array<string | null | undefined>;
}): ResolvedTrackerChip[] {
  if (input.trackerLinks && input.trackerLinks.length > 0) {
    return input.trackerLinks.map((l) => ({
      key: l.key,
      trackerId: l.trackerId,
      url:
        l.url ??
        buildTrackerTicketUrl(l.key, {
          trackerBaseUrl: input.trackerBaseUrl,
          repoUrl: input.repoUrl,
        }),
    }));
  }

  const keys = extractTrackerKeys(
    input.trackerKey,
    input.title,
    input.description,
    ...(input.texts ?? []),
  );
  if (keys.length === 0 && input.trackerKey?.trim()) {
    keys.push(input.trackerKey.trim());
  }

  return keys.map((k, idx) => ({
    key: k,
    trackerId: input.trackerType ?? null,
    url: buildTrackerTicketUrl(k, {
      explicitUrl: idx === 0 ? input.trackerUrl : null,
      trackerBaseUrl: input.trackerBaseUrl,
      repoUrl: input.repoUrl,
    }),
  }));
}
