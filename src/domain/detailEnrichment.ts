/**
 * Deterministic metadata enrichment for item & project detail views
 * (linked repo/external docs, detected branches, remote compare URLs, tracker links, and active project rules).
 *
 * Strictly read-only: queries existing SQLite facts without spawning Git subprocesses or mutating state.
 */

import type { Db } from '../db/index.js';
import type {
  DocProviderDescriptor,
  IssueTrackerAdapter,
} from '../shared/pluginSdk.js';
import { projectRepoUrl } from './projects.js';
import { branchRemoteLinks } from './remoteLinks.js';
import { listRules } from './rules.js';
import type {
  ExternalTrackerLink,
  Item,
  ItemDetail,
  ItemDetectedBranch,
  ItemDocProvider,
  ItemDocRef,
  ItemProjectLink,
  LocalizedText,
  Project,
  ProjectBranchSummary,
  ProjectRuleBrief,
} from './types.js';

const NON_DOC_ASSET_EXT_RE =
  /\.(?:zip|gz|tgz|tar|rar|7z|log|txt|apk|ipa|aab|dmg|pkg|exe|msi|mp4|mov|webm|mkv|avi|png|jpe?g|gif|webp|svg|bmp|ico|mp3|wav|m4a|ogg)$/i;
const PURE_HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FILE_EXT_BRANCH_RE =
  /\.(?:md|txt|ts|tsx|js|jsx|mjs|cjs|json|ya?ml|xml|kt|kts|java|dart|swift|m|mm|h|hpp|c|cc|cpp|py|rb|go|rs|sh|zsh|bash|gradle|properties|plist|pbxproj|html|css|scss|apk|ipa|dmg|exe|zip|gz|log|png|jpe?g|mp4|pdf|svg)$/i;
const GENERIC_BASE_BRANCH_RE = /^(?:main|master|dev|develop|head|origin|upstream|trunk)$/i;

interface ProjectMetaRow {
  id: number;
  project_key: string;
  host: string;
  owner: string;
  repo: string;
  display_name: string;
  alias: string | null;
}

interface CheckoutRemoteRow {
  project_id: number;
  remote_url: string | null;
  default_branch: string | null;
  kind: string;
  state: string;
}

function loadProjectRemoteMap(
  db: Db,
  projectIds: number[],
): Map<number, { remoteUrl: string | null; defaultBranch: string | null; repoUrl: string | null }> {
  const map = new Map<
    number,
    { remoteUrl: string | null; defaultBranch: string | null; repoUrl: string | null }
  >();
  if (projectIds.length === 0) return map;
  const placeholders = projectIds.map(() => '?').join(',');
  const rows = db
    .prepare<CheckoutRemoteRow>(
      `SELECT project_id, remote_url, default_branch, kind, state
         FROM checkout
        WHERE project_id IN (${placeholders})
        ORDER BY CASE WHEN state = 'ok' THEN 0 ELSE 1 END,
                 CASE WHEN kind = 'clone' THEN 0 ELSE 1 END,
                 observed_at DESC, id ASC`,
    )
    .all(...projectIds);

  for (const row of rows) {
    const existing = map.get(row.project_id);
    const remote = row.remote_url?.trim() || null;
    const defBranch = row.default_branch?.trim() || null;
    if (!existing) {
      const links = remote
        ? branchRemoteLinks({
            remoteUrl: remote,
            defaultBranch: defBranch,
            branchName: defBranch || 'HEAD',
          })
        : null;
      map.set(row.project_id, {
        remoteUrl: remote,
        defaultBranch: defBranch,
        repoUrl: links?.repoUrl ?? null,
      });
    } else {
      if (!existing.remoteUrl && remote) {
        existing.remoteUrl = remote;
        const links = branchRemoteLinks({
          remoteUrl: remote,
          defaultBranch: existing.defaultBranch ?? defBranch,
          branchName: existing.defaultBranch ?? defBranch ?? 'HEAD',
        });
        existing.repoUrl = links.repoUrl;
      }
      if (!existing.defaultBranch && defBranch) {
        existing.defaultBranch = defBranch;
      }
    }
  }
  return map;
}

function enrichItemProjects(db: Db, projects: ItemProjectLink[]): ItemProjectLink[] {
  if (projects.length === 0) return projects;
  const ids = [...new Set(projects.map((p) => p.projectId))];
  const placeholders = ids.map(() => '?').join(',');
  const rows = db
    .prepare<ProjectMetaRow>(
      `SELECT id, project_key, host, owner, repo, display_name, alias
         FROM project
        WHERE id IN (${placeholders})`,
    )
    .all(...ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const remotes = loadProjectRemoteMap(db, ids);

  return projects.map((link) => {
    const meta = byId.get(link.projectId);
    const remote = remotes.get(link.projectId);
    return {
      ...link,
      ...(meta ? { displayName: meta.display_name, alias: meta.alias } : {}),
      ...(remote?.repoUrl !== undefined ? { repoUrl: remote.repoUrl } : {}),
      ...(remote?.defaultBranch !== undefined ? { defaultBranch: remote.defaultBranch } : {}),
    };
  });
}

function firstHeadingFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n').slice(0, 12);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const m = line.match(/^#{1,3}\s+(.+)$/);
    if (m?.[1]) {
      const clean = m[1].replace(/[*_`[\]]/g, '').trim();
      if (clean.length >= 2 && clean.length <= 80) return clean;
    }
  }
  return null;
}

function basenameOfPath(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts.at(-1) ?? path;
}

function classifyUrlProvider(
  url: URL,
  pluginProviders?: readonly DocProviderDescriptor[],
): { provider: ItemDocProvider; label: LocalizedText } {
  for (const descriptor of pluginProviders ?? []) {
    try {
      if (descriptor.matchUrl(url)) {
        return { provider: descriptor.id, label: descriptor.label };
      }
    } catch {
      // isolate plugin matcher errors
    }
  }
  const host = url.hostname.toLowerCase();
  if (host === 'github.com' || host.endsWith('.github.com')) {
    return { provider: 'github', label: { en: 'GitHub', 'zh-CN': 'GitHub 页面' } };
  }
  if (host.includes('gitlab')) {
    return { provider: 'gitlab', label: { en: 'GitLab', 'zh-CN': 'GitLab 页面' } };
  }
  if (host.includes('confluence')) {
    return { provider: 'confluence', label: { en: 'Confluence', 'zh-CN': 'Confluence 文档' } };
  }
  if (host.includes('figma.com')) {
    return { provider: 'figma', label: { en: 'Figma', 'zh-CN': 'Figma 设计稿' } };
  }
  if (host.includes('notion.so') || host.includes('notion.site')) {
    return { provider: 'notion', label: { en: 'Notion', 'zh-CN': 'Notion 文档' } };
  }
  if (host === 'docs.google.com') {
    return { provider: 'google_docs', label: { en: 'Google Docs', 'zh-CN': 'Google 文档' } };
  }
  return { provider: 'web', label: { en: 'Reference Link', 'zh-CN': '参考链接' } };
}

function safeExternalDocUrl(raw: string, trackerUrl: string | null): URL | null {
  const cleaned = raw.trim().replace(/[),，。；;\]>'"`]+$/u, '');
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname.includes('.')) return null;
    if (parsed.username || parsed.password) return null;
    if (NON_DOC_ASSET_EXT_RE.test(parsed.pathname)) return null;
    if (trackerUrl && parsed.toString().replace(/\/+$/, '') === trackerUrl.replace(/\/+$/, '')) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

interface IndexedDocRow {
  id: number;
  project_id: number;
  project_key: string;
  path: string;
  state: string;
  excerpt: string | null;
  has_body: number;
}

function extractItemDocs(
  db: Db,
  detail: ItemDetail,
  pluginProviders?: readonly DocProviderDescriptor[],
): ItemDocRef[] {
  const projectIds = [...new Set(detail.projects.map((p) => p.projectId))];
  const docs: ItemDocRef[] = [];
  const seenPaths = new Set<string>();
  const seenUrls = new Set<string>();

  let indexedDocs: IndexedDocRow[] = [];
  if (projectIds.length > 0) {
    const placeholders = projectIds.map(() => '?').join(',');
    try {
      indexedDocs = db
        .prepare<IndexedDocRow>(
          `SELECT s.id, s.project_id, p.project_key, s.path, s.state, s.excerpt,
                  CASE WHEN s.body_text IS NOT NULL AND length(s.body_text) > 0 THEN 1 ELSE 0 END AS has_body
             FROM source s
             JOIN project p ON p.id = s.project_id
            WHERE s.kind = 'doc' AND s.project_id IN (${placeholders}) AND s.path IS NOT NULL
            ORDER BY CASE WHEN s.state = 'available' THEN 0 ELSE 1 END, s.observed_at DESC, s.id DESC`,
        )
        .all(...projectIds);
    } catch {
      indexedDocs = [];
    }
  }

  const findIndexedDoc = (rawPath: string): IndexedDocRow | null => {
    const norm = rawPath.replace(/^\.\//, '').replace(/^\/+/, '');
    const lower = norm.toLowerCase();
    return (
      indexedDocs.find((d) => d.path.toLowerCase() === lower) ??
      indexedDocs.find((d) => norm.includes('/') && d.path.toLowerCase().endsWith(`/${lower}`)) ??
      null
    );
  };

  for (const ev of detail.evidence) {
    if (ev.kind !== 'doc' || !ev.path?.trim()) continue;
    const normPath = ev.path.trim().replace(/^\.\//, '');
    const key = normPath.toLowerCase();
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);

    const matched = findIndexedDoc(normPath);
    const title =
      firstHeadingFromText(ev.excerpt) ??
      firstHeadingFromText(matched?.excerpt) ??
      basenameOfPath(normPath);
    docs.push({
      id: `doc:ev:${ev.id}`,
      kind: 'repo_doc',
      title,
      subtitle: normPath,
      path: normPath,
      projectKey:
        matched?.project_key ??
        (detail.projects.length === 1 ? detail.projects[0]!.projectKey : null),
      sourceId: matched?.id ?? null,
      state: matched?.state ?? ev.state,
      openable: Boolean(matched && matched.has_body === 1),
      origin: 'evidence',
      provider: 'repo',
      providerLabel: { en: 'Repository Doc', 'zh-CN': '仓库文档' },
    });
  }

  const textBlob = [
    detail.description,
    detail.latestProgress ?? '',
    detail.acceptance ?? '',
    detail.nextStep ?? '',
  ]
    .filter(Boolean)
    .join('\n');

  const mdMatches = textBlob.matchAll(
    /(?:^|[\s(`'"（【：:,，；;])((?:docs|openspec|plans|\.planning|spec|specs|rfcs?|adr|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\.md)\b/giu,
  );
  for (const match of mdMatches) {
    const rawPath = match[1]?.trim().replace(/^\.\//, '');
    if (!rawPath || !rawPath.includes('/')) continue;
    const key = rawPath.toLowerCase();
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);

    const matched = findIndexedDoc(rawPath);
    const title = firstHeadingFromText(matched?.excerpt) ?? basenameOfPath(rawPath);
    docs.push({
      id: `doc:path:${key}`,
      kind: 'repo_doc',
      title,
      subtitle: rawPath,
      path: rawPath,
      projectKey:
        matched?.project_key ??
        (detail.projects.length === 1 ? detail.projects[0]!.projectKey : null),
      sourceId: matched?.id ?? null,
      state: matched?.state ?? null,
      openable: Boolean(matched && matched.has_body === 1),
      origin: matched ? 'indexed' : 'mentioned',
      provider: 'repo',
      providerLabel: { en: 'Repository Doc', 'zh-CN': '仓库文档' },
    });
  }

  const repoHomeSet = new Set(
    detail.projects
      .map((p) => p.repoUrl?.replace(/\/+$/, '').toLowerCase())
      .filter((u): u is string => Boolean(u)),
  );
  const urlMatches = textBlob.matchAll(
    /https?:\/\/[^\s<>"'`()\[\]{}，。；！？、（）【】]+/giu,
  );
  for (const [rawUrl] of urlMatches) {
    const parsed = safeExternalDocUrl(rawUrl, detail.trackerUrl);
    if (!parsed) continue;
    const normalized = parsed.toString();
    const normLower = normalized.replace(/\/+$/, '').toLowerCase();
    if (repoHomeSet.has(normLower) || seenUrls.has(normLower)) continue;
    seenUrls.add(normLower);

    const classified = classifyUrlProvider(parsed, pluginProviders);
    const pathTail = decodeURIComponent(parsed.pathname)
      .split('/')
      .filter(Boolean)
      .slice(-2)
      .join('/');
    docs.push({
      id: `doc:url:${seenUrls.size}`,
      kind: 'external_url',
      title: typeof classified.label === 'string' ? classified.label : classified.label.en,
      subtitle: `${parsed.hostname}${pathTail ? `/${pathTail}` : ''}`,
      url: normalized,
      openable: true,
      origin: 'mentioned',
      provider: classified.provider,
      providerLabel: classified.label,
    });
  }

  return docs.slice(0, 12);
}

function isValidBranchCandidate(raw: string): boolean {
  const name = raw.trim();
  if (name.length < 3 || name.length > 100) return false;
  if (!/^[A-Za-z0-9._\-\/\u4e00-\u9fff]+$/u.test(name)) return false;
  if (PURE_HEX_SHA_RE.test(name)) return false;
  if (FILE_EXT_BRANCH_RE.test(name)) return false;
  if (GENERIC_BASE_BRANCH_RE.test(name)) return false;
  if (/^\d+(?:\.\d+)*$/.test(name)) return false;
  if (
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.includes('..') ||
    name.startsWith('-')
  ) {
    return false;
  }
  return true;
}

function extractDetectedBranches(
  db: Db,
  detail: ItemDetail,
  enrichedProjects: ItemProjectLink[],
): ItemDetectedBranch[] {
  const registeredNames = new Set(detail.branches.map((b) => b.branchName.toLowerCase()));
  const found = new Map<string, ItemDetectedBranch>();

  const projectIds = [...new Set(enrichedProjects.map((p) => p.projectId))];
  const remoteMap = loadProjectRemoteMap(db, projectIds);
  const projectKeyToId = new Map(enrichedProjects.map((p) => [p.projectKey, p.projectId]));

  const knownBranchToProject = new Map<
    string,
    { projectKey: string; projectId: number; headSha: string | null }
  >();
  if (projectIds.length > 0) {
    const placeholders = projectIds.map(() => '?').join(',');
    try {
      const rows = db
        .prepare<{
          name: string;
          head_sha: string | null;
          project_id: number;
          project_key: string;
        }>(
          `SELECT b.name, b.head_sha, p.id AS project_id, p.project_key
             FROM branch b
             JOIN checkout c ON c.id = b.checkout_id
             JOIN project p ON p.id = c.project_id
            WHERE p.id IN (${placeholders}) AND c.state = 'ok'
            ORDER BY b.observed_at DESC, b.id DESC`,
        )
        .all(...projectIds);
      for (const r of rows) {
        const key = r.name.toLowerCase();
        if (!knownBranchToProject.has(key)) {
          knownBranchToProject.set(key, {
            projectKey: r.project_key,
            projectId: r.project_id,
            headSha: r.head_sha,
          });
        }
      }
    } catch {
      // ignore
    }
  }

  const pushCandidate = (
    rawName: string,
    source: ItemDetectedBranch['source'],
    hintProjectKey?: string | null,
    hintSha?: string | null,
  ) => {
    const clean = rawName
      .trim()
      .replace(/^origin\//i, '')
      .replace(/^[`'"（(]+|[`'"）),，。；;:]+$/gu, '');
    if (!isValidBranchCandidate(clean)) return;
    const key = clean.toLowerCase();
    if (registeredNames.has(key) || found.has(key)) return;

    const known = knownBranchToProject.get(key);
    const projectKey =
      hintProjectKey ??
      known?.projectKey ??
      (enrichedProjects.length === 1 ? enrichedProjects[0]!.projectKey : null);
    const projectId = projectKey
      ? (projectKeyToId.get(projectKey) ?? known?.projectId ?? null)
      : null;
    const remote = projectId ? remoteMap.get(projectId) : null;
    const links =
      remote?.remoteUrl && (known || source !== 'mentioned' || enrichedProjects.length === 1)
        ? branchRemoteLinks({
            remoteUrl: remote.remoteUrl,
            defaultBranch: remote.defaultBranch,
            branchName: clean,
            commitSha: hintSha ?? known?.headSha ?? null,
          })
        : null;

    found.set(key, {
      branchName: clean,
      projectKey,
      source,
      commitSha: hintSha ?? known?.headSha ?? null,
      branchUrl: links?.branchUrl ?? null,
      compareUrl: links?.compareUrl ?? null,
      baseBranch: links?.baseBranch ?? null,
    });
  };

  try {
    const sessionRows = db
      .prepare<{ branch: string; project_key: string | null }>(
        `SELECT branch, project_key
           FROM agent_session
          WHERE item_id = ? AND branch IS NOT NULL AND trim(branch) <> ''
          ORDER BY COALESCE(external_updated_at, updated_at) DESC
          LIMIT 6`,
      )
      .all(detail.id);
    for (const r of sessionRows) {
      pushCandidate(r.branch, 'agent_session', r.project_key, null);
    }
  } catch {
    // ignore
  }

  for (const commit of detail.commits ?? []) {
    if (commit.branch) {
      pushCandidate(commit.branch, 'commit', commit.projectKey, commit.sha);
    }
  }

  const textBlob = [detail.latestProgress ?? '', detail.description].filter(Boolean).join('\n');
  const explicitPatterns = [
    /\borigin\/([A-Za-z0-9._\-\/]{3,80})/g,
    /(?:branch|分支)[：:\s`]+([A-Za-z0-9._\-\/\u4e00-\u9fff]{3,80})/giu,
    /(?:^|[\s`（(])((?:feat|feature|fix|hotfix|bugfix|codex|claude|navmark|release)[/-][A-Za-z0-9._\-\/]{2,70})/gim,
  ];
  for (const rx of explicitPatterns) {
    for (const m of textBlob.matchAll(rx)) {
      if (m[1]) pushCandidate(m[1], 'mentioned');
    }
  }

  return [...found.values()].slice(0, 8);
}

function resolveTrackerLinks(
  detail: ItemDetail,
  issueTrackers?: readonly IssueTrackerAdapter[],
): { trackerLinks: ExternalTrackerLink[]; trackerBaseUrl: string | null } {
  const links: ExternalTrackerLink[] = [];
  let trackerBaseUrl: string | null = null;

  for (const tracker of issueTrackers ?? []) {
    try {
      if (!trackerBaseUrl && tracker.resolveBaseUrl) {
        trackerBaseUrl = tracker.resolveBaseUrl();
      }
      const resolved = tracker.resolveLinks({
        trackerType: detail.trackerType,
        trackerKey: detail.trackerKey,
        trackerUrl: detail.trackerUrl,
        description: detail.description,
      });
      for (const l of resolved) {
        if (!links.some((e) => e.trackerId === l.trackerId && e.key === l.key)) {
          links.push(l);
        }
      }
    } catch {
      // isolate plugin errors
    }
  }

  if (links.length === 0 && detail.trackerKey) {
    links.push({
      trackerId: detail.trackerType ?? 'tracker',
      label: detail.trackerType ?? 'Issue',
      key: detail.trackerKey,
      url: detail.trackerUrl,
    });
  }

  return { trackerLinks: links, trackerBaseUrl };
}

export function enrichItemDetailMeta(
  db: Db,
  detail: ItemDetail,
  options: {
    issueTrackers?: readonly IssueTrackerAdapter[];
    docProviders?: readonly DocProviderDescriptor[];
  } = {},
): ItemDetail {
  const projects = enrichItemProjects(db, detail.projects);
  const { trackerLinks, trackerBaseUrl } = resolveTrackerLinks(detail, options.issueTrackers);
  const enriched: ItemDetail = {
    ...detail,
    projects,
    trackerBaseUrl,
    trackerLinks,
  };
  enriched.linkedDocs = extractItemDocs(db, enriched, options.docProviders);
  enriched.detectedBranches = extractDetectedBranches(db, enriched, projects);
  return enriched;
}

export interface ProjectEnrichmentMeta {
  activeBranches: ProjectBranchSummary[];
  totalBranchCount: number;
  itemBranches: Record<string, string[]>;
  activeRules: ProjectRuleBrief[];
  activeRuleCount: number;
  trackerBaseUrl: string | null;
}

export function enrichProjectDetailMeta(
  db: Db,
  project: Project,
  items: Item[],
  options: { issueTrackers?: readonly IssueTrackerAdapter[] } = {},
): ProjectEnrichmentMeta {
  const remoteMap = loadProjectRemoteMap(db, [project.id]);
  const remote = remoteMap.get(project.id);
  const remoteUrl = remote?.remoteUrl ?? projectRepoUrl(db, project);
  const defaultBranch = remote?.defaultBranch ?? null;

  const openItemIds = new Set(items.filter((i) => i.status !== 'released').map((i) => i.id));
  const itemBranchesMap = new Map<string, string[]>();
  const addItemBranch = (itemId: string, branchName: string) => {
    const clean = branchName.trim();
    if (!clean) return;
    const list = itemBranchesMap.get(itemId) ?? [];
    if (!list.includes(clean)) {
      list.push(clean);
      itemBranchesMap.set(itemId, list);
    }
  };

  interface BranchAcc {
    branchName: string;
    headSha: string | null;
    isDefault: boolean;
    itemIds: Set<string>;
    openLinked: boolean;
    observedAt: string | null;
  }
  const branchesByName = new Map<string, BranchAcc>();
  const touchBranch = (
    name: string,
    patch: { headSha?: string | null; observedAt?: string | null; itemId?: string | null },
  ) => {
    const clean = name.trim();
    if (!clean) return;
    let acc = branchesByName.get(clean);
    if (!acc) {
      acc = {
        branchName: clean,
        headSha: patch.headSha ?? null,
        isDefault: Boolean(defaultBranch && clean === defaultBranch),
        itemIds: new Set<string>(),
        openLinked: false,
        observedAt: patch.observedAt ?? null,
      };
      branchesByName.set(clean, acc);
    } else {
      if (!acc.headSha && patch.headSha) acc.headSha = patch.headSha;
      if (patch.observedAt && (!acc.observedAt || patch.observedAt > acc.observedAt)) {
        acc.observedAt = patch.observedAt;
      }
    }
    if (patch.itemId) {
      acc.itemIds.add(patch.itemId);
      if (openItemIds.has(patch.itemId)) acc.openLinked = true;
      addItemBranch(patch.itemId, clean);
    }
  };

  try {
    const ibRows = db
      .prepare<{
        item_id: string;
        branch_name: string;
        commit_sha: string | null;
        observed_at: string;
      }>(
        `SELECT item_id, branch_name, commit_sha, observed_at
           FROM item_branch
          WHERE project_id = ?
          ORDER BY observed_at DESC`,
      )
      .all(project.id);
    for (const r of ibRows) {
      touchBranch(r.branch_name, {
        headSha: r.commit_sha,
        observedAt: r.observed_at,
        itemId: r.item_id,
      });
    }
  } catch {
    // ignore
  }

  try {
    const sessionRows = db
      .prepare<{ item_id: string | null; branch: string; ts: string }>(
        `SELECT item_id, branch, COALESCE(external_updated_at, updated_at) AS ts
           FROM agent_session
          WHERE project_key = ? AND branch IS NOT NULL AND trim(branch) <> '' AND status <> 'archived'
          ORDER BY ts DESC
          LIMIT 30`,
      )
      .all(project.projectKey);
    for (const r of sessionRows) {
      touchBranch(r.branch, { observedAt: r.ts, itemId: r.item_id });
    }
  } catch {
    // ignore
  }

  try {
    const bRows = db
      .prepare<{ name: string; head_sha: string | null; observed_at: string | null }>(
        `SELECT b.name, b.head_sha, b.observed_at
           FROM branch b
           JOIN checkout c ON c.id = b.checkout_id
          WHERE c.project_id = ? AND c.state = 'ok'
          ORDER BY b.observed_at DESC, b.id DESC
          LIMIT 80`,
      )
      .all(project.id);
    for (const r of bRows) {
      touchBranch(r.name, { headSha: r.head_sha, observedAt: r.observed_at });
    }
  } catch {
    // ignore
  }

  if (defaultBranch && !branchesByName.has(defaultBranch)) {
    touchBranch(defaultBranch, {});
  }

  const allBranches = [...branchesByName.values()].sort((a, b) => {
    const rank = (x: BranchAcc) =>
      x.openLinked ? 0 : x.isDefault ? 1 : x.itemIds.size > 0 ? 2 : 3;
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return (b.observedAt ?? '').localeCompare(a.observedAt ?? '');
  });

  const activeBranches: ProjectBranchSummary[] = allBranches.slice(0, 12).map((b) => {
    const links = remoteUrl
      ? branchRemoteLinks({
          remoteUrl,
          defaultBranch,
          branchName: b.branchName,
          commitSha: b.headSha,
        })
      : null;
    const isSameAsDefault = Boolean(defaultBranch && b.branchName === defaultBranch);
    return {
      branchName: b.branchName,
      headSha: b.headSha,
      isDefault: b.isDefault,
      itemIds: [...b.itemIds].slice(0, 5),
      branchUrl: links?.branchUrl ?? null,
      compareUrl: isSameAsDefault ? null : (links?.compareUrl ?? null),
      baseBranch: isSameAsDefault ? null : (links?.baseBranch ?? null),
      observedAt: b.observedAt,
    };
  });

  let activeRuleList: ProjectRuleBrief[] = [];
  let activeRuleCount = 0;
  try {
    const rules = listRules(db, { status: 'active' }).filter(
      (r) =>
        r.projectKey === project.projectKey || r.projectKeys?.includes(project.projectKey),
    );
    activeRuleCount = rules.length;
    activeRuleList = rules.map((r) => ({
      id: r.id,
      title: r.title,
      dimension: r.dimension ?? 'dom',
      propagation: r.propagation ?? 'local',
      cue: r.cue ?? '',
      cueGlobs: r.cueGlobs ?? [],
      mechanism: r.mechanism,
      action: r.action,
      sourceBugs: r.sourceBugs ?? [],
      injectedCount: r.injectedCount ?? 0,
      helpedCount: r.helpedCount ?? 0,
      hurtCount: r.hurtCount ?? 0,
      updatedAt: r.updatedAt,
    }));
  } catch {
    activeRuleList = [];
    activeRuleCount = 0;
  }

  const itemBranches: Record<string, string[]> = {};
  for (const [id, list] of itemBranchesMap.entries()) {
    itemBranches[id] = list.slice(0, 3);
  }

  let trackerBaseUrl: string | null = null;
  for (const tracker of options.issueTrackers ?? []) {
    if (tracker.resolveBaseUrl) {
      trackerBaseUrl = tracker.resolveBaseUrl();
      if (trackerBaseUrl) break;
    }
  }

  return {
    activeBranches,
    totalBranchCount: allBranches.length,
    itemBranches,
    activeRules: activeRuleList,
    activeRuleCount,
    trackerBaseUrl,
  };
}
