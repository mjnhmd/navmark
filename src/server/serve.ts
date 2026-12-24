/**
 * Local HTTP server launcher (`serve(db, opts)`).
 *
 * Strict isolation invariants:
 * - Binds strictly to loopback `127.0.0.1` by default (`DEFAULT_HOST`).
 * - Default port is strictly **`4790`** (`DEFAULT_PORT`), never `4780`.
 * - Non-loopback bindings require `NAVMARK_TOKEN` of >= 24 characters.
 * - Writes `<NAVMARK_HOME>/run/serve.json` runtime descriptor when active (except ephemeral test servers).
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { serve as nodeServe } from '@hono/node-server';

import type { Db } from '../db/index.js';
import { registerGlobalAiTelemetrySink } from '../domain/aiProvider.js';
import {
  compactNoisyAutomationLogs,
  createDatabaseTelemetrySink,
  recoverStaleAutomationRuns,
  seedInitialTuningNotes,
} from '../domain/automationAudit.js';
import { navmarkHome, readInstallation } from '../domain/installation.js';
import { DEFAULT_HOST, DEFAULT_PORT } from '../domain/types.js';
import { isLoopback } from './access.js';
import { createApp } from './app.js';
import { startMaintenanceScheduler, type MaintenanceScheduler } from './scheduler.js';

export interface ServeOptions {
  host?: string;
  port?: number;
  webDir?: string;
  accessToken?: string;
  scheduler?: boolean;
  silent?: boolean;
  writeRuntimeFile?: boolean;
}

export interface ServedServer extends Server {
  readonly url: string;
  readonly scheduler?: MaintenanceScheduler;
}

function resolvePort(port: number | undefined): number {
  const raw = port ?? Number(process.env.NAVMARK_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(raw) || raw < 0 || raw > 65535) {
    throw new Error(
      `Invalid port: ${String(port ?? process.env.NAVMARK_PORT)} (expected integer 0..65535)`,
    );
  }
  return raw;
}

function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function serveRuntimeFilePath(): string {
  return join(navmarkHome(), 'run', 'serve.json');
}

function readReadableTokenFile(filePath: string | undefined): string | undefined {
  const trimmed = filePath?.trim();
  if (!trimmed) return undefined;
  try {
    const token = readFileSync(trimmed, 'utf8').trim();
    return token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

export function resolveServeAccessToken(
  explicitToken?: string,
  configuredAuthTokenFile?: string,
): string | undefined {
  const optToken = explicitToken?.trim();
  if (optToken) return optToken;
  const envToken = process.env.NAVMARK_TOKEN?.trim();
  if (envToken) return envToken;
  const envTokenFile = process.env.NAVMARK_TOKEN_FILE?.trim();
  if (envTokenFile) {
    const token = readFileSync(envTokenFile, 'utf8').trim();
    return token.length > 0 ? token : undefined;
  }
  const authTokenFile =
    configuredAuthTokenFile ?? readInstallation().config?.server.authTokenFile;
  return readReadableTokenFile(authTokenFile);
}

export function serve(db: Db, opts: ServeOptions = {}): ServedServer {
  const host = opts.host ?? DEFAULT_HOST;
  const port = resolvePort(opts.port);
  const accessToken = resolveServeAccessToken(opts.accessToken);

  if (!isLoopback(host) && (!accessToken || accessToken.length < 24)) {
    throw new Error(
      'Non-loopback server binding requires a NAVMARK_TOKEN of at least 24 characters.',
    );
  }

  const app = createApp(db, { webDir: opts.webDir, accessToken });
  const shouldWriteRuntime =
    opts.writeRuntimeFile ??
    (port !== 0 && process.env.NODE_ENV !== 'test' && !process.env.VITEST);

  const server = nodeServe(
    { fetch: app.fetch, hostname: host, port },
    (info: AddressInfo) => {
      const address = info.family === 'IPv6' ? `[${info.address}]` : info.address;
      const actualUrl = `http://${address}:${info.port}`;
      if (!opts.silent && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
        console.log(`NavMark server listening on ${actualUrl}`);
      }
      if (shouldWriteRuntime) {
        try {
          const runDir = join(navmarkHome(), 'run');
          mkdirSync(runDir, { recursive: true, mode: 0o700 });
          writeFileSync(
            join(runDir, 'serve.json'),
            `${JSON.stringify(
              {
                pid: process.pid,
                host: info.address,
                port: info.port,
                url: actualUrl,
                startedAt: new Date().toISOString(),
              },
              null,
              2,
            )}\n`,
            { mode: 0o600 },
          );
        } catch {
          // ignore read-only home
        }
      }
    },
  ) as ServedServer;

  if (shouldWriteRuntime) {
    server.once('close', () => {
      try {
        rmSync(serveRuntimeFilePath(), { force: true });
      } catch {
        // ignore
      }
    });
  }

  Object.defineProperty(server, 'url', {
    enumerable: true,
    get() {
      const info = server.address();
      if (info && typeof info === 'object') {
        return `http://${formatHost(info.address)}:${info.port}`;
      }
      return `http://${formatHost(host)}:${port}`;
    },
  });

  if (
    opts.scheduler !== false &&
    process.env.NODE_ENV !== 'test' &&
    !process.env.VITEST &&
    process.env.NAVMARK_DISABLE_SCHEDULER !== '1'
  ) {
    const scheduler = startMaintenanceScheduler(db);
    Object.defineProperty(server, 'scheduler', { enumerable: true, value: scheduler });
    server.once('close', () => scheduler.stop());
  }

  try {
    recoverStaleAutomationRuns(db);
    compactNoisyAutomationLogs(db);
    seedInitialTuningNotes(db);
    registerGlobalAiTelemetrySink(createDatabaseTelemetrySink(db));
    server.once('close', () => registerGlobalAiTelemetrySink(null));
  } catch {
    // minimal DB test fixture fallback
  }

  return server;
}
