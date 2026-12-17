/**
 * Pure single-file offline HTML renderer for `HandoffDoc` (`import type` only).
 */

import type { HandoffDoc, HandoffEntry } from './handoff.js';

type HandoffKind = HandoffEntry['kind'];
type HandoffStatus = HandoffEntry['status'];
type HandoffBranch = HandoffEntry['branches'][number];

const KIND_LABELS: Record<HandoffKind, string> = {
  requirement: 'Requirement',
  bug: 'Bug',
};

const STATUS_LABELS: Record<HandoffStatus, string> = {
  developing: 'Developing',
  pending_test: 'Pending Test',
  testing: 'Testing',
  pending_release: 'Pending Release',
  released: 'Released',
};

const PRIORITY_LABELS: Record<number, string> = {
  1: 'P1 High',
  2: 'P2 Medium',
  3: 'P3 Low',
};

const MISSING_HINT = 'Not recorded (update via `navmark item update`)';

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function multiline(value: string): string {
  return esc(value.replace(/\r\n?/g, '\n')).replace(/\n/g, '<br>');
}

function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return 'unknown';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatDate(iso: string): string {
  return formatTime(iso).slice(0, 10);
}

function shortSha(sha: string): string {
  return sha.slice(0, 9);
}

function link(href: string | null | undefined, text: string, className: string): string {
  const url = safeUrl(href);
  if (!url) return `<span class="${className}">${esc(text)}</span>`;
  return `<a class="${className}" href="${esc(url)}" target="_blank" rel="noopener">${esc(text)}</a>`;
}

function fieldRow(label: string, value: string | null, className = ''): string {
  const body =
    value && value.trim() !== ''
      ? multiline(value)
      : `<span class="missing">${esc(MISSING_HINT)}</span>`;
  return `<div class="field ${className}"><div class="field-label">${esc(label)}</div><div class="field-body">${body}</div></div>`;
}

function searchIndex(entry: HandoffEntry): string {
  const parts: string[] = [entry.id, entry.title, entry.description, ...entry.projects];
  for (const branch of entry.branches) {
    parts.push(branch.projectLabel, branch.branchName, branch.commitSha ?? '');
  }
  parts.push(entry.impact ?? '', entry.testFocus ?? '', entry.trackerKey ?? '');
  return parts.join(' ').toLowerCase();
}

function renderWarnings(doc: HandoffDoc): string {
  if (doc.warnings.length === 0) return '';
  const items = doc.warnings.map((w) => `<li>${multiline(w)}</li>`).join('');
  return `<section class="notice" role="note" aria-label="Coverage Notice">
  <div class="notice-title">Coverage Notice</div>
  <ul class="notice-list">${items}</ul>
</section>`;
}

function renderHero(doc: HandoffDoc): string {
  const { stats } = doc;
  return `<section class="hero">
  <div class="hero-main">
    <div class="eyebrow">NavMark Release Handoff · Local Snapshot</div>
    <h1>QA &amp; Release Handoff</h1>
    <p class="subtitle">Read-only snapshot of items in "${esc(STATUS_LABELS[doc.status])}". Remote branch, commit, and diff links reflect the last local observation without live network fetches.</p>
    <div class="meta-row">
      <span class="pill">Generated: ${esc(formatTime(doc.generatedAt))}</span>
      <span class="pill">Stage: ${esc(STATUS_LABELS[doc.status])}</span>
      <span class="pill">Branches: ${stats.branchCount}</span>
    </div>
  </div>
  <aside class="hero-side" aria-label="Statistics">
    <div class="metric"><strong>${stats.total}</strong><span>Total Items</span></div>
    <div class="metric"><strong>${stats.requirements}</strong><span>Requirements</span></div>
    <div class="metric"><strong>${stats.bugs}</strong><span>Bugs</span></div>
    <div class="metric"><strong>${stats.withBranch}</strong><span>With Branch</span></div>
    <div class="metric"><strong>${stats.withoutBranch}</strong><span>Without Branch</span></div>
    <div class="metric"><strong>${stats.projectCount}</strong><span>Repositories</span></div>
  </aside>
</section>`;
}

function renderControlBar(doc: HandoffDoc): string {
  const filters: Array<[string, string]> = [
    ['all', 'All'],
    ['requirement', 'Requirements'],
    ['bug', 'Bugs'],
    ['with-branch', 'With Branch'],
    ['without-branch', 'No Branch'],
    ['blocked', 'Blocked'],
  ];
  const buttons = filters
    .map(
      ([value, label]) =>
        `<button type="button" class="filter${value === 'all' ? ' active' : ''}" data-filter="${value}">${esc(label)}</button>`,
    )
    .join('');
  return `<section class="control-bar" id="control">
  <label class="search" for="search"><span class="search-icon">⌕</span>
    <input id="search" type="search" autocomplete="off" placeholder="Search title, repo, branch, impact, test focus"></label>
  <div class="filters">${buttons}</div>
  <div class="control-note" id="control-note">${doc.entries.length} item(s)</div>
</section>`;
}

function renderBranch(branch: HandoffBranch): string {
  const repo = safeUrl(branch.repoUrl)
    ? link(branch.repoUrl, branch.projectLabel, 'repo')
    : `<span class="repo">${esc(branch.projectLabel)}</span>`;
  const branchName = link(branch.branchUrl ?? '', branch.branchName, 'branch-name');
  const sha = branch.commitSha
    ? `<span class="sha">${link(branch.commitUrl ?? '', shortSha(branch.commitSha), 'sha-link')}</span>`
    : '<span class="sha sha-none">no commit</span>';
  const compareUrl = safeUrl(branch.compareUrl);
  const diff = compareUrl
    ? `<a class="link-btn primary" href="${esc(compareUrl)}" target="_blank" rel="noopener">Diff</a>`
    : '<span class="diff-missing">No Diff URL (missing base branch)</span>';
  return `<div class="branch">
      <div class="branch-row">${repo}${sha}</div>
      <div class="branch-row branch-row-name">${branchName}</div>
      <div class="branch-row branch-row-foot">${diff}<span class="observed">Observed ${esc(formatTime(branch.observedAt))}</span></div>
    </div>`;
}

function renderEntry(entry: HandoffEntry, index: number): string {
  const accent = entry.kind === 'bug' ? 'var(--orange)' : 'var(--cyan)';
  const seq = String(index + 1).padStart(2, '0');
  const priorityLabel = PRIORITY_LABELS[entry.priority] ?? `P${entry.priority}`;
  const blocked = Boolean(entry.blockedReason && entry.blockedReason.trim() !== '');

  const projects =
    entry.projects.length > 0
      ? `<div class="projects">${entry.projects.map((p) => `<span class="pill soft">${esc(p)}</span>`).join('')}</div>`
      : '';

  const branchesPanel =
    entry.branches.length === 0
      ? `<section class="panel"><h3>Remote Branches / Commits</h3><div class="no-branch">No branch recorded for this item.</div></section>`
      : `<section class="panel"><h3>Remote Branches / Commits</h3><div class="branch-list">${entry.branches.map(renderBranch).join('')}</div></section>`;

  const testPanel = `<section class="panel">
    <h3>Test Focus &amp; Impact</h3>
    ${fieldRow('Test Focus', entry.testFocus)}
    ${fieldRow('Impact Scope', entry.impact)}
    ${entry.acceptance ? fieldRow('Acceptance Criteria', entry.acceptance) : ''}
  </section>`;

  const footItems = [
    `<span class="foot-item"><b>ID</b>${esc(entry.id)}</span>`,
    ...(entry.latestProgress
      ? [`<span class="foot-item"><b>Progress</b>${multiline(entry.latestProgress)}</span>`]
      : []),
    ...(entry.trackerKey
      ? [`<span class="foot-item"><b>Tracker</b>${esc(entry.trackerKey)}</span>`]
      : []),
    `<span class="foot-item"><b>Updated</b>${esc(formatTime(entry.updatedAt))}</span>`,
  ];

  return `<article class="card" data-kind="${esc(entry.kind)}" data-has-branch="${entry.branches.length > 0 ? '1' : '0'}" data-blocked="${blocked ? '1' : '0'}" data-search="${esc(searchIndex(entry))}" style="--accent: ${accent};">
  <header class="card-head">
    <div class="index">${seq}</div>
    <div class="card-title-wrap">
      <div class="tags">
        <span class="tag kind kind-${esc(entry.kind)}">${esc(KIND_LABELS[entry.kind])}</span>
        <span class="tag status">${esc(STATUS_LABELS[entry.status])}</span>
        <span class="tag prio">${esc(priorityLabel)}</span>
        ${blocked ? '<span class="tag blocked">Blocked</span>' : ''}
      </div>
      <h2>${multiline(entry.title)}</h2>
      ${projects}
    </div>
  </header>
  ${entry.description.trim() ? `<p class="card-desc">${multiline(entry.description)}</p>` : ''}
  ${blocked ? `<div class="blocked-bar"><b>Blocked:</b><span>${multiline(entry.blockedReason ?? '')}</span></div>` : ''}
  <div class="grid">${branchesPanel}${testPanel}</div>
  <footer class="card-foot">${footItems.join('')}</footer>
</article>`;
}

export function renderHandoffHtml(doc: HandoffDoc): string {
  const hasEntries = doc.entries.length > 0;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>NavMark Handoff · ${esc(formatDate(doc.generatedAt))}</title>
<style>
:root { --ink:#0b1117; --line:rgba(255,255,255,0.13); --muted:#9eb0ba; --cyan:#67e8f9; --orange:#ff8a3d; --lime:#c8f169; --red:#ff6b6b; --amber:#ffd166; --radius:20px; }
* { box-sizing:border-box; }
[hidden] { display:none !important; }
body { margin:0; color:#eaf2f6; background:linear-gradient(145deg,#0b1117 0%,#101820 50%,#111b24 100%); font-family:system-ui,-apple-system,"Segoe UI",sans-serif; line-height:1.6; min-height:100vh; }
a { color:inherit; }
.wrap { width:min(1360px,calc(100% - 36px)); margin:0 auto; padding:28px 0 60px; }
.notice { border:1px solid rgba(255,209,102,0.42); border-left:4px solid var(--amber); background:rgba(255,209,102,0.08); border-radius:14px; padding:14px 18px; margin-bottom:18px; }
.notice-title { color:var(--amber); font-size:13px; font-weight:800; }
.notice-list { margin:8px 0 0; padding-left:18px; font-size:13px; }
.hero { display:grid; grid-template-columns:minmax(0,1.7fr) minmax(240px,0.8fr); gap:18px; margin-bottom:18px; }
.hero-main,.hero-side,.control-bar,.card,.empty { border:1px solid var(--line); background:rgba(255,255,255,0.04); border-radius:var(--radius); }
.hero-main { padding:28px; }
.eyebrow { color:var(--cyan); font-size:12px; font-weight:800; letter-spacing:0.12em; text-transform:uppercase; margin-bottom:10px; }
h1 { margin:0; font-size:36px; line-height:1.1; }
.subtitle { color:#b8c7ce; font-size:14px; margin:12px 0 0; }
.meta-row,.projects,.tags,.filters { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }
.pill { border:1px solid var(--line); border-radius:999px; padding:4px 10px; font-size:12px; }
.hero-side { padding:18px 22px; display:flex; flex-direction:column; justify-content:center; }
.metric { display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--line); }
.metric:last-child { border-bottom:0; }
.metric strong { font-size:22px; color:var(--cyan); }
.control-bar { display:flex; flex-wrap:wrap; align-items:center; gap:12px; padding:12px 16px; margin-bottom:18px; }
.search { display:flex; align-items:center; gap:8px; flex:1 1 280px; border:1px solid var(--line); border-radius:999px; padding:6px 12px; background:rgba(0,0,0,0.2); }
.search input { flex:1; border:0; outline:0; background:transparent; color:#eaf2f6; font-size:14px; }
.filter { border:1px solid var(--line); background:transparent; color:#d6e2e7; border-radius:999px; padding:6px 12px; cursor:pointer; }
.filter.active { border-color:var(--cyan); color:var(--cyan); font-weight:700; }
.cards { display:flex; flex-direction:column; gap:16px; }
.card { padding:22px; position:relative; }
.card-head { display:flex; gap:12px; }
.index { font-weight:900; color:var(--accent); font-size:18px; }
.tag { border-radius:999px; padding:2px 9px; font-size:11px; font-weight:700; border:1px solid var(--line); }
.tag.kind-requirement { color:#06222a; background:var(--cyan); }
.tag.kind-bug { color:#2b1204; background:var(--orange); }
.tag.blocked { color:#2b0505; background:var(--red); }
h2 { margin:6px 0 0; font-size:21px; }
.grid { display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-top:16px; }
.panel { border:1px solid var(--line); border-radius:14px; padding:14px; background:rgba(0,0,0,0.2); }
.panel h3 { margin:0 0 10px; font-size:12px; text-transform:uppercase; color:var(--accent); }
.branch { border:1px solid var(--line); border-radius:10px; padding:10px; margin-bottom:8px; }
.branch-row { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
.link-btn.primary { background:var(--cyan); color:#06222a; padding:3px 10px; border-radius:999px; font-size:12px; font-weight:800; text-decoration:none; }
.field + .field { margin-top:10px; }
.field-label { font-size:11px; color:var(--muted); font-weight:700; }
.missing { color:#7c8b94; font-style:italic; font-size:13px; }
.blocked-bar { margin-top:12px; padding:10px; border:1px solid var(--red); border-radius:10px; color:#ffd9d9; display:flex; gap:8px; }
.card-foot,.page-foot { display:flex; flex-wrap:wrap; gap:14px; margin-top:14px; padding-top:10px; border-top:1px solid var(--line); font-size:12px; color:var(--muted); }
.foot-item b { color:#dce8ed; margin-right:6px; }
.empty { padding:36px; text-align:center; }
@media (max-width:860px) { .hero,.grid { grid-template-columns:1fr; } }
</style>
</head>
<body>
<main class="wrap">
${renderWarnings(doc)}
${renderHero(doc)}
${hasEntries ? renderControlBar(doc) : ''}
${hasEntries ? `<section class="cards" id="cards">\n${doc.entries.map(renderEntry).join('\n')}\n</section>\n<div class="empty" id="no-hit" hidden>No matching items.</div>` : `<section class="empty">No items currently in "${esc(STATUS_LABELS[doc.status])}".</section>`}
<footer class="page-foot"><span>Generated: ${esc(formatTime(doc.generatedAt))}</span><span>NavMark Local Read-Only Snapshot</span></footer>
</main>
<script>
(function () {
  var bar = document.getElementById('control');
  if (!bar) return;
  var input = document.getElementById('search');
  var note = document.getElementById('control-note');
  var noHit = document.getElementById('no-hit');
  var buttons = Array.prototype.slice.call(document.querySelectorAll('.filter'));
  var cards = Array.prototype.slice.call(document.querySelectorAll('.card'));
  var state = { filter: 'all', query: '' };
  function match(c) {
    if (state.filter === 'requirement' || state.filter === 'bug') return c.getAttribute('data-kind') === state.filter;
    if (state.filter === 'with-branch') return c.getAttribute('data-has-branch') === '1';
    if (state.filter === 'without-branch') return c.getAttribute('data-has-branch') === '0';
    if (state.filter === 'blocked') return c.getAttribute('data-blocked') === '1';
    return true;
  }
  function apply() {
    var shown = 0;
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      var ok = match(c) && (!state.query || (c.getAttribute('data-search') || '').indexOf(state.query) !== -1);
      c.hidden = !ok;
      if (ok) shown++;
    }
    if (note) note.textContent = shown + ' / ' + cards.length + ' item(s)';
    if (noHit) noHit.hidden = shown !== 0;
  }
  if (input) input.addEventListener('input', function () { state.query = input.value.trim().toLowerCase(); apply(); });
  for (var b = 0; b < buttons.length; b++) {
    buttons[b].addEventListener('click', function (ev) {
      var btn = ev.currentTarget;
      state.filter = btn.getAttribute('data-filter') || 'all';
      for (var k = 0; k < buttons.length; k++) buttons[k].classList.remove('active');
      btn.classList.add('active');
      apply();
    });
  }
})();
</script>
</body>
</html>`;
}
