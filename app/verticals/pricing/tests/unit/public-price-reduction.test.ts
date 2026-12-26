import { ReadHandlerUnavailable } from '@app/core-runtime';
import { PublicOfferPriceQuestionSchema } from '@app/pricing-contracts/public-offer-price';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { resolvePublicOfferPrice } from '../../src/services/public-offer-price.service.ts';
import type {
  PriceReductionStatement,
  PublicOfferPriceSources,
} from '../../src/services/public-offer-price.service.ts';
import { chargesBetween } from '../../src/services/public-price-history.ts';
import type { PublicPriceHistory, ScheduleVersion } from '../../src/services/public-price-history.ts';

/*
 * A declared reduction of a public price (#1731): what was charged in the 30 days before it, and when it is stated.
 */

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const tenantId = uuid('d1000000');
const scope = { sellingLegalEntityId: uuid('d5000000'), tenantId };
const at = '2026-12-13T10:00:00.000Z';
const started = '2026-12-10T00:00:00.000Z';
const windowStart = '2026-11-10T00:00:00.000Z';
const recorded = '2026-01-01T00:00:00.000Z';

const request = Schema.decodeUnknownSync(PublicOfferPriceQuestionSchema)({
  channelId: 'B2C',
  currencyCode: 'CZK',
  marketId: 'cz-launch',
  productId: uuid('d4000000'),
  quantity: '2',
  unitId: uuid('d2000000'),
  unitRuleRevision: 3,
  variantId: uuid('d3000000'),
});

const entry = <Value>(value: Value, effectiveFrom: string, effectiveTo?: string) => ({
  effectiveFrom,
  effectiveTo,
  value,
});
const version = <Value>(recordedAt: string, ...entries: ScheduleVersion<Value>['entries']): ScheduleVersion<Value> => ({
  entries,
  recordedAt,
});
const historyOf = (...price: PublicPriceHistory['price']): PublicPriceHistory => ({ fees: [], price, tiers: [] });

const charges = (history: PublicPriceHistory) => chargesBetween(request, history, windowStart, started);

describe('what was charged over the reference period', () => {
  it.effect('states each amount over the time it applied, for the whole quantity', () =>
    Effect.gen(function* segments() {
      const changed = '2026-11-20T00:00:00.000Z';
      const history = historyOf(
        version(recorded, entry('100', recorded)),
        version(changed, entry('100', recorded, changed), entry('90', changed)),
      );
      expect(Option.getOrThrow(yield* charges(history))).toEqual([
        { from: windowStart, netAmount: '200', to: changed },
        { from: changed, netAmount: '180', to: started },
      ]);
    }),
  );

  it.effect('reads an instant from what was recorded by then, so a later correction does not rewrite the past', () =>
    Effect.gen(function* corrected() {
      const correction = '2026-12-01T00:00:00.000Z';
      const history = historyOf(
        version(recorded, entry('100', recorded)),
        // recorded later and dated back over the whole period: it was not charged before it was recorded
        version(correction, entry('50', recorded)),
      );
      expect(Option.getOrThrow(yield* charges(history))).toEqual([
        { from: windowStart, netAmount: '200', to: correction },
        { from: correction, netAmount: '100', to: started },
      ]);
    }),
  );

  it.effect('takes the later of two versions recorded at one instant', () =>
    Effect.gen(function* tied() {
      const history = historyOf(version(recorded, entry('100', recorded)), version(recorded, entry('80', recorded)));
      expect(Option.getOrThrow(yield* charges(history))).toEqual([
        { from: windowStart, netAmount: '160', to: started },
      ]);
    }),
  );

  it.effect('states nothing when any instant of the period has no recorded price', () =>
    Effect.gen(function* uncovered() {
      for (const history of [
        historyOf(),
        historyOf(version('2026-11-11T00:00:00.000Z', entry('100', recorded))),
        historyOf(
          version(
            recorded,
            entry('100', recorded, '2026-11-20T00:00:00.000Z'),
            entry('90', '2026-11-21T00:00:00.000Z'),
          ),
        ),
      ]) {
        expect(Option.isNone(yield* charges(history))).toBe(true);
      }
    }),
  );
});

/** A fixed fee per line of the offer. */
const lineFee = (amount: string) => ({
  definition: {
    identityKey: { calculationBasis: { kind: 'FIXED_PER_LINE' as const } },
    revision: { configuredAmount: { amount, currencyCode: 'CZK' } },
  },
});

const sources = (
  declared: PriceReductionStatement | null,
  history: PublicOfferPriceSources['priceHistory'],
  currentFees: readonly ReturnType<typeof lineFee>[] = [],
): PublicOfferPriceSources => ({
  exactLookup: () =>
    Effect.succeed({
      _tag: 'FOUND',
      evidence: { observedAt: at, ownerRevision: 'price-set-1' },
      priceRef: {
        moduleId: 'commerce.pricing',
        resourceId: uuid('d6000000'),
        resourceType: 'commerce.pricing.price',
        tenantId,
      },
      priceRevision: { monetaryAmount: { amount: '80' }, revisionId: uuid('d8000000') },
    }),
  priceHistory: history,
  priceReduction: () => Effect.succeed(Option.fromNullOr(declared)),
  readFeeSet: () =>
    Effect.succeed({ feeSet: { completenessEvidence: {}, fees: currentFees }, outcome: 'COMMERCIAL_FEE_SET_CURRENT' }),
  readTierSet: () =>
    Effect.succeed({
      outcome: 'QUANTITY_TIER_SET_CURRENT',
      tierSet: { completenessEvidence: {}, currentTiers: [] },
    }),
  supportedCurrencies: () =>
    Effect.succeed({
      completenessEvidence: {},
      outcome: 'SUPPORTED_CURRENCIES_CURRENT',
      supportedCurrencies: ['CZK'],
    }),
});

/** 100 per Unit, then 80 from the start of the reduction, each recorded when it applied. */
const reducedHistory = historyOf(
  version(recorded, entry('100', recorded)),
  version(started, entry('100', recorded, started), entry('80', started)),
);
const charged = () => Effect.succeed(reducedHistory);

const answer = (
  declared: PriceReductionStatement | null,
  history: PublicOfferPriceSources['priceHistory'] = charged,
  currentFees: readonly ReturnType<typeof lineFee>[] = [],
) => resolvePublicOfferPrice(request, scope, at, sources(declared, history, currentFees));

describe('the reduction a public price states', () => {
  it.effect('states the declared reduction with what was charged in the 30 days before it', () =>
    Effect.gen(function* declared() {
      expect(yield* answer({ startsAt: started })).toMatchObject({
        netAmount: '160',
        reduction: { charges: [{ from: windowStart, netAmount: '200', to: started }], startedAt: started },
      });
    }),
  );

  it.effect('states it until its end and asks to be read again then', () =>
    Effect.gen(function* bounded() {
      const endsAt = '2026-12-20T00:00:00.000Z';
      expect(yield* answer({ endsAt, startsAt: started })).toMatchObject({
        reduction: { endsAt, startedAt: started },
        validUntil: endsAt,
      });
      const ended = yield* answer({ endsAt: '2026-12-13T00:00:00.000Z', startsAt: started });
      expect(ended).not.toHaveProperty('reduction');
      expect(ended).not.toHaveProperty('validUntil');
    }),
  );

  it.effect('states no reduction that has not started, and asks to be read again when it does', () =>
    Effect.gen(function* future() {
      const startsAt = '2026-12-15T00:00:00.000Z';
      const response = yield* answer({ startsAt });
      expect(response).toMatchObject({ netAmount: '160', validUntil: startsAt });
      expect(response).not.toHaveProperty('reduction');
    }),
  );

  it.effect('never derives a reduction from a lower price, and keeps the price when the history cannot be read', () =>
    Effect.gen(function* undeclared() {
      for (const response of [
        yield* answer(null),
        yield* answer({ startsAt: started }, () =>
          Effect.fail(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'storage' })),
        ),
        yield* answer({ startsAt: started }, () => Effect.succeed(historyOf())),
      ]) {
        expect(response).toMatchObject({ netAmount: '160', outcome: 'PRICED' });
        expect(response).not.toHaveProperty('reduction');
      }
    }),
  );

  it.effect('states nothing once a correction made the current amount another one than the reduced one', () =>
    Effect.gen(function* corrected() {
      // 100, reduced to 60, then corrected to 80 keeping the start: 80 was never the reduction from 100
      const history = historyOf(
        version(recorded, entry('100', recorded)),
        version(started, entry('100', recorded, started), entry('60', started)),
        version('2026-12-12T00:00:00.000Z', entry('100', recorded, started), entry('80', started)),
      );
      const response = yield* answer({ startsAt: started }, () => Effect.succeed(history));
      expect(response).toMatchObject({ netAmount: '160' });
      expect(response).not.toHaveProperty('reduction');
    }),
  );

  it.effect('counts fees over time: a fee unchanged since the start is part of both amounts', () =>
    Effect.gen(function* unchanged() {
      const history = { ...reducedHistory, fees: [[version(recorded, entry(lineFee('10'), recorded))]] };
      expect(yield* answer({ startsAt: started }, () => Effect.succeed(history), [lineFee('10')])).toMatchObject({
        netAmount: '170',
        reduction: { charges: [{ netAmount: '210' }] },
      });
    }),
  );

  it.effect('states nothing once a fee changed after the start, so an old reference is not kept for a new drop', () =>
    Effect.gen(function* feeDrop() {
      const lowered = '2026-12-12T00:00:00.000Z';
      const history = {
        ...reducedHistory,
        fees: [
          [
            version(recorded, entry(lineFee('10'), recorded)),
            version(lowered, entry(lineFee('10'), recorded, lowered), entry(lineFee('5'), lowered)),
          ],
        ],
      };
      const response = yield* answer({ startsAt: started }, () => Effect.succeed(history), [lineFee('5')]);
      expect(response).toMatchObject({ netAmount: '165' });
      expect(response).not.toHaveProperty('reduction');
    }),
  );
});
