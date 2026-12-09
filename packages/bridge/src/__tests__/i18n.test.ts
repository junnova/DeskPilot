import { afterEach, describe, expect, it } from 'vitest';
import {
  applyBridgeLocaleOverride,
  detectSystemLocale,
  getBridgeLocale,
  resolveRequestLocale,
  setBridgeLocale,
  tr,
} from '../i18n.js';

describe('bridge i18n', () => {
  const original = getBridgeLocale();

  afterEach(() => {
    setBridgeLocale(original);
  });

  it('detects system locale from DESKPILOT_LANG and LANG env vars', () => {
    expect(detectSystemLocale({ DESKPILOT_LANG: 'en' })).toBe('en');
    expect(detectSystemLocale({ DESKPILOT_LANG: 'zh-CN' })).toBe('zh');
    expect(detectSystemLocale({ LANG: 'zh_CN.UTF-8' })).toBe('zh');
    expect(detectSystemLocale({ LANG: 'en_US.UTF-8' })).toBe('en');
    expect(detectSystemLocale({ LANG: 'ja_JP.UTF-8' })).toBe('en');
  });

  it('resolves request locale from Accept-Language header', () => {
    expect(resolveRequestLocale('zh-CN,zh;q=0.9,en;q=0.8')).toBe('zh');
    expect(resolveRequestLocale('en-US,en;q=0.9')).toBe('en');
    expect(resolveRequestLocale('fr-FR,fr;q=0.9')).toBe('en');
  });

  it('applies override and selects localized strings via tr()', () => {
    applyBridgeLocaleOverride('en');
    expect(getBridgeLocale()).toBe('en');
    expect(tr('Hello', '你好')).toBe('Hello');

    applyBridgeLocaleOverride('zh');
    expect(getBridgeLocale()).toBe('zh');
    expect(tr('Hello', '你好')).toBe('你好');
  });
});
