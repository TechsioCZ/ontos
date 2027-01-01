import { Duration, Effect, Option, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';

import { isImageProvider } from './asset-storage.ts';
import { settleRenditionWrite } from './disposal-executor.ts';
import { MEDIA_IMAGE_LIMITS, detectImageMimeType } from './media-image-contract.ts';
import { mediaStoreUnavailable as unavailable } from './media-store-unavailable.ts';
import { ObjectStorage } from './object-storage.ts';
import type { ObjectStorageService } from './object-storage.ts';
import { MediaRestoreHold } from './restore-hold.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaRenditionKey } from './storage-key.ts';
import type { MediaStorageKey } from './storage-key.ts';
import { isSameStoredObject } from './verification.ts';

const isArrayBuffer = Schema.is(Schema.instanceOf(ArrayBuffer));
// WebCrypto takes a view of an ordinary buffer. Only another kind of buffer needs a copy.
const digestInput = (bytes: Uint8Array) => {
  const { buffer, byteLength, byteOffset } = bytes;
  return isArrayBuffer(buffer) ? new Uint8Array(buffer, byteOffset, byteLength) : new Uint8Array(bytes);
};

/** Hashes bytes that only the calling module holds, without the copy `sha256Hex` takes of anyone else's. */
export const sha256HexOfPrivate = (bytes: Uint8Array) =>
  Effect.tryPromise({
    catch: unavailable,
    try: globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle, 'SHA-256', digestInput(bytes)),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () => Effect.fail(unavailable('Hashing timed out')),
    }),
    Effect.map((digest) => Hex.encode(new Uint8Array(digest))),
  );

export const sha256Hex = (bytes: Uint8Array) => sha256HexOfPrivate(new Uint8Array(bytes));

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

/** Whether `bytes` hold exactly `chunk` at `offset`. Four bytes at a time: a Worker pays for this loop in CPU. */
const holdsAt = (bytes: Uint8Array, chunk: Uint8Array, offset: number) => {
  const length = chunk.byteLength;
  const held = new DataView(bytes.buffer, bytes.byteOffset + offset, length);
  const received = new DataView(chunk.buffer, chunk.byteOffset, length);
  let index = 0;
  for (; index + 4 <= length; index += 4) {
    if (held.getInt32(index) !== received.getInt32(index)) {
      return false;
    }
  }
  for (; index < length; index += 1) {
    if (held.getUint8(index) !== received.getUint8(index)) {
      return false;
    }
  }
  return true;
};

// The write's read-back, under the same rules as `verifiedBytes`. It delivers nothing, so each chunk is compared with
// the `admitted` bytes instead of being collected. Their type and digest are already proven and nobody else holds them.
const verifyWritten = Effect.fn('CoreMedia.verifyWrittenImage')(function* verifyWritten(
  storage: ImageReader,
  key: MediaStorageKey,
  admitted: Uint8Array,
) {
  const opened = yield* storage.get(key).pipe(Effect.mapError(unavailable));
  if (opened.stat.byteSize !== admitted.byteLength) {
    yield* opened.body.pipe(Stream.take(1), Stream.runDrain, Effect.ignore);
    return yield* unavailable('Incorrect stored image length');
  }
  let offset = 0;
  yield* opened.body.pipe(
    Stream.runForEach((chunk) => {
      if (chunk.byteLength > admitted.byteLength - offset || !holdsAt(admitted, chunk, offset)) {
        return Effect.fail(unavailable('Stored image differs from the admitted one'));
      }
      offset += chunk.byteLength;
      return Effect.void;
    }),
    Effect.mapError(unavailable),
  );
  if (offset !== admitted.byteLength) {
    return yield* unavailable('Incomplete stored image');
  }
  const after = yield* storage.stat(key).pipe(Effect.mapError(unavailable));
  if (!isSameStoredObject(opened.stat, after)) {
    return yield* unavailable('Stored image changed during verification');
  }
  return yield* Effect.void;
});

/** A rolled-back transaction may leave a private object. Only verified identical bytes can reuse that key. */
export const storeMediaRenditionObject = Effect.fn('CoreMedia.storeMediaRenditionObject')(function* storeObject(
  storage: ImageWriter,
  rendition: RenditionIdentity & { readonly bytes: Uint8Array },
) {
  // Fixed before the first wait: nothing the caller changes later moves the identity the write is held to.
  const { bytes, ...input } = rendition;
  const { contentSha256, mimeType } = input;
  if (
    !isImageProvider(storage.providerId) ||
    storage.conditionalCreate !== true ||
    bytes.byteLength > maxBytes(input)
  ) {
    return yield* unavailable('Invalid immutable image upload');
  }
  // The one private copy. It is what the digest proves and what the read-back must equal, and it is never handed out:
  // the PUT gets the caller's bytes, so neither the caller nor the transport can change what is expected.
  const admitted = new Uint8Array(bytes);
  if (detectImageMimeType(admitted) !== mimeType || (yield* sha256HexOfPrivate(admitted)) !== contentSha256) {
    return yield* unavailable('Invalid immutable image upload');
  }
  yield* requireNoMarker(storage, input);
  const storageKey = deriveMediaRenditionKey(input);
  const upload = storage
    .put({ body: Stream.make(bytes), byteSize: admitted.byteLength, contentType: mimeType, key: storageKey })
    .pipe(
      Effect.as(true),
      Effect.catchTag('ObjectStorageObjectExists', () => Effect.succeed(false)),
      Effect.mapError(unavailable),
      Effect.tap(() => verifyWritten(storage, storageKey, admitted)),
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
