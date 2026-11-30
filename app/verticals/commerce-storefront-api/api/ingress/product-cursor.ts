/**
 * The Product list cursor. Its position is the last listed Product or, when a request's scan budget ended first, the
 * last candidate Catalog examined, which may be a Product the visitor may not see. So it leaves the edge only sealed:
 * encrypted and authenticated with the deployment's key, bound to the exact request context, and expiring. The edge
 * keeps no state; any instance with the key opens it.
 */
import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import { Clock, Config, Duration, Effect, Redacted, Schema } from 'effect';
import { Aead, SecureRandom } from 'effect/crypto';
import { Base64, Base64Url } from 'effect/encoding';

const CURSOR_LIFETIME = Duration.minutes(30);
const NONCE_BYTES = 12;
const algorithm = Aead.aes256Gcm;

/** Required deployment configuration, 32 random bytes in base64: there is no default and no unsealed cursor. */
export const productCursorKey = Config.Redacted('ONTOS_STOREFRONT_CURSOR_KEY').pipe(
  Effect.flatMap((encoded) => Effect.fromResult(Base64.decode(Redacted.value(encoded)))),
  Effect.flatMap((bytes) => Aead.key(algorithm, bytes)),
);

/** The verified request context a cursor belongs to. A cursor of any other one does not open. */
export interface ProductCursorBinding {
  readonly channel: 'B2C';
  readonly locale: string;
  /** The `marketId` the storefront stated, or `null` when it stated none. */
  readonly marketSelector: string | null;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

const PositionSchema = Schema.Struct({
  /** The Catalog position the next page starts after. It never leaves the edge unsealed. */
  after: CustomerProductIdSchema,
  /** The Market the traversal was decided for. */
  marketId: Schema.toEncoded(Schema.String.pipe(Schema.brand('MarketId'))),
});
export type ProductCursorPosition = typeof PositionSchema.Type;

const SealedSchema = Schema.fromJsonString(Schema.Struct({ ...PositionSchema.fields, expiresAt: Schema.Finite }));
const encodeSealed = Schema.encodeEffect(SealedSchema);
const decodeSealed = Schema.decodeUnknownEffect(SealedSchema);
const encodeContext = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const utf8 = new TextEncoder();
/** An absent Market selector is the empty string, which no selector can be. */
const associatedData = ({
  channel,
  locale,
  marketSelector,
  sellingLegalEntityId,
  storefrontAppId,
  tenantId,
}: ProductCursorBinding) =>
  encodeContext([
    'ontos.storefront.product-cursor.v1',
    tenantId,
    storefrontAppId,
    sellingLegalEntityId,
    channel,
    locale,
    marketSelector ?? '',
  ]).pipe(
    Effect.map((context) => utf8.encode(context)),
    Effect.orDie,
  );

export const sealProductCursor = Effect.fn('ProductCursor.seal')(function* seal(
  key: Aead.Key,
  binding: ProductCursorBinding,
  position: ProductCursorPosition,
) {
  const aead = yield* Aead.Aead;
  const random = yield* SecureRandom.SecureRandom;
  const expiresAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(CURSOR_LIFETIME);
  const [plaintext, nonce, aad] = yield* Effect.all(
    [
      encodeSealed({ ...position, expiresAt }).pipe(Effect.orDie),
      random.randomBytes(NONCE_BYTES),
      associatedData(binding),
    ],
    { concurrency: 1 },
  );
  const sealed = yield* aead.encrypt(key, utf8.encode(plaintext), { aad, nonce }).pipe(Effect.orDie);
  const bytes = new Uint8Array(nonce.length + sealed.length);
  bytes.set(nonce);
  bytes.set(sealed, nonce.length);
  return Base64Url.encode(bytes);
});

/** A tampered, foreign or expired cursor: nothing says which, and nothing of its content is used. */
export class ProductCursorRefused extends Schema.TaggedError<ProductCursorRefused>()('ProductCursorRefused', {}) {}

export const openProductCursor = Effect.fn('ProductCursor.open')(
  function* open(key: Aead.Key, binding: ProductCursorBinding, cursor: string) {
    const aead = yield* Aead.Aead;
    const bytes = yield* Effect.fromResult(Base64Url.decode(cursor));
    const aad = yield* associatedData(binding);
    const plaintext = yield* aead.decrypt(key, bytes.subarray(NONCE_BYTES), {
      aad,
      nonce: bytes.subarray(0, NONCE_BYTES),
    });
    const { expiresAt, ...position } = yield* decodeSealed(new TextDecoder().decode(plaintext));
    if ((yield* Clock.currentTimeMillis) >= expiresAt) {
      return yield* new ProductCursorRefused();
    }
    return position;
  },
  Effect.catchTags({
    CryptoError: () => new ProductCursorRefused(),
    EncodingError: () => new ProductCursorRefused(),
    SchemaError: () => new ProductCursorRefused(),
  }),
);
