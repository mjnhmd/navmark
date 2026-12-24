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

import { openDb, type Db } from '../../src/db/index.js';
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

function initRepo(dir: string, remoteUrl: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.com']);
  git(['config', 'user.name', 'Dev']);
  git(['remote', 'add', 'origin', remoteUrl]);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

function registerCheckout(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-24T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoPath), now, now, now);
}

describe('Gate 2 Challenger Regressions: connector.ts & spoolDrainer.ts', () => {
  let rootTmp = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let prevNavHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    prevNavHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    rootTmp = mkdtempSync(join(tmpdir(), 'navmark-g2-hooks-'));
    navHome = join(rootTmp, 'nav-home');
    agentHome = join(rootTmp, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    db = openDb(join(navHome, 'navmark.db'));
  });

  afterEach(() => {
    db.close();
    if (prevNavHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevNavHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (rootTmp && existsSync(rootTmp)) {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it('upsertCodexToml handles CRLF + inline comments and multiline arrays under [features] without duplicate hooks keys', () => {
    const codexDir = join(agentHome, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const tomlPath = join(codexDir, 'config.toml');

    // Case 1: CRLF line endings with inline comment on hooks = false
    writeFileSync(tomlPath, '[features]\r\nhooks = false # disabled\r\nother = 1\r\n', 'utf8');
    connectAgentHooks({ agentHome, navmarkHome: navHome, targets: ['codex'] });
    const crlfOut = readFileSync(tomlPath, 'utf8');
    expect(crlfOut).not.toMatch(/hooks\s*=\s*false/);
    expect(crlfOut.match(/^\s*hooks\s*=/gm)).toHaveLength(1);

    // Case 2: Multiline array starting with '[' on its own line before hooks = false
    writeFileSync(tomlPath, '[features]\nitems =\n[\n  "a",\n]\nhooks = false\n', 'utf8');
    connectAgentHooks({ agentHome, navmarkHome: navHome, targets: ['codex'] });
    const arrayOut = readFileSync(tomlPath, 'utf8');
    expect(arrayOut).not.toMatch(/hooks\s*=\s*false/);
    expect(arrayOut.match(/^\s*hooks\s*=/gm)).toHaveLength(1);
  });

  it('invalidates other host_attested items in the same project when an unbound passive session edits a file alongside an open peer session', async () => {
    const repoA = join(rootTmp, 'repo-a');
    const repoB = join(rootTmp, 'repo-b');
    initRepo(repoA, 'https://github.com/acme/g2-a.git', { 'src/a.ts': 'export const a = 1;\n' });
    initRepo(repoB, 'https://github.com/acme/g2-b.git', { 'src/b.ts': 'export const b = 1;\n' });

    const projA = addProjectByRemote(db, 'https://github.com/acme/g2-a.git');
    const projB = addProjectByRemote(db, 'https://github.com/acme/g2-b.git');
    registerCheckout(db, projA.id, repoA);
    registerCheckout(db, projB.id, repoB);
    setProjectTrustedCommands(
      db,
      projA.projectKey,
      [{ label: 'check-a', kind: 'check', executable: 'node', args: ['-v'] }],
      { actor: 'human' },
    );
    setProjectTrustedCommands(
      db,
      projB.projectKey,
      [{ label: 'check-b', kind: 'check', executable: 'node', args: ['-v'] }],
      { actor: 'human' },
    );

    const itemA1 = createItem(db, {
      kind: 'bug',
      title: 'A1 bound peer',
      projects: [projA.projectKey],
    }).item;
    const itemA2 = createItem(db, {
      kind: 'bug',
      title: 'A2 host attested',
      projects: [projA.projectKey],
    }).item;
    const itemB1 = createItem(db, {
      kind: 'bug',
      title: 'B1 untouched',
      projects: [projB.projectKey],
    }).item;
    syncFastProjectCache(db, projA.projectKey);
    syncFastProjectCache(db, projB.projectKey);

    recordAttestedVerification(db, {
      itemId: itemA2.id,
      projectKey: projA.projectKey,
      attestationTier: 'host_attested',
      executedCommand: { executable: 'node', args: ['-v'] },
      executedCwd: realpathSync(repoA),
      exitCode: 0,
      outputExcerpt: 'ok',
    });
    recordAttestedVerification(db, {
      itemId: itemB1.id,
      projectKey: projB.projectKey,
      attestationTier: 'host_attested',
      executedCommand: { executable: 'node', args: ['-v'] },
      executedCwd: realpathSync(repoB),
      exitCode: 0,
      outputExcerpt: 'ok',
    });

    processHookEvent(
      JSON.stringify({ session_id: 'peer-a1', cwd: repoA, prompt: `Fix ${itemA1.id}` }),
      { eventOverride: 'UserPromptSubmit', navmarkHome: navHome, nowMs: 1000 },
    );
    processHookEvent(
      JSON.stringify({
        session_id: 'peer-a1',
        cwd: repoA,
        tool_name: 'Bash',
        tool_input: { command: 'node -v' },
        tool_response: { exit_code: 0, stdout: 'ok' },
      }),
      { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: 1100 },
    );
    await drainSpoolEvents(db, { navmarkHome: navHome, userHome: agentHome });

    writeFileSync(join(repoA, 'src/a.ts'), 'export const a = 2;\n', 'utf8');
    processHookEvent(
      JSON.stringify({
        session_id: 'unbound-a',
        cwd: repoA,
        tool_name: 'Edit',
        tool_input: { file_path: join(repoA, 'src/a.ts') },
      }),
      { eventOverride: 'PostToolUse', navmarkHome: navHome, nowMs: 1200 },
    );
    const drainRes = await drainSpoolEvents(db, { navmarkHome: navHome, userHome: agentHome });

    expect(graphItemDetail(db, itemA1.id).verificationChecks?.[0]?.result).toBe('stale');
    expect(graphItemDetail(db, itemA2.id).verificationChecks?.[0]?.result).toBe('stale');
    expect(graphItemDetail(db, itemB1.id).verificationChecks?.[0]?.result).toBe('passed');
    expect(drainRes.verificationsInvalidated).toBe(2);
  });
});
