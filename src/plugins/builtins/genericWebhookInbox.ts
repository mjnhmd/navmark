/**
 * Built-in OSS Generic Webhook Inbox Source (`id: 'webhook'`).
 *
 * Accepts arbitrary JSON bug/alert/issue webhooks (`POST /api/inbox/webhooks/webhook`),
 * optionally verifies HMAC-SHA256 signatures (`x-navmark-signature` / `x-hub-signature-256`),
 * redacts credentials, and exposes schema-driven `ExternalOriginThread` views for the Web Workbench.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import type { Db } from '../../db/index.js';
import { ValidationError } from '../../domain/errors.js';
import type {
  InboxSourceAdapter,
  NormalizedInboxBatch,
  NormalizedInboxEventInput,
  PluginContext,
} from '../../shared/pluginSdk.js';
import { redactText } from '../../shared/redactor.js';
import type {
  ExternalOriginThread,
  InboxChannelType,
  InboxEventKind,
} from '../../shared/types.js';

function verifyHmacSha256(secret: string, rawBody: string, headerValue: string | undefined): boolean {
  if (!headerValue || !headerValue.trim()) return false;
  const cleaned = headerValue.trim().replace(/^sha256=/i, '');
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  if (cleaned.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(cleaned, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

function normalizeKind(raw: unknown): InboxEventKind {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'requirement' || s === 'feature' || s === 'enhancement') return 'requirement';
  if (s === 'question') return 'question';
  if (s === 'progress' || s === 'status') return 'progress';
  if (s === 'noise' || s === 'ping') return 'noise';
  return 'bug';
}

function normalizeChannelType(raw: unknown): InboxChannelType {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'issue' || s === 'pr' || s === 'group_chat' || s === 'direct_chat' || s === 'alert') {
    return s;
  }
  return 'webhook';
}

function toEventInput(obj: Record<string, unknown>, index: number): NormalizedInboxEventInput {
  const nowMs = Date.now();
  const titleRaw =
    (typeof obj.title === 'string' && obj.title.trim()) ||
    (typeof obj.summary === 'string' && obj.summary.trim()) ||
    (typeof obj.subject === 'string' && obj.subject.trim()) ||
    (typeof obj.message === 'string' && obj.message.trim().slice(0, 120)) ||
    '';
  if (!titleRaw) {
    throw new ValidationError(`Webhook event #${index + 1} requires a non-empty title, summary, or message`);
  }

  const bodyText =
    typeof obj.description === 'string'
      ? obj.description
      : typeof obj.body === 'string'
        ? obj.body
        : typeof obj.message === 'string'
          ? obj.message
          : '';
  const sender =
    typeof obj.sender === 'string'
      ? obj.sender
      : typeof obj.reporter === 'string'
        ? obj.reporter
        : typeof obj.author === 'string'
          ? obj.author
          : 'webhook';
  const channelName =
    typeof obj.channel === 'string'
      ? obj.channel
      : typeof obj.channelName === 'string'
        ? obj.channelName
        : typeof obj.source === 'string'
          ? obj.source
          : 'Webhook';
  const trackerKey =
    typeof obj.trackerKey === 'string' && obj.trackerKey.trim()
      ? obj.trackerKey.trim()
      : typeof obj.issueKey === 'string' && obj.issueKey.trim()
        ? obj.issueKey.trim()
        : null;
  const trackerUrl =
    typeof obj.trackerUrl === 'string' && /^https?:\/\//i.test(obj.trackerUrl.trim())
      ? redactText(obj.trackerUrl.trim())
      : typeof obj.url === 'string' && /^https?:\/\//i.test(obj.url.trim())
        ? redactText(obj.url.trim())
        : null;

  const tsMs =
    typeof obj.timestampMs === 'number' && Number.isFinite(obj.timestampMs)
      ? Math.trunc(obj.timestampMs)
      : typeof obj.timestamp === 'string' && Number.isFinite(Date.parse(obj.timestamp))
        ? Date.parse(obj.timestamp)
        : nowMs;

  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ title: titleRaw, body: bodyText, trackerKey, channelName }))
    .digest('hex')
    .slice(0, 24);

  const externalEventId =
    (typeof obj.id === 'string' && obj.id.trim()) ||
    (typeof obj.eventId === 'string' && obj.eventId.trim()) ||
    (typeof obj.id === 'number' ? String(obj.id) : '') ||
    `wh_${fingerprint}`;

  const cleanBody = redactText(bodyText).slice(0, 8000);
  const cleanTitle = redactText(titleRaw).slice(0, 300);

  return {
    externalEventId,
    channelId: typeof obj.channelId === 'string' ? obj.channelId : channelName,
    channelType: normalizeChannelType(obj.channelType),
    channelName: redactText(channelName).slice(0, 160),
    sender: redactText(sender).slice(0, 120),
    title: cleanTitle,
    kind: normalizeKind(obj.kind ?? obj.type),
    trackerKey,
    trackerUrl,
    firstTsMs: tsMs,
    lastTsMs: tsMs,
    messageCount: 1,
    inputFingerprint: fingerprint,
    payload: {
      description: cleanBody,
      sender: redactText(sender).slice(0, 120),
      channelName: redactText(channelName).slice(0, 160),
      tsMs,
      ...(trackerUrl ? { externalUrl: trackerUrl } : {}),
    },
  };
}

export function createGenericWebhookInbox(options: { db?: Db } = {}): InboxSourceAdapter {
  return {
    id: 'webhook',
    label: { en: 'Webhook', 'zh-CN': '通用 Webhook' },

    async handleWebhook(
      ctx: PluginContext,
      req: { headers: Record<string, string | undefined>; rawBody: string },
    ): Promise<NormalizedInboxBatch> {
      const configuredSecret =
        process.env.NAVMARK_WEBHOOK_SECRET?.trim() ||
        ctx.kv.get<string>('webhook_secret')?.trim() ||
        ctx.kv.get<string>('webhook_hmac_secret')?.trim() ||
        '';
      if (configuredSecret) {
        const lowerHeaders = Object.fromEntries(
          Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
        );
        const sig =
          lowerHeaders['x-navmark-signature'] ?? lowerHeaders['x-hub-signature-256'];
        if (!verifyHmacSha256(configuredSecret, req.rawBody, sig)) {
          throw new ValidationError('Webhook HMAC-SHA256 signature verification failed');
        }
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(req.rawBody);
      } catch {
        throw new ValidationError('Webhook payload must be valid JSON');
      }
      if (!parsed || typeof parsed !== 'object') {
        throw new ValidationError('Webhook payload must be a JSON object or array');
      }

      const rawList: unknown[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { events?: unknown }).events)
          ? ((parsed as { events: unknown[] }).events)
          : [parsed];

      if (rawList.length === 0 || rawList.length > 100) {
        throw new ValidationError('Webhook batch must contain between 1 and 100 event objects');
      }

      const events = rawList.map((entry, idx) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new ValidationError(`Webhook event #${idx + 1} must be an object`);
        }
        return toEventInput(entry as Record<string, unknown>, idx);
      });

      return { events };
    },

    async collectItemOrigins(
      _ctx: PluginContext,
      item,
    ): Promise<ExternalOriginThread[]> {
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
            WHERE e.source_plugin = 'webhook'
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
        const text =
          typeof payload.description === 'string' && payload.description.trim()
            ? payload.description
            : row.title;
        return {
          providerId: 'webhook',
          badgeLabel: { en: 'Webhook Signal', 'zh-CN': 'Webhook 信号' },
          title: row.title,
          subtitle: row.channel_name || 'Webhook',
          sourceKind: 'snapshot',
          inboxEventId: row.id,
          ...(row.tracker_url ? { externalUrl: row.tracker_url } : {}),
          messages: [
            {
              sender: row.sender || 'webhook',
              tsMs: row.last_ts_ms || null,
              markdownText: redactText(text),
            },
          ],
        };
      });
    },
  };
}
