import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { client, decodeJson, json, makeWire, unroutedStorefront } from './storefront-wire-edge.ts';
import type { Owners } from './storefront-wire-edge.ts';

const productId = '33333333-3333-4333-8333-333333333333';

describe('Current Product visibility (D25 D2-F10)', () => {
  it.live('asks Assortment on every detail read, and Catalog nothing about a Product it no longer discloses', () =>
    Effect.gen(function* withdrawn() {
      let disclosed = true;
      const owners: Owners = (request) => {
        if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
          return unroutedStorefront();
        }
        if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
          const outcome = disclosed ? 'DISCLOSABLE' : 'NOT_DISCLOSABLE';
          return json(200, { channel: 'B2C', marketId: client.tenantId, outcome });
        }
        return request.pathname.endsWith('/reads/customer-product-detail')
          ? json(200, { locale: 'cs-CZ', name: 'Židle', productId, translationStatus: 'PRESENT', variants: [] })
          : undefined;
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const read = () => wire.send({ channel: 'B2C', method: 'GET', path: `/products/${productId}?locale=cs-CZ` });
      const asked = (suffix: string) => wire.calls.filter(({ pathname }) => pathname.endsWith(suffix)).length;

      const legacy = yield* read();
      expect(legacy.status).toBe(200);
      expect(decodeJson(legacy.text)).toMatchObject({ locale: 'cs-CZ', name: 'Židle', productId });
      expect(decodeJson(legacy.text)).not.toHaveProperty('page');
      expect(asked('/reads/storefront-application-hosts')).toBe(1);
      disclosed = false;
      const hidden = yield* read();
      const decodeCode = Schema.decodeUnknownEffect(Schema.Struct({ code: Schema.String }));
      expect([hidden.status, (yield* decodeCode(decodeJson(hidden.text))).code]).toStrictEqual([
        404,
        'PRODUCT_NOT_FOUND_OR_VISIBLE',
      ]);
      expect(asked('/reads/storefront-product-visibility')).toBe(2);
      expect(asked('/reads/customer-product-detail')).toBe(1);
    }),
  );
});
