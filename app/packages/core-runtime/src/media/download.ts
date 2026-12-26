import { Effect, Schema, Stream } from 'effect';

import { actionErrorSchema } from '../actions/error-schema.ts';
import type { AssetDownloadAuthorization } from './download-contract.ts';
import { MediaIntegrityFailed, MediaNotReady, mediaContentErased, mediaUnavailable } from './errors.ts';
import { MediaIntegrityRecorder } from './integrity-recorder.ts';
import {
  logVerifiedRead,
  openVerifiedMediaStream,
  statConfirmedObject,
  statRecordedObject,
  verifyReadyMediaAsset,
} from './verified-read.ts';
import type { MediaVerifiableAsset, MediaUnverifiedRead } from './verified-read.ts';

/*
 * The byte half of the governed download of one Media Asset (#1443, #1436 H1=A). It runs only after the governed
 * `download` Read allowed THIS request (the host runs the Read, offers its stored-object facts here, and calls
 * `streamConfirmedBytes`). Nothing survives a request: no URL, no ticket, no token, no cache entry, no decision.
 * Reconnecting, retrying or asking for a range is another request and another decision; a transfer already
 * authorized at its start may finish after the Permission is revoked or after a disposal of the content was
 * accepted (ADR-0042), because no further decision is taken while it streams (it ends by completion, disconnect or
 * a failure only; an erasure of the stored object is such a failure).
 *
 * Distinct outcomes, none of them a guess:
 * - Before returning the stream: `MediaContentErased`, `MediaNotReady`, `MediaUnavailable` (provider outage, missing
 *   object, doubtful framing: request level, nothing durable) and `MediaIntegrityFailed` (proven corruption, 422).
 * - After returning the stream a failure aborts it with `MediaDownloadAborted`, even before a byte is delivered.
 *   Only a fully read object of another size or digest than the sealed identity is corruption; it is handed to the
 *   integrity Action (a read never changes status), and a short, doubtful or interrupted read is not.
 */

export class MediaDownloadAborted extends actionErrorSchema('MediaDownloadAborted', {
  code: Schema.Literal('media_download_aborted'),
  reason: Schema.Literals(['integrity_failed', 'missing_object', 'unavailable']),
}) {}

export interface MediaDownload {
  readonly authorization: AssetDownloadAuthorization;
  /** The exact confirmed bytes. A clean end means the whole object verified; any other end is an abort. */
  readonly body: Stream.Stream<Uint8Array, MediaDownloadAborted>;
}

const abortReason = (read: MediaUnverifiedRead): MediaDownloadAborted['reason'] => {
  if (read.outcome === 'integrity_failed') {
    return 'integrity_failed';
  }
  return read.outcome === 'missing_object' ? 'missing_object' : 'unavailable';
};

const corrupt = () =>
  new MediaIntegrityFailed({
    code: 'media_integrity_failed',
    reason: 'The stored bytes do not match the confirmed content',
  });

const isNotReady = (read: MediaUnverifiedRead): boolean =>
  read.outcome === 'inconsistent_metadata' && (read.reason === 'not_ready' || read.reason === 'not_sealed');

const isDisposed = (read: MediaUnverifiedRead): boolean =>
  read.outcome === 'inconsistent_metadata' && read.reason === 'content_disposed';

const notReady = () =>
  new MediaNotReady({
    code: 'media_not_ready',
    reason: 'The asset is not ready, so its bytes cannot be presented',
  });

const bytesUnavailable = () => mediaUnavailable('The stored bytes are temporarily unavailable');

/** A refusal that reads no byte and proves nothing about the object: erased, not ready, or unavailable. */
const refusalOf = (read: MediaUnverifiedRead) => {
  if (isDisposed(read)) {
    return mediaContentErased();
  }
  return isNotReady(read) ? notReady() : bytesUnavailable();
};

/**
 * Both metadata requests follow the governed Read and check size without opening a body. Document approval
 * also requires proof of the confirmed object. A stat alone never proves corruption or records a finding.
 */
export const checkConfirmedBytes = Effect.fn('MediaDownload.check')(function* checkConfirmedBytes(
  asset: MediaVerifiableAsset,
  purpose: 'document' | 'session',
) {
  const check = purpose === 'document' ? statConfirmedObject : statRecordedObject;
  yield* check(asset).pipe(
    Effect.catchTag('MediaVerifiedReadInterrupted', ({ read }) =>
      logVerifiedRead(asset, read).pipe(Effect.andThen(Effect.failSync(() => refusalOf(read)))),
    ),
  );
});

/**
 * Everything after the decision: opens the stored object of an allowed request and returns the bytes behind the
 * verifier. `asset` is what the Read offered, `authorization` what it answered.
 */
export const streamConfirmedBytes = Effect.fn('MediaDownload.stream')(function* streamConfirmedBytes(
  asset: MediaVerifiableAsset,
  authorization: AssetDownloadAuthorization,
) {
  const recorder = yield* MediaIntegrityRecorder;
  const { mediaAssetRef } = authorization;
  /** What a refusal before returning the stream means to the caller. */
  const refusalBeforeBytes = Effect.fn('MediaDownload.refusal')(function* refusalBeforeBytes(
    read: MediaUnverifiedRead,
  ) {
    if (read.outcome === 'integrity_failed') {
      yield* recorder.record(read.finding, mediaAssetRef);
      return yield* corrupt();
    }
    if (read.outcome === 'inconsistent_metadata' && read.reason === 'declared_size_differs') {
      // The provider declares another object than the confirmed one: only a complete read can prove it. It is
      // read again here with nothing delivered. Only a conclusive mismatch goes to the recorder.
      const full = yield* verifyReadyMediaAsset(asset);
      if (full.outcome === 'integrity_failed') {
        yield* recorder.record(full.finding, mediaAssetRef);
        return yield* corrupt();
      }
    }
    return yield* refusalOf(read);
  });

  const opened = yield* openVerifiedMediaStream(asset).pipe(
    Effect.catchTag('MediaVerifiedReadInterrupted', ({ read }) =>
      logVerifiedRead(asset, read).pipe(Effect.andThen(refusalBeforeBytes(read))),
    ),
  );
  const body = opened.body.pipe(
    Stream.catchTag('MediaVerifiedReadInterrupted', ({ read }) =>
      logVerifiedRead(asset, read).pipe(
        Effect.andThen(
          read.outcome === 'integrity_failed' ? recorder.record(read.finding, mediaAssetRef) : Effect.void,
        ),
        Effect.andThen(
          Effect.fail(new MediaDownloadAborted({ code: 'media_download_aborted', reason: abortReason(read) })),
        ),
        Stream.fromEffect,
        Stream.drain,
      ),
    ),
  );
  return { authorization, body } satisfies MediaDownload;
});
