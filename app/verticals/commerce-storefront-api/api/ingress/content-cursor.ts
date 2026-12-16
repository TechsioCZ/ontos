/**
 * The cursor of the Content discovery page. Content's own cursor names the last entry's use, subject and language, so
 * it leaves the edge only sealed with the deployment's cursor key: encrypted, authenticated, bound to the exact
 * storefront and filters it answered, and expiring. The edge keeps no state; any instance with the key opens it.
 */
import type { StorefrontChannel } from '@app/commerce-storefront-api-contracts';
import type { StorefrontContentScope } from '@app/commerce-storefront-api-contracts/contents';
import { PublishedContentSetCursorSchema } from '@app/content-contracts/published-content-set';
import type { PublishedContentSetCursor } from '@app/content-contracts/published-content-set';
import { Clock, Duration, Effect, Schema } from 'effect';
import { Aead, SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

const CURSOR_LIFETIME = Duration.minutes(30);
const NONCE_BYTES = 12;

/**
 * The verified request context a Content cursor or a scoped change position belongs to. Anything of another one does not
 * open. The Tenant scope names neither scope nor Channel, so a cursor sealed before scopes existed still opens for it.
 */
export interface ContentScopeBinding {
  readonly channel: StorefrontChannel;
  readonly scope: StorefrontContentScope;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

/** The context and filters a cursor belongs to. */
export interface ContentCursorBinding extends ContentScopeBinding {
  readonly language: string | null;
  readonly marketSelector: string | null;
  readonly useKey: string | null;
}

const SealedSchema = Schema.fromJsonString(
  Schema.Struct({
    expiresAt: Schema.Finite,
    position: PublishedContentSetCursorSchema,
    /** An earlier page of the traversal left out a use the edge cannot decide: the traversal never answers complete. */
    undecidedUseLeftOut: Schema.Boolean,
  }),
);

/** Where a traversal continues, and whether any page before it left out a use the edge cannot decide. */
export interface ContentCursorPosition {
  readonly position: PublishedContentSetCursor;
  readonly undecidedUseLeftOut: boolean;
}
const encodeContext = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const utf8 = new TextEncoder();

/**
 * An absent filter is the empty string, which no stated filter can be. A scoped cursor appends its scope and Channel,
 * so it is another length than a Tenant one and neither opens as the other.
 */
const associatedData = (binding: ContentCursorBinding) =>
  encodeContext([
    'ontos.storefront.content-cursor.v1',
    binding.tenantId,
    binding.storefrontAppId,
    binding.sellingLegalEntityId,
    binding.language ?? '',
    binding.useKey ?? '',
    binding.marketSelector ?? '',
    ...(binding.scope === 'TENANT' ? [] : [binding.scope, binding.channel]),
  ]).pipe(
    Effect.map((context) => utf8.encode(context)),
    Effect.orDie,
  );

export const sealContentCursor = Effect.fn('ContentCursor.seal')(function* seal(
  key: Aead.Key,
  binding: ContentCursorBinding,
  { position, undecidedUseLeftOut }: ContentCursorPosition,
) {
  const aead = yield* Aead.Aead;
  const random = yield* SecureRandom.SecureRandom;
  const expiresAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(CURSOR_LIFETIME);
  const [plaintext, nonce, aad] = yield* Effect.all(
    [
      Schema.encodeEffect(SealedSchema)({ expiresAt, position, undecidedUseLeftOut }).pipe(Effect.orDie),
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
export class ContentCursorRefused extends Schema.TaggedError<ContentCursorRefused>()('ContentCursorRefused', {}) {}

export const openContentCursor = Effect.fn('ContentCursor.open')(
  function* open(key: Aead.Key, binding: ContentCursorBinding, cursor: string) {
    const aead = yield* Aead.Aead;
    const bytes = yield* Effect.fromResult(Base64Url.decode(cursor));
    const aad = yield* associatedData(binding);
    const plaintext = yield* aead.decrypt(key, bytes.subarray(NONCE_BYTES), {
      aad,
      nonce: bytes.subarray(0, NONCE_BYTES),
    });
    const { expiresAt, position, undecidedUseLeftOut } = yield* Schema.decodeUnknownEffect(SealedSchema)(
      new TextDecoder().decode(plaintext),
    );
    if ((yield* Clock.currentTimeMillis) >= expiresAt) {
      return yield* new ContentCursorRefused();
    }
    return { position, undecidedUseLeftOut } satisfies ContentCursorPosition;
  },
  Effect.catchTags({
    CryptoError: () => new ContentCursorRefused(),
    EncodingError: () => new ContentCursorRefused(),
    SchemaError: () => new ContentCursorRefused(),
  }),
);
