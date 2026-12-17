/**
 * Database JSON/Markdown export, full dump rebuild with foreign-key verification,
 * and dual-driver online SQLite backup/restore (`VACUUM INTO`).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { openDb, PROJECT_ROOT, readMeta, withTx, type Db } from '../db/index.js';
import { SCHEMA_VERSION } from '../db/schema.js';
import { navmarkHome } from './installation.js';
import { ITEM_STATUS_LABELS, type ItemStatus } from './types.js';

export const DUMP_TABLES = [
  'schema_meta',
  'plugin_kv',
  'collector_device',
  'project',
  'project_relation',
  'project_change',
  'checkout',
  'branch',
  'source',
  'item',
  'deleted_item',
  'item_project',
  'item_branch',
  'item_evidence',
  'item_verification',
  'item_revision',
  'item_execution',
  'bug_origin',
  'item_relation',
  'item_plain_brief',
  'item_history_link',
  'agent_session',
  'managed_worktree',
  'session_harvest',
  'inbox_source_cursor',
  'inbox_event',
  'inbox_signal',
  'inbox_event_link',
  'activity',
  'observation_event',
  'workstream',
  'workstream_member',
  'lifecycle_proposal',
  'attribution',
  'root_cause',
  'rule',
  'rule_evaluation',
  'collect_status',
  'summary_job',
  'idempotency',
] as const;

export type DumpTable = (typeof DUMP_TABLES)[number];

export interface Dump {
  schemaVersion: number;
  exportedAt: string;
  tables: Record<string, Record<string, unknown>[]>;
}

export function dumpDatabase(db: Db, at: string = new Date().toISOString()): Dump {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const tableName of DUMP_TABLES) {
    tables[tableName] = db.prepare<Record<string, unknown>>(`SELECT * FROM ${tableName}`).all();
  }
  return {
    schemaVersion: Number(readMeta(db, 'schema_version') ?? SCHEMA_VERSION),
    exportedAt: at,
    tables,
  };
}

export function exportJson(db: Db, at?: string): string {
  return `${JSON.stringify(dumpDatabase(db, at), null, 2)}\n`;
}

function table(db: Db, sql: string, params: unknown[] = []): Record<string, unknown>[] {
  return db.prepare<Record<string, unknown>>(sql).all(...params);
}

export function exportMarkdown(db: Db, at: string = new Date().toISOString()): string {
  const out: string[] = [];
  out.push('# NavMark Export');
  out.push('');
  out.push(`- Exported at: ${at}`);
  out.push(`- Schema version: ${readMeta(db, 'schema_version') ?? SCHEMA_VERSION}`);
  const statusCounts = table(db, 'SELECT status, COUNT(*) AS n FROM item GROUP BY status');
  out.push(
    `- Items by status: ${statusCounts.map((row) => `${row.status}=${row.n}`).join(', ') || 'none'}`,
  );
  out.push('');

  out.push('## Projects');
  out.push('');
  const projects = table(
    db,
    `SELECT project_key, display_name, alias, archived, pinned,
            (SELECT COUNT(*) FROM item_project ip WHERE ip.project_id = project.id) AS item_count
       FROM project ORDER BY pinned DESC, project_key`,
  );
  if (projects.length === 0) out.push('_No projects registered_');
  for (const project of projects) {
    const alias = project.alias ? ` (alias: ${project.alias})` : '';
    const flags = [project.pinned ? 'pinned' : '', project.archived ? 'archived' : '']
      .filter(Boolean)
      .join(', ');
    out.push(
      `- \`${project.project_key}\` ${project.display_name}${alias} | items: ${project.item_count}${flags ? ` | ${flags}` : ''}`,
    );
  }
  out.push('');

  out.push('## Project Relations');
  out.push('');
  const relations = table(
    db,
    `SELECT s.project_key AS source, t.project_key AS target, r.kind, r.label
       FROM project_relation r
       JOIN project s ON s.id = r.source_project_id
       JOIN project t ON t.id = r.target_project_id
      ORDER BY r.id`,
  );
  if (!relations.length) out.push('_No project relations_');
  for (const relation of relations) {
    out.push(
      `- \`${relation.source}\` (${relation.kind}) -> \`${relation.target}\` | ${relation.label}`,
    );
  }
  out.push('');

  out.push('## Items');
  out.push('');
  const items = table(db, 'SELECT * FROM item ORDER BY status, updated_at DESC, id');
  if (items.length === 0) out.push('_No items_');
  for (const item of items) {
    const statusStr = String(item.status) as ItemStatus;
    out.push(`### ${item.id} ${item.title}`);
    out.push('');
    out.push(
      `- Kind: ${item.kind} | Status: ${ITEM_STATUS_LABELS[statusStr] ?? statusStr} | Priority: P${item.priority} | Version: v${item.version}`,
    );
    if (item.tracker_key) out.push(`- Tracker: ${item.tracker_key}`);
    if (item.description) {
      out.push(`- Description: ${String(item.description).replace(/\n/g, ' ')}`);
    }
    if (item.kind === 'bug' && item.reproduction_steps) {
      out.push(`- Reproduction: ${String(item.reproduction_steps).replace(/\n/g, ' ')}`);
    }
    if (item.acceptance) {
      out.push(`- Acceptance: ${String(item.acceptance).replace(/\n/g, ' ')}`);
    }
    if (item.latest_progress) {
      out.push(`- Latest progress: ${String(item.latest_progress).replace(/\n/g, ' ')}`);
    }
    if (item.blocked_reason) {
      out.push(`- Blocked: ${String(item.blocked_reason).replace(/\n/g, ' ')}`);
    }

    const verifications = table(
      db,
      'SELECT check_name, result, attestation_tier, evidence, checked_at FROM item_verification WHERE item_id = ? ORDER BY updated_at DESC, id DESC',
      [item.id],
    );
    for (const check of verifications) {
      out.push(
        `- Verification [${check.result} / ${check.attestation_tier}]: ${String(check.check_name).replace(/\n/g, ' ')} | ${String(check.evidence ?? 'none').replace(/\n/g, ' ')}`,
      );
    }
    out.push('');
  }

  out.push('## Active Rules');
  out.push('');
  const activeRules = table(db, "SELECT * FROM rule WHERE status = 'active' ORDER BY id");
  if (activeRules.length === 0) out.push('_No active rules_');
  for (const rule of activeRules) {
    out.push(`- **[RULE-${rule.id}] ${rule.title}** | action: ${rule.action}`);
  }
  out.push('');

  return out.join('\n');
}

export function localDate(input: string | Date = new Date()): string {
  const date = typeof input === 'string' ? new Date(input) : input;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function defaultExportDir(at: string | Date = new Date()): string {
  const base = process.env.NAVMARK_HOME?.trim() ? navmarkHome() : PROJECT_ROOT;
  return resolve(base, 'exports', localDate(at));
}

export function writeExport(
  db: Db,
  options: { format?: 'json' | 'md'; dir?: string; at?: string } = {},
): string {
  const at = options.at ?? new Date().toISOString();
  const dir = options.dir ?? defaultExportDir(at);
  const format = options.format ?? 'json';
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `navmark-export-${localDate(at)}.${format}`);
  writeFileSync(
    path,
    format === 'json' ? exportJson(db, at) : exportMarkdown(db, at),
    'utf8',
  );
  return path;
}

export interface RebuildResult {
  path: string;
  counts: Record<string, number>;
  foreignKeyViolations: number;
}

function tableColumns(db: Db, tableName: string): string[] {
  const rows = db.prepare<{ name: string }>(`PRAGMA table_info(${tableName})`).all();
  return rows.map((row) => row.name);
}

export function rebuildFromDump(dumpInput: string | Dump, targetPath: string): RebuildResult {
  const dump: Dump =
    typeof dumpInput === 'string' ? (JSON.parse(dumpInput) as Dump) : dumpInput;
  const db = openDb(targetPath);
  const counts: Record<string, number> = {};

  db.pragma('foreign_keys = OFF');
  try {
    withTx(db, () => {
      for (const tableName of DUMP_TABLES) {
        db.prepare(`DELETE FROM ${tableName}`).run();
        const rows = dump.tables[tableName] ?? [];
        if (rows.length === 0) {
          counts[tableName] = 0;
          continue;
        }
        const columns = tableColumns(db, tableName);
        const usable = columns.filter((column) => rows.some((row) => column in row));
        if (usable.length === 0) {
          counts[tableName] = 0;
          continue;
        }
        const sql = `INSERT INTO ${tableName} (${usable.join(', ')}) VALUES (${usable.map(() => '?').join(', ')})`;
        const stmt = db.prepare(sql);
        for (const row of rows) {
          stmt.run(...usable.map((column) => (row[column] === undefined ? null : row[column])));
        }
        counts[tableName] = rows.length;
      }
    });
  } finally {
    db.pragma('foreign_keys = ON');
  }

  const violations = db.prepare('PRAGMA foreign_key_check').all();
  db.prepare(
    `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(dump.schemaVersion));
  db.close();

  return {
    path: resolve(targetPath),
    counts,
    foreignKeyViolations: violations.length,
  };
}

function assertIntegrityOk(filePath: string): void {
  const check = openDb(filePath, { readonly: true });
  try {
    const result = check.prepare<Record<string, string>>('PRAGMA integrity_check').get();
    const value = result ? Object.values(result)[0] : undefined;
    if (value !== 'ok') {
      throw new Error(`SQLite integrity_check failed: ${value ?? 'unknown'}`);
    }
  } finally {
    check.close();
  }
}

export async function backupDatabase(db: Db, destPath: string): Promise<string> {
  const target = resolve(destPath);
  mkdirSync(dirname(target), { recursive: true });
  await db.backupTo(target);
  assertIntegrityOk(target);
  return target;
}

export async function restoreDatabase(srcPath: string, destPath: string): Promise<string> {
  const target = resolve(destPath);
  mkdirSync(dirname(target), { recursive: true });
  const src = openDb(resolve(srcPath), { readonly: true });
  try {
    await src.backupTo(target);
  } finally {
    src.close();
  }
  assertIntegrityOk(target);
  return target;
}
