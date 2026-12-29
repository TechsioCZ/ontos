import { makeStorefrontProblem, StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblemCode } from '@app/commerce-storefront-api-contracts/error-catalogue';
import {
  CallLimits,
  d24PageLayer,
  D24Reader,
  RetailPriceReads,
  StorefrontOwnerFacts,
  StorefrontTokenProvider,
} from '@app/storefront-foundation/d24';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { readPurchaseFacts } from '@app/storefront-foundation/render';
import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { decodeProfile, profileInput, tenantA } from '../support/deployment.ts';
import { context, exampleBody, productId, productRef, unitId, variantId, variantRef } from '../support/page.ts';

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const isPrice = (seen: SeenRequest) =>
  seen.url.pathname.endsWith(`/variants/${variantId}/price`) && !seen.url.pathname.includes('/retail-profiles/');
const isAvailability = (seen: SeenRequest) => seen.url.pathname.endsWith(`/variants/${variantId}/availability`);
const isRetail = (seen: SeenRequest) => seen.url.pathname.includes('/retail-profiles/');
const basic = (name: string) => {
  const credential = btoa([`${name}-id`, `${name}-secret`].join(':'));
  return `Basic ${credential}`;
};
const tokenCalls = (wire: ReturnType<typeof fakeNetwork>) => wire.seen.filter(isToken);
const issued = (token: string) => json(200, { access_token: token, expires_in: 300, token_type: 'Bearer' });

const priceBody = (price: Record<string, string>) => ({
  ...exampleBody('products.price', 200, { quantity: '2' }),
  price: { authority: 'DISPLAY_ONLY', quantity: '2', unitId, variantId, ...price },
});
const pricedBody = (amount: string, quantity = '2') =>
  priceBody({
    amount,
    currencyCode: 'CZK',
    evaluatedAt: '2026-01-15T10:00:00.000Z',
    outcome: 'PRICED',
    quantity,
    taxBasis: 'PRE_TAX',
  });
const availabilityBody = (outcome: string, quantity = '2') => ({
  ...exampleBody('products.availability', 200, { quantity: '2' }),
  availability: {
    authority: 'INFORMATIONAL_ONLY',
    outcome,
    quantity,
    reservationProof: 'NOT_PROVIDED',
    unitId,
    variantId,
  },
});

type PlainProblemCode = Exclude<
  StorefrontProblemCode,
  | 'ACTION_ALREADY_COMMITTED'
  | 'ACTION_COMMIT_UNCONFIRMED'
  | 'ACTION_IDEMPOTENCY_CONFLICT'
  | 'ACTION_INVALID_INPUT'
  | 'ACTION_RATE_LIMITED'
  | 'ACTION_REVISION_CONFLICT'
  | 'ACTION_SERVICE_UNAVAILABLE'
  | 'SELECTION_REQUIRED'
>;

const problem = (code: PlainProblemCode, status: number, headers: Record<string, string> = {}) =>
  makeStorefrontProblem({ code }, 'edge-correlation').pipe(
    Effect.flatMap(Schema.encodeEffect(StorefrontProblemSchema)),
    Effect.map((body) => json(status, body, headers)),
  );

/** The identity Storefront Registry gives each application: two applications share neither of its ids. */
const identityOf = (appId: string) => ({
  storefrontAppId: appId,
  storefrontApplicationId:
    appId === 'shop-b' ? '0198c000-0000-7000-8000-00000000000b' : '0198c000-0000-7000-8000-000000000003',
  tenantId: tenantA,
});

/** One storefront application, whole: its own credentials, token cache, limits and the real owner reads over its own wire. */
const application = (name: string, network: ReturnType<typeof fakeNetwork>, appId: string) => {
  const profile = decodeProfile(profileInput({ application: identityOf(appId) }));
  const deployment = Layer.succeed(StorefrontDeployment, {
    credentials: { clientId: Redacted.make(`${name}-id`), clientSecret: Redacted.make(`${name}-secret`) },
    profile,
  });
  const base = Layer.merge(network.layer, deployment);
  const tokens = StorefrontTokenProvider.layer.pipe(Layer.provide(base));
  const reader = D24Reader.layer.pipe(Layer.provide(Layer.mergeAll(base, tokens, CallLimits.layer)));
  const facts = StorefrontOwnerFacts.layer.pipe(Layer.provide(Layer.merge(base, reader)));
  const retail = RetailPriceReads.layer.pipe(Layer.provide(Layer.merge(base, reader)));
  return Layer.mergeAll(facts, retail, d24PageLayer(8, `page-${name}`), Digest.layerWebCrypto);
};

const purchase = (quantity: string, appId = 'reference-shop') => ({
  context: context({ application: identityOf(appId) }),
  productRef: productRef(),
  quantity,
  unitId,
  variantRef: variantRef(),
});

const factsOf = (layer: ReturnType<typeof application>, quantity = '2', appId = 'reference-shop') =>
  Effect.flatMap(Layer.build(layer), (services) =>
    Effect.provideContext(readPurchaseFacts(purchase(quantity, appId)).pipe(Effect.map(Option.getOrThrow)), services),
  );

// P6: through the real client, a priced answer is the total for the quantity, and the five others have no amount
it.effect('reads PRICED 120 CZK for 3 pieces before tax through the real client, as the total and nothing more', () =>
  Effect.gen(function* priced() {
    const network = fakeNetwork([
      [isToken, issued('token-1')],
      [isPrice, json(200, pricedBody('120', '3'))],
      [isAvailability, json(200, availabilityBody('INDETERMINATE', '3'))],
    ]);
    const facts = yield* factsOf(application('app-a', network, 'reference-shop'), '3');
    expect(facts.price).toEqual({ amount: '120', currencyCode: 'CZK', kind: 'PRICED' });
    expect(facts.quantity).toBe('3');
    expect(facts.availability).toEqual({ kind: 'INDETERMINATE' });
    // The ask was the exact purchase, and no read carried a customer session or the browser's origin.
    const asked = network.seen.find(isPrice);
    expect(asked?.url.searchParams.get('quantity')).toBe('3');
    expect(asked?.url.searchParams.get('unitId')).toBe(unitId);
    expect(asked?.headers['ontos-customer-session']).toBeUndefined();
    expect(asked?.headers['origin']).toBeUndefined();
  }),
);

it.effect('reads each of the six outcomes of Pricing through the real client and gives only PRICED an amount', () =>
  Effect.gen(function* six() {
    const bodies = [
      ['PRICED', pricedBody('24.90')],
      ...(['NO_PRICE', 'INDETERMINATE', 'STALE', 'CONFIGURATION_ERROR', 'CONFLICT'] as const).map(
        (outcome) => [outcome, priceBody({ outcome })] as const,
      ),
    ] as const;
    for (const [outcome, body] of bodies) {
      const network = fakeNetwork([
        [isToken, issued('token-1')],
        [isPrice, json(200, body)],
        [isAvailability, json(200, availabilityBody('AVAILABLE'))],
      ]);
      const facts = yield* factsOf(application('app-a', network, 'reference-shop'));
      expect(facts.price.kind).toBe(outcome);
      expect('amount' in facts.price).toBe(outcome === 'PRICED');
      expect(facts.availability).toEqual({ kind: 'AVAILABLE' });
    }
  }),
);

// P7: every problem and every transport failure of the price read is a failure of the read, not a price outcome
it.effect(
  'turns the problems and the transport failures of the price read into failure classes, never into NO_PRICE',
  () =>
    Effect.gen(function* problems() {
      const cases: readonly (readonly [string, Response, string])[] = [
        ['rate limited', yield* problem('REQUEST_LIMIT_EXCEEDED', 429, { 'retry-after': '30' }), 'RATE_LIMITED'],
        ['owner unavailable', yield* problem('PRODUCT_DATA_UNAVAILABLE', 503), 'OUTAGE'],
        ['verification unavailable', yield* problem('ASSORTMENT_VERIFICATION_UNAVAILABLE', 503), 'OUTAGE'],
        ['not visible', yield* problem('PRODUCT_NOT_FOUND_OR_VISIBLE', 404), 'REFUSED'],
        ['market selection required', yield* problem('MARKET_SELECTION_REQUIRED', 409), 'REFUSED'],
        ['market unavailable', yield* problem('MARKET_UNAVAILABLE_FOR_SELECTION', 422), 'REFUSED'],
        ['an application fault', yield* problem('STOREFRONT_NOT_PERMITTED', 403), 'OUTAGE'],
        ['an answer off the contract', json(200, { price: 'twelve' }), 'OUTAGE'],
        ['a gateway failure', new Response('bad gateway', { status: 502 }), 'OUTAGE'],
      ];
      for (const [name, response, reason] of cases) {
        const network = fakeNetwork([
          [isToken, issued('token-1')],
          [isPrice, response],
          [isAvailability, json(200, availabilityBody('AVAILABLE'))],
        ]);
        const facts = yield* factsOf(application('app-a', network, 'reference-shop'));
        expect(facts.price, name).toEqual({ kind: 'NOT_READ', reason });
        // The other read is its own: the availability still stands.
        expect(facts.availability, name).toEqual({ kind: 'AVAILABLE' });
      }
    }),
);

it.effect('shows no availability of a read that failed and no price of the one that did not', () =>
  Effect.gen(function* apart() {
    const network = fakeNetwork([
      [isToken, issued('token-1')],
      [isPrice, json(200, pricedBody('24.90'))],
      [isAvailability, yield* problem('PRODUCT_DATA_UNAVAILABLE', 503)],
    ]);
    const facts = yield* factsOf(application('app-a', network, 'reference-shop'));
    expect(facts.price).toMatchObject({ kind: 'PRICED' });
    expect(facts.availability).toEqual({ kind: 'NOT_READ', reason: 'OUTAGE' });
  }),
);

// Acceptance delta: two applications of one shared code, with their own credentials, never share an answer
it.effect('keeps two applications of the same code apart: own credentials, own token, own answer, nothing reused', () =>
  Effect.gen(function* isolated() {
    const wireOf = (token: string, amount: string) =>
      fakeNetwork([
        [isToken, issued(token)],
        [isPrice, json(200, pricedBody(amount))],
        [isAvailability, json(200, availabilityBody('AVAILABLE'))],
      ]);
    const wireA = wireOf('token-of-a', '10');
    const wireB = wireOf('token-of-b', '20');
    const appA = application('app-a', wireA, 'shop-a');
    const appB = application('app-b', wireB, 'shop-b');
    const a1 = yield* factsOf(appA, '2', 'shop-a');
    const b1 = yield* factsOf(appB, '2', 'shop-b');
    const a2 = yield* factsOf(appA, '2', 'shop-a');
    expect(a1.price).toMatchObject({ amount: '10' });
    expect(b1.price).toMatchObject({ amount: '20' });
    expect(a2.price).toMatchObject({ amount: '10' });
    expect(tokenCalls(wireA).every((seen) => seen.headers['authorization'] === basic('app-a'))).toBe(true);
    expect(tokenCalls(wireB).every((seen) => seen.headers['authorization'] === basic('app-b'))).toBe(true);
    // Each application's price reads carry only its own token, and nothing of the other's reached the other's wire.
    expect(wireA.seen.filter(isPrice).every((seen) => seen.headers['authorization'] === 'Bearer token-of-a')).toBe(
      true,
    );
    expect(wireB.seen.filter(isPrice).every((seen) => seen.headers['authorization'] === 'Bearer token-of-b')).toBe(
      true,
    );
    expect(JSON.stringify(wireA.seen)).not.toContain('token-of-b');
    expect(JSON.stringify(wireB.seen)).not.toContain('token-of-a');
    // Nothing was answered from a memory: every read of the same purchase went to its own wire again.
    expect(wireA.seen.filter(isPrice)).toHaveLength(2);
    expect(wireB.seen.filter(isPrice)).toHaveLength(1);
    expect(productId).toBeDefined();
  }),
);

// Acceptance delta: a request of one application is never answered with the other's credentials
it.effect('refuses the context of one application on the reader of the other and reads nothing', () =>
  Effect.gen(function* foreign() {
    const wire = fakeNetwork([
      [isToken, issued('token-of-a')],
      [isPrice, json(200, pricedBody('10'))],
      [isAvailability, json(200, availabilityBody('AVAILABLE'))],
    ]);
    const facts = yield* factsOf(application('app-a', wire, 'shop-a'), '2', 'shop-b');
    expect(facts.price).toEqual({ kind: 'NOT_READ', reason: 'OUTAGE' });
    expect(facts.availability).toEqual({ kind: 'NOT_READ', reason: 'OUTAGE' });
    expect(wire.seen).toEqual([]);
  }),
);

// P4: through the real client, a refused session leaves a signed-in visitor with no price and no public read is made
it.effect('answers a refused Retail session with no price and never asks the public price read', () =>
  Effect.gen(function* retail() {
    const profileId = '77777777-7777-4777-8777-777777777777';
    const refusals = [
      ['CUSTOMER_SESSION_INVALID', 401, 'SESSION_REFUSED'],
      ['PROFILE_ACCESS_DENIED', 403, 'REFUSED'],
      ['CUSTOMER_DATA_UNAVAILABLE', 503, 'OUTAGE'],
    ] as const;
    for (const [code, status, reason] of refusals) {
      const network = fakeNetwork([
        [isToken, issued('token-1')],
        [isRetail, yield* problem(code, status)],
        [isPrice, json(200, pricedBody('10'))],
        [isAvailability, json(200, availabilityBody('AVAILABLE'))],
      ]);
      const facts = yield* readPurchaseFacts({
        ...purchase('2'),
        customerSession: Redacted.make('session-reference-1'),
        retailProfileId: profileId,
      }).pipe(
        Effect.map(Option.getOrThrow),
        Effect.provideContext(yield* Layer.build(application('app-a', network, 'reference-shop'))),
      );
      expect(facts.price, code).toEqual({ kind: 'NOT_READ', reason });
      expect(network.seen.filter(isPrice), code).toHaveLength(0);
      expect(network.seen.find(isRetail)?.headers['ontos-customer-session']).toBe('session-reference-1');
      // The availability is public and carries no session.
      expect(network.seen.find(isAvailability)?.headers['ontos-customer-session']).toBeUndefined();
    }
  }),
);
