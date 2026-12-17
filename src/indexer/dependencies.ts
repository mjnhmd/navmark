/**
 * Deterministic multi-language cross-repository dependency & workspace topology scanner.
 *
 * Read-only, Zero-LLM discovery across 6 ecosystems:
 * 1. Gradle (`settings.gradle`, `settings.gradle.kts`): external `project(":x").projectDir = file("...")`
 * 2. Node / JS / TS (`package.json`, `pnpm-workspace.yaml`): `file:` / `link:` deps + external workspaces
 * 3. Go (`go.work`, `go.mod`): `use` directives + local `replace => ../path`
 * 4. Rust / Cargo (`Cargo.toml`): `{ path = "..." }` + `[workspace] members`
 * 5. Python (`pyproject.toml`): PEP 508 `@ file://` + `{ path = "..." }`
 * 6. Git Submodules (`.gitmodules`): `url` (matched against `project_key`) or local `path`
 *
 * Only persists edges when the target resolves to a registered `checkout` or `project`
 * in `navmark.db` (longest-prefix path match, zero fuzzy name guessing).
 */

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Db } from '../db/index.js';
import { saveRelation } from '../domain/graph.js';
import { parseRepoRef } from '../domain/projectKey.js';
import type { ProjectRelationKind } from '../shared/types.js';

export const GRADLE_SETTINGS_FILES = ['settings.gradle', 'settings.gradle.kts'] as const;

export interface GradleProjectDirRef {
  module: string;
  rawPath: string;
  line: number;
}

export interface LocalDepRef {
  ecosystem: 'gradle' | 'npm' | 'pnpm' | 'go' | 'cargo' | 'python' | 'git-submodule';
  relationKind: ProjectRelationKind;
  label: string;
  manifestFile: string;
  module: string;
  rawPath: string;
  remoteUrl?: string;
  line: number;
}

export interface CheckoutRef {
  path: string;
  projectKey: string;
  kind: string;
}

export interface DependencyFinding {
  ecosystem: LocalDepRef['ecosystem'];
  relationKind: ProjectRelationKind;
  label: string;
  sourceProjectKey: string;
  sourcePath: string;
  settingsFile: string;
  line: number;
  module: string;
  rawPath: string;
  absolutePath: string;
  targetProjectKey: string | null;
}

export interface DependencySyncResult {
  scanned: number;
  findings: DependencyFinding[];
  applied: number;
  skipped: { sourceProjectKey: string; rawPath: string; reason: string }[];
  internal: number;
}

/**
 * Replace `//` and `/* ... *\/` outside string literals with equal-length spaces,
 * preserving exact line numbers for evidence attribution.
 */
export function stripComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  let quote: '"' | "'" | null = null;
  let blockComment = false;
  let lineComment = false;
  while (i < source.length) {
    const char = source[i]!;
    const next = source[i + 1];
    if (char === '\n') {
      out.push('\n');
      lineComment = false;
      i += 1;
      continue;
    }
    if (lineComment) {
      out.push(' ');
      i += 1;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        out.push('  ');
        blockComment = false;
        i += 2;
        continue;
      }
      out.push(' ');
      i += 1;
      continue;
    }
    if (quote) {
      out.push(char);
      if (char === '\\') {
        const escaped = source[i + 1];
        if (escaped !== undefined) {
          out.push(escaped);
          i += 2;
          continue;
        }
      } else if (char === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      out.push('  ');
      lineComment = true;
      i += 2;
      continue;
    }
    if (char === '/' && next === '*') {
      out.push('  ');
      blockComment = true;
      i += 2;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    out.push(char);
    i += 1;
  }
  return out.join('');
}

const PROJECT_DIR_PATTERN =
  /project\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\.projectDir\s*=\s*(?:new\s+File|file)\s*\(\s*(?:rootProject\.projectDir\s*,\s*)?(['"])([^'"]*)\3\s*\)/g;

export function parseGradleProjectDirs(source: string): GradleProjectDirRef[] {
  const stripped = stripComments(source);
  const refs: GradleProjectDirRef[] = [];
  for (const match of stripped.matchAll(PROJECT_DIR_PATTERN)) {
    const offset = match.index ?? 0;
    const line = stripped.slice(0, offset).split('\n').length;
    refs.push({ module: match[2]!, rawPath: match[4]!.trim(), line });
  }
  return refs;
}

function stripGlobSuffix(raw: string): string {
  return raw.replace(/\/\*+.*$/, '').replace(/\/+$/, '') || '.';
}

export function parsePackageJsonDeps(source: string, manifestFile: string): LocalDepRef[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(source) as Record<string, unknown>;
  } catch {
    return [];
  }
  const refs: LocalDepRef[] = [];
  const depFields = [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const;

  for (const field of depFields) {
    const map = parsed[field];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [pkg, spec] of Object.entries(map as Record<string, unknown>)) {
      if (typeof spec !== 'string') continue;
      const trimmed = spec.trim();
      if (trimmed.startsWith('file:') || trimmed.startsWith('link:')) {
        const prefixLen = 5;
        const rawPath = trimmed.slice(prefixLen).trim();
        if (!rawPath) continue;
        refs.push({
          ecosystem: 'npm',
          relationKind: 'dependency',
          label: 'npm-local',
          manifestFile,
          module: pkg,
          rawPath,
          line: findLineNumber(source, pkg),
        });
      }
    }
  }

  const wsRaw = parsed.workspaces;
  const wsEntries: string[] = Array.isArray(wsRaw)
    ? wsRaw.filter((v): v is string => typeof v === 'string')
    : wsRaw && typeof wsRaw === 'object' && Array.isArray((wsRaw as { packages?: unknown }).packages)
      ? ((wsRaw as { packages: unknown[] }).packages.filter((v): v is string => typeof v === 'string'))
      : [];

  for (const entry of wsEntries) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.startsWith('!')) continue;
    const cleanPath = stripGlobSuffix(trimmed);
    refs.push({
      ecosystem: 'npm',
      relationKind: 'workspace_package',
      label: 'npm-workspace',
      manifestFile,
      module: trimmed,
      rawPath: cleanPath,
      line: findLineNumber(source, trimmed),
    });
  }

  return refs;
}

export function parsePnpmWorkspaceDeps(source: string, manifestFile: string): LocalDepRef[] {
  const refs: LocalDepRef[] = [];
  const lines = source.split('\n');
  let inPackages = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx]!;
    const uncommented = raw.replace(/#.*$/, '');
    if (/^\s*packages\s*:/.test(uncommented)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (/^\S/.test(uncommented) && uncommented.trim() !== '' && !/^\s*-/.test(uncommented)) {
        inPackages = false;
        continue;
      }
      const itemMatch = /^\s*-\s*(['"]?)([^'"]+)\1\s*$/.exec(uncommented);
      if (itemMatch?.[2]) {
        const entry = itemMatch[2].trim();
        if (!entry || entry.startsWith('!')) continue;
        refs.push({
          ecosystem: 'pnpm',
          relationKind: 'workspace_package',
          label: 'pnpm-workspace',
          manifestFile,
          module: entry,
          rawPath: stripGlobSuffix(entry),
          line: idx + 1,
        });
      }
    }
  }
  return refs;
}

export function parseGoWorkDeps(source: string, manifestFile: string): LocalDepRef[] {
  const stripped = stripComments(source);
  const refs: LocalDepRef[] = [];
  const lines = stripped.split('\n');
  let inUseBlock = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!.trim();
    if (!line) continue;
    if (/^use\s*\($/.test(line)) {
      inUseBlock = true;
      continue;
    }
    if (inUseBlock) {
      if (line === ')') {
        inUseBlock = false;
        continue;
      }
      const rawPath = line.replace(/^['"]|['"]$/g, '').trim();
      if (rawPath) {
        refs.push({
          ecosystem: 'go',
          relationKind: 'workspace_package',
          label: 'go-work',
          manifestFile,
          module: rawPath,
          rawPath,
          line: idx + 1,
        });
      }
      continue;
    }
    const single = /^use\s+(['"]?)(\S+)\1$/.exec(line);
    if (single?.[2]) {
      refs.push({
        ecosystem: 'go',
        relationKind: 'workspace_package',
        label: 'go-work',
        manifestFile,
        module: single[2],
        rawPath: single[2],
        line: idx + 1,
      });
    }
  }
  return refs;
}

function isLocalGoPath(target: string): boolean {
  return target.startsWith('./') || target.startsWith('../') || target.startsWith('/');
}

export function parseGoModDeps(source: string, manifestFile: string): LocalDepRef[] {
  const stripped = stripComments(source);
  const refs: LocalDepRef[] = [];
  const lines = stripped.split('\n');
  let inReplaceBlock = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!.trim();
    if (!line) continue;
    if (/^replace\s*\($/.test(line)) {
      inReplaceBlock = true;
      continue;
    }
    if (inReplaceBlock && line === ')') {
      inReplaceBlock = false;
      continue;
    }
    const candidate = inReplaceBlock
      ? line
      : line.startsWith('replace ')
        ? line.slice('replace '.length).trim()
        : '';
    if (!candidate.includes('=>')) continue;
    const [leftRaw, rightRaw] = candidate.split('=>');
    if (!leftRaw || !rightRaw) continue;
    const modName = leftRaw.trim().split(/\s+/)[0] ?? '';
    const targetToken = rightRaw.trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, '') ?? '';
    if (modName && isLocalGoPath(targetToken)) {
      refs.push({
        ecosystem: 'go',
        relationKind: 'dependency',
        label: 'go-replace',
        manifestFile,
        module: modName,
        rawPath: targetToken,
        line: idx + 1,
      });
    }
  }
  return refs;
}

function stripTomlComments(source: string): string {
  return source
    .split('\n')
    .map((line) => {
      let inDouble = false;
      let inSingle = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]!;
        if (ch === '\\' && inDouble) {
          i += 1;
          continue;
        }
        if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '#' && !inDouble && !inSingle) return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

export function parseCargoTomlDeps(source: string, manifestFile: string): LocalDepRef[] {
  const clean = stripTomlComments(source);
  const refs: LocalDepRef[] = [];
  const lines = clean.split('\n');
  let currentSection = '';

  // 1) Inline table dependencies: `foo = { ..., path = "../foo", ... }`
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!.trim();
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec?.[1]) {
      currentSection = sec[1].trim();
      continue;
    }
    const inlineMatch = /^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*\bpath\s*=\s*(['"])([^'"]+)\2[^}]*\}/.exec(line);
    if (inlineMatch?.[1] && inlineMatch[3]) {
      refs.push({
        ecosystem: 'cargo',
        relationKind: 'dependency',
        label: 'cargo-path',
        manifestFile,
        module: inlineMatch[1],
        rawPath: inlineMatch[3].trim(),
        line: idx + 1,
      });
      continue;
    }
    // Table section `[dependencies.foo]` or `[workspace.dependencies.foo]` with `path = "..."`
    const depSecMatch = /(?:^|\.)dependencies\.([A-Za-z0-9_-]+)$/.exec(currentSection);
    if (depSecMatch?.[1]) {
      const pathMatch = /^path\s*=\s*(['"])([^'"]+)\1/.exec(line);
      if (pathMatch?.[2]) {
        refs.push({
          ecosystem: 'cargo',
          relationKind: 'dependency',
          label: 'cargo-path',
          manifestFile,
          module: depSecMatch[1],
          rawPath: pathMatch[2].trim(),
          line: idx + 1,
        });
      }
    }
  }

  // 2) `[workspace]` `members = [...]` (supports multi-line arrays)
  const wsSectionMatch = /\[workspace\]([\s\S]*?)(?=\n\[|$)/.exec(clean);
  if (wsSectionMatch?.[1]) {
    const wsOffset = wsSectionMatch.index;
    const membersMatch = /\bmembers\s*=\s*\[([\s\S]*?)\]/.exec(wsSectionMatch[1]);
    if (membersMatch?.[1]) {
      const arrayOffset = wsOffset + membersMatch.index;
      for (const strMatch of membersMatch[1].matchAll(/(['"])([^'"]+)\1/g)) {
        const entry = strMatch[2]!.trim();
        if (!entry) continue;
        const line = clean.slice(0, arrayOffset + (strMatch.index ?? 0)).split('\n').length;
        refs.push({
          ecosystem: 'cargo',
          relationKind: 'workspace_package',
          label: 'cargo-workspace',
          manifestFile,
          module: entry,
          rawPath: stripGlobSuffix(entry),
          line,
        });
      }
    }
  }

  return refs;
}

export function parsePyprojectTomlDeps(source: string, manifestFile: string): LocalDepRef[] {
  const clean = stripTomlComments(source);
  const refs: LocalDepRef[] = [];

  // 1) Inline `{ path = "../pkg" }` (Poetry / uv / Hatch)
  const lines = clean.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!.trim();
    const inlineMatch = /^([A-Za-z0-9_.-]+)\s*=\s*\{[^}]*\bpath\s*=\s*(['"])([^'"]+)\2[^}]*\}/.exec(line);
    if (inlineMatch?.[1] && inlineMatch[3]) {
      refs.push({
        ecosystem: 'python',
        relationKind: 'dependency',
        label: 'python-path',
        manifestFile,
        module: inlineMatch[1],
        rawPath: inlineMatch[3].trim(),
        line: idx + 1,
      });
    }
  }

  // 2) PEP 508 `"pkg @ file:///abs/path"` or `"pkg @ file:../rel/path"`
  const pep508Pattern = /(['"])([A-Za-z0-9_.-]+)\s*@\s*file:([^'"]+)\1/g;
  for (const match of clean.matchAll(pep508Pattern)) {
    const pkg = match[2]!;
    const rawUri = match[3]!.trim();
    let rawPath = rawUri;
    if (rawUri.startsWith('///')) {
      try {
        rawPath = fileURLToPath(`file:${rawUri}`);
      } catch {
        rawPath = rawUri.replace(/^\/\/+/, '/');
      }
    } else if (rawUri.startsWith('//')) {
      rawPath = rawUri.slice(2);
    }
    const line = clean.slice(0, match.index ?? 0).split('\n').length;
    refs.push({
      ecosystem: 'python',
      relationKind: 'dependency',
      label: 'python-path',
      manifestFile,
      module: pkg,
      rawPath,
      line,
    });
  }

  return refs;
}

export function parseGitmodulesDeps(source: string, manifestFile: string): LocalDepRef[] {
  const refs: LocalDepRef[] = [];
  const lines = source.split('\n');
  let currentName: string | null = null;
  let currentLine = 1;
  let subPath: string | null = null;
  let subUrl: string | null = null;

  const flush = (): void => {
    if (currentName && (subPath || subUrl)) {
      refs.push({
        ecosystem: 'git-submodule',
        relationKind: 'dependency',
        label: 'git-submodule',
        manifestFile,
        module: currentName,
        rawPath: subPath ?? subUrl ?? currentName,
        ...(subUrl ? { remoteUrl: subUrl } : {}),
        line: currentLine,
      });
    }
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!.replace(/[#;].*$/, '').trim();
    if (!line) continue;
    const header = /^\[submodule\s+"([^"]+)"\]$/i.exec(line);
    if (header?.[1]) {
      flush();
      currentName = header[1];
      currentLine = idx + 1;
      subPath = null;
      subUrl = null;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (kv?.[1] && kv[2]) {
      const key = kv[1].toLowerCase();
      const val = kv[2].trim();
      if (key === 'path') subPath = val;
      if (key === 'url') subUrl = val;
    }
  }
  flush();
  return refs;
}

function findLineNumber(source: string, needle: string): number {
  const idx = source.indexOf(needle);
  if (idx < 0) return 1;
  return source.slice(0, idx).split('\n').length;
}

/**
 * Longest-prefix checkout matcher so `/workspace/foo` never steals `/workspace/foo-bar`.
 */
export function matchCheckout(absolutePath: string, checkouts: CheckoutRef[]): CheckoutRef | null {
  let best: CheckoutRef | null = null;
  for (const checkout of checkouts) {
    const inside = absolutePath === checkout.path || absolutePath.startsWith(checkout.path + sep);
    if (!inside) continue;
    if (!best || checkout.path.length > best.path.length) best = checkout;
  }
  return best;
}

function loadCheckouts(db: Db): CheckoutRef[] {
  return db
    .prepare<CheckoutRef>(
      `SELECT c.path AS path, p.project_key AS projectKey, c.kind AS kind
         FROM checkout c JOIN project p ON p.id = c.project_id
        ORDER BY length(c.path) ASC`,
    )
    .all();
}

function loadProjectKeys(db: Db): Set<string> {
  const rows = db.prepare<{ project_key: string }>('SELECT project_key FROM project').all();
  return new Set(rows.map((r) => r.project_key));
}

function collectCloneManifestRefs(
  clonePath: string,
  sourceProjectKey: string,
  skipped: DependencySyncResult['skipped'],
): { manifestsRead: number; refs: LocalDepRef[] } {
  const refs: LocalDepRef[] = [];
  let manifestsRead = 0;

  const tryRead = (filePath: string): string | null => {
    if (!existsSync(filePath)) return null;
    try {
      const text = readFileSync(filePath, 'utf8');
      manifestsRead += 1;
      return text;
    } catch (error) {
      skipped.push({
        sourceProjectKey,
        rawPath: filePath,
        reason: `Manifest read failed: ${(error as Error).message}`,
      });
      return null;
    }
  };

  // 1. Gradle
  const gradleSettings = GRADLE_SETTINGS_FILES.map((name) => resolve(clonePath, name)).find((p) =>
    existsSync(p),
  );
  if (gradleSettings) {
    const text = tryRead(gradleSettings);
    if (text !== null) {
      for (const r of parseGradleProjectDirs(text)) {
        refs.push({
          ecosystem: 'gradle',
          relationKind: 'dependency',
          label: 'gradle-module',
          manifestFile: gradleSettings,
          module: r.module,
          rawPath: r.rawPath,
          line: r.line,
        });
      }
    }
  }

  // 2. package.json
  const pkgJsonPath = resolve(clonePath, 'package.json');
  const pkgJson = tryRead(pkgJsonPath);
  if (pkgJson !== null) {
    refs.push(...parsePackageJsonDeps(pkgJson, pkgJsonPath));
  }

  // 3. pnpm-workspace.yaml
  const pnpmPath = resolve(clonePath, 'pnpm-workspace.yaml');
  const pnpmText = tryRead(pnpmPath);
  if (pnpmText !== null) {
    refs.push(...parsePnpmWorkspaceDeps(pnpmText, pnpmPath));
  }

  // 4. go.work & go.mod
  const goWorkPath = resolve(clonePath, 'go.work');
  const goWorkText = tryRead(goWorkPath);
  if (goWorkText !== null) {
    refs.push(...parseGoWorkDeps(goWorkText, goWorkPath));
  }
  const goModPath = resolve(clonePath, 'go.mod');
  const goModText = tryRead(goModPath);
  if (goModText !== null) {
    refs.push(...parseGoModDeps(goModText, goModPath));
  }

  // 5. Cargo.toml
  const cargoPath = resolve(clonePath, 'Cargo.toml');
  const cargoText = tryRead(cargoPath);
  if (cargoText !== null) {
    refs.push(...parseCargoTomlDeps(cargoText, cargoPath));
  }

  // 6. pyproject.toml
  const pyprojectPath = resolve(clonePath, 'pyproject.toml');
  const pyprojectText = tryRead(pyprojectPath);
  if (pyprojectText !== null) {
    refs.push(...parsePyprojectTomlDeps(pyprojectText, pyprojectPath));
  }

  // 7. .gitmodules
  const gitmodulesPath = resolve(clonePath, '.gitmodules');
  const gitmodulesText = tryRead(gitmodulesPath);
  if (gitmodulesText !== null) {
    refs.push(...parseGitmodulesDeps(gitmodulesText, gitmodulesPath));
  }

  return { manifestsRead, refs };
}

/**
 * Deterministically discover and persist cross-repository dependency & workspace edges
 * across Gradle, Node/pnpm, Go, Cargo, Python, and Git submodules.
 */
export function syncProjectDependencies(
  db: Db,
  options: { dryRun?: boolean } = {},
): DependencySyncResult {
  const checkouts = loadCheckouts(db);
  const registeredProjects = loadProjectKeys(db);
  const clones = checkouts.filter((checkout) => checkout.kind === 'clone');
  const result: DependencySyncResult = {
    scanned: 0,
    findings: [],
    applied: 0,
    skipped: [],
    internal: 0,
  };

  for (const clone of clones) {
    const { manifestsRead, refs } = collectCloneManifestRefs(
      clone.path,
      clone.projectKey,
      result.skipped,
    );
    if (manifestsRead === 0) continue;
    result.scanned += 1;

    for (const ref of refs) {
      const absolutePath = isAbsolute(ref.rawPath)
        ? resolve(ref.rawPath)
        : resolve(clone.path, ref.rawPath);

      let targetProjectKey: string | null = null;

      // Submodules may resolve either via remote URL projectKey or via registered submodule checkout path
      if (ref.remoteUrl) {
        const parsedRef = parseRepoRef(ref.remoteUrl);
        if (parsedRef && registeredProjects.has(parsedRef.projectKey)) {
          targetProjectKey = parsedRef.projectKey;
        } else if (ref.remoteUrl.startsWith('./') || ref.remoteUrl.startsWith('../')) {
          const relUrlTarget = matchCheckout(resolve(clone.path, ref.remoteUrl), checkouts);
          if (relUrlTarget) targetProjectKey = relUrlTarget.projectKey;
        }
      }

      if (!targetProjectKey) {
        const targetCheckout = matchCheckout(absolutePath, checkouts);
        if (targetCheckout) {
          targetProjectKey = targetCheckout.projectKey;
        }
      }

      if (targetProjectKey === clone.projectKey) {
        result.internal += 1;
        continue;
      }

      // Skip unresolvable paths that actually stay inside clone.path without hitting a submodule checkout
      if (
        !targetProjectKey &&
        ref.ecosystem !== 'git-submodule' &&
        (absolutePath === clone.path || absolutePath.startsWith(clone.path + sep))
      ) {
        result.internal += 1;
        continue;
      }

      const finding: DependencyFinding = {
        ecosystem: ref.ecosystem,
        relationKind: ref.relationKind,
        label: ref.label,
        sourceProjectKey: clone.projectKey,
        sourcePath: clone.path,
        settingsFile: ref.manifestFile,
        line: ref.line,
        module: ref.module,
        rawPath: ref.rawPath,
        absolutePath,
        targetProjectKey,
      };
      result.findings.push(finding);

      if (!targetProjectKey) {
        result.skipped.push({
          sourceProjectKey: clone.projectKey,
          rawPath: ref.rawPath,
          reason: existsSync(absolutePath)
            ? 'Target path is not inside any registered checkout'
            : 'Target directory or project is not registered locally',
        });
        continue;
      }

      if (options.dryRun) continue;
      saveRelation(db, {
        sourceProjectKey: clone.projectKey,
        targetProjectKey,
        kind: ref.relationKind,
        label: ref.label,
        note: `Auto-detected (${ref.ecosystem}): ${ref.module} -> ${ref.rawPath} (${ref.manifestFile}:${ref.line})`,
      });
      result.applied += 1;
    }
  }

  return result;
}

/** Backward-compatible alias for `syncProjectDependencies`. */
export const syncGradleDependencies = syncProjectDependencies;
