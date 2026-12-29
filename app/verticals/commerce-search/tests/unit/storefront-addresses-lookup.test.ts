import { StorefrontSuggestionsResponseSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { StorefrontApplicationIdentitySchema } from '@app/storefront-url-contracts';
import { decodeTargetReference } from '@app/storefront-url-contracts/consumer';
import { StorefrontAddressesResponseSchema } from '@app/storefront-url-contracts/storefront-addresses';
import type { StorefrontAddressesRequest } from '@app/storefront-url-contracts/storefront-addresses';
import { Context, Duration, Effect, Layer, Option, Predicate, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  linkTargetOfCategory,
  linkTargetOfProduct,
  linkTargetOfVariant,
  TEMPORARILY_UNAVAILABLE,
  NO_ROUTE,
} from '../../src/integrations/storefront-addresses/link-mapping.ts';
import { SearchConsumerCredentialUnavailableError } from '../../src/integrations/storefront-addresses/search-consumer-credential-unavailable-error.ts';
import {
  SearchConsumerCredential,
  searchConsumerCredentialLayer,
} from '../../src/integrations/storefront-addresses/search-consumer-credential.ts';
import {
  StorefrontAddressesLookupService,
  StorefrontAddressesLookupServiceLive,
  StorefrontLinkComposition,
  StorefrontLinkCorrelation,
} from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import { unavailableCoreQuery } from '../../src/query/order.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { StorefrontReleaseGuard } from '../../src/query/release.ts';
import { withRelayedStorefrontLinks } from '../../src/query/storefront-links.ts';
import { registryNetwork } from '../support/fake-network.ts';

const id = (n: number) => `0198c000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const application = Schema.decodeUnknownSync(StorefrontApplicationIdentitySchema)({
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: id(2),
  tenantId,
});
const target = (n: number) =>
  Option.getOrThrow(
    linkTargetOfProduct(tenantId, {
      moduleId: 'commerce.catalog',
      resourceId: id(n),
      resourceType: 'commerce.catalog.product',
      tenantId,
    }),
  );
const categoryTarget = (n: number) =>
  Option.getOrThrow(
    linkTargetOfCategory(tenantId, {
      moduleId: 'commerce.catalog',
      resourceId: id(n),
      resourceType: 'commerce.catalog.product-category',
      tenantId,
    }),
  );
const url = 'https://shop.example.test/cs/produkt-a';
const answer = {
  _tag: 'LINKS',
  application,
  language: 'cs',
  links: [{ productId: id(3), url }],
  profileRevision: 1,
  revision: 1,
};
const categoryUrl = 'https://shop.example.test/cs/kategorie';
const categoryAnswer = { ...answer, _tag: 'CATEGORY_LINKS', links: [{ categoryId: id(3), url: categoryUrl }] };
const decode = Schema.decodeUnknownEffect(StorefrontAddressesResponseSchema);

const confirm = (
  responses: readonly unknown[] | ((request: StorefrontAddressesRequest) => Schema.Json),
  seen: StorefrontAddressesRequest[],
  targets = [target(3), target(4)],
  market?: { marketId: string; sellingLegalEntityId: string },
) =>
  Effect.gen(function* confirmPage() {
    const services = yield* Layer.build(StorefrontAddressesLookupServiceLive).pipe(
      Effect.provideService(SearchConsumerCredential, {
        hasUniqueKey: () => true,
        read: ({ payload }) => {
          seen.push(payload);
          return decode(Predicate.isFunction(responses) ? responses(payload) : responses[seen.length - 1]).pipe(
            Effect.mapError(
              () => new SearchConsumerCredentialUnavailableError({ reason: 'Invalid Registry response' }),
            ),
          );
        },
      }),
    );
    const service = Context.get(services, StorefrontAddressesLookupService);
    return yield* service.confirm({
      deadline: Duration.seconds(1),
      language: 'cs',
      market,
      storefrontAppId: application.storefrontAppId,
      storefrontApplicationId: application.storefrontApplicationId,
      targets,
      tenantId,
    });
  }).pipe(
    Effect.updateService(StorefrontLinkComposition, () => Option.some('b'.repeat(64))),
    Effect.updateService(StorefrontLinkCorrelation, () => Option.some(id(10))),
  );

const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id(6),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: id(7),
    legalEntityId: id(8),
    principalId: id(9),
    tenantId,
    trustedStorefrontId: application.storefrontAppId,
    trustedStorefrontResourceId: application.storefrontApplicationId,
  },
  'b'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'lookup-test', principalId: id(9) },
);

const ref = (resourceType: string) => ({ moduleId: 'commerce.catalog', resourceId: id(3), resourceType, tenantId });
const suggestions = (category: boolean) =>
  Schema.decodeUnknownSync(StorefrontSuggestionsResponseSchema)({
    groups: [
      category
        ? {
            group: 'CATEGORIES',
            hits: [
              {
                identity: { categoryRef: ref('commerce.catalog.product-category'), kind: 'category' },
                title: 'Kategorie',
              },
            ],
          }
        : {
            group: 'PRODUCTS',
            hits: [
              {
                identity: { kind: 'product', productRef: ref('commerce.catalog.product') },
                matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
                title: 'Produkt',
              },
            ],
          },
    ],
    state: 'suggestions',
  });

it.effect('checks only the original deadline for a local skip, but rechecks even a failed assertion attempt', () =>
  Effect.gen(function* localOnly() {
    const key = { apiKey: Redacted.make('search-key'), principalId: id(10), tenantId };
    const wire = registryNetwork([]);
    const checks: string[] = [];
    const record = (kind: string) =>
      Effect.sync(() => {
        checks.push(kind);
      });
    const read = (keys: readonly (typeof key)[], { category = false, expired = false, language = 'cs' } = {}) =>
      Effect.gen(function* readLinks() {
        const page = Effect.gen(function* page() {
          const capture = yield* StorefrontReleaseGuard;
          yield* capture(record('fresh'), expired ? Effect.fail(unavailableCoreQuery()) : record('local'));
          return suggestions(category);
        });
        const links = yield* Layer.build(
          StorefrontAddressesLookupServiceLive.pipe(
            Layer.provide(searchConsumerCredentialLayer({ keys, shellUrl: 'https://shell.example.test' })),
          ),
        );
        return yield* withRelayedStorefrontLinks(
          { scope },
          language,
          Duration.seconds(1),
        )(() => page).pipe(Effect.provideContext(links));
      }).pipe(wire.transport);
    const invalidKey = { ...key, tenantId: id(11) };
    for (const local of [
      read([invalidKey], { category: true }),
      read([invalidKey]),
      read([key, key]),
      read([key], { language: '' }),
    ]) {
      expect(yield* local).toMatchObject({ groups: [{ hits: [{ link: TEMPORARILY_UNAVAILABLE }] }] });
    }
    const failure = yield* Effect.flip(read([invalidKey], { category: true, expired: true }));
    expect(Schema.is(QueryUnavailable)(failure)).toBe(true);
    expect(wire.seen).toHaveLength(0);
    expect(checks).toEqual(['local', 'local', 'local', 'local']);
    yield* read([key], { language: 'cs-cz' });
    expect(wire.seen).toHaveLength(1);
    expect(checks.at(-1)).toBe('fresh');
    yield* read([key], { category: true });
    expect(wire.seen).toHaveLength(2);
    expect(checks).toEqual(['local', 'local', 'local', 'local', 'fresh', 'fresh']);
  }),
);

it.effect('confirms only the verified products of this page and keeps absence distinct from an outage', () =>
  Effect.gen(function* verified() {
    const seen: StorefrontAddressesRequest[] = [];
    const links = yield* confirm([answer], seen);
    expect(seen).toEqual([{ application, query: { _tag: 'LINKS', language: 'cs', productIds: [id(3), id(4)] } }]);
    expect(links.get(target(3).reference)).toEqual({ state: 'available', url });
    expect(links.get(target(4).reference)).toEqual(NO_ROUTE);
    expect((yield* confirm([{ _tag: 'UNAVAILABLE' }], [])).get(target(3).reference)).toEqual(TEMPORARILY_UNAVAILABLE);
  }),
);
it.effect('answers a Product asked with a package hint by its canonical, the hint not applied', () =>
  Effect.gen(function* hinted() {
    const links = yield* confirm(
      [answer],
      [],
      [
        { ...target(3), hint: id(88) },
        { ...target(4), hint: id(89) },
      ],
    );
    expect(links.get(target(3).reference)).toEqual({ navigationHint: 'not_applied', state: 'available', url });
    expect(links.get(target(4).reference)).toEqual(NO_ROUTE);
  }),
);
it.effect(
  'rejects unexpected applications, languages, duplicate and foreign targets, and deep links as canonicals',
  () =>
    Effect.gen(function* malformed() {
      for (const variation of [
        { application: { ...application, tenantId: id(7) } },
        { application: { ...application, storefrontApplicationId: id(8) } },
        { language: 'sk' },
        { links: [...answer.links, ...answer.links] },
        { links: [...answer.links, { productId: id(10), url }] },
        { links: [{ productId: id(3), url: `${url}?variant=other` }] },
      ]) {
        expect((yield* confirm([{ ...answer, ...variation }], [])).get(target(3).reference)).toEqual(
          TEMPORARILY_UNAVAILABLE,
        );
      }
    }),
);
it.effect(
  'confirms Product and Category independently for the same UUID and marks only valid omissions as no route',
  () =>
    Effect.gen(function* categories() {
      const seen: StorefrontAddressesRequest[] = [];
      const links = yield* confirm(({ query }) => ('categoryIds' in query ? categoryAnswer : answer), seen, [
        target(3),
        categoryTarget(3),
        categoryTarget(4),
      ]);
      expect(seen).toHaveLength(2);
      expect(seen).toContainEqual({
        application,
        query: { _tag: 'LINKS', categoryIds: [id(3), id(4)], language: 'cs' },
      });
      expect(seen).toContainEqual({ application, query: { _tag: 'LINKS', language: 'cs', productIds: [id(3)] } });
      expect(links.get(target(3).reference)).toEqual({ state: 'available', url });
      expect(links.get(categoryTarget(3).reference)).toEqual({ state: 'available', url: categoryUrl });
      expect(links.get(categoryTarget(4).reference)).toEqual(NO_ROUTE);
    }),
);

it.effect('keeps wrong-kind, mismatched and malformed Category replies temporary, including omitted targets', () =>
  Effect.gen(function* invalidCategories() {
    const targets = [categoryTarget(3), categoryTarget(4)];
    for (const variation of [
      { _tag: 'LINKS', links: [] },
      { application: { ...application, storefrontApplicationId: id(8) } },
      { application: { ...application, tenantId: id(7) } },
      { language: 'sk' },
      { links: [...categoryAnswer.links, ...categoryAnswer.links] },
      { links: [...categoryAnswer.links, { categoryId: id(10), url }] },
      { links: [{ categoryId: id(3), url: `${categoryUrl}?page=2` }] },
      { links: [{ categoryId: id(3), url: `${categoryUrl}/` }] },
    ]) {
      const links = yield* confirm([{ ...categoryAnswer, ...variation }], [], targets);
      for (const { reference } of targets) {
        expect(links.get(reference)).toEqual(TEMPORARILY_UNAVAILABLE);
      }
    }
  }),
);

const contentTarget = (useKey: string, scopeText = 'tenant', contentId = id(3)) => {
  const reference = `content:${contentId}/${useKey}/${scopeText}`;
  return { reference, target: Option.getOrThrow(decodeTargetReference(reference)) };
};
const mainUse = { contentId: id(3), useKey: 'about-us' };
const otherUse = { ...mainUse, useKey: 'contact' };
const contentLink = { ...mainUse, url: 'https://shop.example.test/cs/o-nas' };
const contentAnswer = { ...answer, _tag: 'CONTENT_LINKS', links: [contentLink] };

it.effect('deduplicates Tenant Content by use without lending its URL to scoped or subject-bound pages', () =>
  Effect.gen(function* contentUses() {
    const main = contentTarget(mainUse.useKey);
    const other = contentTarget(otherUse.useKey);
    const alternative = { ...mainUse, contentId: id(5) };
    const adjacent = contentTarget(alternative.useKey, 'tenant', alternative.contentId);
    const scoped = contentTarget(mainUse.useKey, 'channel:B2B');
    const subject = contentTarget(mainUse.useKey, `tenant/product:${id(4)}`);
    const seen: StorefrontAddressesRequest[] = [];
    yield* confirm([], seen, [scoped, subject]);
    expect(seen).toEqual([]);
    const links = yield* confirm([contentAnswer], seen, [main, scoped, main, other, subject, adjacent]);
    expect(seen).toEqual([
      { application, query: { _tag: 'LINKS', contentUses: [mainUse, otherUse, alternative], language: 'cs' } },
    ]);
    expect(links.get(main.reference)).toEqual({ state: 'available', url: contentLink.url });
    expect(links.get(other.reference)).toEqual(NO_ROUTE);
    expect(links.get(adjacent.reference)).toEqual(NO_ROUTE);
    for (const { reference } of [scoped, subject]) {
      expect(links.get(reference)).toEqual(TEMPORARILY_UNAVAILABLE);
    }
  }),
);

it.effect('refuses the whole Content batch on wrong-kind, foreign-use, duplicate or noncanonical replies', () =>
  Effect.gen(function* invalidContent() {
    const targets = [contentTarget(mainUse.useKey), contentTarget(otherUse.useKey)];
    for (const response of [
      { ...answer, links: [] },
      { ...contentAnswer, links: [contentLink, { ...contentLink, useKey: 'shipping' }] },
      { ...contentAnswer, links: [contentLink, contentLink] },
      { ...contentAnswer, links: [{ ...contentLink, url: `${contentLink.url}?preview=1` }] },
    ]) {
      const links = yield* confirm([response], [], targets);
      for (const { reference } of targets) {
        expect(links.get(reference)).toEqual(TEMPORARILY_UNAVAILABLE);
      }
    }
  }),
);

it.effect('deduplicates hits and bounds each Registry request', () =>
  Effect.gen(function* bounded() {
    const skipped: StorefrontAddressesRequest[] = [];
    yield* confirm([], skipped, []);
    expect(skipped).toEqual([]);
    const ids = Array.from({ length: 101 }, (_, index) => id(index + 3));
    for (const [makeTarget, response, field] of [
      [target, answer, 'productIds'],
      [categoryTarget, categoryAnswer, 'categoryIds'],
    ] as const) {
      const seen: StorefrontAddressesRequest[] = [];
      const empty = { ...response, links: [] };
      yield* confirm([empty, empty], seen, [makeTarget(3), ...ids.map((_, index) => makeTarget(index + 3))]);
      expect(seen).toEqual(
        [ids.slice(0, 100), ids.slice(100)].map((batch) => ({
          application,
          query: { _tag: 'LINKS', [field]: batch, language: 'cs' },
        })),
      );
    }
  }),
);

it.effect('selects only the requested Variant using the owner parameter, never a fallback for an exact match', () =>
  Effect.gen(function* exact() {
    const variant = Option.getOrThrow(
      linkTargetOfVariant(
        tenantId,
        { moduleId: 'commerce.catalog', resourceId: id(3), resourceType: 'commerce.catalog.product', tenantId },
        { moduleId: 'commerce.catalog', resourceId: id(5), resourceType: 'commerce.catalog.variant', tenantId },
      ),
    );
    const links = yield* confirm([{ ...answer, variantParameter: 'vyber' }], [], [target(3), variant]);
    expect(links.get(variant.reference)).toEqual({ state: 'available', url: `${url}?vyber=${id(5)}` });
    expect(links.get(target(3).reference)).toEqual({ state: 'available', url });
    expect((yield* confirm([answer], [], [variant])).get(variant.reference)).toEqual(TEMPORARILY_UNAVAILABLE);
    expect(
      (yield* confirm([{ ...answer, links: [], variantParameter: 'vyber' }], [], [variant])).get(variant.reference),
    ).toEqual(TEMPORARILY_UNAVAILABLE);
  }),
);

it.effect('keeps same-use Tenant, Channel and current storefront links distinct and excludes West', () =>
  Effect.gen(function* scopedLinks() {
    const seen: StorefrontAddressesRequest[] = [];
    const tenant = contentTarget(mainUse.useKey);
    const channel = contentTarget(mainUse.useKey, 'channel:B2C');
    const east = contentTarget(mainUse.useKey, `storefront:B2C:${application.storefrontAppId}`);
    const west = contentTarget(mainUse.useKey, 'storefront:B2C:west');
    const market = { marketId: id(7), sellingLegalEntityId: id(8) };
    const uses = [tenant, channel, east].map(({ target: page }) => ({
      ...mainUse,
      publicationScope: page.kind === 'CONTENT' ? page.scope : undefined,
    }));
    const groups = [uses.slice(0, 1), uses.slice(1)];
    const links = yield* confirm(
      groups.map((group) => ({
        ...contentAnswer,
        links: group.map((use) => ({ ...use, url: `${url}/${uses.indexOf(use)}` })),
      })),
      seen,
      [tenant, channel, east, west],
      market,
    );
    expect(seen).toEqual(
      groups.map((scopedContentUses) => ({
        application,
        query: {
          _tag: 'LINKS',
          language: 'cs',
          scopedContentUses,
          sellingLegalEntityId: market.sellingLegalEntityId,
        },
      })),
    );
    for (const [index, item] of [tenant, channel, east].entries()) {
      expect(links.get(item.reference)).toMatchObject({ state: 'available', url: `${url}/${index}` });
    }
    expect(links.get(west.reference)).toEqual(TEMPORARILY_UNAVAILABLE);
  }),
);

it.effect('isolates Registry capability refusals from other links and preserves page order', () =>
  Effect.gen(function* mixedCapabilities() {
    const tenant = contentTarget(mainUse.useKey);
    const channel = contentTarget(mainUse.useKey, 'channel:B2C');
    const missing = contentTarget(otherUse.useKey);
    const product = target(3);
    const targets = [channel, product, missing, tenant];
    for (const [tenantEnabled, scopedEnabled] of [
      [true, false],
      [false, true],
      [true, true],
      [false, false],
    ] as const) {
      const seen: StorefrontAddressesRequest[] = [];
      const links = yield* confirm(
        ({ query }) => {
          if ('productIds' in query && query.productIds !== undefined) {
            return answer;
          }
          if (!('scopedContentUses' in query) || query.scopedContentUses === undefined) {
            throw new Error('Expected exact content');
          }
          const uses = query.scopedContentUses;
          if (
            uses.some(({ publicationScope }) => !(publicationScope.kind === 'TENANT' ? tenantEnabled : scopedEnabled))
          ) {
            return { _tag: 'UNAVAILABLE' };
          }
          return {
            ...contentAnswer,
            links: uses
              .filter((use) => use.useKey === mainUse.useKey)
              .map((use) => ({ ...use, url: `${url}/${use.publicationScope.kind.toLowerCase()}` })),
          };
        },
        seen,
        targets,
        { marketId: id(7), sellingLegalEntityId: id(8) },
      );
      expect([...links]).toEqual([
        [channel.reference, scopedEnabled ? { state: 'available', url: `${url}/channel` } : TEMPORARILY_UNAVAILABLE],
        [product.reference, { state: 'available', url }],
        [missing.reference, tenantEnabled ? NO_ROUTE : TEMPORARILY_UNAVAILABLE],
        [tenant.reference, tenantEnabled ? { state: 'available', url: `${url}/tenant` } : TEMPORARILY_UNAVAILABLE],
      ]);
      expect(seen).toHaveLength(3);
    }
  }),
);
