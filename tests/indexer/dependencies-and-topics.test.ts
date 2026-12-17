import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { listRelations } from '../../src/domain/graph.js';
import { searchProjectKnowledge } from '../../src/domain/knowledgeSearch.js';
import { autoProposeTopics, listTopics, showTopic } from '../../src/domain/topics.js';
import { syncProjectDependencies } from '../../src/indexer/dependencies.js';
import { fullScan } from '../../src/indexer/fullScan.js';

function initGitRepo(
  repoDir: string,
  remoteUrl: string,
  files: Record<string, string>,
  commitMessage = 'chore: initial commit',
): void {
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
  git(['commit', '-m', commitMessage]);
}

describe('Multi-Language Cross-Repo Indexer & Zero-LLM Knowledge Topics', () => {
  let tempDir = '';
  let workspaceRoot = '';
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-indexer-test-'));
    workspaceRoot = join(tempDir, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });

    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent');

    db = openDb(join(tempDir, 'navmark.db'));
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

  it('discovers cross-repo edges across Node, Go, Rust, Python, Gradle, and Git submodules while staying strictly read-only', async () => {
    const sharedCoreDir = join(workspaceRoot, 'shared-core');
    const webAppDir = join(workspaceRoot, 'web-app');
    const goServiceDir = join(workspaceRoot, 'go-service');
    const rustEngineDir = join(workspaceRoot, 'rust-engine');
    const pyWorkerDir = join(workspaceRoot, 'py-worker');
    const androidShellDir = join(workspaceRoot, 'mobile-shell');

    initGitRepo(sharedCoreDir, 'https://github.com/acme-oss/shared-core.git', {
      'README.md': '# Shared Core\n\nProvides transport framing and token redaction primitives.\n',
      'ARCHITECTURE.md':
        '# Architecture\n\n## Framing Layer\n\nZero-copy ring buffer framing for local IPC.\n\n## Security Policy\n\nTwo-pass secret redaction before persistence.\n',
      'docs/adr/0001-sqlite-wal.md':
        '# ADR 0001: SQLite WAL Concurrency\n\nUse WAL journaling with busy_timeout=5000ms.\n',
      'packages/protocol/README.md':
        '# Protocol Package\n\nJSON-RPC 2.0 schema definitions.\n',
      'src/framing.ts': 'export function encodeFrame(payload: string): string {\n  return payload;\n}\n',
    });

    initGitRepo(webAppDir, 'https://github.com/acme-oss/web-app.git', {
      'package.json': JSON.stringify(
        {
          name: '@acme/web-app',
          version: '1.0.0',
          dependencies: {
            '@acme/shared-core': 'file:../shared-core',
          },
        },
        null,
        2,
      ),
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "../shared-core/packages/*"\n',
      '.gitmodules':
        '[submodule "vendor/shared-core"]\n\tpath = vendor/shared-core\n\turl = https://github.com/acme-oss/shared-core.git\n',
      'README.md': '# Web App\n\nFrontend dashboard consuming shared-core.\n',
    });

    initGitRepo(goServiceDir, 'https://github.com/acme-oss/go-service.git', {
      'go.mod':
        'module github.com/acme-oss/go-service\n\ngo 1.22\n\nreplace github.com/acme-oss/shared-core => ../shared-core\n',
      'go.work': 'go 1.22\n\nuse (\n\t.\n\t../shared-core\n)\n',
    });

    initGitRepo(rustEngineDir, 'https://github.com/acme-oss/rust-engine.git', {
      'Cargo.toml':
        '[package]\nname = "rust-engine"\nversion = "0.1.0"\n\n[dependencies]\nshared_core = { path = "../shared-core" }\n',
    });

    initGitRepo(pyWorkerDir, 'https://github.com/acme-oss/py-worker.git', {
      'pyproject.toml':
        '[project]\nname = "py-worker"\nversion = "0.1.0"\n\n[tool.uv.sources]\nshared-core = { path = "../shared-core", editable = true }\n',
    });

    initGitRepo(androidShellDir, 'https://github.com/acme-oss/mobile-shell.git', {
      'settings.gradle.kts':
        'rootProject.name = "mobile-shell"\ninclude(":shared-core")\nproject(":shared-core").projectDir = file("../shared-core")\n',
    });

    const scanReport = await fullScan(db, {
      roots: [workspaceRoot],
      docs: true,
      activities: true,
    });

    expect(scanReport.projects).toBe(6);
    expect(scanReport.failures).toEqual([]);

    // Verify scanned repos remained 100% clean (read-only Git guarantee)
    for (const dir of [sharedCoreDir, webAppDir, goServiceDir, rustEngineDir, pyWorkerDir, androidShellDir]) {
      const st = spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' });
      expect(st.stdout.trim()).toBe('');
    }

    const depSync = syncProjectDependencies(db);
    expect(depSync.applied).toBeGreaterThanOrEqual(5);

    const relations = listRelations(db);
    const targetCoreEdges = relations.filter(
      (r) => r.targetProjectKey === 'github.com/acme-oss/shared-core',
    );
    const sourcesToCore = new Set(targetCoreEdges.map((r) => r.sourceProjectKey));

    expect(sourcesToCore.has('github.com/acme-oss/web-app')).toBe(true);
    expect(sourcesToCore.has('github.com/acme-oss/go-service')).toBe(true);
    expect(sourcesToCore.has('github.com/acme-oss/rust-engine')).toBe(true);
    expect(sourcesToCore.has('github.com/acme-oss/py-worker')).toBe(true);
    expect(sourcesToCore.has('github.com/acme-oss/mobile-shell')).toBe(true);

    // Verify doc_chunk_fts search works in Zero-LLM mode
    const searchRes = await searchProjectKnowledge(db, {
      query: 'ring buffer framing',
      projectKey: 'github.com/acme-oss/shared-core',
    });
    expect(searchRes.hits.length).toBeGreaterThan(0);
    expect(searchRes.hits[0]!.path).toBe('ARCHITECTURE.md');

    // Verify Zero-LLM deterministic topic outline generation
    const proposed = autoProposeTopics(db, ['github.com/acme-oss/shared-core']);
    expect(proposed.errors).toEqual([]);
    expect(proposed.topics).toBeGreaterThanOrEqual(3);

    const topics = listTopics(db, 'github.com/acme-oss/shared-core');
    expect(topics.length).toBeGreaterThanOrEqual(3);
    const archTopic = topics.find((t) => t.topicKey === 'architecture') ?? topics[0]!;
    const fullTopic = showTopic(db, archTopic.id);
    expect(fullTopic.generatedBy).toBe('deterministic_outline');
    expect(fullTopic.summary).toBeTruthy();
    expect(fullTopic.evidence.length).toBeGreaterThan(0);
  });
});
