export type BridgeLocale = 'en' | 'zh';

function parseLocaleTag(raw?: string | null): BridgeLocale | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (!lower || lower === 'auto') return null;
  if (lower === 'zh' || lower.startsWith('zh-') || lower.startsWith('zh_')) return 'zh';
  if (lower === 'en' || lower.startsWith('en-') || lower.startsWith('en_')) return 'en';
  return null;
}

export function detectSystemLocale(env: NodeJS.ProcessEnv = process.env): BridgeLocale {
  const explicit = parseLocaleTag(env.DESKPILOT_LANG);
  if (explicit) return explicit;

  const envLang = env.LC_ALL || env.LC_MESSAGES || env.LANG;
  if (envLang) {
    const lower = envLang.trim().toLowerCase();
    if (lower.startsWith('zh')) return 'zh';
    if (lower !== 'c' && lower !== 'posix' && lower !== 'c.utf-8' && lower !== 'c.utf8') {
      return 'en';
    }
  }

  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (intlLocale && intlLocale.toLowerCase().startsWith('zh')) {
      return 'zh';
    }
  } catch {
    // ignore
  }
  return 'en';
}

let currentLocale: BridgeLocale = detectSystemLocale();
let hasExplicitLocaleOverride = Boolean(parseLocaleTag(process.env.DESKPILOT_LANG));

export function getBridgeLocale(): BridgeLocale {
  return currentLocale;
}

export function setBridgeLocale(locale: BridgeLocale): void {
  currentLocale = locale;
}

export function applyBridgeLocaleOverride(raw?: string | null): BridgeLocale {
  const parsed = parseLocaleTag(raw);
  if (parsed) {
    currentLocale = parsed;
    hasExplicitLocaleOverride = true;
  }
  return currentLocale;
}

/**
 * Syncs locale from an authenticated mobile/web client unless the operator
 * explicitly pinned a language via `--lang` or `DESKPILOT_LANG`.
 */
export function syncClientLocale(raw?: string | null): BridgeLocale {
  if (hasExplicitLocaleOverride) return currentLocale;
  const parsed = parseLocaleTag(raw);
  if (parsed) {
    currentLocale = parsed;
  }
  return currentLocale;
}

export function resolveRequestLocale(acceptLanguage?: string | null): BridgeLocale {
  if (acceptLanguage) {
    const first = acceptLanguage.split(',')[0]?.trim().toLowerCase();
    if (first?.startsWith('zh')) return 'zh';
    if (first) return 'en';
  }
  return currentLocale;
}

export function tr(en: string, zh: string, locale: BridgeLocale = currentLocale): string {
  return locale === 'zh' ? zh : en;
}
