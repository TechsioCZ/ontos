import { StorefrontApplicationIdentitySchema } from '@app/storefront-url-contracts';
import { StorefrontAddressesResponseSchema } from '@app/storefront-url-contracts/storefront-addresses';
import type { StorefrontAddressesRequest } from '@app/storefront-url-contracts/storefront-addresses';
import { Duration, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  linkTargetOfProduct,
  linkTargetOfVariant,
  TEMPORARILY_UNAVAILABLE,
  NO_ROUTE,
} from '../../src/integrations/storefront-addresses/link-mapping.ts';
import { SearchConsumerCredential } from '../../src/integrations/storefront-addresses/search-consumer-credential.ts';
import {
  StorefrontAddressesLookupService,
  StorefrontAddressesLookupServiceLive,
  StorefrontLinkComposition,
  StorefrontLinkCorrelation,
} from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';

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
const url = 'https://shop.example.test/cs/produkt-a';
const answer = {
  _tag: 'LINKS',
  application,
  language: 'cs',
  links: [{ productId: id(3), url }],
  profileRevision: 1,
  revision: 1,
};
const decode = Schema.decodeUnknownSync(StorefrontAddressesResponseSchema);

const confirm = (responses: readonly unknown[], seen: StorefrontAddressesRequest[], targets = [target(3), target(4)]) =>
  Effect.gen(function* confirmPage() {
    const service = yield* StorefrontAddressesLookupService;
    return yield* service.confirm({
      deadline: Duration.seconds(1),
      language: 'cs',
      storefrontAppId: application.storefrontAppId,
      storefrontApplicationId: application.storefrontApplicationId,
      targets,
      tenantId,
    });
  }).pipe(
    Effect.provide(
      StorefrontAddressesLookupServiceLive.pipe(
        Layer.provide(
          Layer.succeed(SearchConsumerCredential, {
            read: ({ payload }) => {
              seen.push(payload);
              return Effect.succeed(decode(responses[seen.length - 1]));
            },
          }),
        ),
      ),
    ),
    Effect.updateService(StorefrontLinkComposition, () => Option.some('b'.repeat(64))),
    Effect.updateService(StorefrontLinkCorrelation, () => Option.some(id(10))),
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
it.effect('deduplicates hits and bounds each Registry request', () =>
  Effect.gen(function* bounded() {
    const seen: StorefrontAddressesRequest[] = [];
    const empty = { ...answer, links: [] };
    yield* confirm([], seen, []);
    expect(seen).toEqual([]);
    yield* confirm([empty, empty], seen, [target(3), ...Array.from({ length: 101 }, (_, index) => target(index + 3))]);
    expect(seen.map(({ query }) => (Predicate.isTagged(query, 'LINKS') ? query.productIds.length : 0))).toEqual([
      100, 1,
    ]);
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
