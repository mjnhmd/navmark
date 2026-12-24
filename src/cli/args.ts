/**
 * Lightweight zero-dependency CLI argument parser (`src/cli/args.ts`).
 */

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean | string[]>;
}

/**
 * Flags that never take a separate space-delimited argument token.
 * Prevents `navmark --json item list` or `navmark handoff --html` from swallowing
 * the next positional argument into the boolean flag.
 */
const BOOLEAN_FLAGS = new Set([
  'active',
  'adopt',
  'adopt-probed',
  'all',
  'allow-overwrite',
  'api-key-stdin',
  'apply',
  'check-only',
  'check-stale-push',
  'clean-legacy-agent-blocks',
  'clear-key',
  'cleanup',
  'connect',
  'disconnect',
  'doctor',
  'dry-run',
  'fast',
  'fix',
  'force',
  'git',
  'help',
  'html',
  'include-open',
  'include-reviews',
  'include-stale',
  'json',
  'judges',
  'only-detected',
  'open',
  'probe',
  'probe-local',
  'refresh',
  'register',
  'repair',
  'serve',
  'strict',
  'tail',
  'test',
  'unblock',
  'uninstall',
  'version',
  'with-instructions',
]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean | string[]>();

  const pushFlag = (key: string, val: string | boolean) => {
    const existing = flags.get(key);
    if (existing === undefined) {
      flags.set(key, val);
    } else if (typeof val === 'string') {
      if (Array.isArray(existing)) {
        existing.push(val);
      } else if (typeof existing === 'string') {
        flags.set(key, [existing, val]);
      } else {
        flags.set(key, val);
      }
    } else {
      flags.set(key, val);
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 2) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        pushFlag(key, val);
        continue;
      }
      const key = arg.slice(2);
      if (key.startsWith('no-') && key.length > 3) {
        pushFlag(key, true);
        pushFlag(key.slice(3), false);
        continue;
      }
      if (BOOLEAN_FLAGS.has(key)) {
        pushFlag(key, true);
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        pushFlag(key, next);
        i += 1;
      } else {
        pushFlag(key, true);
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length === 2) {
      const shortKey = arg.slice(1);
      const mapped =
        shortKey === 'p'
          ? 'project'
          : shortKey === 'q'
            ? 'q'
            : shortKey === 'h'
              ? 'help'
              : shortKey === 'v'
                ? 'version'
                : shortKey;
      const next = argv[i + 1];
      if (
        mapped !== 'help' &&
        mapped !== 'version' &&
        next !== undefined &&
        !next.startsWith('-')
      ) {
        pushFlag(mapped, next);
        i += 1;
      } else {
        pushFlag(mapped, true);
      }
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

export function hasFlag(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.get(name) === true;
}

export function flagIsFalse(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.get(name) === false || parsed.flags.get(`no-${name}`) === true;
}

export function getStringFlag(parsed: ParsedArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = parsed.flags.get(name);
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && v.length > 0) return v[v.length - 1];
  }
  return undefined;
}

export function getListFlag(parsed: ParsedArgs, ...names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const v = parsed.flags.get(name);
    if (typeof v === 'string') {
      out.push(
        ...v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (Array.isArray(v)) {
      for (const item of v) {
        out.push(
          ...item
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
      }
    }
  }
  return out;
}

export function getNumberFlag(parsed: ParsedArgs, name: string, fallback?: number): number | undefined {
  const raw = getStringFlag(parsed, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`--${name} requires a valid numeric value (got '${raw}')`);
  }
  return n;
}
