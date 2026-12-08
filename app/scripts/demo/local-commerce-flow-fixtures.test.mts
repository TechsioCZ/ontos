import { DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { promotionDraft } from './local-commerce-flow-fixtures.mts';
import { seededMarketId } from './seed-eshop-markets.mts';

it.effect('scopes the weekend discount to the seeded Czech storefront market and ends it on Monday', () =>
  Effect.gen(function* verifyPromotion() {
    const { meaning } = yield* promotionDraft;
    expect(meaning.family).toBe('AUTOMATIC_CART');
    expect(meaning.benefit).toEqual({ kind: 'PERCENTAGE', percentage: '10' });
    expect(meaning.eligibility.commercialScopes).toEqual([
      {
        channelId: 'B2C',
        marketId: seededMarketId('kavarna-cz'),
        sellingLegalEntityId: '71000000-0000-4000-8000-000000000023',
      },
    ]);
    expect(meaning.effectivePeriod.to && DateTime.formatIso(meaning.effectivePeriod.to)).toBe(
      '2027-01-18T00:00:00.000Z',
    );
  }),
);
