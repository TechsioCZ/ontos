import { PublicGrossPriceQuestionSchema } from '@app/tax-contracts/public-gross-price';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readPublicGrossPrice } from '../../src/api/public-gross-price.read.ts';
import { resolvePublicGrossPrice } from '../../src/services/public-gross-price.service.ts';
import type { PublicGrossPriceSources } from '../../src/services/public-gross-price.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const now = DateTime.makeUnsafe('2026-12-13T10:00:00.000Z');

const request = (
  netAmount: string,
  changes: {
    readonly category?: string;
    readonly currencyCode?: string;
    readonly netAmount?: string;
    readonly packageOption?: { readonly packageDefinitionId: string; readonly revision: number };
    readonly priorPrice?: object;
  } = {},
) =>
  Schema.decodeUnknownSync(PublicGrossPriceQuestionSchema)({
    category: 'cz-standard-goods',
    currencyCode: 'CZK',
    factRef: 'commerce.catalog.attribute-value:definition:variant',
    factRevisionRef: 'commerce.catalog.attribute-value:definition:variant@1',
    netAmount,
    productId: uuid('d1000000'),
    variantId: uuid('d2000000'),
    ...changes,
  });

const rule = (ratePercent: string, effectiveTo: Option.Option<DateTime.Utc> = Option.none()) => ({
  effectiveTo,
  endedEffectiveTo: Option.none(),
  ratePercent,
});

const rules: PublicGrossPriceSources['applicableTaxRuleSet'] = ({ taxClassificationCode }) =>
  Effect.succeed({
    applicable: taxClassificationCode === 'cz-standard-goods' ? [rule('21')] : [],
    completeness: { setFingerprint: 'f'.repeat(64) },
    outcome: taxClassificationCode === 'cz-standard-goods' ? 'SELECTED' : 'TAX_RULE_MISSING',
  });

const regime =
  (
    value: 'NON_PAYER' | 'VAT_PAYER',
    nextChangeAt: Option.Option<DateTime.Utc> = Option.none(),
  ): PublicGrossPriceSources['sellerVatRegimeAt'] =>
  () =>
    Effect.succeed(
      Option.some({
        nextChangeAt,
        selection: { _tag: 'DECLARED', declarationRevisionRef: { revision: 2 }, regime: value },
      }),
    );

const sources = (changes: Partial<PublicGrossPriceSources> = {}): PublicGrossPriceSources => ({
  applicableTaxRuleSet: rules,
  regimeKnownAt: () => Effect.succeed(true),
  sellerVatRegimeAt: regime('VAT_PAYER'),
  taxRulesKnownAt: () => Effect.succeed(true),
  ...changes,
});

const reason = (netAmount: string, changes = {}, over: Partial<PublicGrossPriceSources> = {}) =>
  resolvePublicGrossPrice(request(netAmount, changes), now, sources(over)).pipe(
    Effect.map((response) => (response.outcome === 'INDETERMINATE' ? response.reason : response.outcome)),
  );

describe('Tax public gross price', () => {
  it.effect('adds the VAT of the one applicable rule, rounded once as Tax rounds a unit', () =>
    Effect.gen(function* taxed() {
      expect(yield* resolvePublicGrossPrice(request('30.02'), now, sources())).toEqual({
        currencyCode: 'CZK',
        grossAmount: '36.32',
        observedAt: '2026-12-13T10:00:00.000Z',
        outcome: 'GROSS',
        ownerRevision: `seller-vat-regime:2:${'f'.repeat(64)}`,
        vatRatePercent: '21',
      });
      const ending = yield* resolvePublicGrossPrice(
        request('100'),
        now,
        sources({
          applicableTaxRuleSet: () =>
            Effect.succeed({
              applicable: [rule('12', Option.some(DateTime.makeUnsafe('2027-01-01T00:00:00.000Z')))],
              completeness: { setFingerprint: 'a' },
              outcome: 'SELECTED',
            }),
        }),
      );
      expect(ending).toMatchObject({ grossAmount: '112.00', validUntil: '2027-01-01T00:00:00.000Z' });
    }),
  );

  it.effect('taxes a whole pack by the category stated for it', () =>
    Effect.gen(function* pack() {
      const packageOption = { packageDefinitionId: uuid('d3000000'), revision: 2 };
      const response = yield* resolvePublicGrossPrice(request('100', { packageOption }), now, sources());
      expect(response).toMatchObject({ grossAmount: '121.00', outcome: 'GROSS', vatRatePercent: '21' });
    }),
  );

  it.effect('charges no VAT for a seller that does not pay it, and states no rate', () =>
    Effect.gen(function* nonPayer() {
      expect(
        yield* resolvePublicGrossPrice(request('30.02'), now, sources({ sellerVatRegimeAt: regime('NON_PAYER') })),
      ).toEqual({
        currencyCode: 'CZK',
        grossAmount: '30.02',
        observedAt: '2026-12-13T10:00:00.000Z',
        outcome: 'GROSS',
        ownerRevision: 'seller-vat-regime:2',
      });
    }),
  );

  it.effect('is valid only until a declared later regime of the seller, or an earlier end of the rule', () =>
    Effect.gen(function* scheduledRegime() {
      const change = Option.some(DateTime.makeUnsafe('2027-01-01T00:00:00.000Z'));
      for (const value of ['NON_PAYER', 'VAT_PAYER'] as const) {
        expect(
          yield* resolvePublicGrossPrice(request('100'), now, sources({ sellerVatRegimeAt: regime(value, change) })),
        ).toMatchObject({ outcome: 'GROSS', validUntil: '2027-01-01T00:00:00.000Z' });
      }
      const earlierRuleEnd = yield* resolvePublicGrossPrice(
        request('100'),
        now,
        sources({
          applicableTaxRuleSet: () =>
            Effect.succeed({
              applicable: [rule('21', Option.some(DateTime.makeUnsafe('2026-12-31T00:00:00.000Z')))],
              completeness: { setFingerprint: 'a' },
              outcome: 'SELECTED',
            }),
          sellerVatRegimeAt: regime('VAT_PAYER', change),
        }),
      );
      expect(earlierRuleEnd).toMatchObject({ validUntil: '2026-12-31T00:00:00.000Z' });
    }),
  );

  it.effect('states what it cannot establish instead of a default rate', () =>
    Effect.gen(function* unestablished() {
      expect(yield* reason('10', { currencyCode: 'EUR' })).toBe('CURRENCY');
      expect(yield* reason('10', { category: 'unknown-category' })).toBe('TAX_RULE');
      expect(
        yield* reason(
          '10',
          {},
          {
            sellerVatRegimeAt: () =>
              Effect.succeed(Option.some({ nextChangeAt: Option.none(), selection: { _tag: 'NOT_DECLARED' } })),
          },
        ),
      ).toBe('SELLER_VAT_REGIME');
    }),
  );
});

/** A seller that declared to pay VAT only from `since`. */
const payingSince =
  (since: string): PublicGrossPriceSources['sellerVatRegimeAt'] =>
  ({ instant }) => {
    const boundary = DateTime.makeUnsafe(since);
    const paying = !DateTime.isLessThan(instant, boundary);
    return regime(paying ? 'VAT_PAYER' : 'NON_PAYER', paying ? Option.none() : Option.some(boundary))({ instant });
  };

// D27 #1731: the lowest amount with Tax of the period before a declared reduction, at each past instant's rules
describe('Tax public reference price', () => {
  const from = '2026-11-10T00:00:00.000Z';
  const change = '2026-11-20T00:00:00.000Z';
  const to = '2026-12-10T00:00:00.000Z';
  const priorPrice = {
    categoryStatedSince: from,
    charges: [
      { from, netAmount: '150', to: change },
      { from: change, netAmount: '130', to },
    ],
  };
  const reference = (changes: Parameters<typeof request>[1] = {}, over: Partial<PublicGrossPriceSources> = {}) =>
    resolvePublicGrossPrice(request(changes.netAmount ?? '100', { priorPrice, ...changes }), now, sources(over)).pipe(
      Effect.map((response) =>
        response.outcome === 'GROSS' ? [response.grossAmount, response.referenceGrossAmount] : [response.outcome],
      ),
    );
  it.effect('states the lowest of the amounts with Tax, and only when it is higher than the current one', () =>
    Effect.gen(function* lowest() {
      expect(yield* reference()).toEqual(['121.00', '157.30']);
      expect(yield* reference({ netAmount: '130' })).toEqual(['157.30', undefined]);
    }),
  );

  it.effect('prices each past instant under the regime of that instant', () =>
    Effect.gen(function* regimes() {
      // no VAT was charged before the seller began paying it, so 150 was charged as it is
      expect(yield* reference({}, { sellerVatRegimeAt: payingSince('2026-11-15T00:00:00.000Z') })).toEqual([
        '121.00',
        '150.00',
      ]);
    }),
  );

  it.effect('states no reference price over a period it cannot establish', () =>
    Effect.gen(function* unestablished() {
      expect(
        yield* reference({ priorPrice: { ...priorPrice, categoryStatedSince: '2026-11-11T00:00:00.000Z' } }),
      ).toEqual(['121.00', undefined]);
      expect(
        yield* reference(
          {},
          {
            sellerVatRegimeAt: ({ instant }) =>
              DateTime.isLessThan(instant, DateTime.makeUnsafe('2026-11-15T00:00:00.000Z'))
                ? Effect.succeed(Option.none())
                : regime('VAT_PAYER')({ instant }),
          },
        ),
      ).toEqual(['121.00', undefined]);
      expect(
        yield* reference(
          {},
          {
            applicableTaxRuleSet: (query) =>
              DateTime.isLessThan(query.taxRelevantTime, now)
                ? Effect.succeed({ applicable: [], completeness: { setFingerprint: 'a' }, outcome: 'TAX_RULE_MISSING' })
                : rules(query),
          },
        ),
      ).toEqual(['121.00', undefined]);
    }),
  );

  it.effect('states no reference price resting on a regime or rule recorded after the instant', () =>
    Effect.gen(function* laterKnowledge() {
      const before = DateTime.makeUnsafe(change);
      // the declaration, and then the rule, correction or end, were recorded only at `change`
      const recordedSince = (instant: DateTime.Utc) => Effect.succeed(!DateTime.isLessThan(instant, before));
      expect(yield* reference({}, { regimeKnownAt: recordedSince })).toEqual(['121.00', undefined]);
      expect(
        yield* reference({}, { taxRulesKnownAt: ({ taxRelevantTime }) => recordedSince(taxRelevantTime) }),
      ).toEqual(['121.00', undefined]);
      // a seller that pays no VAT rests on no rule
      expect(
        yield* reference({}, { sellerVatRegimeAt: regime('NON_PAYER'), taxRulesKnownAt: () => Effect.succeed(false) }),
      ).toEqual(['100.00', '130.00']);
    }),
  );
});

it.effect('keeps mixed Tax decisions, refusals and evidence in the question order', () =>
  Effect.gen(function* mixed() {
    const items = [
      request('30.02'),
      request('1', { currencyCode: 'EUR' }),
      request('0'),
      request('1', { category: 'unrecognized' }),
      request('30.02'),
    ];
    const single = yield* Effect.forEach(items, (item) => resolvePublicGrossPrice(item, now, sources()), {
      concurrency: 1,
    });
    const answer = yield* readPublicGrossPrice(
      { items },
      {
        readKey: 'commerce.tax.api.public-gross-price',
        scope: {
          authBindingId: uuid('d3000000'),
          authContextRef: 'test',
          authMethod: 'session',
          correlationId: 'test',
          legalEntityId: uuid('d4000000'),
          principalId: uuid('d5000000'),
          tenantId: uuid('d6000000'),
        },
        services: sources(),
      },
    );
    const [at] = answer.result.items;
    expect(at?.outcome).toBe('GROSS');
    expect(answer).toEqual({
      evidence: { resultCount: 3 },
      result: {
        items: single.map((item) =>
          item.outcome === 'GROSS' && at?.outcome === 'GROSS' ? { ...item, observedAt: at.observedAt } : item,
        ),
      },
    });
  }).pipe(withStandInDatabaseClock),
);
