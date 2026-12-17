/**
 * Plugin-agnostic Generic Inbox Ledger & Triage Engine (`inbox_source_cursor`, `inbox_event`,
 * `inbox_signal`, `inbox_event_link`).
 *
 * Works identically for GitHub Issues / PR webhooks, Slack / Discord / enterprise IM plugins,
 * alert webhooks, and manual signal ingestion.
 *
 * Zero-LLM first-class triage:
 * - Deterministic duplicate detection against `item.tracker_key` and normalized title similarity
 * - Negative-sample guard (`isBlockedByNegativeSample`)
 * - Optional Brain LLM classification when configured
 */

import { createHash } from 'node:crypto';

import { withTx, type Db } from '../db/index.js';
import type { LlmTransport } from '../indexer/summarize.js';
import type { NormalizedInboxBatch } from '../shared/pluginSdk.js';
import { aiConfigOf, createAiTransport, TokenBudgetExceededError } from './aiProvider.js';
import {
  activeTuningPoliciesPromptBlock,
  finishAutomationRun,
  isDailyTokenBudgetExceeded,
  recordAutomationStep,
  startAutomationRun,
} from './automationAudit.js';
import {
  buildInboxFeatureSignature,
  isBlockedByNegativeSample,
  negativeSamplesPromptBlock,
  recordImplicitNegativeSample,
} from './correctionLoop.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { readInstallation } from './installation.js';
import { createItem, getItem } from './items.js';
import { redactText } from './projectKey.js';
import {
  INBOX_CHANNEL_TYPES,
  INBOX_EVENT_KINDS,
  INBOX_HANDLING_STATUSES,
  type InboxChannelType,
  type InboxEventKind,
  type InboxEventRecord,
  type InboxHandlingStatus,
  type InboxSignalRecord,
  type Item,
  type ItemKind,
} from './types.js';

export function getInboxCursor(
  db: Db,
  sourcePlugin: string,
  cursorKey: string,
): string | null {
  const row = db
    .prepare<{ cursor_value: string }>(
      'SELECT cursor_value FROM inbox_source_cursor WHERE source_plugin = ? AND cursor_key = ?',
    )
    .get(sourcePlugin, cursorKey);
  return row ? row.cursor_value : null;
}

export function setInboxCursor(
  db: Db,
  sourcePlugin: string,
  cursorKey: string,
  cursorValue: string,
): void {
  db.prepare(
    `INSERT INTO inbox_source_cursor (source_plugin, cursor_key, cursor_value, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(source_plugin, cursor_key) DO UPDATE SET
       cursor_value = excluded.cursor_value,
       updated_at = excluded.updated_at`,
  ).run(sourcePlugin, cursorKey, cursorValue, nowIso());
}

function parseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapInboxEventRow(row: Record<string, unknown>): InboxEventRecord {
  return {
    id: String(row.id),
    sourcePlugin: String(row.source_plugin),
    externalEventId: String(row.external_event_id),
    channelId: row.channel_id === null ? null : String(row.channel_id),
    channelType: (row.channel_type as InboxChannelType) ?? 'issue',
    channelName: String(row.channel_name ?? ''),
    sender: String(row.sender ?? ''),
    title: String(row.title),
    kind: (row.kind as InboxEventKind) ?? 'bug',
    handlingStatus: (row.handling_status as InboxHandlingStatus) ?? 'pending',
    handlingSource: row.handling_source === null ? null : String(row.handling_source),
    handlingReason: row.handling_reason === null ? null : String(row.handling_reason),
    trackerKey: row.tracker_key === null ? null : String(row.tracker_key),
    trackerUrl: row.tracker_url === null ? null : String(row.tracker_url),
    firstTsMs: Number(row.first_ts_ms ?? 0),
    lastTsMs: Number(row.last_ts_ms ?? 0),
    messageCount: Number(row.message_count ?? 1),
    inputFingerprint: String(row.input_fingerprint),
    linkedItemId: row.linked_item_id === null ? null : String(row.linked_item_id),
    duplicateItemId: row.duplicate_item_id === null ? null : String(row.duplicate_item_id),
    dispatchedSessionId:
      row.dispatched_session_id === null ? null : String(row.dispatched_session_id),
    payload: parseObject(row.payload_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapInboxSignalRow(row: Record<string, unknown>): InboxSignalRecord {
  return {
    id: Number(row.id),
    sourcePlugin: String(row.source_plugin),
    signalId: String(row.signal_id),
    channelId: String(row.channel_id),
    channelType: String(row.channel_type),
    channelName: String(row.channel_name ?? ''),
    sender: String(row.sender ?? ''),
    isSelf: Number(row.is_self ?? 0) === 1,
    tsMs: Number(row.ts_ms ?? 0),
    contentText: String(row.content_text ?? ''),
    metadata: parseObject(row.metadata_json),
  };
}

export function deterministicInboxEventId(sourcePlugin: string, externalEventId: string): string {
  const hash = createHash('sha256')
    .update(`${sourcePlugin}:${externalEventId}`)
    .digest('hex')
    .slice(0, 16);
  return `evt_${hash}`;
}

export function ingestInboxBatch(
  db: Db,
  sourcePlugin: string,
  batch: NormalizedInboxBatch,
): { upsertedEvents: number; insertedSignals: number } {
  const pluginId = sourcePlugin.trim();
  if (!pluginId) throw new ValidationError('sourcePlugin cannot be empty');
  const now = nowIso();
  let upsertedEvents = 0;
  let insertedSignals = 0;

  withTx(db, () => {
    const upsertEventStmt = db.prepare(
      `INSERT INTO inbox_event (
         id, source_plugin, external_event_id, channel_id, channel_type, channel_name,
         sender, title, kind, handling_status, handling_source, handling_reason,
         tracker_key, tracker_url, first_ts_ms, last_ts_ms, message_count,
         input_fingerprint, payload_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_plugin, external_event_id) DO UPDATE SET
         channel_name = CASE WHEN excluded.channel_name <> '' THEN excluded.channel_name ELSE inbox_event.channel_name END,
         title = excluded.title,
         tracker_key = COALESCE(excluded.tracker_key, inbox_event.tracker_key),
         tracker_url = COALESCE(excluded.tracker_url, inbox_event.tracker_url),
         last_ts_ms = MAX(inbox_event.last_ts_ms, excluded.last_ts_ms),
         message_count = MAX(inbox_event.message_count, excluded.message_count),
         input_fingerprint = excluded.input_fingerprint,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
    );

    for (const ev of batch.events) {
      const id = deterministicInboxEventId(pluginId, ev.externalEventId);
      const channelType: InboxChannelType =
        ev.channelType && (INBOX_CHANNEL_TYPES as readonly string[]).includes(ev.channelType)
          ? ev.channelType
          : 'issue';
      const kind: InboxEventKind =
        ev.kind && (INBOX_EVENT_KINDS as readonly string[]).includes(ev.kind)
          ? ev.kind
          : 'bug';
      const handlingStatus: InboxHandlingStatus =
        ev.handlingStatus &&
        (INBOX_HANDLING_STATUSES as readonly string[]).includes(ev.handlingStatus)
          ? ev.handlingStatus
          : 'pending';
      upsertEventStmt.run(
        id,
        pluginId,
        ev.externalEventId,
        ev.channelId ?? null,
        channelType,
        redactText(ev.channelName ?? '').slice(0, 200),
        redactText(ev.sender ?? '').slice(0, 120),
        redactText(ev.title).slice(0, 400),
        kind,
        handlingStatus,
        ev.handlingSource ?? null,
        ev.handlingReason ? redactText(ev.handlingReason).slice(0, 400) : null,
        ev.trackerKey ?? null,
        ev.trackerUrl ?? null,
        ev.firstTsMs,
        ev.lastTsMs,
        ev.messageCount ?? 1,
        ev.inputFingerprint,
        JSON.stringify(ev.payload ?? {}),
        now,
        now,
      );
      upsertedEvents += 1;
    }

    if (batch.signals?.length) {
      const insertSigStmt = db.prepare(
        `INSERT OR IGNORE INTO inbox_signal (
           source_plugin, signal_id, channel_id, channel_type, channel_name,
           sender, is_self, ts_ms, content_text, metadata_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const sig of batch.signals) {
        const res = insertSigStmt.run(
          pluginId,
          sig.signalId,
          sig.channelId,
          sig.channelType,
          redactText(sig.channelName ?? '').slice(0, 200),
          redactText(sig.sender).slice(0, 120),
          sig.isSelf ? 1 : 0,
          sig.tsMs,
          redactText(sig.contentText).slice(0, 4000),
          JSON.stringify(sig.metadata ?? {}),
        );
        insertedSignals += res.changes;
      }
    }

    if (batch.cursors) {
      for (const [k, v] of Object.entries(batch.cursors)) {
        setInboxCursor(db, pluginId, k, v);
      }
    }
  });

  return { upsertedEvents, insertedSignals };
}

export function getInboxEvent(db: Db, eventId: string): InboxEventRecord | null {
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM inbox_event WHERE id = ?')
    .get(eventId);
  return row ? mapInboxEventRow(row) : null;
}

export function listInboxEvents(
  db: Db,
  opts: {
    status?: InboxHandlingStatus | 'all';
    sourcePlugin?: string;
    kind?: InboxEventKind;
    limit?: number;
  } = {},
): InboxEventRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.status && opts.status !== 'all') {
    clauses.push('handling_status = ?');
    params.push(opts.status);
  }
  if (opts.sourcePlugin) {
    clauses.push('source_plugin = ?');
    params.push(opts.sourcePlugin);
  }
  if (opts.kind) {
    clauses.push('kind = ?');
    params.push(opts.kind);
  }
  const limit = Math.min(Math.max(opts.limit ?? 60, 1), 300);
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM inbox_event ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY last_ts_ms DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(mapInboxEventRow);
}

export function queryRecentSignals(
  db: Db,
  params: {
    sourcePlugin?: string;
    channelId?: string;
    sinceMs?: number;
    limit?: number;
    keyword?: string;
  } = {},
): InboxSignalRecord[] {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (params.sourcePlugin) {
    clauses.push('source_plugin = ?');
    args.push(params.sourcePlugin);
  }
  if (params.channelId) {
    clauses.push('channel_id = ?');
    args.push(params.channelId);
  }
  if (params.sinceMs !== undefined) {
    clauses.push('ts_ms >= ?');
    args.push(params.sinceMs);
  }
  if (params.keyword?.trim()) {
    const escaped = `%${params.keyword.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    clauses.push("content_text LIKE ? ESCAPE '\\'");
    args.push(escaped);
  }
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM inbox_signal ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY ts_ms DESC, id DESC LIMIT ?`,
    )
    .all(...args, limit);
  return rows.map(mapInboxSignalRow);
}

export function updateInboxEventStatus(
  db: Db,
  eventId: string,
  patch: {
    handlingStatus: InboxHandlingStatus;
    handlingSource?: 'human' | 'ai' | 'deterministic';
    handlingReason?: string | null;
    linkedItemId?: string | null;
    duplicateItemId?: string | null;
    dispatchedSessionId?: string | null;
  },
): InboxEventRecord {
  const existing = getInboxEvent(db, eventId);
  if (!existing) throw new NotFoundError(`Inbox event ${eventId} not found`);
  if (!(INBOX_HANDLING_STATUSES as readonly string[]).includes(patch.handlingStatus)) {
    throw new ValidationError(`Invalid inbox handlingStatus: ${patch.handlingStatus}`);
  }

  const now = nowIso();
  const source = patch.handlingSource ?? 'human';

  withTx(db, () => {
    db.prepare(
      `UPDATE inbox_event
          SET handling_status = ?,
              handling_source = ?,
              handling_reason = COALESCE(?, handling_reason),
              linked_item_id = COALESCE(?, linked_item_id),
              duplicate_item_id = COALESCE(?, duplicate_item_id),
              dispatched_session_id = COALESCE(?, dispatched_session_id),
              updated_at = ?
        WHERE id = ?`,
    ).run(
      patch.handlingStatus,
      source,
      patch.handlingReason ? redactText(patch.handlingReason).slice(0, 400) : null,
      patch.linkedItemId ?? null,
      patch.duplicateItemId ?? null,
      patch.dispatchedSessionId ?? null,
      now,
      eventId,
    );

    if (patch.linkedItemId) {
      db.prepare(
        `INSERT OR IGNORE INTO inbox_event_link (event_id, item_id, created_at, created_by)
         VALUES (?, ?, ?, ?)`,
      ).run(eventId, patch.linkedItemId, now, source);
    }

    // Record implicit negative sample if human overrides a prior AI triage decision
    if (
      source === 'human' &&
      existing.handlingSource === 'ai' &&
      existing.handlingStatus !== patch.handlingStatus
    ) {
      const sig = buildInboxFeatureSignature(
        existing.sourcePlugin,
        existing.channelId,
        existing.kind,
        existing.inputFingerprint,
      );
      recordImplicitNegativeSample(db, {
        module: 'inbox',
        sourceKind: 'manual_inbox_override',
        sourceRef: `inbox:${eventId}`,
        targetKind: 'inbox_event',
        targetId: eventId,
        aiWrongAction: `triage_${existing.handlingStatus}`,
        humanRightAction: `manual_${patch.handlingStatus}`,
        featureSignature: sig,
        signalDigest: existing.inputFingerprint,
        contextSnapshot: {
          sourcePlugin: existing.sourcePlugin,
          channelName: existing.channelName,
          title: existing.title,
        },
        counterExample: `Event "${existing.title.slice(0, 72)}" (${existing.sourcePlugin}/${existing.channelName || 'default'}) was manually changed from ${existing.handlingStatus} to ${patch.handlingStatus}`,
        userTag: patch.handlingReason ?? null,
      });
    }
  });

  return getInboxEvent(db, eventId)!;
}

export function linkInboxEventToItem(
  db: Db,
  eventId: string,
  itemId: string,
  createdBy = 'human',
): InboxEventRecord {
  const ev = getInboxEvent(db, eventId);
  if (!ev) throw new NotFoundError(`Inbox event ${eventId} not found`);
  const item = getItem(db, itemId);
  const now = nowIso();
  withTx(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO inbox_event_link (event_id, item_id, created_at, created_by)
       VALUES (?, ?, ?, ?)`,
    ).run(ev.id, item.id, now, createdBy);
    db.prepare(
      `UPDATE inbox_event
          SET linked_item_id = ?, handling_status = 'processed', updated_at = ?
        WHERE id = ?`,
    ).run(item.id, now, ev.id);
  });
  return getInboxEvent(db, ev.id)!;
}

export function promoteInboxEventToItem(
  db: Db,
  eventId: string,
  options: {
    kind?: ItemKind;
    title?: string;
    description?: string;
    projectKeys?: string[];
    priority?: number;
    actor?: 'human' | 'ai';
  } = {},
): { event: InboxEventRecord; item: Item; created: boolean } {
  const ev = getInboxEvent(db, eventId);
  if (!ev) throw new NotFoundError(`Inbox event ${eventId} not found`);

  if (ev.linkedItemId) {
    try {
      const existingItem = getItem(db, ev.linkedItemId);
      return { event: ev, item: existingItem, created: false };
    } catch {
      // fall through if linked item was deleted
    }
  }

  if (ev.trackerKey) {
    const byTracker = db
      .prepare<{ id: string }>(
        'SELECT id FROM item WHERE lower(tracker_key) = lower(?) LIMIT 1',
      )
      .get(ev.trackerKey);
    if (byTracker) {
      const updatedEvent = linkInboxEventToItem(
        db,
        ev.id,
        byTracker.id,
        options.actor ?? 'human',
      );
      return { event: updatedEvent, item: getItem(db, byTracker.id), created: false };
    }
  }

  const kind: ItemKind =
    options.kind ?? (ev.kind === 'requirement' ? 'requirement' : 'bug');
  const bodyFromPayload =
    typeof ev.payload.description === 'string'
      ? ev.payload.description
      : typeof ev.payload.body === 'string'
        ? ev.payload.body
        : '';
  const createdRes = createItem(db, {
    kind,
    title: options.title?.trim() || ev.title,
    description: options.description ?? bodyFromPayload,
    priority: options.priority ?? 2,
    trackerType: ev.sourcePlugin,
    trackerKey: ev.trackerKey ?? undefined,
    trackerUrl: ev.trackerUrl ?? undefined,
    projects: options.projectKeys,
    actor: options.actor ?? 'human',
    source: `inbox:${ev.sourcePlugin}`,
  });
  const item = createdRes.item;

  const updatedEvent = updateInboxEventStatus(db, ev.id, {
    handlingStatus: 'processed',
    handlingSource: options.actor ?? 'human',
    handlingReason: `Promoted to ${item.id}`,
    linkedItemId: item.id,
  });

  return { event: updatedEvent, item, created: true };
}

const INBOX_TRIAGE_SYSTEM_PROMPT = `You are an engineering inbox triage assistant. Classify each pending inbox event into:
- "promote_bug": actionable bug report requiring engineering work;
- "promote_requirement": actionable feature/requirement request;
- "duplicate": duplicate of an existing open item (specify duplicateItemId);
- "ignore": non-actionable noise, chatter, or automated status ping.

Return a single JSON object:
{
  "decisions": [
    {
      "eventId": "evt_...",
      "action": "promote_bug | promote_requirement | duplicate | ignore",
      "duplicateItemId": "BUG-0001 or null",
      "projectKey": "host/owner/repo or null",
      "reason": "Concise factual justification (<=120 chars)"
    }
  ]
}`;

export interface InboxTriageBatchResult {
  runId: string;
  scanned: number;
  promoted: Item[];
  linkedDuplicates: number;
  ignored: number;
  budgetExceeded: boolean;
}

export async function triagePendingInboxEvents(
  db: Db,
  options: {
    limit?: number;
    cutoffMs?: number;
    triggerSource?: 'manual' | 'poll';
    transport?: LlmTransport;
    model?: string;
    autoPromote?: boolean;
  } = {},
): Promise<InboxTriageBatchResult> {
  const triggerSource = options.triggerSource ?? 'manual';
  if (triggerSource === 'poll' && isDailyTokenBudgetExceeded(db, 'navmark_brain')) {
    return {
      runId: '',
      scanned: 0,
      promoted: [],
      linkedDuplicates: 0,
      ignored: 0,
      budgetExceeded: true,
    };
  }

  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const pending = listInboxEvents(db, { status: 'pending', limit }).filter(
    (e) => !options.cutoffMs || e.lastTsMs >= options.cutoffMs,
  );
  if (pending.length === 0) {
    return {
      runId: '',
      scanned: 0,
      promoted: [],
      linkedDuplicates: 0,
      ignored: 0,
      budgetExceeded: false,
    };
  }

  const runId = startAutomationRun(db, {
    module: 'inbox',
    triggerSource,
    title: `Triage ${pending.length} pending inbox event(s)`,
  });

  const promoted: Item[] = [];
  let linkedDuplicates = 0;
  let ignored = 0;
  let budgetExceeded = false;
  const remainingForLlm: InboxEventRecord[] = [];

  // Pass 1: 0-Token deterministic dedup & noise filtering
  for (const ev of pending) {
    const sig = buildInboxFeatureSignature(
      ev.sourcePlugin,
      ev.channelId,
      ev.kind,
      ev.inputFingerprint,
    );
    if (isBlockedByNegativeSample(db, { module: 'inbox', featureSignature: sig })) {
      continue;
    }

    if (ev.kind === 'noise') {
      updateInboxEventStatus(db, ev.id, {
        handlingStatus: 'ignored',
        handlingSource: 'deterministic',
        handlingReason: 'Pre-classified as noise by source adapter',
      });
      ignored += 1;
      continue;
    }

    if (ev.trackerKey) {
      const existing = db
        .prepare<{ id: string }>(
          'SELECT id FROM item WHERE lower(tracker_key) = lower(?) LIMIT 1',
        )
        .get(ev.trackerKey);
      if (existing) {
        updateInboxEventStatus(db, ev.id, {
          handlingStatus: 'processed',
          handlingSource: 'deterministic',
          handlingReason: `Matched existing item ${existing.id} via tracker key ${ev.trackerKey}`,
          linkedItemId: existing.id,
          duplicateItemId: existing.id,
        });
        linkedDuplicates += 1;
        continue;
      }
    }

    remainingForLlm.push(ev);
  }

  // Pass 2: Optional Brain LLM classification
  if (remainingForLlm.length > 0) {
    let transport = options.transport;
    let model = options.model ?? 'gpt-4o-mini';
    if (!transport) {
      const ai = readInstallation().config?.ai;
      const cfg = ai
        ? aiConfigOf(ai, {
            source: 'navmark_brain',
            feature: 'inbox_triage',
            runId,
          })
        : null;
      if (cfg) {
        transport = createAiTransport({ ...cfg, timeoutMs: 60_000 });
        model = cfg.model;
      }
    }

    if (transport) {
      const openItems = db
        .prepare<{ id: string; kind: string; title: string; tracker_key: string | null }>(
          "SELECT id, kind, title, tracker_key FROM item WHERE status <> 'released' ORDER BY updated_at DESC LIMIT 40",
        )
        .all();
      const projects = db
        .prepare<{ project_key: string; display_name: string }>(
          'SELECT project_key, display_name FROM project WHERE archived = 0 LIMIT 30',
        )
        .all();
      const negBlock = negativeSamplesPromptBlock(db, 'inbox');
      const tuningBlock = activeTuningPoliciesPromptBlock(db, 'inbox');

      try {
        const res = await transport({
          model,
          messages: [
            { role: 'system', content: INBOX_TRIAGE_SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                '### Registered Projects',
                projects.map((p) => `- ${p.project_key} (${p.display_name})`).join('\n') || '(none)',
                '',
                '### Open Items',
                openItems
                  .map(
                    (i) =>
                      `- ${i.id} [${i.kind}]${i.tracker_key ? ` (${i.tracker_key})` : ''}: ${redactText(i.title)}`,
                  )
                  .join('\n') || '(none)',
                ...(negBlock ? ['', negBlock] : []),
                ...(tuningBlock ? ['', tuningBlock] : []),
                '',
                '### Pending Inbox Events',
                ...remainingForLlm.map((e) =>
                  JSON.stringify({
                    eventId: e.id,
                    sourcePlugin: e.sourcePlugin,
                    channelName: e.channelName,
                    sender: e.sender,
                    kind: e.kind,
                    trackerKey: e.trackerKey,
                    title: redactText(e.title),
                  }),
                ),
              ].join('\n'),
            },
          ],
          maxTokens: 4096,
        });

        const start = res.text.indexOf('{');
        const end = res.text.lastIndexOf('}');
        const parsed =
          start >= 0 && end > start
            ? (JSON.parse(res.text.slice(start, end + 1)) as Record<string, unknown>)
            : {};
        const decisions = Array.isArray(parsed.decisions) ? parsed.decisions : [];

        for (const d of decisions) {
          if (!d || typeof d !== 'object') continue;
          const rec = d as Record<string, unknown>;
          const eventId = String(rec.eventId ?? '');
          const ev = remainingForLlm.find((x) => x.id === eventId);
          if (!ev) continue;
          const action = String(rec.action ?? '');
          const reason = redactText(String(rec.reason ?? 'AI inbox triage')).slice(0, 200);

          if (action === 'ignore') {
            updateInboxEventStatus(db, ev.id, {
              handlingStatus: 'ignored',
              handlingSource: 'ai',
              handlingReason: reason,
            });
            recordAutomationStep(db, {
              runId,
              stage: 'decide',
              module: 'inbox',
              action: 'auto_ignore_event',
              targetKind: 'inbox_event',
              targetId: ev.id,
              title: `Ignored inbox event: ${ev.title.slice(0, 80)}`,
              reason,
              undoPayload: { kind: 'inbox_status', eventId: ev.id, previousStatus: 'pending' },
              model: res.model || model,
              status: 'ok',
            });
            ignored += 1;
          } else if (action === 'duplicate' && typeof rec.duplicateItemId === 'string') {
            try {
              const dup = getItem(db, rec.duplicateItemId);
              updateInboxEventStatus(db, ev.id, {
                handlingStatus: 'processed',
                handlingSource: 'ai',
                handlingReason: reason,
                linkedItemId: dup.id,
                duplicateItemId: dup.id,
              });
              linkedDuplicates += 1;
            } catch {
              // invalid duplicate ID skipped
            }
          } else if (
            options.autoPromote !== false &&
            (action === 'promote_bug' || action === 'promote_requirement')
          ) {
            const projectKeys =
              typeof rec.projectKey === 'string' && rec.projectKey.trim()
                ? [rec.projectKey.trim()]
                : undefined;
            const resProm = promoteInboxEventToItem(db, ev.id, {
              kind: action === 'promote_requirement' ? 'requirement' : 'bug',
              projectKeys,
              actor: 'ai',
            });
            if (resProm.created) promoted.push(resProm.item);
            recordAutomationStep(db, {
              runId,
              stage: 'decide',
              module: 'inbox',
              action: 'auto_promote_event',
              targetKind: 'item',
              targetId: resProm.item.id,
              title: `Promoted inbox event to ${resProm.item.id}: ${resProm.item.title.slice(0, 80)}`,
              reason,
              undoPayload: { kind: 'inbox_status', eventId: ev.id, previousStatus: 'pending' },
              model: res.model || model,
              status: 'ok',
            });
          }
        }
      } catch (err) {
        if (err instanceof TokenBudgetExceededError) {
          budgetExceeded = true;
        }
      }
    }
  }

  finishAutomationRun(db, runId, {
    status: budgetExceeded ? 'circuit_broken' : 'succeeded',
    fetchedCount: pending.length,
    decidedCount: promoted.length + linkedDuplicates + ignored,
    summary: `Scanned ${pending.length} event(s): promoted ${promoted.length}, duplicates ${linkedDuplicates}, ignored ${ignored}`,
  });

  return {
    runId,
    scanned: pending.length,
    promoted,
    linkedDuplicates,
    ignored,
    budgetExceeded,
  };
}

export const runInboxCognitiveTriageBatch = triagePendingInboxEvents;
