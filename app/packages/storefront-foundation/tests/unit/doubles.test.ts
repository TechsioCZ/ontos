import { expect, it } from 'effect-rstest';

import { StorefrontLinks } from '@app/storefront-foundation/address';
import { HostAdmission } from '@app/storefront-foundation/host';
import { DisclosureGate, OwnerUnavailableError, ProductFacts } from '@app/storefront-foundation/resolution';
import {
  disclosureGateDouble,
  hostAdmissionDouble,
  productFactsDouble,
  storefrontLinksDouble,
} from '@app/storefront-foundation/testing';
import {
  AddressRevisionSchema,
  NormalizedHostSchema,
  CanonicalPublicUrlSchema,
  StorefrontRequestContextSchema,
} from '@app/storefront-url-contracts';
import { Effect, Layer, Option, Schema } from 'effect';

const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId: '0198c000-0000-7000-8000-000000000001',
};
const host = NormalizedHostSchema.make('shop.example.test');
const target = { kind: 'HOMEPAGE' } as const;
const requestContext = Schema.decodeUnknownSync(StorefrontRequestContextSchema)({
  application,
  channel: 'B2C',
  host,
  language: 'cs',
});
it.effect('admits no host unless told to', () =>
  Effect.gen(function* emptyHosts() {
    const hosts = yield* HostAdmission;
    expect(yield* hosts.resolve(host)).toEqual({ outcome: 'UNKNOWN_HOST' });
  }).pipe(Effect.provide(hostAdmissionDouble())),
);

it.effect('disclose nothing by default and keep an outage apart from a refusal', () =>
  Effect.gen(function* ownerDoubles() {
    const gate = yield* DisclosureGate;
    expect(yield* gate.check({ context: requestContext, target })).toEqual({ outcome: 'NOT_DISCLOSED' });
    const products = yield* ProductFacts;
    const failure = yield* Effect.flip(
      products.read({
        context: requestContext,
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: '0198c000-0000-7000-8000-000000000002',
          resourceType: 'commerce.catalog.product',
          tenantId: application.tenantId,
        },
      }),
    );
    expect(Schema.is(OwnerUnavailableError)(failure)).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        disclosureGateDouble(),
        productFactsDouble(Effect.fail(new OwnerUnavailableError({ reason: 'Test outage' }))),
      ),
    ),
  ),
);

it.effect('answer no URL in a language that has none', () =>
  Effect.gen(function* linkDouble() {
    const links = yield* StorefrontLinks;
    expect(yield* links.canonicalUrl(target, 'cs')).toEqual(
      Option.some({ revision: AddressRevisionSchema.make(3), url: 'https://shop.example.test/cs' }),
    );
    expect(Option.isNone(yield* links.canonicalUrl(target, 'en'))).toBe(true);
    expect((yield* links.alternates(target)).candidates).toHaveLength(1);
  }).pipe(
    Effect.provide(
      storefrontLinksDouble({
        links: [
          {
            language: 'cs',
            revision: AddressRevisionSchema.make(3),
            target,
            url: CanonicalPublicUrlSchema.make('https://shop.example.test/cs'),
          },
        ],
      }),
    ),
  ),
);
