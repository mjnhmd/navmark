import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, openHistoryDb, type Db } from '../../src/db/index.js';
import { listAgentSessions } from '../../src/domain/agentSessions.js';
import { createItem, getItem } from '../../src/domain/items.js';
import { addProjectByRemote, setProjectTrustedCommands } from '../../src/domain/projects.js';
import { syncRepo } from '../../src/indexer/sync.js';
import { proposeTopics } from '../../src/domain/topics.js';
import { NavmarkMcpServer } from '../../src/mcp/index.js';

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
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/m2-mcp-repo.git']);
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

describe('M2 stdio MCP Server Audit Regressions', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let historyDb: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-m2-mcp-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    db = openDb(join(navHome, 'navmark.db'));
    historyDb = openHistoryDb(join(navHome, 'history.db'));
  });

  afterEach(() => {
    historyDb.close();
    db.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function callTool(
    server: NavmarkMcpServer,
    id: number,
    name: string,
    args: Record<string, unknown>,
  ) {
    const resp = await server.handleMessage({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const result = resp?.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    return {
      isError: result.isError === true,
      text: result.content[0]!.text,
      json: (() => {
        try {
          return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
        } catch {
          return null;
        }
      })(),
    };
  }

  it('keeps navmark_drilldown(ref="doctor") purely read-only without opening or incrementing session windows', async () => {
    const repoDir = join(tempDir, 'repo-doctor');
    initTestGitRepo(repoDir, { 'src/a.ts': 'export const a = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/m2-mcp-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    const doc1 = await callTool(server, 1, 'navmark_drilldown', { ref: 'doctor' });
    expect(doc1.isError).toBe(false);
    expect(doc1.json?.readOnly).toBe(true);
    expect(server.windowManager.getActiveWindow()).toBeNull();
    expect(listAgentSessions(db)).toHaveLength(0);

    // Even when a window is open, doctor does not increment toolCallCount
    await callTool(server, 2, 'navmark_context', { query: 'test' });
    const countBefore = server.windowManager.getActiveWindow()!.toolCallCount;
    await callTool(server, 3, 'navmark_drilldown', { ref: 'doctor' });
    expect(server.windowManager.getActiveWindow()!.toolCallCount).toBe(countBefore);

    await server.close();
  });

  it('runs searchTopicKnowledge when projectKey is null and synthesizes deterministic outline for un-summarized topics', async () => {
    const repoDir = join(tempDir, 'repo-topics');
    initTestGitRepo(repoDir, {
      'docs/architecture.md': '# Architecture Overview\n\nThe queue worker drains events via WAL.\n',
    });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/m2-mcp-repo.git');
    registerCheckoutRow(db, project.id, repoDir);
    syncRepo(db, repoDir);
    proposeTopics(db, project.projectKey, { synthesizeDeterministic: false });

    const topicRow = db
      .prepare<{ id: number; summary: string | null }>(
        'SELECT id, summary FROM knowledge_topic LIMIT 1',
      )
      .get()!;
    expect(topicRow.summary).toBeNull();

    // Unscoped cwd outside any registered repo -> projectKey is null
    const unscopedDir = join(tempDir, 'outside-repo');
    mkdirSync(unscopedDir, { recursive: true });
    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: unscopedDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    const ctx = await callTool(server, 10, 'navmark_context', {
      query: 'Architecture Overview',
      sources: ['knowledge'],
    });
    expect(ctx.isError).toBe(false);
    expect(ctx.json?.projectKey).toBeNull();
    const knowledge = ctx.json?.knowledge as { topics: Array<{ topicId: number }> };
    expect(knowledge.topics.some((t) => t.topicId === topicRow.id)).toBe(true);

    // Drilldown into un-summarized topic synthesizes deterministic outline
    const drill = await callTool(server, 11, 'navmark_drilldown', {
      ref: `topic:${topicRow.id}`,
    });
    expect(drill.isError).toBe(false);
    expect(String(drill.json?.content)).toContain('Architecture Overview');

    await server.close();
  });

  it('normalizes empty/whitespace blockedReason to null in navmark_item_checkpoint', async () => {
    const repoDir = join(tempDir, 'repo-ckpt');
    initTestGitRepo(repoDir, { 'src/a.ts': 'export const a = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/m2-mcp-repo.git');
    registerCheckoutRow(db, project.id, repoDir);
    const item = createItem(db, {
      kind: 'bug',
      title: 'Clear blocker string',
      blockedReason: 'Waiting on API',
      projects: [project.projectKey],
    }).item;

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    const res1 = await callTool(server, 20, 'navmark_item_checkpoint', {
      itemId: item.id,
      blockedReason: '   ',
    });
    expect(res1.isError).toBe(false);
    expect(getItem(db, item.id).blockedReason).toBeNull();

    const res2 = await callTool(server, 21, 'navmark_item_checkpoint', {
      itemId: item.id,
      blockedReason: '',
    });
    expect(res2.isError).toBe(false);
    expect(getItem(db, item.id).blockedReason).toBeNull();

    await server.close();
  });

  it('validates non-null targetItemId existence before running commands in navmark_verify_run', async () => {
    const repoDir = join(tempDir, 'repo-verify');
    initTestGitRepo(repoDir, {
      'src/a.ts': 'export const a = 1;\n',
      'scripts/check.mjs': 'console.log("ok");\n',
    });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/m2-mcp-repo.git');
    registerCheckoutRow(db, project.id, repoDir);
    setProjectTrustedCommands(
      db,
      project.projectKey,
      [{ label: 'Check', kind: 'check', executable: 'node', args: ['scripts/check.mjs'] }],
      { actor: 'human' },
    );

    let commandInvocations = 0;
    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    // Override executor via executeMcpTool? NavmarkMcpServer exposes env? Let's test via executeMcpTool directly as well as server
    server.start();

    const badVerify = await callTool(server, 30, 'navmark_verify_run', {
      itemId: 'BUG-999999',
      kinds: ['check'],
    });
    expect(badVerify.isError).toBe(true);
    expect(badVerify.text).toContain('not found');

    // Also verify with a real execCommandOverride that commands are NEVER invoked on missing itemId
    const { executeMcpTool } = await import('../../src/mcp/tools.js');
    await expect(
      executeMcpTool(
        {
          db,
          historyDb,
          defaultCwd: repoDir,
          navmarkHome: navHome,
          userHome: agentHome,
          windowManager: server.windowManager,
          execCommandOverride: async () => {
            commandInvocations += 1;
            return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, executedCwd: repoDir };
          },
        },
        'navmark_verify_run',
        { itemId: 'BUG-999999', kinds: ['check'] },
      ),
    ).rejects.toThrow(/not found/i);
    expect(commandInvocations).toBe(0);

    // targetItemId === null still runs and returns attestationWarning
    const nullItemVerify = await callTool(server, 31, 'navmark_verify_run', { kinds: ['check'] });
    expect(nullItemVerify.isError).toBe(false);
    expect(nullItemVerify.json?.attestationWarning).toBeTruthy();

    await server.close();
  });

  it('validates targets & signal semantics properly in navmark_feedback for topic:<id> and item:<id>', async () => {
    const repoDir = join(tempDir, 'repo-fb');
    initTestGitRepo(repoDir, {
      'docs/guide.md': '# Guide\n\nSome guide content.\n',
    });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/m2-mcp-repo.git');
    registerCheckoutRow(db, project.id, repoDir);
    syncRepo(db, repoDir);
    proposeTopics(db, project.projectKey);

    const topicId = db
      .prepare<{ id: number }>('SELECT id FROM knowledge_topic LIMIT 1')
      .get()!.id;
    const item = createItem(db, {
      kind: 'bug',
      title: 'Feedback item target',
      projects: [project.projectKey],
    }).item;

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    // Open active window
    await callTool(server, 40, 'navmark_item_claim', { mode: 'bind_existing', itemId: item.id });

    // Missing topic -> NotFoundError (not SQLite FK crash)
    const missingTopic = await callTool(server, 41, 'navmark_feedback', {
      targetRef: 'topic:999999',
      signal: 'helped',
      note: 'Does not exist',
    });
    expect(missingTopic.isError).toBe(true);
    expect(missingTopic.text).toMatch(/not found/i);

    // Topic detour -> records feedback + wrong_hypothesis detour
    const topicDetour = await callTool(server, 42, 'navmark_feedback', {
      targetRef: `topic:${topicId}`,
      signal: 'detour',
      note: 'Topic sent me to deprecated path',
    });
    expect(topicDetour.isError).toBe(false);
    expect(server.windowManager.getActiveWindow()?.detours).toEqual([
      { kind: 'wrong_hypothesis', detail: 'Topic sent me to deprecated path' },
    ]);

    // Missing item -> NotFoundError
    const missingItem = await callTool(server, 43, 'navmark_feedback', {
      targetRef: 'item:BUG-999999',
      signal: 'helped',
      note: 'Missing item',
    });
    expect(missingItem.isError).toBe(true);
    expect(missingItem.text).toMatch(/not found/i);

    // Item with unsupported signal 'topic_stale' -> ValidationError
    const badItemSig = await callTool(server, 44, 'navmark_feedback', {
      targetRef: `item:${item.id}`,
      signal: 'topic_stale',
      note: 'Unsupported for item',
    });
    expect(badItemSig.isError).toBe(true);
    expect(badItemSig.text).toMatch(/Unsupported signal/i);

    // Item with 'helped' -> no wrong_hypothesis added
    const detoursBeforeHelped = server.windowManager.getActiveWindow()!.detours.length;
    const itemHelped = await callTool(server, 45, 'navmark_feedback', {
      targetRef: `item:${item.id}`,
      signal: 'helped',
      note: 'Handoff context was accurate',
    });
    expect(itemHelped.isError).toBe(false);
    expect(server.windowManager.getActiveWindow()!.detours).toHaveLength(detoursBeforeHelped);

    // Item with 'hurt' and 'false_trigger' -> records wrong_hypothesis
    const itemHurt = await callTool(server, 46, 'navmark_feedback', {
      targetRef: `item:${item.id}`,
      signal: 'hurt',
      note: 'Stale nextStep misled investigation',
    });
    expect(itemHurt.isError).toBe(false);
    expect(server.windowManager.getActiveWindow()!.detours).toHaveLength(detoursBeforeHelped + 1);

    const itemFalseTrigger = await callTool(server, 47, 'navmark_feedback', {
      targetRef: `item:${item.id}`,
      signal: 'false_trigger',
      note: 'Wrong item matched',
    });
    expect(itemFalseTrigger.isError).toBe(false);
    expect(server.windowManager.getActiveWindow()!.detours).toHaveLength(detoursBeforeHelped + 2);

    await server.close();
  });
});
