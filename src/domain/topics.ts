/**
 * Universal OSS Knowledge Topics (`knowledge_topic`, `knowledge_topic_evidence`, `knowledge_topic_code_ref`).
 *
 * Supports standard OSS repository layouts:
 * - Root overview / architecture / guidelines (`README.md`, `ARCHITECTURE.md`, `CONTRIBUTING.md`, `CLAUDE.md`, `AGENTS.md`)
 * - ADR & RFC directories (`docs/adr/*`, `docs/rfcs/*`)
 * - Feature / OpenSpec specs (`docs/features/*`, `openspec/specs/*`, `openspec/changes/*`)
 * - Monorepo package docs (`(packages|apps|crates|services|modules)/<pkg>/README.md`)
 * - Sectioned `docs/<section>/*` and standalone `docs/<topic>.md`
 *
 * Zero-LLM Ready: `autoProposeTopics` synthesizes a deterministic structured chapter outline
 * (`generated_by = 'deterministic_outline'`) immediately when no LLM summary exists!
 */

import { createHash } from 'node:crypto';

import { withTx, type Db } from '../db/index.js';
import { assertSafeForLlm, type LlmMessage, type LlmTransport } from '../indexer/summarize.js';
import { aiConfigOf, createAiTransport, TokenBudgetExceededError } from './aiProvider.js';
import { createDatabaseTelemetrySink } from './automationAudit.js';
import { canonicalDocSources } from './checkouts.js';
import {
  codeRefsDigest,
  fileDigest,
  parseCodeCitations,
  probeTopicCode,
  resolveCodeCitationsIn,
  type CodeProbe,
} from './codeProbe.js';
import { chunkFingerprint } from './docDigest.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { readInstallation } from './installation.js';
import { classifyKnowledgePath } from './knowledge.js';
import { recordCompileAttempt } from './knowledgeMetrics.js';
import { redactText } from './projectKey.js';
import { requireProject } from './projects.js';

export const TOPIC_PROMPT_VERSION = 'topic-wiki-v4';
export const DETERMINISTIC_OUTLINE_VERSION = 'deterministic-v1';

export type EvidenceRole = 'current' | 'proposal' | 'history';
export type TopicVerification = 'unverified' | 'verified' | 'conflicted';

export const DEFAULT_PROMPT_CHARS = 12_000;

export interface TopicEvidenceRef {
  sourceId: number;
  ordinal: number;
  role?: EvidenceRole;
  note?: string;
}

export interface TopicEvidence {
  sourceId: number;
  ordinal: number;
  role: EvidenceRole;
  note?: string;
  path: string;
  heading: string;
  chunkDigest: string;
  fresh: boolean;
}

export interface TopicView {
  id: number;
  projectKey: string;
  topicKey: string;
  title: string;
  summary: string | null;
  verification: TopicVerification;
  conflictNote: string | null;
  promptVersion: string | null;
  generatedBy: string | null;
  generatedAt: string | null;
  evidenceCount: number;
  staleEvidence: number;
  newEvidence: number;
  codeRefs: number;
  staleCode: number;
  summaryStale: boolean;
  needsCompile: boolean;
  updatedAt: string;
}

function cleanSlug(raw: string): string {
  return raw
    .replace(/\.(?:md|mdx|markdown)$/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}-/, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

export function evidenceRoleOfPath(path: string): EvidenceRole {
  const norm = path.replace(/\\/g, '/').toLowerCase();
  if (
    norm.includes('/archive/') ||
    norm.includes('changelog') ||
    norm.includes('/history/') ||
    norm.includes('postmortem')
  ) {
    return 'history';
  }
  if (
    norm.includes('/rfcs/') ||
    norm.includes('/rfc/') ||
    norm.includes('proposal') ||
    norm.startsWith('openspec/changes/') ||
    norm.startsWith('.planning/')
  ) {
    return 'proposal';
  }
  return 'current';
}

export function historyKeyOfPath(path: string): string | null {
  const norm = path.replace(/\\/g, '/');
  if (/^(?:CHANGELOG|HISTORY)\.md$/i.test(norm)) return 'history:changelog';
  const archive = /^openspec\/changes\/archive\/([^/]+)\//i.exec(norm);
  if (archive?.[1]) return `change:${cleanSlug(archive[1])}`;
  return null;
}

/**
 * Universal OSS documentation path -> topic target mapper.
 */
export function topicTargetOfPath(
  path: string,
): { key: string; slug: string; title: string; role: EvidenceRole } | null {
  const norm = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (classifyKnowledgePath(norm) === 'vendor') return null;

  // 1. Root project overview, architecture, and agent instructions
  if (/^(?:README(?:\.[A-Za-z-]+)?|ARCHITECTURE|CONTRIBUTING|CLAUDE|AGENTS)\.md$/i.test(norm)) {
    return {
      key: 'overview:project',
      slug: 'project',
      title: 'Project Overview & Architecture',
      role: 'current',
    };
  }

  // 2. ADR / RFC documents (`docs/adr/0001-sqlite-wal.md`, `docs/rfcs/plugin-spi.md`)
  const adrMatch = /^docs\/(?:adr|adrs|rfc|rfcs)\/([^/]+)\.mdx?$/i.exec(norm);
  if (adrMatch?.[1] && !/^index|readme$/i.test(adrMatch[1])) {
    const slug = cleanSlug(adrMatch[1]);
    if (slug) {
      return {
        key: `adr:${slug}`,
        slug,
        title: `ADR / RFC: ${slug}`,
        role: norm.toLowerCase().includes('rfc') ? 'proposal' : 'current',
      };
    }
  }

  // 3. `docs/features/<slug>.md` or `docs/features/<slug>/...`
  const featMatch = /^docs\/features\/([^/]+)(?:\/|\.mdx?$)/i.exec(norm);
  if (featMatch?.[1]) {
    const slug = cleanSlug(featMatch[1]);
    if (slug) {
      return {
        key: `feature:${slug}`,
        slug,
        title: `Feature: ${slug}`,
        role: 'current',
      };
    }
  }

  // 4. OpenSpec specs & changes
  const specMatch = /^openspec\/specs\/([^/]+)\/spec\.md$/i.exec(norm);
  if (specMatch?.[1]) {
    const slug = cleanSlug(specMatch[1]);
    return {
      key: `capability:${slug}`,
      slug,
      title: `Capability: ${slug}`,
      role: 'current',
    };
  }
  const changeMatch = /^openspec\/changes\/(?:archive\/)?([^/]+)\//i.exec(norm);
  if (changeMatch?.[1]) {
    const slug = cleanSlug(changeMatch[1]);
    return {
      key: `change:${slug}`,
      slug,
      title: `Change: ${slug}`,
      role: norm.includes('/archive/') ? 'history' : 'proposal',
    };
  }

  // 5. Monorepo package READMEs (`packages/foo/README.md`, `crates/bar/README.md`, `apps/web/README.md`)
  const monoMatch = /^(?:packages|apps|crates|services|modules)\/([^/]+)\/README(?:\.[A-Za-z-]+)?\.md$/i.exec(
    norm,
  );
  if (monoMatch?.[1]) {
    const slug = cleanSlug(monoMatch[1]);
    if (slug) {
      return {
        key: `package:${slug}`,
        slug,
        title: `Package: ${monoMatch[1]}`,
        role: 'current',
      };
    }
  }

  // 6. Sectioned docs `docs/<section>/...`
  const docSection = /^docs\/([^/]+)\/(.+)\.mdx?$/i.exec(norm);
  if (docSection?.[1]) {
    const slug = cleanSlug(docSection[1]);
    if (slug) {
      return {
        key: `docs:${slug}`,
        slug,
        title: `Docs: ${docSection[1]}`,
        role: evidenceRoleOfPath(norm),
      };
    }
  }

  // 7. Standalone `docs/<topic>.md`
  const docFile = /^docs\/([^/]+)\.mdx?$/i.exec(norm);
  if (docFile?.[1]) {
    const slug = cleanSlug(docFile[1]);
    if (slug) {
      return {
        key: `docs:${slug}`,
        slug,
        title: `Docs: ${slug}`,
        role: evidenceRoleOfPath(norm),
      };
    }
  }

  return null;
}

export function evidenceSetDigest(refs: TopicEvidenceRef[]): string {
  const sorted = [...refs].sort(
    (a, b) => a.sourceId - b.sourceId || a.ordinal - b.ordinal,
  );
  const hash = createHash('sha256');
  for (const ref of sorted) {
    hash.update(`${ref.sourceId}:${ref.ordinal}:${ref.role ?? 'current'}\n`);
  }
  return hash.digest('hex').slice(0, 32);
}

interface TopicRow {
  id: number;
  project_id: number;
  project_key: string;
  topic_key: string;
  title: string;
  summary: string | null;
  summary_digest: string | null;
  code_digest: string | null;
  verification: TopicVerification;
  conflict_note: string | null;
  prompt_version: string | null;
  generated_by: string | null;
  generated_at: string | null;
  created_at: string;
  updated_at: string;
}

function loadTopicEvidence(db: Db, topicId: number): TopicEvidence[] {
  const rows = db
    .prepare<{
      source_id: number;
      ordinal: number;
      chunk_digest: string;
      role: EvidenceRole;
      note: string | null;
      path: string | null;
      state: string;
      heading: string | null;
      body: string | null;
    }>(
      `SELECT e.source_id, e.ordinal, e.chunk_digest, e.role, e.note,
              s.path, s.state, c.heading, c.body
         FROM knowledge_topic_evidence e
         JOIN source s ON s.id = e.source_id
         LEFT JOIN doc_chunk c ON c.source_id = e.source_id AND c.ordinal = e.ordinal
        WHERE e.topic_id = ?
        ORDER BY s.path, e.ordinal`,
    )
    .all(topicId);

  return rows.map((r) => {
    const currentDigest =
      r.heading !== null && r.body !== null ? chunkFingerprint(r.heading, r.body) : '';
    const fresh = r.state === 'available' && currentDigest !== '' && currentDigest === r.chunk_digest;
    return {
      sourceId: r.source_id,
      ordinal: r.ordinal,
      role: r.role,
      ...(r.note ? { note: r.note } : {}),
      path: r.path ?? '',
      heading: r.heading ?? `(section ${r.ordinal})`,
      chunkDigest: r.chunk_digest,
      fresh,
    };
  });
}

function countStaleCodeRefs(db: Db, topicId: number): { total: number; stale: number } {
  const rows = db
    .prepare<{
      path: string;
      file_digest: string;
      checkout_path: string;
      local_path: string | null;
      device_id: string | null;
    }>(
      `SELECT r.path, r.file_digest, c.path AS checkout_path, c.local_path, c.device_id
         FROM knowledge_topic_code_ref r
         JOIN checkout c ON c.id = r.checkout_id
        WHERE r.topic_id = ?`,
    )
    .all(topicId);
  let stale = 0;
  for (const row of rows) {
    const root = row.local_path ?? (row.device_id ? null : row.checkout_path);
    if (!root) continue;
    const current = fileDigest(root, row.path);
    if (!current || current !== row.file_digest) stale += 1;
  }
  return { total: rows.length, stale };
}

function computeEvidenceFullDigestFromLoaded(evidence: TopicEvidence[]): string {
  const hash = createHash('sha256');
  for (const e of evidence) {
    hash.update(`${e.sourceId}:${e.ordinal}:${e.chunkDigest}:${e.role}\n`);
  }
  return hash.digest('hex');
}

function computeEvidenceDigestFromLoaded(evidence: TopicEvidence[]): string {
  return computeEvidenceFullDigestFromLoaded(evidence).slice(0, 32);
}

/**
 * Synthesize a Zero-LLM deterministic structured chapter outline from fresh `doc_chunk` rows
 * so topics are immediately useful out-of-the-box without requiring any remote LLM credentials!
 */
export function synthesizeDeterministicTopicOutline(
  db: Db,
  topicId: number,
  now: string = nowIso(),
): string | null {
  const rows = db
    .prepare<{
      source_id: number;
      ordinal: number;
      chunk_digest: string;
      role: EvidenceRole;
      path: string;
      heading: string;
      body: string;
    }>(
      `SELECT e.source_id, e.ordinal, e.chunk_digest, e.role, s.path, c.heading, c.body
         FROM knowledge_topic_evidence e
         JOIN source s ON s.id = e.source_id
         JOIN doc_chunk c ON c.source_id = e.source_id AND c.ordinal = e.ordinal
        WHERE e.topic_id = ? AND s.state = 'available'
        ORDER BY CASE e.role WHEN 'current' THEN 0 WHEN 'proposal' THEN 1 ELSE 2 END,
                 s.path ASC, e.ordinal ASC
        LIMIT 16`,
    )
    .all(topicId);

  if (rows.length === 0) return null;

  const lines: string[] = [];
  for (const row of rows) {
    const firstLine =
      row.body
        .split('\n')
        .map((l) => l.replace(/^#+\s*/, '').trim())
        .find((l) => l.length > 8 && l !== row.heading.trim()) ?? '';
    const summarySentence = firstLine ? ` — ${redactText(firstLine).slice(0, 140)}` : '';
    const roleBadge = row.role !== 'current' ? ` (${row.role})` : '';
    lines.push(
      `- [${row.path}#c${row.ordinal}]${roleBadge} **${redactText(row.heading).slice(0, 80)}**${summarySentence}`,
    );
  }

  const outline = lines.join('\n').slice(0, 4000);
  const loaded = loadTopicEvidence(db, topicId);
  const digest = computeEvidenceDigestFromLoaded(loaded);

  db.prepare(
    `UPDATE knowledge_topic
        SET summary = ?,
            summary_digest = ?,
            verification = 'unverified',
            prompt_version = ?,
            generated_by = 'deterministic_outline',
            generated_at = ?,
            updated_at = ?
      WHERE id = ?`,
  ).run(outline, digest, DETERMINISTIC_OUTLINE_VERSION, now, now, topicId);

  return outline;
}

function buildTopicView(db: Db, row: TopicRow): { view: TopicView; evidence: TopicEvidence[] } {
  const evidence = loadTopicEvidence(db, row.id);
  const staleEvidence = evidence.filter((e) => !e.fresh).length;
  const codeStats = countStaleCodeRefs(db, row.id);
  const currentFullDigest = computeEvidenceFullDigestFromLoaded(evidence);
  const currentDigest = currentFullDigest.slice(0, 32);
  // Accept both current 32-char prefixes and legacy 64-char full SHA-256 digests migrated from earlier versions.
  const digestMatches =
    row.summary_digest === currentDigest || row.summary_digest === currentFullDigest;
  const summaryStale =
    row.summary !== null && (staleEvidence > 0 || codeStats.stale > 0 || !digestMatches);
  const isDeterministic = row.generated_by === 'deterministic_outline';
  const needsCompile = row.summary === null || summaryStale || isDeterministic;

  return {
    view: {
      id: row.id,
      projectKey: row.project_key,
      topicKey: row.topic_key,
      title: row.title,
      summary: row.summary,
      verification: row.verification,
      conflictNote: row.conflict_note,
      promptVersion: row.prompt_version,
      generatedBy: row.generated_by,
      generatedAt: row.generated_at,
      evidenceCount: evidence.length,
      staleEvidence,
      newEvidence: 0,
      codeRefs: codeStats.total,
      staleCode: codeStats.stale,
      summaryStale,
      needsCompile,
      updatedAt: row.updated_at,
    },
    evidence,
  };
}

export function listTopics(db: Db, projectKey: string): TopicView[] {
  const project = requireProject(db, projectKey);
  const rows = db
    .prepare<TopicRow>(
      `SELECT t.*, p.project_key
         FROM knowledge_topic t JOIN project p ON p.id = t.project_id
        WHERE t.project_id = ?
        ORDER BY t.topic_key ASC`,
    )
    .all(project.id);
  return rows.map((row) => buildTopicView(db, row).view);
}

export function showTopic(db: Db, topicId: number): TopicView & { evidence: TopicEvidence[] } {
  const row = db
    .prepare<TopicRow>(
      `SELECT t.*, p.project_key
         FROM knowledge_topic t JOIN project p ON p.id = t.project_id
        WHERE t.id = ?`,
    )
    .get(topicId);
  if (!row) throw new NotFoundError(`Knowledge topic #${topicId} not found`);
  const { view, evidence } = buildTopicView(db, row);
  return { ...view, evidence };
}

export interface ProposeReport {
  projects: number;
  topics: number;
  created: number;
  errors: Array<{ project: string; error: string }>;
}

export function proposeTopics(
  db: Db,
  projectKey: string,
  options: { synthesizeDeterministic?: boolean } = {},
): { topics: number; created: number } {
  const project = requireProject(db, projectKey);
  const sources = canonicalDocSources(db, project.id, { requireBody: true, requireChunks: true });
  const grouped = new Map<
    string,
    {
      title: string;
      chunks: Array<{ sourceId: number; ordinal: number; chunkDigest: string; role: EvidenceRole }>;
    }
  >();

  for (const src of sources) {
    const target = topicTargetOfPath(src.path);
    if (!target) continue;
    const chunks = db
      .prepare<{ ordinal: number; heading: string; body: string }>(
        'SELECT ordinal, heading, body FROM doc_chunk WHERE source_id = ? ORDER BY ordinal LIMIT 20',
      )
      .all(src.id);
    if (chunks.length === 0) continue;

    const bucket = grouped.get(target.key) ?? { title: target.title, chunks: [] };
    for (const ch of chunks) {
      bucket.chunks.push({
        sourceId: src.id,
        ordinal: ch.ordinal,
        chunkDigest: chunkFingerprint(ch.heading, ch.body),
        role: target.role,
      });
    }
    grouped.set(target.key, bucket);
  }

  let created = 0;
  const now = nowIso();

  withTx(db, () => {
    for (const [topicKey, data] of grouped) {
      const existing = db
        .prepare<{ id: number; summary: string | null; generated_by: string | null }>(
          'SELECT id, summary, generated_by FROM knowledge_topic WHERE project_id = ? AND topic_key = ?',
        )
        .get(project.id, topicKey);

      let topicId: number;
      if (existing) {
        topicId = existing.id;
      } else {
        const res = db
          .prepare(
            `INSERT INTO knowledge_topic (
               project_id, topic_key, title, verification, created_at, updated_at
             ) VALUES (?, ?, ?, 'unverified', ?, ?)`,
          )
          .run(project.id, topicKey, data.title, now, now);
        topicId = Number(res.lastInsertRowid);
        created += 1;
      }

      db.prepare('DELETE FROM knowledge_topic_evidence WHERE topic_id = ?').run(topicId);
      const insertEv = db.prepare(
        `INSERT INTO knowledge_topic_evidence (
           topic_id, source_id, ordinal, chunk_digest, role, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const ch of data.chunks.slice(0, 30)) {
        insertEv.run(topicId, ch.sourceId, ch.ordinal, ch.chunkDigest, ch.role, now);
      }

      // Zero-LLM Ready: auto-populate deterministic outline if no LLM summary exists (or refresh existing deterministic outline)
      if (
        options.synthesizeDeterministic !== false &&
        (!existing?.summary || existing.generated_by === 'deterministic_outline')
      ) {
        synthesizeDeterministicTopicOutline(db, topicId, now);
      }
    }
  });

  return { topics: grouped.size, created };
}

export function autoProposeTopics(
  db: Db,
  projectKeys?: string[],
): ProposeReport {
  const keys =
    projectKeys && projectKeys.length > 0
      ? projectKeys
      : db
          .prepare<{ project_key: string }>('SELECT project_key FROM project WHERE archived = 0')
          .all()
          .map((r) => r.project_key);

  let topics = 0;
  let created = 0;
  const errors: Array<{ project: string; error: string }> = [];

  for (const key of keys) {
    try {
      const res = proposeTopics(db, key);
      topics += res.topics;
      created += res.created;
    } catch (error) {
      errors.push({
        project: key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { projects: keys.length, topics, created, errors };
}

export interface TopicPrompt {
  topicId: number;
  projectKey: string;
  topicKey: string;
  title: string;
  promptVersion: string;
  evidenceDigest: string;
  codeProbe: CodeProbe;
  messages: LlmMessage[];
}

export function buildTopicPrompt(
  db: Db,
  topicId: number,
  options: { maxChars?: number } = {},
): TopicPrompt {
  const row = db
    .prepare<TopicRow>(
      `SELECT t.*, p.project_key
         FROM knowledge_topic t JOIN project p ON p.id = t.project_id
        WHERE t.id = ?`,
    )
    .get(topicId);
  if (!row) throw new NotFoundError(`Topic #${topicId} not found`);

  const evidence = loadTopicEvidence(db, topicId);
  const maxChars = Math.min(Math.max(options.maxChars ?? DEFAULT_PROMPT_CHARS, 1000), 40_000);

  const bodies: string[] = [];
  const sectionLines: string[] = [];
  let usedChars = 0;
  for (const ev of evidence) {
    const chunk = db
      .prepare<{ heading: string; body: string }>(
        'SELECT heading, body FROM doc_chunk WHERE source_id = ? AND ordinal = ?',
      )
      .get(ev.sourceId, ev.ordinal);
    if (!chunk) continue;
    bodies.push(chunk.body);
    const block = `[s${ev.sourceId}:c${ev.ordinal}] (${ev.role}) ${ev.path} :: ${chunk.heading}\n${chunk.body}`;
    if (usedChars + block.length > maxChars) break;
    sectionLines.push(block);
    usedChars += block.length;
  }

  const probe = probeTopicCode(db, {
    topicId: row.id,
    projectId: row.project_id,
    topicKey: row.topic_key,
    title: row.title,
    bodies,
  });

  const clueLines = probe.clues.map((c) => `- [code:${c.path}:${c.line}] ${c.text}`);
  const userContent = [
    `Project: ${row.project_key}`,
    `Topic: ${row.title} (${row.topic_key})`,
    '',
    '## Documentation Evidence',
    ...sectionLines,
    ...(clueLines.length > 0 ? ['', '## Source Code Clues', ...clueLines] : []),
  ].join('\n');

  assertSafeForLlm(userContent, `topic #${topicId}`);

  const systemPrompt = [
    'You compile concise, evidence-backed engineering Wiki topics for NavMark.',
    'Cite doc chunks as [s<sourceId>:c<ordinal>] and verified source lines as [code:<path>:<line>].',
    'Never output fenced code blocks or invent paths not present in the evidence.',
  ].join('\n');

  return {
    topicId: row.id,
    projectKey: row.project_key,
    topicKey: row.topic_key,
    title: row.title,
    promptVersion: TOPIC_PROMPT_VERSION,
    evidenceDigest: computeEvidenceDigestFromLoaded(evidence),
    codeProbe: probe,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
  };
}

function topicCompilePriority(topic: TopicView): number {
  if (topic.summaryStale) return 0;
  if (topic.summary === null) return 1;
  return 2;
}

export function topicQueue(
  db: Db,
  options: { projectKey?: string; limit?: number } = {},
): TopicView[] {
  const keys = options.projectKey
    ? [options.projectKey]
    : db
        .prepare<{ project_key: string }>('SELECT project_key FROM project WHERE archived = 0')
        .all()
        .map((r) => r.project_key);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  return keys
    .flatMap((k) => listTopics(db, k))
    .filter((t) => t.needsCompile)
    .sort(
      (a, b) =>
        topicCompilePriority(a) - topicCompilePriority(b) ||
        a.updatedAt.localeCompare(b.updatedAt) ||
        a.id - b.id,
    )
    .slice(0, limit);
}

export interface TopicWriteResult {
  ok: boolean;
  topic?: TopicView;
  error?: string;
}

class TopicFenceError extends Error {
  readonly code: 'evidence_changed' | 'topic_changed';
  constructor(code: 'evidence_changed' | 'topic_changed', message: string) {
    super(message);
    this.code = code;
  }
}

export function recordTopicSummary(
  db: Db,
  topicId: number,
  input: {
    summary: string;
    verification?: TopicVerification;
    conflictNote?: string | null;
    generatedBy?: string;
    assertFence?: () => void;
    refreshLiveEvidenceDigests?: boolean;
  },
): TopicWriteResult {
  const row = db
    .prepare<TopicRow>(
      `SELECT t.*, p.project_key
         FROM knowledge_topic t JOIN project p ON p.id = t.project_id
        WHERE t.id = ?`,
    )
    .get(topicId);
  if (!row) return { ok: false, error: `Topic #${topicId} does not exist` };

  const actor = input.generatedBy ?? 'ai:cli';
  const cleanSummary = redactText(input.summary).trim();
  if (!cleanSummary) {
    recordCompileAttempt(db, { topicId, ok: false, error: 'Empty topic summary', actor });
    return { ok: false, error: 'Topic summary cannot be empty' };
  }

  try {
    assertSafeForLlm(cleanSummary, `topic #${topicId} output`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    recordCompileAttempt(db, { topicId, ok: false, error: msg, actor });
    return { ok: false, error: msg };
  }

  const evidence = loadTopicEvidence(db, topicId);
  const verification: TopicVerification = input.verification ?? 'unverified';
  if (verification === 'verified' && !evidence.some((e) => e.role === 'current')) {
    const err = 'Proposal-only topics without current evidence cannot be marked verified';
    recordCompileAttempt(db, { topicId, ok: false, error: err, actor });
    return { ok: false, error: err };
  }
  if (verification === 'conflicted' && !input.conflictNote?.trim()) {
    const err = 'Conflicted topics require a conflictNote';
    recordCompileAttempt(db, { topicId, ok: false, error: err, actor });
    return { ok: false, error: err };
  }

  const citations = parseCodeCitations(cleanSummary);
  if (verification === 'verified' && citations.length === 0) {
    const err = 'Verified topics require at least one [code:path:line] citation';
    recordCompileAttempt(db, { topicId, ok: false, error: err, actor });
    return { ok: false, error: err };
  }

  const resolvedCode =
    citations.length > 0
      ? resolveCodeCitationsIn(db, row.project_id, citations)
      : { refs: [], roots: [], error: null };
  if (resolvedCode.error) {
    recordCompileAttempt(db, { topicId, ok: false, error: resolvedCode.error, actor });
    return { ok: false, error: resolvedCode.error };
  }

  let evidenceDigest = computeEvidenceDigestFromLoaded(evidence);
  const cDigest = resolvedCode.refs.length > 0 ? codeRefsDigest(resolvedCode.refs) : null;
  const now = nowIso();

  withTx(db, () => {
    input.assertFence?.();
    if (input.refreshLiveEvidenceDigests) {
      const liveChunks = db
        .prepare<{ source_id: number; ordinal: number; heading: string; body: string }>(
          `SELECT e.source_id, e.ordinal, c.heading, c.body
             FROM knowledge_topic_evidence e
             JOIN doc_chunk c ON c.source_id = e.source_id AND c.ordinal = e.ordinal
            WHERE e.topic_id = ?`,
        )
        .all(topicId);
      const updateEvDigest = db.prepare(
        'UPDATE knowledge_topic_evidence SET chunk_digest = ? WHERE topic_id = ? AND source_id = ? AND ordinal = ?',
      );
      for (const ch of liveChunks) {
        updateEvDigest.run(chunkFingerprint(ch.heading, ch.body), topicId, ch.source_id, ch.ordinal);
      }
      evidenceDigest = computeEvidenceDigestFromLoaded(loadTopicEvidence(db, topicId));
    }
    db.prepare('DELETE FROM knowledge_topic_code_ref WHERE topic_id = ?').run(topicId);
    const insertCode = db.prepare(
      `INSERT INTO knowledge_topic_code_ref (
         topic_id, checkout_id, path, line, file_digest, commit_sha, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const ref of resolvedCode.refs) {
      const rootMeta = resolvedCode.roots.find(
        (r) => r.projectKey === ref.projectKey && r.checkoutId === ref.checkoutId,
      );
      insertCode.run(
        topicId,
        ref.checkoutId,
        ref.path,
        ref.line,
        ref.fileDigest,
        rootMeta?.commitSha ?? null,
        now,
      );
    }

    db.prepare(
      `UPDATE knowledge_topic
          SET summary = ?,
              summary_digest = ?,
              code_digest = ?,
              verification = ?,
              conflict_note = ?,
              prompt_version = ?,
              generated_by = ?,
              generated_at = ?,
              updated_at = ?
        WHERE id = ?`,
    ).run(
      cleanSummary,
      evidenceDigest,
      cDigest,
      verification,
      input.conflictNote?.trim() || null,
      TOPIC_PROMPT_VERSION,
      actor,
      now,
      now,
      topicId,
    );
  });

  recordCompileAttempt(db, {
    topicId,
    ok: true,
    verification,
    codeRefs: resolvedCode.refs.length,
    actor,
  });
  return { ok: true, topic: showTopic(db, topicId) };
}

export interface TopicRecompileResult {
  ok: boolean;
  topic?: TopicView;
  code?:
    | 'ai_disabled'
    | 'no_evidence'
    | 'evidence_changed'
    | 'topic_changed'
    | 'budget_exceeded'
    | 'compile_failed';
  error?: string;
}

function topicStateFingerprint(db: Db, topicId: number): string | null {
  const row = db
    .prepare<{
      summary: string | null;
      summary_digest: string | null;
      verification: string;
      conflict_note: string | null;
      generated_by: string | null;
      generated_at: string | null;
      updated_at: string;
    }>(
      `SELECT summary, summary_digest, verification, conflict_note, generated_by, generated_at, updated_at
         FROM knowledge_topic
        WHERE id = ?`,
    )
    .get(topicId);
  if (!row) return null;
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify([
      row.summary ?? null,
      row.summary_digest ?? null,
      row.verification,
      row.conflict_note ?? null,
      row.generated_by ?? null,
      row.generated_at ?? null,
      row.updated_at,
    ]),
  );
  return hash.digest('hex').slice(0, 32);
}

function liveEvidenceDigest(db: Db, topicId: number): string {
  const rows = db
    .prepare<{
      source_id: number;
      ordinal: number;
      role: string;
      state: string;
      heading: string | null;
      body: string | null;
    }>(
      `SELECT e.source_id, e.ordinal, e.role, s.state, c.heading, c.body
         FROM knowledge_topic_evidence e
         JOIN source s ON s.id = e.source_id
         LEFT JOIN doc_chunk c ON c.source_id = e.source_id AND c.ordinal = e.ordinal
        WHERE e.topic_id = ?
        ORDER BY e.source_id, e.ordinal`,
    )
    .all(topicId);
  const hash = createHash('sha256');
  for (const r of rows) {
    const liveFp = r.heading !== null && r.body !== null ? chunkFingerprint(r.heading, r.body) : '';
    hash.update(`${r.source_id}:${r.ordinal}:${r.role}:${r.state}:${liveFp}\n`);
  }
  return hash.digest('hex').slice(0, 32);
}

export async function recompileTopicWithAi(
  db: Db,
  topicId: number,
  options: {
    transport?: LlmTransport;
    model?: string;
    actor?: string;
    timeoutMs?: number;
    assertFence?: () => void;
  } = {},
): Promise<TopicRecompileResult> {
  options.assertFence?.();
  const prompt = buildTopicPrompt(db, topicId);
  const initialEvidence = loadTopicEvidence(db, topicId);
  if (initialEvidence.length === 0) {
    return {
      ok: false,
      code: 'no_evidence',
      error: 'No source documentation evidence attached to this topic; update docs or re-scan first.',
    };
  }
  const initialLiveDigest = liveEvidenceDigest(db, topicId);
  const initialTopicFp = topicStateFingerprint(db, topicId);

  let transport = options.transport;
  let model = options.model;
  if (!transport) {
    const installAi = readInstallation().config?.ai;
    const cfg = installAi
      ? aiConfigOf(installAi, {
          source: 'navmark_brain',
          feature: 'knowledge_topic',
          targetRef: `topic:${topicId}`,
          sink: createDatabaseTelemetrySink(db),
        })
      : null;
    if (!cfg) {
      return {
        ok: false,
        code: 'ai_disabled',
        error: 'AI is not configured; enable an OpenAI-compatible provider in System Settings to recompile topics.',
      };
    }
    transport = createAiTransport({ ...cfg, timeoutMs: options.timeoutMs ?? 60_000 });
    model = model ?? cfg.model;
  }

  let generatedText: string;
  let generatedModel = model ?? 'ai';
  try {
    const res = await transport({
      model: generatedModel,
      messages: prompt.messages,
      maxTokens: 4096,
    });
    generatedText = res.text;
    if (res.model) generatedModel = res.model;
  } catch (err) {
    if (err instanceof TokenBudgetExceededError) {
      return { ok: false, code: 'budget_exceeded', error: err.message };
    }
    const msg = err instanceof Error ? redactText(err.message) : 'Topic recompilation failed';
    recordCompileAttempt(db, { topicId, ok: false, error: msg, actor: options.actor ?? 'ai:recompile' });
    return { ok: false, code: 'compile_failed', error: msg };
  }

  const assertConcurrentFence = (): void => {
    options.assertFence?.();
    if (liveEvidenceDigest(db, topicId) !== initialLiveDigest) {
      throw new TopicFenceError(
        'evidence_changed',
        'Source evidence changed while regenerating; existing topic content was kept. Please retry.',
      );
    }
    if (topicStateFingerprint(db, topicId) !== initialTopicFp) {
      throw new TopicFenceError(
        'topic_changed',
        'Topic was updated or marked conflicted elsewhere while regenerating; newer content was kept. Please retry.',
      );
    }
  };

  // Early fence check before running validation/compile audit so concurrent updates return 409 cleanly.
  try {
    assertConcurrentFence();
  } catch (err) {
    if (err instanceof TopicFenceError) {
      return { ok: false, code: err.code, error: err.message };
    }
    throw err;
  }

  const latestEvidence = loadTopicEvidence(db, topicId);
  const citations = parseCodeCitations(generatedText);
  const hasCurrentEvidence = latestEvidence.some((e) => e.role === 'current');
  const verification: TopicVerification =
    citations.length > 0 && hasCurrentEvidence ? 'verified' : 'unverified';

  let writeRes: TopicWriteResult;
  try {
    writeRes = recordTopicSummary(db, topicId, {
      summary: generatedText,
      verification,
      generatedBy: options.actor ?? `ai:${generatedModel}`,
      assertFence: assertConcurrentFence,
      refreshLiveEvidenceDigests: true,
    });
  } catch (err) {
    if (err instanceof TopicFenceError) {
      return { ok: false, code: err.code, error: err.message };
    }
    throw err;
  }
  if (!writeRes.ok || !writeRes.topic) {
    return {
      ok: false,
      code: 'compile_failed',
      error: writeRes.error ?? 'Generated topic summary failed validation; existing content was kept.',
    };
  }
  return { ok: true, topic: writeRes.topic };
}

export interface TopicRecompileBatchResult {
  topicId: number;
  projectKey: string;
  title: string;
  ok: boolean;
  code?: TopicRecompileResult['code'];
  skipped?: boolean;
  error?: string;
}

export interface TopicRecompileBatchReport {
  attempted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  budgetExceeded: boolean;
  results: TopicRecompileBatchResult[];
}

const DEFAULT_TOPIC_RETRY_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;

export async function runTopicRecompiles(
  db: Db,
  options: {
    transport?: LlmTransport;
    model?: string;
    actor?: string;
    projectKey?: string;
    projectKeys?: readonly string[];
    limit?: number;
    retryCooldownMs?: number;
    timeoutMs?: number;
    now?: Date;
    assertFence?: () => void;
  } = {},
): Promise<TopicRecompileBatchReport> {
  const limit = Math.min(Math.max(options.limit ?? 15, 0), 200);
  const report: TopicRecompileBatchReport = {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    budgetExceeded: false,
    results: [],
  };
  if (limit === 0) return report;

  const keys = options.projectKey
    ? [options.projectKey]
    : options.projectKeys
      ? [...options.projectKeys]
      : db
          .prepare<{ project_key: string }>('SELECT project_key FROM project WHERE archived = 0')
          .all()
          .map((r) => r.project_key);
  if (keys.length === 0) return report;

  const unavailableTopicIds = new Set(
    db
      .prepare<{ topic_id: number }>(
        `SELECT DISTINCT e.topic_id
           FROM knowledge_topic_evidence e
           JOIN source s ON s.id = e.source_id
           LEFT JOIN doc_chunk c ON c.source_id = e.source_id AND c.ordinal = e.ordinal
          WHERE s.state != 'available' OR c.id IS NULL`,
      )
      .all()
      .map((r) => r.topic_id),
  );

  const latestAttempts = new Map(
    db
      .prepare<{ topic_id: number; ok: number; created_at: string }>(
        `SELECT a.topic_id, a.ok, a.created_at
           FROM knowledge_compile_attempt a
           JOIN (
             SELECT topic_id, MAX(id) AS max_id
               FROM knowledge_compile_attempt
              GROUP BY topic_id
           ) latest ON latest.max_id = a.id`,
      )
      .all()
      .map((r) => [r.topic_id, r]),
  );

  const nowMs = (options.now ?? new Date()).getTime();
  const retryCooldownMs = Math.max(options.retryCooldownMs ?? DEFAULT_TOPIC_RETRY_COOLDOWN_MS, 0);

  const candidates = keys
    .flatMap((k) => listTopics(db, k))
    .filter((t) => {
      if (!t.needsCompile || t.evidenceCount === 0) return false;
      if (unavailableTopicIds.has(t.id)) return false;
      const latest = latestAttempts.get(t.id);
      if (latest && latest.ok === 0 && retryCooldownMs > 0) {
        const attemptMs = Date.parse(latest.created_at);
        if (Number.isFinite(attemptMs) && nowMs - attemptMs < retryCooldownMs) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => {
      const tierDiff = topicCompilePriority(a) - topicCompilePriority(b);
      if (tierDiff !== 0) return tierDiff;
      const aAttempt = latestAttempts.get(a.id)?.created_at ?? '';
      const bAttempt = latestAttempts.get(b.id)?.created_at ?? '';
      if (aAttempt !== bAttempt) return aAttempt.localeCompare(bAttempt);
      return a.updatedAt.localeCompare(b.updatedAt) || a.id - b.id;
    })
    .slice(0, limit);

  for (const topic of candidates) {
    options.assertFence?.();
    let res: TopicRecompileResult;
    try {
      res = await recompileTopicWithAi(db, topic.id, {
        ...(options.transport ? { transport: options.transport } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.actor ? { actor: options.actor } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.assertFence ? { assertFence: options.assertFence } : {}),
      });
    } catch (err) {
      if (err instanceof Error && err.message.includes('lease expired')) {
        throw err;
      }
      if (err instanceof TokenBudgetExceededError) {
        report.budgetExceeded = true;
        break;
      }
      const msg = err instanceof Error ? redactText(err.message) : 'Topic recompilation failed';
      recordCompileAttempt(db, {
        topicId: topic.id,
        ok: false,
        error: msg,
        actor: options.actor ?? (options.model ? `ai:${options.model}` : 'ai:recompile'),
      });
      report.attempted += 1;
      report.failed += 1;
      report.results.push({
        topicId: topic.id,
        projectKey: topic.projectKey,
        title: topic.title,
        ok: false,
        code: 'compile_failed',
        error: msg,
      });
      continue;
    }

    if (res.code === 'budget_exceeded') {
      report.budgetExceeded = true;
      break;
    }

    report.attempted += 1;
    if (res.ok) {
      report.succeeded += 1;
      report.results.push({
        topicId: topic.id,
        projectKey: topic.projectKey,
        title: topic.title,
        ok: true,
      });
    } else if (res.code === 'evidence_changed' || res.code === 'topic_changed') {
      report.skipped += 1;
      report.results.push({
        topicId: topic.id,
        projectKey: topic.projectKey,
        title: topic.title,
        ok: false,
        code: res.code,
        skipped: true,
        ...(res.error ? { error: res.error } : {}),
      });
    } else {
      report.failed += 1;
      report.results.push({
        topicId: topic.id,
        projectKey: topic.projectKey,
        title: topic.title,
        ok: false,
        ...(res.code ? { code: res.code } : {}),
        ...(res.error ? { error: res.error } : {}),
      });
    }
  }

  return report;
}

export interface ProjectKnowledgeNav {
  projectKey: string;
  topics: TopicView[];
  unmappedSourcesCount: number;
}

export function projectKnowledgeNav(db: Db, projectKey: string): ProjectKnowledgeNav {
  const project = requireProject(db, projectKey);
  const topics = listTopics(db, project.projectKey);
  const unmapped =
    db
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM source s
          WHERE s.project_id = ? AND s.kind = 'doc' AND s.state = 'available'
            AND NOT EXISTS (SELECT 1 FROM knowledge_topic_evidence e WHERE e.source_id = s.id)`,
      )
      .get(project.id)?.n ?? 0;
  return {
    projectKey: project.projectKey,
    topics,
    unmappedSourcesCount: unmapped,
  };
}
