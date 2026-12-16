import { expect, it } from 'effect-rstest';

import {
  boundedLexicalEditDistance,
  lexicalCodePoints,
  normalizeLexicalText,
  tokenizeLexicalText,
} from '../../src/search/lexical/text.ts';

it('folds Czech diacritics, compatibility forms and Unicode case context like the search index', () => {
  expect(normalizeLexicalText('DĚTSKÝ ŽIDLE')).toBe('detsky zidle');
  expect(normalizeLexicalText('DĚTSKÝ\u0301')).toBe('detsky');
  expect(normalizeLexicalText('naïve café')).toBe('naive cafe');
  expect(normalizeLexicalText('ﬃ')).toBe('ffi');
  expect(normalizeLexicalText('Ｆｕｌｌｗｉｄｔｈ')).toBe('fullwidth');
  expect(normalizeLexicalText('KVX2025-0001')).toBe('kvx2025-0001');
  expect(normalizeLexicalText('가')).toBe('가');
  expect(normalizeLexicalText('ΑΣ')).toBe('ας');
  expect(normalizeLexicalText('İ')).toBe('i');
});

it('keeps malformed code units and ASCII identity in folded text', () => {
  expect(normalizeLexicalText('detsky zidle')).toBe('detsky zidle');
  expect(normalizeLexicalText('CHAIR')).toBe('chair');
  expect(normalizeLexicalText('')).toBe('');
  expect(normalizeLexicalText('A\uD800B')).toBe('a\uD800b');
});

it('tokenizes Czech words, mixed alphanumerics and prefixed codes with UTF-16 spans', () => {
  expect(tokenizeLexicalText('  Židle\tSTŮL  ')).toEqual([
    { end: 7, expandable: true, normalized: 'zidle', start: 2, surface: 'Židle' },
    { end: 12, expandable: true, normalized: 'stul', start: 8, surface: 'STŮL' },
  ]);
  expect(tokenizeLexicalText('Objednávka KVX2025-0001')).toEqual([
    { end: 10, expandable: true, normalized: 'objednavka', start: 0, surface: 'Objednávka' },
    { end: 23, expandable: false, normalized: 'kvx2025-0001', start: 11, surface: 'KVX2025-0001' },
  ]);
  expect(tokenizeLexicalText('KVX20 DĚTS KVX-20')).toEqual([
    { end: 5, expandable: false, normalized: 'kvx20', start: 0, surface: 'KVX20' },
    { end: 10, expandable: true, normalized: 'dets', start: 6, surface: 'DĚTS' },
    { end: 17, expandable: false, normalized: 'kvx-20', start: 11, surface: 'KVX-20' },
  ]);
});

it('keeps connectors and URL-like starts atomic, in either case', () => {
  expect(tokenizeLexicalText('a-b_c@d.e/f:g')).toEqual([
    { end: 13, expandable: false, normalized: 'a-b_c@d.e/f:g', start: 0, surface: 'a-b_c@d.e/f:g' },
  ]);
  expect(tokenizeLexicalText('Faktura WWW.Example.cz')).toEqual([
    { end: 7, expandable: true, normalized: 'faktura', start: 0, surface: 'Faktura' },
    { end: 22, expandable: false, normalized: 'www.example.cz', start: 8, surface: 'WWW.Example.cz' },
  ]);
  expect(tokenizeLexicalText('xhttp://a')).toEqual([
    { end: 9, expandable: false, normalized: 'xhttp://a', start: 0, surface: 'xhttp://a' },
  ]);
  expect(tokenizeLexicalText('foo,www.bar')).toEqual([
    { end: 3, expandable: true, normalized: 'foo', start: 0, surface: 'foo' },
    { end: 11, expandable: false, normalized: 'www.bar', start: 4, surface: 'www.bar' },
  ]);
});

it('drops mark-only tokens, splits lone surrogates and tokenizes long input without changing spans', () => {
  expect(tokenizeLexicalText('\u0301')).toEqual([]);
  expect(tokenizeLexicalText('a\uD800b')).toEqual([
    { end: 1, expandable: true, normalized: 'a', start: 0, surface: 'a' },
    { end: 3, expandable: true, normalized: 'b', start: 2, surface: 'b' },
  ]);
  const long = tokenizeLexicalText('A'.repeat(300));
  expect(long).toHaveLength(1);
  expect(long[0]).toMatchObject({ end: 300, expandable: true, normalized: 'a'.repeat(300), start: 0 });
});

it('splits code points by scalar, not by UTF-16 unit, for the typo distance', () => {
  expect(lexicalCodePoints('a😀e\u0301\uD800')).toEqual(['a', '😀', 'e', '\u0301', '\uD800']);
  expect(lexicalCodePoints('')).toEqual([]);
  expect(boundedLexicalEditDistance('phnoe', 'phone', 1)).toBe(1);
});
