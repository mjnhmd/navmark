import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SqliteDriverKind } from '../../src/db/driver.js';
import { openDb } from '../../src/db/index.js';
import { createItem } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { createRule } from '../../src/domain/rules.js';
import { createApp } from '../../src/server/app.js';
import type {
  ArchCheckSpec,
  ArchSnapshotView,
  ItemArchitectureEvaluation,
  Rule,
} from '../../src/shared/types.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

function runGit(repoDir: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function initGitRepo(repoDir: string, files: Record<string, string>): string {
  mkdirSync(repoDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.email', 'dev@navmark.dev']);
  runGit(repoDir, ['config', 'user.name', 'Test Developer']);
  runGit(repoDir, ['remote', 'add', 'origin', 'https://github.com/acme-oss/arch-api.git']);
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'chore: baseline']);
  return runGit(repoDir, ['rev-parse', 'HEAD']);
}

describe('Architecture Memory HTTP API (/projects/:key/architecture, /items/:id/architecture*, /rules/:id/check-spec)', () => {
  let tempDir = '';
  let navHome = '';
  const origNav = process.env.NAVMARK_HOME;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-arch-api-'));
    navHome = join(tempDir, 'navmark-home');
    mkdirSync(navHome, { recursive: true });
    process.env.NAVMARK_HOME = navHome;
  });

  afterEach(() => {
    if (origNav === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = origNav;
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  for (const driver of DRIVERS) {
    it(`[${driver}] serves project snapshot + compareBase, updates rule checkSpec, manages item contract with optimistic revision 409, waivers, and clause promotion`, async () => {
      const db = openDb(join(navHome, `api-${driver.replace(':', '_')}.db`), { driver });
      try {
        const repoDir = join(tempDir, `repo-${driver.replace(':', '_')}`);
        const baseSha = initGitRepo(repoDir, {
          'src/shared/dto.ts': 'export interface Dto { id: string; }\n',
          'src/domain/service.ts': "import type { Dto } from '../shared/dto.js';\nexport function load(): Dto { return { id: '1' }; }\n",
          'src/server/app.ts': "import { load } from '../domain/service.js';\nexport const v = load();\n",
        });

        // Create a feature branch introducing a new runtime dependency + a node built-in violation
        runGit(repoDir, ['checkout', '-b', 'feat/arch-api']);
        writeFileSync(
          join(repoDir, 'src/shared/dto.ts'),
          "import { resolve } from 'node:path';\nexport interface Dto { id: string; }\nexport const p = resolve('.');\n",
          'utf8',
        );
        mkdirSync(join(repoDir, 'src/mcp'), { recursive: true });
        writeFileSync(
          join(repoDir, 'src/mcp/tools.ts'),
          "import { load } from '../domain/service.js';\nexport const m = load();\n",
          'utf8',
        );

        const proj = addProjectByRemote(db, 'https://github.com/acme-oss/arch-api.git');
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO checkout (project_id, kind, path, state, default_branch, observed_at, created_at, updated_at)
           VALUES (?, 'clone', ?, 'ok', 'main', ?, ?, ?)`,
        ).run(proj.id, realpathSync(repoDir), now, now, now);

        const app = createApp(db);

        // 1. GET /api/projects/:key/architecture with includeTypeEdges=0 & compareBase
        const projRes = await app.request(
          `/api/projects/${encodeURIComponent(proj.projectKey)}/architecture?includeTypeEdges=0&compareBase=${baseSha}`,
        );
        expect(projRes.status).toBe(200);
        const projArch = (await projRes.json()) as ArchSnapshotView;
        expect(projArch.projectKey).toBe(proj.projectKey);
        expect(projArch.moduleEdges.some((e) => e.fromModule === 'src/domain' && e.toModule === 'src/shared')).toBe(false);
        expect(projArch.compareBaseRef).toBe(baseSha);
        expect(
          (projArch.addedModuleEdges ?? []).some(
            (e) => e.fromModule === 'src/mcp' && e.toModule === 'src/domain',
          ),
        ).toBe(true);

        // 2. PATCH /api/rules/:id/check-spec attaches structured guardrail (and rejects bad spec)
        const baseRule = createRule(db, {
          projectKey: proj.projectKey,
          dimension: 'inv',
          title: 'Shared layer stays runtime-neutral',
          cue: 'shared dto',
          cueGlobs: ['src/shared/**'],
          mechanism: 'Browser bundle cannot import node:*',
          action: 'Remove node:* from src/shared',
          status: 'active',
        });

        const badSpecRes = await app.request(`/api/rules/${baseRule.id}/check-spec`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            checkSpec: { id: 'bad', title: 'Bad', assert: { kind: 'unknown_kind' } },
          }),
        });
        expect(badSpecRes.status).toBe(400);

        const validSpec: ArchCheckSpec = {
          id: 'shared-no-node',
          title: 'Forbid Node built-ins in src/shared',
          scopeGlobs: ['src/shared/**'],
          assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
        };
        const patchSpecRes = await app.request(`/api/rules/${baseRule.id}/check-spec`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ checkSpec: validSpec }),
        });
        expect(patchSpecRes.status).toBe(200);
        const patchedRuleBody = (await patchSpecRes.json()) as { rule: Rule };
        expect(patchedRuleBody.rule.checkSpec?.id).toBe('shared-no-node');

        // 3. GET /api/items/:id/architecture evaluates inherited rule against dirty workspace
        const item = createItem(db, {
          kind: 'requirement',
          reuseId: 'REQ-0301',
          title: 'Refactor shared DTO',
          projects: [{ projectKey: proj.projectKey }],
        }).item;

        const itemGetRes = await app.request(`/api/items/${encodeURIComponent(item.id)}/architecture`);
        expect(itemGetRes.status).toBe(200);
        const initialEval = (await itemGetRes.json()) as ItemArchitectureEvaluation;
        expect(initialEval.mode).toBe('observe');
        expect(initialEval.overallStatus).toBe('fail');
        expect(initialEval.canReleaseGate).toBe(true); // observe mode does not block release

        // 4. PUT /api/items/:id/architecture switches to enforce + adds custom clause, then tests 409 conflict
        const customClause: ArchCheckSpec = {
          id: 'clause-no-mcp-to-server',
          title: 'MCP layer must not import server routes',
          assert: {
            kind: 'forbid_module_edge',
            fromModule: 'src/mcp',
            toModule: 'src/server',
          },
        };
        const putRes = await app.request(`/api/items/${encodeURIComponent(item.id)}/architecture`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'enforce',
            baseCommitSha: baseSha,
            clauses: [customClause],
            rejectedNotes: ['Do not move Hono router into src/shared'],
          }),
        });
        expect(putRes.status).toBe(200);
        const enforcedEval = (await putRes.json()) as ItemArchitectureEvaluation;
        expect(enforcedEval.mode).toBe('enforce');
        expect(enforcedEval.revision).toBe(1);
        expect(enforcedEval.canReleaseGate).toBe(false);
        expect(enforcedEval.rejectedNotes).toEqual(['Do not move Hono router into src/shared']);

        // Stale expectRevision -> 409 version_conflict
        const stalePutRes = await app.request(`/api/items/${encodeURIComponent(item.id)}/architecture`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectRevision: 0,
            mode: 'observe',
          }),
        });
        expect(stalePutRes.status).toBe(409);

        // 5. POST /api/items/:id/architecture/waivers -> waive failing rule, promote custom clause, then revoke waiver
        const failingRuleTargetId = `rule:${baseRule.id}`;
        const waiveRes = await app.request(
          `/api/items/${encodeURIComponent(item.id)}/architecture/waivers`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              targetId: failingRuleTargetId,
              reason: 'Temporary migration shim for REQ-0301',
            }),
          },
        );
        expect(waiveRes.status).toBe(200);
        const waivedBody = (await waiveRes.json()) as { evaluation: ItemArchitectureEvaluation };
        expect(waivedBody.evaluation.overallStatus).toBe('waived');
        expect(waivedBody.evaluation.canReleaseGate).toBe(true);

        // Promote item clause to active project Rule
        const promoteRes = await app.request(
          `/api/items/${encodeURIComponent(item.id)}/architecture/waivers`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              promoteClauseId: customClause.id,
              propagation: 'local',
            }),
          },
        );
        expect(promoteRes.status).toBe(201);
        const promotedBody = (await promoteRes.json()) as {
          rule: Rule;
          evaluation: ItemArchitectureEvaluation;
        };
        expect(promotedBody.rule.status).toBe('active');
        expect(promotedBody.rule.checkSpec?.id).toBe(customClause.id);

        // Revoke waiver -> blocks release again
        const revokeRes = await app.request(
          `/api/items/${encodeURIComponent(item.id)}/architecture/waivers`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              targetId: failingRuleTargetId,
              revoke: true,
            }),
          },
        );
        expect(revokeRes.status).toBe(200);
        const revokedBody = (await revokeRes.json()) as { evaluation: ItemArchitectureEvaluation };
        expect(revokedBody.evaluation.overallStatus).toBe('fail');
        expect(revokedBody.evaluation.canReleaseGate).toBe(false);

        // 6. POST /api/projects/:key/architecture/guardrails -> 1-click guardrail creation + idempotent re-click
        const oneClickSpec: ArchCheckSpec = {
          id: 'one-way:src-shared:src-server',
          title: 'Forbid reverse dependency src/shared -> src/server',
          assert: {
            kind: 'forbid_module_edge',
            fromModule: 'src/shared',
            toModule: 'src/server',
          },
        };
        const createGuardRes = await app.request(
          `/api/projects/${encodeURIComponent(proj.projectKey)}/architecture/guardrails`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ checkSpec: oneClickSpec }),
          },
        );
        expect(createGuardRes.status).toBe(201);
        const createdGuard = (await createGuardRes.json()) as { rule: Rule; created: boolean };
        expect(createdGuard.created).toBe(true);
        expect(createdGuard.rule.status).toBe('active');
        expect(createdGuard.rule.checkSpec?.scopeGlobs).toEqual(['src/shared/**']);

        // Idempotent second click returns 200 without duplicate error
        const dupGuardRes = await app.request(
          `/api/projects/${encodeURIComponent(proj.projectKey)}/architecture/guardrails`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ checkSpec: oneClickSpec }),
          },
        );
        expect(dupGuardRes.status).toBe(200);
        const dupGuard = (await dupGuardRes.json()) as { rule: Rule; created: boolean };
        expect(dupGuard.created).toBe(false);
        expect(dupGuard.rule.id).toBe(createdGuard.rule.id);
      } finally {
        db.close();
      }
    });
  }
});
