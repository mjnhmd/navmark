/**
 * Zero-dependency, compile-time type-safe i18n helper shared across Node CLI, Server, and Web UI.
 */

import { resolveLocalizedText, type LocaleCode, type LocalizedText } from '../types.js';
import { en, type TranslationDict, type TranslationKey } from './en.js';
import { zhCN } from './zh-CN.js';

export { en, zhCN, resolveLocalizedText };
export type { LocaleCode, LocalizedText, TranslationDict, TranslationKey };

export const SUPPORTED_LOCALES: readonly LocaleCode[] = ['en', 'zh-CN'] as const;

const DICTIONARIES: Record<LocaleCode, TranslationDict> = {
  en,
  'zh-CN': zhCN,
};

/**
 * Normalize an arbitrary locale hint (`"zh"`, `"zh-CN"`, `"zh-Hans"`, `"en-US"`, etc.)
 * into a supported NavMark `LocaleCode`. Defaults to `'en'` for non-Chinese locales.
 */
export function normalizeLocale(raw: string | null | undefined, fallback: LocaleCode = 'en'): LocaleCode {
  if (!raw) return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return fallback;
  if (trimmed === 'zh' || trimmed.startsWith('zh-') || trimmed.startsWith('zh_')) {
    return 'zh-CN';
  }
  if (trimmed === 'en' || trimmed.startsWith('en-') || trimmed.startsWith('en_')) {
    return 'en';
  }
  return fallback;
}

/**
 * Negotiate browser/runtime locale with priority:
 * 1. Explicit user preference (`savedLocale`, e.g. `localStorage('navmark-locale')`)
 * 2. Server/installation config locale (`configLocale`)
 * 3. Environment or browser `navigator.language` (`detectedLocale`)
 * 4. `'en'` default
 */
export function negotiateLocale(params: {
  savedLocale?: string | null;
  configLocale?: string | null;
  detectedLocale?: string | null;
}): LocaleCode {
  if (params.savedLocale?.trim()) {
    return normalizeLocale(params.savedLocale, 'en');
  }
  if (params.configLocale?.trim()) {
    return normalizeLocale(params.configLocale, 'en');
  }
  if (params.detectedLocale?.trim()) {
    return normalizeLocale(params.detectedLocale, 'en');
  }
  return 'en';
}

export function getDictionary(locale: LocaleCode): TranslationDict {
  return DICTIONARIES[locale] ?? en;
}

export type TranslationVars = Record<string, string | number | null | undefined>;

/**
 * Translate a `TranslationKey` with optional `{placeholder}` interpolation.
 */
export function translate(
  locale: LocaleCode,
  key: TranslationKey,
  vars?: TranslationVars,
): string {
  const dict = DICTIONARIES[locale] ?? en;
  const template = dict[key] ?? en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (full, token: string) => {
    const val = vars[token];
    return val === undefined || val === null ? full : String(val);
  });
}

export function createTranslator(locale: LocaleCode) {
  return (key: TranslationKey, vars?: Record<string, string | number | null | undefined>): string =>
    translate(locale, key, vars);
}
