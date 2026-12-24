import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, openHistoryDb, type Db } from '../../src/db/index.js';
import { refreshHistory } from '../../src/domain/history.js';
import { writeInstallation } from '../../src/domain/installation.js';
import { addProjectLink, createItem } from '../../src/domain/items.js';
import { addProjectByRemote, setProjectTrustedCommands } from '../../src/domain/projects.js';
import {
  invalidateStaleVerificationsOnEdit,
  recordAttestedVerification,
} from '../../src/domain/worklinks.js';

function initRepo(dir: string, remoteUrl: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'index.js'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return realpathSync(dir);
}

describe('M1 Domain Regressions: history plugin home isolation & worklinks projectKey scoping', () => {
  let rootTmp = '';
  let navHome = '';
  let agentHome = '';
  let prevNavHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    prevNavHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    rootTmp = mkdtempSync(join(tmpdir(), 'navmark-m1-domain-'));
    navHome = join(rootTmp, 'navmark-home');
    agentHome = join(rootTmp, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
  });

  afterEach(() => {
    if (prevNavHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevNavHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (rootTmp) rmSync(rootTmp, { recursive: true, force: true });
  });

  it('loads history plugins from NAVMARK_HOME even when NAVMARK_AGENT_HOME points to an empty directory', async () => {
    const pluginDir = join(rootTmp, 'custom-history-plugin');
    mkdirSync(pluginDir, { recursive: true });
    const markerSessionId = 'plugin-isolated-sess-001';
    const transcriptFile = join(agentHome, 'custom-sess.jsonl');
    writeFileSync(
      transcriptFile,
      `${JSON.stringify({
        sessionId: markerSessionId,
        cwd: rootTmp,
        title: 'Loaded from NAVMARK_HOME',
        text: 'Plugin adapter works under NAVMARK_AGENT_HOME isolation',
        timestamp: '2026-12-24T00:00:00.000Z',
      })}\n`,
      'utf8',
    );
    writeFileSync(
      join(pluginDir, 'index.mjs'),
      `import { existsSync } from 'node:fs';
      import { join } from 'node:path';
      export default {
        id: 'test-history-plugin',
        version: '0.1.0',
        displayName: { en: 'Test History Plugin', 'zh-CN': '测试历史插件' },
        historyAdapters: [{
          harness: 'custom-harness',
          async discoverFiles(homeDir) {
            const target = join(homeDir, 'custom-sess.jsonl');
            return existsSync(target) ? [target] : [];
          },
          shouldSkipRawLine() {
            return false;
          },
          parseLine(record, meta) {
            meta.sessionId = record.sessionId || meta.sessionId;
            meta.cwd = record.cwd || meta.cwd;
            meta.title = record.title || meta.title;
            meta.startedAt = meta.startedAt || record.timestamp;
            meta.updatedAt = record.timestamp || meta.updatedAt;
            return [{
              ordinal: 1,
              kind: 'message',
              role: 'user',
              timestamp: record.timestamp ?? null,
              text: String(record.text ?? ''),
            }];
          },
        }],
      };\n`,
      'utf8',
    );

    writeInstallation({
      plugins: [{ package: pluginDir }],
    });

    const db: Db = openDb(':memory:');
    const historyDb: Db = openHistoryDb(':memory:');
    try {
      const res = await refreshHistory({
        fastOnly: false,
        options: {
          mainDb: db,
          historyDb,
          homeDir: agentHome,
        },
      });
      expect(res.sessionsIndexed).toBeGreaterThanOrEqual(1);
      const row = historyDb
        .prepare<{ session_id: string; harness: string }>(
          'SELECT session_id, harness FROM history_session WHERE session_id = ?',
        )
        .get(markerSessionId);
      expect(row).toEqual({ session_id: markerSessionId, harness: 'custom-harness' });
    } finally {
      historyDb.close();
      db.close();
    }
  });

  it('scopes invalidateStaleVerificationsOnEdit to params.projectKey when !params.itemId', () => {
    const repoA = initRepo(join(rootTmp, 'repo-a'), 'https://github.com/acme/repo-a.git');
    const repoB = initRepo(join(rootTmp, 'repo-b'), 'https://github.com/acme/repo-b.git');
    const db = openDb(':memory:');
    try {
      const projA = addProjectByRemote(db, 'https://github.com/acme/repo-a.git');
      const projB = addProjectByRemote(db, 'https://github.com/acme/repo-b.git');
      const now = '2026-12-24T00:00:00.000Z';
      db.prepare(
        `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
         VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
      ).run(projA.id, repoA, now, now, now);
      db.prepare(
        `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
         VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
      ).run(projB.id, repoB, now, now, now);

      setProjectTrustedCommands(
        db,
        projA.projectKey,
        [{ label: 'check-a', kind: 'check', executable: 'node', args: ['--version'] }],
        { actor: 'human' },
      );
      setProjectTrustedCommands(
        db,
        projB.projectKey,
        [{ label: 'check-b', kind: 'check', executable: 'node', args: ['--version'] }],
        { actor: 'human' },
      );

      const itemA = createItem(db, { kind: 'requirement', title: 'Task A', actor: 'human' }).item;
      const itemB = createItem(db, { kind: 'requirement', title: 'Task B', actor: 'human' }).item;
      addProjectLink(db, itemA.id, { projectKey: projA.projectKey });
      addProjectLink(db, itemB.id, { projectKey: projB.projectKey });

      const vA1 = recordAttestedVerification(db, {
        itemId: itemA.id,
        projectKey: projA.projectKey,
        attestationTier: 'host_attested',
        executedCommand: { executable: 'node', args: ['--version'] },
        executedCwd: repoA,
        exitCode: 0,
        outputExcerpt: 'ok',
      });
      const vB1 = recordAttestedVerification(db, {
        itemId: itemB.id,
        projectKey: projB.projectKey,
        attestationTier: 'host_attested',
        executedCommand: { executable: 'node', args: ['--version'] },
        executedCwd: repoB,
        exitCode: 0,
        outputExcerpt: 'ok',
      });
      expect(vA1.result).toBe('passed');
      expect(vB1.result).toBe('passed');

      // 1. Fingerprint-drift branch scoped by projectKey must ONLY invalidate repo-a
      const driftChanges = invalidateStaleVerificationsOnEdit(db, {
        workspaceDir: repoA,
        projectKey: projA.projectKey,
        currentCodeFingerprint: 'drifted-fp-only-for-repo-a',
        forceInvalidate: false,
      });
      expect(driftChanges).toBe(1);
      expect(
        db
          .prepare<{ result: string }>('SELECT result FROM item_verification WHERE item_id = ?')
          .get(itemA.id)?.result,
      ).toBe('stale');
      expect(
        db
          .prepare<{ result: string }>('SELECT result FROM item_verification WHERE item_id = ?')
          .get(itemB.id)?.result,
      ).toBe('passed');

      // Re-record A as passed, then test forceInvalidate branch scoped by projectKey
      recordAttestedVerification(db, {
        itemId: itemA.id,
        projectKey: projA.projectKey,
        attestationTier: 'hook_attested',
        executedCommand: { executable: 'node', args: ['--version'] },
        executedCwd: repoA,
        exitCode: 0,
        outputExcerpt: 'ok again',
      });

      const forceChanges = invalidateStaleVerificationsOnEdit(db, {
        workspaceDir: repoA,
        projectKey: projA.projectKey,
        forceInvalidate: true,
      });
      expect(forceChanges).toBe(1);
      expect(
        db
          .prepare<{ result: string }>('SELECT result FROM item_verification WHERE item_id = ?')
          .get(itemA.id)?.result,
      ).toBe('stale');
      expect(
        db
          .prepare<{ result: string }>('SELECT result FROM item_verification WHERE item_id = ?')
          .get(itemB.id)?.result,
      ).toBe('passed');
    } finally {
      db.close();
    }
  });
});
