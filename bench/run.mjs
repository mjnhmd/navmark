#!/usr/bin/env node
/**
 * NavMark Reproducible Offline Engineering Benchmark Suite (`bench/run.mjs`).
 *
 * Zero network calls, zero API keys, isolated temporary workspace.
 * Measures 4 verifiable engineering dimensions:
 *   B1: Hook hot-path latency (`dist/hook-entry.mjs`, 6 lifecycle events, 5x median & P95)
 *   B2: FTS5 multilingual retrieval quality (24 queries: Legacy unicode61+AND vs NavMark Porter+Trigram+RRF+Fuzzy)
 *       + 50,000-row high-frequency term latency stress test
 *   B3: 40-step debugging session compaction continuity (bytes compressed, <= 2,048 B budget, 100% critical fact retention)
 *   B4: Anti-hallucination post-edit verification guard (host_attested pass -> 1-byte edit -> 100% stale interception)
 *
 * Usage:
 *   node bench/run.mjs
 *   NAVMARK_SQLITE_DRIVER=node node bench/run.mjs
 *   node bench/run.mjs --json
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const JSON_MODE = process.argv.includes('--json');

if (!existsSync(join(REPO_ROOT, 'dist', 'hook-entry.mjs')) || !existsSync(join(REPO_ROOT, 'dist', 'db', 'index.js'))) {
  console.error("Build artifacts not found under dist/. Run 'npm run build' first.");
  process.exit(1);
}

const { openDb } = await import(join(REPO_ROOT, 'dist', 'db', 'index.js'));
const { addProjectByRemote, setProjectTrustedCommands } = await import(
  join(REPO_ROOT, 'dist', 'domain', 'projects.js')
);
const { createItem } = await import(join(REPO_ROOT, 'dist', 'domain', 'items.js'));
const { replaceSourceChunks, searchKnowledge } = await import(
  join(REPO_ROOT, 'dist', 'domain', 'knowledge.js')
);
const { recordAttestedVerification, invalidateStaleVerificationsOnEdit } = await import(
  join(REPO_ROOT, 'dist', 'domain', 'worklinks.js')
);
const { tokenizeForIndex } = await import(join(REPO_ROOT, 'dist', 'indexer', 'chunks.js'));
const { processHookEvent } = await import(join(REPO_ROOT, 'dist', 'hooks', 'hookEntry.js'));
const { writeSessionBindingProjection } = await import(
  join(REPO_ROOT, 'dist', 'hooks', 'sessionHotState.js')
);

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

function p95(values) {
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(0.95 * s.length) - 1));
  return s[idx] ?? 0;
}

function round1(n) {
  return Number(n.toFixed(1));
}

function round3(n) {
  return Number(n.toFixed(3));
}

const workRoot = mkdtempSync(join(tmpdir(), 'navmark-bench-'));

try {
  // ---------------------------------------------------------------------------
  // B1: Hook hot-path latency (`dist/hook-entry.mjs`, 6 events x 5 iterations)
  // ---------------------------------------------------------------------------
  const b1Home = join(workRoot, 'b1-home');
  const b1Repo = join(workRoot, 'b1-repo');
  mkdirSync(b1Home, { recursive: true });
  mkdirSync(b1Repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: b1Repo });
  execFileSync('git', ['config', 'user.email', 'bench@navmark.local'], { cwd: b1Repo });
  execFileSync('git', ['config', 'user.name', 'Bench'], { cwd: b1Repo });
  writeFileSync(join(b1Repo, 'index.ts'), 'export const ok = true;\n');
  execFileSync('git', ['add', '.'], { cwd: b1Repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: b1Repo });

  const hookEntryPath = join(REPO_ROOT, 'dist', 'hook-entry.mjs');
  const hookEnv = {
    ...process.env,
    NAVMARK_HOME: b1Home,
    NAVMARK_ACTIVE_PIPELINE: '0',
  };

  // Warm OS page cache once
  execFileSync(process.execPath, [hookEntryPath, 'SessionStart'], {
    cwd: b1Repo,
    input: JSON.stringify({ session_id: 'warm', cwd: b1Repo, hook_event_name: 'SessionStart' }),
    env: hookEnv,
  });

  // Seed older pre-compact journal events for B1 Recall so PostCompactRecall genuinely hits `<navmark_session_recall>`
  for (let i = 0; i < 5; i++) {
    const sid = `b1-${i}`;
    execFileSync(process.execPath, [hookEntryPath, 'UserPromptSubmit'], {
      cwd: b1Repo,
      input: JSON.stringify({
        session_id: sid,
        cwd: b1Repo,
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Investigate legacy oauth2 pkce verifier timeout anomaly',
      }),
      env: hookEnv,
    });
    for (let j = 0; j < 7; j++) {
      execFileSync(process.execPath, [hookEntryPath, 'PostToolUse'], {
        cwd: b1Repo,
        input: JSON.stringify({
          session_id: sid,
          cwd: b1Repo,
          hook_event_name: 'PostToolUse',
          tool_name: 'Edit',
          tool_input: { file_path: join(b1Repo, `src/pad_${j}.ts`) },
          tool_response: { ok: true },
        }),
        env: hookEnv,
      });
    }
  }

  const b1Events = [
    {
      name: 'SessionStart',
      event: 'SessionStart',
      payload: (i) => ({ session_id: `b1-${i}`, cwd: b1Repo, hook_event_name: 'SessionStart' }),
    },
    {
      name: 'UserPromptSubmit',
      event: 'UserPromptSubmit',
      payload: (i) => ({
        session_id: `b1-${i}`,
        cwd: b1Repo,
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Fix refresh mutex race in auth token handler',
      }),
    },
    {
      name: 'PostToolUse',
      event: 'PostToolUse',
      payload: (i) => ({
        session_id: `b1-${i}`,
        cwd: b1Repo,
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { stdout: '12 passed', exit_code: 0 },
      }),
    },
    {
      name: 'PreCompact',
      event: 'PreCompact',
      payload: (i) => ({ session_id: `b1-${i}`, cwd: b1Repo, hook_event_name: 'PreCompact' }),
    },
    {
      name: 'SessionStart(compact)',
      event: 'SessionStart',
      payload: (i) => ({
        session_id: `b1-${i}`,
        cwd: b1Repo,
        hook_event_name: 'SessionStart',
        source: 'compact',
      }),
    },
    {
      name: 'PostCompactRecall',
      event: 'UserPromptSubmit',
      payload: (i) => ({
        session_id: `b1-${i}`,
        cwd: b1Repo,
        hook_event_name: 'UserPromptSubmit',
        prompt: 'What happened with the oauth2 pkce verifier timeout anomaly?',
      }),
    },
  ];

  const b1Results = [];
  for (const spec of b1Events) {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      execFileSync(process.execPath, [hookEntryPath, spec.event], {
        cwd: b1Repo,
        input: JSON.stringify(spec.payload(i)),
        env: hookEnv,
      });
      samples.push(performance.now() - t0);
    }
    b1Results.push({
      event: spec.name,
      medianMs: round1(median(samples)),
      p95Ms: round1(p95(samples)),
    });
  }
  const b1OverallMedianMs = round1(median(b1Results.map((r) => r.medianMs)));
  const b1MaxMedianMs = round1(Math.max(...b1Results.map((r) => r.medianMs)));

  // ---------------------------------------------------------------------------
  // B2: FTS5 Multilingual Retrieval (24 queries) + 50,000-row Stress Test
  // ---------------------------------------------------------------------------
  const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'fts-eval.json'), 'utf8'));
  const b2DbPath = join(workRoot, 'b2.db');
  const b2Db = openDb(b2DbPath);
  const b2Project = addProjectByRemote(b2Db, 'github.com/acme/bench');
  const now = new Date().toISOString();

  // Build legacy baseline FTS table (unicode61 + naive AND matching)
  b2Db.exec(`
    CREATE VIRTUAL TABLE legacy_fts USING fts5 (
      doc_id UNINDEXED,
      path_tokens,
      heading_tokens,
      body_tokens,
      tokenize = 'unicode61'
    );
  `);

  const docIdBySourceId = new Map();
  for (const doc of fixture.docs) {
    const info = b2Db
      .prepare(
        `INSERT INTO source (kind, project_id, path, body_text, byte_size, observed_at, state)
         VALUES ('doc', ?, ?, ?, ?, ?, 'available')`,
      )
      .run(b2Project.id, doc.path, `# ${doc.heading}\n\n${doc.body}`, doc.body.length, now);
    const sourceId = Number(info.lastInsertRowid);
    docIdBySourceId.set(sourceId, doc.id);
    replaceSourceChunks(b2Db, {
      sourceId,
      projectId: b2Project.id,
      path: doc.path,
      body: `# ${doc.heading}\n\n${doc.body}`,
    });

    b2Db
      .prepare(
        `INSERT INTO legacy_fts (doc_id, path_tokens, heading_tokens, body_tokens)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        doc.id,
        tokenizeForIndex(doc.path).join(' '),
        tokenizeForIndex(doc.heading).join(' '),
        tokenizeForIndex(doc.body).join(' '),
      );
  }

  function legacySearch(query, limit = 5) {
    const rawTokens = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/[^\p{L}\p{N}_]/gu, ''))
      .filter((t) => t.length >= 2);
    if (rawTokens.length === 0) return [];
    const matchExpr = rawTokens.map((t) => `"${t}"`).join(' AND ');
    try {
      return b2Db
        .prepare(
          `SELECT doc_id FROM legacy_fts WHERE legacy_fts MATCH ? ORDER BY bm25(legacy_fts) LIMIT ?`,
        )
        .all(matchExpr, limit)
        .map((r) => r.doc_id);
    } catch {
      return [];
    }
  }

  let legacyHitsAt5 = 0;
  let legacyRrSum = 0;
  let navmarkHitsAt5 = 0;
  let navmarkRrSum = 0;
  const navmarkLatencies = [];

  for (const q of fixture.queries) {
    const legRanked = legacySearch(q.query, 5);
    const legIdx = legRanked.indexOf(q.expected);
    if (legIdx >= 0) {
      legacyHitsAt5++;
      legacyRrSum += 1 / (legIdx + 1);
    }

    const t0 = performance.now();
    const nmRes = searchKnowledge(b2Db, {
      query: q.query,
      projectKey: b2Project.projectKey,
      limit: 5,
      recordTelemetry: false,
    });
    navmarkLatencies.push(performance.now() - t0);
    const nmRanked = nmRes.hits.map((c) => docIdBySourceId.get(c.sourceId));
    const nmIdx = nmRanked.indexOf(q.expected);
    if (nmIdx >= 0) {
      navmarkHitsAt5++;
      navmarkRrSum += 1 / (nmIdx + 1);
    }
  }

  const totalQueries = fixture.queries.length;
  const legacyRecall5 = round3(legacyHitsAt5 / totalQueries);
  const legacyMrr = round3(legacyRrSum / totalQueries);
  const navmarkRecall5 = round3(navmarkHitsAt5 / totalQueries);
  const navmarkMrr = round3(navmarkRrSum / totalQueries);

  // 50,000-row high-frequency term latency stress test
  const stressSourceId = Number(
    b2Db
      .prepare(
        `INSERT INTO source (kind, project_id, path, body_text, byte_size, observed_at, state)
         VALUES ('doc', ?, 'docs/stress/corpus.md', 'stress corpus', 13, ?, 'available')`,
      )
      .run(b2Project.id, now).lastInsertRowid,
  );
  b2Db.exec('BEGIN');
  const insChunk = b2Db.prepare(
    `INSERT INTO doc_chunk (source_id, project_id, ordinal, heading, body, char_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insFts = b2Db.prepare(
    `INSERT INTO doc_chunk_fts (rowid, chunk_id, path_tokens, heading_tokens, body_tokens)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insTri = b2Db.prepare(
    `INSERT INTO doc_chunk_fts_trigram (rowid, chunk_id, path, heading, body)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < 50_000; i++) {
    const heading = `Section ${i} runtime handler`;
    const body =
      i % 2 === 0
        ? `const token_${i} = error handler return value async function export default ${i}`
        : `export function worker_${i}() { return error_code_${i % 97}; }`;
    const cId = Number(
      insChunk.run(stressSourceId, b2Project.id, i, heading, body, body.length, now).lastInsertRowid,
    );
    insFts.run(cId, cId, 'docs stress corpus md', heading.toLowerCase(), body.toLowerCase());
    insTri.run(cId, cId, 'docs/stress/corpus.md', heading, body);
  }
  b2Db.exec('COMMIT');

  const stressSamples = [];
  for (const q of ['error', 'const', 'function', 'return', 'ERR_CONN_RESET']) {
    const t0 = performance.now();
    searchKnowledge(b2Db, {
      query: q,
      projectKey: b2Project.projectKey,
      limit: 10,
      recordTelemetry: false,
    });
    stressSamples.push(performance.now() - t0);
  }
  const stressMedianMs = round1(median(stressSamples));
  const stressP95Ms = round1(p95(stressSamples));
  b2Db.close();

  // ---------------------------------------------------------------------------
  // B3: 40-Step Debugging Session Compaction Continuity
  // ---------------------------------------------------------------------------
  const b3Home = join(workRoot, 'b3-home');
  const b3Repo = join(workRoot, 'b3-repo');
  mkdirSync(join(b3Repo, 'backend', 'src'), { recursive: true });
  mkdirSync(join(b3Repo, 'frontend', 'src'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: b3Repo });
  execFileSync('git', ['config', 'user.email', 'bench@navmark.local'], { cwd: b3Repo });
  execFileSync('git', ['config', 'user.name', 'Bench'], { cwd: b3Repo });
  writeFileSync(join(b3Repo, 'backend', 'src', 'auth.ts'), 'export const v = 1;\n');
  writeFileSync(join(b3Repo, 'frontend', 'src', 'login.tsx'), 'export const Login = () => null;\n');
  execFileSync('git', ['add', '.'], { cwd: b3Repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: b3Repo });

  // Simulate 40 debugging tool calls (~48KB raw tool transcript) including:
  // - bound BUG-104 item
  // - parallel edits to backend/src/auth.ts and frontend/src/login.tsx
  // - cross-cwd test commands: `cd backend && npm test` (FAIL) vs `cd frontend && npm test` (PASS)
  const b3SessionId = 'bench-b3-session';
  writeSessionBindingProjection(b3Home, 'claude-code', b3SessionId, {
    boundItemId: 'BUG-104',
    title: 'Fix stale token refresh race',
    status: 'developing',
    latestProgress: 'Isolated mutex in auth service',
    nextStep: 'Fix backend auth timeout test',
    updatedAt: now,
  });
  let rawTranscriptBytes = 0;

  const feedHook = (payloadObj) => {
    const raw = JSON.stringify(payloadObj);
    rawTranscriptBytes += Buffer.byteLength(raw, 'utf8');
    return processHookEvent(raw, { navmarkHome: b3Home, harnessOverride: 'claude-code' });
  };

  feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'Fix BUG-104 stale token refresh race and investigate oauth pkce verifier mismatch',
  });

  // 34 investigative read/search + intermediate edit steps with large responses so the earliest
  // prompt is pushed past the top-N recent journal shown inside <navmark_compaction_state>
  const bigNoise = 'x'.repeat(1100);
  for (let step = 0; step < 34; step++) {
    feedHook({
      session_id: b3SessionId,
      cwd: b3Repo,
      hook_event_name: 'PostToolUse',
      tool_name: step % 5 === 0 ? 'Edit' : step % 2 === 0 ? 'Read' : 'Grep',
      tool_input: { file_path: join(b3Repo, `backend/src/mod_${step % 6}.ts`), pattern: 'refreshToken' },
      tool_response: { content: `// step ${step}\n${bigNoise}` },
    });
  }

  // Distinct edits across backend and frontend
  feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: join(b3Repo, 'backend/src/auth.ts') },
    tool_response: { ok: true, diff: bigNoise },
  });
  feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: join(b3Repo, 'frontend/src/login.tsx') },
    tool_response: { ok: true, diff: bigNoise },
  });

  // Cross-cwd failing backend test & passing frontend test (must NOT overwrite each other!)
  feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'cd backend && npm test' },
    tool_response: {
      stdout: `FAIL backend/auth.test.ts: refresh mutex timeout\n${bigNoise}`,
      exit_code: 1,
    },
  });
  feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'cd frontend && npm test' },
    tool_response: {
      stdout: `PASS frontend/login.test.tsx (8/8 passed)\n${bigNoise}`,
      exit_code: 0,
    },
  });

  // 1. PreCompact writes bounded hot-state snapshot & cursor to disk
  feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'PreCompact',
  });

  // 2. Post-compact SessionStart(compact) consumes the compaction epoch and delivers <navmark_compaction_state>
  const compactSessionStartRes = feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'SessionStart',
    source: 'compact',
  });
  const compactStartOut = JSON.parse(compactSessionStartRes.stdoutJson ?? '{}');
  const stateBlock = compactStartOut?.hookSpecificOutput?.additionalContext ?? '';
  const stateBytes = Buffer.byteLength(stateBlock, 'utf8');

  // 3. Subsequent UserPromptSubmit triggers genuine Turn-boundary Recall (<navmark_session_recall>)
  //    for older pre-compact journal details (NOT compaction state fallback!)
  const recallRes = feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'remind me about the oauth pkce verifier mismatch from earlier',
  });
  const recallOut = JSON.parse(recallRes.stdoutJson ?? '{}');
  const recallBlock = recallOut?.hookSpecificOutput?.additionalContext ?? '';

  // 4. Repeating the same recall prompt must deduplicate cleanly (no duplicate injection)
  const repeatRecallRes = feedHook({
    session_id: b3SessionId,
    cwd: b3Repo,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'repeat oauth pkce verifier mismatch reminder',
  });

  const criticalChecks = {
    boundItemRetained: stateBlock.includes('BUG-104'),
    backendFileRetained: stateBlock.includes('backend/src/auth.ts'),
    frontendFileRetained: stateBlock.includes('frontend/src/login.tsx'),
    backendFailurePreserved: stateBlock.includes('cd backend && npm test'),
    within2KB: stateBytes > 0 && stateBytes <= 2048,
    recallDelivered:
      recallBlock.includes('<navmark_session_recall>') &&
      !recallBlock.includes('<navmark_compaction_state') &&
      recallBlock.includes('oauth pkce verifier'),
    recallDeduplicated: repeatRecallRes.stdoutJson === null,
  };
  const retainedFactsPct = round1(
    (Object.values(criticalChecks).filter(Boolean).length / Object.keys(criticalChecks).length) *
      100,
  );
  const compressionRatioPct = round1((1 - stateBytes / Math.max(1, rawTranscriptBytes)) * 100);

  // ---------------------------------------------------------------------------
  // B4: Anti-Hallucination Verification Guard (1-byte edit -> 100% stale intercept)
  // ---------------------------------------------------------------------------
  const b4DbPath = join(workRoot, 'b4.db');
  const b4Repo = join(workRoot, 'b4-repo');
  mkdirSync(b4Repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: b4Repo });
  execFileSync('git', ['config', 'user.email', 'bench@navmark.local'], { cwd: b4Repo });
  execFileSync('git', ['config', 'user.name', 'Bench'], { cwd: b4Repo });
  writeFileSync(join(b4Repo, 'app.js'), 'console.log("ok");\n');
  execFileSync('git', ['add', '.'], { cwd: b4Repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: b4Repo });

  const b4Db = openDb(b4DbPath);
  const b4Project = addProjectByRemote(b4Db, 'github.com/acme/guard');
  setProjectTrustedCommands(
    b4Db,
    b4Project.projectKey,
    [{ label: 'unit-test', kind: 'test', executable: 'node', args: ['app.js'] }],
    { actor: 'human' },
  );
  const b4Item = createItem(b4Db, {
    kind: 'bug',
    title: 'Guard stale edit',
    projects: [b4Project.projectKey],
  }).item;

  let b4Intercepted = 0;
  const b4Trials = 5;
  for (let t = 0; t < b4Trials; t++) {
    recordAttestedVerification(b4Db, {
      itemId: b4Item.id,
      projectKey: b4Project.projectKey,
      attestationTier: 'host_attested',
      executedCommand: 'node app.js',
      executedCwd: b4Repo,
      exitCode: 0,
      outputExcerpt: 'ok',
      allowedCheckoutRoots: [b4Repo],
    });
    // Mutate exactly 1 byte in workspace after passing verification
    writeFileSync(join(b4Repo, 'app.js'), `console.log("ok"); //${t}\n`);
    const downgraded = invalidateStaleVerificationsOnEdit(b4Db, {
      itemId: b4Item.id,
      workspaceDir: b4Repo,
    });
    if (downgraded > 0) b4Intercepted++;
  }
  const staleMetricRow = b4Db
    .prepare("SELECT COALESCE(SUM(value_int), 0) AS total FROM metric_event WHERE kind = 'stale_intercept'")
    .get();
  b4Db.close();

  const report = {
    sqliteDriver: process.env.NAVMARK_SQLITE_DRIVER ?? 'auto',
    nodeVersion: process.version,
    b1HookLatency: {
      overallMedianMs: b1OverallMedianMs,
      maxEventMedianMs: b1MaxMedianMs,
      events: b1Results,
    },
    b2FtsRetrieval: {
      queryCount: totalQueries,
      legacyUnicode61And: { recallAt5: legacyRecall5, mrr: legacyMrr },
      navmarkDualRrfFuzzy: {
        recallAt5: navmarkRecall5,
        mrr: navmarkMrr,
        medianQueryMs: round1(median(navmarkLatencies)),
      },
      stress50kRows: {
        medianMs: stressMedianMs,
        p95Ms: stressP95Ms,
      },
    },
    b3CompactionContinuity: {
      rawTranscriptBytes,
      compactionStateBytes: stateBytes,
      compressionRatioPct,
      criticalFactsRetainedPct: retainedFactsPct,
      checks: criticalChecks,
    },
    b4VerificationGuard: {
      trials: b4Trials,
      intercepted: b4Intercepted,
      interceptionRatePct: round1((b4Intercepted / b4Trials) * 100),
      recordedMetricIntercepts: Number(staleMetricRow?.total ?? 0),
    },
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`NavMark Offline Benchmark (${report.nodeVersion} · driver=${report.sqliteDriver})\n`);
    console.log('| Benchmark | Metric | Measured Result |');
    console.log('| --- | --- | --- |');
    console.log(
      `| **B1 Hook Hot-Path** | 6 lifecycle events median (max event median) | **${b1OverallMedianMs} ms** (max ${b1MaxMedianMs} ms) |`,
    );
    for (const ev of b1Results) {
      console.log(`| B1 · \`${ev.event}\` | 5x median / P95 | ${ev.medianMs} ms / ${ev.p95Ms} ms |`);
    }
    console.log(
      `| **B2 FTS5 Retrieval (24q)** | Recall@5 · MRR (Legacy vs NavMark) | Legacy **${(legacyRecall5 * 100).toFixed(1)}% / ${legacyMrr}** -> NavMark **${(navmarkRecall5 * 100).toFixed(1)}% / ${navmarkMrr}** |`,
    );
    console.log(
      `| **B2 Stress (50k chunks)** | High-frequency term median / P95 | **${stressMedianMs} ms** / **${stressP95Ms} ms** |`,
    );
    console.log(
      `| **B3 Compaction (40 steps)** | Raw -> State bytes (retention) | **${rawTranscriptBytes.toLocaleString()} B -> ${stateBytes} B** (${compressionRatioPct}% reduction, ${retainedFactsPct}% critical facts) |`,
    );
    console.log(
      `| **B4 Verification Guard** | Post-pass 1-byte edit interception | **${b4Intercepted}/${b4Trials} (${report.b4VerificationGuard.interceptionRatePct}%)** stale intercepts recorded |`,
    );
  }
} finally {
  rmSync(workRoot, { recursive: true, force: true });
}
