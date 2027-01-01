import { Effect, Result, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { TenantMediaAssetKeySchema } from './identity.ts';
import { MEDIA_IMAGE_LIMITS, detectImageMimeType } from './media-image-contract.ts';
import type { MediaImageMimeType, MediaImageUpload, MediaRendition } from './media-image-contract.ts';
import type { AdmittedImage } from './media-image-store.ts';
import { MediaUploadRejected } from './media-upload-rejected.ts';
import { sha256HexOfPrivate } from './rendition-object.ts';

const rejected = (code: MediaUploadRejected['code'], reason: string) => new MediaUploadRejected({ code, reason });

const isAssetIdentity = Schema.is(TenantMediaAssetKeySchema);

export interface ValidatedRendition {
  readonly bytes: Uint8Array;
  readonly contentSha256: string;
  readonly height: number | undefined;
  readonly mimeType: MediaImageMimeType;
  readonly rendition: MediaRendition;
  readonly width: number | undefined;
}

const validateRendition = Effect.fn('CoreMedia.validateRendition')(function* validateRendition(
  rendition: MediaRendition,
  input: MediaImageUpload['full'],
  maxBytes: number,
) {
  const decoded = Base64.decode(input.contentBase64);
  if (Result.isFailure(decoded) || decoded.success.byteLength === 0) {
    return yield* rejected('media_content_invalid', 'The image content is not valid base64');
  }
  const bytes = decoded.success;
  if (bytes.byteLength > maxBytes) {
    return yield* rejected('media_too_large', `The image exceeds the ${maxBytes} byte limit`);
  }
  const mimeType = detectImageMimeType(bytes);
  if (mimeType === undefined) {
    return yield* rejected('media_type_unsupported', 'Only JPEG, PNG and WebP images are accepted');
  }
  const contentSha256 = yield* sha256HexOfPrivate(bytes);
  return {
    bytes,
    contentSha256,
    height: input.height,
    mimeType,
    rendition,
    width: input.width,
  } satisfies ValidatedRendition;
});

/** Whether `contentBase64`, already decoded to `bytes`, is exactly their canonical encoding. Decoding fixes every
 * character but line breaks, which the length excludes, and the unused bits of the last group, which is encoded again. */
export const isCanonicalBase64 = (contentBase64: string, bytes: Uint8Array) =>
  contentBase64.length === Math.ceil(bytes.length / 3) * 4 &&
  contentBase64.endsWith(Base64.encode(bytes.subarray(Math.floor((bytes.length - 1) / 3) * 3)));

// Snapshot the admitted scalars before any asynchronous work. Exact string comparison also binds the bytes,
// dimensions and filename without copying or persisting base64 in any proof. The receipt lives only for this call.
export const snapshot = (input: AdmittedImage): AdmittedImage => ({
  legalEntityId: input.legalEntityId,
  mediaAssetId: input.mediaAssetId,
  target: { ...input.target },
  tenantId: input.tenantId,
  upload:
    input.upload.thumbnail === undefined
      ? { filename: input.upload.filename, full: { ...input.upload.full } }
      : { filename: input.upload.filename, full: { ...input.upload.full }, thumbnail: { ...input.upload.thumbnail } },
});
const sameUpload = (left: MediaImageUpload['thumbnail'], right: MediaImageUpload['thumbnail']) =>
  left?.contentBase64 === right?.contentBase64 && left?.height === right?.height && left?.width === right?.width;
export const sameAdmission = (left: AdmittedImage, right: AdmittedImage) =>
  left.tenantId === right.tenantId &&
  left.legalEntityId === right.legalEntityId &&
  left.mediaAssetId === right.mediaAssetId &&
  left.target.moduleKey === right.target.moduleKey &&
  left.target.resourceType === right.target.resourceType &&
  left.target.resourceId === right.target.resourceId &&
  left.target.linkKind === right.target.linkKind &&
  left.target.tenantOnly === right.target.tenantOnly &&
  left.upload.filename === right.upload.filename &&
  sameUpload(left.upload.full, right.upload.full) &&
  sameUpload(left.upload.thumbnail, right.upload.thumbnail);

export const validateImage = Effect.fn('CoreMedia.validateImage')(function* validateImage(input: AdmittedImage) {
  if ((input.legalEntityId === undefined) !== (input.target.tenantOnly === true) || !isAssetIdentity(input)) {
    return yield* rejected('media_content_invalid', 'The owner and media scopes differ');
  }
  const full = yield* validateRendition('full', input.upload.full, MEDIA_IMAGE_LIMITS.fullMaxBytes);
  const renditions: ValidatedRendition[] = [full];
  if (input.upload.thumbnail !== undefined) {
    renditions.push(
      yield* validateRendition('thumbnail', input.upload.thumbnail, MEDIA_IMAGE_LIMITS.thumbnailMaxBytes),
    );
  }
  return { full, renditions };
});
