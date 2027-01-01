import { ApplyPlaceStorefrontOrderCommandSchema } from '@app/merchandise-storefront-contracts/storefront-order';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const decode = Schema.decodeUnknownSync(ApplyPlaceStorefrontOrderCommandSchema);
const order = (note: string) =>
  ({
    _tag: 'PlaceStorefrontOrder',
    clientRequestId: 'client-request-0001',
    lines: [{ expectedUnitPriceMinor: 100, productId: 'product-1', quantity: 1 }],
    note,
    shippingMethod: 'PPL',
  }) as const;

it('accepts a 160-character storefront note and rejects a 161-character one', () => {
  const note = 'ěščřžýáíéůú'.repeat(16).slice(0, 160);
  expect(note).toHaveLength(160);
  expect(decode(order(note))).toMatchObject({ note });
  expect(() => decode(order(`${note}X`))).toThrow();
});
