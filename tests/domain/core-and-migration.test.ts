import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openSqliteDatabase } from '../../src/db/driver.js';
import { openDb, type Db } from '../../src/db/index.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import {
  assertNoCredentialLeak,
  redactCredentialsPreserveSignedMedia,
} from '../../src/domain/credentialTripwire.js';
import { registerDeterministicRule } from '../../src/domain/experienceDistill.js';
import { createItem, getItemDetail, updateItem } from '../../src/domain/items.js';
import { migrateFromPpm } from '../../src/domain/migrateFromPpm.js';
import { getItemPlainBrief } from '../../src/domain/plainBrief.js';
import {
  addProjectByRemote,
  ForbiddenActorError,
  setProjectTrustedCommands,
} from '../../src/domain/projects.js';
import {
  enforceRuleDarwinism,
  evaluateSessionRules,
  recordRuleInjections,
  selectRulesForRunContext,
} from '../../src/domain/ruleAttribution.js';
import { listRules } from '../../src/domain/rules.js';
import { buildRunContextTree } from '../../src/domain/runContext.js';
import { searchAll } from '../../src/domain/search.js';
import { ingestSettledSessionTree } from '../../src/domain/sessionHarvest.js';
import { getWorkbench } from '../../src/domain/workbench.js';
import { fileDigest } from '../../src/domain/codeProbe.js';
import {
  getItemWorkbenchDetail,
  getWorkflowSummary,
  getWorkflowSummaryAsync,
} from '../../src/domain/workflow.js';
import {
  invalidateStaleVerificationsOnEdit,
  recordAttestedVerification,
} from '../../src/domain/worklinks.js';
import { revertSessionChanges } from '../../src/domain/workspaceGitReview.js';
import { captureWorkspaceRunmark } from '../../src/domain/workspaceRunmark.js';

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
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/engine.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init repo']);
}

function registerCheckoutRow(db: Db, projectId: number, repoPath: string): void {
  const now = '2026-12-16T00:00:00.000Z';
  db.prepare(
    `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
     VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
  ).run(projectId, repoPath, now, now, now);
}

describe('Purified Deterministic Domain Layer & Lossless Legacy Migration', () => {
  let tempDir = '';
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-domain-test-'));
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

  it('manages 5-stage item lifecycle, FTS search, workbench views, and Zero-LLM + plugin plain briefs', () => {
    const repoDir = join(tempDir, 'repos', 'engine');
    initTestGitRepo(repoDir, {
      'src/index.ts': 'export const VERSION = 1;\n',
    });

    const project = addProjectByRemote(db, 'https://github.com/acme-oss/engine.git');
    registerCheckoutRow(db, project.id, repoDir);

    const created = createItem(db, {
      kind: 'bug',
      title: 'Fix socket heartbeat timeout under packet loss',
      description: 'Client disconnects after 15s when packet loss exceeds 10%.',
      acceptance: 'Reconnects cleanly within 3s and passes unit tests.',
      reproductionSteps: '1. Throttle network to 15% loss\n2. Observe socket drop',
      trackerType: 'linear',
      trackerKey: 'ENG-404',
      trackerUrl: 'https://linear.app/acme/issue/ENG-404',
      projects: [{ projectKey: project.projectKey, branch: 'fix/socket-heartbeat' }],
      actor: 'human',
    });

    expect(created.created).toBe(true);
    expect(created.item.id).toBe('BUG-0001');
    expect(created.item.status).toBe('developing');

    const updated = updateItem(
      db,
      created.item.id,
      {
        status: 'pending_test',
        latestProgress: 'Added adaptive ping interval and backoff guard.',
      },
      { actor: 'human' },
    );
    expect(updated.status).toBe('pending_test');

    const searchHits = searchAll(db, 'heartbeat timeout');
    expect(searchHits.some((h) => h.type === 'item' && h.id === 'BUG-0001')).toBe(true);

    const wb = getWorkbench(db);
    expect(wb.counts.pending_test).toBe(1);

    const wf = getWorkflowSummary(db);
    expect(wf.pipeline.pending_test).toHaveLength(1);

    const detailView = getItemWorkbenchDetail(db, 'BUG-0001');
    expect(detailView.item.trackerKey).toBe('ENG-404');
    expect(detailView.defaultProjectKey).toBe('github.com/acme-oss/engine');

    // Zero-LLM deterministic plain brief + plugin BriefExtractorAdapter hook
    const fallbackBrief = getItemPlainBrief(db, 'BUG-0001');
    expect(fallbackBrief.source).toBe('fallback');
    expect(fallbackBrief.keyFacts.some((f) => f.value.includes('ENG-404'))).toBe(true);

    const pluginBrief = getItemPlainBrief(db, 'BUG-0001', {
      briefExtractor: {
        id: 'custom-extractor',
        extractKeyFacts: () => [
          {
            key: 'region',
            label: { en: 'Cluster Region', 'zh-CN': '集群区域' },
            value: 'eu-west-1',
            tone: 'meta',
            priority: 1,
          },
        ],
      },
    });
    expect(pluginBrief.source).toBe('plugin');
    expect(
      pluginBrief.keyFacts.some((f) => f.key === 'region' && f.value === 'eu-west-1'),
    ).toBe(true);
  });

  it('enforces 4-tier anti-hallucination verification contracts and post-test edit invalidation', () => {
    const repoDir = join(tempDir, 'repos', 'verified-app');
    initTestGitRepo(repoDir, {
      'package.json': JSON.stringify({ name: 'verified-app', scripts: { test: 'vitest run' } }),
      'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n',
    });

    const project = addProjectByRemote(db, 'https://github.com/acme-oss/verified-app.git');
    registerCheckoutRow(db, project.id, repoDir);

    // AI actor is strictly forbidden from configuring repository trusted commands
    expect(() =>
      setProjectTrustedCommands(
        db,
        project.projectKey,
        [{ label: 'Unit tests', kind: 'test', executable: 'npm', args: ['test'] }],
        { actor: 'ai' },
      ),
    ).toThrow(ForbiddenActorError);

    // Shell metacharacters or inline code flags are rejected
    expect(() =>
      setProjectTrustedCommands(
        db,
        project.projectKey,
        [{ label: 'Inject', kind: 'test', executable: 'node', args: ['-e', 'process.exit(0)'] }],
        { actor: 'human' },
      ),
    ).toThrow();

    const specs = setProjectTrustedCommands(
      db,
      project.projectKey,
      [{ label: 'Unit tests', kind: 'test', executable: 'npm', args: ['test'] }],
      { actor: 'human' },
    );
    expect(specs).toHaveLength(1);

    const item = createItem(db, {
      kind: 'requirement',
      title: 'Add safe arithmetic helpers',
      projects: [project.projectKey],
    }).item;

    // Rejects mismatched command or mismatched cwd
    expect(() =>
      recordAttestedVerification(db, {
        itemId: item.id,
        projectKey: project.projectKey,
        attestationTier: 'hook_attested',
        executedCommand: { executable: 'npm', args: ['run', 'lint'] },
        executedCwd: repoDir,
        exitCode: 0,
        outputExcerpt: 'all clean',
      }),
    ).toThrow();

    expect(() =>
      recordAttestedVerification(db, {
        itemId: item.id,
        projectKey: project.projectKey,
        attestationTier: 'hook_attested',
        executedCommand: { executable: 'npm', args: ['test'] },
        executedCwd: tempDir,
        exitCode: 0,
        outputExcerpt: 'wrong cwd',
      }),
    ).toThrow();

    // Exact match succeeds and records codeFingerprint
    const check = recordAttestedVerification(db, {
      itemId: item.id,
      projectKey: project.projectKey,
      attestationTier: 'hook_attested',
      executedCommand: { executable: 'npm', args: ['test'] },
      executedCwd: repoDir,
      exitCode: 0,
      outputExcerpt: '14 passed (14)',
    });
    expect(check.result).toBe('passed');
    expect(check.attestationTier).toBe('hook_attested');
    expect(check.codeFingerprint).toBeTruthy();

    // Modifying workspace code after passed test downgrades verification to 'stale'
    writeFileSync(
      join(repoDir, 'src', 'math.ts'),
      'export const add = (a: number, b: number) => a + b + 1;\n',
      'utf8',
    );
    const invalidatedCount = invalidateStaleVerificationsOnEdit(db, {
      itemId: item.id,
      workspaceDir: repoDir,
    });
    expect(invalidatedCount).toBe(1);

    const refreshedDetail = getItemDetail(db, item.id);
    const staleCheck = refreshedDetail.verificationChecks?.[0];
    expect(staleCheck?.result).toBe('stale');
    expect(staleCheck?.invalidatedReason).toBe('superseded_by_edit');
  });

  it('protects pre-existing user dirty files during WorkspaceRunmark session rollback', () => {
    const repoDir = join(tempDir, 'repos', 'rollback-repo');
    initTestGitRepo(repoDir, {
      'user-notes.txt': 'committed baseline\n',
      'src/feature.ts': 'export const flag = false;\n',
    });

    // User has uncommitted personal edits BEFORE the agent session starts
    const userDirtyContent = 'committed baseline\nmy private wip notes - DO NOT TOUCH\n';
    writeFileSync(join(repoDir, 'user-notes.txt'), userDirtyContent, 'utf8');

    const preRunmark = captureWorkspaceRunmark(repoDir);
    expect(Object.keys(preRunmark.dirtyFileHashes)).toEqual(['user-notes.txt']);

    upsertAgentSession(db, {
      sessionId: 'sess-rollback-1',
      runtimePlugin: 'codex',
      origin: 'navmark_manual',
      projectKey: 'github.com/acme-oss/engine',
      cwd: repoDir,
      title: 'Attempt feature toggle refactor',
      status: 'completed',
      preRunmark,
    });

    // Agent modifies tracked src/feature.ts and creates untracked src/new-helper.ts
    writeFileSync(join(repoDir, 'src', 'feature.ts'), 'export const flag = true; // broken\n', 'utf8');
    writeFileSync(join(repoDir, 'src', 'new-helper.ts'), 'export const temp = 123;\n', 'utf8');

    const revertRes = revertSessionChanges(db, 'sess-rollback-1', {
      reason: 'Wrong approach',
    });

    expect(revertRes.mode).toBe('dirty_worktree_restore');
    expect(revertRes.protectedPreDirtyFiles).toContain('user-notes.txt');
    expect(readFileSync(join(repoDir, 'src', 'feature.ts'), 'utf8')).toBe(
      'export const flag = false;\n',
    );
    expect(existsSync(join(repoDir, 'src', 'new-helper.ts'))).toBe(false);
    // Pre-existing user dirty file is 100% untouched!
    expect(readFileSync(join(repoDir, 'user-notes.txt'), 'utf8')).toBe(userDirtyContent);
  });

  it('enforces CredentialTripwire outbound guards, PluginSecurityPolicy signed media preservation, and RunContext tree cleanup on leak', async () => {
    const pemHeader = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
    expect(() => assertNoCredentialLeak(`${pemHeader}\nMIIEowIBAAKCAQEA...`)).toThrow(
      /Credential Tripwire blocked/,
    );

    const liveSecret = 'live-secret-token-value-9988776655';
    expect(() =>
      assertNoCredentialLeak(`Payload containing ${liveSecret} inside prompt`, {
        extraSecrets: [liveSecret],
      }),
    ).toThrow(/Credential Tripwire blocked/);

    // Signed media URLs are redacted by default, but preserved when approved by PluginSecurityPolicy
    const mediaUrl = 'https://cdn-media.example.org/screenshot.png?signature=abcdef1234567890&token=xyz987654321';
    const defaultRedacted = redactCredentialsPreserveSignedMedia(`See ${mediaUrl}`);
    expect(defaultRedacted).toContain('<REDACTED>');

    const pluginPreserved = redactCredentialsPreserveSignedMedia(`See ${mediaUrl}`, {
      preserveSignedMediaHost: (host) => host === 'cdn-media.example.org',
    });
    expect(pluginPreserved).toContain(mediaUrl);

    // RunContext builds read-only files cleanly, and destroys runContextDir if extraSecretsForTripwire trips
    const repoDir = join(tempDir, 'repos', 'ctx-repo');
    initTestGitRepo(repoDir, { 'README.md': '# Ctx Repo\n' });
    const runCtxRoot = join(tempDir, 'run-ctx');

    const cleanTree = await buildRunContextTree(db, {
      cwd: repoDir,
      baseDir: runCtxRoot,
      title: 'Clean task context',
      rawPrompt: 'Inspect retry handler <untrusted-source source="ticket:1">User report body</untrusted-source>',
    });
    expect(existsSync(join(cleanTree.runContextDir, 'TASK.md'))).toBe(true);
    expect(existsSync(join(cleanTree.runContextDir, 'untrusted', 'ticket-1.md'))).toBe(true);
    expect(cleanTree.inlineContextBlock).toContain('Clean task context');
    expect(cleanTree.inlineContextBlock).toContain('<untrusted-source source="ticket:1">');
    expect(cleanTree.inlineContextBlock).toContain('User report body');

    // Tripwire also protects untrusted inlined reports against credential leaks
    const leakedUntrustedSecret = 'untrusted_inline_secret_token_987654';
    await expect(
      buildRunContextTree(db, {
        cwd: repoDir,
        baseDir: runCtxRoot,
        title: 'Clean title with secret in untrusted body',
        untrustedBlocks: [{ name: 'tracker', source: 'tracker:1', content: `token=${leakedUntrustedSecret}` }],
        extraSecretsForTripwire: [leakedUntrustedSecret],
      }),
    ).rejects.toThrow(/Credential Tripwire blocked/);

    const leakedEnvSecret = 'custom_unredacted_secret_phrase_424242';
    await expect(
      buildRunContextTree(db, {
        cwd: repoDir,
        baseDir: runCtxRoot,
        title: `Task leaking ${leakedEnvSecret}`,
        extraSecretsForTripwire: [leakedEnvSecret],
      }),
    ).rejects.toThrow(/Credential Tripwire blocked/);
  });

  it('mounts narrow-cue rules in two tiers, attributes session trajectories with 0-Token pass, and enforces Rule Darwinism', async () => {
    const repoDir = join(tempDir, 'repos', 'rules-repo');
    initTestGitRepo(repoDir, {
      'src/db/driver.ts': 'export const SQLITE_DRIVER = 1;\n',
      'src/ui/button.tsx': 'export const Button = () => null;\n',
    });
    const project = addProjectByRemote(db, 'https://github.com/acme-oss/rules-repo.git');
    registerCheckoutRow(db, project.id, repoDir);

    const sqliteRule = registerDeterministicRule(db, {
      projectKey: project.projectKey,
      dimension: 'inv',
      title: 'Single-quote SQL literals for DQS=0 compatibility',
      cue: 'sqlite schema sql query',
      cueGlobs: ['src/db/driver.ts'],
      mechanism: 'node:sqlite compiles with SQLITE_DQS=0 so double-quoted strings fail [code:src/db/driver.ts:1]',
      action: 'Always wrap SQL string literals in single quotes.',
      scope: 'DatabaseLayer',
      status: 'active',
    });

    const hurtRule = registerDeterministicRule(db, {
      projectKey: project.projectKey,
      dimension: 'dom',
      title: 'Force synchronous flush on button click',
      cue: 'button click flush',
      cueGlobs: ['src/ui/button.tsx'],
      mechanism: 'Outdated UI flush assumption',
      action: 'Call flushSync on every click handler.',
      scope: 'UiComponents',
      status: 'active',
    });

    const broadRule = registerDeterministicRule(db, {
      projectKey: project.projectKey,
      dimension: 'dom',
      title: 'Validate telemetry batch size',
      cue: 'telemetry batch payload',
      cueGlobs: [],
      mechanism: 'Oversized batch payload drops events',
      action: 'Cap batch array to 100 items.',
      scope: 'TelemetryExporter',
      status: 'active',
    });

    // 0 matching cues -> 0 inline rules (all remain in RULES_INDEX.md with zero prompt bloat)
    const zeroMatch = selectRulesForRunContext(db, {
      projectKey: project.projectKey,
      queryText: 'Update markdown changelog typo',
    });
    expect(zeroMatch.inlineRules).toHaveLength(0);
    expect(zeroMatch.inlinePromptBlock).toBe('');
    expect(zeroMatch.indexRules.length).toBe(3);

    // High cue match on src/db/driver.ts -> inlines sqliteRule only
    const highMatch = selectRulesForRunContext(db, {
      projectKey: project.projectKey,
      queryText: 'Fix sqlite query in src/db/driver.ts',
      targetPaths: ['src/db/driver.ts'],
    });
    expect(highMatch.inlineRules.map((r) => r.id)).toEqual([sqliteRule.id]);
    expect(highMatch.inlinePromptBlock).toContain(`RULE-${sqliteRule.id}`);

    // Simulate a rolled-back session where hurtRule was injected -> 0-Token attribution marks 'hurt' & Darwinism retires it!
    const preRunmark = captureWorkspaceRunmark(repoDir);
    upsertAgentSession(db, {
      sessionId: 'sess-hurt-1',
      runtimePlugin: 'claude-code',
      origin: 'navmark_manual',
      projectKey: project.projectKey,
      cwd: repoDir,
      title: 'Refactor button click handler',
      status: 'completed',
      settled: true,
      preRunmark,
    });
    writeFileSync(join(repoDir, 'src', 'ui', 'button.tsx'), 'export const Button = () => "bad";\n', 'utf8');

    recordRuleInjections(db, {
      sessionId: 'sess-hurt-1',
      inlineRules: [hurtRule],
      cueScores: { [hurtRule.id]: 4 },
    });

    await ingestSettledSessionTree(
      db,
      {
        mainSessionId: 'sess-hurt-1',
        runtimePlugin: 'claude-code',
      },
      { triggerEvolution: false },
    );
    // Mark human rollback outcome
    db.prepare(`UPDATE session_harvest SET human_outcome = 'rolled_back' WHERE session_id = ?`).run(
      'sess-hurt-1',
    );

    const evalRes = await evaluateSessionRules(db, 'sess-hurt-1');
    expect(evalRes.evaluated[0]?.verdict).toBe('hurt');
    // evaluateSessionRules automatically runs Darwinism and fast-kills newly hurt rules!
    expect(evalRes.autoRetired.some((r) => r.id === hurtRule.id)).toBe(true);

    // Simulate 5 false inline triggers on broadRule (no cueGlobs) -> Darwinism auto-narrows cueGlobs from scope!
    db.prepare(`UPDATE rule SET false_trigger_count = 5 WHERE id = ?`).run(broadRule.id);

    const darwin = enforceRuleDarwinism(db);
    const allAfterDarwin = listRules(db, { status: 'all' });
    expect(allAfterDarwin.find((r) => r.id === hurtRule.id)?.status).toBe('retired');

    expect(darwin.autoNarrowed.some((r) => r.id === broadRule.id)).toBe(true);
    expect(allAfterDarwin.find((r) => r.id === broadRule.id)?.cueGlobs).toEqual([
      'TelemetryExporter',
    ]);
  });

  it('migrates legacy installation databases losslessly in strictly read-only mode without touching user agent files by default', () => {
    const legacyHome = join(tempDir, 'legacy-install');
    const legacyDataDir = join(legacyHome, 'data');
    const legacyMsgDir = join(legacyDataDir, 'messages');
    const legacyRunCtxDir = join(legacyHome, 'run-context', 'run-legacy-1');
    const targetHome = join(tempDir, 'target-navmark');
    const targetDbPath = join(targetHome, 'data', 'navmark.db');
    const isolatedAgentHome = join(tempDir, 'isolated-agent-home');

    mkdirSync(legacyMsgDir, { recursive: true });
    mkdirSync(legacyRunCtxDir, { recursive: true });
    mkdirSync(join(isolatedAgentHome, '.claude'), { recursive: true });

    writeFileSync(join(legacyRunCtxDir, 'TASK.md'), '# Legacy Run Context Snapshot\n', 'utf8');
    writeFileSync(join(legacyMsgDir, 'solution-cutover-ms'), '1765000000000\n', 'utf8');

    const claudeMdPath = join(isolatedAgentHome, '.claude', 'CLAUDE.md');
    const originalClaudeMd = [
      '# Personal Instructions',
      '',
      '<!-- ppm:agent:begin -->',
      'Legacy managed agent instructions block',
      '<!-- ppm:agent:end -->',
      '',
      'Keep my custom rules.',
      '',
    ].join('\n');
    writeFileSync(claudeMdPath, originalClaudeMd, 'utf8');

    // Create synthetic legacy ppm.db with historical schema shapes (t3_thread, jira_key, thread_id, etc.)
    const legacyDbPath = join(legacyDataDir, 'ppm.db');
    const legacyDb = openSqliteDatabase(legacyDbPath);
    const now = '2026-12-16T08:00:00.000Z';
    legacyDb.exec(`
      CREATE TABLE project (
        id INTEGER PRIMARY KEY,
        project_key TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE checkout (
        id INTEGER PRIMARY KEY,
        project_id INTEGER NOT NULL,
        path TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        observed_at TEXT NOT NULL
      );
      CREATE TABLE item (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL,
        jira_key TEXT,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE item_project (
        item_id TEXT NOT NULL,
        project_id INTEGER NOT NULL,
        note TEXT,
        delivery TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE item_verification (
        id INTEGER PRIMARY KEY,
        item_id TEXT NOT NULL,
        check_name TEXT NOT NULL,
        environment TEXT NOT NULL DEFAULT '',
        round TEXT NOT NULL DEFAULT '',
        result TEXT NOT NULL,
        attestation_tier TEXT NOT NULL DEFAULT 'hook_attested',
        evidence TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE item_history_link (
        id INTEGER PRIMARY KEY,
        item_id TEXT NOT NULL,
        backend TEXT NOT NULL,
        harness TEXT NOT NULL,
        session_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE root_cause (
        id INTEGER PRIMARY KEY,
        bug_item_id TEXT NOT NULL,
        category TEXT NOT NULL,
        mechanism TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE rule (
        id INTEGER PRIMARY KEY,
        project_key TEXT,
        dimension TEXT NOT NULL,
        title TEXT NOT NULL,
        cue TEXT NOT NULL,
        cue_globs_json TEXT NOT NULL,
        mechanism TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        source_bugs TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE t3_thread (
        thread_id TEXT PRIMARY KEY,
        session_role TEXT NOT NULL,
        origin TEXT NOT NULL,
        project_key TEXT,
        cwd TEXT NOT NULL,
        item_id TEXT,
        inbox_event_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        settled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE session_harvest (
        thread_id TEXT PRIMARY KEY,
        item_id TEXT,
        project_key TEXT,
        forensic_thread_id TEXT,
        review_thread_id TEXT,
        review_verdict TEXT,
        final_changed_files_json TEXT NOT NULL DEFAULT '[]',
        human_outcome TEXT NOT NULL DEFAULT 'accepted',
        harvest_source TEXT NOT NULL DEFAULT 'deterministic',
        distilled_digest TEXT NOT NULL DEFAULT 'abc123',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE rule_evaluation (
        id INTEGER PRIMARY KEY,
        rule_id INTEGER NOT NULL,
        thread_id TEXT NOT NULL,
        item_id TEXT,
        mount_tier TEXT NOT NULL,
        cue_score REAL NOT NULL,
        actually_read INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE proactive_bug_job (
        event_id TEXT PRIMARY KEY,
        group_id TEXT,
        group_name TEXT,
        sender TEXT,
        bug_title TEXT NOT NULL,
        project_key TEXT,
        thread_id TEXT,
        item_id TEXT,
        status TEXT NOT NULL,
        solution_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE message_item_link (
        event_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'web:inbox'
      );
    `);

    legacyDb
      .prepare(
        `INSERT INTO project (id, project_key, display_name, created_at, updated_at)
         VALUES (1, 'github.com/acme-oss/core', 'Acme Core', ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO checkout (id, project_id, path, kind, state, observed_at)
         VALUES (1, 1, '/tmp/acme-core', 'clone', 'ok', ?)`,
      )
      .run(now);
    legacyDb
      .prepare(
        `INSERT INTO item (id, kind, title, description, status, priority, jira_key, version, created_at, updated_at)
         VALUES ('BUG-0007', 'bug', 'Legacy crash on startup', 'Null deref in config loader', 'doing', 1, 'ISSUE-101', 2, ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO item_project (item_id, project_id, note, delivery, created_at, updated_at)
         VALUES ('BUG-0007', 1, 'main repo', '[]', ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO item_verification (id, item_id, check_name, environment, round, result, attestation_tier, evidence, actor, created_at, updated_at)
         VALUES (1, 'BUG-0007', 'npm test', 'local', 'r1', 'passed', 'hook_attested', '12 passed', 'hook', ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO item_history_link (id, item_id, backend, harness, session_id, device_id, created_at, updated_at)
         VALUES (1, 'BUG-0007', 'external_old_cli', 'claude-code', 'sess-old-1', 'macbook', ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO root_cause (id, bug_item_id, category, mechanism, state, created_at, updated_at)
         VALUES (1, 'BUG-0007', 'State/Lifecycle', 'Missing null guard on cold boot', 'confirmed', ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO rule (id, project_key, dimension, title, cue, cue_globs_json, mechanism, action, status, source_bugs, created_at, updated_at)
         VALUES (1, 'github.com/acme-oss/core', 'dom', 'Guard cold boot config', 'cold boot config', '["src/config.ts"]', 'Null config on first launch', 'Fallback to default config object', 'active', '["BUG-0007"]', ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO t3_thread (thread_id, session_role, origin, project_key, cwd, item_id, inbox_event_id, title, status, settled, last_synced_at, created_at, updated_at)
         VALUES ('thr-legacy-1', 'main', 'ppm_auto', 'github.com/acme-oss/core', '/tmp/acme-core', 'BUG-0007', 'evt-900', 'Fix cold boot crash', 'ready', 1, ?, ?, ?)`,
      )
      .run(now, now, now);
    legacyDb
      .prepare(
        `INSERT INTO session_harvest (thread_id, item_id, project_key, review_verdict, final_changed_files_json, human_outcome, harvest_source, distilled_digest, created_at, updated_at)
         VALUES ('thr-legacy-1', 'BUG-0007', 'github.com/acme-oss/core', 'pass', '["src/config.ts"]', 'accepted', 'deterministic', 'dig999', ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO rule_evaluation (id, rule_id, thread_id, item_id, mount_tier, cue_score, actually_read, verdict, created_at)
         VALUES (1, 1, 'thr-legacy-1', 'BUG-0007', 'inline', 3.5, 1, 'helped', ?)`,
      )
      .run(now);
    legacyDb
      .prepare(
        `INSERT INTO proactive_bug_job (event_id, group_id, group_name, sender, bug_title, project_key, thread_id, item_id, status, solution_text, created_at, updated_at)
         VALUES ('evt-900', 'chan-1', 'OnCall Alerts', 'alice', 'Cold boot crash', 'github.com/acme-oss/core', 'thr-legacy-1', 'BUG-0007', 'ready', 'Added null guard', ?, ?)`,
      )
      .run(now, now);
    legacyDb
      .prepare(
        `INSERT INTO message_item_link (event_id, item_id, created_at, created_by)
         VALUES ('evt-900', 'BUG-0007', ?, 'web:inbox')`,
      )
      .run(now);
    legacyDb.close();

    // Create optional legacy messages/live.db
    const legacyLiveDbPath = join(legacyMsgDir, 'live.db');
    const liveDb = openSqliteDatabase(legacyLiveDbPath);
    liveDb.exec(`
      CREATE TABLE events (
        event_id TEXT PRIMARY KEY,
        group_id TEXT,
        group_name TEXT,
        kind TEXT,
        severity TEXT,
        title TEXT,
        summary TEXT,
        handling_status TEXT,
        linked_item_id TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      INSERT INTO events (event_id, group_id, group_name, kind, severity, title, summary, handling_status, linked_item_id, created_at, updated_at)
      VALUES ('evt-900', 'chan-1', 'OnCall Alerts', 'bug', 'high', 'Cold boot crash', 'Stacktrace in config.ts', 'processed', 'BUG-0007', '2026-12-16T07:55:00.000Z', '2026-12-16T08:00:00.000Z');
    `);
    liveDb.close();

    // Compute SHA-256 of legacy DB before migration to prove strictly read-only source handling
    const hashBefore = createHash('sha256').update(readFileSync(legacyDbPath)).digest('hex');

    // 1. Dry-run preview creates zero target files
    const preview = migrateFromPpm({
      sourceHome: legacyHome,
      targetHome,
      targetDbPath,
      dryRun: true,
      agentHomeDir: isolatedAgentHome,
    });
    expect(preview.dryRun).toBe(true);
    expect(existsSync(targetDbPath)).toBe(false);
    expect(preview.counts.item).toBe(1);
    expect(preview.counts.agent_session).toBe(1);
    expect(preview.counts.rule).toBe(1);

    // 2. Live migration (default cleanLegacyAgentBlocks = false)
    const migrated = migrateFromPpm({
      sourceHome: legacyHome,
      targetHome,
      targetDbPath,
      trackerType: 'jira',
      inboxPluginId: 'enterprise-im',
      agentHomeDir: isolatedAgentHome,
    });
    expect(migrated.dryRun).toBe(false);
    expect(migrated.foreignKeyViolations).toBe(0);
    expect(migrated.runContextCopied).toBe(1);
    expect(migrated.solutionCutoverMigrated).toBe(true);
    expect(migrated.cleanedAgentFiles).toEqual([]);

    // Source DB byte-for-byte untouched AND CLAUDE.md untouched by default!
    const hashAfter = createHash('sha256').update(readFileSync(legacyDbPath)).digest('hex');
    expect(hashAfter).toBe(hashBefore);
    expect(readFileSync(claudeMdPath, 'utf8')).toBe(originalClaudeMd);

    // Inspect migrated NavMark v1 DB contents
    const migratedDb = openDb(targetDbPath, { readonly: true });
    try {
      const bugDetail = getItemDetail(migratedDb, 'BUG-0007');
      expect(bugDetail.status).toBe('developing'); // mapped from legacy 'doing'
      expect(bugDetail.trackerType).toBe('jira');
      expect(bugDetail.trackerKey).toBe('ISSUE-101');
      expect(bugDetail.verificationChecks).toHaveLength(1);
      expect(bugDetail.rootCauses).toHaveLength(1);

      const sessionRow = migratedDb
        .prepare<{ origin: string; inbox_event_ref: string }>(
          `SELECT origin, inbox_event_ref FROM agent_session WHERE session_id = 'thr-legacy-1'`,
        )
        .get();
      expect(sessionRow?.origin).toBe('navmark_auto');
      expect(sessionRow?.inbox_event_ref).toBe('evt-900');

      const linkRow = migratedDb
        .prepare<{ backend: string }>(
          `SELECT backend FROM item_history_link WHERE item_id = 'BUG-0007'`,
        )
        .get();
      expect(linkRow?.backend).toBe('legacy');

      const cutoverRow = migratedDb
        .prepare<{ cursor_value: string }>(
          `SELECT cursor_value FROM inbox_source_cursor WHERE source_plugin = 'enterprise-im' AND cursor_key = 'solution_cutover_ms'`,
        )
        .get();
      expect(cutoverRow?.cursor_value).toBe('1765000000000');
      expect(existsSync(join(targetHome, 'run-context', 'run-legacy-1', 'TASK.md'))).toBe(true);
    } finally {
      migratedDb.close();
    }

    // 3. Explicit opt-in cleanLegacyAgentBlocks: true strips legacy block while preserving custom instructions
    const cleanedRes = migrateFromPpm({
      sourceHome: legacyHome,
      targetHome,
      targetDbPath,
      allowOverwrite: true,
      cleanLegacyAgentBlocks: true,
      agentHomeDir: isolatedAgentHome,
    });
    expect(cleanedRes.cleanedAgentFiles).toContain(claudeMdPath);
    const updatedClaudeMd = readFileSync(claudeMdPath, 'utf8');
    expect(updatedClaudeMd).not.toContain('ppm:agent:begin');
    expect(updatedClaudeMd).toContain('Keep my custom rules.');
  });

  it('probes dirty repos asynchronously via getWorkflowSummaryAsync and invalidates fileDigest fast-path on edit or symlink swap', async () => {
    const repoDir = join(tempDir, 'async-dirty-repo');
    initTestGitRepo(repoDir, { 'src/app.ts': 'export const v = 1;\n' });
    const project = addProjectByRemote(db, 'git@github.com:acme-oss/async-dirty-repo.git');
    registerCheckoutRow(db, project.id, repoDir);
    createItem(db, {
      kind: 'bug',
      title: 'Verify async dirty workspace summary',
      projects: [{ projectKey: project.projectKey }],
    });
    writeFileSync(join(repoDir, 'src/app.ts'), 'export const v = 2;\n', 'utf8');

    const prevRoots = process.env.NAVMARK_ROOTS;
    process.env.NAVMARK_ROOTS = tempDir;
    try {
      const asyncWf = await getWorkflowSummaryAsync(db, { probeLocalGit: true });
      const dirtyEntry = asyncWf.dirtyWorkspaces.find((d) => d.projectKey === project.projectKey);
      expect(dirtyEntry).toBeDefined();
      expect(dirtyEntry!.dirtyCount).toBe(1);
      expect(dirtyEntry!.branch).toBe('main');
      expect(dirtyEntry!.relatedItemIds).toContain('BUG-0001');
    } finally {
      if (prevRoots === undefined) delete process.env.NAVMARK_ROOTS;
      else process.env.NAVMARK_ROOTS = prevRoots;
    }

    // fileDigest fast-path cache: hit -> immediate invalidation on edit -> immediate reject on symlink swap
    const d1 = fileDigest(repoDir, 'src/app.ts');
    expect(d1).toBeTruthy();
    expect(fileDigest(repoDir, 'src/app.ts')).toBe(d1);

    writeFileSync(join(repoDir, 'src/app.ts'), 'export const v = 333;\n', 'utf8');
    const d2 = fileDigest(repoDir, 'src/app.ts');
    expect(d2).toBeTruthy();
    expect(d2).not.toBe(d1);

    const outsideSecret = join(tempDir, 'outside.txt');
    writeFileSync(outsideSecret, 'secret\n', 'utf8');
    unlinkSync(join(repoDir, 'src/app.ts'));
    symlinkSync(outsideSecret, join(repoDir, 'src/app.ts'));
    expect(fileDigest(repoDir, 'src/app.ts')).toBeNull();
  });
});
