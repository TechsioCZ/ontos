import { decodeRouteLimit } from '@app/commerce-storefront-api-contracts/deployment';
import { Effect, Exit, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { Headers, HttpServerRequest } from 'effect/http';

import {
  ChannelAdmissionRejected,
  admitChannelBodyLength,
  admitChannelRequestHeaders,
  channelBodyLimit,
} from '../../api/ingress/channel-admission.ts';
import { ChannelRequestIdentity } from '../../api/ingress/request-identity-seam.ts';
import { sanitizeChannelDefect } from '../../api/ingress/http-error-seam.ts';
import {
  ChannelRouteLimitsSchema,
  channelRouteOwnerAttempts,
  channelRoutes,
} from '../../api/ingress/channel-routes.ts';
import type { ChannelRouteKey } from '../../api/ingress/channel-routes.ts';

const routeKeys = Struct.keys(channelRoutes);

const pageOwners = [
  'commerce.storefront-registry.api.current-storefront-application',
  'commerce.customer-context.api.market-bootstrap-resolution',
  'commerce.storefront-registry.api.storefront-application-hosts',
  'commerce.assortment.api.storefront-product-visibility',
  'commerce.catalog.api.customer-product-detail',
  'commerce.content.api.published-content',
  'commerce.assortment.api.storefront-product-listing',
  'commerce.catalog.api.customer-product-page',
];

const contentListOwners = [...pageOwners, 'commerce.content.api.published-content-set'];
const localizedProductOwners = [
  ...pageOwners,
  'commerce.customer-context.api.storefront-purchasing-context',
  'commerce.catalog.api.quantity-preparation',
  'commerce.pricing.api.current-pricing-decision',
  'commerce.availability.api.current-availability',
];

const pricePageOwners = [
  'commerce.storefront-registry.api.current-storefront-application',
  'commerce.assortment.api.storefront-product-listing',
  'commerce.catalog.api.product-page',
  'commerce.customer-context.api.storefront-purchasing-context',
  'commerce.customer-context.api.portal-auth.catalog-page-prices',
  'commerce.catalog.api.quantity-preparation',
  'commerce.catalog.api.catalog-tax-category',
  'commerce.pricing.api.public-offer-price',
  'commerce.tax.api.public-gross-price',
];

/** How many owner calls a route may make, including the storefront registration read. */
const maximumOwnerCalls = (routeKey: string): number => {
  if (routeKey === 'storefront-catalog-reads.prices') {
    return pricePageOwners.length;
  }
  if (routeKey === 'products.detail') {
    return localizedProductOwners.length;
  }
  if (routeKey === 'contents.list') {
    return contentListOwners.length;
  }
  if (routeKey === 'contents.read') {
    return pageOwners.length;
  }
  // A priced or stocked listing also asks Customer Context and Pricing or Availability.
  if (routeKey === 'search.list') {
    return 7;
  }
  // A stocked Full Search also asks Customer Context and Availability.
  if (routeKey === 'search.full') {
    return 5;
  }
  // The routes about an exact purchase also ask for its purchasing context, availability or price.
  if (['products.availability', 'retail-product-price.read'].includes(routeKey)) {
    return 7;
  }
  // The visitor's price also asks Catalog, Pricing and Tax what it is with Tax.
  if (['products.b2b-price', 'products.price'].includes(routeKey)) {
    return 9;
  }
  // A Cart request composes its holder, the Cart's current revision and the purchase-purpose context, asks every owner
  // for its evidence of the exact candidate (Catalog, Customer Context's Quantity, Currency and Payment Terms, Assortment,
  // Availability, Pricing) and has the Cart verify it, then decide the Checkout entry, before the Cart acts (ADR-0041).
  // A signed-in customer also enters at each of the four owners that decide for the customer, once (E29 Q2).
  // A signed-in candidate that holds a Voucher choice is also entered at Promotion and confirmed there (E29, #1957).
  // A candidate that holds a Voucher choice is also asked TAX's GROSS basis between its two Pricing hops (PO decision H4).
  // A choice route also asks Promotion which Voucher a typed code identifies (#1957).
  if (routeKey === 'cart-changes.set-choice') {
    return 28;
  }
  // A versioned change also asks the Cart whether it already recorded the very request, before it judges a repeat (#1973).
  if (['cart-changes.change', 'cart-changes.confirm-price', 'cart-changes.remove'].includes(routeKey)) {
    return 27;
  }
  if (routeKey.startsWith('carts.') || routeKey.startsWith('cart-changes.')) {
    return 26;
  }
  // Checkout rests on the Cart read's owners and then asks the Cart's one `checkout` Action (E33 #2168–#2171).
  if (routeKey.startsWith('checkout.') || routeKey.startsWith('checkout-changes.')) {
    return 25;
  }
  // A revocation states the grant from the owner's list before the record lookup and the Action.
  if (routeKey === 'counterparty-access-change.revoke') {
    return 5;
  }
  // Content about a Product asks Assortment and Catalog about it first, and Assortment about the Products it names.
  if (routeKey === 'contents.product-read' || routeKey === 'contents.variant-read') {
    return 7;
  }
  return 4;
};

const rejection = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) => (Schema.is(ChannelAdmissionRejected)(failure) ? failure.code : failure)),
  );

const rejectsLimits = (input: Schema.Json) =>
  Effect.exit(Schema.decodeUnknownEffect(ChannelRouteLimitsSchema)(input, { onExcessProperty: 'error' })).pipe(
    Effect.map(Exit.isFailure),
  );

describe('Commerce Storefront route table', () => {
  it('declares a Channel and a bounded owner fan-out for every route', () => {
    for (const routeKey of routeKeys) {
      const { channels, ownerCalls } = channelRoutes[routeKey];
      expect(channels.length).toBeGreaterThan(0);
      expect(ownerCalls[0]).toBe('commerce.storefront-registry.api.current-storefront-application');
      expect(ownerCalls.length).toBeLessThanOrEqual(maximumOwnerCalls(routeKey));
    }
  });

  it('restricts context to market selection, the binding and the owners that establish public visibility', () => {
    expect(channelRoutes['storefront-catalog-reads.prices'].ownerCalls).toStrictEqual(pricePageOwners);
    expect(channelRoutes['context.read'].ownerCalls).toStrictEqual(pageOwners.slice(0, 2));
    expect(channelRoutes['products.detail'].ownerCalls).toStrictEqual(localizedProductOwners);
    expect(channelRoutes['contents.list'].ownerCalls).toStrictEqual(contentListOwners);
    expect(channelRoutes['contents.read'].ownerCalls).toStrictEqual(pageOwners);
    expect(channelRoutes['context.read'].form).toBe('publicRead');
  });

  it('keeps Retail profile and anonymous Product and Content routes B2C only and Counterparty and invitation routes B2B only', () => {
    for (const routeKey of routeKeys) {
      const { channels, form } = channelRoutes[routeKey];
      // The anonymous answers of a public B2B Channel are their own routes, and only read.
      if (routeKey.startsWith('products.b2b-')) {
        expect(channels).toEqual(['B2B']);
        expect(form).toBe('publicRead');
      } else if (
        routeKey.startsWith('retail-') ||
        routeKey === 'storefront-catalog-reads.product-facts' ||
        routeKey === 'storefront-catalog-reads.prices' ||
        routeKey === 'storefront-catalog-reads.product-groups' ||
        routeKey === 'storefront-catalog-reads.stock' ||
        // A product feed carries public B2C prices, so only a B2C storefront builds one and records its run.
        routeKey === 'storefront-orders.record-feed-run' ||
        routeKey.startsWith('products.') ||
        routeKey.startsWith('contents.') ||
        routeKey.startsWith('customer-enrollment') ||
        // Demo divergence: the demo storefronts' Commerce Portal realm routes serve B2C storefronts only, except the
        // session, its sign-in and sign-out and the signed-in prices, which the AKROS B2B storefront also uses.
        (routeKey.startsWith('portal-account') &&
          ![
            'portal-account-changes.sign-in',
            'portal-account-changes.sign-out',
            'portal-account.prices',
            'portal-account.session',
          ].includes(routeKey))
      ) {
        expect(channels).toEqual(['B2C']);
      } else if (routeKey.startsWith('counterparty') || routeKey.startsWith('invitation-')) {
        // an invitation is accepted on a B2B storefront of the inviting company
        expect(channels).toEqual(['B2B']);
      } else {
        // The market context, the signed-in customer's own subjects and Search (a Guest of B2C or the buyer of one
        // company on B2B) answer both Channels, and change nothing.
        expect(channels).toEqual(['B2C', 'B2B']);
        expect(form).not.toBe('customerAction');
      }
    }
  });

  it.effect('requires configured limits for every route and offers no default', () =>
    Effect.gen(function* requiredLimits() {
      const limits = Object.fromEntries(
        routeKeys.map((routeKey) => [
          routeKey,
          { deadlineMillis: 1, maxBodyBytes: 0, maxOwnerAttempts: channelRouteOwnerAttempts(routeKey) },
        ]),
      );
      const { 'me.read': mine, ...withoutOne } = limits;
      expect(yield* rejectsLimits(limits)).toBe(false);
      expect(yield* rejectsLimits(withoutOne)).toBe(true);
      expect(yield* rejectsLimits({ ...limits, 'unknown.read': { ...limits['context.read'] } })).toBe(true);
      expect(yield* rejectsLimits({ ...limits, 'me.read': { ...mine, deadlineMillis: 0 } })).toBe(true);
      expect(yield* rejectsLimits({ ...limits, 'me.read': { ...mine, maxBodyBytes: -1 } })).toBe(true);
      // The attempt budget cannot be smaller than the declared owner calls of the route.
      expect(yield* rejectsLimits({ ...limits, 'me.read': { ...mine, maxOwnerAttempts: 1 } })).toBe(true);
      expect(channelRouteOwnerAttempts('search.list')).toBe(9);
      for (const maxOwnerAttempts of [9, 3, 2]) {
        const search = { ...limits['search.list'], maxOwnerAttempts };
        expect(yield* rejectsLimits({ ...limits, 'search.list': search })).toBe(maxOwnerAttempts < 3);
        expect(Exit.isFailure(yield* Effect.exit(decodeRouteLimit('search.list')(search)))).toBe(maxOwnerAttempts < 3);
      }
      // Full Search and suggestions may be deployed with Registry, proof and Search attempts: a Guest-only budget would
      // refuse every business buyer. A stocked Full Search needs 5 and refuses below it when asked.
      for (const routeKey of ['search.full', 'search.suggestions'] as const) {
        expect(channelRouteOwnerAttempts(routeKey)).toBe(routeKey === 'search.full' ? 5 : 3);
        for (const maxOwnerAttempts of [3, 2]) {
          const search = { ...limits[routeKey], maxOwnerAttempts };
          expect(yield* rejectsLimits({ ...limits, [routeKey]: search })).toBe(maxOwnerAttempts < 3);
          expect(Exit.isFailure(yield* Effect.exit(decodeRouteLimit(routeKey)(search)))).toBe(maxOwnerAttempts < 3);
        }
      }
      // The Product list's budget covers its whole candidate scan, not one call of each declared owner.
      const list = { ...limits['products.list'], maxOwnerAttempts: channelRouteOwnerAttempts('products.list') - 1 };
      expect(yield* rejectsLimits({ ...limits, 'products.list': list })).toBe(true);
    }),
  );
});

const admit = (routeKey: ChannelRouteKey, headers: Readonly<Record<string, string>>) =>
  admitChannelRequestHeaders(routeKey, Headers.fromInput(headers));

/** A streamed body that records how many chunks were pulled from it. */
const streamedRequest = (chunks: number, headers: Readonly<Record<string, string>> = {}) => {
  const pulled = { count: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        if (pulled.count === chunks) {
          controller.close();
          return;
        }
        pulled.count += 1;
        controller.enqueue(new Uint8Array(4));
      },
    },
    { highWaterMark: 0 },
  );
  const init: RequestInit & { readonly duplex: 'half' } = { body, duplex: 'half', headers, method: 'POST' };
  return { pulled, request: HttpServerRequest.fromWeb(new Request('https://edge.invalid/probe', init)) };
};

const readBody = Effect.gen(function* readBodyLength() {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return (yield* request.arrayBuffer).byteLength;
});

const declaredLength = (declared: string) =>
  admitChannelBodyLength(8, Headers.fromInput({ 'content-length': declared }));

const limited = <Value, Failure>(
  request: HttpServerRequest.HttpServerRequest,
  read: Effect.Effect<Value, Failure, HttpServerRequest.HttpServerRequest>,
) =>
  read.pipe(
    sanitizeChannelDefect('me.read'),
    Effect.provideContext(channelBodyLimit(8)),
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.provideService(ChannelRequestIdentity, { correlationId: 'support-42' }),
  );

describe('Commerce Storefront header admission', () => {
  it.effect('selects only a Channel the route declares', () =>
    Effect.gen(function* channelSelection() {
      expect(yield* admit('retail-profile.read', { 'ontos-channel': 'B2C' })).toEqual({ channel: 'B2C' });
      expect(yield* rejection(admit('retail-profile.read', { 'ontos-channel': 'B2B' }))).toBe(
        'STOREFRONT_CHANNEL_FORBIDDEN',
      );
      expect(yield* rejection(admit('counterparty-profile.read', { 'ontos-channel': 'B2C' }))).toBe(
        'STOREFRONT_CHANNEL_FORBIDDEN',
      );
      for (const headers of [{}, { 'ontos-channel': 'b2c' }, { 'ontos-channel': 'B2C, B2B' }]) {
        expect(yield* rejection(admit('context.read', headers))).toBe('REQUEST_INVALID');
      }
    }),
  );

  it.effect('reads no Guest session on a public B2B route, which issues none', () =>
    Effect.gen(function* publicB2bGuestSession() {
      const headers = { 'ontos-channel': 'B2B', 'ontos-guest-session': 'not-a-session' };
      expect(yield* admit('products.b2b-price', headers)).toEqual({ channel: 'B2B' });
    }),
  );

  it.effect('requires a usable idempotency key for a change only', () =>
    Effect.gen(function* idempotencyKey() {
      const action = 'retail-address-book.add';
      expect(yield* admit(action, { 'idempotency-key': 'intent-1', 'ontos-channel': 'B2C' })).toEqual({
        channel: 'B2C',
        idempotencyKey: 'intent-1',
      });
      expect(yield* rejection(admit(action, { 'ontos-channel': 'B2C' }))).toBe('ACTION_IDEMPOTENCY_KEY_REQUIRED');
      for (const invitation of ['counterparty-invitation.create', 'counterparty-invitation.deliver'] as const) {
        expect(yield* rejection(admit(invitation, { 'ontos-channel': 'B2B' }))).toBe('ACTION_IDEMPOTENCY_KEY_REQUIRED');
      }
      expect(yield* rejection(admit(action, { 'idempotency-key': 'x'.repeat(201), 'ontos-channel': 'B2C' }))).toBe(
        'REQUEST_INVALID',
      );
      expect(yield* admit('context.read', { 'idempotency-key': 'ignored', 'ontos-channel': 'B2B' })).toEqual({
        channel: 'B2B',
      });
    }),
  );
});

describe('Commerce Storefront body limit', () => {
  it.effect('admits a body within the limit', () =>
    Effect.gen(function* withinLimit() {
      const { request } = streamedRequest(2);
      expect(yield* limited(request, readBody)).toBe(8);
    }),
  );

  it.effect('refuses a declared oversize or unreadable length from the headers alone', () =>
    Effect.gen(function* declaredLengthOnly() {
      expect(yield* rejection(declaredLength('9'))).toBe('REQUEST_TOO_LARGE');
      expect(yield* rejection(declaredLength('-1'))).toBe('REQUEST_INVALID');
      expect(yield* declaredLength('8')).toBeUndefined();
      expect(yield* admitChannelBodyLength(8, Headers.empty)).toBeUndefined();
    }),
  );

  it.effect('does not pull a body whose declared length is over the limit', () =>
    Effect.gen(function* declaredOversize() {
      const { pulled, request } = streamedRequest(100, { 'content-length': '400' });
      const problem = yield* Effect.flip(limited(request, Effect.orDie(readBody)));
      expect(problem).toMatchObject({ code: 'REQUEST_TOO_LARGE', status: 413 });
      expect(pulled.count).toBe(0);
    }),
  );

  it.effect('stops an undeclared oversize body before buffering it all', () =>
    Effect.gen(function* streamedOversize() {
      const { pulled, request } = streamedRequest(100);
      // HttpApi payload decoding turns a body failure into a defect.
      const problem = yield* Effect.flip(limited(request, Effect.orDie(readBody)));
      expect(problem).toMatchObject({ code: 'REQUEST_TOO_LARGE', correlationId: 'support-42', status: 413 });
      expect(pulled.count).toBeLessThanOrEqual(3);
    }),
  );
});
