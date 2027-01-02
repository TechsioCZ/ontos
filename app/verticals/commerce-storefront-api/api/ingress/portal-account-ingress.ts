import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  StorefrontPortalAccountSchema,
  StorefrontPortalConsentSchema,
  StorefrontPortalEnrollmentSchema,
  StorefrontPortalProfileSchema,
} from '@app/commerce-storefront-api-contracts/portal-account';
import type {
  StorefrontPortalAddressBook,
  StorefrontPortalPriceQuestion,
  StorefrontPortalPrices,
} from '@app/commerce-storefront-api-contracts/portal-account';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { CatalogPagePricesResponseSchema } from '@app/pricing-contracts/catalog-page-prices';
import type { CatalogPagePricesResponse } from '@app/pricing-contracts/catalog-page-prices';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Match, Schema } from 'effect';
import type { Types } from 'effect';
import { FetchHttpClient } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { answerWithCookies, callRealm, realmAnswer } from './portal-realm.ts';
import type { RealmCall } from './portal-realm.ts';

/*
 * Demo divergence (demo/sales-crm only): the reads of a demo storefront's shopper at the Commerce Portal realm
 * (`portal-account` of the contracts). Each is one realm read with the shopper's portal session; the realm proves it.
 */

export const portalAccountChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.portal-account',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

interface Incoming {
  readonly request: HttpServerRequest.HttpServerRequest;
}

/** One realm read, its success decoded with the route's public schema. */
const readAt =
  <Body, Encoded>(path: RealmCall['path'], schema: Parameters<typeof realmAnswer<Body, Encoded>>[2]) =>
  ({ request }: Incoming, channel: StorefrontChannelRequestContext) =>
    callRealm(channel, request, { method: 'GET', path }).pipe(
      Effect.flatMap((answer) =>
        realmAnswer(channel, answer, schema, 'read').pipe(Effect.map((body) => answerWithCookies(body, answer))),
      ),
    );

/** The account the session proves; a session the realm does not prove (or none) is an anonymous shopper. */
const readSession = ({ request }: Incoming, channel: StorefrontChannelRequestContext) =>
  callRealm(channel, request, { method: 'GET', operation: 'account.read', path: '/customer-account' }).pipe(
    Effect.flatMap((answer) =>
      answer.status === 401
        ? Effect.succeed(answerWithCookies({ state: 'anonymous' as const }, answer))
        : realmAnswer(channel, answer, StorefrontPortalAccountSchema, 'read').pipe(
            Effect.map((body) => answerWithCookies(body, answer)),
          ),
    ),
  );

/** A realm reference, of which the storefront reads only the identifier. */
const realmRef = Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('SavedAddressId')) });
const postal = Schema.Struct({
  addressLine1: Schema.String,
  addressLine2: Schema.optionalKey(Schema.String),
  city: Schema.String,
  countryCode: Schema.String,
  postalCode: Schema.String,
  region: Schema.optionalKey(Schema.String),
});
/** The realm's own address book, read as far as the public projection needs it. */
const RealmAddressBookSchema = Schema.Struct({
  addresses: Schema.Array(
    Schema.Struct({
      label: Schema.optionalKey(Schema.String),
      origin: Schema.Union([
        Schema.Struct({ kind: Schema.Literal('COMMERCE_ONLY'), postalAddress: Schema.optionalKey(postal) }),
        Schema.Struct({ kind: Schema.Literal('PARTY_BACKED') }),
      ]),
      purposes: Schema.Array(Schema.Literals(['BILLING', 'DELIVERY'])),
      revision: Schema.Int,
      savedAddressRef: realmRef,
    }),
  ),
  defaults: Schema.Struct({
    billing: Schema.optionalKey(realmRef),
    delivery: Schema.optionalKey(realmRef),
    revision: Schema.Int,
  }),
});

type RealmAddress = (typeof RealmAddressBookSchema.Type)['addresses'][number];
type PublicAddress = Types.Mutable<StorefrontPortalAddressBook['addresses'][number]>;
type PublicDefaults = Types.Mutable<StorefrontPortalAddressBook['defaults']>;

/** One saved address as the storefront reads it: its identifier and postal text, never the realm's references. */
const projectAddress = ({ label, origin, purposes, revision, savedAddressRef }: RealmAddress) => {
  const address: PublicAddress = {
    addressId: savedAddressRef.resourceId,
    purposes,
    revision,
    source: origin.kind === 'PARTY_BACKED' ? 'PARTY' : 'STOREFRONT',
  };
  if (label !== undefined) {
    address.label = label;
  }
  if (origin.kind === 'COMMERCE_ONLY' && origin.postalAddress !== undefined) {
    address.postalAddress = origin.postalAddress;
  }
  return address;
};

const projectAddressBook = ({
  addresses,
  defaults,
}: typeof RealmAddressBookSchema.Type): StorefrontPortalAddressBook => {
  const projected: PublicDefaults = { revision: defaults.revision };
  if (defaults.billing !== undefined) {
    projected.billing = defaults.billing.resourceId;
  }
  if (defaults.delivery !== undefined) {
    projected.delivery = defaults.delivery.resourceId;
  }
  return { addresses: addresses.map(projectAddress), defaults: projected };
};

const readAddresses = ({ request }: Incoming, channel: StorefrontChannelRequestContext) =>
  callRealm(channel, request, { method: 'GET', path: '/customer-address-book' }).pipe(
    Effect.flatMap((answer) =>
      realmAnswer(channel, answer, RealmAddressBookSchema, 'read').pipe(
        Effect.map((book) => answerWithCookies(projectAddressBook(book), answer)),
      ),
    ),
  );

const CATALOG_MODULE = 'commerce.catalog';

/** The page as Pricing prices it: Catalog references of the token's Tenant, in the storefront's Channel. */
const pricingPage = (
  question: StorefrontPortalPriceQuestion,
  { channel, tenantId }: StorefrontChannelRequestContext,
) => {
  const ref = (resourceType: string, resourceId: string) => ({
    moduleId: CATALOG_MODULE,
    resourceId,
    resourceType,
    tenantId,
  });
  return {
    channelId: channel,
    currencyCode: question.currencyCode,
    items: question.variants.map(({ productId, variantId }) => ({
      catalogSelection: {
        productRef: ref('commerce.catalog.product', productId),
        variantRef: ref('commerce.catalog.variant', variantId),
      },
      unitBasis: {
        quantity: question.unit.quantity,
        unitRef: ref('commerce.catalog.product-unit', question.unit.unitId),
      },
    })),
    marketId: question.marketId,
  };
};

type CatalogPagePrice = Extract<CatalogPagePricesResponse, { readonly _tag: 'CATALOG_PAGE_PRICED' }>['prices'][number];

/** The Price Group of a found Price; absent for the no-group Price. */
const priceGroupOf = (selector: Extract<CatalogPagePrice, { readonly _tag: 'PRICE_FOUND' }>['priceGroupSelector']) =>
  Match.value(selector).pipe(
    Match.discriminatorsExhaustive('kind')({
      NO_GROUP: () => ({}),
      PRICE_GROUP: ({ priceGroupRef }) => ({ priceGroupId: priceGroupRef.resourceId }),
    }),
  );

/** One variant's price for the customer, or why it has none. */
const projectPrice = (price: CatalogPagePrice) =>
  Match.value(price).pipe(
    Match.tag('PRICE_FOUND', (found) => ({
      currencyCode: found.priceRevision.monetaryAmount.currencyCode,
      netAmount: found.priceRevision.monetaryAmount.amount,
      outcome: 'PRICE_FOUND' as const,
      ...priceGroupOf(found.priceGroupSelector),
      variantId: found.catalogSelection.variantRef.resourceId,
    })),
    Match.orElse((unpriced) => ({
      outcome: unpriced._tag,
      variantId: unpriced.catalogSelection.variantRef.resourceId,
    })),
  );

/** Pricing's answer as the storefront reads it: each variant's amount, Price Group and currency, or why none. */
const projectPrices = (priced: CatalogPagePricesResponse): StorefrontPortalPrices =>
  Match.value(priced).pipe(
    Match.tagsExhaustive({
      CATALOG_PAGE_PRICED: ({ dealerDiscountBps, prices }): StorefrontPortalPrices => {
        const page = { outcome: 'PRICED', prices: prices.map(projectPrice) } as const;
        return dealerDiscountBps === undefined ? page : { ...page, dealerDiscountBps };
      },
      CURRENCY_SUPPORT_NOT_CURRENT: (): StorefrontPortalPrices => ({ outcome: 'CURRENCY_NOT_CURRENT' }),
    }),
  );

const askPrices = (
  { payload, request }: Incoming & { readonly payload: StorefrontPortalPriceQuestion },
  channel: StorefrontChannelRequestContext,
) =>
  callRealm(channel, request, {
    body: pricingPage(payload, channel),
    method: 'POST',
    path: '/catalog-page-prices',
    // `projectPrice` keeps the amount and drops the Quantity Tiers.
    pricesUse: 'amounts',
  }).pipe(
    Effect.flatMap((answer) =>
      realmAnswer(channel, answer, CatalogPagePricesResponseSchema, 'read').pipe(
        Effect.map((priced) => answerWithCookies(projectPrices(priced), answer)),
      ),
    ),
  );

export const portalAccountChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'portal-account',
  (handlers) =>
    handlers
      .handle('session', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'portal-account.session' }, readSession))
      .handle(
        'enrollment',
        publicRead(
          { channels: ['B2C'], routeKey: 'portal-account.enrollment' },
          readAt('/enrollment/current', StorefrontPortalEnrollmentSchema),
        ),
      )
      .handle(
        'profile',
        publicRead(
          { channels: ['B2C'], routeKey: 'portal-account.profile' },
          readAt('/customer-profile', StorefrontPortalProfileSchema),
        ),
      )
      .handle(
        'consent',
        publicRead(
          { channels: ['B2C'], routeKey: 'portal-account.consent' },
          readAt('/customer-consent', StorefrontPortalConsentSchema),
        ),
      )
      .handle('addresses', publicRead({ channels: ['B2C'], routeKey: 'portal-account.addresses' }, readAddresses))
      .handle('prices', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'portal-account.prices' }, askPrices)),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(portalAccountChannelEntrypoint)),
  Layer.provide(FetchHttpClient.layer),
);
