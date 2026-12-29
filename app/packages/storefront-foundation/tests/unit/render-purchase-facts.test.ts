import { StorefrontPriceSchema } from '@app/commerce-storefront-api-contracts/price';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import type { StorefrontProductAvailability } from '@app/commerce-storefront-api-contracts/products';
import { RetailPriceReads } from '@app/storefront-foundation/d24';
import type { RetailPriceAnswer } from '@app/storefront-foundation/d24';
import {
  AvailabilityFacts,
  OwnerCapabilityMissingError,
  OwnerConfigurationError,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
  PriceFacts,
} from '@app/storefront-foundation/resolution';
import type { OwnerAnswer, OwnerFactsError } from '@app/storefront-foundation/resolution';
import { purchaseScopeOf, readPurchaseFacts } from '@app/storefront-foundation/render';
import type { PurchaseRead } from '@app/storefront-foundation/render';
import { Effect, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { disclosed, productRef, requestContext, uuid, variantRef } from './support/routing-fixtures.ts';

const unitId = uuid(900);
const profileId = uuid(777);
const variant = 20;

const priceOf = (
  outcome: StorefrontPrice['outcome'],
  over: {
    readonly amount?: string;
    readonly quantity?: string;
    readonly unit?: string;
    readonly variant?: number;
  } = {},
): StorefrontPrice =>
  Schema.decodeUnknownSync(StorefrontPriceSchema)({
    authority: 'DISPLAY_ONLY',
    quantity: over.quantity ?? '1',
    unitId: over.unit ?? unitId,
    variantId: uuid(over.variant ?? variant),
    ...(outcome === 'PRICED'
      ? {
          amount: over.amount ?? '24.90',
          currencyCode: 'CZK',
          evaluatedAt: '2026-01-15T10:00:00.000Z',
          outcome,
          taxBasis: 'PRE_TAX',
        }
      : { outcome }),
  });

const availabilityOf = (
  outcome: StorefrontProductAvailability['outcome'],
  over: { readonly quantity?: string; readonly variant?: number } = {},
): StorefrontProductAvailability => ({
  authority: 'INFORMATIONAL_ONLY',
  outcome,
  quantity: over.quantity ?? '1',
  reservationProof: 'NOT_PROVIDED',
  unitId,
  variantId: uuid(over.variant ?? variant),
});

type PriceReply = Effect.Effect<OwnerAnswer<StorefrontPrice>, OwnerFactsError>;
type AvailabilityReply = Effect.Effect<OwnerAnswer<StorefrontProductAvailability>, OwnerFactsError>;

interface World {
  readonly availability?: AvailabilityReply;
  readonly price?: PriceReply;
  /** What the Retail owner answers; none means no Retail capability is wired at all. */
  readonly retail?: Effect.Effect<RetailPriceAnswer, OwnerFactsError>;
}

const counted = <A, E>(counter: Ref.Ref<number>, reply: Effect.Effect<A, E>) =>
  Effect.andThen(
    Ref.update(counter, (n) => n + 1),
    reply,
  );

/** The owner ports, counting every read each made: a read that must not happen is a counter that stays at zero. */
const worldOf = (world: World) =>
  Effect.gen(function* build() {
    const publicPrice = yield* Ref.make(0);
    const publicAvailability = yield* Ref.make(0);
    const retailPrice = yield* Ref.make(0);
    const retailReply = world.retail;
    const layer = Layer.mergeAll(
      Digest.layerWebCrypto,
      Layer.succeed(PriceFacts, {
        read: () => counted(publicPrice, world.price ?? Effect.succeed(disclosed(priceOf('PRICED')))),
      }),
      Layer.succeed(AvailabilityFacts, {
        read: () =>
          counted(publicAvailability, world.availability ?? Effect.succeed(disclosed(availabilityOf('AVAILABLE')))),
      }),
      retailReply === undefined
        ? Layer.empty
        : Layer.succeed(RetailPriceReads, { read: () => counted(retailPrice, retailReply) }),
    );
    return { publicAvailability, publicPrice, retailPrice, services: yield* Layer.build(layer) };
  });

const ask = (over: Partial<PurchaseRead> = {}): PurchaseRead => ({
  context: requestContext(),
  productRef: productRef(10),
  quantity: '1',
  unitId,
  variantRef: variantRef(variant),
  ...over,
});

const read = (world: World, purchase: PurchaseRead = ask()) =>
  Effect.gen(function* run() {
    const owners = yield* worldOf(world);
    const facts = yield* readPurchaseFacts(purchase).pipe(Effect.provideContext(owners.services));
    const counts = {
      publicAvailability: yield* Ref.get(owners.publicAvailability),
      publicPrice: yield* Ref.get(owners.publicPrice),
      retailPrice: yield* Ref.get(owners.retailPrice),
    };
    return { counts, facts: Option.getOrThrow(facts) };
  });

const session = Redacted.make('session-reference-1');

const scopeOf = (visitor: Parameters<typeof purchaseScopeOf>[0]) =>
  Effect.flatMap(Layer.build(Digest.layerWebCrypto), (crypto) =>
    Effect.provideContext(purchaseScopeOf(visitor), crypto),
  );

// P6: only PRICED has an amount, and it is the total of the quantity asked, as the owner wrote it
it.effect('keeps a priced answer as the total of the quantity asked, before tax, with nothing computed', () =>
  Effect.gen(function* priced() {
    const { facts } = yield* read(
      { price: Effect.succeed(disclosed(priceOf('PRICED', { amount: '120', quantity: '3' }))) },
      ask({ quantity: '3' }),
    );
    expect(facts.quantity).toBe('3');
    expect(facts.price).toEqual({ amount: '120', currencyCode: 'CZK', kind: 'PRICED' });
    // No unit price, no division, no rounding: the exact string is the only number there is.
    expect(JSON.stringify(facts)).not.toContain('40');
  }),
);

it.effect('keeps an exact decimal amount as written', () =>
  Effect.gen(function* exact() {
    const { facts } = yield* read({
      price: Effect.succeed(disclosed(priceOf('PRICED', { amount: '123456789012345678.123456789' }))),
    });
    expect(facts.price).toMatchObject({ amount: '123456789012345678.123456789' });
  }),
);

// P6: each of the five outcomes without an amount is its own fact and never an amount
it.effect('states every outcome of Pricing apart and gives only a priced one an amount', () =>
  Effect.gen(function* outcomes() {
    for (const outcome of ['NO_PRICE', 'INDETERMINATE', 'STALE', 'CONFIGURATION_ERROR', 'CONFLICT'] as const) {
      const { facts } = yield* read({ price: Effect.succeed(disclosed(priceOf(outcome))) });
      expect(facts.price).toEqual({ kind: outcome });
      expect(JSON.stringify(facts.price)).not.toMatch(/amount|currencyCode/u);
    }
  }),
);

// P7: a problem is a failure of the read, never one of the Pricing outcomes
it.effect('turns every way a read can fail into its own class and never into a Pricing outcome', () =>
  Effect.gen(function* failures() {
    const cases: readonly (readonly [OwnerFactsError, string])[] = [
      [new OwnerUnavailableError({ reason: 'down' }), 'OUTAGE'],
      [new OwnerIndeterminateError({ reason: 'unsure' }), 'OUTAGE'],
      [new OwnerResponseMismatchError({ reason: 'off contract' }), 'OUTAGE'],
      [new OwnerConfigurationError({ reason: 'misconfigured' }), 'OUTAGE'],
      [new OwnerCapabilityMissingError({ capability: 'IDENTIFIED_BROWSE', reason: 'none' }), 'OUTAGE'],
      [new OwnerRateLimitedError({ reason: 'slow down', retryAfterSeconds: 3 }), 'RATE_LIMITED'],
    ];
    for (const [error, reason] of cases) {
      const { facts } = yield* read({ availability: Effect.fail(error), price: Effect.fail(error) });
      expect(facts.price).toEqual({ kind: 'NOT_READ', reason });
      expect(facts.availability).toEqual({ kind: 'NOT_READ', reason });
    }
    for (const outcome of ['NOT_DISCLOSED', 'FORBIDDEN', 'SELECTION_REQUIRED', 'INVALID_SELECTION'] as const) {
      const { facts } = yield* read({
        availability: Effect.succeed({ outcome }),
        price: Effect.succeed({ outcome }),
      });
      expect(facts.price).toEqual({ kind: 'NOT_READ', reason: 'REFUSED' });
      expect(facts.availability).toEqual({ kind: 'NOT_READ', reason: 'REFUSED' });
    }
  }),
);

it.effect('does not turn the page having no calls left into a missing price', () =>
  Effect.gen(function* spent() {
    const error = new OwnerUnavailableError({ ownerCode: 'PAGE_CALL_BUDGET_SPENT', reason: 'no calls left' });
    const failure = yield* read({ price: Effect.fail(error) }).pipe(Effect.flip);
    expect(failure).toBe(error);
  }),
);

it.effect('lets the price and the availability fail apart', () =>
  Effect.gen(function* apart() {
    const { facts } = yield* read({
      availability: Effect.succeed(disclosed(availabilityOf('UNAVAILABLE'))),
      price: Effect.fail(new OwnerUnavailableError({ reason: 'down' })),
    });
    expect(facts.price).toEqual({ kind: 'NOT_READ', reason: 'OUTAGE' });
    expect(facts.availability).toEqual({ kind: 'UNAVAILABLE' });
  }),
);

// P5: INDETERMINATE is a state of its own: never in stock, never out of stock
it.effect('states each availability apart and keeps INDETERMINATE from being either stock state', () =>
  Effect.gen(function* stock() {
    for (const outcome of ['AVAILABLE', 'INDETERMINATE', 'UNAVAILABLE'] as const) {
      const { facts } = yield* read({ availability: Effect.succeed(disclosed(availabilityOf(outcome))) });
      expect(facts.availability).toEqual({ kind: outcome });
    }
  }),
);

// Acceptance delta: an exact Variant 2 never shows the amount of Variant 1
it.effect('does not take an answer for another Variant, unit or quantity as the answer to the purchase asked', () =>
  Effect.gen(function* other() {
    const wrong = [
      priceOf('PRICED', { variant: 21 }),
      priceOf('PRICED', { unit: uuid(901) }),
      priceOf('PRICED', { quantity: '2' }),
    ];
    for (const answer of wrong) {
      const { facts } = yield* read({ price: Effect.succeed(disclosed(answer)) });
      expect(facts.price).toEqual({ kind: 'NOT_READ', reason: 'OUTAGE' });
    }
    const { facts } = yield* read({
      availability: Effect.succeed(disclosed(availabilityOf('AVAILABLE', { variant: 21 }))),
    });
    expect(facts.availability).toEqual({ kind: 'NOT_READ', reason: 'OUTAGE' });
  }),
);

it.effect('asks nothing for a quantity that is no exact decimal', () =>
  Effect.gen(function* bad() {
    const owners = yield* worldOf({});
    for (const quantity of ['', '0', '-1', '1e3', '1,5', ' 1', '1.0000000001', '1234567890123456789']) {
      const answer = yield* readPurchaseFacts(ask({ quantity })).pipe(Effect.provideContext(owners.services));
      expect(Option.isNone(answer), quantity).toBe(true);
    }
    expect(yield* Ref.get(owners.publicPrice)).toBe(0);
    expect(yield* Ref.get(owners.publicAvailability)).toBe(0);
  }),
);

// P3: a Guest is read publicly and the session of nobody is involved
it.effect('reads a Guest’s price and availability publicly, once each', () =>
  Effect.gen(function* guest() {
    const { counts, facts } = yield* read({ retail: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
    expect(counts).toEqual({ publicAvailability: 1, publicPrice: 1, retailPrice: 0 });
    expect(facts.scope).toBe(yield* scopeOf({ context: requestContext() }));
  }),
);

// P4: a signed-in visitor is read with the Retail price only; no answer is ever replaced by the public one
it.effect('reads a signed-in visitor’s price from the Retail owner and never from the public read', () =>
  Effect.gen(function* retail() {
    const { counts, facts } = yield* read(
      { retail: Effect.succeed({ facts: priceOf('PRICED', { amount: '19.90' }), outcome: 'DISCLOSED' }) },
      ask({ customerSession: session, retailProfileId: profileId }),
    );
    expect(facts.price).toEqual({ amount: '19.90', currencyCode: 'CZK', kind: 'PRICED' });
    expect(counts.retailPrice).toBe(1);
    expect(counts.publicPrice).toBe(0);
    const context = requestContext();
    expect(facts.scope).toBe(yield* scopeOf({ context, customerSession: session, retailProfileId: profileId }));
    expect(facts.scope).not.toBe(yield* scopeOf({ context }));
  }),
);

it.effect('shows no price and reads no public one when the Retail read is refused, fails or finds no profile', () =>
  Effect.gen(function* denied() {
    const signedIn = ask({ customerSession: session, retailProfileId: profileId });
    const attempts: readonly (readonly [World, PurchaseRead, string])[] = [
      [
        { retail: Effect.succeed({ code: 'CUSTOMER_SESSION_INVALID', outcome: 'SESSION_REFUSED' }) },
        signedIn,
        'SESSION_REFUSED',
      ],
      [{ retail: Effect.succeed({ outcome: 'FORBIDDEN' }) }, signedIn, 'REFUSED'],
      [{ retail: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) }, signedIn, 'REFUSED'],
      [{ retail: Effect.fail(new OwnerUnavailableError({ reason: 'down' })) }, signedIn, 'OUTAGE'],
      [
        { retail: Effect.fail(new OwnerRateLimitedError({ reason: 'slow', retryAfterSeconds: 1 })) },
        signedIn,
        'RATE_LIMITED',
      ],
      // No Retail capability wired at all: fail closed, never public.
      [{}, signedIn, 'REFUSED'],
    ];
    for (const [world, purchase, reason] of attempts) {
      const { counts, facts } = yield* read(world, purchase);
      expect(facts.price).toEqual({ kind: 'NOT_READ', reason });
      expect(counts.publicPrice).toBe(0);
    }
  }),
);

// Signed-in visitors with no profile named would share one scope, so no answer is ever written for one
it.effect('reads nothing and states no facts for a signed-in visitor whose Retail profile is not named', () =>
  Effect.gen(function* none() {
    const owners = yield* worldOf({ retail: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
    const facts = yield* readPurchaseFacts(ask({ customerSession: session })).pipe(
      Effect.provideContext(owners.services),
    );
    expect(Option.isNone(facts)).toBe(true);
    expect(yield* Ref.get(owners.retailPrice)).toBe(0);
    expect(yield* Ref.get(owners.publicPrice)).toBe(0);
    expect(yield* Ref.get(owners.publicAvailability)).toBe(0);
  }),
);

it.effect('keeps the session and the profile out of the facts a browser receives', () =>
  Effect.gen(function* secret() {
    const { facts } = yield* read(
      { retail: Effect.succeed({ facts: priceOf('PRICED'), outcome: 'DISCLOSED' }) },
      ask({ customerSession: session, retailProfileId: profileId }),
    );
    const written = JSON.stringify(facts);
    expect(written).not.toContain(Redacted.value(session));
    expect(written).not.toContain(profileId);
  }),
);

// P9: the scope of an answer names the Market and the audience it was read for
const market = (id: number, seller: number) =>
  requestContext({
    market: { marketId: uuid(id), selectionSource: 'EXPLICIT', sellingLegalEntityId: uuid(seller) },
  });

it.effect('names the audience, the Retail customer and the Market an answer was read for, and no other', () =>
  Effect.gen(function* apart() {
    const signedIn = { customerSession: session, retailProfileId: profileId };
    const visitors = [
      { context: requestContext() },
      { context: requestContext(), ...signedIn },
      { context: market(1, 2) },
      { context: market(1, 3) },
      { context: market(4, 2) },
      { context: market(1, 2), ...signedIn },
      { context: market(1, 2), customerSession: session, retailProfileId: uuid(778) },
      { context: market(1, 2), customerSession: session },
    ];
    const scopes = yield* Effect.forEach(visitors, scopeOf, { concurrency: 1 });
    expect(new Set(scopes).size).toBe(visitors.length);
    expect(yield* scopeOf({ context: market(1, 2) })).toBe(scopes[2]);
    // A Guest is a Guest whatever profile is named beside them.
    expect(yield* scopeOf({ context: market(1, 2), retailProfileId: profileId })).toBe(scopes[2]);
  }),
);

// The scope is written into the page: it is compared and never read, so it names nothing it was made of
it.effect('writes no Market, Selling Legal Entity, profile or session into the scope a browser receives', () =>
  Effect.gen(function* opaque() {
    const { facts } = yield* read(
      { retail: Effect.succeed({ facts: priceOf('PRICED'), outcome: 'DISCLOSED' }) },
      ask({ context: market(1, 2), customerSession: session, retailProfileId: profileId }),
    );
    for (const held of [uuid(1), uuid(2), profileId, Redacted.value(session)]) {
      expect(facts.scope).not.toContain(held);
    }
  }),
);
