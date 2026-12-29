import { expect, it } from 'effect-rstest';

import {
  StorefrontProfileInvalidError,
  STOREFRONT_CLIENT_ID_ENV,
  STOREFRONT_CLIENT_SECRET_ENV,
  STOREFRONT_DEPLOYMENT_PROFILE_ENV,
} from '@app/storefront-foundation/host';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { Context, ConfigProvider, Effect, Layer, Redacted, Schema } from 'effect';

const namespaces = (content: string, product: string, productCategory: string) => ({
  content,
  product,
  productCategory,
});
const czechWithoutSegment = {
  catalogLocale: 'cs-CZ',
  language: 'cs',
  namespaces: namespaces('clanky', 'produkt', 'kategorie'),
  preferredHost: 'shop.example.test',
};
const czech = { ...czechWithoutSegment, urlSegment: 'cs' };
const english = {
  catalogLocale: 'en-GB',
  language: 'en',
  namespaces: namespaces('articles', 'product', 'category'),
  preferredHost: 'shop.example.test',
  urlSegment: 'en',
};
const profile = {
  application: {
    storefrontAppId: 'reference-shop',
    storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
    tenantId: '0198c000-0000-7000-8000-000000000001',
  },
  approvedHosts: [{ host: 'shop.example.test', origin: 'https://shop.example.test' }],
  contentUses: { homepage: [{ scope: { kind: 'TENANT' }, useKey: 'homepage' }], product: [] },
  d24: { apiBaseUrl: 'https://api.example.test/', channel: 'B2C', tokenUrl: 'https://api.example.test/token' },
  ingress: { hostSource: 'HOST' },
  languages: [czech, english],
  profileVersion: 1,
  queryClasses: {
    measurementParameters: ['gclid'],
    measurementPrefixes: ['utm_'],
    variantParameter: 'variant',
  },
  reservedPaths: ['/health'],
};

const stated = JSON.stringify;

const environment = (statedProfile: string, overrides: Readonly<Record<string, string>> = {}) => ({
  [STOREFRONT_CLIENT_ID_ENV]: 'reference-client',
  [STOREFRONT_CLIENT_SECRET_ENV]: 'test-only-secret',
  [STOREFRONT_DEPLOYMENT_PROFILE_ENV]: statedProfile,
  ...overrides,
});

const start = (variables: Readonly<Record<string, string>>) =>
  Layer.build(
    StorefrontDeployment.layer.pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...variables }))),
    ),
  ).pipe(Effect.map(Context.get(StorefrontDeployment)));

it.effect('starts on a complete profile and keeps the credentials redacted', () =>
  Effect.gen(function* startValid() {
    const deployment = yield* start(environment(stated(profile)));
    expect(deployment.profile.application.storefrontAppId).toBe('reference-shop');
    expect(Redacted.value(deployment.credentials.clientSecret)).toBe('test-only-secret');
    expect(JSON.stringify(deployment)).not.toContain('test-only-secret');
    expect(JSON.stringify(deployment)).not.toContain('reference-client');
  }),
);

const withHomepageScope = (scope: Schema.Json) => ({
  ...profile,
  contentUses: { homepage: [{ scope, useKey: 'homepage' }], product: [] },
});

const invalidProfiles: readonly (readonly [string, object])[] = [
  ['an unknown property', { ...profile, extra: true }],
  ['no approved host', { ...profile, approvedHosts: [] }],
  [
    'an origin on another host',
    { ...profile, approvedHosts: [{ host: 'shop.example.test', origin: 'https://other.example.test' }] },
  ],
  ['an unapproved preferred host', { ...profile, languages: [{ ...czech, preferredHost: 'other.example.test' }] }],
  ['a repeated language', { ...profile, languages: [czech, { ...english, language: 'cs' }] }],
  ['a repeated URL segment', { ...profile, languages: [czech, { ...english, urlSegment: 'cs' }] }],
  ['a multilingual profile without a segment', { ...profile, languages: [czechWithoutSegment, english] }],
  ['colliding namespaces', { ...profile, languages: [{ ...czech, namespaces: namespaces('a', 'a', 'b') }] }],
  ['a default language it does not serve', { ...profile, defaultLanguage: 'de' }],
  [
    'a Variant parameter that is also a measurement',
    { ...profile, queryClasses: { ...profile.queryClasses, variantParameter: 'utm_variant' } },
  ],
  ['a Market without its Selling Legal Entity', { ...profile, d24: { ...profile.d24, marketId: 'cz' } }],
  [
    'a Selling Legal Entity without its Market',
    { ...profile, d24: { ...profile.d24, sellingLegalEntityId: '0198c000-0000-7000-8000-000000000008' } },
  ],
  ['a Content use without its scope', { ...profile, contentUses: { homepage: ['homepage'], product: [] } }],
  [
    'a Content use of another Storefront',
    withHomepageScope({ channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'another-shop' }),
  ],
  ['a Content use of another Channel', withHomepageScope({ channel: 'B2B', kind: 'CHANNEL' })],
  ['a plain http API', { ...profile, d24: { ...profile.d24, apiBaseUrl: 'http://api.example.test/' } }],
];

it.effect('does not start on an invalid profile', () =>
  Effect.gen(function* rejectInvalid() {
    for (const [name, candidate] of invalidProfiles) {
      const error = yield* Effect.flip(start(environment(stated(candidate))));
      expect(Schema.is(StorefrontProfileInvalidError)(error), name).toBe(true);
      expect(error.cause && Redacted.value(error.cause), name).toBeInstanceOf(Schema.SchemaError);
    }
  }),
);

it.effect('does not start without its profile or its credentials, and says no value', () =>
  Effect.gen(function* rejectMissing() {
    const withoutAnything = yield* Effect.flip(start({}));
    expect(Schema.is(StorefrontProfileInvalidError)(withoutAnything)).toBe(true);
    expect(Redacted.isRedacted(withoutAnything.cause)).toBe(true);
    const withoutProfile = yield* Effect.flip(
      start({ [STOREFRONT_CLIENT_ID_ENV]: 'reference-client', [STOREFRONT_CLIENT_SECRET_ENV]: 'test-only-secret' }),
    );
    expect(Schema.is(StorefrontProfileInvalidError)(withoutProfile)).toBe(true);
    expect(Redacted.isRedacted(withoutProfile.cause)).toBe(true);
    const emptySecret = yield* Effect.flip(
      start(environment(stated(profile), { [STOREFRONT_CLIENT_SECRET_ENV]: ' ' })),
    );
    expect(Schema.is(StorefrontProfileInvalidError)(emptySecret)).toBe(true);
    expect(emptySecret.cause).toBeUndefined();
    const malformed = yield* Effect.flip(
      start(environment(stated(profile), { [STOREFRONT_DEPLOYMENT_PROFILE_ENV]: '{"clientSecret":"misplaced' })),
    );
    expect(JSON.stringify(malformed)).not.toContain('misplaced');
  }),
);

it.effect('lets one language of a single-language application carry no prefix', () =>
  Effect.gen(function* singleLanguage() {
    const deployment = yield* start(environment(stated({ ...profile, languages: [czechWithoutSegment] })));
    expect(deployment.profile.languages).toHaveLength(1);
  }),
);

it.effect('takes Channel and Storefront Content uses of its own application and a whole Market selection', () =>
  Effect.gen(function* scopedUses() {
    const deployment = yield* start(
      environment(
        stated({
          ...profile,
          contentUses: {
            homepage: [{ scope: { channel: 'B2C', kind: 'CHANNEL' }, useKey: 'homepage' }],
            product: [
              { scope: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'reference-shop' }, useKey: 'delivery' },
            ],
          },
          d24: { ...profile.d24, marketId: 'cz', sellingLegalEntityId: '0198c000-0000-7000-8000-000000000008' },
        }),
      ),
    );
    expect(deployment.profile.contentUses.product).toHaveLength(1);
  }),
);
