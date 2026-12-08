import { DateTime, Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';

import { demoTenantId } from './fixture-ids.mts';
import { cartFixturePayload, promotionDraft } from './local-commerce-flow-fixtures.mts';

it.effect('scopes the weekend discount to the Akros market received from its catalog owner', () =>
  Effect.gen(function* verifyPromotion() {
    const { meaning } = yield* promotionDraft('akros-fixture-market');
    expect(meaning.family).toBe('AUTOMATIC_CART');
    expect(meaning.benefit).toEqual({ kind: 'PERCENTAGE', percentage: '10' });
    expect(meaning.eligibility.commercialScopes).toEqual([
      {
        channelId: 'B2C',
        marketId: 'akros-fixture-market',
        sellingLegalEntityId: '71000000-0000-4000-8000-000000000024',
      },
    ]);
    expect(meaning.effectivePeriod.to && DateTime.formatIso(meaning.effectivePeriod.to)).toBe(
      '2027-01-18T00:00:00.000Z',
    );
  }),
);

const catalogRef = <const T extends string>(resourceType: T, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId: demoTenantId,
});

it.effect('creates one piece per catalog selection and refuses an empty catalog', () =>
  Effect.gen(function* verifyCart() {
    const productRef = catalogRef('commerce.catalog.product', '75400000-0000-4000-8000-000000000001');
    const variantRef = catalogRef('commerce.catalog.variant', '75400000-0000-4000-8000-000000000002');
    const unitRef = catalogRef('commerce.catalog.product-unit', '75400000-0000-4000-8000-000000000003');
    expect(yield* cartFixturePayload({ products: [{ productRef, variantRef }] }, unitRef)).toEqual({
      entries: [{ kind: 'ADD', quantity: { amount: '1', unitRef }, selection: { productRef, variantRef } }],
    });
    expect(Exit.isFailure(yield* Effect.exit(cartFixturePayload({ products: [] }, unitRef)))).toBe(true);
  }),
);
