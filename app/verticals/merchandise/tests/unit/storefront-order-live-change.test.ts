import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { PlaceStorefrontOrderPayloadSchema } from '../../shared/actions/place-storefront-order.ts';
import { placeStorefrontOrderAction } from '../../src/actions/place-storefront-order.action.ts';
import { registrations } from './registered-action-http-fixture.ts';

type Command = (typeof PlaceStorefrontOrderPayloadSchema.Encoded)['command'];

const id = '50000000-0000-4000-8000-000000000001';
const decode = Schema.decodeSync(PlaceStorefrontOrderPayloadSchema);
const announces = (command: Command) =>
  placeStorefrontOrderAction.descriptor.announcesLiveChange?.(decode({ command, expectedRevision: 0 }));

const order = {
  _tag: 'PlaceStorefrontOrder',
  clientRequestId: id,
  contact: { email: 'owner@example.test', name: 'Owner', phone: '+420123456789' },
  deliveryAddress: { city: 'Praha', country: 'CZ', postalCode: '11000', street: 'Main' },
  expectedShippingPriceMinor: 0,
  lines: [{ expectedUnitPriceMinor: 100, productId: id, quantity: 1 }],
  shippingMethod: 'OSOBNI_ODBER',
} as const;

it('announces an order, but neither its quote nor a saved cart nor a feed run', () => {
  expect(announces(order)).toBe(true);
  expect(announces({ ...order, dryRun: false })).toBe(true);
  expect(announces({ ...order, dryRun: true })).toBe(false);
  expect(
    announces({
      _tag: 'SaveCustomerCarts',
      collection: { activeCartId: 'first', carts: [{ cart: { lines: [], version: 3 }, id: 'first', name: 'Košík 1' }] },
      customerAccountId: id,
      marketId: id,
    }),
  ).toBe(false);
  expect(
    announces({
      _tag: 'RecordFeedRun',
      feed: 'google.xml',
      marketId: id,
      run: {
        counts: { excluded: 0, offers: 1, problems: 0, products: 1 },
        finishedAt: '2027-01-01T10:01:00.000Z',
        problems: [],
        result: 'SUCCEEDED',
        startedAt: '2027-01-01T10:00:00.000Z',
      },
      storefrontAppId: 'akros-storefront',
    }),
  ).toBe(false);
});

it('leaves every other command announced: products, prices, stock, markets and order changes', () => {
  expect(registrations.filter(({ descriptor }) => descriptor.announcesLiveChange !== undefined)).toEqual([
    placeStorefrontOrderAction,
  ]);
});
