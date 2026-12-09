import React, { createContext, useContext, useEffect, useMemo } from 'react';

export type UiLocale = 'en' | 'zh';
export type LocaleSetting = 'auto' | UiLocale;

function readUrlLocaleOverride(): UiLocale | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = new URLSearchParams(window.location.search).get('lang')?.trim().toLowerCase();
    if (raw === 'en' || raw?.startsWith('en-')) return 'en';
    if (raw === 'zh' || raw?.startsWith('zh-')) return 'zh';
  } catch {
    // ignore
  }
  return null;
}

const initialUrlLocaleOverride: UiLocale | null = readUrlLocaleOverride();

export function detectBrowserLocale(): UiLocale {
  if (typeof navigator === 'undefined') return 'en';
  const candidates: string[] = [];
  if (Array.isArray(navigator.languages)) {
    candidates.push(...navigator.languages);
  }
  if (navigator.language) {
    candidates.push(navigator.language);
  }
  for (const tag of candidates) {
    const lower = (tag || '').toLowerCase();
    if (!lower) continue;
    if (lower.startsWith('zh')) return 'zh';
    return 'en';
  }
  return 'en';
}

export function resolveUiLocale(setting: LocaleSetting, ignoreUrlOverride = false): UiLocale {
  if (!ignoreUrlOverride && setting === 'auto' && initialUrlLocaleOverride) {
    return initialUrlLocaleOverride;
  }
  if (setting === 'en' || setting === 'zh') return setting;
  return detectBrowserLocale();
}

let activeLocale: UiLocale = resolveUiLocale('auto');

export function getActiveLocale(): UiLocale {
  return activeLocale;
}

export function setActiveLocale(locale: UiLocale): void {
  activeLocale = locale;
}

export function tr(en: string, zh: string, locale: UiLocale = activeLocale): string {
  return locale === 'zh' ? zh : en;
}

export interface I18nContextValue {
  lang: UiLocale;
  localeSetting: LocaleSetting;
  setLocaleSetting: (next: LocaleSetting) => void;
  t: (en: string, zh: string) => string;
}

const I18nContext = createContext<I18nContextValue>({
  lang: activeLocale,
  localeSetting: 'auto',
  setLocaleSetting: () => {},
  t: (en, zh) => (activeLocale === 'zh' ? zh : en),
});

export const LocaleProvider: React.FC<{
  localeSetting: LocaleSetting;
  onChangeLocaleSetting: (next: LocaleSetting) => void;
  children: React.ReactNode;
}> = ({ localeSetting, onChangeLocaleSetting, children }) => {
  const lang = resolveUiLocale(localeSetting);
  setActiveLocale(lang);

  useEffect(() => {
    setActiveLocale(lang);
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.title =
      lang === 'zh'
        ? 'DeskPilot · 掌上操控桌面 AI Agent'
        : 'DeskPilot · Mobile Control for AI Coding Agents';
  }, [lang]);

  const value = useMemo<I18nContextValue>(
    () => ({
      lang,
      localeSetting,
      setLocaleSetting: onChangeLocaleSetting,
      t: (en: string, zh: string) => (lang === 'zh' ? zh : en),
    }),
    [lang, localeSetting, onChangeLocaleSetting],
  );

  return React.createElement(I18nContext.Provider, { value }, children);
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
