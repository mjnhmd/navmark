/**
 * Hono application factory (`createApp(db, { webDir?, accessToken? })`).
 *
 * Responsibilities:
 * - Mount `/api/*` behind loopback/bearer `apiAccess` guard.
 * - Serve prebuilt `web/dist` static SPA assets on non-`/api` GET paths, with `index.html` fallback.
 * - Return a friendly JSON hint if `web/dist` has not been built yet (never 500).
 * - Redact all outgoing error messages so credentials in Git remotes or tokens never leak.
 */

import { readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { PROJECT_ROOT, type Db } from '../db/index.js';
import {
  AppError,
  ConflictError,
  IdempotencyMismatchError,
  NotFoundError,
  ValidationError,
} from '../domain/errors.js';
import { redactText } from '../domain/projectKey.js';
import { apiAccess } from './access.js';
import { createApiRoutes } from './routes/api.js';

export interface CreateAppOptions {
  /** Prebuilt SPA asset directory; defaults to `<PROJECT_ROOT>/web/dist`. */
  webDir?: string;
  accessToken?: string;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function contentTypeFor(file: string): string {
  return CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

function fileUnder(webDir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const stripped = decoded.replace(/^\/+/, '');
  const candidate = resolve(webDir, stripped);
  if (candidate !== webDir && !candidate.startsWith(`${webDir}${sep}`)) return null;
  return candidate;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function createApp(db: Db, opts: CreateAppOptions = {}): Hono {
  const webDir = resolve(opts.webDir ?? resolve(PROJECT_ROOT, 'web/dist'));
  const indexPath = resolve(webDir, 'index.html');

  const app = new Hono();

  app.use('/api/*', apiAccess(opts.accessToken ?? process.env.NAVMARK_TOKEN));
  app.route('/api', createApiRoutes(db));

  app.get('*', (c) => {
    const rawPath = new URL(c.req.url).pathname;
    if (rawPath === '/api' || rawPath.startsWith('/api/')) {
      return c.json({ code: 'not_found', message: `Unknown API route: ${rawPath}` }, 404);
    }

    const target = fileUnder(webDir, rawPath === '/' ? '/index.html' : rawPath);
    if (target && isFile(target)) {
      const body = readFileSync(target);
      return c.body(new Uint8Array(body), 200, {
        'Content-Type': contentTypeFor(target),
        'Cache-Control': target === indexPath ? 'no-store' : 'no-cache',
      });
    }

    if (isFile(indexPath)) {
      return c.body(new Uint8Array(readFileSync(indexPath)), 200, {
        'Content-Type': CONTENT_TYPES['.html'] ?? 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    }

    return c.json(
      {
        ok: false,
        code: 'web_not_built',
        message: 'Web UI assets have not been built yet. Run `npm run build:web` to compile web/dist.',
        webDir,
      },
      200,
    );
  });

  app.notFound((c) =>
    c.json({ code: 'not_found', message: `Path not found: ${new URL(c.req.url).pathname}` }, 404),
  );

  app.onError((err, c) => {
    if (err instanceof ConflictError) {
      return c.json(
        {
          code: 'version_conflict',
          message: redactText(err.message),
          currentVersion: err.currentVersion,
          conflictingFields: err.conflictFields,
        },
        409,
      );
    }
    if (err instanceof ValidationError) {
      return c.json({ code: 'validation_error', message: redactText(err.message) }, 400);
    }
    if (err instanceof NotFoundError) {
      return c.json({ code: 'not_found', message: redactText(err.message) }, 404);
    }
    if (err instanceof IdempotencyMismatchError) {
      return c.json({ code: 'idempotency_mismatch', message: redactText(err.message) }, 409);
    }
    if (err instanceof AppError) {
      const status =
        err.code === 'validation_error'
          ? 400
          : err.code === 'local_only' ||
              err.code === 'forbidden' ||
              err.code === 'forbidden_actor'
            ? 403
            : err.code === 'not_found'
              ? 404
              : err.code === 'rollback_conflict' ||
                  err.code === 'git_conflict' ||
                  err.code === 'conflict' ||
                  err.code === 'maintenance_busy' ||
                  err.code === 'architecture_violation' ||
                  err.code === 'architecture_pending_decision'
                ? 409
                : err.code === 'token_budget_exceeded'
                  ? 429
                  : 500;
      return c.json({ code: err.code, message: redactText(err.message) }, status);
    }
    if (err instanceof HTTPException) {
      return c.json({ code: 'http_error', message: redactText(err.message) }, err.status);
    }
    const detail = err instanceof Error ? err.message : String(err);
    console.error('[navmark] Unhandled server error:', redactText(detail));
    return c.json({ code: 'internal_error', message: redactText(detail) }, 500);
  });

  return app;
}
