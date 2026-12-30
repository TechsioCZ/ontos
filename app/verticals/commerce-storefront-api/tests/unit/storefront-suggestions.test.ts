import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, decodeJson, json, makeWire } from './storefront-wire-edge.ts';

const suggestion = {
  hasPhoto: true,
  nameKey: 'vruty din 7997',
  product: {
    currentPriceMinor: 100,
    gallery: ['/vruty.jpg'],
    id: 'vruty',
    name: 'Vruty DIN 7997',
    sku: 'P-1',
    stockOnHand: 40,
    unit: 'ks',
  },
  skuKey: 'p-1',
  text: 'vruty din7997',
  variants: [
    ['v30', 'M8 x 30', 'SKU-30', 'm8x30', 'IN_STOCK', 40, 121, 100, 100, 'ks', 5, null, null, null, null],
    ['v40', 'M8 x 40', 'SKU-40', 'm8x40', 'UNKNOWN', 0, 0, 100, null, 'ks', null, null, null, '/40.jpg', null],
  ],
};

it.live('RD-01 answers a page of header-search suggestions as Merchandise states it, without any other field', () =>
  Effect.gen(function* suggestionsPage() {
    const answer = {
      orders: [],
      products: [],
      productsNextOffset: 1,
      revision: 7,
      suggestions: [suggestion],
      total: 2,
    };
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, () =>
      json(200, {
        ...answer,
        suggestions: [{ ...suggestion, product: { ...suggestion.product, description: 'never answered' } }],
      }),
    );
    const view = {
      storefront: true,
      storefrontCatalog: { includeCategories: false, mode: 'suggestions', storefrontAppId: 'akros-storefront' },
    };
    const read = {
      channel: 'B2C',
      headers: { origin: STOREFRONT_ORIGIN },
      method: 'POST',
      path: '/currency-aware/merchandise/records',
    } as const;
    const page = yield* wire.send({ ...read, body: { view } });
    expect(page.status).toBe(200);
    expect(decodeJson(page.text)).toStrictEqual(answer);
    expect(wire.calls.map(({ body }) => body)).toStrictEqual([{ view }]);
    const unknown = { ...view, storefrontCatalog: { ...view.storefrontCatalog, mode: 'everything' } };
    expect((yield* wire.send({ ...read, body: { view: unknown } })).status).toBe(400);
    expect(wire.calls).toHaveLength(1);
  }),
);
