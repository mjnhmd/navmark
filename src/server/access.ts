import { createHash, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';

import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

export function isLoopback(host: string): boolean {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost', '[::1]'].includes(
    host.toLowerCase(),
  );
}

function remoteAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

function sameToken(actual: string, expected: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(actual).digest(),
    createHash('sha256').update(expected).digest(),
  );
}

function forwardedClientIp(c: Context): string | undefined {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = c.req.header('x-real-ip')?.trim();
  return realIp || undefined;
}

const LOCAL_ONLY_SYSTEM_PATHS = new Set([
  '/api/agents/install',
  '/api/system/setup',
  '/api/system/locale',
  '/api/system/dirs',
  '/api/system/workspaces/sync',
  '/api/system/agents',
  '/api/system/agents/toggle',
  '/api/system/ai/test',
  '/api/system/ai/models',
  '/api/system/ai/probe-local',
]);

export function isLocalOnlySystemPath(pathname: string): boolean {
  return LOCAL_ONLY_SYSTEM_PATHS.has(pathname);
}

export function isLocalControlRequest(
  hostname: string,
  remote: string | undefined,
  forwarded?: string | undefined,
): boolean {
  if (!isLoopback(hostname)) return false;
  if (remote && !isLoopback(remote)) return false;
  if (forwarded && !isLoopback(forwarded)) return false;
  return true;
}

export function isLocalRequest(c: Context): boolean {
  const hostname = new URL(c.req.url).hostname;
  return isLocalControlRequest(hostname, remoteAddress(c), forwardedClientIp(c));
}

function ownAddresses(): Set<string> {
  const addresses = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      addresses.add(entry.address.replace(/^::ffff:/i, ''));
    }
  }
  return addresses;
}

export function isOwnMachineRequest(c: Context): boolean {
  const remote = remoteAddress(c)?.replace(/^::ffff:/i, '');
  if (!remote) return isLoopback(new URL(c.req.url).hostname);
  if (isLoopback(remote)) return true;
  return ownAddresses().has(remote);
}

export function apiAccess(token: string | undefined): MiddlewareHandler {
  return async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const hostname = new URL(c.req.url).hostname;
    const remote = remoteAddress(c);
    const local = isLocalControlRequest(hostname, remote, forwardedClientIp(c));
    const authenticated = Boolean(
      token && sameToken(c.req.header('Authorization') ?? '', `Bearer ${token}`),
    );

    // Webhook ingestion endpoints authenticate via their own signature/token verifier or local access
    const isWebhookPath = c.req.path.startsWith('/api/inbox/webhooks/');

    if (isLocalOnlySystemPath(c.req.path) && !local) {
      return c.json(
        {
          code: 'local_only',
          message:
            'System settings, credential vault, local folder browser, and coding-agent connectors are strictly restricted to local loopback requests.',
        },
        403,
      );
    }

    if (!token && !isLoopback(hostname) && !isWebhookPath) {
      return c.json(
        {
          code: 'untrusted_host',
          message:
            'Unauthenticated local server only accepts localhost or loopback IP addresses.',
        },
        403,
      );
    }

    c.set('navmarkRemoteAnonymous', !local && !authenticated);
    const read =
      ['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) ||
      /^\/api\/items\/[^/]+\/copy$/.test(c.req.path);

    // Origin/Sec-Fetch-Site guard applies to EVERY non-read request, including webhook ingestion:
    // a browser page can POST `text/plain` to /api/inbox/webhooks/* with no preflight, so skipping
    // this check turns any visited web page into a remote trigger for inbox -> auto-dispatch.
    // Non-browser callers (curl, CI, GitHub) send neither header and stay unaffected.
    if (!read) {
      const origin = c.req.header('Origin');
      if (
        (origin && origin !== new URL(c.req.url).origin) ||
        c.req.header('Sec-Fetch-Site') === 'cross-site'
      ) {
        return c.json(
          {
            code: 'forbidden_origin',
            message: 'Cross-origin write rejected; use local CLI or same-origin Web UI.',
          },
          403,
        );
      }

      // Webhook ingestion keeps its own signature verifier (or local access) instead of NAVMARK_TOKEN,
      // since external systems cannot hold the local bearer token.
      if (!isWebhookPath) {
        if (token) {
          if (!authenticated) {
            const localPage = Boolean(origin) && local;
            if (!localPage) {
              return c.json(
                {
                  code: 'unauthorized',
                  message: 'Write operations require NAVMARK_TOKEN bearer authentication.',
                },
                401,
              );
            }
          }
        } else if (!local) {
          return c.json(
            {
              code: 'unauthorized',
              message:
                'Write operations without NAVMARK_TOKEN are restricted to loopback requests.',
            },
            401,
          );
        }
      }
    }

    const maxSize =
      c.req.path === '/api/collector/snapshot' ? 32 * 1024 * 1024 : 2 * 1024 * 1024;
    return bodyLimit({
      maxSize,
      onError: (context) =>
        context.json(
          {
            code: 'payload_too_large',
            message: 'Request payload exceeds size limit.',
          },
          413,
        ),
    })(c, next);
  };
}
