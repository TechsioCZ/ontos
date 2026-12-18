import { expect, it } from 'effect-rstest';

import {
  AddressProfileSchema,
  decodeVariantParameter,
  normalizeAddressRequest,
  normalizeRequestHost,
  normalizeRequestPath,
  parseRequestQuery,
  variantDeepLink,
} from '@app/storefront-foundation/address';
import { NormalizedHostSchema, NormalizedPathSchema } from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

import { checkAssignmentPath, classifyPath, homepagePath, pathOfSlug } from './support/path-meaning.ts';

const namespaces = { content: 'clanky', product: 'produkty', productCategory: 'kategorie' };
const profile = Schema.decodeUnknownSync(AddressProfileSchema)({
  application: {
    storefrontAppId: 'reference-shop',
    storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
    tenantId: '0198c000-0000-7000-8000-000000000001',
  },
  hosts: ['obchod.example.test', 'obchod-sk.example.test'],
  languages: [
    { catalogLocale: 'cs-CZ', language: 'cs', namespaces, preferredHost: 'obchod.example.test', urlSegment: 'cs' },
    { catalogLocale: 'sk-SK', language: 'sk', namespaces, preferredHost: 'obchod-sk.example.test', urlSegment: 'sk' },
  ],
  normalizerVersion: 1,
  profileVersion: 1,
  queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
  reservedPaths: ['/health', '/api'],
});
const path = (value: string) => Schema.decodeUnknownSync(NormalizedPathSchema)(value);
const normalizedPath = (raw: string) => {
  const result = normalizeRequestPath(raw);
  return result.outcome === 'NORMALIZED' ? result.path : result;
};

it('gives every spelling of one path the same normalized path', () => {
  const spellings = [
    '/cs/produkty/aku-vrtacka',
    '/CS/Produkty/Aku-Vrtacka',
    '/cs/produkty/aku-vrtacka/',
    '/cs/produkty/%61ku-vrtacka',
    '/cs/produkty/aku%2Dvrtacka',
    '/cs/produkty/AKU%2dVRTACKA/',
  ];
  for (const spelling of spellings) {
    expect(normalizedPath(spelling), spelling).toBe('/cs/produkty/aku-vrtacka');
  }
});

it('reports whether a path was spelled the one way', () => {
  expect(normalizeRequestPath('/cs/produkty/x')).toMatchObject({ outcome: 'NORMALIZED', spelledCanonically: true });
  for (const other of ['/cs/produkty/x/', '/CS/produkty/x', '/cs/produkty/%78']) {
    expect(normalizeRequestPath(other), other).toMatchObject({ outcome: 'NORMALIZED', spelledCanonically: false });
  }
  expect(normalizeRequestPath('/')).toMatchObject({ outcome: 'NORMALIZED', path: '/', spelledCanonically: true });
});

it('refuses a path it cannot read one way instead of repairing it', () => {
  const refused: readonly (readonly [string, string])[] = [
    ['cs/produkty/x', 'NOT_ABSOLUTE'],
    ['/cs//produkty/x', 'EMPTY_SEGMENT'],
    ['/cs/produkty/x//', 'EMPTY_SEGMENT'],
    ['/cs/./x', 'DOT_SEGMENT'],
    ['/cs/%2e%2E/x', 'DOT_SEGMENT'],
    ['/cs/produkty/%FF', 'INVALID_UTF8'],
    ['/cs/produkty/%C3', 'INVALID_UTF8'],
    ['/cs/produkty/%zz', 'BAD_ESCAPE'],
    ['/cs/produkty/%2', 'BAD_ESCAPE'],
    ['/cs/produkty/a%2Fb', 'FORBIDDEN_CHARACTER'],
    ['/cs/produkty/a%5Cb', 'FORBIDDEN_CHARACTER'],
    ['/cs/produkty/a%00b', 'FORBIDDEN_CHARACTER'],
    [String.raw`/cs/produkty/a\b`, 'FORBIDDEN_CHARACTER'],
    ['/cs/produkty/a b', 'FORBIDDEN_CHARACTER'],
    ['/cs/produkty/a?b', 'FORBIDDEN_CHARACTER'],
    ['/cs/produkty/a#b', 'FORBIDDEN_CHARACTER'],
    ['//', 'EMPTY_SEGMENT'],
    ['/cs/produkty/a\uD800b', 'FORBIDDEN_CHARACTER'],
    ['/cs/produkty/a\uDC00', 'FORBIDDEN_CHARACTER'],
  ];
  for (const [raw, reason] of refused) {
    expect(normalizeRequestPath(raw), raw).toEqual({ outcome: 'MALFORMED', reason });
  }
});

it('writes Unicode as NFC and escapes the way a URL does, so two spellings of one text are one path', () => {
  const composed = normalizeRequestPath('/cs/produkty/%C3%A1');
  const decomposed = normalizeRequestPath('/cs/produkty/a%CC%81');
  expect(composed).toMatchObject({ outcome: 'NORMALIZED', path: '/cs/produkty/%C3%A1' });
  expect(decomposed).toMatchObject({ outcome: 'NORMALIZED', path: '/cs/produkty/%C3%A1' });
  expect(normalizeRequestPath('/cs/produkty/á')).toMatchObject({ path: '/cs/produkty/%C3%A1' });
  expect(normalizeRequestPath('/cs/produkty/a%21')).toMatchObject({ path: '/cs/produkty/a%21' });
  expect(normalizeRequestPath('/cs/produkty/a!')).toMatchObject({ path: '/cs/produkty/a%21' });
});

it('keeps a pair of surrogates that spell one character, and refuses a lone one in a query as well', () => {
  expect(normalizeRequestPath('/cs/produkty/\uD83D\uDE00')).toMatchObject({ path: '/cs/produkty/%F0%9F%98%80' });
  expect(parseRequestQuery('a=\uD800', profile).unsupported).toEqual(['a']);
  expect(parseRequestQuery('variant=\uD800', profile).variant).toEqual({ kind: 'AMBIGUOUS' });
});

it('accepts the ports a host can have, and drops them', () => {
  for (const port of ['1', '80', '443', '8443', '65535']) {
    expect(normalizeRequestHost(`obchod.example.test:${port}`), port).toMatchObject({ host: 'obchod.example.test' });
  }
});

it('reads a host as its lower-case name without a port or a trailing dot', () => {
  for (const spelling of [
    'obchod.example.test',
    'Obchod.Example.TEST',
    'obchod.example.test.',
    'obchod.example.test:443',
  ]) {
    expect(normalizeRequestHost(spelling), spelling).toMatchObject({
      host: 'obchod.example.test',
      outcome: 'NORMALIZED',
    });
  }
  expect(normalizeRequestHost('obchod.example.test')).toMatchObject({ spelledCanonically: true });
  expect(normalizeRequestHost('Obchod.Example.test')).toMatchObject({ spelledCanonically: false });
  expect(normalizeRequestHost('obchod.example.test.')).toMatchObject({ spelledCanonically: false });
  for (const refused of [
    '',
    'user@obchod.example.test',
    'obchod.example.test/path',
    '[::1]',
    '127.0.0.1',
    'a b.test',
    '.test',
    'a..test',
    'obchod.example.test:99999',
    'obchod.example.test:65536',
    'obchod.example.test:0',
    'obchod.example.test:0443',
  ]) {
    expect(normalizeRequestHost(refused), refused).toEqual({ outcome: 'MALFORMED' });
  }
});

it('reads host, path and query of a request once, and says whether it was spelled canonically', () => {
  const request = normalizeAddressRequest(profile, {
    rawHost: 'Obchod.Example.test',
    rawPath: '/CS/produkty/x/',
    rawQuery: '?utm_source=news',
  });
  expect(request).toMatchObject({
    host: 'obchod.example.test',
    outcome: 'NORMALIZED',
    path: '/cs/produkty/x',
    spelledCanonically: false,
  });
  expect(normalizeAddressRequest(profile, { rawHost: 'bad host', rawPath: '/', rawQuery: '' })).toEqual({
    outcome: 'MALFORMED',
    reason: 'HOST',
  });
  expect(normalizeAddressRequest(profile, { rawHost: 'obchod.example.test', rawPath: '/a/%FF', rawQuery: '' })).toEqual(
    {
      outcome: 'MALFORMED',
      reason: 'INVALID_UTF8',
    },
  );
});

it('classes every query parameter as a Variant, a measurement or unsupported, and never resolves a repeat by order', () => {
  const id = '0198c000-0000-7000-8000-000000000005';
  expect(parseRequestQuery(`variant=${id}&utm_source=a&UTM_Medium=b&gclid=1&q=filter&marketId=cz`, profile)).toEqual({
    measurement: ['utm_source', 'UTM_Medium', 'gclid'],
    unsupported: ['q', 'marketId'],
    variant: { kind: 'PRESENT', value: id },
  });
  expect(parseRequestQuery('', profile).variant).toEqual({ kind: 'ABSENT' });
  for (const ambiguous of [
    `variant=${id}&variant=${id}`,
    'variant=a&variant=b',
    'variant',
    'variant=',
    'variant=%FF',
  ]) {
    expect(parseRequestQuery(ambiguous, profile).variant, ambiguous).toEqual({ kind: 'AMBIGUOUS' });
  }
  expect(parseRequestQuery('VARIANT=x', profile)).toMatchObject({
    unsupported: ['VARIANT'],
    variant: { kind: 'ABSENT' },
  });
});

it('turns a Variant parameter into an exact Variant of the application, or into none', () => {
  const id = '0198c000-0000-7000-8000-000000000005';
  const decoded = decodeVariantParameter(profile.application, { kind: 'PRESENT', value: id });
  expect(Option.isSome(decoded) && decoded.value.tenantId === profile.application.tenantId).toBe(true);
  for (const value of [id.toUpperCase(), 'V2', '', `${id} `, `${id}0`]) {
    expect(Option.isNone(decodeVariantParameter(profile.application, { kind: 'PRESENT', value })), value).toBe(true);
  }
  expect(Option.isNone(decodeVariantParameter(profile.application, { kind: 'AMBIGUOUS' }))).toBe(true);
  expect(Option.isNone(decodeVariantParameter(profile.application, { kind: 'ABSENT' }))).toBe(true);
  const link = decoded.pipe(
    Option.flatMap((variantRef) =>
      variantDeepLink(
        profile,
        { host: Schema.decodeUnknownSync(NormalizedHostSchema)('obchod.example.test'), path: path('/cs/produkty/x') },
        variantRef,
      ),
    ),
  );
  expect(link).toEqual(Option.some(`https://obchod.example.test/cs/produkty/x?variant=${id}`));
});

it('classes a path by the one fixed shape it has', () => {
  expect(classifyPath(profile, path('/cs/produkty/aku-vrtacka'))).toMatchObject({
    meaning: { kind: 'PRODUCT', slug: 'aku-vrtacka' },
    outcome: 'MEANING',
  });
  expect(classifyPath(profile, path('/sk/clanky/ako-vybrat'))).toMatchObject({ meaning: { kind: 'CONTENT' } });
  expect(classifyPath(profile, path('/cs/kategorie/naradi'))).toMatchObject({ meaning: { kind: 'PRODUCT_CATEGORY' } });
  expect(classifyPath(profile, path('/cs'))).toMatchObject({ meaning: { kind: 'HOMEPAGE' } });
  for (const reserved of ['/', '/health', '/api/v1', '/cs/produkty']) {
    expect(classifyPath(profile, path(reserved)), reserved).toEqual({ outcome: 'RESERVED' });
  }
  for (const invalid of [
    '/de/produkty/x',
    '/cs/neznamy/x',
    '/cs/produkty/x/y',
    '/cs/produkty/Nej-Slug',
    '/cs/produkty/-x',
    '/cs/produkty/x_y',
  ]) {
    expect(classifyPath(profile, path(invalid)), invalid).toEqual({ outcome: 'INVALID' });
  }
});

it('keeps one slug text in three families as three paths that never collide', () => {
  const paths = (['PRODUCT', 'CONTENT', 'PRODUCT_CATEGORY'] as const).map((family) =>
    pathOfSlug(profile, { family, language: 'cs', slug: 'jak-vybrat' }),
  );
  expect(paths).toEqual([
    Option.some('/cs/produkty/jak-vybrat'),
    Option.some('/cs/clanky/jak-vybrat'),
    Option.some('/cs/kategorie/jak-vybrat'),
  ]);
  expect(Option.isNone(pathOfSlug(profile, { family: 'PRODUCT', language: 'cs', slug: 'Aku Vrtačka' }))).toBe(true);
  expect(Option.isNone(pathOfSlug(profile, { family: 'PRODUCT', language: 'de', slug: 'x' }))).toBe(true);
  expect(homepagePath(profile, 'sk')).toEqual(Option.some('/sk'));
});

const check = (family: 'CONTENT' | 'HOMEPAGE' | 'PRODUCT', language: string, value: string) =>
  checkAssignmentPath(profile, { family, language, path: path(value) });

it('accepts a path for a target only in its own family and language', () => {
  expect(check('PRODUCT', 'cs', '/cs/produkty/x')).toBe('OK');
  expect(check('HOMEPAGE', 'cs', '/cs')).toBe('OK');
  expect(check('CONTENT', 'cs', '/cs/produkty/x')).toBe('PATH_INVALID');
  expect(check('PRODUCT', 'sk', '/cs/produkty/x')).toBe('PATH_INVALID');
  expect(check('PRODUCT', 'cs', '/cs')).toBe('PATH_INVALID');
  expect(check('HOMEPAGE', 'cs', '/cs/produkty/x')).toBe('PATH_INVALID');
  expect(check('PRODUCT', 'cs', '/api/x')).toBe('PATH_RESERVED');
  expect(check('PRODUCT', 'cs', '/cs/produkty')).toBe('PATH_RESERVED');
  expect(check('PRODUCT', 'de', '/de/produkty/x')).toBe('LANGUAGE_UNSUPPORTED');
});

it('keeps the original homepage and product assignments alongside a new language', () => {
  const [{ urlSegment: _segment, ...bare }] = profile.languages;
  const mixed = Schema.decodeUnknownSync(AddressProfileSchema)({
    ...profile,
    defaultLanguage: 'cs',
    languages: [profile.languages[1], bare],
  });
  for (const [prefix, language] of [
    ['', 'cs'],
    ['/sk', 'sk'],
  ] as const) {
    expect(classifyPath(mixed, path(prefix || '/'))).toMatchObject({
      meaning: { kind: 'HOMEPAGE', language: { language } },
    });
    expect(classifyPath(mixed, path(`${prefix}/produkty/p`))).toMatchObject({
      meaning: { kind: 'PRODUCT', language: { language }, slug: 'p' },
    });
  }
  expect(classifyPath(mixed, path('/de/produkty/p'))).toEqual({ outcome: 'INVALID' });
});
