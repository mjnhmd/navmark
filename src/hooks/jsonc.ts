/**
 * Lightweight zero-dependency JSONC parser for agent config files
 * (`~/.gemini/settings.json`, `~/.claude/settings.json`, etc.).
 *
 * Preserves string literals while stripping `//` line comments, `/* ... *\/`
 * block comments, and trailing commas before `}` or `]`.
 */

import { existsSync, readFileSync } from 'node:fs';

import { ValidationError } from '../domain/errors.js';

export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  const withoutComments: string[] = [];
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) {
      withoutComments.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments.push(ch);
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      withoutComments.push(' ');
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      withoutComments.push(' ');
      i += 2;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === '*' && raw[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (raw[i] === '\n') withoutComments.push('\n');
        i += 1;
      }
      if (!closed) {
        throw new ValidationError('Unterminated block comment (/* ... */) in JSONC config.');
      }
      continue;
    }

    withoutComments.push(ch);
    i += 1;
  }

  // Strip trailing commas outside string literals: `,` followed only by whitespace and `}` or `]`
  const cleaned = withoutComments.join('');
  const out: string[] = [];
  inString = false;
  escaped = false;

  for (let j = 0; j < cleaned.length; j += 1) {
    const ch = cleaned[j]!;
    if (inString) {
      out.push(ch);
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out.push(ch);
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < cleaned.length && /\s/.test(cleaned[k]!)) k += 1;
      if (cleaned[k] === '}' || cleaned[k] === ']') {
        continue;
      }
    }
    out.push(ch);
  }

  return out.join('');
}

/**
 * Parse a JSON/JSONC config file strictly.
 * - Missing or empty file -> `{}`
 * - Malformed JSON/JSONC or non-object root -> throws `ValidationError` (refuses to overwrite user config!)
 */
export function readJsoncObjectStrict(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ValidationError(
        `Refusing to overwrite config at ${filePath}: root JSON value must be an object.`,
      );
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ValidationError(
      `Refusing to overwrite malformed JSON/JSONC config at ${filePath}: ${msg}`,
    );
  }
}

/**
 * Best-effort JSON/JSONC reader for read-only inspection (`inspectAgentConnectors`, `detectNativePlugin`).
 */
export function readJsoncObjectSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
