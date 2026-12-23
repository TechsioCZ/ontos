/**
 * The public key of one value of one Variant Axis of a Product. Catalog identifies a value by a digest of the stored value
 * without a secret, so a caller who knows the Tenant, the axis and a guess of the value could confirm the guess against
 * it, and for a Product with one axis it is the Variant's own recorded combination key. That digest never leaves the
 * edge: the public key is an HMAC of it under a key derived from `ONTOS_STOREFRONT_CURSOR_KEY` for this one use, bound
 * to the verified Tenant, the Product and the axis.
 *
 * - The same value of the same Product has the same key on every request and in every locale, so a storefront can match
 *   a Variant's `axisValues` to the axis values it is shown; another Tenant, Product or axis gives another key.
 * - It is no position: it says nothing of order or of how many values there are.
 * - After the deployment key is rotated every key changes. A storefront keeps none beyond the answer it came with: a
 *   Variant is named by its id.
 */
import { Config, Effect, Redacted, Schema } from 'effect';
import { Mac } from 'effect/crypto';
import { Base64, Hex } from 'effect/encoding';

const KEY_LABEL = 'ontos.storefront.variant-axis-value.key.v1';
const CONTEXT_LABEL = 'ontos.storefront.variant-axis-value.v1';

const utf8 = new TextEncoder();
const encodeContext = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * The deployment's cursor key, derived once more for this one use, so the public keys share no key with the sealed
 * cursors and positions of the same deployment.
 */
export const variantAxisValueKeyring = Config.Redacted('ONTOS_STOREFRONT_CURSOR_KEY').pipe(
  Effect.flatMap((encoded) => encoded.pipe(Redacted.value, Base64.decode, Effect.fromResult)),
  Effect.flatMap((bytes) => Mac.key(Mac.hmacSha256, bytes)),
  Effect.flatMap((root) => Mac.Mac.pipe(Effect.flatMap((mac) => mac.sign(root, utf8.encode(KEY_LABEL))))),
  Effect.flatMap((derived) => Mac.key(Mac.hmacSha256, derived)),
);

/** What one public key is bound to: the verified Tenant, the Product, the axis and Catalog's identity of the value. */
export interface VariantAxisValue {
  readonly axisId: string;
  readonly catalogKey: string;
  readonly productId: string;
  readonly tenantId: string;
}

export const publicVariantAxisValueKey = Effect.fn('VariantAxisKey.public')(function* publicKey(
  key: Mac.Key,
  { axisId, catalogKey, productId, tenantId }: VariantAxisValue,
) {
  const mac = yield* Mac.Mac;
  const data = yield* encodeContext([CONTEXT_LABEL, tenantId, productId, axisId, catalogKey]).pipe(Effect.orDie);
  return Hex.encode(yield* mac.sign(key, utf8.encode(data)).pipe(Effect.orDie));
});
