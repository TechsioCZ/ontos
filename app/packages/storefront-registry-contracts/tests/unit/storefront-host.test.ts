import { expect, it } from 'effect-rstest';
import { Result, Schema } from 'effect';

import { StorefrontHostSchema, StorefrontRoutingSchema, normalizeStorefrontHost } from '../../src/storefront-host.ts';

const reasonOf = (input: string): string | undefined => {
  const result = normalizeStorefrontHost(input);
  return Result.isFailure(result) ? result.failure.reason : undefined;
};

it.each(['shop.1-2', 'a.9-9', 'x.0-0', '1-2', 'shop.example.1-2', '256.256.256.256'])(
  'refuses %s: a last label with no letter is never a top-level domain, so it could be claimed and never served',
  (input) => {
    expect(reasonOf(input)).toBe('INVALID_LABEL');
    expect(Schema.is(StorefrontHostSchema)(input)).toBe(false);
  },
);

it.each(['127.0.0.2', '127.0.0.2.', '127.1', '2130706433'])('refuses %s as an address', (input) => {
  expect(reasonOf(input)).toBe('IP_ADDRESS');
});

it.each(['shop.1a', 'shop.a1', '9-9a.example.cz', 'xn--caf-dma.example.cz', 'localhost'])(
  'accepts %s as its own spelling',
  (input) => {
    expect(Schema.is(StorefrontHostSchema)(input)).toBe(true);
  },
);

const accepts = (languages: readonly unknown[]) =>
  Schema.is(StorefrontRoutingSchema)({ defaultLanguage: 'cs', indexable: true, languages });

const route = {
  catalogLocale: 'cs-CZ',
  enabled: true,
  language: 'cs',
  namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
  preferredHost: 'obchod.example.cz',
};

it('keeps public Category support explicit and independent per language', () => {
  const languages = [
    { ...route, servesProductCategories: true },
    { ...route, catalogLocale: 'sk-SK', language: 'sk', servesProductCategories: false, urlSegment: 'sk' },
    { ...route, catalogLocale: 'en-GB', language: 'en', urlSegment: 'en' },
  ];
  const routing = { defaultLanguage: 'cs', indexable: true, languages };
  expect(Schema.decodeUnknownSync(StorefrontRoutingSchema)(routing)).toStrictEqual(routing);
  for (const servesProductCategories of ['true', 'false', 1, 0, null, undefined]) {
    expect(accepts([{ ...route, servesProductCategories }])).toBe(false);
  }
});

it('keeps Tenant Content support independent of language defaults and Category support', () => {
  const languages = [
    { ...route, servesTenantContent: true },
    { ...route, catalogLocale: 'sk-SK', language: 'sk', servesProductCategories: true, urlSegment: 'sk' },
    {
      ...route,
      catalogLocale: 'en-GB',
      language: 'en',
      servesProductCategories: true,
      servesTenantContent: false,
      urlSegment: 'en',
    },
  ];
  const routing = { defaultLanguage: 'cs', indexable: true, languages };
  expect(Schema.decodeUnknownSync(StorefrontRoutingSchema)(routing)).toStrictEqual(routing);
  for (const servesTenantContent of ['true', 'false', 1, 0, null, undefined]) {
    expect(accepts([{ ...route, servesTenantContent }])).toBe(false);
  }
});

it('reserves prepared routes even while they are disabled and rejects ambiguous defaults', () => {
  const second = { ...route, catalogLocale: 'sk-SK', enabled: false, language: 'sk', urlSegment: 'sk' };
  expect(accepts([second, route])).toBe(true);
  const designates = (xDefaultLanguage: string) =>
    Schema.is(StorefrontRoutingSchema)({
      defaultLanguage: 'cs',
      indexable: true,
      languages: [route, second],
      xDefaultLanguage,
    });
  expect(designates('sk')).toBe(true);
  expect(designates('en')).toBe(false);
  for (const reserved of ['api', 'health', 'static', 'upload', 'assets', 'storefront']) {
    expect(accepts([route, { ...second, urlSegment: reserved }])).toBe(false);
    expect(accepts([{ ...route, namespaces: { ...route.namespaces, product: reserved } }])).toBe(false);
  }
  expect(accepts([route, { ...second, urlSegment: 'produkt' }])).toBe(false);
  expect(accepts([route, { ...second, preferredHost: 'OTHER.example.cz' }])).toBe(false);
  expect(accepts([route, { ...second, language: 'cs' }])).toBe(false);
  expect(accepts([route, { ...second, language: 'en_us' }])).toBe(false);
  expect(accepts([route, { ...second, urlSegment: '../sk' }])).toBe(false);
});
