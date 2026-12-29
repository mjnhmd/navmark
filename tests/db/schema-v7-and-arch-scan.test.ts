import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openSqliteDatabase, type SqliteDriverKind } from '../../src/db/driver.js';
import { migrate, openDb, PROJECT_ROOT, readMeta, tableExists } from '../../src/db/index.js';
import { SCHEMA_VERSION } from '../../src/db/schema.js';
import {
  ARCH_ANALYZER_VERSION,
  extractModuleSpecifiers,
  isNodeBuiltinSpecifier,
  scanGitCommitArchitecture,
  scanWorkspaceArchitecture,
} from '../../src/indexer/archScan.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

describe('Schema v7 migration & zero-dependency architecture scanner', () => {
  let tempDir: string;
  const origNavHome = process.env.NAVMARK_HOME;
  const origAgentHome = process.env.NAVMARK_AGENT_HOME;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-arch-v7-'));
    process.env.NAVMARK_HOME = join(tempDir, 'navmark-home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent-home');
  });

  afterEach(() => {
    if (origNavHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = origNavHome;
    if (origAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = origAgentHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  for (const driver of DRIVERS) {
    it(`[${driver}] initializes fresh v7 schema and upgrades v6 DB cleanly under SQLITE_DQS=0`, () => {
      const freshPath = join(tempDir, `fresh-${driver.replace(':', '_')}.db`);
      const freshDb = openDb(freshPath, { driver });
      try {
        expect(SCHEMA_VERSION).toBe(7);
        expect(readMeta(freshDb, 'schema_version')).toBe('7');
        expect(tableExists(freshDb, 'arch_snapshot')).toBe(true);
        expect(tableExists(freshDb, 'item_arch_contract')).toBe(true);
        const ruleCols = freshDb
          .prepare<{ name: string }>('PRAGMA table_info(rule)')
          .all()
          .map((c) => c.name);
        expect(ruleCols).toContain('check_spec_json');
      } finally {
        freshDb.close();
      }

      // Simulate minimal v6 DB without check_spec_json or arch tables
      const v6Path = join(tempDir, `v6-${driver.replace(':', '_')}.db`);
      const raw = openSqliteDatabase(v6Path, { driver });
      const now = '2026-12-28T12:00:00.000Z';
      raw.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta VALUES ('schema_version', '6');
        CREATE TABLE project (
          id INTEGER PRIMARY KEY, project_key TEXT NOT NULL UNIQUE,
          host TEXT NOT NULL, owner TEXT NOT NULL, repo TEXT NOT NULL,
          display_name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE checkout (
          id INTEGER PRIMARY KEY, project_id INTEGER REFERENCES project(id),
          kind TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE item (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 2, version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE rule (
          id INTEGER PRIMARY KEY, project_key TEXT, dimension TEXT NOT NULL DEFAULT 'dom',
          title TEXT NOT NULL, cue TEXT NOT NULL DEFAULT '',
          cue_globs_json TEXT NOT NULL DEFAULT '[]', code_refs_json TEXT NOT NULL DEFAULT '[]',
          mechanism TEXT NOT NULL, scope TEXT, action TEXT NOT NULL,
          confidence TEXT NOT NULL DEFAULT 'low', status TEXT NOT NULL,
          superseded_by INTEGER, source_bugs TEXT NOT NULL DEFAULT '[]',
          evidence TEXT, confirmed_by TEXT, confirmed_at TEXT,
          propagation TEXT NOT NULL DEFAULT 'local',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO rule (id, title, mechanism, action, status, created_at, updated_at)
        VALUES (102, 'Read-only sandbox guard', 'no sandbox write', 'disable write tools', 'active', '${now}', '${now}');
      `);
      raw.close();

      const upgraded = openDb(v6Path, { driver });
      try {
        expect(readMeta(upgraded, 'schema_version')).toBe('7');
        expect(tableExists(upgraded, 'arch_snapshot')).toBe(true);
        expect(tableExists(upgraded, 'item_arch_contract')).toBe(true);
        const r102 = upgraded
          .prepare<{ id: number; check_spec_json: string | null }>(
            'SELECT id, check_spec_json FROM rule WHERE id = 102',
          )
          .get();
        expect(r102).toEqual({ id: 102, check_spec_json: null });
        // Idempotent second run
        migrate(upgraded);
        expect(upgraded.pragma('foreign_key_check')).toEqual([]);
      } finally {
        upgraded.close();
      }
    });
  }

  it('detects all Node builtin import variants and ignores comments, templates, regexes, and JSX apostrophes (A04)', () => {
    expect(isNodeBuiltinSpecifier('node:fs')).toBe(true);
    expect(isNodeBuiltinSpecifier('fs')).toBe(true);
    expect(isNodeBuiltinSpecifier('fs/promises')).toBe(true);
    expect(isNodeBuiltinSpecifier('path')).toBe(true);
    expect(isNodeBuiltinSpecifier('hono')).toBe(false);
    expect(isNodeBuiltinSpecifier('@hono/node-server')).toBe(false);

    const sample = [
      "import { readFile } from 'node:fs';",
      "import fs from 'fs';",
      "export type { Stats } from 'fs';",
      "import { type Dirent } from 'node:fs';",
      "const cp = await import('child_process');",
      "const p = require('path');",
      "// import bad from 'node:crypto';",
      "/* import bad2 from 'os'; */",
      "const tpl = `import { x } from 'node:net' ${1 + 2}`;",
      "const rx = /import 'node:tls'/g;",
      'export function View() { return <div>Don\'t trigger false gap</div>; }',
    ].join('\n');

    const res = extractModuleSpecifiers(sample);
    expect(res.gaps).toEqual([]);
    expect(res.specifiers).toEqual([
      { kind: 'static_import', specifier: 'node:fs', line: 1, typeOnly: false, dynamic: false },
      { kind: 'static_import', specifier: 'fs', line: 2, typeOnly: false, dynamic: false },
      { kind: 're_export', specifier: 'fs', line: 3, typeOnly: true, dynamic: false },
      { kind: 'static_import', specifier: 'node:fs', line: 4, typeOnly: true, dynamic: false },
      { kind: 'dynamic_import', specifier: 'child_process', line: 5, typeOnly: false, dynamic: true },
      { kind: 'require', specifier: 'path', line: 6, typeOnly: false, dynamic: true },
    ]);
  });

  it('performs incremental single-file rescan matching full rebuild and enforces symlink/5MB/syntax safety (A02, A03, A15)', () => {
    const repo = join(tempDir, 'sample-repo');
    mkdirSync(join(repo, 'src', 'shared'), { recursive: true });
    mkdirSync(join(repo, 'src', 'domain'), { recursive: true });
    mkdirSync(join(repo, 'src', 'server'), { recursive: true });

    writeFileSync(join(repo, 'src', 'shared', 'types.ts'), 'export interface User { id: string; }\n');
    writeFileSync(
      join(repo, 'src', 'domain', 'users.ts'),
      "import type { User } from '../shared/types.js';\nexport const makeUser = (id: string): User => ({ id });\n",
    );
    writeFileSync(
      join(repo, 'src', 'server', 'app.ts'),
      "import { makeUser } from '../domain/users.js';\nexport const u = makeUser('1');\n",
    );

    const scan1 = scanWorkspaceArchitecture(repo);
    expect(scan1.analyzerVersion).toBe(ARCH_ANALYZER_VERSION);
    expect(scan1.fileCount).toBe(3);
    expect(scan1.rescannedFileCount).toBe(3);
    expect(scan1.reusedFileCount).toBe(0);
    expect(scan1.moduleEdges.map((e) => `${e.fromModule}->${e.toModule}:${e.runtimeCount}/${e.typeOnlyCount}`)).toEqual([
      'src/domain->src/shared:0/1',
      'src/server->src/domain:1/0',
    ]);

    // Second scan without edits: 100% file cache reuse
    const scan2 = scanWorkspaceArchitecture(repo, { previousFileCache: scan1.fileCache });
    expect(scan2.reusedFileCount).toBe(3);
    expect(scan2.rescannedFileCount).toBe(0);
    expect(scan2.moduleEdges).toEqual(scan1.moduleEdges);

    // Edit 1 file (`src/server/app.ts`) to also import `src/shared`
    writeFileSync(
      join(repo, 'src', 'server', 'app.ts'),
      "import { makeUser } from '../domain/users.js';\nimport type { User } from '../shared/types.js';\nexport const u: User = makeUser('1');\n",
    );
    const incScan = scanWorkspaceArchitecture(repo, { previousFileCache: scan2.fileCache });
    expect(incScan.reusedFileCount).toBe(2);
    expect(incScan.rescannedFileCount).toBe(1);

    const fullRebuild = scanWorkspaceArchitecture(repo);
    expect(incScan.moduleEdges).toEqual(fullRebuild.moduleEdges);
    expect(incScan.fileEdges).toEqual(fullRebuild.fileEdges);

    // Safety checks: symlink outside repo, >maxFileBytes file, and incomplete mid-edit import
    const outsideFile = join(tempDir, 'outside-secret.ts');
    writeFileSync(outsideFile, "export const secret = 'nope';\n");
    symlinkSync(outsideFile, join(repo, 'src', 'shared', 'escaped.ts'));
    writeFileSync(join(repo, 'src', 'domain', 'huge.ts'), 'export const big = "' + 'x'.repeat(2048) + '";\n');
    writeFileSync(join(repo, 'src', 'domain', 'broken.ts'), 'import { readFile } from ');

    const safeScan = scanWorkspaceArchitecture(repo, { maxFileBytes: 1024 });
    const gapByPath = new Map(safeScan.coverageGaps.map((g) => [g.path, g.reason]));
    expect(gapByPath.get('src/shared/escaped.ts')).toBe('symlink_skipped');
    expect(gapByPath.get('src/domain/huge.ts')).toBe('large_file_skipped');
    expect(gapByPath.get('src/domain/broken.ts')).toBe('unterminated_syntax');
  });

  it('scans historical Git commits via batched cat-file without mutating working tree', () => {
    const repo = join(tempDir, 'git-repo');
    mkdirSync(join(repo, 'src', 'a'), { recursive: true });
    mkdirSync(join(repo, 'src', 'b'), { recursive: true });
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });

    writeFileSync(join(repo, 'src', 'b', 'util.ts'), 'export const v = 1;\n');
    writeFileSync(join(repo, 'src', 'a', 'index.ts'), "import { v } from '../b/util.js';\nexport const x = v;\n");
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'c1'], { cwd: repo });
    const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    writeFileSync(join(repo, 'src', 'a', 'index.ts'), 'export const x = 2;\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'c2'], { cwd: repo });

    const snap1 = scanGitCommitArchitecture(repo, sha1);
    const snap2 = scanGitCommitArchitecture(repo, 'HEAD');
    expect(snap1?.moduleEdges.map((e) => `${e.fromModule}->${e.toModule}`)).toEqual(['src/a->src/b']);
    expect(snap2?.moduleEdges).toEqual([]);

    // Also verify real NavMark workspace has 0 builtin imports in src/shared AND 0 unterminated_syntax gaps!
    const selfScan = scanWorkspaceArchitecture(PROJECT_ROOT);
    expect(selfScan.fileCount).toBeGreaterThanOrEqual(250);
    expect(selfScan.builtinImports.filter((b) => b.file.startsWith('src/shared/'))).toEqual([]);
    expect(selfScan.coverageGaps.filter((g) => g.reason === 'unterminated_syntax')).toEqual([]);
  });

  it('handles regexes inside ${...} template expressions and decodes hex/unicode string escapes without truncation or bypass', () => {
    const trickySource = [
      'export function shellQuote(value: string): string {',
      "  return `'${value.replace(/'/g, `'\\\\''`)}'`;",
      '}',
      'export const nested = `outer ${`inner ${/}`/g.source}`} tail`;',
      "import { readFile } from 'node\\x3afs';",
      "import fsAlias from '\\u0066s';",
      "import cpAlias from '\\u{63}hild_process';",
      "import { helper } from '../domain/helper.js';",
    ].join('\n');

    const parsed = extractModuleSpecifiers(trickySource);
    expect(parsed.gaps).toEqual([]);
    expect(parsed.specifiers.map((s) => `${s.specifier}@L${s.line}`)).toEqual([
      'node:fs@L5',
      'fs@L6',
      'child_process@L7',
      '../domain/helper.js@L8',
    ]);
    expect(isNodeBuiltinSpecifier(parsed.specifiers[0]!.specifier)).toBe(true);
    expect(isNodeBuiltinSpecifier(parsed.specifiers[1]!.specifier)).toBe(true);
    expect(isNodeBuiltinSpecifier(parsed.specifiers[2]!.specifier)).toBe(true);

    // Malformed unicode escape fails closed into coverageGaps instead of producing a bogus non-builtin specifier
    const malformed = extractModuleSpecifiers("import bad from '\\uZZZZ';\n");
    expect(malformed.gaps.some((g) => g.reason === 'unterminated_syntax')).toBe(true);
    expect(malformed.specifiers).toEqual([]);
  });

  it('scans Android Gradle + Kotlin/Java + mixed RN repos and polyglot Flutter/Dart + Maven + Vue monorepos', () => {
    // 1. Multi-module Android repo (`course`, `neocoursemain`, `aftersale`, plus mixed `rnJPK`)
    const androidRepo = join(tempDir, 'course-android-fixture');
    mkdirSync(join(androidRepo, 'course', 'src', 'main', 'java', 'com', 'youdao', 'course'), { recursive: true });
    mkdirSync(join(androidRepo, 'neocoursemain', 'src', 'main', 'java', 'com', 'youdao', 'neo'), { recursive: true });
    mkdirSync(join(androidRepo, 'aftersale', 'src', 'main', 'java', 'com', 'youdao', 'aftersale'), { recursive: true });
    mkdirSync(join(androidRepo, 'rnJPK', 'src'), { recursive: true });

    writeFileSync(
      join(androidRepo, 'settings.gradle'),
      "include ':course'\ninclude ':neocoursemain'\ninclude ':aftersale'\n// include ':legacy'\n",
    );
    writeFileSync(
      join(androidRepo, 'course', 'build.gradle'),
      "dependencies {\n  implementation project(':neocoursemain')\n  // implementation project(':commented')\n}\n",
    );
    writeFileSync(
      join(androidRepo, 'neocoursemain', 'build.gradle'),
      "dependencies {\n  api (project(':aftersale'))\n}\n",
    );
    writeFileSync(join(androidRepo, 'aftersale', 'build.gradle'), "dependencies {}\n");
    writeFileSync(
      join(androidRepo, 'aftersale', 'src', 'main', 'java', 'com', 'youdao', 'aftersale', 'AfterSaleActivity.kt'),
      'package com.youdao.aftersale\n\nclass AfterSaleActivity\n',
    );
    writeFileSync(
      join(androidRepo, 'neocoursemain', 'src', 'main', 'java', 'com', 'youdao', 'neo', 'NeoHomeFragment.kt'),
      'package com.youdao.neo\n\nimport com.youdao.aftersale.AfterSaleActivity\n\nclass NeoHomeFragment\n',
    );
    writeFileSync(
      join(androidRepo, 'course', 'src', 'main', 'java', 'com', 'youdao', 'course', 'MainActivity.java'),
      'package com.youdao.course;\n\nimport com.youdao.neo.NeoHomeFragment;\nimport com.youdao.aftersale.AfterSaleActivity;\n\npublic class MainActivity {}\n',
    );
    writeFileSync(
      join(androidRepo, 'rnJPK', 'package.json'),
      JSON.stringify({ name: 'rn-jpk', version: '1.0.0' }),
    );
    writeFileSync(
      join(androidRepo, 'rnJPK', 'src', 'MineScreen.tsx'),
      'export function MineScreen() { return null; }\n',
    );

    const androidScan = scanWorkspaceArchitecture(androidRepo);
    expect(androidScan.modules.map((m) => m.id)).toEqual([
      'aftersale',
      'course',
      'neocoursemain',
      'rnJPK',
    ]);
    expect(androidScan.moduleEdges.map((e) => `${e.fromModule}->${e.toModule}:${e.fileCount}`)).toEqual([
      'course->aftersale:1',
      'course->neocoursemain:2',
      'neocoursemain->aftersale:2',
    ]);

    // 2. Polyglot Flutter/Dart (`pubspec.yaml` + `package:`) + Maven Java (`pom.xml`) + Vue SFC (`App.vue` + `@/` alias)
    const classroomRepo = join(tempDir, 'course-classroom-fixture');
    mkdirSync(join(classroomRepo, 'qinghe_core', 'lib', 'models'), { recursive: true });
    mkdirSync(join(classroomRepo, 'qinghe_core', 'android', 'app'), { recursive: true });
    mkdirSync(join(classroomRepo, 'capabilities', 'qinghe_ai', 'lib'), { recursive: true });
    mkdirSync(join(classroomRepo, 'server', 'qinghe_backend', 'src', 'main', 'java', 'com', 'qinghe', 'api'), {
      recursive: true,
    });
    mkdirSync(join(classroomRepo, 'server', 'qinghe_web', 'src', 'api'), { recursive: true });

    writeFileSync(
      join(classroomRepo, 'qinghe_core', 'pubspec.yaml'),
      'name: qinghe_core\nversion: 1.0.0\n',
    );
    writeFileSync(
      join(classroomRepo, 'qinghe_core', 'android', 'app', 'build.gradle'),
      'dependencies {}\n',
    );
    writeFileSync(
      join(classroomRepo, 'qinghe_core', 'lib', 'models', 'slide.dart'),
      "part 'slide.g.dart';\nclass Slide {}\n",
    );
    writeFileSync(
      join(classroomRepo, 'capabilities', 'qinghe_ai', 'pubspec.yaml'),
      'name: qinghe_ai\ndependencies:\n  qinghe_core:\n    path: ../../qinghe_core\n',
    );
    writeFileSync(
      join(classroomRepo, 'capabilities', 'qinghe_ai', 'lib', 'ai_panel.dart'),
      "import 'package:qinghe_core/models/slide.dart';\nclass AiPanel {}\n",
    );
    writeFileSync(
      join(classroomRepo, 'server', 'qinghe_backend', 'pom.xml'),
      '<project><artifactId>qinghe-backend</artifactId></project>\n',
    );
    writeFileSync(
      join(classroomRepo, 'server', 'qinghe_backend', 'src', 'main', 'java', 'com', 'qinghe', 'api', 'CourseController.java'),
      'package com.qinghe.api;\npublic class CourseController {}\n',
    );
    writeFileSync(
      join(classroomRepo, 'server', 'qinghe_web', 'package.json'),
      JSON.stringify({ name: 'qinghe-web', version: '1.0.0' }),
    );
    writeFileSync(
      join(classroomRepo, 'server', 'qinghe_web', 'src', 'api', 'client.ts'),
      'export const fetchSlides = () => [];\n',
    );
    writeFileSync(
      join(classroomRepo, 'server', 'qinghe_web', 'src', 'App.vue'),
      "<template><div>Don't break</div></template>\n<script setup lang=\"ts\">\nimport { fetchSlides } from '@/api/client';\nvoid fetchSlides();\n</script>\n",
    );

    const classroomScan = scanWorkspaceArchitecture(classroomRepo);
    expect(classroomScan.coverageGaps).toEqual([]);
    expect(classroomScan.modules.map((m) => m.id)).toEqual([
      'capabilities/qinghe_ai',
      'qinghe_core',
      'server/qinghe_backend',
      'server/qinghe_web',
    ]);
    expect(classroomScan.moduleEdges.map((e) => `${e.fromModule}->${e.toModule}:${e.fileCount}`)).toEqual([
      'capabilities/qinghe_ai->qinghe_core:2',
    ]);
    expect(
      classroomScan.fileEdges.some(
        (fe) =>
          fe.fromFile === 'server/qinghe_web/src/App.vue' &&
          fe.toFile === 'server/qinghe_web/src/api/client.ts' &&
          fe.line === 3,
      ),
    ).toBe(true);
  });
});
