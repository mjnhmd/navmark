import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli/main.js';
import type { CliIo } from '../../src/cli/output.js';
import { openSqliteDatabase } from '../../src/db/driver.js';

function createCapturedIo(): {
  io: CliIo;
  stdoutText: () => string;
  stderrText: () => string;
  reset: () => void;
} {
  let out: string[] = [];
  let err: string[] = [];
  return {
    io: {
      stdout(msg: string) {
        out.push(msg);
      },
      stderr(msg: string) {
        err.push(msg);
      },
    },
    stdoutText: () => out.join('\n').trim(),
    stderrText: () => err.join('\n').trim(),
    reset: () => {
      out = [];
      err = [];
    },
  };
}

describe('src/cli cold-start init, item/verify/handoff workflow, doctor & migrate-from-ppm', () => {
  let rootTmp = '';
  let navHome = '';
  let agentHome = '';
  let repoRoot = '';
  let repoDir = '';
  let prevNavHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    prevNavHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    rootTmp = mkdtempSync(join(tmpdir(), 'navmark-cli-suite-'));
    navHome = join(rootTmp, 'navmark-home');
    agentHome = join(rootTmp, 'agent-home');
    repoRoot = join(rootTmp, 'workspace');
    repoDir = join(repoRoot, 'sample-service');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(join(repoDir, 'docs'), { recursive: true });
    mkdirSync(agentHome, { recursive: true });

    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;

    // Seed a real local Git repository with docs and package.json
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Dev Tester'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['remote', 'add', 'origin', 'https://github.com/acme/sample-service.git'],
      { cwd: repoDir, stdio: 'ignore' },
    );

    writeFileSync(
      join(repoDir, 'package.json'),
      JSON.stringify(
        {
          name: 'sample-service',
          version: '1.0.0',
          scripts: {
            test: 'node -e "process.exit(0)"',
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(repoDir, 'README.md'),
      '# Sample Service\n\nHandles token rotation and session verification.\n',
      'utf8',
    );
    writeFileSync(
      join(repoDir, 'docs', 'architecture.md'),
      '# Verification Architecture\n\n## State Machine\n\nState transitions require host attestation.\n',
      'utf8',
    );
    writeFileSync(join(repoDir, 'index.js'), 'export const ok = true;\n', 'utf8');
    writeFileSync(
      join(repoDir, 'test-runner.mjs'),
      'console.log("1 passed, 0 failed");\n',
      'utf8',
    );

    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'ignore' });

    // Seed a synthetic Claude Code session JSONL inside isolated NAVMARK_AGENT_HOME
    const claudeProjDir = join(agentHome, '.claude', 'projects', 'sample-service');
    mkdirSync(claudeProjDir, { recursive: true });
    writeFileSync(
      join(claudeProjDir, 'sess-001.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'sess-001',
          cwd: repoDir,
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: 'Investigate token rotation mutex in sample-service' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-001',
          cwd: repoDir,
          timestamp: new Date().toISOString(),
          message: { role: 'assistant', content: 'Checked docs/architecture.md and verified mutex.' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
  });

  afterEach(() => {
    if (prevNavHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevNavHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (rootTmp) rmSync(rootTmp, { recursive: true, force: true });
  });

  it('completes <10s Zero-LLM cold-start init, configures Zero-Prompt hooks, and runs host_attested verify', async () => {
    const cap = createCapturedIo();

    // 1. Cold-start init
    const initCode = await runCli(
      ['init', repoRoot, '--no-serve', '--no-open', '--locale', 'en', '--json'],
      cap.io,
    );
    expect(initCode).toBe(0);
    const initSummary = JSON.parse(cap.stdoutText()) as {
      ok: boolean;
      elapsedMs: number;
      projectsIndexed: number;
      sourcesIndexed: number;
      knowledgeTopics: number;
      outlinesSynthesized: number;
      historySessionsIndexed: number;
      connectedAgents: string[];
    };
    expect(initSummary.ok).toBe(true);
    expect(initSummary.elapsedMs).toBeLessThan(10_000);
    expect(initSummary.projectsIndexed).toBe(1);
    expect(initSummary.sourcesIndexed).toBeGreaterThanOrEqual(2);
    expect(initSummary.knowledgeTopics).toBeGreaterThanOrEqual(1);
    expect(initSummary.outlinesSynthesized).toBeGreaterThanOrEqual(1);
    expect(initSummary.historySessionsIndexed).toBeGreaterThanOrEqual(1);
    expect(initSummary.connectedAgents).toContain('claude-code');

    // Verify fast hook cache JSON created & Zero-Prompt invariant (no CLAUDE.md written!)
    const cacheDir = join(navHome, 'cache', 'projects');
    expect(existsSync(cacheDir)).toBe(true);
    expect(readdirSync(cacheDir).some((f) => f.endsWith('.json'))).toBe(true);
    expect(existsSync(join(agentHome, '.claude.json'))).toBe(true);
    expect(existsSync(join(agentHome, '.claude', 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(repoDir, 'CLAUDE.md'))).toBe(false);

    // 2. Create item linked to github.com/acme/sample-service
    cap.reset();
    const createCode = await runCli(
      [
        'item',
        'create',
        '--kind',
        'bug',
        '--title',
        'Fix token rotation race',
        '--project',
        'github.com/acme/sample-service',
        '--tracker-key',
        'ACME-77',
        '--json',
      ],
      cap.io,
    );
    expect(createCode).toBe(0);
    const created = JSON.parse(cap.stdoutText()) as { item: { id: string; trackerKey: string } };
    const itemId = created.item.id;
    expect(itemId).toMatch(/^BUG-/);
    expect(created.item.trackerKey).toBe('ACME-77');

    // 3. Configure trusted verification command (node test-runner.mjs) & run `navmark verify`
    cap.reset();
    const setCmdCode = await runCli(
      [
        'project',
        'commands',
        'set',
        'github.com/acme/sample-service',
        '--spec-json',
        JSON.stringify([
          {
            label: 'unit-test',
            kind: 'test',
            executable: 'node',
            args: ['test-runner.mjs'],
          },
        ]),
        '--json',
      ],
      cap.io,
    );
    expect(setCmdCode).toBe(0);

    cap.reset();
    const verifyCode = await runCli(['verify', itemId, '--json'], cap.io);
    expect(verifyCode).toBe(0);
    const verifyJson = JSON.parse(cap.stdoutText()) as {
      allPassed: boolean;
      checks: Array<{ result: string; attestationTier: string; codeFingerprint: string | null }>;
    };
    expect(verifyJson.allPassed).toBe(true);
    expect(verifyJson.checks.length).toBe(1);
    expect(verifyJson.checks[0]!.result).toBe('passed');
    expect(verifyJson.checks[0]!.attestationTier).toBe('host_attested');
    expect(verifyJson.checks[0]!.codeFingerprint).toBeTruthy();

    // 4. Item plain brief + context + resume + doctor
    cap.reset();
    expect(await runCli(['item', 'brief', itemId, '--json'], cap.io)).toBe(0);
    const briefJson = JSON.parse(cap.stdoutText()) as { itemId: string; situation: string };
    expect(briefJson.itemId).toBe(itemId);

    cap.reset();
    expect(await runCli(['resume', '--json'], cap.io)).toBe(0);
    expect(cap.stdoutText()).toContain(itemId);

    cap.reset();
    const doctorCode = await runCli(['doctor', '--json'], cap.io);
    expect(doctorCode).toBe(0);
    const doctorJson = JSON.parse(cap.stdoutText()) as {
      ok: boolean;
      fastProjectCaches: number;
    };
    expect(doctorJson.ok).toBe(true);
    expect(doctorJson.fastProjectCaches).toBeGreaterThanOrEqual(1);
  });

  it('previews migrate-from-ppm --dry-run strictly read-only with 0 bytes written to target', async () => {
    const legacyDir = join(rootTmp, 'legacy-source');
    mkdirSync(join(legacyDir, 'data'), { recursive: true });
    const legacyDbPath = join(legacyDir, 'data', 'ppm.db');

    // Create minimal synthetic legacy SQLite fixture
    const legacyDb = openSqliteDatabase(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE project (
        id INTEGER PRIMARY KEY,
        project_key TEXT NOT NULL UNIQUE,
        host TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE item (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'developing',
        jira_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO project (id, project_key, host, owner, repo, display_name, created_at, updated_at)
      VALUES (1, 'github.com/acme/core', 'github.com', 'acme', 'core', 'core', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO item (id, kind, title, description, status, jira_key, created_at, updated_at)
      VALUES ('BUG-101', 'bug', 'Legacy bug fixture', 'Migrated cleanly', 'developing', 'ACME-101', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    legacyDb.close();

    const targetDir = join(rootTmp, 'dryrun-target');
    const cap = createCapturedIo();
    const code = await runCli(
      [
        'migrate-from-ppm',
        '--source-home',
        legacyDir,
        '--target-home',
        targetDir,
        '--dry-run',
        '--json',
      ],
      cap.io,
    );
    expect(code).toBe(0);
    const report = JSON.parse(cap.stdoutText()) as {
      dryRun: boolean;
      foreignKeyViolations: number;
      counts: Record<string, number>;
    };
    expect(report.dryRun).toBe(true);
    expect(report.foreignKeyViolations).toBe(0);
    expect(report.counts.project).toBe(1);
    expect(report.counts.item).toBe(1);
    // Dry-run must not write target DB
    expect(existsSync(join(targetDir, 'data', 'navmark.db'))).toBe(false);
  });

  it('fixes boolean flag arg parsing (A19), handoff <itemId> checkpointing, export --json (A20), and worktree CLI', async () => {
    const cap = createCapturedIo();
    expect(
      await runCli(
        ['init', repoRoot, '--no-connect', '--no-serve', '--no-open', '--json'],
        cap.io,
      ),
    ).toBe(0);

    // A19: `--json` placed BEFORE subcommand must NOT swallow `item`!
    cap.reset();
    expect(await runCli(['--json', 'item', 'list'], cap.io)).toBe(0);
    const listRes = JSON.parse(cap.stdoutText()) as { items: unknown[] };
    expect(Array.isArray(listRes.items)).toBe(true);

    // Create item and test documented `navmark handoff <itemId> --progress ... --next ...`
    cap.reset();
    expect(
      await runCli(
        ['item', 'create', '--kind', 'bug', '--title', 'Fix CLI handoff checkpoint', '--json'],
        cap.io,
      ),
    ).toBe(0);
    const created = JSON.parse(cap.stdoutText()) as { item: { id: string } };
    const itemId = created.item.id;

    cap.reset();
    expect(
      await runCli(
        [
          'handoff',
          itemId,
          '--progress',
          'Isolated mutex race',
          '--next',
          'Add regression test',
          '--cwd',
          repoDir,
          '--json',
        ],
        cap.io,
      ),
    ).toBe(0);
    const handoffRes = JSON.parse(cap.stdoutText()) as {
      mode: string;
      item: { id: string; latestProgress: string; nextStep: string };
      runmark: { codeFingerprint: string; branch: string | null };
    };
    expect(handoffRes.mode).toBe('checkpoint');
    expect(handoffRes.item.id).toBe(itemId);
    expect(handoffRes.item.latestProgress).toBe('Isolated mutex race');
    expect(handoffRes.item.nextStep).toBe('Add regression test');
    expect(handoffRes.runmark.codeFingerprint).toBeTruthy();

    // A20: `navmark export --json` must output a valid JSON object (NOT a double-encoded JSON string!)
    cap.reset();
    expect(await runCli(['export', '--json'], cap.io)).toBe(0);
    const exported = JSON.parse(cap.stdoutText()) as unknown;
    expect(typeof exported).toBe('object');
    expect(exported).not.toBeNull();
    const exportedObj = exported as { schemaVersion: number; tables: Record<string, unknown[]> };
    expect(typeof exportedObj.schemaVersion).toBe('number');
    expect(Array.isArray(exportedObj.tables.item)).toBe(true);

    // Worktree CLI list
    cap.reset();
    expect(await runCli(['worktree', 'list', '--json'], cap.io)).toBe(0);
    const wtRes = JSON.parse(cap.stdoutText()) as { worktrees: unknown[]; quota: { maxGlobalWorktrees: number } };
    expect(Array.isArray(wtRes.worktrees)).toBe(true);
    expect(wtRes.quota.maxGlobalWorktrees).toBeGreaterThan(0);
  });
});
