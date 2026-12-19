import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Effect, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';

import type { MediaAssetRef } from '../resources/media-asset.ts';
import type { MediaDisposalStatus, RequestAssetDisposalResult } from './disposal-contract.ts';
import { decodeMediaDisposalFinding } from './disposal-proof.ts';
import type { MediaDisposalFinding } from './disposal-proof.ts';
import { ObjectStorage, ObjectStorageObjectExists } from './object-storage.ts';
import type { EraseResult } from './object-storage.ts';
import { logMediaRecovery, mediaRecoveryRef } from './recovery-log.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaStorageKey } from './storage-key.ts';
import type { MediaDisposalMarkerKey, MediaStorageKey } from './storage-key.ts';

/*
 * The effect of an accepted disposal (ADR-0042, #1558): the marker, the erase of the one content key and its read back.
 * No Core transaction or lock is held while the provider is called. It is safe to repeat and to run twice at once: an
 * existing marker is the same marker, and a key with nothing under it is erased. This file is the only caller of the
 * port's `erase`.
 */

/**
 * The idempotency key of one Action call the disposal route makes of its own: every attempt is a fresh decision of the
 * gate, never the saved reply of an earlier one. The attempt is the caller's own freshness.
 */
export const disposalAttemptKey = (mediaAssetRef: MediaAssetRef, attempt: string): string =>
  Hex.encode(
    sha256(utf8ToBytes(`core.media.disposal\0${mediaAssetRef.tenantId}\0${mediaAssetRef.resourceId}\0${attempt}`)),
  );

/** The marker says only that the content of the asset its key names was disposed of. */
const DISPOSAL_MARKER = utf8ToBytes('ontos.core-media.disposed.v1\n');

const isMarkerAlreadyWritten = Schema.is(ObjectStorageObjectExists);

const STATUS_OF_ERASE = {
  blocked: 'blocked',
  erased: 'succeeded',
  indeterminate: 'indeterminate',
  partial: 'partial',
} as const satisfies Record<EraseResult['kind'], MediaDisposalStatus>;

const eraseOfKey = Effect.fn('MediaDisposal.erase')(function* eraseOfKey(key: MediaStorageKey) {
  const storage = yield* ObjectStorage;
  return yield* storage.erase(key).pipe(
    Effect.map((result) => STATUS_OF_ERASE[result.kind]),
    // The port fails only when nothing was removed, for a technical reason.
    Effect.catch((error) =>
      Effect.logWarning('core.media.disposal.erase-failed').pipe(
        Effect.annotateLogs({ providerFailure: error.code }),
        Effect.as('technical_failed' as const),
      ),
    ),
  );
});

const hasMarker = Effect.fn('MediaDisposal.hasMarker')(function* hasMarker(key: MediaDisposalMarkerKey) {
  const storage = yield* ObjectStorage;
  return yield* Effect.isSuccess(storage.stat(key));
});

/** Whether the marker is there afterwards. It is looked for first, so that a repeat writes nothing. */
const writeMarker = Effect.fn('MediaDisposal.writeMarker')(function* writeMarker(key: MediaDisposalMarkerKey) {
  const storage = yield* ObjectStorage;
  if (yield* hasMarker(key)) {
    return true;
  }
  return yield* storage
    .put({
      body: Stream.succeed(DISPOSAL_MARKER),
      byteSize: DISPOSAL_MARKER.byteLength,
      contentType: 'text/plain',
      key,
    })
    .pipe(
      Effect.as(true),
      Effect.catch((error) =>
        isMarkerAlreadyWritten(error)
          ? Effect.succeed(true)
          : Effect.logWarning('core.media.disposal.marker-failed').pipe(
              Effect.annotateLogs({ providerFailure: error.code }),
              Effect.as(false),
            ),
      ),
    );
});

const reported = (status: MediaDisposalStatus, storageKey: MediaStorageKey) =>
  logMediaRecovery({
    category: status === 'succeeded' ? 'completed' : 'erasure_unproven',
    operation: 'disposal',
    ref: mediaRecoveryRef(storageKey),
  }).pipe(Effect.as(status));

/**
 * For a byte writer that cannot read the row: whether an erasure of this asset was begun. The marker is written before
 * anything is erased, so a write that finds none is still ahead of every erasure.
 */
export const isMediaDisposalMarked = (identity: { readonly mediaAssetId: string; readonly tenantId: string }) =>
  hasMarker(deriveMediaDisposalMarkerKey(identity));

/**
 * For a byte writer whose write outlived an accepted disposal: writes the marker, as before every erase, and removes
 * what is under the key it wrote to. A marker that cannot be written does not keep the content: it is erased anyway.
 * It records nothing and never fails, and answers what the erasure proved; content it cannot remove is logged, found by
 * the restore verification through the marker or the row, and removed when the disposal is executed again.
 */
export const eraseLateMediaWrite = Effect.fn('MediaDisposal.eraseLateWrite')(function* eraseLateMediaWrite(identity: {
  readonly mediaAssetId: string;
  readonly tenantId: string;
}) {
  yield* writeMarker(deriveMediaDisposalMarkerKey(identity));
  const storageKey = deriveMediaStorageKey(identity);
  return yield* reported(yield* eraseOfKey(storageKey), storageKey);
});

export interface ExecuteMediaDisposalInput {
  readonly mediaAssetRef: MediaAssetRef;
  /** The provider identity the asset's row records. */
  readonly storageProvider: string;
}

/**
 * Writes the disposal marker and erases the content of one asset whose disposal the caller has seen accepted, and
 * answers what that proved. An asset held by another provider than the composed one is `blocked`: nothing is sent.
 * Without the marker nothing is erased, because a restored object store could not be reconciled.
 */
export const executeMediaDisposal = Effect.fn('MediaDisposal.execute')(function* executeMediaDisposal(
  input: ExecuteMediaDisposalInput,
) {
  const storage = yield* ObjectStorage;
  const identity = {
    mediaAssetId: input.mediaAssetRef.resourceId,
    tenantId: input.mediaAssetRef.tenantId,
  };
  const storageKey = deriveMediaStorageKey(identity);
  const found = Effect.fn('MediaDisposal.found')(function* found(
    status: MediaDisposalStatus,
    notReached?: { readonly storeNotReached: true },
  ) {
    yield* reported(status, storageKey);
    return yield* decodeMediaDisposalFinding({ ...notReached, status, storageKey }).pipe(Effect.orDie);
  });
  if (storage.providerId !== input.storageProvider) {
    return yield* found('blocked', { storeNotReached: true });
  }
  const marked = yield* writeMarker(deriveMediaDisposalMarkerKey(identity));
  return yield* found(marked ? yield* eraseOfKey(storageKey) : 'technical_failed');
});

export interface DisposeMediaContentInput<RequestFailure, RecordFailure, RequestServices, RecordServices> {
  readonly mediaAssetRef: MediaAssetRef;
  /**
   * Runs `core.media.record-asset-disposal-outcome` under the same caller, with the finding as its proof service and a
   * fresh idempotency key per call.
   */
  readonly record: (
    finding: MediaDisposalFinding,
  ) => Effect.Effect<RequestAssetDisposalResult & { readonly storageProvider: string }, RecordFailure, RecordServices>;
  /**
   * Runs `core.media.request-asset-disposal` under the caller and succeeds only with a decision made by this call: a
   * saved reply of an earlier call authorizes nothing.
   */
  readonly request: Effect.Effect<RequestAssetDisposalResult, RequestFailure, RequestServices>;
}

/**
 * The whole disposal of one asset: the request, then the admission of the recorder, then the erasure, then its record.
 * Nothing is erased unless both Actions answered this caller. A call for an asset that is already disposed resumes it,
 * and verifies a succeeded one again.
 */
export const disposeMediaContent = Effect.fn('MediaDisposal.dispose')(function* disposeMediaContent<
  RequestFailure,
  RecordFailure,
  RequestServices,
  RecordServices,
>(input: DisposeMediaContentInput<RequestFailure, RecordFailure, RequestServices, RecordServices>) {
  const { mediaAssetRef } = input;
  yield* input.request;
  const nothingErasedYet = yield* decodeMediaDisposalFinding({
    status: 'requested',
    storageKey: deriveMediaStorageKey({
      mediaAssetId: mediaAssetRef.resourceId,
      tenantId: mediaAssetRef.tenantId,
    }),
  }).pipe(Effect.orDie);
  const { storageProvider } = yield* input.record(nothingErasedYet);
  const { status } = yield* input.record(yield* executeMediaDisposal({ mediaAssetRef, storageProvider }));
  return { copies: 'not_covered', mediaAssetRef, status } as const satisfies RequestAssetDisposalResult;
});
