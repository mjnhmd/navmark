/**
 * `navmark serve`: start local HTTP API + Web Workbench 2.0 on `127.0.0.1:4790`.
 */

import { openDb } from '../../db/index.js';
import { configuredDbPath, readInstallation } from '../../domain/installation.js';
import { DEFAULT_HOST, DEFAULT_PORT } from '../../domain/types.js';
import { resolveServeAccessToken, serve } from '../../server/serve.js';
import { getNumberFlag, getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import type { CliIo } from '../output.js';

export async function runServeCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const install = readInstallation();
  const host =
    getStringFlag(parsed, 'host') ??
    install.config?.server.host ??
    DEFAULT_HOST;
  const port =
    getNumberFlag(parsed, 'port') ??
    (process.env.NAVMARK_PORT ? Number(process.env.NAVMARK_PORT) : undefined) ??
    install.config?.server.port ??
    DEFAULT_PORT;
  const onceCheck = hasFlag(parsed, 'check-only');
  const accessToken = resolveServeAccessToken(
    getStringFlag(parsed, 'access-token', 'token'),
    install.config?.server.authTokenFile,
  );

  const db = openDb(configuredDbPath());
  const server = serve(db, {
    host,
    port,
    ...(accessToken ? { accessToken } : {}),
    silent: true,
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('listening', () => resolveReady());
    server.once('error', (err) => rejectReady(err));
  });

  io.stdout(`NavMark Web Workbench listening on ${server.url} (DB: ${configuredDbPath()})`);

  if (onceCheck) {
    await new Promise<void>((done) => server.close(() => done()));
    db.close();
    return 0;
  }

  await new Promise<void>((resolveShutdown) => {
    const shutdown = () => {
      server.close(() => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolveShutdown();
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });

  return 0;
}
