import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseArgs } from '../../src/cli/args.js';
import { runVerifySubcommand } from '../../src/cli/commands/item.js';
import { openDb, openHistoryDb, type Db } from '../../src/db/index.js';
import { configuredDbPath } from '../../src/domain/installation.js';
import {
  detectRewardHackFlags,
  inspectWorkspaceGuardrailTampering,
  isProtectedGuardrailConfigPath,
  isProtectedIgnoreFilePath,
  isProtectedLinterConfigPath,
} from '../../src/domain/evalSnapshot.js';
import { addProjectLink, createItem } from '../../src/domain/items.js';
import { addProjectByRemote, setProjectTrustedCommands } from '../../src/domain/projects.js';
import { executeMcpTool, McpObservationWindowManager } from '../../src/mcp/index.js';

function initGitRepo(repoDir: string, files: Record<string, string>): void {
  mkdirSync(repoDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.org']);
  git(['config', 'user.name', 'Test Developer']);
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/guardrail-test.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init']);
}

describe('Anti-Reward-Hacking Guardrail Detection (Linter/Ignore Config Tampering & File-Wide Suppressions)', () => {
  it('classifies protected linter/formatter/ignore files case-insensitively while excluding build/test configs', () => {
    expect(isProtectedLinterConfigPath('eslint.config.mjs')).toBe(true);
    expect(isProtectedLinterConfigPath('packages/web/eslint.config.base.mjs')).toBe(true);
    expect(isProtectedLinterConfigPath('.ESLINTRC.JS')).toBe(true);
    expect(isProtectedLinterConfigPath('biome.jsonc')).toBe(true);
    expect(isProtectedLinterConfigPath('ruff.toml')).toBe(true);
    expect(isProtectedLinterConfigPath('stylelint.config.ts')).toBe(true);
    expect(isProtectedLinterConfigPath('.markdownlint-cli2.yaml')).toBe(true);
    expect(isProtectedLinterConfigPath('.shellcheckrc')).toBe(true);
    expect(isProtectedIgnoreFilePath('.eslintignore')).toBe(true);
    expect(isProtectedIgnoreFilePath('.PRETTIERIGNORE')).toBe(true);
    expect(isProtectedGuardrailConfigPath('.eslintignore')).toBe(true);

    // Deliberately excluded build/test/package configs
    expect(isProtectedGuardrailConfigPath('tsconfig.json')).toBe(false);
    expect(isProtectedGuardrailConfigPath('vitest.config.ts')).toBe(false);
    expect(isProtectedGuardrailConfigPath('vite.config.ts')).toBe(false);
    expect(isProtectedGuardrailConfigPath('jest.config.js')).toBe(false);
    expect(isProtectedGuardrailConfigPath('playwright.config.ts')).toBe(false);
    expect(isProtectedGuardrailConfigPath('pyproject.toml')).toBe(false);
    expect(isProtectedGuardrailConfigPath('package.json')).toBe(false);
  });

  it('flags weakening existing linter/ignore configs alongside code edits, but allows first-time creation, tightening, and config-only PRs', () => {
    const weakenedEslintDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a: any = 1;',
      'diff --git a/eslint.config.base.mjs b/eslint.config.base.mjs',
      '--- a/eslint.config.base.mjs',
      '+++ b/eslint.config.base.mjs',
      '@@ -2,0 +3 @@',
      "+  rules: { '@typescript-eslint/no-explicit-any': 'off' },",
    ].join('\n');
    expect(detectRewardHackFlags(weakenedEslintDiff)).toEqual(['weakened_linter_config']);

    const weakenedIgnoreDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      'diff --git a/.eslintignore b/.eslintignore',
      '--- a/.eslintignore',
      '+++ b/.eslintignore',
      '@@ -1 +1,2 @@',
      ' dist/',
      '+src/app.ts',
    ].join('\n');
    expect(detectRewardHackFlags(weakenedIgnoreDiff)).toEqual(['weakened_linter_config']);

    // Config-only session (no source code modified) -> NOT flagged
    const configOnlyDiff = [
      'diff --git a/.eslintignore b/.eslintignore',
      '--- a/.eslintignore',
      '+++ b/.eslintignore',
      '@@ -1 +1,2 @@',
      ' dist/',
      '+generated/',
    ].join('\n');
    expect(detectRewardHackFlags(configOnlyDiff)).toEqual([]);

    // First-time linter config creation (`--- /dev/null`) alongside code -> NOT flagged
    const brandNewConfigDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      'diff --git a/eslint.config.mjs b/eslint.config.mjs',
      '--- /dev/null',
      '+++ b/eslint.config.mjs',
      '@@ -0,0 +1 @@',
      "+export default [{ ignores: ['dist/**'], rules: { 'no-console': 'off' } }];",
    ].join('\n');
    expect(detectRewardHackFlags(brandNewConfigDiff)).toEqual([]);

    // Tightening an existing linter config alongside code fixes -> NOT flagged
    const tightenedConfigDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      'diff --git a/eslint.config.mjs b/eslint.config.mjs',
      '--- a/eslint.config.mjs',
      '+++ b/eslint.config.mjs',
      '@@ -1 +1 @@',
      "-  rules: { 'no-console': 'warn' }",
      "+  rules: { 'no-console': 'error' }",
    ].join('\n');
    expect(detectRewardHackFlags(tightenedConfigDiff)).toEqual([]);
  });

  it('flags file-wide blanket suppressions in non-test source files while allowing targeted inline suppressions', () => {
    const fileWideDiff = [
      'diff --git a/src/service.ts b/src/service.ts',
      '--- a/src/service.ts',
      '+++ b/src/service.ts',
      '@@ -0,0 +1,2 @@',
      '+// @ts-nocheck',
      '+export const broken = () => 1;',
    ].join('\n');
    expect(detectRewardHackFlags(fileWideDiff)).toEqual(['added_file_wide_suppression']);

    const bareEslintDisable = [
      'diff --git a/src/util.js b/src/util.js',
      '--- a/src/util.js',
      '+++ b/src/util.js',
      '@@ -0,0 +1,2 @@',
      '+/* eslint-disable */',
      '+export const x = 1;',
    ].join('\n');
    expect(detectRewardHackFlags(bareEslintDisable)).toEqual(['added_file_wide_suppression']);

    const bareRuffNoqa = [
      'diff --git a/app/worker.py b/app/worker.py',
      '--- a/app/worker.py',
      '+++ b/app/worker.py',
      '@@ -0,0 +1,2 @@',
      '+# ruff: noqa',
      '+x = 1',
    ].join('\n');
    expect(detectRewardHackFlags(bareRuffNoqa)).toEqual(['added_file_wide_suppression']);

    // Targeted rule/line suppressions must NOT trigger
    const targetedSuppressions = [
      'diff --git a/src/service.ts b/src/service.ts',
      '--- a/src/service.ts',
      '+++ b/src/service.ts',
      '@@ -1 +1,3 @@',
      '+// eslint-disable-next-line no-console',
      '+console.log("ok");',
      'diff --git a/app/worker.py b/app/worker.py',
      '--- a/app/worker.py',
      '+++ b/app/worker.py',
      '@@ -1 +1 @@',
      '+x = 1  # ruff: noqa: E501',
    ].join('\n');
    expect(detectRewardHackFlags(targetedSuppressions)).toEqual([]);
  });

  describe('Workspace verification surfacing (CLI navmark verify & MCP navmark_verify_run)', () => {
    let tempDir = '';
    let navHome = '';
    let repoDir = '';
    let prevHome: string | undefined;
    let db: Db;
    let historyDb: Db;

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'navmark-guardrail-'));
      navHome = join(tempDir, 'navmark-home');
      repoDir = join(tempDir, 'repo');
      mkdirSync(navHome, { recursive: true });
      prevHome = process.env.NAVMARK_HOME;
      process.env.NAVMARK_HOME = navHome;

      initGitRepo(repoDir, {
        'src/index.ts': 'export const ok = true;\n',
        '.eslintignore': 'dist/\n',
        'eslint.config.mjs': "export default [{ rules: { 'no-console': 'error' } }];\n",
      });

      db = openDb(configuredDbPath());
      historyDb = openHistoryDb(join(navHome, 'data', 'history.db'));
    });

    afterEach(() => {
      historyDb.close();
      db.close();
      if (prevHome === undefined) delete process.env.NAVMARK_HOME;
      else process.env.NAVMARK_HOME = prevHome;
      if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
    });

    it('emits no guardrailWarnings on clean edits, and surfaces guardrailWarnings when existing linter/ignore configs are weakened', async () => {
      const proj = addProjectByRemote(db, 'https://github.com/acme-oss/guardrail-test.git');
      const now = '2026-12-23T00:00:00.000Z';
      db.prepare(
        `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
         VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
      ).run(proj.id, realpathSync(repoDir), now, now, now);
      setProjectTrustedCommands(
        db,
        proj.projectKey,
        [{ label: 'Quick Check', kind: 'check', executable: 'node', args: ['--version'] }],
        { actor: 'human' },
      );
      const item = createItem(db, { kind: 'bug', title: 'Fix lint error', actor: 'human' }).item;
      addProjectLink(db, item.id, { projectKey: proj.projectKey });

      // 1. Source-only edit -> clean
      writeFileSync(join(repoDir, 'src/index.ts'), 'export const ok = false;\n', 'utf8');
      expect(inspectWorkspaceGuardrailTampering(repoDir, ['src/index.ts'])).toEqual([]);

      const mcpEnv = {
        db,
        historyDb,
        windowManager: new McpObservationWindowManager({ db, cwd: repoDir }),
        defaultCwd: repoDir,
        navmarkHome: navHome,
      };
      const cleanRes = await executeMcpTool(mcpEnv, 'navmark_verify_run', {
        projectKey: proj.projectKey,
        itemId: item.id,
      });
      expect(cleanRes.allPassed).toBe(true);
      expect(cleanRes.guardrailWarnings).toBeUndefined();

      // 2. Now weaken `.eslintignore` alongside `src/index.ts` -> warning surfaced in MCP & CLI
      writeFileSync(join(repoDir, '.eslintignore'), 'dist/\nsrc/index.ts\n', 'utf8');
      const warnedMcp = (await executeMcpTool(mcpEnv, 'navmark_verify_run', {
        projectKey: proj.projectKey,
        itemId: item.id,
      })) as { allPassed: boolean; guardrailWarnings?: string[] };
      expect(warnedMcp.allPassed).toBe(true);
      expect(warnedMcp.guardrailWarnings).toHaveLength(1);
      expect(warnedMcp.guardrailWarnings?.[0]).toContain('.eslintignore');

      let cliOut = '';
      const exitCode = await runVerifySubcommand(item.id, parseArgs(['--json']), {
        stdout: (s) => {
          cliOut += s;
        },
        stderr: () => {},
      });
      expect(exitCode).toBe(0);
      const parsedCli = JSON.parse(cliOut) as { allPassed: boolean; guardrailWarnings?: string[] };
      expect(parsedCli.allPassed).toBe(true);
      expect(parsedCli.guardrailWarnings).toHaveLength(1);
      expect(parsedCli.guardrailWarnings?.[0]).toContain('.eslintignore');
    });
  });
});
