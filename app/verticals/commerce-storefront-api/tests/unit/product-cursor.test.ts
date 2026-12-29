import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import { ConfigProvider, Duration, Effect, Exit, Layer, Schema } from 'effect';
import { Aead, SecureRandom } from 'effect/crypto';
import { Base64, Base64Url } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  ProductCursorRefused,
  openProductCursor,
  productCursorKey,
  sealProductCursor,
} from '../../api/ingress/product-cursor.ts';
import type { ProductCursorBinding } from '../../api/ingress/product-cursor.ts';

const position = {
  after: CustomerProductIdSchema.make('0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11'),
  marketId: '7c1c1a4e-2c2b-4b0e-8d55-2f1e8f7b6a22',
};
const binding: ProductCursorBinding = {
  channel: 'B2C',
  locale: 'cs-CZ',
  marketSelector: null,
  sellingLegalEntityId: 'company-a',
  storefrontAppId: 'shop-cz',
  tenantId: 'tenant-a',
};
const configured = (value: Uint8Array) =>
  ConfigProvider.fromUnknown({ ONTOS_STOREFRONT_CURSOR_KEY: Base64.encode(value) });
const crypto = Aead.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
const keyed = Layer.merge(crypto, ConfigProvider.layer(configured(new Uint8Array(32).fill(7))));

/** Every other request context: a cursor opens in exactly the one it was sealed for. */
const foreign: readonly Partial<ProductCursorBinding>[] = [
  { locale: 'en' },
  { marketSelector: position.marketId },
  { sellingLegalEntityId: 'company-b' },
  { storefrontAppId: 'shop-sk' },
  { tenantId: 'tenant-b' },
];

describe('Product list cursor', () => {
  it.layer(keyed)((suite) => {
    suite.effect('opens only in the context it was sealed for and never shows the Catalog cursor', () =>
      Effect.gen(function* sealedForOneContext() {
        const key = yield* productCursorKey;
        const cursor = yield* sealProductCursor(key, binding, position);
        expect(cursor).toMatch(/^[\w-]+$/u);
        const bytes = yield* Effect.fromResult(Base64Url.decode(cursor));
        for (const secret of [position.after, position.after.replaceAll('-', ''), position.marketId]) {
          expect(cursor).not.toContain(secret);
          expect(new TextDecoder().decode(bytes)).not.toContain(secret);
        }
        expect(yield* openProductCursor(key, binding, cursor)).toStrictEqual(position);
        // The same position sealed twice is not recognisable as the same position.
        expect(yield* sealProductCursor(key, binding, position)).not.toBe(cursor);
        for (const change of foreign) {
          const refused = yield* Effect.flip(openProductCursor(key, { ...binding, ...change }, cursor));
          expect(Schema.is(ProductCursorRefused)(refused)).toBe(true);
        }
      }),
    );

    suite.effect('refuses a tampered, truncated, plain or differently keyed cursor', () =>
      Effect.gen(function* tampered() {
        const key = yield* productCursorKey;
        const cursor = yield* sealProductCursor(key, binding, position);
        const bytes = yield* Effect.fromResult(Base64Url.decode(cursor));
        const flipped = [0, 12, bytes.length - 1].map((index) => {
          const changed = Uint8Array.from(bytes);
          changed[index] = ((changed[index] ?? 0) + 1) % 256;
          return Base64Url.encode(changed);
        });
        const otherKey = yield* productCursorKey.pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, configured(new Uint8Array(32).fill(8))),
        );
        const sealedElsewhere = yield* sealProductCursor(otherKey, binding, position);
        for (const refusedCursor of [...flipped, cursor.slice(0, 20), 'AAAA', 'a', position.after, sealedElsewhere]) {
          const refused = yield* Effect.flip(openProductCursor(key, binding, refusedCursor));
          expect(Schema.is(ProductCursorRefused)(refused)).toBe(true);
        }
      }),
    );
  });
  it.layer(keyed)((suite) => {
    suite.effect('expires', () =>
      Effect.gen(function* expiry() {
        const key = yield* productCursorKey;
        const cursor = yield* sealProductCursor(key, binding, position);
        yield* TestClock.adjust(Duration.minutes(29));
        expect(yield* openProductCursor(key, binding, cursor)).toStrictEqual(position);
        yield* TestClock.adjust(Duration.minutes(1));
        const refused = yield* Effect.flip(openProductCursor(key, binding, cursor));
        expect(Schema.is(ProductCursorRefused)(refused)).toBe(true);
      }),
    );
  });
  it.layer(crypto)((suite) => {
    suite.effect('needs a configured 32 byte key', () =>
      Effect.gen(function* requiredKey() {
        const missing = ConfigProvider.fromUnknown({});
        const unusable = [missing, configured(new Uint8Array(16)), configured(new Uint8Array(33))];
        for (const provider of unusable) {
          const answer = yield* Effect.exit(
            productCursorKey.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider)),
          );
          expect(Exit.isFailure(answer)).toBe(true);
        }
      }),
    );
  });
});
