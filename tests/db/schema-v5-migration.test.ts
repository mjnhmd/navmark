import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openSqliteDatabase } from '../../src/db/driver.js';
import { migrate, openDb, readMeta, type SqliteDriverKind } from '../../src/db/index.js';
import { SCHEMA_VERSION } from '../../src/db/schema.js';
import { listRelations, saveRelation } from '../../src/domain/graph.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { createRule, listRules, updateRulePropagation } from '../../src/domain/rules.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

describe('Schema v4 -> v5 Migration (Cross-Repo Context Columns)', () => {
  let tempDir = '';
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-v5-mig-'));
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent');
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  for (const driver of DRIVERS) {
    it(`upgrades legacy v4 tables losslessly and idempotently to v5 on ${driver}`, () => {
      const dbPath = join(tempDir, `v4-${driver.replace(':', '-')}.db`);
      const now = '2026-12-25T00:00:00.000Z';

      const rawV4 = openSqliteDatabase(dbPath, { driver });
      rawV4.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '4');
        INSERT INTO schema_meta (key, value) VALUES ('doc_fts_v4_backfilled', '1');

        CREATE TABLE project (
          id INTEGER PRIMARY KEY,
          project_key TEXT NOT NULL UNIQUE,
          host TEXT NOT NULL,
          owner TEXT NOT NULL,
          repo TEXT NOT NULL,
          display_name TEXT NOT NULL,
          alias TEXT,
          archived INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          lifecycle_profile TEXT,
          trusted_commands_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE project_relation (
          id INTEGER PRIMARY KEY,
          source_project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          target_project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('dependency','implementation','workspace_package')),
          label TEXT NOT NULL,
          note TEXT,
          created_at TEXT NOT NULL,
          CHECK (source_project_id <> target_project_id),
          UNIQUE (source_project_id, target_project_id, kind, label)
        );

        CREATE TABLE item (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 2, version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );

        CREATE TABLE item_project (
          item_id TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
          project_id INTEGER NOT NULL REFERENCES project(id),
          note TEXT,
          delivery TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (item_id, project_id)
        );

        CREATE TABLE rule (
          id INTEGER PRIMARY KEY,
          project_key TEXT,
          dimension TEXT NOT NULL DEFAULT 'dom' CHECK (dimension IN ('inv','dom')),
          title TEXT NOT NULL,
          cue TEXT NOT NULL DEFAULT '',
          cue_globs_json TEXT NOT NULL DEFAULT '[]',
          code_refs_json TEXT NOT NULL DEFAULT '[]',
          mechanism TEXT NOT NULL,
          scope TEXT,
          action TEXT NOT NULL,
          confidence TEXT NOT NULL DEFAULT 'low' CHECK (confidence IN ('high','medium','low')),
          status TEXT NOT NULL CHECK (status IN ('candidate','active','retired','superseded')),
          superseded_by INTEGER REFERENCES rule(id),
          source_bugs TEXT NOT NULL DEFAULT '[]',
          evidence TEXT,
          confirmed_by TEXT,
          confirmed_at TEXT,
          injected_count INTEGER NOT NULL DEFAULT 0,
          helped_count INTEGER NOT NULL DEFAULT 0,
          hurt_count INTEGER NOT NULL DEFAULT 0,
          false_trigger_count INTEGER NOT NULL DEFAULT 0,
          in_scope_no_effect_count INTEGER NOT NULL DEFAULT 0,
          confounded_count INTEGER NOT NULL DEFAULT 0,
          last_injected_at TEXT,
          last_helped_at TEXT,
          negative_fingerprint TEXT,
          retired_reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE rule_evaluation (
          id INTEGER PRIMARY KEY,
          rule_id INTEGER NOT NULL REFERENCES rule(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          item_id TEXT REFERENCES item(id) ON DELETE SET NULL,
          mount_tier TEXT NOT NULL CHECK (mount_tier IN ('inline','on_demand_read')),
          cue_score REAL NOT NULL DEFAULT 0,
          actually_read INTEGER NOT NULL DEFAULT 0,
          verdict TEXT NOT NULL DEFAULT 'pending' CHECK (verdict IN ('pending','helped','hurt','no_effect','confounded')),
          evidence TEXT,
          evaluated_at TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (rule_id, session_id)
        );

        INSERT INTO project (id, project_key, host, owner, repo, display_name, created_at, updated_at)
        VALUES
          (1, 'github.com/acme/host-android', 'github.com', 'acme', 'host-android', 'host-android', '${now}', '${now}'),
          (2, 'github.com/acme/flutter-module', 'github.com', 'acme', 'flutter-module', 'flutter-module', '${now}', '${now}');

        INSERT INTO project_relation (source_project_id, target_project_id, kind, label, note, created_at)
        VALUES (1, 2, 'dependency', 'gradle-module', 'android host embeds flutter', '${now}');

        INSERT INTO rule (id, project_key, title, cue, mechanism, action, status, created_at, updated_at)
        VALUES (10, 'github.com/acme/host-android', 'Legacy local rule', 'legacy cue', 'old mechanism', 'old action', 'active', '${now}', '${now}');

        INSERT INTO rule_evaluation (rule_id, session_id, mount_tier, cue_score, actually_read, verdict, created_at)
        VALUES (10, 'sess-v4-1', 'inline', 4.5, 1, 'pending', '${now}');
      `);
      rawV4.close();

      // Upgrade v4 -> v5
      const db = openDb(dbPath, { driver });
      try {
        expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(5);
        expect(readMeta(db, 'schema_version')).toBe(String(SCHEMA_VERSION));

        const ruleCols = db.prepare<{ name: string }>('PRAGMA table_info(rule)').all().map((c) => c.name);
        expect(ruleCols).toContain('propagation');
        const relCols = db
          .prepare<{ name: string }>('PRAGMA table_info(project_relation)')
          .all()
          .map((c) => c.name);
        expect(relCols).toContain('triggers_json');
        const evalCols = db
          .prepare<{ name: string }>('PRAGMA table_info(rule_evaluation)')
          .all()
          .map((c) => c.name);
        expect(evalCols).toContain('is_cross_repo');

        const idxRow = db
          .prepare<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'rule_propagation_status_idx'",
          )
          .get();
        expect(idxRow?.name).toBe('rule_propagation_status_idx');

        // Existing data preserved with safe defaults
        const rules = listRules(db, { status: 'active' });
        expect(rules).toHaveLength(1);
        expect(rules[0]!.propagation).toBe('local');

        const rels = listRelations(db);
        expect(rels).toHaveLength(1);
        expect(rels[0]!.triggers).toEqual([]);

        const evalRow = db
          .prepare<{ is_cross_repo: number }>('SELECT is_cross_repo FROM rule_evaluation WHERE rule_id = 10')
          .get();
        expect(evalRow?.is_cross_repo).toBe(0);

        // Save triggers and verify subsequent saveRelation without triggers preserves them
        const updatedRel = saveRelation(db, {
          sourceProjectKey: 'github.com/acme/host-android',
          targetProjectKey: 'github.com/acme/flutter-module',
          kind: 'dependency',
          label: 'gradle-module',
          triggers: ['permission', 'photo', 'picker'],
        });
        expect(updatedRel.triggers).toEqual(['permission', 'photo', 'picker']);

        const syncedRel = saveRelation(db, {
          sourceProjectKey: 'github.com/acme/host-android',
          targetProjectKey: 'github.com/acme/flutter-module',
          kind: 'dependency',
          label: 'gradle-module',
          note: 'auto-resynced',
        });
        expect(syncedRel.triggers).toEqual(['permission', 'photo', 'picker']);

        // Update propagation and create a new cross_repo rule
        const promoted = updateRulePropagation(db, 10, 'cross_repo');
        expect(promoted.propagation).toBe('cross_repo');

        addProjectByRemote(db, 'https://github.com/acme/extra.git');
        const freshCross = createRule(db, {
          projectKey: 'github.com/acme/extra',
          propagation: 'cross_repo',
          title: 'Cross contract',
          cue: 'camera permission picker',
          mechanism: 'Host strips storage permissions',
          action: 'Use system photo picker',
          status: 'active',
          actor: 'human',
        });
        expect(freshCross.propagation).toBe('cross_repo');
        expect(listRules(db, { status: 'active', propagation: 'cross_repo' }).map((r) => r.id)).toEqual([
          freshCross.id,
          10,
        ]);

        // Re-running migrate() is strictly idempotent
        migrate(db);
        expect(readMeta(db, 'schema_version')).toBe(String(SCHEMA_VERSION));
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        db.close();
      }
    });
  }
});
