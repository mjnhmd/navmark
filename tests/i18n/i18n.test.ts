import { describe, expect, it } from 'vitest';

import {
  createTranslator,
  en,
  getDictionary,
  negotiateLocale,
  normalizeLocale,
  resolveLocalizedText,
  SUPPORTED_LOCALES,
  translate,
  zhCN,
  type TranslationKey,
} from '../../src/shared/i18n/index.js';

describe('src/shared/i18n bilingual dictionary & negotiation', () => {
  it('maintains 100% key parity and non-empty translations between en and zh-CN', () => {
    expect(SUPPORTED_LOCALES).toEqual(['en', 'zh-CN']);

    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zhCN).sort();

    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(250);

    for (const key of enKeys as TranslationKey[]) {
      expect(typeof en[key]).toBe('string');
      expect(en[key].trim().length, `en.${key} should not be empty`).toBeGreaterThan(0);
      expect(typeof zhCN[key]).toBe('string');
      expect(zhCN[key].trim().length, `zhCN.${key} should not be empty`).toBeGreaterThan(0);
    }
  });

  it('normalizes and negotiates locales with priority savedLocale > configLocale > detectedLocale > en', () => {
    expect(normalizeLocale('zh')).toBe('zh-CN');
    expect(normalizeLocale('zh-Hans-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh_TW')).toBe('zh-CN');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('fr-FR')).toBe('en');
    expect(normalizeLocale(undefined)).toBe('en');

    expect(
      negotiateLocale({
        savedLocale: 'zh-CN',
        configLocale: 'en',
        detectedLocale: 'en-US',
      }),
    ).toBe('zh-CN');

    expect(
      negotiateLocale({
        savedLocale: '',
        configLocale: 'zh',
        detectedLocale: 'en-GB',
      }),
    ).toBe('zh-CN');

    expect(
      negotiateLocale({
        savedLocale: null,
        configLocale: null,
        detectedLocale: 'zh-Hans',
      }),
    ).toBe('zh-CN');

    expect(negotiateLocale({})).toBe('en');
  });

  it('interpolates placeholders and preserves missing tokens safely', () => {
    const tEn = createTranslator('en');
    const tZh = createTranslator('zh-CN');

    expect(tEn('drawer.openDesktopApp', { runtime: 'Claude Code' })).toBe(
      '↗ Open in Claude Code',
    );
    expect(tZh('drawer.openDesktopApp', { runtime: 'Claude Code' })).toBe(
      '↗ 切到 Claude Code',
    );

    expect(translate('en', 'drawer.viewDiffFiles', { count: 4 })).toBe(
      'View Diff (4 files)',
    );
    expect(translate('zh-CN', 'drawer.viewDiffFiles', { count: 4 })).toBe(
      '查看代码改动（4 个文件）',
    );

    expect(translate('en', 'drawer.viewDiffFiles', {})).toBe('View Diff ({count} files)');
    expect(getDictionary('zh-CN')['nav.pipeline']).toBe(zhCN['nav.pipeline']);
  });

  it('resolves LocalizedText strings and bilingual objects across locales', () => {
    expect(resolveLocalizedText('GitHub Issues', 'en')).toBe('GitHub Issues');
    expect(resolveLocalizedText('GitHub Issues', 'zh-CN')).toBe('GitHub Issues');

    const localized = { en: 'Host Attested', 'zh-CN': '宿主执行证明' } as const;
    expect(resolveLocalizedText(localized, 'en')).toBe('Host Attested');
    expect(resolveLocalizedText(localized, 'zh-CN')).toBe('宿主执行证明');
  });
});
