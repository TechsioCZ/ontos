import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { StorefrontProductGroupsSchema } from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import type { StorefrontProductGroupsQuestion } from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { Clock, Duration, Effect, Match, Schema } from 'effect';
import { Aead, SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

const { fields } = StorefrontProductGroupsSchema.fields.groups.value;
const positionSchema = Schema.Struct({
  afterGroupId: Schema.optionalKey(fields.groupId),
  anchor: Schema.optionalKey(
    Schema.Struct({
      groupId: fields.groupId,
      memberId: fields.members.value.fields.memberId,
      revision: fields.revision,
    }),
  ),
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  undisclosed: Schema.optionalKey(Schema.Literal(true)),
});
export type GroupPosition = typeof positionSchema.Type;
const sealedSchema = Schema.fromJsonString(Schema.Struct({ expiresAt: Schema.Finite, position: positionSchema }));
const nonceBytes = 12;
const utf8 = new TextEncoder();
const encodeContext = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
export const groupBinding = (
  channel: StorefrontChannelRequestContext,
  { locale, marketId, selector }: StorefrontProductGroupsQuestion,
) => {
  const context = [
    'ontos.storefront.product-group-cursor.v1',
    channel.tenantId,
    channel.storefrontAppId,
    channel.sellingLegalEntityId,
    channel.channel,
    marketId,
    locale,
    selector.operation,
  ];
  const filters = Match.value(selector).pipe(
    Match.discriminatorsExhaustive('operation')({
      ID: ({ groupId }) => [groupId],
      MEMBERS: () => [],
      PAGE: ({ categoryId, limit }) => [categoryId ?? '', String(limit)],
      SLUG: ({ slug }) => [slug],
    }),
  );
  return encodeContext([...context, ...filters]).pipe(
    Effect.map((value) => utf8.encode(value)),
    Effect.orDie,
  );
};

export const sealGroupPosition = Effect.fn('GroupCursor.seal')(function* seal(
  key: Aead.Key,
  aad: Uint8Array,
  position: GroupPosition,
) {
  const aead = yield* Aead.Aead;
  const random = yield* SecureRandom.SecureRandom;
  const expiresAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(Duration.minutes(30));
  const [plaintext, nonce] = yield* Effect.all(
    [Schema.encodeEffect(sealedSchema)({ expiresAt, position }).pipe(Effect.orDie), random.randomBytes(nonceBytes)],
    { concurrency: 1 },
  );
  // Ciphertext length must not identify a hidden group. Three 120-byte ASCII selectors plus the JSON envelope
  // fit 640 bytes, leaving room for nonce, tag and base64url within the wire schema. Space is JSON whitespace.
  const sealed = yield* aead.encrypt(key, utf8.encode(plaintext.padEnd(640)), { aad, nonce }).pipe(Effect.orDie);
  const bytes = new Uint8Array(nonce.length + sealed.length);
  bytes.set(nonce);
  bytes.set(sealed, nonce.length);
  return Base64Url.encode(bytes);
});
export class GroupCursorRefused extends Schema.TaggedError<GroupCursorRefused>()('GroupCursorRefused', {}) {}
export const openGroupPosition = Effect.fn('GroupCursor.open')(
  function* open(key: Aead.Key, aad: Uint8Array, cursor: string) {
    const aead = yield* Aead.Aead;
    const bytes = yield* Effect.fromResult(Base64Url.decode(cursor));
    const plaintext = yield* aead.decrypt(key, bytes.subarray(nonceBytes), {
      aad,
      nonce: bytes.subarray(0, nonceBytes),
    });
    const { expiresAt, position } = yield* Schema.decodeUnknownEffect(sealedSchema)(
      new TextDecoder().decode(plaintext),
    );
    if ((yield* Clock.currentTimeMillis) >= expiresAt) {
      return yield* new GroupCursorRefused();
    }
    return position;
  },
  Effect.catchTags({
    CryptoError: () => new GroupCursorRefused(),
    EncodingError: () => new GroupCursorRefused(),
    SchemaError: () => new GroupCursorRefused(),
  }),
);
