import { Match, Schema } from 'effect';

import { MediaAssetRefSchema } from '../resources/media-asset.ts';

export { MediaAssetRefSchema } from '../resources/media-asset.ts';

/*
 * The public use of a Media Asset (D27, #1722, #1730): a Tenant's explicit, revocable statement that one confirmed
 * image may be read by anyone, by an opaque id that is nothing but that statement. Without a current grant no byte is
 * public. This file is browser-safe schemas and data only.
 */

/** The image types a grant may publish. Nothing a browser runs as a document (SVG, HTML) can be made public. */
export const PUBLIC_MEDIA_MIME_TYPES: readonly string[] = ['image/gif', 'image/jpeg', 'image/png', 'image/webp'];

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0) =>
  signature.every((byte, index) => bytes[offset + index] === byte);
const ascii = (text: string) => Array.from(text, (letter) => letter.codePointAt(0) ?? 0);

/** Whether the bytes carry the signature of the publishable type they are declared as. */
export const hasPublicMediaSignature = (mimeType: string, bytes: Uint8Array): boolean =>
  Match.value(mimeType).pipe(
    Match.when('image/jpeg', () => startsWith(bytes, [0xff, 0xd8, 0xff])),
    Match.when('image/png', () => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    Match.when('image/gif', () => startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))),
    Match.when('image/webp', () => startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)),
    Match.orElse(() => false),
  );

export const PublicMediaIdSchema = Schema.String.check(Schema.isUUID(), Schema.isLowercased()).pipe(
  Schema.brand('PublicMediaId'),
);
export type PublicMediaId = typeof PublicMediaIdSchema.Type;

/**
 * The Storefront Application a grant is for. A grant naming none publishes the image for every application of the
 * Tenant; a grant naming one publishes it under its own public id for that application alone, and is revoked alone.
 */
const canonicalUuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const storefrontApplicationId = Schema.optionalKey(
  canonicalUuid.pipe(Schema.brand('StorefrontApplicationId'), Schema.decodeTo(canonicalUuid)),
);

/** The anonymous route of the Shell host, below its public origin. */
export const PUBLIC_MEDIA_PATH_PREFIX = '/core/media/public/';

export const GrantPublicUsePayloadSchema = Schema.Struct({
  mediaAssetRef: MediaAssetRefSchema,
  storefrontApplicationId,
});
export type GrantPublicUsePayload = typeof GrantPublicUsePayloadSchema.Type;

export const GrantPublicUseResultSchema = Schema.Struct({
  mediaAssetRef: MediaAssetRefSchema,
  publicId: PublicMediaIdSchema,
});

/** Naming no application takes back every grant of the asset: the Tenant ends its publication altogether. */
export const RevokePublicUsePayloadSchema = Schema.Struct({
  mediaAssetRef: MediaAssetRefSchema,
  storefrontApplicationId,
});
export type RevokePublicUsePayload = typeof RevokePublicUsePayloadSchema.Type;

export const RevokePublicUseResultSchema = Schema.Struct({ mediaAssetRef: MediaAssetRefSchema });

/** The most assets one public-use question names. */
export const ASSET_PUBLIC_USE_MAX_REFS = 100;

/** No refs asks only for the Tenant's `revision`. */
export const AssetPublicUseRequestSchema = Schema.Struct({
  mediaAssetRefs: Schema.Array(MediaAssetRefSchema).check(Schema.isMaxLength(ASSET_PUBLIC_USE_MAX_REFS)),
  /**
   * The application the answer is published for: its own grant answers, else one for every application. Without it
   * only a grant for every application answers.
   */
  storefrontApplicationId,
});

/** One entry per asked ref, in order. `publicId` is present exactly while a ready asset holds a current grant. */
export const AssetPublicUseResponseSchema = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({ publicId: Schema.optionalKey(PublicMediaIdSchema), resourceRef: MediaAssetRefSchema }),
  ),
  /**
   * Equal for two answers only while no grant was made or revoked and no granted asset started or stopped being
   * ready. It names no asset: a caller that sees it differ asks again about everything it published.
   */
  revision: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(80))),
});
