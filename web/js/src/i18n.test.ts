import { availableLanguages, resolveLanguage, translateText } from './i18n';

test('language choices match the Rust LANGS list format and sort order', () => {
  const langs = availableLanguages();
  expect(langs.length).toBeGreaterThan(40);
  expect(langs.find(([code]) => code === 'zh-cn')).toEqual(['zh-cn', '简体中文 (zh-cn)']);
  expect(langs.find(([code]) => code === 'pt-br')).toEqual([
    'pt-br',
    'Português (Brasil) (pt-br)',
  ]);
  const codes = langs.map(([code]) => code);
  expect(codes).toEqual([...codes].sort());
  expect(new Set(codes).size).toBe(codes.length);
});

test('saved language wins, then browser locale with regional fallbacks', () => {
  expect(resolveLanguage('zh-cn', 'en-US')).toBe('zh-cn');
  expect(resolveLanguage('', 'zh-CN')).toBe('zh-cn');
  expect(resolveLanguage('default', 'zh-Hant-TW')).toBe('zh-tw');
  expect(resolveLanguage('', 'zh-HK')).toBe('zh-tw');
  expect(resolveLanguage('', 'pt-BR')).toBe('pt-br');
  expect(resolveLanguage('', 'pt-PT')).toBe('pt-pt');
  expect(resolveLanguage('', 'pt')).toBe('pt-br');
  expect(resolveLanguage('', 'de-DE')).toBe('de');
  expect(resolveLanguage('', 'kk-KZ')).toBe('kz');
  expect(resolveLanguage('', 'xx-YY')).toBe('en');
  expect(resolveLanguage('not-a-language', 'fr-FR')).toBe('fr');
});

test('translations use the selected language with English and key fallbacks', () => {
  expect(translateText('Status', 'zh-cn', 'en-US')).toBe('状态');
  expect(translateText('Status', '', 'zh-CN')).toBe('状态');
  expect(translateText('empty_recent_tip', 'en', 'zh-CN')).toBe(
    'Oops, no recent sessions!\nTime to plan a new one.'
  );
  expect(translateText('empty_recent_tip', 'zh-cn', 'en-US')).toBe(
    '无最近会话，是时候开始新会话了！'
  );
  expect(translateText('Status', 'en', 'zh-CN')).toBe('Status');
  expect(translateText('Unknown translation key', 'zh-cn', 'en-US')).toBe(
    'Unknown translation key'
  );
});

test('placeholder keys follow Rust extraction and substitution', () => {
  expect(translateText('{count} sessions', 'zh-cn', 'en-US')).toBe('count 个会话');
  expect(translateText('{5} sessions', 'zh-cn', 'en-US')).toBe('5 个会话');
  expect(translateText('{} sessions', 'zh-cn', 'en-US')).toBe(' 个会话');
  expect(translateText('{5} sessions', 'en', 'en-US')).toBe('5 sessions');
});
