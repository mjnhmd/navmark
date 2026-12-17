import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, openHistoryDb, type Db } from '../../src/db/index.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import {
  fastScanHistoryHeaders,
  historyInsight,
  HistoryProjectResolver,
  readHistory,
  searchHistory,
  syncHistoryIncremental,
} from '../../src/history/index.js';

function initSimpleRepo(repoDir: string, remoteUrl: string): void {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.org']);
  git(['config', 'user.name', 'Test Developer']);
  git(['remote', 'add', 'origin', remoteUrl]);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

function registerCheckoutRow(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-16T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, repoPath, now, now, now);
}

describe('Built-in Streaming Local Session History Engine', () => {
  let tempDir = '';
  let agentHome = '';
  let db: Db;
  let historyDb: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-history-test-'));
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(agentHome, { recursive: true });

    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'home');
    process.env.NAVMARK_AGENT_HOME = agentHome;

    db = openDb(join(tempDir, 'navmark.db'));
    historyDb = openHistoryDb(join(tempDir, 'history.db'));
  });

  afterEach(() => {
    db.close();
    historyDb.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('resolves projectKey across 3 tiers: checkout table, linked Git worktrees, and .git/config fallback', () => {
    const registeredRepo = join(tempDir, 'repos', 'core-service');
    initSimpleRepo(registeredRepo, 'https://github.com/acme-oss/core-service.git');
    const proj = addProjectByRemote(db, 'https://github.com/acme-oss/core-service.git');
    registerCheckoutRow(db, proj.id, registeredRepo);

    // Tier 2: create a real git worktree pointing back to registeredRepo
    const worktreePath = join(tempDir, 'worktrees', 'wt-feature-auth');
    const wtRes = spawnSync('git', ['worktree', 'add', '-b', 'feat/auth', worktreePath], {
      cwd: registeredRepo,
      encoding: 'utf8',
    });
    expect(wtRes.status).toBe(0);

    // Tier 3: an unregistered git repo on disk with an origin remote in .git/config
    const unregisteredRepo = join(tempDir, 'repos', 'cli-tool');
    initSimpleRepo(unregisteredRepo, 'git@github.com:acme-oss/cli-tool.git');

    const resolver = new HistoryProjectResolver(db);

    const tier1 = resolver.resolveCwd(join(registeredRepo, 'src', 'auth'));
    expect(tier1.projectKey).toBe('github.com/acme-oss/core-service');

    const tier2 = resolver.resolveCwd(worktreePath);
    expect(tier2.projectKey).toBe('github.com/acme-oss/core-service');

    const tier3 = resolver.resolveCwd(unregisteredRepo);
    expect(tier3.projectKey).toBe('github.com/acme-oss/cli-tool');
  });

  it('streams Claude Code and Codex JSONL transcripts, skips >2.5MB world_state blobs, redacts secrets, and supports two-stage + incremental indexing', async () => {
    const repoDir = join(tempDir, 'repos', 'stream-app');
    initSimpleRepo(repoDir, 'https://github.com/acme-oss/stream-app.git');
    const proj = addProjectByRemote(db, 'https://github.com/acme-oss/stream-app.git');
    registerCheckoutRow(db, proj.id, repoDir);

    // 1. Synthetic Claude Code transcript containing realistic secrets + tool commands + error_fix
    const claudeDir = join(agentHome, '.claude', 'projects', 'stream-app');
    mkdirSync(claudeDir, { recursive: true });
    const claudeFile = join(claudeDir, 'sess-claude-alpha.jsonl');
    const fakeApiKey = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const fakeGhPat = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
    const fakeUrlWithToken = 'https://api.example.org/v1/hook?access_token=supersecret987654321';

    const claudeLines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-claude-alpha',
        cwd: repoDir,
        gitBranch: 'fix/retry-backoff',
        timestamp: '2026-12-16T10:00:00.000Z',
        message: {
          role: 'user',
          content: `Fix exponential backoff jitter bug in retryQueue.ts. Key=${fakeApiKey} URL=${fakeUrlWithToken}`,
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-alpha',
        cwd: repoDir,
        timestamp: '2026-12-16T10:01:00.000Z',
        message: {
          model: 'claude-sonnet-4-5',
          role: 'assistant',
          content: [
            { type: 'text', text: `Running unit tests and updating src/retryQueue.ts (token ${fakeGhPat})` },
            {
              type: 'tool_use',
              name: 'Edit',
              input: { file_path: 'src/retryQueue.ts' },
            },
            {
              type: 'tool_use',
              name: 'Bash',
              input: { command: 'npm run test:retry' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-claude-alpha',
        cwd: repoDir,
        timestamp: '2026-12-16T10:01:30.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              is_error: true,
              content: 'AssertionError: expected retry delay 250ms to be <= 200ms (exit code 1)',
            },
          ],
        },
      }),
    ];
    writeFileSync(claudeFile, `${claudeLines.join('\n')}\n`, 'utf8');

    // 2. Synthetic Codex transcript with an oversized >2.5MB world_state blob line in the middle
    const codexDir = join(agentHome, '.codex', 'sessions', '2026', '12', '16');
    mkdirSync(codexDir, { recursive: true });
    const codexSessionId = '11111111-2222-3333-4444-555555555555';
    const codexFile = join(codexDir, `rollout-2026-12-16-${codexSessionId}.jsonl`);
    const giantPayload = 'x'.repeat(2_600_000);

    const codexLines = [
      JSON.stringify({
        timestamp: '2026-12-16T11:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: codexSessionId,
          cwd: repoDir,
          model: 'gpt-5-codex',
          git: { branch: 'feat/frame-codec' },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-16T11:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Implement binary frame codec checksum validation' }],
        },
      }),
      // Giant >2.5MB world_state line that MUST be skipped on raw bytes without breaking indexing
      `{"type":"world_state","timestamp":"2026-12-16T11:00:06.000Z","blob":"${giantPayload}"}`,
      JSON.stringify({
        timestamp: '2026-12-16T11:01:00.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'apply_patch',
          arguments: '*** Begin Patch\n*** Update File: src/frameCodec.ts\n@@\n+export const CRC_OK = true;\n*** End Patch',
        },
      }),
    ];
    writeFileSync(codexFile, `${codexLines.join('\n')}\n`, 'utf8');

    // Stage A: fast header scan (with recentFullCount: 0 so all files stay header_only initially)
    const stageA = await fastScanHistoryHeaders(db, historyDb, {
      homeDir: agentHome,
      recentFullCount: 0,
    });
    expect(stageA.filesDiscovered).toBe(2);
    expect(stageA.headerOnlyCount).toBe(2);

    const cursorBeforeRead = historyDb
      .prepare<{ status: string }>(
        `SELECT status FROM history_source_cursor WHERE file_path = ?`,
      )
      .get(codexFile);
    expect(cursorBeforeRead?.status).toBe('header_only');

    // On-demand full backfill when reading a header_only session!
    const readCodex = await readHistory(db, historyDb, {
      sessionId: codexSessionId,
      homeDir: agentHome,
    });
    expect(readCodex).not.toBeNull();
    expect(readCodex!.session.projectKey).toBe('github.com/acme-oss/stream-app');
    expect(readCodex!.messages.some((m) => m.text.includes('binary frame codec'))).toBe(true);

    const cursorAfterRead = historyDb
      .prepare<{ status: string }>(
        `SELECT status FROM history_source_cursor WHERE file_path = ?`,
      )
      .get(codexFile);
    expect(cursorAfterRead?.status).toBe('complete');

    // Stage B: incremental sync indexes the remaining header_only Claude Code session
    const stageB = await syncHistoryIncremental(db, historyDb, { homeDir: agentHome });
    expect(stageB.warnings).toEqual([]);
    expect(stageB.filesUpdated).toBeGreaterThanOrEqual(1);

    // Verify Pass-1 storage redaction: ZERO plaintext secrets anywhere in history_message
    const rawStoredRows = historyDb
      .prepare<{ content_redacted: string }>(`SELECT content_redacted FROM history_message`)
      .all();
    const allStoredText = rawStoredRows.map((r) => r.content_redacted).join('\n');
    expect(allStoredText).not.toContain(fakeApiKey);
    expect(allStoredText).not.toContain(fakeGhPat);
    expect(allStoredText).not.toContain('supersecret987654321');
    expect(allStoredText).toContain('<REDACTED>');

    // Verify FTS5 search + Pass-2 redaction
    const searchHits = await searchHistory(db, historyDb, {
      query: 'exponential backoff jitter',
      projectKey: 'github.com/acme-oss/stream-app',
      homeDir: agentHome,
      autoSync: false,
    });
    expect(searchHits.hits.length).toBeGreaterThan(0);
    expect(searchHits.hits[0]!.session.id).toBe('sess-claude-alpha');
    expect(searchHits.hits[0]!.snippets.join(' ')).not.toContain(fakeApiKey);

    // Verify incremental byte-offset append when a new message is appended to claudeFile
    appendFileSync(
      claudeFile,
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-alpha',
        cwd: repoDir,
        timestamp: '2026-12-16T10:05:00.000Z',
        message: {
          role: 'assistant',
          content: 'Clamped max jitter ceiling to 200ms and verified retry suite green.',
        },
      })}\n`,
      'utf8',
    );

    const appendSync = await syncHistoryIncremental(db, historyDb, { homeDir: agentHome });
    expect(appendSync.filesUpdated).toBe(1);

    const appendedSearch = await searchHistory(db, historyDb, {
      query: 'Clamped max jitter ceiling',
      homeDir: agentHome,
      autoSync: false,
    });
    expect(appendedSearch.hits.length).toBe(1);

    // Verify Zero-LLM insight modes: wip, how, fix, blame
    const wip = await historyInsight(db, historyDb, {
      mode: 'wip',
      projectKey: 'github.com/acme-oss/stream-app',
      homeDir: agentHome,
      autoSync: false,
    });
    const wipData = wip.data as { recentSessions: unknown[] };
    expect(wipData.recentSessions.length).toBe(2);

    const how = await historyInsight(db, historyDb, {
      mode: 'how',
      query: 'retry',
      projectKey: 'github.com/acme-oss/stream-app',
      homeDir: agentHome,
      autoSync: false,
    });
    const howData = how.data as { entries: Array<{ commands: string[] }> };
    expect(howData.entries.some((e) => e.commands.some((c) => c.includes('npm run test:retry')))).toBe(
      true,
    );

    const fix = await historyInsight(db, historyDb, {
      mode: 'fix',
      query: 'AssertionError',
      projectKey: 'github.com/acme-oss/stream-app',
      homeDir: agentHome,
      autoSync: false,
    });
    const fixData = fix.data as { fixes: Array<{ errorExcerpt: string }> };
    expect(fixData.fixes.some((e) => e.errorExcerpt.includes('AssertionError'))).toBe(true);

    const blame = await historyInsight(db, historyDb, {
      mode: 'blame',
      query: 'retryQueue',
      projectKey: 'github.com/acme-oss/stream-app',
      homeDir: agentHome,
      autoSync: false,
    });
    const blameData = blame.data as { entries: Array<{ touchedFiles: string[] }> };
    expect(blameData.entries.length).toBeGreaterThan(0);
  });
});
