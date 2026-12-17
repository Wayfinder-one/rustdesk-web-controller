import { LANG_NAMES, LANG_TABLES } from './langs';

function normalizeCode(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/_/g, '-');
}

/**
 * Language choices shown in the settings dialog, matching
 * `src/ui_interface.rs::get_langs()` (sorted by code, `Name (code)`).
 */
export function availableLanguages(): Array<[string, string]> {
  return LANG_NAMES.map(([code, name]) => [code, `${name} (${code})`] as [string, string]).sort(
    (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  );
}

function languageFromLocale(locale: string): string {
  if (locale.startsWith('zh')) {
    const traditional =
      locale.includes('tw') ||
      (!locale.includes('hans') && ['hk', 'mo', 'hant'].some((part) => locale.includes(part)));
    return traditional ? 'zh-tw' : 'zh-cn';
  }
  if (locale.startsWith('pt')) {
    return locale === 'pt' || locale.startsWith('pt-br') ? 'pt-br' : 'pt-pt';
  }
  if (!locale) return 'en';
  const first = locale.split('-')[0];
  const aliases: Record<string, string> = {
    kk: 'kz',
    ka: 'ge',
    iw: 'he',
    in: 'id',
    no: 'nb',
    nn: 'nb',
    br: 'pt-br',
    pt: 'pt-br',
    cn: 'zh-cn',
    tw: 'zh-tw',
  };
  return aliases[first] || first;
}

export function resolveLanguage(saved: string | undefined, locale: string | undefined): string {
  const selected = normalizeCode(saved);
  if (selected && selected !== 'default') {
    const aliases: Record<string, string> = {
      cn: 'zh-cn',
      tw: 'zh-tw',
      br: 'pt-br',
      pt: 'pt-br',
    };
    const lang = aliases[selected] || selected;
    if (LANG_TABLES[lang]) return lang;
  }
  const fromLocale = languageFromLocale(normalizeCode(locale));
  return LANG_TABLES[fromLocale] ? fromLocale : 'en';
}

function splitPlaceholder(text: string): { name: string; value?: string } {
  const match = /\{([^{}]*)\}/.exec(text);
  if (!match) return { name: text };
  return {
    name: text.slice(0, match.index) + '{}' + text.slice(match.index + match[0].length),
    value: match[1],
  };
}

/**
 * Mirrors Rust `lang::translate_locale`: the saved `lang` option wins, then
 * the browser locale; untranslated entries fall back to English overrides and
 * finally to the key itself.
 */
export function translateText(
  text: string,
  savedLang: string | undefined,
  locale: string | undefined
): string {
  if (!text) return text;
  const lang = resolveLanguage(savedLang, locale);
  const { name, value } = splitPlaceholder(text);
  let translated = LANG_TABLES[lang]?.[name];
  if (!translated && lang !== 'en') translated = LANG_TABLES.en?.[name];
  if (!translated) translated = name;
  return value === undefined ? translated : translated.split('{}').join(value);
}
