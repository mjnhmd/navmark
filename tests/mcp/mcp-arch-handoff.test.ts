import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, openHistoryDb, type Db } from '../../src/db/index.js';
import { saveItemArchContract } from '../../src/domain/architecture.js';
import { addBranchLink, createItem } from '../../src/domain/items.js';
import { getItemPlainBrief } from '../../src/domain/plainBrief.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { createRule } from '../../src/domain/rules.js';
import { buildRunContextTree } from '../../src/domain/runContext.js';
import { NAVMARK_MCP_TOOLS, NavmarkMcpServer } from '../../src/mcp/index.js';

function initRepo(repoDir: string, files: Record<string, string>): void {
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
  git(['config', 'user.email', 'dev@navmark.dev']);
  git(['config', 'user.name', 'Test Developer']);
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/mcp-arch.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: baseline']);
}

describe('MCP low-budget architecture handoff, branch item fallback & RunContext unification (A09)', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let historyDb: Db;
  const origNav = process.env.NAVMARK_HOME;
  const origAgent = process.env.NAVMARK_AGENT_HOME;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-mcp-arch-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    db = openDb(join(navHome, 'navmark.db'));
    historyDb = openHistoryDb(join(navHome, 'history.db'));
  });

  afterEach(() => {
    historyDb.close();
    db.close();
    if (origNav === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = origNav;
    if (origAgent === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = origAgent;
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  async function callToolJson(
    server: NavmarkMcpServer,
    id: number,
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const resp = await server.handleMessage({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    expect(resp?.error).toBeUndefined();
    const result = resp?.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  }

  it('keeps 6-tool schema < 7,000 chars and preserves archGate under maxChars=4000 without explicit itemId (A09)', async () => {
    const serialized = JSON.stringify(NAVMARK_MCP_TOOLS);
    expect(NAVMARK_MCP_TOOLS).toHaveLength(6);
    expect(serialized.length).toBeLessThan(7000);
    for (const tool of NAVMARK_MCP_TOOLS) {
      expect(tool.description.length).toBeLessThanOrEqual(420);
    }

    const repoDir = join(tempDir, 'repo');
    initRepo(repoDir, {
      'src/shared/dto.ts': 'export interface Dto { ok: boolean; }\n',
      'src/server/api.ts': "import type { Dto } from '../shared/dto.js';\nexport const d: Dto = { ok: true };\n",
    });

    const project = addProjectByRemote(db, 'https://github.com/acme-oss/mcp-arch.git');
    const now = new Date().toISOString();
    const coInfo = db
      .prepare(
        `INSERT INTO checkout (project_id, kind, path, state, default_branch, observed_at, created_at, updated_at)
         VALUES (?, 'clone', ?, 'ok', 'main', ?, ?, ?)`,
      )
      .run(project.id, realpathSync(repoDir), now, now, now);

    // Switch repo to feature branch and introduce a violation in src/shared/dto.ts
    spawnSync('git', ['checkout', '-b', 'feat/shared-clean'], { cwd: repoDir });
    writeFileSync(
      join(repoDir, 'src/shared/dto.ts'),
      "import { readFileSync } from 'fs';\nexport interface Dto { ok: boolean; }\nexport const f = typeof readFileSync;\n",
    );

    createRule(db, {
      projectKey: project.projectKey,
      dimension: 'inv',
      title: 'Shared layer forbids Node builtins',
      cue: 'shared dto browser',
      cueGlobs: ['src/shared/**'],
      checkSpec: {
        id: 'shared-no-builtins',
        title: 'Shared layer forbids Node builtins',
        scopeGlobs: ['src/shared/**/*.ts'],
        assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
      },
      mechanism: 'Browser Vite bundle breaks on Node built-ins',
      action: 'Move fs access to server',
      status: 'active',
    });

    // Add extra long description & filler items to force budget truncation at maxChars=4000
    const longDesc = 'Detailed architectural context '.repeat(140);
    const item = createItem(db, {
      kind: 'requirement',
      reuseId: 'REQ-0100',
      title: 'Unify shared DTO types across web and server',
      description: longDesc,
      acceptance: 'Zero Node built-in modules in src/shared/**. '.repeat(40),
      projects: [{ projectKey: project.projectKey }],
    }).item;

    addBranchLink(db, item.id, {
      projectKey: project.projectKey,
      branchName: 'feat/shared-clean',
      checkoutId: Number(coInfo.lastInsertRowid),
    });

    saveItemArchContract(db, item.id, {
      projectKey: project.projectKey,
      workspaceDir: repoDir,
      mode: 'enforce',
      rejectedNotes: ['Do not polyfill node:fs in Vite config'],
    });

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    // Omit `itemId` and pass minimum allowed `maxChars: 4000`!
    const ctx = await callToolJson(server, 1, 'navmark_context', {
      query: 'shared dto browser build',
      maxChars: 4000,
    });

    const archGate = ctx.archGate as Record<string, unknown> | undefined;
    expect(archGate).toBeDefined();
    expect(archGate?.itemId).toBe('REQ-0100');
    expect(archGate?.mode).toBe('enforce');
    expect(archGate?.status).toBe('fail');
    expect(archGate?.drilldownRef).toBe('arch:REQ-0100');

    // Drill down on both item arch gate and project architecture
    const itemDrill = await callToolJson(server, 2, 'navmark_drilldown', {
      ref: 'arch:REQ-0100',
    });
    expect(itemDrill.overallStatus).toBe('fail');
    expect(String(itemDrill.markdown)).toContain('Do not polyfill node:fs in Vite config');

    const projDrill = await callToolJson(server, 3, 'navmark_drilldown', {
      ref: `arch:project:${project.projectKey}`,
    });
    expect(projDrill.moduleCount).toBe(2);
    expect(String(projDrill.markdown)).toContain('src/server -> src/shared');

    // Verify PlainBrief and RunContext share the same architecture contract & rejected notes
    const brief = getItemPlainBrief(db, item.id);
    expect((brief.confirmedDecisions ?? []).some((d) => d.includes('Shared layer forbids Node builtins'))).toBe(true);
    expect((brief.exploredOptions ?? []).some((o) => o.includes('Do not polyfill node:fs'))).toBe(true);

    const runCtx = await buildRunContextTree(db, {
      itemId: item.id,
      projectKey: project.projectKey,
      cwd: repoDir,
    });
    expect(runCtx.missionPrompt.length).toBeLessThanOrEqual(1400);
    expect(runCtx.missionPrompt).toContain('ARCHITECTURE.md');
    const archFile = readFileSync(join(runCtx.runContextDir, 'ARCHITECTURE.md'), 'utf8');
    expect(archFile).toContain("imports 'fs'");
    expect(archFile).toContain('Do not polyfill node:fs in Vite config');
  });
});
