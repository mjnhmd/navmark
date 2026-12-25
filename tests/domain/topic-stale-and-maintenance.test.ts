import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { TokenBudgetExceededError } from '../../src/domain/aiProvider.js';
import { writeInstallation } from '../../src/domain/installation.js';
import { knowledgeMetrics } from '../../src/domain/knowledgeMetrics.js';
import { runDefaultMaintenance } from '../../src/domain/maintenance.js';
import {
  listTopics,
  proposeTopics,
  recompileTopicWithAi,
  runTopicRecompiles,
  showTopic,
} from '../../src/domain/topics.js';
import { fullScan } from '../../src/indexer/fullScan.js';

function initGitRepo(repoDir: string, remoteUrl: string, files: Record<string, string>): void {
  mkdirSync(repoDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(repoDir, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    }
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.org']);
  git(['config', 'user.name', 'Test Developer']);
  git(['remote', 'add', 'origin', remoteUrl]);
  git(['add', '.']);
  git(['commit', '-m', 'chore: initial commit']);
}

function computeLegacyFullDigest(db: Db, topicId: number): string {
  const rows = db
    .prepare<{ source_id: number; ordinal: number; chunk_digest: string; role: string }>(
      `SELECT e.source_id, e.ordinal, e.chunk_digest, e.role
         FROM knowledge_topic_evidence e
         JOIN source s ON s.id = e.source_id
        WHERE e.topic_id = ?
        ORDER BY s.path, e.ordinal`,
    )
    .all(topicId);
  const hash = createHash('sha256');
  for (const row of rows) {
    hash.update(`${row.source_id}:${row.ordinal}:${row.chunk_digest}:${row.role}\n`);
  }
  return hash.digest('hex');
}

describe('Topic 64-char digest compatibility and nightly auto-recompile', () => {
  let tempDir = '';
  let workspaceRoot = '';
  let repoDir = '';
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;
  const projectKey = 'github.com/acme-oss/topic-maint-demo';

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-topic-maint-'));
    workspaceRoot = join(tempDir, 'workspace');
    repoDir = join(workspaceRoot, 'topic-maint-demo');
    mkdirSync(workspaceRoot, { recursive: true });

    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent');

    initGitRepo(repoDir, `https://${projectKey}.git`, {
      'README.md': '# Topic Maintenance Demo\n\nCore retry engine lives in src/retry.ts.\n',
      'docs/features/auth.md': '# Auth Flow\n\nToken validation lives in src/auth.ts.\n',
      'docs/features/cache.md': '# Cache Layer\n\nLRU cache lives in src/cache.ts.\n',
      'src/retry.ts': 'export function retryWithBackoff(n: number): number {\n  return n * 2;\n}\n',
      'src/auth.ts': 'export function verifyToken(t: string): boolean {\n  return t.length > 0;\n}\n',
      'src/cache.ts': 'export function cacheKey(k: string): string {\n  return `k:${k}`;\n}\n',
    });

    db = openDb(join(tempDir, 'navmark.db'));
    await fullScan(db, { roots: [workspaceRoot], docs: true, activities: false });
    proposeTopics(db, projectKey, { synthesizeDeterministic: true });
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

  it('treats exact legacy 64-char SHA-256 summary_digest as fresh while still detecting tampered or drifted topics', async () => {
    const authTopic = listTopics(db, projectKey).find((t) => t.topicKey === 'feature:auth')!;
    expect(authTopic).toBeTruthy();

    const compiled = await recompileTopicWithAi(db, authTopic.id, {
      model: 'mock-ai',
      transport: async () => ({
        text: 'Auth flow verified against [code:src/auth.ts:1].',
        model: 'mock-ai',
      }),
    });
    expect(compiled.ok).toBe(true);
    expect(showTopic(db, authTopic.id).summaryStale).toBe(false);

    // Simulate legacy migrated row storing full 64-char SHA-256 summary_digest
    const fullDigest = computeLegacyFullDigest(db, authTopic.id);
    expect(fullDigest).toHaveLength(64);
    db.prepare('UPDATE knowledge_topic SET summary_digest = ? WHERE id = ?').run(
      fullDigest,
      authTopic.id,
    );

    const legacyView = showTopic(db, authTopic.id);
    expect(legacyView.summaryStale).toBe(false);
    expect(legacyView.needsCompile).toBe(false);
    expect(knowledgeMetrics(db, { days: 30 }).topics.stale).toBe(0);

    // Tampered second half of 64-char digest MUST still be treated as stale (no weak prefix match)
    const tampered = `${fullDigest.slice(0, 32)}${'0'.repeat(32)}`;
    db.prepare('UPDATE knowledge_topic SET summary_digest = ? WHERE id = ?').run(
      tampered === fullDigest ? `${fullDigest.slice(0, 32)}${'f'.repeat(32)}` : tampered,
      authTopic.id,
    );
    expect(showTopic(db, authTopic.id).summaryStale).toBe(true);

    // Restore exact 64-char digest, then modify cited source file -> code drift MUST still mark stale
    db.prepare('UPDATE knowledge_topic SET summary_digest = ? WHERE id = ?').run(
      fullDigest,
      authTopic.id,
    );
    expect(showTopic(db, authTopic.id).summaryStale).toBe(false);
    writeFileSync(
      join(repoDir, 'src/auth.ts'),
      'export function verifyToken(t: string): boolean {\n  return t.trim().length > 4;\n}\n',
      'utf8',
    );
    const drifted = showTopic(db, authTopic.id);
    expect(drifted.staleCode).toBe(1);
    expect(drifted.summaryStale).toBe(true);
  });

  it('prioritizes stale AI topics over deterministic outlines, skips unavailable sources, cools down failed attempts, and respects budget & lease fences', async () => {
    const topics = listTopics(db, projectKey);
    const overviewTopic = topics.find((t) => t.topicKey === 'overview:project')!;
    const authTopic = topics.find((t) => t.topicKey === 'feature:auth')!;
    const cacheTopic = topics.find((t) => t.topicKey === 'feature:cache')!;

    // Compile authTopic with AI, then mutate src/auth.ts so authTopic becomes stale while overview/cache remain deterministic outlines
    const initCompile = await recompileTopicWithAi(db, authTopic.id, {
      model: 'mock-ai',
      transport: async () => ({
        text: 'Initial auth summary citing [code:src/auth.ts:1].',
        model: 'mock-ai',
      }),
    });
    expect(initCompile.ok).toBe(true);
    writeFileSync(
      join(repoDir, 'src/auth.ts'),
      'export function verifyToken(t: string): boolean {\n  return t.startsWith("nm_");\n}\n',
      'utf8',
    );
    expect(showTopic(db, authTopic.id).summaryStale).toBe(true);

    // Mark cacheTopic's source as stale/unavailable -> batch runner MUST skip it
    const cacheSourceId = showTopic(db, cacheTopic.id).evidence[0]!.sourceId;
    db.prepare("UPDATE source SET state = 'stale' WHERE id = ?").run(cacheSourceId);

    // Limit=1 should pick the stale AI topic (authTopic) BEFORE deterministic overviewTopic
    const firstBatch = await runTopicRecompiles(db, {
      model: 'mock-ai',
      limit: 1,
      transport: async () => ({
        text: 'Refreshed auth summary citing [code:src/auth.ts:1].',
        model: 'mock-ai',
      }),
    });
    expect(firstBatch.attempted).toBe(1);
    expect(firstBatch.succeeded).toBe(1);
    expect(firstBatch.results[0]?.topicId).toBe(authTopic.id);
    expect(showTopic(db, authTopic.id).summaryStale).toBe(false);

    // Failed attempt on overviewTopic enters cooldown; unavailable cacheTopic is skipped
    const t0 = new Date('2026-12-25T03:40:00.000Z');
    const failedBatch = await runTopicRecompiles(db, {
      model: 'mock-ai',
      limit: 5,
      now: t0,
      transport: async () => ({
        text: 'Broken summary citing [code:src/does-not-exist.ts:1].',
        model: 'mock-ai',
      }),
    });
    expect(failedBatch.attempted).toBe(1);
    expect(failedBatch.failed).toBe(1);
    expect(failedBatch.results[0]?.topicId).toBe(overviewTopic.id);

    // Next night (24h later, inside 72h cooldown): overviewTopic is skipped
    const t1 = new Date(Date.now() + 1000);
    const cooledDownBatch = await runTopicRecompiles(db, {
      model: 'mock-ai',
      limit: 5,
      now: t1,
      transport: async () => ({
        text: 'Should not run during cooldown [code:src/retry.ts:1].',
        model: 'mock-ai',
      }),
    });
    expect(cooledDownBatch.attempted).toBe(0);

    // After 72h cooldown expires: overviewTopic is eligible again; budget exhaustion stops cleanly
    const tAfterCooldown = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);
    const budgetBatch = await runTopicRecompiles(db, {
      model: 'mock-ai',
      limit: 5,
      now: tAfterCooldown,
      transport: async () => {
        throw new TokenBudgetExceededError(1_500_000, 1_500_000);
      },
    });
    expect(budgetBatch.budgetExceeded).toBe(true);
    expect(budgetBatch.attempted).toBe(0);
    expect(budgetBatch.failed).toBe(0);

    // Lease expiration fence MUST propagate rather than being swallowed as compile_failed
    await expect(
      runTopicRecompiles(db, {
        model: 'mock-ai',
        limit: 5,
        now: tAfterCooldown,
        assertFence: () => {
          throw new Error('Maintenance lease expired; aborting remaining writes');
        },
        transport: async () => ({
          text: 'Should never commit [code:src/retry.ts:1].',
          model: 'mock-ai',
        }),
      }),
    ).rejects.toThrow('lease expired');
  });

  it('automatically recompiles stale topics during runDefaultMaintenance when AI mode is openai-compatible', async () => {
    const authTopic = listTopics(db, projectKey).find((t) => t.topicKey === 'feature:auth')!;
    const initCompile = await recompileTopicWithAi(db, authTopic.id, {
      model: 'mock-ai',
      transport: async () => ({
        text: 'Initial auth summary citing [code:src/auth.ts:1].',
        model: 'mock-ai',
      }),
    });
    expect(initCompile.ok).toBe(true);

    // Mutate cited code file so authTopic becomes stale
    writeFileSync(
      join(repoDir, 'src/auth.ts'),
      'export function verifyToken(t: string): boolean {\n  return t.length >= 16;\n}\n',
      'utf8',
    );
    expect(showTopic(db, authTopic.id).summaryStale).toBe(true);

    // Configure openai-compatible mode in isolated NAVMARK_HOME
    writeInstallation({
      projectRoots: [workspaceRoot],
      ai: {
        mode: 'openai-compatible',
        baseUrl: 'https://llm.example.invalid/v1',
        model: 'mock-nightly-model',
      },
    });

    const result = await runDefaultMaintenance(db, {
      aiBatch: { summaries: 0, digests: 0, topics: 1 },
      aiTransports: {
        topic: async () => ({
          text: 'Nightly auto-recompiled auth summary citing [code:src/auth.ts:1].',
          model: 'mock-nightly-model',
        }),
      },
      refreshHistory: async () => ({
        backend: 'builtin',
        scope: 'local_device',
        status: 'succeeded',
        filesDiscovered: 0,
        filesUpdated: 0,
        filesSkipped: 0,
        sessionsIndexed: 0,
        completedAt: new Date().toISOString(),
        warnings: [],
      }),
      selfHeal: false,
    });

    expect(result.status).toBe('succeeded');
    const aiPhase = result.phases.find((p) => p.name === 'ai');
    expect(aiPhase).toBeTruthy();
    expect(aiPhase?.status).toBe('succeeded');
    expect(aiPhase?.summary).toContain('topics 1/1');
    expect(aiPhase?.counts?.topicSucceeded).toBe(1);

    const refreshed = showTopic(db, authTopic.id);
    expect(refreshed.summaryStale).toBe(false);
    expect(refreshed.staleCode).toBe(0);
    expect(refreshed.verification).toBe('verified');
    expect(refreshed.generatedBy).toBe('ai:mock-nightly-model');
  });
});
