import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { decodeJson, json, makeWire } from './storefront-wire-edge.ts';

/*
 * The anonymous Product of a public B2B Channel (D27 #1720, ADR-0038 proposed amendment). The scripted Registry states
 * the application's Channels, and a publication of one only where a test says so.
 */

const productId = '55555555-5555-4555-8555-555555555555';
const variantId = '66666666-6666-4666-8666-666666666666';
const query = `locale=cs-CZ&marketId=cz-market`;
const purchase = `${query}&quantity=1&unitId=77777777-7777-4777-8777-777777777777`;
const decodeCode = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }));

it.live('refuses every B2B Product route, before any owner, for an application not stated public on B2B', () =>
  Effect.gen(function* refused() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, () => {});
    for (const path of [
      `/b2b-products/${productId}?${query}`,
      `/b2b-products/${productId}/variants/${variantId}/price?${purchase}`,
      `/b2b-products/${productId}/variants/${variantId}/availability?${purchase}`,
    ]) {
      const answer = yield* wire.send({
        channel: 'B2B',
        headers: { 'ontos-customer-session': null },
        method: 'GET',
        path,
      });
      expect([path, answer.status, decodeCode(decodeJson(answer.text)).code]).toEqual([
        path,
        403,
        'STOREFRONT_CHANNEL_FORBIDDEN',
      ]);
    }
    expect(wire.calls).toEqual([]);
  }),
);

it.live('serves no B2B Product from a visibility answer about another Channel', () =>
  Effect.gen(function* otherChannel() {
    const wire = yield* makeWire(
      makeCommerceStorefrontApiApiRuntime,
      ({ pathname }) =>
        pathname.endsWith('/reads/storefront-product-visibility')
          ? json(200, { channel: 'B2C', marketId: productId, outcome: 'DISCLOSABLE' })
          : undefined,
      { publicPublicationChannels: ['B2B'] },
    );
    const answer = yield* wire.send({
      channel: 'B2B',
      headers: { 'ontos-customer-session': null },
      method: 'GET',
      path: `/b2b-products/${productId}?locale=cs-CZ`,
    });
    expect([answer.status, decodeCode(decodeJson(answer.text)).code]).toEqual([503, 'PRODUCT_DATA_UNAVAILABLE']);
    expect(wire.calls.map(({ pathname }) => pathname.split('/reads/')[1])).toEqual(['storefront-product-visibility']);
  }),
);
