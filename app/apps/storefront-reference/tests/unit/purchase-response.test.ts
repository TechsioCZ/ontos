import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { asksForPurchase, purchaseResponseOf } from '../../src/bff/purchase-response.ts';
import { PURCHASE_MEDIA_TYPE } from '../../src/storefront/purchase-media-type.ts';
import { productView } from '../support/page-fixtures.ts';

const textOf = (response: Response) =>
  Effect.promise(() => response.text()).pipe(Effect.timeout('5 seconds'), Effect.provide(TestClock.layer()));

it('tells a request for purchase facts from a request for the page', () => {
  expect(asksForPurchase(PURCHASE_MEDIA_TYPE)).toBe(true);
  expect(asksForPurchase(`text/html, ${PURCHASE_MEDIA_TYPE}`)).toBe(true);
  expect(asksForPurchase('text/html,application/xhtml+xml')).toBe(false);
  expect(asksForPurchase(null)).toBe(false);
});

it.effect('answers the facts the gate released with the page, as they are, and never cacheably', () =>
  Effect.gen(function* released() {
    const response = purchaseResponseOf(Option.some(productView()));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain(PURCHASE_MEDIA_TYPE);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('vary')).toBe('Accept, storefront-quantity');
    expect(JSON.parse(yield* textOf(response))).toEqual({ purchase: productView().product?.purchase });
  }),
);

it.effect('answers 404 and nothing more when the gate released no page, or a page that has no facts', () =>
  Effect.gen(function* none() {
    const nothing = purchaseResponseOf(Option.none());
    expect(nothing.status).toBe(404);
    expect(nothing.headers.get('cache-control')).toBe('no-store');
    expect(nothing.headers.get('vary')).toBe('Accept, storefront-quantity');
    const { product } = productView();
    const { purchase: _facts, ...withoutFacts } = product ?? {
      name: '',
      purchaseScope: 'PUBLIC:-',
      variantParameter: '',
      variants: [],
    };
    const response = purchaseResponseOf(Option.some({ ...productView(), product: withoutFacts }));
    expect(response.status).toBe(404);
    expect(yield* textOf(response)).toBe('');
  }),
);
