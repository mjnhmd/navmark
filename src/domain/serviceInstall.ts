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

export const DEFAULT_SERVICE_LABEL = 'io.navmark.server';

export interface ServiceSpec {
  label: string;
  nodePath: string;
  cliPath: string;
  host: string;
  port: number;
  home: string;
  env?: Record<string, string>;
}

export interface ServiceFile {
  platform: 'darwin' | 'linux' | 'unsupported';
  path: string | null;
  content: string | null;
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

export function renderMacLaunchAgent(spec: ServiceSpec): string {
  const env = spec.env ?? {};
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
    <string>--port</string><string>${spec.port}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(dirname(spec.cliPath))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NAVMARK_HOME</key><string>${xml(spec.home)}</string>
    <key>NODE_ENV</key><string>production</string>
    ${Object.entries(env)
      .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`)
      .join('\n    ')}
  </dict>
  <key>StandardOutPath</key><string>${xml(join(spec.home, 'logs/serve.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(spec.home, 'logs/serve.err.log'))}</string>
</dict>
</plist>
`;
}

export function renderSystemdUserUnit(spec: ServiceSpec): string {
  const env = { NAVMARK_HOME: spec.home, NODE_ENV: 'production', ...spec.env };
  return `[Unit]
Description=NavMark engineering memory and verification server
After=network.target

[Service]
Type=simple
ExecStart=${spec.nodePath} ${spec.cliPath} serve --host ${spec.host} --port ${spec.port}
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
    return {
      platform,
      path: join(home, 'Library/LaunchAgents', `${spec.label}.plist`),
      content: renderMacLaunchAgent(spec),
    };
  }
  if (platform === 'linux') {
    return {
      platform,
      path: join(home, '.config/systemd/user/navmark.service'),
      content: renderSystemdUserUnit(spec),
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
