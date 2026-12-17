import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';

import {
  negotiateLocale,
  normalizeLocale,
  translate,
  type TranslationKey,
  type TranslationVars,
} from '../../src/shared/i18n/index';
import {
  resolveLocalizedText,
  type LocaleCode,
  type LocalizedText,
} from '../../src/shared/types';

export type { LocaleCode, LocalizedText, TranslationKey };

export const LOCALE_STORAGE_KEY = 'navmark-locale';

let currentGlobalLocale: LocaleCode = 'en';

export function readInitialLocale(): LocaleCode {
  if (typeof window === 'undefined') return currentGlobalLocale;
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
  } catch {
    stored = null;
  }
  const browserLang =
    typeof navigator !== 'undefined' ? navigator.language || null : null;
  return negotiateLocale({ savedLocale: stored, detectedLocale: browserLang });
}

currentGlobalLocale = readInitialLocale();

export function getCurrentLocale(): LocaleCode {
  return currentGlobalLocale;
}

export function applyLocaleToDocument(locale: LocaleCode): void {
  currentGlobalLocale = locale;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // ignore restricted storage
    }
  }
}

export function tGlobal(key: TranslationKey, vars?: TranslationVars): string {
  return translate(currentGlobalLocale, key, vars);
}

export function pickText(enText: string, zhText: string, locale = currentGlobalLocale): string {
  return locale === 'zh-CN' ? zhText : enText;
}

export interface I18nContextValue {
  locale: LocaleCode;
  isZh: boolean;
  setLocale: (next: LocaleCode) => void;
  toggleLocale: () => void;
  t: (key: TranslationKey, vars?: TranslationVars) => string;
  tr: (enText: string, zhText: string) => string;
  pick: (enText: string, zhText: string) => string;
  resolveText: (text: LocalizedText | null | undefined) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: currentGlobalLocale,
  isZh: currentGlobalLocale === 'zh-CN',
  setLocale: (next) => applyLocaleToDocument(next),
  toggleLocale: () =>
    applyLocaleToDocument(currentGlobalLocale === 'zh-CN' ? 'en' : 'zh-CN'),
  t: (key, vars) => translate(currentGlobalLocale, key, vars),
  tr: (enText, zhText) => (currentGlobalLocale === 'zh-CN' ? zhText : enText),
  pick: (enText, zhText) => (currentGlobalLocale === 'zh-CN' ? zhText : enText),
  resolveText: (text) => (text ? resolveLocalizedText(text, currentGlobalLocale) : ''),
});

export function I18nProvider({
  children,
  initialLocale,
}: {
  children: ReactNode;
  initialLocale?: LocaleCode;
}): JSX.Element {
  const [locale, setLocaleState] = useState<LocaleCode>(
    () => initialLocale ?? readInitialLocale(),
  );

  const setLocale = useCallback((nextRaw: LocaleCode) => {
    const next = normalizeLocale(nextRaw);
    setLocaleState(next);
    applyLocaleToDocument(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => {
      const next: LocaleCode = prev === 'zh-CN' ? 'en' : 'zh-CN';
      applyLocaleToDocument(next);
      return next;
    });
  }, []);

  useEffect(() => {
    applyLocaleToDocument(locale);
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      isZh: locale === 'zh-CN',
      setLocale,
      toggleLocale,
      t: (key, vars) => translate(locale, key, vars),
      tr: (enText, zhText) => (locale === 'zh-CN' ? zhText : enText),
      pick: (enText, zhText) => (locale === 'zh-CN' ? zhText : enText),
      resolveText: (text) => (text ? resolveLocalizedText(text, locale) : ''),
    }),
    [locale, setLocale, toggleLocale],
  );

  return createElement(I18nContext.Provider, { value }, children);
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
