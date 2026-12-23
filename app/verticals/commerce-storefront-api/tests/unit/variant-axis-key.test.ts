import { ConfigProvider, Effect, Exit, Layer } from 'effect';
import { Digest, Mac, SecureRandom } from 'effect/crypto';
import { Base64, Hex } from 'effect/encoding';
import { describe, expect, it } from 'effect-rstest';

import { publicVariantAxisValueKey, variantAxisValueKeyring } from '../../api/ingress/variant-axis-key.ts';

const tenantId = '50000000-0000-4000-8000-000000000001';
const productId = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const axisId = '5a1eaf07-ec5d-4fa8-a0cd-8e1e5e8bef66';
/** Catalog's own key of a one-word text value: a digest without a secret, so a guess of the word can be checked. */
const catalogKey = 'a'.repeat(64);
const value = { axisId, catalogKey, productId, tenantId };

const configured = (fill: number) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({ ONTOS_STOREFRONT_CURSOR_KEY: Base64.encode(new Uint8Array(32).fill(fill)) }),
  );
const mac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));
const keyed = (fill: number) => Layer.mergeAll(mac, Digest.layerWebCrypto, configured(fill));

const publicKeyOf = (input: typeof value) =>
  Effect.gen(function* publicKey() {
    const key = yield* variantAxisValueKeyring;
    return yield* publicVariantAxisValueKey(key, input);
  });

describe('Public Variant Axis value key', () => {
  it.effect('is stable for the same value and differs for another Tenant, Product, axis or value', () =>
    Effect.gen(function* stableAndScoped() {
      const key = yield* publicKeyOf(value);
      expect(key).toMatch(/^[0-9a-f]{64}$/u);
      expect(yield* publicKeyOf(value)).toBe(key);
      for (const other of [
        { tenantId: '50000000-0000-4000-8000-000000000002' },
        { productId: '1c7a6b63-ae1f-4b64-8c8f-4a7a1a4dab22' },
        { axisId: '6b2fb018-fd6e-4ab9-b1de-9f2f6f9cc077' },
        { catalogKey: 'b'.repeat(64) },
      ]) {
        expect(yield* publicKeyOf({ ...value, ...other })).not.toBe(key);
      }
    }).pipe(Effect.provide(keyed(7))),
  );

  it.effect('reveals no Catalog key and cannot be recomputed without the deployment key', () =>
    Effect.gen(function* unguessable() {
      const key = yield* publicKeyOf(value).pipe(Effect.provide(keyed(7)));
      expect(key).not.toBe(catalogKey);
      // What a caller knows (the Tenant, the Product, the axis and Catalog's digest) does not recompute it.
      const digest = yield* Digest.Digest;
      const known = new TextEncoder().encode(JSON.stringify([tenantId, productId, axisId, catalogKey]));
      expect(Hex.encode(yield* digest.digest(Digest.sha256, known))).not.toBe(key);
      // Another deployment key gives another public key for the very same value.
      expect(yield* publicKeyOf(value).pipe(Effect.provide(keyed(8)))).not.toBe(key);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect('has no key without a usable deployment key', () =>
    Effect.gen(function* noKey() {
      const missing = yield* Effect.exit(
        variantAxisValueKeyring.pipe(
          Effect.provide(Layer.merge(mac, ConfigProvider.layer(ConfigProvider.fromUnknown({})))),
        ),
      );
      expect(Exit.isFailure(missing)).toBe(true);
    }),
  );
});
