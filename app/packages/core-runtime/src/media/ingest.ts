import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Effect, Option, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';

import type { MediaAssetRef } from '../resources/media-asset.ts';
import { streamMediaObject } from './byte-stream.ts';
import { isCallersReservation } from './byte-source-contract.ts';
import type { MediaByteSourceOffer } from './byte-source-contract.ts';
import { confirmReservedUpload, unreadObjectEvidence } from './confirm-upload.ts';
import { eraseLateMediaWrite, isMediaDisposalMarked } from './disposal-executor.ts';
import {
  MediaContentConflict,
  MediaContentErased,
  MediaIngestUncertain,
  MediaIntegrityFailed,
  MediaLengthRequired,
  MediaUnavailable,
  mediaAssetNotFound,
  mediaContentErased,
} from './errors.ts';
import { reconcileUncertainUpload } from './reconciliation.ts';
import { deriveMediaStorageKey } from './storage-key.ts';
import type { ConfirmAssetResultSchema } from './upload-contract.ts';
import { MediaStoredObjectVerificationSchema } from './verification.ts';
import type { MediaStoredObjectVerification } from './verification.ts';

/*
 * The byte-ingress half of an upload (#1433): everything between "the host ran the byte-source Read" and "the asset
 * is `ready`". The host hands over the reserved row the Read offered, the request body as a stream and the one thing
 * only it can do, running the confirm Action under the caller's own principal. Nothing here holds a Core transaction
 * while bytes move, and nothing survives the request.
 *
 *  1. The confirm Action decides the caller BEFORE a body byte is read (#1436 BR-05): a caller it refuses writes
 *     nothing to the provider.
 *  2. The byte hop (`streamMediaObject`) authorizes the move by the row and the reserving principal, then streams
 *     the body into the provider. The body is never buffered whole here and the digest is the platform's.
 *  3. Whatever the hop ended with (stored, already stored, or uncertain), the stored object is then judged by the
 *     same reconciliation a recovery uses: read back, verified, and sealed by the confirm Action. So a retry after
 *     an uncertain end completes the ORIGINAL asset, never a second one.
 *  4. Only `ready` is a success. A proven mismatch is an integrity failure, anything not provable is uncertain.
 *  5. A disposal of the content accepted while the bytes were on their way wins: however the transfer ended, the
 *     ingest removes what it wrote and answers that the content was disposed of (ADR-0042). What it cannot prove
 *     removed is handed to the confirm Action, which lowers the disposal record.
 */

type ConfirmResult = typeof ConfirmAssetResultSchema.Type;

/** The confirm Action's answers about the row itself, as opposed to a refusal of the caller. */
const isRowAnswer = Schema.is(Schema.Union([MediaIntegrityFailed, MediaIngestUncertain, MediaUnavailable]));
const isContentErased = Schema.is(MediaContentErased);
const isIngestUncertain = Schema.is(MediaIngestUncertain);

export interface IngestMediaBytesInput<
  BodyError,
  ConfirmFailure extends { readonly _tag: string },
  ConfirmServices,
  DisposalFailure extends { readonly _tag: string } = never,
  DisposalServices = never,
> {
  /** The reserved row the byte-source Read offered, read in the trusted tenant scope. */
  readonly asset: MediaByteSourceOffer;
  readonly body: Stream.Stream<Uint8Array, BodyError>;
  /**
   * Runs the confirm Action with the given evidence under the caller's own principal. One request may call it twice,
   * before the bytes and after them: both calls are one attempt and must carry one idempotency key, so the request
   * leaves one invocation. A `late_write_left` finding is reported after that attempt ended and needs its own key.
   */
  readonly confirm: (
    verification: MediaStoredObjectVerification,
    /** Set on the call made before the bytes, where `MediaIngestUncertain` is the answer of an allowed caller. */
    beforeBytes?: true,
  ) => Effect.Effect<ConfirmResult, ConfirmFailure | MediaIngestUncertain | MediaIntegrityFailed, ConfirmServices>;
  /**
   * Reads the row again, after the bytes were sent: whether a disposal of the content was accepted meanwhile. When it
   * fails, the disposal marker answers instead.
   */
  readonly contentDisposed: Effect.Effect<boolean, DisposalFailure, DisposalServices>;
  /** The request's own `Content-Length`; undefined when it stated none. */
  readonly contentLength: number | undefined;
  readonly mediaAssetRef: MediaAssetRef;
  /** The authenticated caller. Anyone but the principal that reserved the asset does not find it. */
  readonly principalId: string;
  /** The company the caller selected, if any: an asset reserved in another company is not found. */
  readonly selectedLegalEntityId?: string | undefined;
}

/** The headers of an upload answer: private, never cached, never sniffed. They are the only ones the edge sets. */
export const uploadResponseHeaders = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
} as const;

/**
 * The request of the confirm Action for one ATTEMPT to complete an asset. Each request of the edge is its own fresh
 * decision: a key shared by every attempt would replay a refusal (a caller who lacked the capability once, or whose
 * evidence was unprovable) as the answer of every later one. The attempt is the caller's own freshness (its
 * correlation and a clock reading), and nothing is lost by it: the asset row arbitrates, the Action's transition is
 * conditional, and a retry that finds the asset sealed follows the row instead of sealing it again.
 */
export const confirmAssetRequest = (mediaAssetRef: MediaAssetRef, attempt: string) => ({
  idempotencyKey: Hex.encode(
    sha256(utf8ToBytes(`core.media.confirm\0${mediaAssetRef.tenantId}\0${mediaAssetRef.resourceId}\0${attempt}`)),
  ),
  payload: { mediaAssetRef },
});

const CONTENT_LENGTH = /^\d{1,16}$/u;

/** The exact length a request states, or undefined when it states none or something that is not a length. */
export const parseContentLength = (header: string | undefined): number | undefined =>
  header !== undefined && CONTENT_LENGTH.test(header) ? Number(header) : undefined;

/**
 * The body behind its length rule. The rule runs when the hop first pulls the body, which is after the hop's own
 * checks (reserving principal, state, provider), so a caller that may not send bytes learns nothing about the
 * reserved size. A body of unstated length is `411`; a stated length other than the reserved size is a conflict,
 * and either way no byte reaches the provider.
 */
const lengthCheckedBody = <BodyError>(
  asset: MediaByteSourceOffer,
  body: Stream.Stream<Uint8Array, BodyError>,
  contentLength: number | undefined,
) =>
  Stream.unwrap(
    Effect.gen(function* checkLength() {
      if (contentLength === undefined) {
        return yield* new MediaLengthRequired({
          code: 'media_length_required',
          reason: 'The request must state the exact Content-Length of the file',
        });
      }
      if (contentLength !== Number(asset.byteSize)) {
        return yield* new MediaContentConflict({
          code: 'media_content_conflict',
          reason: 'The stated Content-Length differs from the size the asset was reserved with',
        });
      }
      return body;
    }),
  );

export const ingestMediaBytes = Effect.fn('MediaIngest.ingest')(function* ingestMediaBytes<
  BodyError,
  ConfirmFailure extends { readonly _tag: string },
  ConfirmServices,
  DisposalFailure extends { readonly _tag: string },
  DisposalServices,
>(input: IngestMediaBytesInput<BodyError, ConfirmFailure, ConfirmServices, DisposalFailure, DisposalServices>) {
  const { asset } = input;
  // The row must be the very asset the caller named, in the caller's tenant: its storage key is a pure function of
  // that identity, so a row offered for another tenant or another asset id never gets a byte written to its key.
  const identity = { mediaAssetId: input.mediaAssetRef.resourceId, tenantId: input.mediaAssetRef.tenantId };
  const namedKey = deriveMediaStorageKey(identity);
  // As at confirm: another caller gets the unknown-id answer, so this edge cannot be used to probe asset ids.
  if (asset.storageKey !== namedKey || !isCallersReservation(asset, input)) {
    return yield* mediaAssetNotFound();
  }
  // A body that breaks mid-flight (a dropped connection, a short body) is a transfer that did not finish: the put
  // aborts and leaves nothing readable, and the stored object is judged by the verification below.
  const body = lengthCheckedBody(
    asset,
    input.body.pipe(
      Stream.mapError(
        () =>
          new MediaIngestUncertain({
            code: 'media_ingest_uncertain',
            reason: 'The request body did not arrive completely',
          }),
      ),
    ),
    input.contentLength,
  );
  const disposedMeanwhile = Effect.matchEffect(input.contentDisposed, {
    onFailure: (error) =>
      Effect.logWarning('core.media.upload.disposal-unread').pipe(
        Effect.annotateLogs({ failure: error._tag }),
        Effect.andThen(isMediaDisposalMarked(identity)),
      ),
    onSuccess: Effect.succeed,
  });
  // Every request is decided by the Action under the confirm capability before a body byte is read, anything is
  // written or anything of the row is told. No object was read, so the evidence proves nothing.
  if (asset.processingStatus === 'uploaded' && asset.contentDisposalRequestedAt === null) {
    // "The bytes could not be verified" is the Action's answer to a caller it allows; every refusal passes through.
    const sealedMeanwhile = yield* input.confirm(yield* unreadObjectEvidence(asset), true).pipe(
      Effect.asSome,
      Effect.catchIf(isIngestUncertain, () => Effect.succeedNone),
    );
    // Another request sealed the asset after the row was read: its bytes are only compared, never written again.
    if (Option.isSome(sealedMeanwhile)) {
      const { contentSha256 } = sealedMeanwhile.value;
      const compared = yield* Effect.exit(
        streamMediaObject({
          asset: { ...asset, contentSha256, processingStatus: 'ready' },
          body,
          principalId: input.principalId,
        }),
      );
      // A disposal accepted during the comparison wins, however it ended (ADR-0042). Nothing was written to erase.
      // A disposal is committed before its marker is written, so with the row unread an absent marker proves nothing:
      // the answer is then uncertain, never `ready`.
      const disposed = yield* input.contentDisposed.pipe(
        Effect.catch((error) =>
          isMediaDisposalMarked(identity).pipe(
            Effect.filterOrFail(
              (marked) => marked,
              () =>
                new MediaIngestUncertain({
                  code: 'media_ingest_uncertain',
                  reason: `Whether the content was disposed of could not be read (${error._tag})`,
                }),
            ),
          ),
        ),
      );
      if (disposed) {
        return yield* mediaContentErased();
      }
      yield* compared;
      return sealedMeanwhile.value;
    }
  } else {
    // A request on a disposed asset or one past `uploaded` follows the row, so it needs no evidence about the object.
    const decision = confirmReservedUpload({
      asset,
      confirm: input.confirm,
      mediaAssetRef: input.mediaAssetRef,
      principalId: input.principalId,
      selectedLegalEntityId: input.selectedLegalEntityId,
    });
    // A sealed asset's replay is answered only after the Action agreed. A closed or scanning asset takes no bytes
    // whatever the Action says about the row (`failed`, or a state it cannot settle): the gate has allowed the caller
    // by then, so only a refusal matters and the byte hop answers.
    yield* asset.processingStatus === 'ready'
      ? decision
      : decision.pipe(Effect.catchIf(isRowAnswer, () => Effect.void));
  }
  const transfer = streamMediaObject({ asset, body, principalId: input.principalId }).pipe(
    // Whether the bytes are stored is unknown, not "not stored": the reconciliation reads the object back.
    Effect.catchTag('MediaIngestUncertain', () => Effect.void),
    Effect.andThen(reconcileUncertainUpload({ asset, confirm: input.confirm })),
  );
  // Removes what this request wrote. What cannot be proven removed goes to the confirm Action, the one place this edge
  // can write: under the caller's own capability it lowers the disposal record. Best effort: a refusal is logged.
  const eraseOwnLateWrite = Effect.fn('MediaIngest.eraseOwnLateWrite')(function* eraseOwnLateWrite() {
    const status = yield* eraseLateMediaWrite(identity);
    if (status !== 'succeeded') {
      const finding = yield* Schema.decodeUnknownEffect(MediaStoredObjectVerificationSchema)({
        outcome: 'late_write_left',
        providerId: asset.storageProvider,
        status,
        storageKey: asset.storageKey,
      }).pipe(Effect.orDie);
      // The Action answers a recorded finding with this very error, so it is the expected end.
      yield* input.confirm(finding).pipe(
        Effect.catchIf(isContentErased, () => Effect.void),
        Effect.catch((error) =>
          Effect.logWarning('core.media.upload.late-write-unrecorded').pipe(
            Effect.annotateLogs({ failure: error._tag }),
          ),
        ),
      );
    }
    return yield* mediaContentErased();
  });
  // Only an `uploaded` asset that was not disposed of is written to. The check also runs when the transfer failed or
  // was interrupted: the provider may hold the bytes anyway.
  const reconciliation = yield* asset.processingStatus === 'uploaded' && asset.contentDisposalRequestedAt === null
    ? Effect.uninterruptibleMask((restore) =>
        Effect.exit(restore(transfer)).pipe(
          Effect.flatMap((transferred) =>
            disposedMeanwhile.pipe(Effect.flatMap((disposed) => (disposed ? eraseOwnLateWrite() : transferred))),
          ),
        ),
      )
    : transfer;
  if (reconciliation.outcome === 'completed') {
    return {
      byteSize: reconciliation.byteSize,
      contentSha256: reconciliation.contentSha256,
      mediaAssetRef: input.mediaAssetRef,
      processingStatus: 'ready',
    } as const satisfies ConfirmResult;
  }
  if (reconciliation.outcome === 'closed_failed') {
    return yield* new MediaIntegrityFailed({
      code: 'media_integrity_failed',
      reason: 'The stored bytes do not match the declared content',
    });
  }
  return yield* new MediaIngestUncertain({
    code: 'media_ingest_uncertain',
    reason: `The stored bytes could not be confirmed yet (${reconciliation.reason})`,
  });
});
