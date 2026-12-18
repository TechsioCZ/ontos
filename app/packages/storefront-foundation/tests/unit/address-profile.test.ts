import { expect, it } from 'effect-rstest';

import {
  AddressProfileSchema,
  NORMALIZER_VERSION,
  addressProfileFromDeployment,
} from '@app/storefront-foundation/address';
import { Option, Result, Schema } from 'effect';

const namespaces = (content: string, product: string, productCategory: string) => ({
  content,
  product,
  productCategory,
});
const czech = {
  catalogLocale: 'cs-CZ',
  language: 'cs',
  namespaces: namespaces('clanky', 'produkty', 'kategorie'),
  preferredHost: 'obchod.example.test',
  urlSegment: 'cs',
};
const slovak = {
  catalogLocale: 'sk-SK',
  language: 'sk',
  namespaces: namespaces('clanky', 'produkty', 'kategorie'),
  preferredHost: 'obchod-sk.example.test',
  urlSegment: 'sk',
};
const profile = {
  application: {
    storefrontAppId: 'reference-shop',
    storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
    tenantId: '0198c000-0000-7000-8000-000000000001',
  },
  hosts: ['obchod.example.test', 'obchod-sk.example.test', 'www.obchod.example.test'],
  languages: [czech, slovak],
  normalizerVersion: 1,
  profileVersion: 1,
  queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
  reservedPaths: ['/health', '/api'],
};

interface Candidate {
  readonly application?: unknown;
  readonly defaultLanguage?: unknown;
  readonly hosts?: unknown;
  readonly languages?: unknown;
  readonly normalizerVersion?: unknown;
  readonly profileVersion?: unknown;
  readonly queryClasses?: unknown;
  readonly reservedPaths?: unknown;
}

const decodes = (input: Candidate): boolean => Option.isSome(Schema.decodeUnknownOption(AddressProfileSchema)(input));
const withLanguages = (languages: readonly unknown[]) => ({ ...profile, languages });

it('accepts a profile that states every part of the address space', () => {
  expect(decodes(profile)).toBe(true);
  expect(decodes({ ...profile, defaultLanguage: 'cs' })).toBe(true);
});

it('preserves only the default route and refuses prefixes that would shadow it', () => {
  const { urlSegment: _segment, ...bare } = czech;
  expect(decodes({ ...profile, hosts: ['obchod.example.test'], languages: [bare] })).toBe(true);
  expect(decodes(withLanguages([bare, slovak]))).toBe(false);
  const mixed = { ...profile, defaultLanguage: 'cs', languages: [slovak, bare] };
  expect(decodes(mixed)).toBe(true);
  expect(decodes({ ...mixed, defaultLanguage: 'sk' })).toBe(false);
  expect(decodes({ ...mixed, languages: [bare, { ...bare, language: 'sk' }] })).toBe(false);
  for (const urlSegment of ['cs', ...Object.values(bare.namespaces)]) {
    expect(decodes({ ...mixed, languages: [bare, { ...slovak, urlSegment }] })).toBe(false);
  }
});

it('rejects a language whose preferred host is not an approved host', () => {
  expect(decodes(withLanguages([{ ...czech, preferredHost: 'elsewhere.example.test' }, slovak]))).toBe(false);
});

it('rejects duplicate hosts, languages, segments and namespace names', () => {
  expect(decodes({ ...profile, hosts: ['obchod.example.test', 'obchod.example.test', 'obchod-sk.example.test'] })).toBe(
    false,
  );
  expect(decodes(withLanguages([czech, { ...slovak, language: 'cs' }]))).toBe(false);
  expect(decodes(withLanguages([czech, { ...slovak, urlSegment: 'cs' }]))).toBe(false);
  expect(
    decodes(withLanguages([{ ...czech, namespaces: namespaces('produkty', 'produkty', 'kategorie') }, slovak])),
  ).toBe(false);
});

it('rejects a reserved path that a language prefix or a namespace already takes, or the root', () => {
  expect(decodes({ ...profile, reservedPaths: ['/cs'] })).toBe(false);
  expect(decodes({ ...profile, reservedPaths: ['/cs/produkty'] })).toBe(false);
  expect(decodes({ ...profile, reservedPaths: ['/'] })).toBe(false);
  expect(decodes({ ...profile, reservedPaths: ['/health', '/health'] })).toBe(false);
});

it('rejects a variant parameter that is also a measurement parameter', () => {
  expect(decodes({ ...profile, queryClasses: { ...profile.queryClasses, measurementParameters: ['variant'] } })).toBe(
    false,
  );
  expect(decodes({ ...profile, queryClasses: { ...profile.queryClasses, measurementPrefixes: ['var'] } })).toBe(false);
  expect(decodes({ ...profile, queryClasses: { ...profile.queryClasses, measurementPrefixes: [''] } })).toBe(false);
});

it('rejects a default language that is not configured and a profile without a version', () => {
  expect(decodes({ ...profile, defaultLanguage: 'de' })).toBe(false);
  const { profileVersion: _version, ...unversioned } = profile;
  expect(decodes(unversioned)).toBe(false);
  expect(decodes({ ...profile, profileVersion: 0 })).toBe(false);
});

it('rejects a reserved path that is a namespace of a prefixless application, and accepts one inside it', () => {
  const { urlSegment: _segment, ...bare } = czech;
  // a single prefixless language: a reserved path inside a namespace is fine, the namespace itself is not
  expect(decodes({ ...profile, hosts: ['obchod.example.test'], languages: [bare], reservedPaths: ['/produkty'] })).toBe(
    false,
  );
  expect(
    decodes({ ...profile, hosts: ['obchod.example.test'], languages: [bare], reservedPaths: ['/produkty/zvlastni'] }),
  ).toBe(true);
});

it('is derived from a deployment profile without carrying its credentials or origins', () => {
  const stated = Schema.decodeUnknownSync(AddressProfileSchema)({ ...profile, defaultLanguage: 'cs' });
  const derived = addressProfileFromDeployment({
    application: stated.application,
    approvedHosts: stated.hosts.map((host) => ({ host, origin: `https://${host}` })),
    defaultLanguage: stated.defaultLanguage,
    languages: stated.languages,
    profileVersion: stated.profileVersion,
    queryClasses: stated.queryClasses,
    reservedPaths: stated.reservedPaths,
  });
  expect(Result.isSuccess(derived)).toBe(true);
  expect(Result.isSuccess(derived) && Object.keys(derived.success).toSorted()).toEqual(
    [
      'application',
      'defaultLanguage',
      'hosts',
      'languages',
      'normalizerVersion',
      'profileVersion',
      'queryClasses',
      'reservedPaths',
    ].toSorted(),
  );
});

it('names the normalizer it was made for, and the one this build runs when it is derived from a deployment', () => {
  const { normalizerVersion: _stated, ...unversioned } = profile;
  expect(decodes(unversioned)).toBe(false);
  expect(decodes({ ...profile, normalizerVersion: 0 })).toBe(false);
  expect(decodes({ ...profile, normalizerVersion: 1.5 })).toBe(false);
  const stated = Schema.decodeUnknownSync(AddressProfileSchema)(profile);
  const derived = addressProfileFromDeployment({
    application: stated.application,
    approvedHosts: stated.hosts.map((host) => ({ host })),
    languages: stated.languages,
    profileVersion: stated.profileVersion,
    queryClasses: stated.queryClasses,
    reservedPaths: stated.reservedPaths,
  });
  expect(Result.isSuccess(derived) && derived.success.normalizerVersion).toBe(NORMALIZER_VERSION);
});

it('refuses a reserved path that the normalizer would spell otherwise, because it could never match a request', () => {
  expect(decodes({ ...profile, reservedPaths: ['/Admin'] })).toBe(false);
  expect(decodes({ ...profile, reservedPaths: ['/cs/produkty/Rezervovano'] })).toBe(false);
  expect(decodes({ ...profile, reservedPaths: ['/cs/produkty/rezervovano/'] })).toBe(false);
  expect(decodes({ ...profile, reservedPaths: ['/%c5%99'] })).toBe(false);
  expect(decodes({ ...profile, reservedPaths: ['/admin', '/cs/produkty/rezervovano', '/%C5%99'] })).toBe(true);
});
