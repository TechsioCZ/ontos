import { Effect, Layer, Predicate, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { itemIdentityKey, selectionPartOfKey } from '../../../src/domain/items.ts';
import { buildFeed } from '../../../src/feeds/build.ts';
import type { OfferFactRequest } from '../../../src/ports/offer-fact.ts';
import { PublicPricePort } from '../../../src/ports/public-price.ts';
import { evidence } from '../../support/eligibility.fixture.ts';
import {
  ABSENT,
  OUTAGE,
  buildRequestFor,
  contextOf,
  documentOf,
  feedBuildLayer,
  feedConfigurationOf,
  offer,
  runFeed,
  selectionOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import type { WorldOffer } from '../../support/feed-world.fixture.ts';

/*
 * What one owner situation does to one offer, for each recipient format (#1723, #1724, #1732). A feed is built with a
 * second, always eligible offer, so the three results are told apart: the offer under test is in the file (`Listed`),
 * the file is built without it (`Withheld`), or the whole output stops (`Stopped`).
 */

const FORMATS = ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const;
const filler = offer(selectionOf({ variantId: uuid(950) }));

type PriceAnswer = Effect.Success<ReturnType<(typeof PublicPricePort.Service)['publicPrice']>>;
/** What the price owner is made to say instead of what the test world says. */
type PriceTransform = (request: OfferFactRequest, answer: PriceAnswer) => PriceAnswer;

type PriceFact = Extract<PriceAnswer, { readonly _tag: 'Usable' }>['value']['fact'];

const statedAs =
  (fact: PriceFact): PriceTransform =>
  (_request, answer) =>
    Predicate.isTagged(answer, 'Usable') ? { ...answer, value: { ...answer.value, fact } } : answer;

const OutcomeSchema = Schema.Literals(['Listed', 'Stopped', 'Withheld']);
type Outcome = typeof OutcomeSchema.Type;

interface Scenario {
  /** Whether the Tenant excludes the offer under test from this target. */
  readonly excluded?: boolean;
  /** The result for Google, Heureka and Zboží.cz. */
  readonly expected: readonly [Outcome, Outcome, Outcome];
  readonly name: string;
  readonly price?: PriceTransform;
  readonly quantity?: { readonly amount: string; readonly unit: string };
  readonly world?: Partial<WorldOffer>;
}

const listed = ['Listed', 'Listed', 'Listed'] as const;
const withheld = ['Withheld', 'Withheld', 'Withheld'] as const;
const stopped = ['Stopped', 'Stopped', 'Stopped'] as const;
const onlyGoogle = ['Listed', 'Withheld', 'Withheld'] as const;

const scenarios: readonly Scenario[] = [
  { expected: listed, name: 'a complete offer' },
  {
    // the Product's illustration is no image of the Variant where the format makes the image show it (#1730)
    expected: ['Withheld', 'Listed', 'Withheld'],
    name: 'only the illustrative image of the Product',
    world: {
      description: {
        brandName: 'Acme',
        description: 'A sturdy thing.',
        mediaRepresentation: 'ILLUSTRATIVE_PRODUCT',
        name: 'Thing',
      },
    },
  },
  { expected: onlyGoogle, name: 'a confirmed unavailable offer', world: { availability: 'UNAVAILABLE' } },
  { expected: stopped, name: 'an indeterminate availability', world: { availability: 'INDETERMINATE' } },
  { expected: stopped, name: 'an unverifiable availability', world: { availability: OUTAGE } },
  { expected: ['Listed', 'Listed', 'Withheld'], name: 'no dispatch evidence', world: { dispatch: ABSENT } },
  { expected: ['Listed', 'Listed', 'Stopped'], name: 'an unverifiable dispatch', world: { dispatch: OUTAGE } },
  { expected: withheld, name: 'a confirmed missing price', world: { price: ABSENT } },
  { expected: stopped, name: 'an unverifiable price', world: { price: OUTAGE } },
  { expected: withheld, name: 'a zero price', world: { price: '0.00' } },
  { expected: withheld, name: 'an undisclosed offer', world: { disclosed: false } },
  { excluded: true, expected: withheld, name: 'an offer the Tenant excludes from this target' },
  { excluded: true, expected: withheld, name: 'an excluded offer whose price owner is down', world: { price: OUTAGE } },
  { expected: onlyGoogle, name: 'a pack of six pieces', quantity: { amount: '6', unit: 'piece' } },
  { expected: onlyGoogle, name: 'half a kilogram', quantity: { amount: '0.5', unit: 'kg' } },
  { expected: listed, name: 'exactly one kilogram', quantity: { amount: '1', unit: 'kg' } },
  {
    expected: stopped,
    name: 'a price that is not a decimal amount',
    price: statedAs({ currency: 'CZK', grossAmount: '12,5' }),
  },
  {
    expected: stopped,
    name: 'a price answered for another quantity',
    price: (request, answer) =>
      Predicate.isTagged(answer, 'Usable')
        ? {
            ...answer,
            value: {
              ...answer.value,
              answeredFor: {
                ...request,
                selection: { ...request.selection, quantity: { amount: '2', unit: 'piece' } },
              },
            },
          }
        : answer,
  },
  {
    expected: stopped,
    name: 'a price owner that refuses the context',
    price: () => ({ _tag: 'OwnerRefused', evidence: evidence('PRICING'), reason: 'NOT_PERMITTED' }),
  },
];

/** The builder's price port with the scenario's statement laid over what the test world says. */
const priceOverride = (transform: PriceTransform) =>
  Layer.effect(
    PublicPricePort,
    Effect.gen(function* override() {
      const base = yield* PublicPricePort;
      return {
        publicPrice: (request: OfferFactRequest) =>
          Effect.map(base.publicPrice(request), (answer) => transform(request, answer)),
      };
    }),
  );

const outcomeOf = (output: (typeof FORMATS)[number], tested: WorldOffer, scenario: Scenario) =>
  Effect.gen(function* build() {
    const entries =
      scenario.excluded === true
        ? [
            {
              kind: 'EXCLUSION',
              subjectKey: selectionPartOfKey(itemIdentityKey({ _tag: 'OfferItem', selection: tested.selection })),
              value: {},
            } as const,
          ]
        : [];
    const configuration = yield* feedConfigurationOf(output, entries);
    const base = feedBuildLayer([tested, filler], configuration);
    const layer = scenario.price === undefined ? base : priceOverride(scenario.price).pipe(Layer.provideMerge(base));
    const result = yield* buildFeed(buildRequestFor(contextOf(output))).pipe(
      Effect.provideContext(yield* Layer.build(layer)),
      Effect.result,
    );
    return Result.match(result, {
      onFailure: (): Outcome => 'Stopped',
      onSuccess: ({ outcome }): Outcome => (outcome.itemCount === 2 ? 'Listed' : 'Withheld'),
    });
  }).pipe(Effect.orDie);

describe('What an owner situation does to one offer, per recipient format (#1723, #1724, #1732)', () => {
  for (const [position, output] of FORMATS.entries()) {
    for (const scenario of scenarios) {
      it.effect(`${output}: ${scenario.name}`, () =>
        Effect.gen(function* judged() {
          const selection = selectionOf({
            quantity: scenario.quantity ?? { amount: '1', unit: 'piece' },
            variantId: uuid(901),
          });
          const result = yield* outcomeOf(output, offer(selection, scenario.world), scenario);
          expect(result).toBe(scenario.expected[position]);
        }),
      );
    }
  }
});

const delivered = (document: string) => document.includes('<DELIVERY_DATE>');

describe('A stated dispatch becomes what the format document carries (#1732)', () => {
  const only = offer(selectionOf({ variantId: uuid(902) }));

  for (const output of ['HEUREKA', 'ZBOZI'] as const) {
    it.effect(`${output}: a stated dispatch time is in the document`, () =>
      Effect.gen(function* stated() {
        expect(delivered(documentOf(yield* runFeed(contextOf(output), [only])))).toBe(true);
      }),
    );
  }

  it.effect('GOOGLE_MERCHANT: dispatch has no place in the document', () =>
    Effect.gen(function* none() {
      expect(delivered(documentOf(yield* runFeed(contextOf('GOOGLE_MERCHANT'), [only])))).toBe(false);
    }),
  );

  it.effect('HEUREKA: a dispatch time nobody can state is left out of the document and the offer stays listed', () =>
    Effect.gen(function* tolerant() {
      const document = documentOf(yield* runFeed(contextOf('HEUREKA'), [offer(only.selection, { dispatch: OUTAGE })]));
      expect(delivered(document)).toBe(false);
      expect(document).toContain('<SHOPITEM>');
    }),
  );
});
