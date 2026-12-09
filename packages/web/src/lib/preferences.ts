import { detectBrowserLocale, type LocaleSetting } from './i18n';

export type VoiceMode = 'preview' | 'direct';
export type VoiceLang = 'zh-CN' | 'en-US';
export type GroupMode = 'project' | 'recent';
export type SessionLimit = 50 | 150 | 300;
export type FontScale = 'compact' | 'normal' | 'large';
export type ThemeMode = 'system' | 'dark' | 'light';

export interface UserPreferences {
  locale: LocaleSetting;
  theme: ThemeMode;
  voiceMode: VoiceMode;
  voiceCommandRouting: boolean;
  voiceLang: VoiceLang;
  groupMode: GroupMode;
  sessionLimit: SessionLimit;
  fontScale: FontScale;
  autoExpandSteps: boolean;
}

const PREFS_KEY = 'deskpilot.prefs.v1';

export const DEFAULT_PREFERENCES: UserPreferences = {
  locale: 'auto',
  theme: 'system',
  voiceMode: 'preview',
  voiceCommandRouting: true,
  voiceLang: detectBrowserLocale() === 'zh' ? 'zh-CN' : 'en-US',
  groupMode: 'project',
  sessionLimit: 150,
  fontScale: 'normal',
  autoExpandSteps: false,
};

export function loadPreferences(): UserPreferences {
  // Migrate legacy scattered localStorage keys seamlessly
  const legacyVoiceMode = localStorage.getItem('deskpilot.voiceMode') as VoiceMode | null;
  const legacyVoiceCmd = localStorage.getItem('deskpilot.voiceCmd');
  const legacyGroupMode = localStorage.getItem('deskpilot.groupMode') as GroupMode | null;

  const base: UserPreferences = {
    ...DEFAULT_PREFERENCES,
    ...(legacyVoiceMode === 'preview' || legacyVoiceMode === 'direct'
      ? { voiceMode: legacyVoiceMode }
      : {}),
    ...(legacyVoiceCmd !== null ? { voiceCommandRouting: legacyVoiceCmd !== 'false' } : {}),
    ...(legacyGroupMode === 'project' || legacyGroupMode === 'recent'
      ? { groupMode: legacyGroupMode }
      : {}),
  };

  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return {
      ...base,
      ...parsed,
    };
  } catch {
    return base;
  }
}

export function savePreferences(prefs: UserPreferences): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}
