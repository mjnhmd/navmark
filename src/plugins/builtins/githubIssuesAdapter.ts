/**
 * Built-in OSS GitHub Issues & Pull Requests Adapter (`IssueTrackerAdapter` + `InboxSourceAdapter`).
 *
 * Works zero-config for key extraction, link resolution, and GitHub `issues` / `issue_comment`
 * webhooks (`x-hub-signature-256` verified when secret is configured), plus optional REST API
 * polling/fetching when `GITHUB_TOKEN` or `NAVMARK_GITHUB_TOKEN` is set.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import type { Db } from '../../db/index.js';
import { ValidationError } from '../../domain/errors.js';
import type {
  ExternalIssueSnapshot,
  InboxSourceAdapter,
  IssueTrackerAdapter,
  NormalizedInboxBatch,
  NormalizedInboxEventInput,
  PluginContext,
} from '../../shared/pluginSdk.js';
import { redactText } from '../../shared/redactor.js';
import type { ExternalOriginThread, ExternalTrackerLink, InboxEventKind } from '../../shared/types.js';

const GITHUB_URL_RE =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)/gi;
const QUALIFIED_ISSUE_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g;
const GH_PREFIX_KEY_RE = /\bGH-(\d+)\b/gi;

function verifyGitHubSignature(
  secret: string,
  rawBody: string,
  headerValue: string | undefined,
): boolean {
  if (!headerValue?.startsWith('sha256=')) return false;
  const provided = headerValue.slice('sha256='.length).trim();
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  if (provided.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

function classifyGitHubLabels(labels: unknown): InboxEventKind {
  if (!Array.isArray(labels)) return 'bug';
  const names = labels
    .map((l) =>
      typeof l === 'string'
        ? l.toLowerCase()
        : l && typeof l === 'object' && typeof (l as { name?: unknown }).name === 'string'
          ? String((l as { name: string }).name).toLowerCase()
          : '',
    )
    .filter(Boolean);
  if (names.some((n) => n.includes('feature') || n.includes('enhancement'))) return 'requirement';
  if (names.some((n) => n.includes('question') || n.includes('discussion'))) return 'question';
  return 'bug';
}

export function extractGitHubIssueKeys(texts: readonly string[]): string[] {
  const found = new Set<string>();
  for (const raw of texts) {
    if (!raw) continue;
    for (const m of raw.matchAll(GITHUB_URL_RE)) {
      if (m[1] && m[3]) found.add(`${m[1]}#${m[3]}`);
    }
    for (const m of raw.matchAll(QUALIFIED_ISSUE_RE)) {
      if (m[1] && m[2]) found.add(`${m[1]}#${m[2]}`);
    }
    for (const m of raw.matchAll(GH_PREFIX_KEY_RE)) {
      if (m[1]) found.add(`GH-${m[1]}`);
    }
  }
  return [...found];
}

function parseQualifiedKey(
  key: string,
  defaultRepo?: string | null,
): { ownerRepo: string; number: number } | null {
  const trimmed = key.trim();
  const q = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(trimmed);
  if (q?.[1] && q[2]) {
    return { ownerRepo: q[1], number: Number(q[2]) };
  }
  const gh = /^(?:GH-|#)(\d+)$/i.exec(trimmed);
  if (gh?.[1] && defaultRepo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(defaultRepo)) {
    return { ownerRepo: defaultRepo, number: Number(gh[1]) };
  }
  return null;
}

export function createGitHubIssueTracker(
  options: { defaultRepo?: string | null; fetchImpl?: typeof fetch } = {},
): IssueTrackerAdapter {
  const fetchFn = options.fetchImpl ?? fetch;

  return {
    id: 'github',
    label: { en: 'GitHub Issues', 'zh-CN': 'GitHub Issues' },

    extractKeys(texts) {
      return extractGitHubIssueKeys(texts);
    },

    resolveLinks(item): ExternalTrackerLink[] {
      const links = new Map<string, ExternalTrackerLink>();
      if (item.trackerUrl && /^https?:\/\/github\.com\//i.test(item.trackerUrl)) {
        const cleanUrl = redactText(item.trackerUrl);
        links.set(cleanUrl, {
          trackerId: 'github',
          key: item.trackerKey ?? 'GitHub',
          label: item.trackerKey ?? 'GitHub',
          url: cleanUrl,
        });
      }

      if (item.trackerKey) {
        const parsed = parseQualifiedKey(item.trackerKey, options.defaultRepo);
        if (parsed) {
          const url = `https://github.com/${parsed.ownerRepo}/issues/${parsed.number}`;
          links.set(url, {
            trackerId: 'github',
            key: `${parsed.ownerRepo}#${parsed.number}`,
            label: `${parsed.ownerRepo}#${parsed.number}`,
            url,
          });
        }
      }

      for (const m of (item.description ?? '').matchAll(GITHUB_URL_RE)) {
        const ownerRepo = m[1];
        const kind = m[2];
        const num = m[3];
        if (!ownerRepo || !kind || !num) continue;
        const url = `https://github.com/${ownerRepo}/${kind}/${num}`;
        const key = `${ownerRepo}#${num}`;
        if (!links.has(url)) {
          links.set(url, { trackerId: 'github', key, label: key, url });
        }
      }

      return [...links.values()];
    },

    resolveBaseUrl() {
      return options.defaultRepo ? `https://github.com/${options.defaultRepo}/issues` : 'https://github.com';
    },

    async fetchIssue(ctx: PluginContext, key: string): Promise<ExternalIssueSnapshot | null> {
      const configuredDefaultRepo =
        options.defaultRepo ?? ctx.kv.get<string>('default_repo') ?? null;
      const parsed = parseQualifiedKey(key, configuredDefaultRepo);
      if (!parsed) return null;

      const token =
        process.env.NAVMARK_GITHUB_TOKEN?.trim() ||
        process.env.GITHUB_TOKEN?.trim() ||
        '';
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'navmark-oss',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };

      const res = await fetchFn(
        `https://api.github.com/repos/${parsed.ownerRepo}/issues/${parsed.number}`,
        {
          headers,
          signal: ctx.abortSignal ?? AbortSignal.timeout(8_000),
        },
      );
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new ValidationError(`GitHub API returned HTTP ${res.status} for ${key}`);
      }
      const data = (await res.json()) as Record<string, unknown>;
      const state = typeof data.state === 'string' ? data.state : 'open';
      const userObj =
        data.user && typeof data.user === 'object' ? (data.user as Record<string, unknown>) : null;
      const assigneeObj =
        data.assignee && typeof data.assignee === 'object'
          ? (data.assignee as Record<string, unknown>)
          : null;

      return {
        trackerId: 'github',
        key: `${parsed.ownerRepo}#${parsed.number}`,
        url:
          typeof data.html_url === 'string'
            ? data.html_url
            : `https://github.com/${parsed.ownerRepo}/issues/${parsed.number}`,
        title: redactText(String(data.title ?? '')),
        status: state,
        isClosed: state === 'closed',
        reporter: typeof userObj?.login === 'string' ? userObj.login : null,
        assignee: typeof assigneeObj?.login === 'string' ? assigneeObj.login : null,
        description: typeof data.body === 'string' ? redactText(data.body) : '',
      };
    },
  };
}

export function createGitHubIssuesInbox(
  options: { db?: Db; repos?: readonly string[]; fetchImpl?: typeof fetch } = {},
): InboxSourceAdapter {
  const fetchFn = options.fetchImpl ?? fetch;

  return {
    id: 'github-issues',
    label: { en: 'GitHub Issues', 'zh-CN': 'GitHub Issues' },

    async handleWebhook(
      ctx: PluginContext,
      req: { headers: Record<string, string | undefined>; rawBody: string },
    ): Promise<NormalizedInboxBatch> {
      const lowerHeaders = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
      );
      const secret =
        process.env.NAVMARK_GITHUB_WEBHOOK_SECRET?.trim() ||
        ctx.kv.get<string>('webhook_secret')?.trim() ||
        '';
      if (secret) {
        const sig = lowerHeaders['x-hub-signature-256'];
        if (!verifyGitHubSignature(secret, req.rawBody, sig)) {
          throw new ValidationError('GitHub webhook signature verification failed');
        }
      }

      const ghEvent = lowerHeaders['x-github-event'] ?? 'issues';
      if (ghEvent === 'ping') {
        return { events: [] };
      }

      let payload: Record<string, unknown>;
      try {
        const parsed = JSON.parse(req.rawBody) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new ValidationError('GitHub webhook payload must be a JSON object');
        }
        payload = parsed as Record<string, unknown>;
      } catch (err) {
        if (err instanceof ValidationError) throw err;
        throw new ValidationError('GitHub webhook payload is not valid JSON');
      }

      const action = typeof payload.action === 'string' ? payload.action : '';
      const issue =
        payload.issue && typeof payload.issue === 'object'
          ? (payload.issue as Record<string, unknown>)
          : null;
      const repo =
        payload.repository && typeof payload.repository === 'object'
          ? (payload.repository as Record<string, unknown>)
          : null;
      if (!issue || typeof issue.number !== 'number') {
        return { events: [] };
      }
      if (action === 'closed' || action === 'deleted') {
        return { events: [] };
      }

      const fullName =
        typeof repo?.full_name === 'string' && repo.full_name.trim()
          ? repo.full_name.trim()
          : 'github/unknown';
      const issueNumber = Math.trunc(issue.number);
      const trackerKey = `${fullName}#${issueNumber}`;
      const htmlUrl =
        typeof issue.html_url === 'string'
          ? issue.html_url
          : `https://github.com/${fullName}/issues/${issueNumber}`;
      const title = redactText(String(issue.title ?? `Issue #${issueNumber}`)).slice(0, 300);
      const body = redactText(String(issue.body ?? '')).slice(0, 8000);
      const userObj =
        issue.user && typeof issue.user === 'object'
          ? (issue.user as Record<string, unknown>)
          : null;
      const sender = typeof userObj?.login === 'string' ? userObj.login : 'github';
      const updatedMs =
        typeof issue.updated_at === 'string' && Number.isFinite(Date.parse(issue.updated_at))
          ? Date.parse(issue.updated_at)
          : Date.now();
      const createdMs =
        typeof issue.created_at === 'string' && Number.isFinite(Date.parse(issue.created_at))
          ? Date.parse(issue.created_at)
          : updatedMs;

      const comment =
        payload.comment && typeof payload.comment === 'object'
          ? (payload.comment as Record<string, unknown>)
          : null;
      const commentBody = comment && typeof comment.body === 'string' ? redactText(comment.body).slice(0, 4000) : '';

      const fingerprint = createHash('sha256')
        .update(JSON.stringify({ trackerKey, title, body, commentBody, action }))
        .digest('hex')
        .slice(0, 24);

      const ev: NormalizedInboxEventInput = {
        externalEventId: trackerKey,
        channelId: fullName,
        channelType: 'issue',
        channelName: fullName,
        sender,
        title,
        kind: classifyGitHubLabels(issue.labels),
        trackerKey,
        trackerUrl: htmlUrl,
        firstTsMs: createdMs,
        lastTsMs: updatedMs,
        messageCount: commentBody ? 2 : 1,
        inputFingerprint: fingerprint,
        payload: {
          description: body,
          ...(commentBody ? { latestComment: commentBody } : {}),
          htmlUrl,
          sender,
        },
      };

      return { events: [ev] };
    },

    async pollEvents(ctx: PluginContext): Promise<NormalizedInboxBatch> {
      const configuredRepos =
        options.repos ??
        ctx.kv.get<string[]>('poll_repos') ??
        (process.env.NAVMARK_GITHUB_REPOS
          ? process.env.NAVMARK_GITHUB_REPOS.split(',').map((s) => s.trim()).filter(Boolean)
          : []);
      if (configuredRepos.length === 0) {
        return { events: [] };
      }

      const token =
        process.env.NAVMARK_GITHUB_TOKEN?.trim() ||
        process.env.GITHUB_TOKEN?.trim() ||
        '';
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'navmark-oss',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };

      const events: NormalizedInboxEventInput[] = [];
      const cursors: Record<string, string> = {};
      const warnings: string[] = [];

      for (const ownerRepo of configuredRepos.slice(0, 10)) {
        const sinceCursor = ctx.inbox.getCursor('github-issues', `since:${ownerRepo}`);
        const url = new URL(`https://api.github.com/repos/${ownerRepo}/issues`);
        url.searchParams.set('state', 'open');
        url.searchParams.set('per_page', '25');
        url.searchParams.set('sort', 'updated');
        if (sinceCursor) url.searchParams.set('since', sinceCursor);

        try {
          const res = await fetchFn(url.toString(), {
            headers,
            signal: ctx.abortSignal ?? AbortSignal.timeout(10_000),
          });
          if (!res.ok) {
            warnings.push(`GitHub poll for ${ownerRepo} failed with HTTP ${res.status}`);
            continue;
          }
          const items = (await res.json()) as unknown;
          if (!Array.isArray(items)) continue;

          let maxUpdatedIso = sinceCursor ?? '';
          for (const raw of items) {
            if (!raw || typeof raw !== 'object') continue;
            const issue = raw as Record<string, unknown>;
            if (issue.pull_request) continue;
            if (typeof issue.number !== 'number') continue;
            const num = Math.trunc(issue.number);
            const trackerKey = `${ownerRepo}#${num}`;
            const updatedIso = typeof issue.updated_at === 'string' ? issue.updated_at : new Date().toISOString();
            if (updatedIso > maxUpdatedIso) maxUpdatedIso = updatedIso;
            const updatedMs = Number.isFinite(Date.parse(updatedIso)) ? Date.parse(updatedIso) : Date.now();
            const createdMs =
              typeof issue.created_at === 'string' && Number.isFinite(Date.parse(issue.created_at))
                ? Date.parse(issue.created_at)
                : updatedMs;
            const userObj =
              issue.user && typeof issue.user === 'object'
                ? (issue.user as Record<string, unknown>)
                : null;
            const sender = typeof userObj?.login === 'string' ? userObj.login : 'github';
            const title = redactText(String(issue.title ?? trackerKey)).slice(0, 300);
            const body = redactText(String(issue.body ?? '')).slice(0, 8000);
            const htmlUrl =
              typeof issue.html_url === 'string'
                ? issue.html_url
                : `https://github.com/${ownerRepo}/issues/${num}`;
            const fp = createHash('sha256')
              .update(JSON.stringify({ trackerKey, title, body, updatedIso }))
              .digest('hex')
              .slice(0, 24);

            events.push({
              externalEventId: trackerKey,
              channelId: ownerRepo,
              channelType: 'issue',
              channelName: ownerRepo,
              sender,
              title,
              kind: classifyGitHubLabels(issue.labels),
              trackerKey,
              trackerUrl: htmlUrl,
              firstTsMs: createdMs,
              lastTsMs: updatedMs,
              messageCount: 1,
              inputFingerprint: fp,
              payload: { description: body, htmlUrl, sender },
            });
          }
          if (maxUpdatedIso) {
            cursors[`since:${ownerRepo}`] = maxUpdatedIso;
          }
        } catch (err) {
          warnings.push(
            `GitHub poll error (${ownerRepo}): ${redactText(err instanceof Error ? err.message : String(err)).slice(0, 120)}`,
          );
        }
      }

      return { events, cursors, warnings };
    },

    async collectItemOrigins(_ctx: PluginContext, item): Promise<ExternalOriginThread[]> {
      if (!options.db) return [];
      const rows = options.db
        .prepare<{
          id: string;
          title: string;
          channel_name: string;
          sender: string;
          last_ts_ms: number;
          tracker_url: string | null;
          payload_json: string;
        }>(
          `SELECT e.id, e.title, e.channel_name, e.sender, e.last_ts_ms, e.tracker_url, e.payload_json
             FROM inbox_event e
             LEFT JOIN inbox_event_link l ON l.event_id = e.id
            WHERE e.source_plugin = 'github-issues'
              AND (e.linked_item_id = ? OR l.item_id = ?)
            ORDER BY e.last_ts_ms DESC
            LIMIT 10`,
        )
        .all(item.id, item.id);

      return rows.map((row) => {
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        } catch {
          payload = {};
        }
        const messages: ExternalOriginThread['messages'] = [
          {
            sender: row.sender || 'github',
            tsMs: row.last_ts_ms || null,
            markdownText: redactText(
              typeof payload.description === 'string' && payload.description
                ? payload.description
                : row.title,
            ),
          },
        ];
        if (typeof payload.latestComment === 'string' && payload.latestComment.trim()) {
          messages.push({
            sender: 'comment',
            tsMs: row.last_ts_ms || null,
            markdownText: redactText(payload.latestComment),
          });
        }
        return {
          providerId: 'github',
          badgeLabel: { en: 'GitHub Issue', 'zh-CN': 'GitHub Issue' },
          title: row.title,
          subtitle: row.channel_name || 'GitHub',
          sourceKind: 'snapshot',
          inboxEventId: row.id,
          ...(row.tracker_url ? { externalUrl: row.tracker_url } : {}),
          messages,
        };
      });
    },
  };
}
