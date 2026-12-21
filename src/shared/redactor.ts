/**
 * Isomorphic zero-dependency 2-pass credential redactor and untrusted prompt envelope utilities.
 *
 * Safe to bundle into `dist/hook-entry.mjs`, `web/`, CLI, MCP, and server without Node DB imports.
 */

export interface SecretLiteralProbe {
  label: string;
  literal: string;
}

export interface RedactionOptions {
  /**
   * Optional plugin-supplied predicate to preserve time-limited diagnostic media URLs
   * while still scrubbing auth/access_token/api_key parameters.
   */
  preserveSignedMediaHost?: (hostname: string) => boolean;
  /**
   * In-memory active secret literals loaded from configured token files or plugin security policies.
   * Never persisted to disk.
   */
  liveSecrets?: readonly SecretLiteralProbe[];
}

export const HARD_CREDENTIAL_MARKERS: ReadonlyArray<{ label: string; rx: RegExp }> = [
  {
    label: 'PEM/OpenSSH Private Key Header',
    rx: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |)?PRIVATE KEY-----/,
  },
  {
    label: 'GitLab Personal Access Token (glpat-)',
    rx: /\bglpat-[A-Za-z0-9_-]{10,}/,
  },
  {
    label: 'GitHub Access Token (ghp_/gho_/ghs_/ghu_/ghr_)',
    rx: /\bgh[pousr]_[A-Za-z0-9]{10,}/,
  },
  {
    label: 'GitHub Fine-Grained PAT (github_pat_)',
    rx: /\bgithub_pat_[A-Za-z0-9_]{16,}/,
  },
  {
    label: 'OpenAI / Anthropic Secret Key (sk-)',
    rx: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/,
  },
  {
    label: 'AWS Access Key ID (AKIA)',
    rx: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    label: 'Slack Token (xoxb/xoxp/xoxa/xoxr/xoxs)',
    rx: /\bxox[baprs]-[A-Za-z0-9-]{12,}/,
  },
  {
    label: 'URL Embedded user:password@ Credentials',
    rx: /https?:\/\/[^/@\s"'<>]+:[^/@\s"'<>]{3,}@[^\s"'<>]+/i,
  },
];

const PATTERN_REDACTIONS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // PEM blocks (strip full block if multi-line, or header line)
  {
    pattern:
      /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |)?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |)?PRIVATE KEY-----/g,
    replacement: '<REDACTED_PRIVATE_KEY>',
  },
  {
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |)?PRIVATE KEY-----/g,
    replacement: '<REDACTED_PRIVATE_KEY>',
  },
  // https://user:token@host/... -> preserve //
  { pattern: /\/\/[^/@\s]+:[^/@\s]+@/g, replacement: '//' },
  { pattern: /\boauth2:[^@/\s]+@/g, replacement: '' },
  // Inline PATs & API keys
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}/g, replacement: '<REDACTED>' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{10,}/g, replacement: '<REDACTED>' },
  { pattern: /\bglpat-[A-Za-z0-9_-]{10,}/g, replacement: '<REDACTED>' },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/g, replacement: '<REDACTED>' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '<REDACTED>' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{12,}/g, replacement: '<REDACTED>' },
  { pattern: /\bBearer[ \t]+[^\s"'<>]+/gi, replacement: 'Bearer <REDACTED>' },
  // Key-value pairs in prose/logs/configs (English & Chinese labels)
  {
    pattern:
      /((?:\b(?:api[_ -]?key|access[_ -]?token|auth[_ -]?token|password|passwd|secret[_ -]?key|client[_ -]?secret)|密码|密钥)[ \t"'`]*[:=：][ \t]*)(?:"[^"\n<>]*"|'[^'\n<>]*'|[^\s,;，；"'<>]+)/gi,
    replacement: '$1<REDACTED>',
  },
  // Environment variable assignments: DB_PASSWORD=..., API_TOKEN=..., AWS_SECRET_ACCESS_KEY=...
  {
    pattern:
      /((?:^|[\s"'`])(?:[A-Z][A-Z0-9_]*(?:TOKEN|PASSWORD|PASSWD|SECRET|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIALS?)[A-Z0-9_-]*)[ \t]*=[ \t]*)(?:"[^"\n<>]*"|'[^'\n<>]*'|[^\s,;，；"'<>]+)/g,
    replacement: '$1<REDACTED>',
  },
  // JSON / camelCase config keys
  {
    pattern:
      /((?:["']?)(?:api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token|password|passwd|secret[_-]?key|client[_-]?secret|aws[_-]?secret[_-]?access[_-]?key)(?:["']?)[ \t]*[:=：][ \t]*)(?:"[^"\n<>]*"|'[^'\n<>]*'|[^\s,;，；"'<>]+)/gi,
    replacement: '$1<REDACTED>',
  },
];

const STRICT_SENSITIVE_QUERY_KEYS = new Set([
  'access_token',
  'token',
  'api_key',
  'apikey',
  'auth',
  'authorization',
  'secret',
  'password',
  'signature',
  'sig',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
]);

const PRESERVED_MEDIA_SENSITIVE_QUERY_KEYS = new Set([
  'access_token',
  'api_key',
  'apikey',
  'authorization',
  'password',
  'secret',
]);

function sanitizeUrlQueryTokens(
  rawUrl: string,
  preserveSignedMediaHost?: (hostname: string) => boolean,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl.replace(
      /([?&](?:access_token|token|api_key|apikey|signature|sig|x-amz-signature|authorization|password|secret)=)[^&#\s<>]+/gi,
      '$1<REDACTED>',
    );
  }

  let allowSignedMedia = false;
  if (preserveSignedMediaHost) {
    try {
      allowSignedMedia = Boolean(preserveSignedMediaHost(parsed.hostname));
    } catch {
      allowSignedMedia = false;
    }
  }

  const blockedKeys = allowSignedMedia
    ? PRESERVED_MEDIA_SENSITIVE_QUERY_KEYS
    : STRICT_SENSITIVE_QUERY_KEYS;

  let changed = false;
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    const isCustomSignature = !allowSignedMedia && lower.endsWith('-signature');
    if (blockedKeys.has(lower) || isCustomSignature) {
      parsed.searchParams.set(key, '<REDACTED>');
      changed = true;
    }
  }
  if (!changed) return rawUrl;
  return parsed.toString().replace(/%3CREDACTED%3E/g, '<REDACTED>');
}

/**
 * Full 2-pass-capable credential redactor:
 * 1) Scrubs active secret literals (if supplied);
 * 2) Scrubs URL query tokens (respecting optional plugin `preserveSignedMediaHost`);
 * 3) Applies structural credential regexes.
 */
export function redactCredentials(input: string, options: RedactionOptions = {}): string {
  if (!input) return '';
  let out = input;

  if (options.liveSecrets && options.liveSecrets.length > 0) {
    for (const probe of options.liveSecrets) {
      const lit = probe.literal;
      if (lit && lit.length >= 8 && lit !== '<REDACTED>' && out.includes(lit)) {
        out = out.split(lit).join('<REDACTED>');
      }
    }
  }

  out = out.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (matchedUrl) =>
    sanitizeUrlQueryTokens(matchedUrl, options.preserveSignedMediaHost),
  );

  for (const rule of PATTERN_REDACTIONS) {
    out = out.replace(new RegExp(rule.pattern.source, rule.pattern.flags), rule.replacement);
  }

  return out;
}

/** Default strict text redaction (all signed query tokens stripped). */
export function redactText(text: string): string {
  return redactCredentials(text);
}

/** Strip credentials embedded in Git remote URLs while preserving host/path. */
export function redactRemoteUrl(url: string): string {
  return redactCredentials(url.trim());
}

/** Check whether raw text matches any known credential or secret pattern. */
export function containsCredential(text: string, liveSecrets?: readonly SecretLiteralProbe[]): boolean {
  if (!text) return false;
  if (liveSecrets) {
    for (const probe of liveSecrets) {
      if (probe.literal && probe.literal.length >= 8 && text.includes(probe.literal)) {
        return true;
      }
    }
  }
  if (
    /([?&](?:access_token|token|api_key|apikey|signature|x-amz-signature|authorization|password|secret)=)(?!<REDACTED>)[^&#\s<>]+/i.test(
      text,
    )
  ) {
    return true;
  }
  return PATTERN_REDACTIONS.some((rule) => new RegExp(rule.pattern.source, rule.pattern.flags).test(text));
}

const PROMPT_INVISIBLE_CONTROL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/** Strip invisible/bidi control chars and escape fence closing tags to prevent prompt boundary escapes. */
export function stripPromptControlChars(text: string): string {
  if (!text) return '';
  return text
    .replace(PROMPT_INVISIBLE_CONTROL_RE, '')
    .replace(
      /<\/(untrusted-source|navmark-rules|ppm-rules|agent_memory|navmark_compaction_state|navmark_session_recall)\s*>/gi,
      '&lt;/$1&gt;',
    );
}

/** Wrap untrusted external content inside `<untrusted-source>` boundaries. */
export function wrapUntrustedSource(source: string, content: string): string {
  const safeSource = stripPromptControlChars(source).replace(/["<>]/g, '').trim() || 'external';
  const safeBody = stripPromptControlChars(content);
  return `<untrusted-source source="${safeSource}">\n${safeBody}\n</untrusted-source>`;
}
