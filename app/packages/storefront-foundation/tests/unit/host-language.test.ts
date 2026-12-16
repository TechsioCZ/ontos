import { expect, it } from 'effect-rstest';

import { resolveLanguage } from '@app/storefront-foundation/host';
import type { NormalizedHost } from '@app/storefront-url-contracts';
import { NormalizedHostSchema } from '@app/storefront-url-contracts';
import { Schema } from 'effect';

import {
  multilingualProfile,
  reorderedLanguagesProfile,
  prefixedSingleLanguageProfile,
  singleLanguageProfile,
} from './support/host-fixtures.ts';

const host = (value: string): NormalizedHost => Schema.decodeUnknownSync(NormalizedHostSchema)(value);
const czechHost = host('obchod.example.test');
const slovakHost = host('obchod.example.sk');

const profile = multilingualProfile();

it('requests the language of the path segment, and nothing else', () => {
  expect(resolveLanguage(profile, { host: czechHost, path: '/cs/produkt/p' })).toEqual({
    catalogLocale: 'cs-CZ',
    language: 'cs',
    onPreferredHost: true,
    outcome: 'LANGUAGE_RESOLVED',
    preferredHost: 'obchod.example.test',
    remainingPath: '/produkt/p',
    routing: 'PREFIXED',
    urlSegment: 'cs',
  });
  expect(resolveLanguage(profile, { host: slovakHost, path: '/sk/produkt/p' })).toMatchObject({
    language: 'sk',
    onPreferredHost: true,
    outcome: 'LANGUAGE_RESOLVED',
    preferredHost: 'obchod.example.sk',
  });
});

it('keeps an explicit language path on a host that is not its preferred one, and says so', () => {
  const answer = resolveLanguage(profile, { host: slovakHost, path: '/cs/produkt/p' });
  expect(answer).toMatchObject({
    language: 'cs',
    onPreferredHost: false,
    outcome: 'LANGUAGE_RESOLVED',
    preferredHost: 'obchod.example.test',
  });
});

it('resolves the bare language path to the root of that language', () => {
  expect(resolveLanguage(profile, { host: czechHost, path: '/cs' })).toMatchObject({
    language: 'cs',
    remainingPath: '/',
  });
});

it('does not change the language because the segment spells another one: a prefix matches whole segments', () => {
  expect(resolveLanguage(profile, { host: czechHost, path: '/csv/produkt' }).outcome).not.toBe('LANGUAGE_RESOLVED');
  expect(resolveLanguage(profile, { host: czechHost, path: '/cs-cz/produkt' }).outcome).toBe('UNSUPPORTED_LANGUAGE');
});

it('names an unsupported language and never falls back to the nearest or the first', () => {
  for (const path of ['/de/produkt/p', '/en', '/en/produkt/p', '/pl/']) {
    const answer = resolveLanguage(profile, { host: czechHost, path });
    expect(answer.outcome).toBe('UNSUPPORTED_LANGUAGE');
    expect('language' in answer).toBe(false);
  }
  expect(resolveLanguage(profile, { host: czechHost, path: '/de/produkt/p' })).toEqual({
    outcome: 'UNSUPPORTED_LANGUAGE',
    requested: 'de',
  });
});

it('asks for a language when the path carries none, and picks none from order, host or browser', () => {
  for (const path of ['/', '/produkt/p', '/cs-', '/12', '/-x/p']) {
    expect(resolveLanguage(profile, { host: czechHost, path })).toEqual({ outcome: 'LANGUAGE_REQUIRED' });
    expect(resolveLanguage(profile, { host: slovakHost, path })).toEqual({ outcome: 'LANGUAGE_REQUIRED' });
  }
});

it('serves a reserved path without a language, and a reserved path is whole segments only', () => {
  expect(resolveLanguage(profile, { host: czechHost, path: '/health' })).toEqual({ outcome: 'NOT_LANGUAGE_SCOPED' });
  expect(resolveLanguage(profile, { host: czechHost, path: '/health/live' })).toEqual({
    outcome: 'NOT_LANGUAGE_SCOPED',
  });
  expect(resolveLanguage(profile, { host: czechHost, path: '/healthy' }).outcome).toBe('LANGUAGE_REQUIRED');
});

it('uses the default route of a single-language application only because its configuration approves it', () => {
  const single = singleLanguageProfile();
  expect(resolveLanguage(single, { host: czechHost, path: '/produkt/p' })).toEqual({
    catalogLocale: 'cs-CZ',
    language: 'cs',
    onPreferredHost: true,
    outcome: 'LANGUAGE_RESOLVED',
    preferredHost: 'obchod.example.test',
    remainingPath: '/produkt/p',
    routing: 'DEFAULT_ROUTE',
  });
  expect(resolveLanguage(single, { host: czechHost, path: '/' })).toMatchObject({
    language: 'cs',
    remainingPath: '/',
    routing: 'DEFAULT_ROUTE',
  });
});

it('does not read a prefix-less path of a single-language application as another language', () => {
  const single = singleLanguageProfile();
  expect(resolveLanguage(single, { host: czechHost, path: '/de/produkt/p' })).toEqual({
    outcome: 'UNSUPPORTED_LANGUAGE',
    requested: 'de',
  });
  expect(resolveLanguage(single, { host: czechHost, path: '/health' })).toEqual({ outcome: 'NOT_LANGUAGE_SCOPED' });
});

it('gives no default route to a single-language application that still addresses its language by a segment', () => {
  const prefixed = prefixedSingleLanguageProfile();
  expect(resolveLanguage(prefixed, { host: czechHost, path: '/cs/produkt/p' })).toMatchObject({
    language: 'cs',
    routing: 'PREFIXED',
  });
  expect(resolveLanguage(prefixed, { host: czechHost, path: '/produkt/p' })).toEqual({ outcome: 'LANGUAGE_REQUIRED' });
});

it('ignores the order of the configured languages', () => {
  const reversed = reorderedLanguagesProfile();
  expect(resolveLanguage(reversed, { host: czechHost, path: '/' })).toEqual({ outcome: 'LANGUAGE_REQUIRED' });
  expect(resolveLanguage(reversed, { host: czechHost, path: '/sk/produkt' })).toMatchObject({ language: 'sk' });
});

/**
 * The classification rule of a first segment, as a table. A segment is a language request when it is a language the
 * application configures, or a well-formed BCP 47 tag of the shape `language[-script][-region]` with a known language
 * subtag (ISO 639-1), in any case. Everything else is a content path. The same rule holds on every kind of application.
 */
const kinds = {
  default: singleLanguageProfile,
  multilingual: multilingualProfile,
  prefixed: prefixedSingleLanguageProfile,
} as const;
const kindNames = ['default', 'multilingual', 'prefixed'] as const;

const segmentTable: readonly {
  readonly default: string;
  readonly multilingual: string;
  readonly prefixed: string;
  readonly segment: string;
}[] = [
  // Root-level content words are never a language: the lines the review found unreachable.
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'tv' },
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'pc-hry' },
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'led-zarovky' },
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'faq-dotazy' },
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'faq' },
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'new' },
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'kontakt' },
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'xx' },
  { default: 'CONTENT', multilingual: 'LANGUAGE_REQUIRED', prefixed: 'LANGUAGE_REQUIRED', segment: 'de-CH-1996' },
  // The application's own tag, exact spelling, is the one language.
  { default: 'REDUNDANT', multilingual: 'RESOLVED', prefixed: 'RESOLVED', segment: 'cs' },
  // Other spellings of a configured language are named and not served: `cs` is the approved spelling and no other is.
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'CS' },
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'cs-CZ' },
  // Well-formed tags of languages the application does not serve.
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'en' },
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'EN' },
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'en-GB' },
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'zh-Hans' },
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'sr-Latn-RS' },
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'es-419' },
  { default: 'UNSUPPORTED', multilingual: 'UNSUPPORTED', prefixed: 'UNSUPPORTED', segment: 'de' },
];

const outcomeOf = (resolution: ReturnType<typeof resolveLanguage>, segment: string): string => {
  if (resolution.outcome === 'LANGUAGE_RESOLVED') {
    return resolution.remainingPath === `/${segment}/x` ? 'CONTENT' : 'RESOLVED';
  }
  if (resolution.outcome === 'LANGUAGE_PREFIX_REDUNDANT') {
    return 'REDUNDANT';
  }
  return resolution.outcome === 'UNSUPPORTED_LANGUAGE' ? 'UNSUPPORTED' : resolution.outcome;
};

it('classifies a first segment by one rule on every kind of application: a table of cases', () => {
  for (const row of segmentTable) {
    for (const kind of kindNames) {
      const path = `/${row.segment}/x`;
      const answer = resolveLanguage(kinds[kind](), { host: czechHost, path });
      expect(outcomeOf(answer, row.segment), `${kind} ${path}`).toBe(row[kind]);
      if (answer.outcome === 'UNSUPPORTED_LANGUAGE') {
        expect(answer.requested, `${kind} ${path}`).toBe(row.segment);
      }
    }
  }
});

it('serves a root-level content path of a default-route application with its path untouched', () => {
  for (const path of ['/tv', '/tv/x', '/pc-hry', '/led-zarovky', '/faq-dotazy', '/faq', '/new', '/12', '/cs-/x']) {
    expect(resolveLanguage(singleLanguageProfile(), { host: czechHost, path }), path).toMatchObject({
      language: 'cs',
      outcome: 'LANGUAGE_RESOLVED',
      remainingPath: path,
      routing: 'DEFAULT_ROUTE',
    });
  }
});

it('lets a path namespace take a first segment that would read as a language', () => {
  // `to` is the ISO 639-1 code of Tonga: a root content page of that name is claimed by its namespace, not guessed.
  const claimed = singleLanguageProfile({
    languages: [
      {
        catalogLocale: 'cs-CZ',
        language: 'cs',
        namespaces: { content: 'to', product: 'produkt', productCategory: 'kategorie' },
        preferredHost: 'obchod.example.test',
      },
    ],
  });
  expect(resolveLanguage(claimed, { host: czechHost, path: '/to/x' })).toMatchObject({
    outcome: 'LANGUAGE_RESOLVED',
    remainingPath: '/to/x',
  });
  expect(resolveLanguage(singleLanguageProfile(), { host: czechHost, path: '/to/x' }).outcome).toBe(
    'UNSUPPORTED_LANGUAGE',
  );
});

it('answers the own tag of a default route as a distinct outcome that carries the canonical path', () => {
  const single = singleLanguageProfile();
  expect(resolveLanguage(single, { host: czechHost, path: '/cs/produkty' })).toEqual({
    canonicalPath: '/produkty',
    catalogLocale: 'cs-CZ',
    language: 'cs',
    onPreferredHost: true,
    outcome: 'LANGUAGE_PREFIX_REDUNDANT',
    preferredHost: 'obchod.example.test',
    redundantPrefix: 'cs',
  });
  expect(resolveLanguage(single, { host: czechHost, path: '/cs' })).toMatchObject({
    canonicalPath: '/',
    outcome: 'LANGUAGE_PREFIX_REDUNDANT',
  });
  // It is not a resolved outcome, so a consumer that only handles LANGUAGE_RESOLVED cannot serve both addresses.
  expect(resolveLanguage(single, { host: czechHost, path: '/cs/produkty' })).not.toHaveProperty('remainingPath');
  expect(resolveLanguage(single, { host: czechHost, path: '/produkty' })).toMatchObject({
    outcome: 'LANGUAGE_RESOLVED',
  });
});

it('never hands out a redundant-prefix canonical path that a browser could follow to another host', () => {
  const single = singleLanguageProfile();
  for (const path of [
    '/cs//evil.example',
    String.raw`/cs/\evil.example`,
    '/cs/produkty/',
    '/cs//',
    '/cs/a//b',
    '/cs/%2e%2e/x',
  ]) {
    expect(resolveLanguage(single, { host: czechHost, path }), path).toEqual({
      outcome: 'UNSUPPORTED_LANGUAGE',
      requested: 'cs',
    });
  }
  expect(resolveLanguage(single, { host: czechHost, path: '/cs/produkty' })).toMatchObject({
    canonicalPath: '/produkty',
    outcome: 'LANGUAGE_PREFIX_REDUNDANT',
  });
});

it('keeps the existing default paths when a second language is enabled on the same host', () => {
  const single = singleLanguageProfile();
  const mixed = multilingualProfile({
    defaultLanguage: 'cs',
    languages: [{ ...reorderedLanguagesProfile().languages[0], preferredHost: czechHost }, single.languages[0]],
  });
  for (const path of ['/', '/produkt/p', '/cs/produkt/p', '/de/produkt/p', '/health']) {
    const request = { host: czechHost, path };
    expect(resolveLanguage(mixed, request)).toEqual(resolveLanguage(single, request));
  }
  expect(resolveLanguage(mixed, { host: czechHost, path: '/sk/produkt/p' })).toMatchObject({
    language: 'sk',
    remainingPath: '/produkt/p',
    routing: 'PREFIXED',
  });
  expect(resolveLanguage(mixed, { host: czechHost, path: '/cs/sk/produkt/p' }).outcome).toBe('UNSUPPORTED_LANGUAGE');
});
