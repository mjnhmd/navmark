import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, PROJECT_ROOT, type Db } from '../../src/db/index.js';
import { graphItemDetail } from '../../src/domain/graph.js';
import { createItem } from '../../src/domain/items.js';
import {
  addProjectByRemote,
  setProjectTrustedCommands,
  syncFastProjectCache,
} from '../../src/domain/projects.js';
import { recordAttestedVerification } from '../../src/domain/worklinks.js';
import {
  connectAgentHooks,
  drainSpoolEvents,
  processHookEvent,
} from '../../src/hooks/index.js';

function initTestGitRepo(repoDir: string, files: Record<string, string>): void {
  mkdirSync(repoDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.org']);
  git(['config', 'user.name', 'Test Developer']);
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/m2-hook-repo.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init repo']);
}

function registerCheckoutRow(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-24T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoPath), now, now, now);
}

describe('M2 Hook & Connector Audit Regressions', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-m2-hooks-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    db = openDb(join(navHome, 'navmark.db'));
  });

  afterEach(() => {
    db.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('accumulates verificationsInvalidated across withTx file_edit and settleSessions in the same batch', async () => {
    const repoDir = join(tempDir, 'repo-acc');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const x = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/m2-hook-repo.git');
    registerCheckoutRow(db, project.id, repoDir);
    setProjectTrustedCommands(
      db,
      project.projectKey,
      [{ label: 'Unit Tests', kind: 'test', executable: 'npm', args: ['test'] }],
      { actor: 'human' },
    );
    const item = createItem(db, {
      kind: 'bug',
      title: 'Accumulate invalidated count',
      projects: [project.projectKey],
      actor: 'human',
    }).item;
    syncFastProjectCache(db, project.projectKey);

    processHookEvent(
      JSON.stringify({
        session_id: 'sess-acc-1',
        cwd: repoDir,
        prompt: `Working on ${item.id}`,
      }),
      { eventOverride: 'UserPromptSubmit', navmarkHome: navHome, nowMs: 10_000 },
    );
    processHookEvent(
      JSON.stringify({
        session_id: 'sess-acc-1',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { exit_code: 0, stdout: '1 passed' },
      }),
      { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: 10_100 },
    );
    writeFileSync(join(repoDir, 'src/app.ts'), 'export const x = 2;\n', 'utf8');
    processHookEvent(
      JSON.stringify({
        session_id: 'sess-acc-1',
        cwd: repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: join(repoDir, 'src/app.ts') },
      }),
      { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: 10_200 },
    );
    processHookEvent(
      JSON.stringify({
        session_id: 'sess-acc-1',
        cwd: repoDir,
      }),
      { eventOverride: 'SessionEnd', navmarkHome: navHome, nowMs: 10_300 },
    );

    const drainRes = await drainSpoolEvents(db, { navmarkHome: navHome, userHome: agentHome });
    expect(drainRes.verificationsRecorded).toBe(1);
    expect(drainRes.verificationsInvalidated).toBe(1);
    const checks = graphItemDetail(db, item.id).verificationChecks ?? [];
    expect(checks[0]?.result).toBe('stale');
    expect(checks[0]?.invalidatedReason).toBe('superseded_by_edit');
  });

  it('invalidates drifted host_attested verifications when an unbound hook_passive session edits a file', async () => {
    const repoDir = join(tempDir, 'repo-unbound');
    initTestGitRepo(repoDir, {
      'src/service.ts': 'export const ok = true;\n',
      'scripts/check.mjs': 'console.log("1 passed");\n',
    });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/m2-hook-repo.git');
    registerCheckoutRow(db, project.id, repoDir);
    setProjectTrustedCommands(
      db,
      project.projectKey,
      [{ label: 'Check', kind: 'check', executable: 'node', args: ['scripts/check.mjs'] }],
      { actor: 'human' },
    );
    const item = createItem(db, {
      kind: 'bug',
      title: 'Unbound edit stale check',
      projects: [project.projectKey],
      actor: 'human',
    }).item;
    syncFastProjectCache(db, project.projectKey);

    recordAttestedVerification(db, {
      itemId: item.id,
      projectKey: project.projectKey,
      attestationTier: 'host_attested',
      executedCommand: { executable: 'node', args: ['scripts/check.mjs'] },
      executedCwd: realpathSync(repoDir),
      exitCode: 0,
      outputExcerpt: '1 passed',
    });

    // Unbound passive session (no item mentioned) edits file on disk
    writeFileSync(join(repoDir, 'src/service.ts'), 'export const ok = false;\n', 'utf8');
    processHookEvent(
      JSON.stringify({
        session_id: 'sess-unbound-edit',
        cwd: repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: join(repoDir, 'src/service.ts') },
      }),
      { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: 20_000 },
    );

    const drainRes = await drainSpoolEvents(db, { navmarkHome: navHome, userHome: agentHome });
    expect(drainRes.verificationsInvalidated).toBe(1);
    const checks = graphItemDetail(db, item.id).verificationChecks ?? [];
    expect(checks[0]?.result).toBe('stale');
    expect(checks[0]?.invalidatedReason).toBe('superseded_by_edit');
  });

  it('scopes Codex [features].hooks = true detection strictly to the [features] TOML section', () => {
    const codexDir = join(agentHome, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const tomlPath = join(codexDir, 'config.toml');

    // Case 1: hooks = true exists in an unrelated section, no [features] section
    writeFileSync(tomlPath, '[other_plugin]\nhooks = true\n', 'utf8');
    connectAgentHooks({ agentHome, navmarkHome: navHome, targets: ['codex'] });
    const afterCase1 = readFileSync(tomlPath, 'utf8');
    expect(afterCase1).toContain('[features]\nhooks = true');

    // Case 2: hooks = true exists in another section AND [features] exists without hooks = true
    writeFileSync(tomlPath, '[other_plugin]\nhooks = true\n\n[features]\nfast_mode = true\n', 'utf8');
    connectAgentHooks({ agentHome, navmarkHome: navHome, targets: ['codex'] });
    const afterCase2 = readFileSync(tomlPath, 'utf8');
    expect(afterCase2).toMatch(/\[features\]\nhooks = true\nfast_mode = true/);
  });

  it('aligns Gemini AfterTool (list_directory) and Claude PostToolUse/PostToolUseFailure (NotebookEdit) matchers across manifests and connector', () => {
    const geminiHooks = JSON.parse(
      readFileSync(join(PROJECT_ROOT, 'hooks', 'hooks.json'), 'utf8'),
    ) as { hooks: { AfterTool: Array<{ matcher?: string }> } };
    expect(geminiHooks.hooks.AfterTool[0]?.matcher?.split('|')).toContain('list_directory');

    const claudeHooks = JSON.parse(
      readFileSync(join(PROJECT_ROOT, 'plugins', 'navmark', 'hooks', 'hooks.json'), 'utf8'),
    ) as {
      hooks: {
        PostToolUse: Array<{ matcher?: string }>;
        PostToolUseFailure: Array<{ matcher?: string }>;
      };
    };
    expect(claudeHooks.hooks.PostToolUse[0]?.matcher?.split('|')).toContain('NotebookEdit');
    expect(claudeHooks.hooks.PostToolUseFailure[0]?.matcher?.split('|')).toContain('NotebookEdit');

    connectAgentHooks({
      agentHome,
      navmarkHome: navHome,
      targets: ['claude-code', 'gemini-cli'],
    });

    const claudeSettings = JSON.parse(
      readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8'),
    ) as {
      hooks: {
        PostToolUse: Array<{ matcher?: string }>;
        PostToolUseFailure: Array<{ matcher?: string }>;
      };
    };
    expect(claudeSettings.hooks.PostToolUse[0]?.matcher?.split('|')).toContain('NotebookEdit');
    expect(claudeSettings.hooks.PostToolUseFailure[0]?.matcher?.split('|')).toContain('NotebookEdit');

    const geminiSettings = JSON.parse(
      readFileSync(join(agentHome, '.gemini', 'settings.json'), 'utf8'),
    ) as {
      hooks: { AfterTool: Array<{ matcher?: string }> };
    };
    expect(geminiSettings.hooks.AfterTool[0]?.matcher?.split('|')).toContain('list_directory');
  });
});
