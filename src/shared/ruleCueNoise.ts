/**
 * Zero-SQLite shared rule cue anti-noise primitives.
 *
 * Consumed by both the `<50ms` standalone lifecycle hook bundle (`src/hooks/hookEntry.ts`)
 * and server-side rule storage/attribution (`src/domain/rules.ts`, `src/domain/ruleAttribution.ts`)
 * so both surfaces enforce the exact same stopwords and glob hygiene rules.
 */

export const GENERIC_RULE_STOPWORDS = new Set([
  'fix', 'bug', 'error', 'errors', 'issue', 'issues', 'update', 'check', 'test', 'tests',
  'state', 'status', 'data', 'page', 'code', 'config', 'file', 'files', 'build', 'run',
  'init', 'load', 'open', 'close', 'start', 'stop', 'call', 'make', 'need', 'must',
  '修复', '问题', '异常', '错误', '失败', '优化', '处理', '支持', '页面', '状态', '数据',
  '配置', '代码', '测试', '逻辑', '版本', '接口', '日志', '方法', '功能', '模块', '链路',
  '排查', '确认', '修改', '新增', '删除', '避免', '禁止', '必须', '需要', '导致',
]);

const NOISE_GLOB_EXACT_NAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'podfile.lock',
  'pubspec.lock',
  'gradle.lockfile',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
]);

const GENERIC_BARE_FILENAMES = new Set([
  'index.ts',
  'index.tsx',
  'index.js',
  'index.jsx',
  'main.ts',
  'main.js',
  'main.dart',
  'main.kt',
  'app.tsx',
  'app.ts',
  'readme.md',
  'changelog.md',
  'package.json',
  'tsconfig.json',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'pubspec.yaml',
  'podfile',
  'cmakelists.txt',
]);

const NOISE_GLOB_DIR_RE =
  /(?:^|\/)(?:\.git|\.gradle|\.idea|\.vscode|\.dart_tool|node_modules|dist|build|target|out|\.next|__pycache__|pods|deriveddata)(?:\/|$)/i;

const NOISE_GLOB_EXT_RE =
  /\.(?:lock|swp|swo|tmp|bak|orig|pyc|class|o|so|dylib|a|apk|ipa|zip|tar|gz|png|jpg|jpeg|gif|webp|ico|pdf|mp3|mp4|wav)$/i;

/**
 * Returns true if a rule `cueGlob` token is OS/build/lockfile junk or an overly generic
 * bare filename that causes widespread false-positive rule triggers.
 */
export function isNoiseCueGlob(raw: string): boolean {
  const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\*+/g, '').trim();
  if (norm.length < 3) return true;
  const lower = norm.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  if (!base || base.startsWith('~$')) return true;
  if (NOISE_GLOB_EXACT_NAMES.has(base)) return true;
  if (NOISE_GLOB_DIR_RE.test(lower)) return true;
  if (NOISE_GLOB_EXT_RE.test(base)) return true;
  // Reject generic bare filenames unless anchored with a parent directory segment
  if (!lower.includes('/') && GENERIC_BARE_FILENAMES.has(base)) return true;
  return false;
}

export function sanitizeCueGlobs(
  rawGlobs: readonly string[] | null | undefined,
  max = 16,
): string[] {
  if (!rawGlobs || rawGlobs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawGlobs) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || isNoiseCueGlob(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}
