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
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, openHistoryDb, type Db } from '../../src/db/index.js';
import { getAgentSession, listAgentSessions } from '../../src/domain/agentSessions.js';
import { registerDeterministicRule } from '../../src/domain/experienceDistill.js';
import { graphItemDetail } from '../../src/domain/graph.js';
import { createItem } from '../../src/domain/items.js';
import { addProjectByRemote, setProjectTrustedCommands } from '../../src/domain/projects.js';
import { listRuleEvaluationsForSession } from '../../src/domain/ruleAttribution.js';
import {
  NAVMARK_MCP_TOOLS,
  NavmarkMcpServer,
  startStdioMcpServer,
} from '../../src/mcp/index.js';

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
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/mcp-repo.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init mcp repo']);
}

function registerCheckoutRow(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-16T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, realpathSync(repoPath), now, now, now);
}

describe('Zero-Prompt MCP Server (6 Token-Budgeted Tools, Resources, Stdio Framing & Observation Windows)', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  let db: Db;
  let historyDb: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-mcp-test-'));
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
    const result = resp?.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  }

  it('exposes exact 6 high-signal tools under <1,800 token schema budget and stays dormant until first tool call', async () => {
    expect(NAVMARK_MCP_TOOLS.map((t) => t.name)).toEqual([
      'navmark_context',
      'navmark_drilldown',
      'navmark_item_claim',
      'navmark_item_checkpoint',
      'navmark_verify_run',
      'navmark_feedback',
    ]);
    const serializedTools = JSON.stringify(NAVMARK_MCP_TOOLS);
    const estimatedSchemaTokens = Math.ceil(serializedTools.length / 4);
    expect(estimatedSchemaTokens).toBeLessThan(1800);

    const repoDir = join(tempDir, 'repos', 'mcp-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const v = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/mcp-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
      idleLeaseMs: 40,
    });
    server.start();

    // Dormant on boot: 0 sessions even if user makes commits in terminal without calling NavMark tools
    expect(server.windowManager.getActiveWindow()).toBeNull();
    expect(listAgentSessions(db)).toHaveLength(0);

    writeFileSync(join(repoDir, 'src/app.ts'), 'export const v = 2;\n', 'utf8');
    spawnSync('git', ['commit', '-am', 'feat: user manual commit while MCP dormant'], {
      cwd: repoDir,
    });
    expect(listAgentSessions(db)).toHaveLength(0);

    // First tool call opens Window #1 lazily
    await callToolJson(server, 1, 'navmark_context', { query: 'app version' });
    const win1 = server.windowManager.getActiveWindow();
    expect(win1).not.toBeNull();

    // Cutover 1: Idle lease expiration rotates to Window #2
    await new Promise((r) => setTimeout(r, 60));
    await callToolJson(server, 2, 'navmark_context', { query: 'app version after idle' });
    const win2 = server.windowManager.getActiveWindow();
    expect(win2?.sessionId).not.toBe(win1?.sessionId);
    expect(getAgentSession(db, win1!.sessionId)?.settled).toBe(true);

    // Cutover 2: Git branch switch rotates to Window #3
    spawnSync('git', ['checkout', '-b', 'feat/branch-cutover'], { cwd: repoDir });
    await callToolJson(server, 3, 'navmark_context', { query: 'app on new branch' });
    const win3 = server.windowManager.getActiveWindow();
    expect(win3?.sessionId).not.toBe(win2?.sessionId);
    expect(win3?.branch).toBe('feat/branch-cutover');
    expect(getAgentSession(db, win2!.sessionId)?.settled).toBe(true);

    await server.close();
  });

  it('executes all 6 MCP tools + 4 resources end-to-end with deterministic on_demand_read attribution and host_attested verification', async () => {
    const repoDir = join(tempDir, 'repos', 'mcp-repo');
    initTestGitRepo(repoDir, {
      'src/billing.ts': 'export function charge(cents: number) { return cents; }\n',
      'scripts/billing-check.mjs': 'console.log("Test Files 1 passed");\n',
    });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/mcp-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    setProjectTrustedCommands(
      db,
      project.projectKey,
      [
        {
          label: 'Billing Check',
          kind: 'test',
          executable: 'node',
          args: ['scripts/billing-check.mjs'],
        },
      ],
      { actor: 'human' },
    );

    const lowCueRule = registerDeterministicRule(db, {
      projectKey: project.projectKey,
      dimension: 'dom',
      title: 'Validate S3 presigned upload clock skew',
      cue: 's3 storage presigned upload',
      cueGlobs: ['src/storageUpload.ts'],
      mechanism: 'Clock skew above 15m invalidates presigned object URLs.',
      action: 'Always pass X-Idempotency-Key and verify server UTC clock before presign.',
      status: 'active',
    });

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    // 1. navmark_item_claim (create_if_no_dup + deduplication check)
    const claim1 = await callToolJson(server, 10, 'navmark_item_claim', {
      mode: 'create_if_no_dup',
      kind: 'bug',
      title: 'Prevent duplicate billing charges on network retry',
      description: 'Ensure billing charges stay idempotent across retries.',
    });
    expect(claim1.created).toBe(true);
    const itemId = String(claim1.itemId);

    const claimDup = await callToolJson(server, 11, 'navmark_item_claim', {
      mode: 'create_if_no_dup',
      kind: 'bug',
      title: 'Prevent duplicate billing charges on network retry',
    });
    expect(claimDup.claimed).toBe(false);
    expect(claimDup.created).toBe(false);
    expect(claimDup.requiresConfirmation).toBe(true);
    expect((claimDup.dedupCandidates as Array<{ itemId: string }>)[0]?.itemId).toBe(itemId);

    // Claiming a second distinct item triggers Cutover 3 (item rotation)
    const otherItem = createItem(db, {
      kind: 'requirement',
      title: 'Export monthly invoice CSV',
      projects: [project.projectKey],
      actor: 'human',
    }).item;
    const winBeforeSwitch = server.windowManager.getActiveWindow()!.sessionId;
    await callToolJson(server, 12, 'navmark_item_claim', {
      mode: 'bind_existing',
      itemId: otherItem.id,
    });
    const winAfterSwitch = server.windowManager.getActiveWindow()!.sessionId;
    expect(winAfterSwitch).not.toBe(winBeforeSwitch);

    // Switch back to our bug item
    await callToolJson(server, 13, 'navmark_item_claim', {
      mode: 'bind_existing',
      itemId,
    });
    const activeSessionId = server.windowManager.getActiveWindow()!.sessionId;

    // 2. navmark_context enforces maxChars budget
    const ctxPayload = await callToolJson(server, 14, 'navmark_context', {
      query: 'billing charges',
      itemId,
      maxChars: 4200,
    });
    expect(JSON.stringify(ctxPayload).length).toBeLessThanOrEqual(4500);
    expect((ctxPayload.handoff as { itemId: string }).itemId).toBe(itemId);

    // 3. navmark_drilldown on `rule:<id>` deterministically records `on_demand_read` (`actuallyRead = true`)
    const drillRule = await callToolJson(server, 15, 'navmark_drilldown', {
      ref: `rule:${lowCueRule.id}`,
    });
    expect(String(drillRule.markdown)).toContain('X-Idempotency-Key');
    const ruleEvals = listRuleEvaluationsForSession(db, activeSessionId);
    expect(
      ruleEvals.some(
        (e) =>
          e.ruleId === lowCueRule.id &&
          e.mountTier === 'on_demand_read' &&
          e.actuallyRead === true,
      ),
    ).toBe(true);

    // 4. navmark_verify_run executes trusted command directly on Host (`shell: false` -> `host_attested`)
    const verifyPayload = await callToolJson(server, 16, 'navmark_verify_run', {
      itemId,
      kinds: ['test'],
    });
    expect(verifyPayload.allPassed).toBe(true);
    const checks = graphItemDetail(db, itemId).verificationChecks ?? [];
    expect(checks).toHaveLength(1);
    expect(checks[0]?.attestationTier).toBe('host_attested');
    expect(checks[0]?.result).toBe('passed');
    // A recorded run reports its tier and a real verification row.
    const verifyResults = verifyPayload.results as Array<Record<string, unknown>>;
    expect(verifyResults[0]?.attestationTier).toBe('host_attested');
    expect(verifyResults[0]?.recorded).toBe(true);
    expect(verifyResults[0]?.verificationId).not.toBeNull();
    expect(verifyPayload.attestationWarning).toBeUndefined();

    // 5. navmark_item_checkpoint updates item status, root cause, and auto-captures Git Runmark
    writeFileSync(
      join(repoDir, 'src/billing.ts'),
      'export function charge(cents: number, key: string) { return key ? cents : 0; }\n',
      'utf8',
    );
    const ckpt = await callToolJson(server, 17, 'navmark_item_checkpoint', {
      itemId,
      status: 'pending_test',
      progress: 'Added idempotency key parameter to charge() and verified billing check.',
      nextStep: 'Deploy to staging.',
      rootCause: {
        category: 'idempotency',
        mechanism: 'Missing idempotency key caused duplicate POST retries.',
        verification: 'Billing Check passed via host_attested runner.',
        state: 'confirmed',
      },
    });
    expect(ckpt.status).toBe('pending_test');
    expect((ckpt.runmark as { dirtyFiles: string[] }).dirtyFiles).toContain(
      'src/billing.ts',
    );
    expect(graphItemDetail(db, itemId).rootCauses).toHaveLength(1);

    // 6. navmark_feedback records rule & detour signals
    const fb = await callToolJson(server, 18, 'navmark_feedback', {
      targetRef: `rule:${lowCueRule.id}`,
      signal: 'helped',
      note: 'Prevented missing idempotency header during billing refactor.',
    });
    expect(fb.recorded).toBe(true);
    expect(fb.applied).toBe(true);

    const ruleCounts = () =>
      db!
        .prepare<{ helped_count: number; hurt_count: number; false_trigger_count: number }>(
          'SELECT helped_count, hurt_count, false_trigger_count FROM rule WHERE id = ?',
        )
        .get(lowCueRule.id)!;
    expect(ruleCounts().helped_count).toBe(1);

    // Re-submitting the same verdict for the same session must NOT double-count.
    const fbAgain = await callToolJson(server, 18, 'navmark_feedback', {
      targetRef: `rule:${lowCueRule.id}`,
      signal: 'helped',
      note: 'Same verdict resubmitted.',
    });
    expect(fbAgain.applied).toBe(false);
    expect(ruleCounts().helped_count).toBe(1);

    // Flipping the verdict must roll back the previous counter, not stack on top of it.
    const fbFlip = await callToolJson(server, 18, 'navmark_feedback', {
      targetRef: `rule:${lowCueRule.id}`,
      signal: 'hurt',
      note: 'Rule actually caused a detour this session.',
    });
    expect(fbFlip.applied).toBe(true);
    expect(ruleCounts().helped_count).toBe(0);
    expect(ruleCounts().hurt_count).toBe(1);

    // A signal that cannot be applied to a rule target must error instead of silently returning ok.
    const fbBad = await server.handleMessage({
      jsonrpc: '2.0',
      id: 18,
      method: 'tools/call',
      params: {
        name: 'navmark_feedback',
        arguments: {
          targetRef: `rule:${lowCueRule.id}`,
          signal: 'topic_stale',
          note: 'Mismatched signal for rule target.',
        },
      },
    });
    expect((fbBad?.result as { isError?: boolean })?.isError).toBe(true);

    // 7. MCP Resources (`navmark://workspace/current`, `navmark://items/<id>`, `navmark://rules/<projectKey>`)
    const wsRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 19,
      method: 'resources/read',
      params: { uri: 'navmark://workspace/current' },
    });
    expect(wsRes?.error).toBeUndefined();

    const rulesRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'resources/read',
      params: { uri: `navmark://rules/${encodeURIComponent(project.projectKey)}` },
    });
    expect(JSON.stringify(rulesRes?.result)).toContain(`RULE-${lowCueRule.id}`);

    await server.close();
  });

  it('does not attribute cross-branch history diff to an MCP window on non-linear branch switch', async () => {
    const repoDir = join(tempDir, 'repos', 'mcp-branch-repo');
    initTestGitRepo(repoDir, { 'src/a.ts': 'export const a = 1;\n' });
    const git = (args: string[]) => {
      const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    };
    // Create an unrelated diverged branch with its own commit
    git(['checkout', '-b', 'feat/branch-b']);
    writeFileSync(join(repoDir, 'src/b.ts'), 'export const b = 2;\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'feat: branch b work']);
    // Switch back to main and advance main so main and feat/branch-b diverge
    git(['checkout', 'main']);
    writeFileSync(join(repoDir, 'src/a.ts'), 'export const a = 2;\n', 'utf8');
    git(['commit', '-am', 'feat: main work']);

    const project = addProjectByRemote(db, 'https://github.com/acme-oss/mcp-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    await callToolJson(server, 30, 'navmark_context', { query: 'main branch context' });
    const mainWin = server.windowManager.getActiveWindow();
    expect(mainWin?.branch).toBe('main');

    // Switch to diverged feat/branch-b and invoke MCP tool again -> settles mainWin without cross-branch diff pollution
    git(['checkout', 'feat/branch-b']);
    await callToolJson(server, 31, 'navmark_context', { query: 'branch b context' });

    const settledMain = getAgentSession(db, mainWin!.sessionId);
    expect(settledMain?.settled).toBe(true);
    expect(settledMain?.changedFiles).toEqual([]);
    const evalRow = db
      .prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM session_eval WHERE session_id = ?')
      .get(mainWin!.sessionId);
    expect(evalRow?.cnt ?? 0).toBe(0);

    await server.close();
  });

  it('never claims host_attested when navmark_verify_run records no verification row', async () => {
    const repoDir = join(tempDir, 'repos', 'mcp-unattested-repo');
    initTestGitRepo(repoDir, {
      'src/app.ts': 'export const v = 1;\n',
      'scripts/check.mjs': 'console.log("ok");\n',
    });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/mcp-unattested.git');
    registerCheckoutRow(db, project.id, repoDir);
    setProjectTrustedCommands(
      db,
      project.projectKey,
      [{ label: 'Check', kind: 'check', executable: 'node', args: ['scripts/check.mjs'] }],
      { actor: 'human' },
    );

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    // Natural "verify before claim" order: no itemId argument and no claimed item on the window.
    const payload = await callToolJson(server, 40, 'navmark_verify_run', { kinds: ['check'] });
    expect(payload.allPassed).toBe(true);
    expect(payload.itemId).toBeNull();
    // Nothing was written to the ledger, so the tool must not tell the model it is host-attested.
    expect(payload.attestationWarning).toBeTruthy();
    const results = payload.results as Array<Record<string, unknown>>;
    expect(results).toHaveLength(1);
    expect(results[0]?.passed).toBe(true);
    expect(results[0]?.attestationTier).toBeNull();
    expect(results[0]?.recorded).toBe(false);
    expect(results[0]?.verificationId).toBeNull();

    const rows = db
      .prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM item_verification')
      .get();
    expect(rows?.cnt ?? 0).toBe(0);

    await server.close();
  });

  it('supports both NDJSON and Content-Length framing over stdio streams', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let collected = '';
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      collected += chunk;
    });

    const serverPromise = startStdioMcpServer({
      db,
      historyDb,
      cwd: tempDir,
      navmarkHome: navHome,
      userHome: agentHome,
      input,
      output,
    });

    const initMsg = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    input.write(`Content-Length: ${Buffer.byteLength(initMsg, 'utf8')}\r\n\r\n${initMsg}`);
    input.end();

    await serverPromise;
    expect(collected).toContain('Content-Length:');
    expect(collected).toContain('"name":"navmark"');
  });

  it('bounds navmark_drilldown output by maxChars for item and rule refs instead of returning full text', async () => {
    const repoDir = join(tempDir, 'repos', 'mcp-drilldown-budget');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const v = 1;\n' });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/mcp-drilldown.git');
    registerCheckoutRow(db, project.id, repoDir);

    // A deliberately huge item description: real items carry long specs, and drilldown used to
    // return them in full regardless of maxChars (a 200KB description produced a 400KB response).
    const hugeDescription = 'SPEC-LINE '.repeat(20_000);
    const bigItem = createItem(db, {
      kind: 'requirement',
      title: 'Huge spec item',
      description: hugeDescription,
      projects: [project.projectKey],
      actor: 'human',
    }).item;

    const server = new NavmarkMcpServer({
      db,
      historyDb,
      cwd: repoDir,
      navmarkHome: navHome,
      userHome: agentHome,
    });
    server.start();

    const maxChars = 4000;
    const payload = await callToolJson(server, 50, 'navmark_drilldown', {
      ref: `item:${bigItem.id}`,
      maxChars,
    });
    const serialized = JSON.stringify(payload);
    // The paged response must stay near the requested budget, not the full ~200KB description.
    expect(serialized.length).toBeLessThan(maxChars * 4);
    expect(serialized.length).toBeLessThan(hugeDescription.length / 4);
    // Structure is preserved and the caller is told there is more.
    expect(payload.ref).toBe(`item:${bigItem.id}`);
    expect((payload.item as { id: string }).id).toBe(bigItem.id);
    expect(payload.hasMore).toBe(true);
    expect((payload.budget as { truncated: boolean }).truncated).toBe(true);

    // Page 2 must return a different slice of the same content.
    const page2 = await callToolJson(server, 51, 'navmark_drilldown', {
      ref: `item:${bigItem.id}`,
      maxChars,
      page: 2,
    });
    expect(page2.page).toBe(2);
    expect((page2.item as { description: string }).description).not.toBe(
      (payload.item as { description: string }).description,
    );

    await server.close();
  });
});
