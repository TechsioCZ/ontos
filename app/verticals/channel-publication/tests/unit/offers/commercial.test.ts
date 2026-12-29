import { Effect, Layer, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { sellingScopeOf } from '../../../src/domain/context.ts';
import { formatPrice } from '../../../src/feeds/fields.ts';
import { readCommercialFacts } from '../../../src/offers/commercial.ts';
import { readOffer } from '../../../src/offers/offer.ts';
import { PublicHttpsUrlSchema } from '../../../src/domain/identifiers.ts';
import { AvailabilityPort } from '../../../src/ports/availability.ts';
import { DispatchPort } from '../../../src/ports/dispatch.ts';
import { MinimumQuantityPort } from '../../../src/ports/minimum-quantity.ts';
import { OfferFactRequestSchema } from '../../../src/ports/offer-fact.ts';
import type { OfferFactRequest } from '../../../src/ports/offer-fact.ts';
import { PublicMediaPort } from '../../../src/ports/public-media.ts';
import { SiteScopesPort } from '../../../src/ports/site-scopes.ts';
import { PublicPricePort } from '../../../src/ports/public-price.ts';
import {
  ABSENT,
  OUTAGE,
  contextOf,
  digestLayer,
  feedWorld,
  offer,
  outcomeLabel,
  selectionOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import type { WorldOffer } from '../../support/feed-world.fixture.ts';
import { testEvidence } from '../../support/owner-ports.fixture.ts';

/*
 * #1731: price, minimum quantity and availability of the exact offer. Test-only owner answers; a D27-layer proof, never
 * an integrated PASS (no real Pricing, Tax, Availability, Quantity or Dispatch owner delivers these facts yet).
 */

const needs = { descriptionRequired: false, dispatch: 'NONE', imageRequired: false } as const;
const allNeeds = { descriptionRequired: false, dispatch: 'REQUIRED', imageRequired: true } as const;

/** The reading of one offer of `world`; a layer after the world replaces what the world says for that owner. */
const read = Effect.fnUntraced(function* read(
  world: readonly WorldOffer[],
  options: { readonly channel?: 'B2B' | 'B2C'; readonly index?: number; readonly owners?: Layer.Layer<never> } = {},
) {
  const selection = world[options.index ?? 0]?.selection ?? selectionOf();
  return yield* readOffer(
    contextOf('GOOGLE_MERCHANT', { channel: options.channel ?? 'B2C' }),
    selection,
    needs,
    () => {},
  ).pipe(
    Effect.provideContext(yield* Layer.build(Layer.merge(feedWorld(world), options.owners ?? Layer.empty))),
    Effect.result,
  );
});

const pricedAs = (grossAmount: string, scopeOverride?: 'B2B') =>
  Layer.succeed(PublicPricePort, {
    publicPrice: (request) =>
      Effect.succeed({
        _tag: 'Usable',
        evidence: testEvidence('PRICING'),
        value: {
          answeredFor:
            scopeOverride === undefined ? request : { ...request, scope: { ...request.scope, channel: scopeOverride } },
          fact: { currency: 'CZK', grossAmount },
        },
      } as const),
  });

it.layer(digestLayer)('Smallest permitted quantity is the basis of the offer (#1731)', (suite) => {
  suite.effect('prices and checks availability of exactly 5 metres when the owner says 5 metres is the minimum', () =>
    Effect.gen(function* metres() {
      const asked: unknown[] = [];
      const world = [
        offer(selectionOf({ quantity: { amount: '1', unit: 'metre' } }), {
          minimum: { amount: '5', unit: 'metre' },
          price: '250.00',
        }),
      ];
      const spy = Layer.succeed(PublicPricePort, {
        publicPrice: (request) => {
          asked.push(request.selection.quantity);
          return Effect.succeed({
            _tag: 'Usable',
            evidence: testEvidence('PRICING'),
            value: { answeredFor: request, fact: { currency: 'CZK', grossAmount: '250.00' } },
          } as const);
        },
      });
      const read5 = Result.getOrThrow(yield* read(world, { owners: spy }));
      expect(read5.commercial.grossAmount).toBe('250.00');
      expect(read5.commercial.quantity).toEqual({ amount: '5', unit: 'metre' });
      expect(read5.identity.selection.quantity).toEqual({ amount: '5', unit: 'metre' });
      expect(asked).toEqual([{ amount: '5', unit: 'metre' }]);
    }),
  );

  suite.effect(
    'does not reduce the offer to 3 metres when stock is short: availability stays about the full minimum',
    () =>
      Effect.gen(function* shortStock() {
        const world = [offer(selectionOf(), { availability: 'UNAVAILABLE', minimum: { amount: '5', unit: 'metre' } })];
        const offerRead = Result.getOrThrow(yield* read(world));
        expect(offerRead.commercial.availability).toBe('UNAVAILABLE');
        expect(offerRead.commercial.quantity).toEqual({ amount: '5', unit: 'metre' });
      }),
  );

  suite.effect('stops when the minimum quantity cannot be established, and never assumes one piece', () =>
    Effect.gen(function* noMinimum() {
      expect(outcomeLabel(yield* read([offer(selectionOf(), { minimum: OUTAGE })]))).toBe(
        'STOPPED MANDATORY_FACT_UNVERIFIABLE',
      );
    }),
  );

  suite.effect(
    'prices a pack of five and five loose pieces as two offers with their own prices, never dividing one',
    () =>
      Effect.gen(function* packVersusLoose() {
        const loose = offer(selectionOf(), { minimum: { amount: '5', unit: 'piece' }, price: '100.00' });
        const pack = offer(
          selectionOf({ packageOptionRevisionId: uuid(21), quantity: { amount: '1', unit: 'pack' } }),
          {
            price: '90.00',
          },
        );
        const world = [loose, pack];
        const [first, second] = (yield* Effect.all([read(world, { index: 0 }), read(world, { index: 1 })], {
          concurrency: 2,
        })).map((result) => Result.getOrThrow(result));
        expect(first?.commercial.grossAmount).toBe('100.00');
        expect(first?.commercial.quantity).toEqual({ amount: '5', unit: 'piece' });
        expect(second?.commercial.grossAmount).toBe('90.00');
        expect(second?.commercial.quantity).toEqual({ amount: '1', unit: 'pack' });
        expect(first?.identity.externalId).not.toBe(second?.identity.externalId);
      }),
  );
});

it.layer(digestLayer)("Price and availability are the owners' statements for the same offer (#1731)", (suite) => {
  suite.effect(
    'stops on a price the owner states for another request, so a crossed answer never prices another offer',
    () =>
      Effect.gen(function* stale() {
        const world = [offer(selectionOf()), offer(selectionOf({ variantId: uuid(12) }), { price: '999.00' })];
        const crossed = Layer.succeed(PublicPricePort, {
          publicPrice: (request) =>
            Effect.succeed({
              _tag: 'Usable',
              evidence: testEvidence('PRICING'),
              value: {
                answeredFor: { ...request, selection: world[1]?.selection ?? request.selection },
                fact: { currency: 'CZK', grossAmount: '999.00' },
              },
            } as const),
        });
        expect(outcomeLabel(yield* read(world, { owners: crossed }))).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
      }),
  );

  suite.effect('refuses a price stated for another Channel, so a B2B price never reaches a public B2C file', () =>
    Effect.gen(function* restricted() {
      const result = yield* read([offer(selectionOf())], { channel: 'B2C', owners: pricedAs('80.00', 'B2B') });
      expect(outcomeLabel(result)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
    }),
  );

  suite.effect("asks every owner for the target's own Channel, including a public B2B feed", () =>
    Effect.gen(function* b2b() {
      const seen: string[] = [];
      const spy = Layer.succeed(PublicPricePort, {
        publicPrice: (request) => {
          seen.push(request.scope.channel);
          return Effect.succeed({
            _tag: 'Usable',
            evidence: testEvidence('PRICING'),
            value: { answeredFor: request, fact: { currency: 'CZK', grossAmount: '75.00' } },
          } as const);
        },
      });
      const result = Result.getOrThrow(yield* read([offer(selectionOf())], { channel: 'B2B', owners: spy }));
      expect(seen).toEqual(['B2B']);
      expect(result.commercial.grossAmount).toBe('75.00');
      expect(sellingScopeOf(contextOf('GOOGLE_MERCHANT', { channel: 'B2B' })).channel).toBe('B2B');
    }),
  );

  suite.effect(
    'keeps AVAILABLE, UNAVAILABLE and INDETERMINATE apart: indeterminate and an outage stop, they are not out of stock',
    () =>
      Effect.gen(function* states() {
        const available = Result.getOrThrow(yield* read([offer(selectionOf(), { availability: 'AVAILABLE' })]));
        const unavailable = Result.getOrThrow(yield* read([offer(selectionOf(), { availability: 'UNAVAILABLE' })]));
        expect(available.commercial.availability).toBe('AVAILABLE');
        expect(unavailable.commercial.availability).toBe('UNAVAILABLE');
        expect(outcomeLabel(yield* read([offer(selectionOf(), { availability: 'INDETERMINATE' })]))).toBe(
          'STOPPED MANDATORY_FACT_UNVERIFIABLE',
        );
        expect(outcomeLabel(yield* read([offer(selectionOf(), { availability: OUTAGE })]))).toBe(
          'STOPPED MANDATORY_FACT_UNVERIFIABLE',
        );
      }),
  );

  suite.effect(
    'publishes no zero price and no price for an unverifiable one: absent withholds the offer, an outage stops',
    () =>
      Effect.gen(function* prices() {
        expect(outcomeLabel(yield* read([offer(selectionOf(), { price: '0.00' })]))).toBe(
          'WITHHELD FORMAT_REFUSED:PRICE_NOT_POSITIVE',
        );
        expect(outcomeLabel(yield* read([offer(selectionOf(), { price: ABSENT })]))).toBe(
          'WITHHELD OWNER_ABSENT:PRICE',
        );
        expect(outcomeLabel(yield* read([offer(selectionOf(), { price: OUTAGE })]))).toBe(
          'STOPPED MANDATORY_FACT_UNVERIFIABLE',
        );
      }),
  );

  suite.effect(
    'lets an outage of one fact stop the output even when another fact of the offer is confirmed absent',
    () =>
      Effect.gen(function* both() {
        const result = yield* read([offer(selectionOf(), { availability: OUTAGE, price: ABSENT })]);
        expect(outcomeLabel(result)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
      }),
  );

  suite.effect(
    'never turns AVAILABLE into a dispatch time: no evidence means no value, or no offer where the format needs one',
    () =>
      Effect.gen(function* dispatch() {
        const request = { scope: sellingScopeOf(contextOf('ZBOZI')), selection: selectionOf() };
        const run = Effect.fnUntraced(function* run(
          need: 'NONE' | 'REQUIRED' | 'TOLERANT',
          patch: Partial<WorldOffer>,
        ) {
          const inputs = yield* Layer.build(feedWorld([offer(selectionOf(), patch)]));
          return yield* readCommercialFacts(request, need).pipe(Effect.provideContext(inputs), Effect.result);
        });
        expect(outcomeLabel(yield* run('REQUIRED', { dispatch: ABSENT }))).toBe('WITHHELD OWNER_ABSENT:DISPATCH');
        expect(outcomeLabel(yield* run('REQUIRED', { dispatch: OUTAGE }))).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
        expect(Result.getOrThrow(yield* run('TOLERANT', { dispatch: OUTAGE })).facts.dispatchDays).toBeUndefined();
        expect(Result.getOrThrow(yield* run('REQUIRED', { dispatch: 3 })).facts.dispatchDays).toBe(3);
        expect(Result.getOrThrow(yield* run('REQUIRED', { dispatch: 0 })).facts.dispatchDays).toBe(0);
        expect(Result.getOrThrow(yield* run('NONE', { dispatch: OUTAGE })).facts.dispatchDays).toBeUndefined();
      }),
  );

  suite.effect('carries no sale or reference price where the price port states no reduction', () =>
    Effect.gen(function* noSale() {
      const { commercial } = Result.getOrThrow(yield* read([offer(selectionOf())]));
      expect(Object.keys(commercial).toSorted()).toEqual(['availability', 'dispatchDays', 'grossAmount', 'quantity']);
      expect(JSON.stringify(commercial)).not.toMatch(/sale|reference|before/iu);
    }),
  );

  suite.effect('does not read availability or price of an offer the owner does not disclose', () =>
    Effect.gen(function* undisclosed() {
      const asked: string[] = [];
      const spy = Layer.mergeAll(
        Layer.succeed(PublicPricePort, {
          publicPrice: () => {
            asked.push('price');
            return Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const);
          },
        }),
        Layer.succeed(AvailabilityPort, {
          availability: () => {
            asked.push('availability');
            return Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const);
          },
        }),
      );
      const result = yield* read([offer(selectionOf(), { disclosed: false })], { owners: spy });
      expect(outcomeLabel(result)).toBe('WITHHELD OWNER_ABSENT:DISCLOSURE');
      expect(asked).toEqual([]);
    }),
  );
});

describe('Price text for the recipients (#1731, #1732)', () => {
  it('writes at most two decimals and refuses a third non-zero decimal instead of rounding it', () => {
    expect(Result.getOrThrow(formatPrice('120'))).toBe('120.00');
    expect(Result.getOrThrow(formatPrice('120.5'))).toBe('120.50');
    expect(Result.getOrThrow(formatPrice('120.5000'))).toBe('120.50');
    expect(Result.getOrThrow(formatPrice('0012.30'))).toBe('12.30');
    expect(Result.isFailure(formatPrice('120.505'))).toBe(true);
    expect(Result.isFailure(formatPrice('120.0001'))).toBe(true);
  });
});

const retyped = Schema.decodeUnknownSync(OfferFactRequestSchema);
const loose = Schema.decodeUnknownSync(Schema.Any);

/** The address owner answering for whatever `mutate` makes of the request and the language. */
const addressAnswering = (
  mutate: (request: OfferFactRequest, language: string) => { language: string; request: OfferFactRequest },
) =>
  Layer.succeed(SiteScopesPort, {
    addressInventory: () => Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const),
    canonicalAddress: () => Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const),
    confirmLanguage: () => Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const),
    confirmSiteScope: () => Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const),
    offerAddress: (request, language) => {
      const crossed = mutate(request, language);
      return Effect.succeed(
        loose({
          _tag: 'Usable',
          evidence: testEvidence('STOREFRONT_ADDRESSES'),
          value: {
            answeredFor: crossed.request,
            fact: { language: crossed.language, revision: 1, url: 'https://obchod.cz/x' },
          },
        }),
      );
    },
    siteScopes: () => Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const),
  });

it.layer(digestLayer)('Every owner answer has to be for exactly the offer asked (#1729 to #1731)', (suite) => {
  /** What the owner claims to have answered for instead of the request: another Variant, quantity, Channel or Market. */
  const crossings: readonly (readonly [string, (request: OfferFactRequest) => OfferFactRequest])[] = [
    ['another Variant', (request) => retyped({ ...request, selection: { ...request.selection, variantId: uuid(99) } })],
    [
      'another quantity',
      (request) =>
        retyped({ ...request, selection: { ...request.selection, quantity: { amount: '7', unit: 'piece' } } }),
    ],
    [
      'another unit',
      (request) =>
        retyped({
          ...request,
          selection: { ...request.selection, quantity: { ...request.selection.quantity, unit: 'box' } },
        }),
    ],
    ['another Channel', (request) => retyped({ ...request, scope: { ...request.scope, channel: 'B2B' } })],
    [
      'another Market',
      (request) =>
        retyped({
          ...request,
          scope: { ...request.scope, commercial: { ...request.scope.commercial, marketId: 'other-market' } },
        }),
    ],
  ];
  /** Each owner port answering a crossed request while the rest of the world answers correctly. */
  const crossedOwners: readonly (readonly [
    string,
    (cross: (request: OfferFactRequest) => OfferFactRequest) => Layer.Layer<never>,
  ])[] = [
    [
      'availability',
      (cross) =>
        Layer.succeed(AvailabilityPort, {
          availability: (request) =>
            Effect.succeed({
              _tag: 'Usable',
              evidence: testEvidence('AVAILABILITY'),
              value: { answeredFor: cross(request), fact: { state: 'AVAILABLE' } },
            } as const),
        }),
    ],
    [
      'dispatch',
      (cross) =>
        Layer.succeed(DispatchPort, {
          dispatch: (request) =>
            Effect.succeed({
              _tag: 'Usable',
              evidence: testEvidence('DISPATCH'),
              value: { answeredFor: cross(request), fact: { dispatchDays: 2 } },
            } as const),
        }),
    ],
    [
      'public image',
      (cross) =>
        Layer.succeed(PublicMediaPort, {
          publicImage: (request) =>
            Effect.succeed({
              _tag: 'Usable',
              evidence: testEvidence('CORE_MEDIA'),
              value: {
                answeredFor: cross(request),
                fact: { url: PublicHttpsUrlSchema.make('https://cdn.obchod.cz/i/x.jpg') },
              },
            } as const),
        }),
    ],
    [
      'minimum quantity',
      (cross) =>
        Layer.succeed(MinimumQuantityPort, {
          minimumQuantity: (request) =>
            Effect.succeed({
              _tag: 'Usable',
              evidence: testEvidence('COMMERCE_CUSTOMER_CONTEXT'),
              value: { answeredFor: cross(request), fact: request.selection.quantity },
            } as const),
        }),
    ],
  ];

  const readZbozi = Effect.fnUntraced(function* readZbozi(
    world: readonly WorldOffer[],
    overrides: Layer.Layer<never> = Layer.empty,
    selection = world[0]?.selection ?? selectionOf(),
  ) {
    const inputs = yield* Layer.build(Layer.merge(feedWorld(world), overrides));
    return yield* readOffer(contextOf('ZBOZI'), selection, allNeeds, () => {}).pipe(
      Effect.provideContext(inputs),
      Effect.result,
    );
  });

  for (const [owner, layerOf] of crossedOwners) {
    for (const [crossing, cross] of crossings) {
      suite.effect(`stops when the ${owner} owner answers for ${crossing}`, () =>
        Effect.gen(function* crossed() {
          const world = [offer(selectionOf())];
          const result = yield* readZbozi(world, layerOf(cross));
          expect(outcomeLabel(result)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
        }),
      );
    }
  }

  suite.effect('stops when the address owner answers for another Variant or another language', () =>
    Effect.gen(function* address() {
      const world = [offer(selectionOf())];
      const variant = addressAnswering((request, language) => ({
        language,
        request: retyped({ ...request, selection: { ...request.selection, variantId: uuid(99) } }),
      }));
      const tongue = addressAnswering((request) => ({ language: 'sk', request }));
      for (const owners of [variant, tongue]) {
        const result = yield* readZbozi(world, owners);
        expect(outcomeLabel(result)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
      }
    }),
  );

  suite.effect('stops, and throws nothing, for a Unit that is not well-formed text', () =>
    Effect.gen(function* surrogate() {
      const lone = { amount: '1', unit: 'p\uD800' };
      const result = yield* readZbozi([offer(selectionOf())], Layer.empty, selectionOf({ quantity: lone }));
      expect(outcomeLabel(result)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
      const minimum = yield* readZbozi([offer(selectionOf(), { minimum: lone })], Layer.empty, selectionOf());
      expect(outcomeLabel(minimum)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
    }),
  );
});
