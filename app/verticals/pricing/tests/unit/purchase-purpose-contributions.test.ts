import { PRICING_CZK_PUBLICATION_PROFILE_VERSION } from '@app/pricing-contracts/domain/exact-decimal';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { contributionsOf } from '../../src/api/purchase-purpose-pricing-services.ts';
import { calculatePricingCommercialTotals } from '../../src/services/commercial-totals.service.ts';
import { publishPricingLineValues } from '../../src/services/line-value-publication.service.ts';
import { candidateRef, makeIssue779PreRoundScenario } from './support/issue-779-line-value.fixture.ts';

/** Exact signed decimal sum in hundred-thousandths, enough for the fixtures. */
const units = (value: string): bigint => {
  const negative = value.startsWith('-');
  const [integer = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const magnitude = BigInt(`${integer}${fraction.padEnd(5, '0')}`);
  return negative ? -magnitude : magnitude;
};

const readyTotal = (options: Parameters<typeof makeIssue779PreRoundScenario>[0]) =>
  Effect.gen(function* ready() {
    const { preRound } = yield* makeIssue779PreRoundScenario(options);
    const publication = yield* publishPricingLineValues({
      candidateRef,
      decision: preRound.decision,
      preRound,
      publicationProfileVersion: PRICING_CZK_PUBLICATION_PROFILE_VERSION,
    });
    if (publication.outcome !== 'LINE_VALUES_PUBLISHED') {
      return yield* Effect.die('The fixture must publish its lines');
    }
    const total = yield* calculatePricingCommercialTotals({
      candidateRef,
      decision: preRound.decision,
      preRound,
      publishedLines: publication.publishedLines,
    });
    return total.outcome === 'COMMERCIAL_TOTAL_READY' ? total : yield* Effect.die('The fixture must total its lines');
  });

describe('Purchase-purpose price contributions (#898, #892)', () => {
  it.effect('states, per published line, every contribution of the composition and nothing else', () =>
    Effect.gen(function* contributions() {
      const total = yield* readyTotal({
        discounts: ['0', '0', '0'],
        feeAmount: '0',
        priceAmount: '900',
        promotionAmount: '0',
      });
      const stated = contributionsOf(total);
      expect(stated.map(({ contributionFamily }) => contributionFamily)).toContain('BASE_PRICE');
      // The stated contributions of a line add up to the line the owner published, and only that line.
      for (const line of total.publishedLines) {
        const mine = stated.filter(({ occurrenceId }) => occurrenceId === line.occurrenceId);
        const sum = mine.reduce((accumulator, { amount }) => accumulator + units(amount.amount), 0n);
        expect(sum).toBe(units(line.publishedLineValue.amount));
        expect(mine.every(({ amount }) => amount.currencyCode === total.decision.currencyCode)).toBe(true);
      }
    }),
  );

  it.effect('states the fee, discount and Promotion contributions the line was composed of', () =>
    Effect.gen(function* richer() {
      const total = yield* readyTotal({
        discounts: ['40', '40', '40'],
        feeAmount: '10',
        priceAmount: '900',
        promotionAmount: '-10',
      });
      const stated = contributionsOf(total);
      const families = new Set(stated.map(({ contributionFamily }) => contributionFamily));
      expect(families).toContain('COMMERCIAL_FEE');
      expect(families).toContain('PRICING_DISCOUNT');
      expect(families).toContain('PROMOTION_ALLOCATION');
      for (const line of total.publishedLines) {
        const sum = stated
          .filter(({ occurrenceId }) => occurrenceId === line.occurrenceId)
          .reduce((accumulator, { amount }) => accumulator + units(amount.amount), 0n);
        expect(sum).toBe(units(line.publishedLineValue.amount));
      }
    }),
  );
});
