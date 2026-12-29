import { PurchasePurposeTermsSchema } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PricingVoucherChoicesSchema } from '@app/pricing-contracts/pricing-decision';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { promotionStatementOf } from '../../src/services/purchase-purpose-pricing.service.ts';
import { cartSetFixture } from './support/promotion-application-set.fixture.ts';
import { unitPriceFixtureTenantId } from './support/unit-price-calculation.fixture.ts';

/*
 * E29 #1957 H5: a Shipping voucher is not passed off as a resolved Shipping charge. Pricing states the held Shipping
 * Voucher as not evaluated, even when Promotion's merchandise answer applied a Voucher of the same id, and the published
 * terms hold no Shipping amount to state a zero in.
 */
const shippingVoucher = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';

describe('a held Shipping Voucher is not a resolved Shipping charge (#1957 H5)', () => {
  it.effect('states the held Shipping Voucher as not evaluated, never applied, whatever Promotion applied', () =>
    Effect.gen(function* shippingNotEvaluated() {
      const choices = yield* Schema.decodeUnknownEffect(PricingVoucherChoicesSchema)({
        product: [],
        shippingVoucherId: shippingVoucher,
      });
      for (const winner of ['AUTOMATIC', { voucherId: shippingVoucher }] as const) {
        const applicationSet = yield* cartSetFixture(unitPriceFixtureTenantId, 'a', winner);
        expect(promotionStatementOf({ applicationSet, kind: 'ASKED' }, choices)).toStrictEqual({
          kind: 'APPLICATION_SET',
          voucherOutcomes: [{ outcome: 'SHIPPING_NOT_EVALUATED', slot: 'SHIPPING', voucherId: shippingVoucher }],
        });
      }
      // A candidate that holds a Shipping Voucher is never turned into "no applicable offer" either.
      expect(
        promotionStatementOf(
          { applicationSet: yield* cartSetFixture(unitPriceFixtureTenantId, 'a', 'NONE'), kind: 'ASKED' },
          choices,
        ),
      ).toMatchObject({ kind: 'APPLICATION_SET' });
    }),
  );

  it.effect('publishes no Shipping amount, so no zero Shipping charge can be stated by the terms', () =>
    Effect.sync(() => {
      const published = Object.keys(PurchasePurposeTermsSchema.fields);
      expect(published.filter((field) => /ship|deliver|freight|postage/iu.test(field))).toEqual([]);
    }),
  );
});
