/**
 * User-level background service templates (`io.navmark.server` LaunchAgent & systemd user unit).
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { defaultCliEntryPath } from '../hooks/connector.js';
import { installationHome, readInstallation } from './installation.js';
import { DEFAULT_HOST, DEFAULT_PORT } from './types.js';

export const DEFAULT_SERVICE_LABEL = 'io.navmark.server';
export const ALT_MAC_SERVICE_LABEL = 'io.navmark.serve';

export interface ServiceSpec {
  label: string;
  nodePath: string;
  cliPath: string;
  host: string;
  port?: number;
  home: string;
  env?: Record<string, string>;
}

export interface ServiceFile {
  platform: 'darwin' | 'linux' | 'unsupported';
  path: string | null;
  content: string | null;
}

const RICH_PATH_KEYWORDS = ['fvm', 'gradle', 'openjdk', 'android/sdk', 'huawei'] as const;

function unxml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

export function extractPlistEnvironmentPath(plistContent: string): string | null {
  const match = /<key>\s*PATH\s*<\/key>\s*<string>([^<]*)<\/string>/i.exec(plistContent);
  if (!match?.[1]) return null;
  const decoded = unxml(match[1]).trim();
  return decoded || null;
}

export function resolveMacServiceLabel(userHome: string = homedir()): string {
  const launchAgentsDir = join(userHome, 'Library/LaunchAgents');
  const altPlist = join(launchAgentsDir, `${ALT_MAC_SERVICE_LABEL}.plist`);
  const defaultPlist = join(launchAgentsDir, `${DEFAULT_SERVICE_LABEL}.plist`);
  if (existsSync(altPlist) && !existsSync(defaultPlist)) {
    return ALT_MAC_SERVICE_LABEL;
  }
  return DEFAULT_SERVICE_LABEL;
}

export function buildServicePath(options: {
  explicitPath?: string;
  existingPlistContent?: string | null;
  nodePath?: string;
  userHome?: string;
}): string {
  const userHome = options.userHome ?? homedir();
  const segments: string[] = [];
  const seen = new Set<string>();
  const pushSegment = (raw: string | undefined | null) => {
    if (!raw) return;
    for (const part of raw.split(':')) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      segments.push(trimmed);
    }
  };

  if (options.nodePath) {
    pushSegment(dirname(options.nodePath));
  }
  pushSegment(options.explicitPath);

  if (options.existingPlistContent) {
    const prevPath = extractPlistEnvironmentPath(options.existingPlistContent);
    if (prevPath) {
      for (const seg of prevPath.split(':')) {
        const clean = seg.trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (RICH_PATH_KEYWORDS.some((kw) => lower.includes(kw)) || !options.explicitPath) {
          pushSegment(clean);
        }
      }
    }
  }

  pushSegment(process.env.PATH);

  // Discover common SDK toolchain paths on disk when absent from daemon environment
  const candidateSdkDirs = [
    join(userHome, 'fvm/default/bin'),
    join(userHome, '.pub-cache/bin'),
    '/opt/homebrew/opt/openjdk/bin',
    '/opt/homebrew/opt/openjdk@21/bin',
    '/opt/homebrew/opt/openjdk@17/bin',
    '/opt/homebrew/opt/gradle/bin',
    join(userHome, 'Library/Android/sdk/platform-tools'),
    join(userHome, 'Library/Android/sdk/cmdline-tools/latest/bin'),
    join(userHome, 'Library/Huawei/Sdk/hmscore'),
    '/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains',
    join(userHome, '.local/bin'),
  ];
  for (const dir of candidateSdkDirs) {
    if (existsSync(dir)) {
      pushSegment(dir);
    }
  }

  pushSegment('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  return segments.join(':');
}

export function resolveConfiguredServicePort(
  explicitPort?: number,
  userHome: string = homedir(),
): number {
  if (
    typeof explicitPort === 'number' &&
    Number.isInteger(explicitPort) &&
    explicitPort > 0 &&
    explicitPort <= 65535
  ) {
    return explicitPort;
  }
  const install = readInstallation(userHome);
  return install.config?.server.port ?? DEFAULT_PORT;
}

export function buildServiceSpec(
  overrides: Partial<ServiceSpec> = {},
  userHome: string = homedir(),
): ServiceSpec & { port: number } {
  const install = readInstallation(userHome);
  const label = overrides.label ?? resolveMacServiceLabel(userHome);
  const nodePath = overrides.nodePath ?? process.execPath;
  const cliPath = overrides.cliPath ?? defaultCliEntryPath();
  const host = overrides.host ?? install.config?.server.host ?? DEFAULT_HOST;
  const port = resolveConfiguredServicePort(overrides.port, userHome);
  const home = overrides.home ?? installationHome(userHome);
  const launchAgentsDir = join(userHome, 'Library/LaunchAgents');
  const existingPlistPath = [
    join(launchAgentsDir, `${label}.plist`),
    join(launchAgentsDir, `${ALT_MAC_SERVICE_LABEL}.plist`),
    join(launchAgentsDir, `${DEFAULT_SERVICE_LABEL}.plist`),
  ].find((p) => existsSync(p));
  const existingPlistContent = existingPlistPath ? readFileSync(existingPlistPath, 'utf8') : null;
  const mergedPath = buildServicePath({
    explicitPath: overrides.env?.PATH,
    existingPlistContent,
    nodePath,
    userHome,
  });

  return {
    label,
    nodePath,
    cliPath,
    host,
    port,
    home,
    env: {
      ...overrides.env,
      PATH: mergedPath,
    },
  };
}

export function retrySync<T>(
  operation: () => T,
  options: { attempts?: number; delayMs?: number } = {},
): T {
  const attempts = Math.max(options.attempts ?? 5, 1);
  const delayMs = Math.max(options.delayMs ?? 300, 0);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      lastError = error;
      if (attempt < attempts && delayMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      }
    }
  }
  throw lastError;
}

function xml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderMacLaunchAgent(spec: ServiceSpec, userHome: string = homedir()): string {
  const port = resolveConfiguredServicePort(spec.port, userHome);
  const rawEnv = { ...(spec.env ?? {}) };
  const mergedPath = buildServicePath({
    explicitPath: rawEnv.PATH,
    nodePath: spec.nodePath,
    userHome,
  });
  rawEnv.PATH = mergedPath;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(spec.nodePath)}</string>
    <string>${xml(spec.cliPath)}</string>
    <string>serve</string>
    <string>--host</string><string>${xml(spec.host)}</string>
    <string>--port</string><string>${port}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(dirname(spec.cliPath))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NAVMARK_HOME</key><string>${xml(spec.home)}</string>
    <key>NODE_ENV</key><string>production</string>
    ${Object.entries(rawEnv)
      .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`)
      .join('\n    ')}
  </dict>
  <key>StandardOutPath</key><string>${xml(join(spec.home, 'logs/serve.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(spec.home, 'logs/serve.err.log'))}</string>
</dict>
</plist>
`;
}

export function renderSystemdUserUnit(spec: ServiceSpec, userHome: string = homedir()): string {
  const port = resolveConfiguredServicePort(spec.port, userHome);
  const mergedPath = buildServicePath({
    explicitPath: spec.env?.PATH,
    nodePath: spec.nodePath,
    userHome,
  });
  const env = {
    NAVMARK_HOME: spec.home,
    NODE_ENV: 'production',
    ...spec.env,
    PATH: mergedPath,
  };
  return `[Unit]
Description=NavMark engineering memory and verification server
After=network.target

[Service]
Type=simple
ExecStart=${spec.nodePath} ${spec.cliPath} serve --host ${spec.host} --port ${port}
WorkingDirectory=${dirname(spec.cliPath)}
Restart=on-failure
RestartSec=3
${Object.entries(env)
  .map(([key, value]) => `Environment=${JSON.stringify(`${key}=${value}`)}`)
  .join('\n')}

[Install]
WantedBy=default.target
`;
}

export function serviceFile(
  spec: ServiceSpec,
  platform = process.platform,
  home = homedir(),
): ServiceFile {
  if (platform === 'darwin') {
    const launchAgentsDir = join(home, 'Library/LaunchAgents');
    const altPlistPath = join(launchAgentsDir, `${ALT_MAC_SERVICE_LABEL}.plist`);
    const requestedPlistPath = join(launchAgentsDir, `${spec.label}.plist`);
    const useAltServeLabel =
      spec.label === DEFAULT_SERVICE_LABEL &&
      !existsSync(requestedPlistPath) &&
      existsSync(altPlistPath);
    const effectiveLabel = useAltServeLabel ? ALT_MAC_SERVICE_LABEL : spec.label;
    const targetPath = join(launchAgentsDir, `${effectiveLabel}.plist`);
    const existingPlistContent = existsSync(targetPath)
      ? readFileSync(targetPath, 'utf8')
      : existsSync(altPlistPath)
        ? readFileSync(altPlistPath, 'utf8')
        : null;
    const mergedPath = buildServicePath({
      explicitPath: spec.env?.PATH,
      existingPlistContent,
      nodePath: spec.nodePath,
      userHome: home,
    });
    return {
      platform,
      path: targetPath,
      content: renderMacLaunchAgent(
        {
          ...spec,
          label: effectiveLabel,
          env: {
            ...spec.env,
            PATH: mergedPath,
          },
        },
        home,
      ),
    };
  }
  if (platform === 'linux') {
    return {
      platform,
      path: join(home, '.config/systemd/user/navmark.service'),
      content: renderSystemdUserUnit(spec, home),
    };
  }
  return { platform: 'unsupported', path: null, content: null };
}

export function writeServiceFile(
  file: ServiceFile,
  dryRun = false,
): 'created' | 'updated' | 'unchanged' | 'dry-run' | 'unsupported' {
  if (!file.path || !file.content) return 'unsupported';
  if (dryRun) return 'dry-run';
  const current = existsSync(file.path);
  if (current && file.content === readFileSync(file.path, 'utf8')) return 'unchanged';
  mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
  const temp = `${file.path}.${process.pid}.tmp`;
  writeFileSync(temp, file.content, { mode: 0o600 });
  renameSync(temp, file.path);
  return current ? 'updated' : 'created';
}

export function backupServiceFile(path: string): string | null {
  if (!existsSync(path)) return null;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const backup = `${path}.bak-${stamp}`;
  copyFileSync(path, backup);
  chmodSync(backup, 0o600);
  return backup;
}
