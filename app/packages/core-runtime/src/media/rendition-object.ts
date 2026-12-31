import { Duration, Effect, Option, Stream } from 'effect';
import { Hex } from 'effect/encoding';

import { isImageProvider } from './asset-storage.ts';
import { settleRenditionWrite } from './disposal-executor.ts';
import { MEDIA_IMAGE_LIMITS, detectImageMimeType } from './media-image-contract.ts';
import { mediaStoreUnavailable as unavailable } from './media-store-unavailable.ts';
import { ObjectStorage } from './object-storage.ts';
import type { ObjectStorageService } from './object-storage.ts';
import { MediaRestoreHold } from './restore-hold.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaRenditionKey } from './storage-key.ts';
import { isSameStoredObject } from './verification.ts';

export const sha256Hex = (bytes: Uint8Array) =>
  Effect.tryPromise({
    catch: unavailable,
    try: globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle, 'SHA-256', new Uint8Array(bytes)),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () => Effect.fail(unavailable('Hashing timed out')),
    }),
    Effect.map((digest) => Hex.encode(new Uint8Array(digest))),
  );

/** A bounded wait including the body, even when the provider never closes the stream. */
const objectBudget = Effect.timeoutOrElse({
  duration: Duration.seconds(15),
  orElse: () => Effect.fail(unavailable('Image storage timed out')),
});

export const assertImageReleased = Effect.fn('CoreMedia.assertImageReleased')(function* assertImageReleased(
  tenantId: string,
) {
  const hold = yield* Effect.serviceOption(MediaRestoreHold);
  if (Option.isNone(hold)) {
    return yield* unavailable('Media restore policy is not configured');
  }
  return yield* hold.value.assertReleased(tenantId).pipe(Effect.mapError(unavailable));
});
export const imageObjectStorage = Effect.fn('CoreMedia.imageObjectStorage')(function* imageObjectStorage(
  tenantId: string,
) {
  yield* assertImageReleased(tenantId);
  const storage = yield* Effect.serviceOption(ObjectStorage);
  return Option.isSome(storage) && isImageProvider(storage.value.providerId)
    ? storage.value
    : yield* unavailable('No image store was provided');
});

interface RenditionIdentity {
  readonly contentSha256: string;
  readonly mediaAssetId: string;
  readonly mimeType: string;
  readonly rendition: 'full' | 'thumbnail';
  readonly tenantId: string;
}

const maxBytes = ({ rendition }: RenditionIdentity) =>
  rendition === 'thumbnail' ? MEDIA_IMAGE_LIMITS.thumbnailMaxBytes : MEDIA_IMAGE_LIMITS.fullMaxBytes;

// A restore may have lost the disposal request. Only an explicit missing marker permits access.
const requireNoMarker = (storage: Pick<ObjectStorageService, 'stat'>, input: RenditionIdentity) =>
  storage.stat(deriveMediaDisposalMarkerKey(input)).pipe(
    Effect.flatMap(() => Effect.fail(unavailable('Image disposal has started'))),
    Effect.catchTag('ObjectStorageObjectMissing', () => Effect.void),
    Effect.mapError(unavailable),
  );

type ImageReader = Pick<ObjectStorageService, 'get' | 'providerId' | 'stat'>;
type ImageWriter = ImageReader & Pick<ObjectStorageService, 'conditionalCreate' | 'erase' | 'put'>;

// The response is bounded by the validated rendition size, never by a provider-controlled length. Hash exactly
// what will be delivered. A clean close, matching length and stable final stat are all required, including on 412.
const verifiedBytes = Effect.fn('CoreMedia.verifiedImageBytes')(function* verifiedBytes(
  storage: ImageReader,
  input: RenditionIdentity & { readonly byteSize: number },
) {
  const key = deriveMediaRenditionKey(input);
  const opened = yield* storage.get(key).pipe(Effect.mapError(unavailable));
  if (opened.stat.byteSize !== input.byteSize) {
    yield* opened.body.pipe(Stream.take(1), Stream.runDrain, Effect.ignore);
    return yield* unavailable('Incorrect stored image length');
  }
  const bytes = new Uint8Array(input.byteSize);
  let offset = 0;
  yield* opened.body.pipe(
    Stream.runForEach((chunk) => {
      if (chunk.byteLength > bytes.length - offset) {
        return Effect.fail(unavailable('Invalid image length'));
      }
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
      return Effect.void;
    }),
    Effect.mapError(unavailable),
  );
  if (
    offset !== bytes.length ||
    detectImageMimeType(bytes) !== input.mimeType ||
    (yield* sha256Hex(bytes)) !== input.contentSha256
  ) {
    return yield* unavailable('Invalid image content');
  }
  const after = yield* storage.stat(key).pipe(Effect.mapError(unavailable));
  if (!isSameStoredObject(opened.stat, after)) {
    return yield* unavailable('Stored image changed during verification');
  }
  return bytes;
});

/** A rolled-back transaction may leave a private object. Only verified identical bytes can reuse that key. */
export const storeMediaRenditionObject = Effect.fn('CoreMedia.storeMediaRenditionObject')(function* storeObject(
  storage: ImageWriter,
  input: RenditionIdentity & { readonly bytes: Uint8Array },
) {
  const { bytes, contentSha256, mimeType } = input;
  if (
    !isImageProvider(storage.providerId) ||
    storage.conditionalCreate !== true ||
    bytes.byteLength > maxBytes(input) ||
    detectImageMimeType(bytes) !== mimeType ||
    (yield* sha256Hex(bytes)) !== contentSha256
  ) {
    return yield* unavailable('Invalid immutable image upload');
  }
  yield* requireNoMarker(storage, input);
  const storageKey = deriveMediaRenditionKey(input);
  const upload = storage
    .put({ body: Stream.make(bytes), byteSize: bytes.byteLength, contentType: mimeType, key: storageKey })
    .pipe(
      Effect.as(true),
      Effect.catchTag('ObjectStorageObjectExists', () => Effect.succeed(false)),
      Effect.mapError(unavailable),
      Effect.tap(() => verifiedBytes(storage, { ...input, byteSize: bytes.byteLength })),
      Effect.map((created) => ({ created, storageKey, storageProvider: storage.providerId })),
    );
  // The marker check is a finalizer even if PUT or read-back failed or was interrupted. The adapter bounds each call.
  return yield* Effect.uninterruptibleMask((restore) =>
    restore(upload).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        settleRenditionWrite(storage, input).pipe(
          Effect.flatMap((clear) => (clear ? exit : Effect.fail(unavailable('Image disposal cannot be excluded')))),
        ),
      ),
    ),
  );
}, objectBudget);

/** Only after governed link selection or a verified proposal reservation. A held stage is not yet sealed. */
export const readMediaRenditionObject = Effect.fn('CoreMedia.readMediaRenditionObject')(function* readObject(
  storage: ImageReader,
  input: RenditionIdentity & {
    readonly byteSize: number;
    readonly sealedAt: Date | null;
    readonly storageKey: string;
    readonly storageProvider: string;
  },
) {
  if (
    !isImageProvider(storage.providerId) ||
    storage.providerId !== input.storageProvider ||
    input.storageKey !== deriveMediaRenditionKey(input) ||
    !Number.isSafeInteger(input.byteSize) ||
    input.byteSize <= 0 ||
    input.byteSize > maxBytes(input)
  ) {
    return yield* unavailable('Invalid image storage identity');
  }
  yield* requireNoMarker(storage, input);
  const bytes = yield* verifiedBytes(storage, input);
  yield* requireNoMarker(storage, input);
  return bytes;
}, objectBudget);
