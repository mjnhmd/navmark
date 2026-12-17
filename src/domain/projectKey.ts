/**
 * Canonical `projectKey` (`host/owner/repo`) parser & credential redaction re-exports.
 *
 * Supports HTTPS, SSH (`ssh://git@host[:port]/owner/repo.git`), SCP (`git@host:owner/repo.git`),
 * nested GitLab subgroups (`host/group/subgroup/repo` -> `owner = 'group/subgroup'`),
 * and bare `host/owner/repo` keys.
 */

import {
  containsCredential,
  redactCredentials,
  redactRemoteUrl,
  redactText,
  stripPromptControlChars,
  wrapUntrustedSource,
} from '../shared/redactor.js';

export {
  containsCredential,
  redactCredentials,
  redactRemoteUrl,
  redactText,
  stripPromptControlChars,
  wrapUntrustedSource,
};

export interface RepoRef {
  projectKey: string;
  host: string;
  owner: string;
  repo: string;
  remoteUrl: string;
}

function buildRepoRef(rawHost: string, rawPath: string): RepoRef | null {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
  if (!host || !/^[a-z0-9.-]+$/.test(host) || !host.includes('.')) {
    return null;
  }

  const cleanedPath = rawPath
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const segments = cleanedPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) return null;
  if (segments.some((s) => s === '.' || s === '..' || /[\s?#]/.test(s))) return null;

  const repoRaw = segments[segments.length - 1]!;
  const ownerRaw = segments.slice(0, -1).join('/');
  const owner = ownerRaw.toLowerCase();
  const repo = repoRaw.toLowerCase();
  const projectKey = `${host}/${owner}/${repo}`;
  return {
    projectKey,
    host,
    owner,
    repo,
    remoteUrl: `https://${host}/${ownerRaw}/${repoRaw}`,
  };
}

export function parseRepoRef(input: string): RepoRef | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const safe = redactRemoteUrl(trimmed);

  // 1. Standard URL (`https://`, `http://`, `ssh://`, `git://`)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(safe)) {
    try {
      const parsed = new URL(safe);
      if (parsed.protocol === 'file:') return null;
      return buildRepoRef(parsed.hostname, decodeURIComponent(parsed.pathname));
    } catch {
      return null;
    }
  }

  // 2. SCP-like SSH syntax (`git@github.com:owner/repo.git` or `user@gitlab.example.com:group/sub/repo.git`)
  const scpMatch = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([^/:\s][^\s]*)$/.exec(safe);
  if (scpMatch?.[1] && scpMatch[2] && !/^\d+\//.test(scpMatch[2])) {
    return buildRepoRef(scpMatch[1], scpMatch[2]);
  }

  // 3. Bare `host/owner/repo` (where first segment looks like a hostname containing `.`)
  if (!safe.includes('://') && !safe.startsWith('/') && !safe.startsWith('.')) {
    const slash = safe.indexOf('/');
    if (slash > 0) {
      const hostPart = safe.slice(0, slash);
      const pathPart = safe.slice(slash + 1);
      return buildRepoRef(hostPart, pathPart);
    }
  }

  return null;
}

export function projectKeyFromRemote(remoteUrl: string): string | null {
  return parseRepoRef(remoteUrl)?.projectKey ?? null;
}
