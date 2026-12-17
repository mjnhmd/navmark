/**
 * Workspace credential tripwire & plugin-extensible signed-media redaction guard.
 *
 * OSS Core contains zero company-specific hosts or paths; plugins may inject
 * `PluginSecurityPolicy` (`preserveSignedMediaHost`, `extraLeakPathGlobs`, `collectLiveSecrets`).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import type { Db } from '../db/index.js';
import type { PluginSecurityPolicy } from '../shared/pluginSdk.js';
import {
  HARD_CREDENTIAL_MARKERS,
  redactCredentials,
  type SecretLiteralProbe,
} from '../shared/redactor.js';
import { recordAutomationStep } from './automationAudit.js';
import { ValidationError } from './errors.js';
import { installationHome } from './installation.js';

export interface TripwireFinding {
  file: string;
  kind: 'sensitive_path' | 'credential_pattern' | 'live_secret_literal';
  detail: string;
}

export interface TripwireReport {
  clean: boolean;
  findings: TripwireFinding[];
}

const SENSITIVE_FILE_BASENAME_RE =
  /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|id_rsa(?:\..+)?|id_ed25519(?:\..+)?|credentials(?:\..+)?|secrets(?:\..+)?)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const ENV_EXAMPLE_RE = /\.(?:example|sample|template)$/i;

/**
 * Redact credentials while preserving URLs on plugin-approved signed media hosts (if any).
 */
export function redactCredentialsPreserveSignedMedia(
  text: string,
  securityPolicy?: PluginSecurityPolicy,
): string {
  if (!text) return text;
  if (!securityPolicy?.preserveSignedMediaHost) {
    return redactCredentials(text);
  }

  const placeholders = new Map<string, string>();
  let index = 0;
  const masked = text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      if (securityPolicy.preserveSignedMediaHost?.(parsed.hostname.toLowerCase())) {
        const token = `__NAVMARK_MEDIA_URL_${index++}__`;
        placeholders.set(token, rawUrl);
        return token;
      }
    } catch {
      // fall through to standard redaction
    }
    return rawUrl;
  });

  let redacted = redactCredentials(masked);
  for (const [token, original] of placeholders) {
    redacted = redacted.split(token).join(original);
  }
  return redacted;
}

const SECRET_ENV_KEY_RE = /(?:TOKEN|SECRET|API_KEY|PASSWORD|PRIVATE_KEY|ACCESS_KEY)$/i;

export function collectLiveSecretProbes(
  securityPolicy?: PluginSecurityPolicy,
  options: { userHome?: string; env?: Record<string, string | undefined> } = {},
): SecretLiteralProbe[] {
  const userHome = options.userHome ?? homedir();
  const navmarkHome = installationHome(userHome);
  const env = options.env ?? process.env;
  const probes: SecretLiteralProbe[] = [];
  const seen = new Set<string>();

  const pushProbe = (label: string, rawVal: string | undefined): void => {
    const val = rawVal?.trim() ?? '';
    if (val.length < 12 || seen.has(val)) return;
    seen.add(val);
    probes.push({ label, literal: val });
  };

  for (const [k, v] of Object.entries(env)) {
    if (SECRET_ENV_KEY_RE.test(k)) {
      pushProbe(`env:${k}`, v);
    }
  }

  if (existsSync(navmarkHome)) {
    try {
      for (const name of readdirSync(navmarkHome)) {
        if (!/(?:token|secret|key)/i.test(name) || name.endsWith('.json')) continue;
        const full = join(navmarkHome, name);
        const st = statSync(full);
        if (st.isFile() && st.size > 0 && st.size <= 4096) {
          pushProbe(`navmark:${name}`, readFileSync(full, 'utf8'));
        }
      }
    } catch {
      // ignore unreadable files
    }
  }

  if (securityPolicy?.collectLiveSecrets) {
    try {
      for (const p of securityPolicy.collectLiveSecrets({
        homeDir: userHome,
        navmarkHome,
        env,
      })) {
        pushProbe(p.label, p.literal);
      }
    } catch {
      // isolate plugin secret probe errors
    }
  }

  return probes;
}

function matchesSimpleGlob(relPath: string, globPattern: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const escaped = globPattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(normalized);
}

export function isSensitiveRelativePath(
  relPath: string,
  extraGlobs: readonly string[] = [],
): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const base = basename(normalized);
  if (ENV_EXAMPLE_RE.test(base)) return false;
  if (SENSITIVE_FILE_BASENAME_RE.test(base) || SENSITIVE_EXT_RE.test(base)) return true;
  for (const glob of extraGlobs) {
    if (matchesSimpleGlob(normalized, glob)) return true;
  }
  return false;
}

export function scanWorkspaceCredentialTripwire(
  workspaceDir: string,
  changedFiles: readonly string[],
  options: {
    securityPolicy?: PluginSecurityPolicy;
    extraProbes?: readonly SecretLiteralProbe[];
    maxFileBytes?: number;
  } = {},
): TripwireReport {
  const root = resolve(workspaceDir);
  const findings: TripwireFinding[] = [];
  const extraGlobs = options.securityPolicy?.extraLeakPathGlobs ?? [];
  const probes = [
    ...collectLiveSecretProbes(options.securityPolicy),
    ...(options.extraProbes ?? []),
  ];
  const maxBytes = options.maxFileBytes ?? 512 * 1024;

  for (const rel of changedFiles) {
    const cleanRel = rel.trim().replace(/\\/g, '/');
    if (!cleanRel) continue;

    if (isSensitiveRelativePath(cleanRel, extraGlobs)) {
      findings.push({
        file: cleanRel,
        kind: 'sensitive_path',
        detail: `Modified sensitive credential/key file path: ${cleanRel}`,
      });
      continue;
    }

    const fullPath = resolve(root, cleanRel);
    if (!fullPath.startsWith(root) || !existsSync(fullPath)) continue;

    let text: string;
    try {
      const st = statSync(fullPath);
      if (!st.isFile() || st.size === 0 || st.size > maxBytes) continue;
      text = readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }

    for (const marker of HARD_CREDENTIAL_MARKERS) {
      if (new RegExp(marker.rx.source, marker.rx.flags).test(text)) {
        findings.push({
          file: cleanRel,
          kind: 'credential_pattern',
          detail: `Detected ${marker.label} credential pattern`,
        });
        break;
      }
    }

    for (const probe of probes) {
      if (probe.literal.length >= 12 && text.includes(probe.literal)) {
        findings.push({
          file: cleanRel,
          kind: 'live_secret_literal',
          detail: `Detected live secret literal from ${probe.label}`,
        });
        break;
      }
    }
  }

  return {
    clean: findings.length === 0,
    findings,
  };
}

export function assertNoCredentialLeak(
  text: string,
  options: {
    db?: Db | null;
    homeDir?: string;
    env?: Record<string, string | undefined>;
    policy?: PluginSecurityPolicy;
    extraSecrets?: readonly string[];
    targetId?: string | null;
    runId?: string | null;
  } = {},
): void {
  if (!text) return;

  for (const marker of HARD_CREDENTIAL_MARKERS) {
    if (new RegExp(marker.rx.source, marker.rx.flags).test(text)) {
      if (options.db) {
        try {
          recordAutomationStep(options.db, {
            runId: options.runId,
            stage: 'guard',
            module: 'security_tripwire',
            action: 'block_credential_leak',
            targetKind: 'run_context',
            targetId: options.targetId ?? null,
            title: `Blocked outbound payload: detected ${marker.label}`,
            status: 'failed',
          });
        } catch {
          // ignore audit failure
        }
      }
      throw new ValidationError(
        `Credential Tripwire blocked outbound payload: detected ${marker.label}`,
      );
    }
  }

  const probes = collectLiveSecretProbes(options.policy, {
    userHome: options.homeDir,
    env: options.env,
  });
  for (const extra of options.extraSecrets ?? []) {
    if (extra && extra.trim().length >= 12) {
      probes.push({ label: 'extra_secret', literal: extra.trim() });
    }
  }
  for (const probe of probes) {
    if (probe.literal.length >= 12 && text.includes(probe.literal)) {
      if (options.db) {
        try {
          recordAutomationStep(options.db, {
            runId: options.runId,
            stage: 'guard',
            module: 'security_tripwire',
            action: 'block_live_secret_leak',
            targetKind: 'run_context',
            targetId: options.targetId ?? null,
            title: `Blocked outbound payload: detected live secret (${probe.label})`,
            status: 'failed',
          });
        } catch {
          // ignore audit failure
        }
      }
      throw new ValidationError(
        `Credential Tripwire blocked outbound payload: detected live secret (${probe.label})`,
      );
    }
  }
}
