export const LANGUAGE_OPTIONS = [
  { name: '简体中文', code: 'zh-CN' },
  { name: '繁體中文', code: 'zh-TW' },
  { name: 'English', code: 'en' },
  { name: '日本語', code: 'ja' },
  { name: '한국어', code: 'ko' },
  { name: 'Français', code: 'fr' },
  { name: 'Deutsch', code: 'de' },
  { name: 'Español', code: 'es' },
  { name: 'Português', code: 'pt' },
  { name: 'Русский', code: 'ru' },
  { name: 'Italiano', code: 'it' },
  { name: 'العربية', code: 'ar', rtl: true }
];

export const LANGUAGES = LANGUAGE_OPTIONS.map(item => item.name);
export const LANGUAGE_SET = new Set(LANGUAGES);
export const LANG_CODES = Object.fromEntries(LANGUAGE_OPTIONS.map(item => [item.name, item.code]));
export const RTL_LANGUAGES = new Set(LANGUAGE_OPTIONS.filter(item => item.rtl).map(item => item.name));
