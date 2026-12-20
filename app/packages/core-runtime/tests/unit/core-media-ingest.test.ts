import { sha256 } from '@noble/hashes/sha2.js';
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Option, Predicate, Ref, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import type { MediaByteSourceOffer } from '../../src/media/byte-source-contract.ts';
import {
  MediaForbidden,
  MediaIngestUncertain,
  MediaIntegrityFailed,
  mediaContentErased,
  mediaUnavailable,
  MediaUnavailable,
} from '../../src/media/errors.ts';
import type { MediaContentErased } from '../../src/media/errors.ts';
import { confirmAssetRequest, ingestMediaBytes, parseContentLength } from '../../src/media/ingest.ts';
import { TenantMediaAssetKeySchema, mediaAssetRefFor } from '../../src/media/identity.ts';
import { ObjectStorage, ObjectStorageNetworkError } from '../../src/media/object-storage.ts';
import { MediaByteSizeSchema, MediaContentSha256Schema } from '../../src/media/public-contract.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import type { EraseResult } from '../../src/media/object-storage.ts';
import type { ConfirmAssetResultSchema } from '../../src/media/upload-contract.ts';
import type { MediaStoredObjectVerification } from '../../src/media/verification.ts';
import { makeInMemoryObjectStorage, withObjectStorageFaults } from '../../src/testing/media-object-storage.ts';

/*
 * The byte-ingress edge's own logic over the in-memory provider double: who may send bytes, what a body must be,
 * what a replay does, and that only a confirmed `ready` is a success. The double is never storage proof; the same
 * flow runs against real PostgreSQL and the S3-compatible emulator in the integration suites.
 */

const tenantId = '00000000-0000-4000-8000-000000000001';
const assetId = '00000000-0000-4000-8000-0000000000a1';
const reserving = '00000000-0000-4000-8000-0000000000b1';
const stranger = '00000000-0000-4000-8000-0000000000b2';
const company = '00000000-0000-4000-8000-0000000000c1';
const encoder = new TextEncoder();
const content = encoder.encode('the bytes of one reserved asset, sent in three pieces');
const digestOf = (bytes: Uint8Array) => Hex.encode(sha256(bytes));
const identity = Schema.decodeUnknownSync(TenantMediaAssetKeySchema)({ mediaAssetId: assetId, tenantId });
const mediaAssetRef = mediaAssetRefFor(identity);
const storageKey = deriveMediaStorageKey(identity);
const pieces = (bytes: Uint8Array) => Stream.fromIterable([bytes.slice(0, 5), bytes.slice(5, 30), bytes.slice(30)]);

const sealedAt = DateTime.toDateUtc(DateTime.makeUnsafe(0));

const reserved = (overrides: Partial<MediaByteSourceOffer> = {}): MediaByteSourceOffer => ({
  byteSize: BigInt(content.byteLength),
  contentDisposalRequestedAt: null,
  contentSha256: digestOf(content),
  ingestedByPrincipalId: reserving,
  legalEntityId: null,
  mimeType: 'application/pdf',
  processingStatus: 'uploaded',
  sealedAt: null,
  storageKey,
  storageProvider: 'in-memory-test-double',
  ...overrides,
});

type ConfirmResult = typeof ConfirmAssetResultSchema.Type;

/** What the confirm Action does with evidence, without the database: verified seals, mismatch fails, else uncertain. */
const confirmOutcome = (
  verification: MediaStoredObjectVerification,
): Effect.Effect<ConfirmResult, MediaContentErased | MediaIngestUncertain | MediaIntegrityFailed> => {
  // What the real Action answers once it recorded the finding.
  if (verification.outcome === 'late_write_left') {
    return Effect.fail(mediaContentErased());
  }
  if (verification.outcome === 'verified') {
    return Effect.succeed({
      byteSize: verification.byteSize,
      contentSha256: verification.contentSha256,
      mediaAssetRef,
      processingStatus: 'ready',
    });
  }
  return Effect.fail(
    verification.outcome === 'mismatch'
      ? new MediaIntegrityFailed({ code: 'media_integrity_failed', reason: 'mismatch' })
      : new MediaIngestUncertain({ code: 'media_ingest_uncertain', reason: 'unverifiable' }),
  );
};

/** The request's stated length: the exact content size unless the test says the request stated none. */
const lengthOf = (stated: number | 'absent' | undefined): number | undefined =>
  stated === 'absent' ? undefined : (stated ?? content.byteLength);

const sealedContent = Schema.decodeUnknownSync(
  Schema.Struct({ byteSize: MediaByteSizeSchema, contentSha256: MediaContentSha256Schema }),
)({ byteSize: content.byteLength, contentSha256: digestOf(content) });

/** The sealed row's answer. */
const followsSealedRow = Effect.succeed<ConfirmResult>({ ...sealedContent, mediaAssetRef, processingStatus: 'ready' });

/** What the real confirm Action answers for a row past `uploaded`: it follows the row, whatever the evidence. */
const followRow = (processingStatus: string): Effect.Effect<ConfirmResult, MediaIntegrityFailed | MediaUnavailable> => {
  if (processingStatus === 'ready') {
    return followsSealedRow;
  }
  return Effect.fail(
    processingStatus === 'failed'
      ? new MediaIntegrityFailed({ code: 'media_integrity_failed', reason: 'failed' })
      : mediaUnavailable('The asset changed state while it was being confirmed'),
  );
};

const setup = Effect.fn('IngestTest.setup')(function* setup() {
  const storage = yield* makeInMemoryObjectStorage();
  const confirms = yield* Ref.make<readonly MediaStoredObjectVerification['outcome'][]>([]);
  const lateFindings = yield* Ref.make<readonly MediaStoredObjectVerification[]>([]);
  const confirm = (
    verification: MediaStoredObjectVerification,
  ): Effect.Effect<ConfirmResult, MediaContentErased | MediaIngestUncertain | MediaIntegrityFailed> =>
    Ref.update(lateFindings, (all) => (verification.outcome === 'late_write_left' ? [...all, verification] : all)).pipe(
      Effect.andThen(Ref.update(confirms, (all) => [...all, verification.outcome])),
      Effect.andThen(() => confirmOutcome(verification)),
    );
  const ingest = (
    options: {
      readonly asset?: MediaByteSourceOffer;
      readonly body?: Stream.Stream<Uint8Array, unknown>;
      /** What the row says after the bytes were sent. */
      readonly contentDisposed?: Effect.Effect<boolean, MediaUnavailable>;
      readonly contentLength?: number | 'absent';
      /** The confirm Action refuses to record what the edge could not erase. */
      readonly lateWriteRefused?: boolean;
      readonly principalId?: string;
      /** The decision for a row past `uploaded`; a refusal stands for a caller without the confirm capability. */
      readonly sealedDecision?: Effect.Effect<ConfirmResult, MediaForbidden>;
      readonly selectedLegalEntityId?: string | undefined;
      readonly storageOverride?: typeof storage.service;
      /** The decision for an `uploaded` row when it is not "allowed": a refusal, or the row sealed meanwhile. */
      readonly uploadedDecision?: Effect.Effect<ConfirmResult, MediaForbidden>;
    } = {},
  ) => {
    const sealedAnswer: Effect.Effect<ConfirmResult, MediaForbidden | MediaIntegrityFailed | MediaUnavailable> =
      options.sealedDecision ?? followRow(options.asset?.processingStatus ?? 'uploaded');
    return ingestMediaBytes({
      asset: options.asset ?? reserved(),
      body: options.body ?? pieces(content),
      confirm: (
        verification,
      ): Effect.Effect<
        ConfirmResult,
        MediaContentErased | MediaForbidden | MediaIngestUncertain | MediaIntegrityFailed | MediaUnavailable
      > => {
        if (options.lateWriteRefused === true && verification.outcome === 'late_write_left') {
          return Effect.fail(new MediaForbidden({ code: 'media_forbidden', reason: 'revoked' }));
        }
        return (options.asset?.processingStatus ?? 'uploaded') === 'uploaded' && options.uploadedDecision === undefined
          ? confirm(verification)
          : Ref.update(confirms, (all) => [...all, verification.outcome]).pipe(
              Effect.andThen(options.uploadedDecision ?? sealedAnswer),
            );
      },
      contentDisposed: options.contentDisposed ?? Effect.succeed(false),
      contentLength: lengthOf(options.contentLength),
      mediaAssetRef,
      principalId: options.principalId ?? reserving,
      selectedLegalEntityId: options.selectedLegalEntityId,
    }).pipe(Effect.provideService(ObjectStorage, options.storageOverride ?? storage.service));
  };
  const callsOf = storage.calls.pipe(Effect.map((calls) => calls.map(({ operation }) => operation)));
  return { callsOf, confirms: Ref.get(confirms), ingest, lateFindings: Ref.get(lateFindings), storage };
});

const failureTag = <A, E>(exit: Exit.Exit<A, E>): string | undefined => {
  if (!Exit.isFailure(exit)) {
    return undefined;
  }
  const failure = exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined);
  return Predicate.hasProperty(failure, '_tag') && Predicate.isString(failure._tag) ? failure._tag : undefined;
};

it.effect('stores the body, reads it back, confirms it and answers only the sealed ready identity', () =>
  Effect.gen(function* fullUpload() {
    const { callsOf, confirms, ingest, storage } = yield* setup();
    const result = yield* ingest();
    expect(result).toEqual({
      byteSize: content.byteLength,
      contentSha256: digestOf(content),
      mediaAssetRef,
      processingStatus: 'ready',
    });
    expect(Option.getOrUndefined(yield* storage.peek(storageKey))).toEqual(content);
    expect(yield* callsOf).toEqual(['put', 'get', 'stat']);
    // The caller was decided on no evidence before the body moved, and the stored object was judged after it.
    expect(yield* confirms).toEqual(['unverifiable', 'verified']);
  }),
);

it.effect('writes nothing for a caller the confirm decision refuses: no body byte is read, no provider call', () =>
  Effect.gen(function* refusedUpload() {
    const { callsOf, confirms, ingest } = yield* setup();
    const pulled = yield* Ref.make(0);
    const exit = yield* Effect.exit(
      ingest({
        body: pieces(content).pipe(Stream.tap(() => Ref.update(pulled, (count) => count + 1))),
        // A refused caller learns nothing of the reserved size either.
        contentLength: 1,
        uploadedDecision: Effect.fail(new MediaForbidden({ code: 'media_forbidden', reason: 'revoked' })),
      }),
    );
    expect(failureTag(exit)).toBe('MediaForbidden');
    expect(yield* Ref.get(pulled)).toBe(0);
    expect(yield* callsOf).toEqual([]);
    expect(yield* confirms).toEqual(['unverifiable']);
  }),
);

it.effect('only compares the bytes of an asset another request sealed after the row was read', () =>
  Effect.gen(function* sealedMeanwhile() {
    const { callsOf, confirms, ingest } = yield* setup();
    expect(yield* ingest({ uploadedDecision: followsSealedRow })).toMatchObject({ processingStatus: 'ready' });
    const other = encoder.encode('R'.repeat(content.byteLength));
    const conflicting = ingest({ body: pieces(other), uploadedDecision: followsSealedRow });
    expect(failureTag(yield* Effect.exit(conflicting))).toBe('MediaContentConflict');
    expect(yield* callsOf).toEqual([]);
    expect(yield* confirms).toEqual(['unverifiable', 'unverifiable']);
  }),
);

it.effect('answers erased when a disposal was accepted while it compared with a sealed asset', () =>
  Effect.gen(function* disposedWhileCompared() {
    const { callsOf, ingest } = yield* setup();
    const exit = yield* Effect.exit(
      ingest({ contentDisposed: Effect.succeed(true), uploadedDecision: followsSealedRow }),
    );
    expect(failureTag(exit)).toBe('MediaContentErased');
    expect(yield* callsOf).toEqual([]);
  }),
);

it.effect('does not answer ready when the disposal of a compared asset cannot be read and no marker is there', () =>
  Effect.gen(function* disposalUnreadWhileCompared() {
    const { ingest } = yield* setup();
    const exit = yield* Effect.exit(
      ingest({
        contentDisposed: Effect.fail(new MediaUnavailable({ code: 'media_unavailable', reason: 'unread' })),
        uploadedDecision: followsSealedRow,
      }),
    );
    expect(failureTag(exit)).toBe('MediaIngestUncertain');
  }),
);

it.effect('refuses another principal before it reads a body byte, and reveals nothing of the reserved size', () =>
  Effect.gen(function* wrongPrincipal() {
    const { callsOf, confirms, ingest } = yield* setup();
    const pulled = yield* Ref.make(0);
    const exit = yield* Effect.exit(
      ingest({
        body: pieces(content).pipe(Stream.tap(() => Ref.update(pulled, (count) => count + 1))),
        contentLength: 1,
        principalId: stranger,
      }),
    );
    expect(failureTag(exit)).toBe('MediaAssetNotFound');
    expect(yield* Ref.get(pulled)).toBe(0);
    expect(yield* callsOf).toEqual([]);
    expect(yield* confirms).toEqual([]);
  }),
);

it.effect('accepts no bytes for a failed or scanning asset', () =>
  Effect.gen(function* wrongStatus() {
    const { callsOf, ingest } = yield* setup();
    expect(failureTag(yield* Effect.exit(ingest({ asset: reserved({ processingStatus: 'failed' }) })))).toBe(
      'MediaIntegrityFailed',
    );
    expect(failureTag(yield* Effect.exit(ingest({ asset: reserved({ processingStatus: 'scanning' }) })))).toBe(
      'MediaNotReady',
    );
    expect(yield* callsOf).toEqual([]);
  }),
);

it.effect('answers an asset reserved in another company as not found, with no provider call', () =>
  Effect.gen(function* otherCompany() {
    const { callsOf, ingest } = yield* setup();
    const exit = yield* Effect.exit(
      ingest({ asset: reserved({ legalEntityId: company }), selectedLegalEntityId: stranger }),
    );
    expect(failureTag(exit)).toBe('MediaAssetNotFound');
    expect(yield* callsOf).toEqual([]);
    const sameCompany = yield* ingest({ asset: reserved({ legalEntityId: company }), selectedLegalEntityId: company });
    expect(sameCompany.processingStatus).toBe('ready');
  }),
);

it.effect('answers a body of unstated length with a typed 411 error and reads no byte', () =>
  Effect.gen(function* lengthRequired() {
    const { callsOf, ingest } = yield* setup();
    const exit = yield* Effect.exit(ingest({ contentLength: 'absent' }));
    expect(failureTag(exit)).toBe('MediaLengthRequired');
    // The put is opened and aborted by the failing body; nothing is read back and nothing is stored.
    expect(yield* callsOf).toEqual(['put']);
  }),
);

it.effect('refuses a stated length other than the reserved size before any byte reaches the provider', () =>
  Effect.gen(function* lengthConflict() {
    const { callsOf, ingest, storage } = yield* setup();
    const exit = yield* Effect.exit(ingest({ contentLength: content.byteLength + 1 }));
    expect(failureTag(exit)).toBe('MediaContentConflict');
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
    expect(yield* callsOf).toEqual(['put']);
  }),
);

it.effect('is a conflict when the body is not the declared content, and leaves nothing readable', () =>
  Effect.gen(function* wrongBytes() {
    const { ingest, storage } = yield* setup();
    const other = encoder.encode('X'.repeat(content.byteLength));
    expect(failureTag(yield* Effect.exit(ingest({ body: pieces(other) })))).toBe('MediaContentConflict');
    const longer = encoder.encode(`${'Y'.repeat(content.byteLength)}!`);
    expect(failureTag(yield* Effect.exit(ingest({ body: pieces(longer) })))).toBe('MediaContentConflict');
    const shorter = content.slice(0, content.byteLength - 1);
    expect(failureTag(yield* Effect.exit(ingest({ body: pieces(shorter) })))).toBe('MediaContentConflict');
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
  }),
);

it.effect('does not let a bad retry replace a correct stored object', () =>
  Effect.gen(function* badRetry() {
    const { ingest, storage } = yield* setup();
    yield* storage.service.put({ body: pieces(content), contentType: 'application/pdf', key: storageKey });
    const other = encoder.encode('Z'.repeat(content.byteLength));
    expect(failureTag(yield* Effect.exit(ingest({ body: pieces(other) })))).toBe('MediaContentConflict');
    expect(Option.getOrUndefined(yield* storage.peek(storageKey))).toEqual(content);
  }),
);

it.effect('is uncertain, never ready, when the body ends in a dropped connection, and nothing is stored', () =>
  Effect.gen(function* dropped() {
    const { confirms, ingest, storage } = yield* setup();
    const body = Stream.make(content.slice(0, 10)).pipe(Stream.concat(Stream.fail('connection reset')));
    const exit = yield* Effect.exit(ingest({ body }));
    expect(failureTag(exit)).toBe('MediaIngestUncertain');
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
    // The decision before the body, then the unprovable stored object judged once: it stayed unconfirmed.
    expect(yield* confirms).toEqual(['unverifiable', 'unverifiable']);
  }),
);

it.effect('completes the original asset when the provider stored the bytes but reported a failure', () =>
  Effect.gen(function* storedButReported() {
    const { ingest, storage } = yield* setup();
    const faulty = yield* withObjectStorageFaults([
      {
        failure: new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'reset' }),
        operation: 'put',
        times: 1,
        when: 'after',
      },
    ]).pipe(Effect.provideService(ObjectStorage, storage.service));
    const result = yield* ingest({ storageOverride: faulty });
    expect(result.processingStatus).toBe('ready');
    expect(result.contentSha256).toBe(digestOf(content));
  }),
);

it.effect('stays uncertain when the provider fails the write and holds nothing', () =>
  Effect.gen(function* providerDown() {
    const { ingest, storage } = yield* setup();
    const faulty = yield* withObjectStorageFaults([
      {
        failure: new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'down' }),
        operation: 'put',
      },
    ]).pipe(Effect.provideService(ObjectStorage, storage.service));
    expect(failureTag(yield* Effect.exit(ingest({ storageOverride: faulty })))).toBe('MediaIngestUncertain');
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
  }),
);

it.effect('closes the intent as an integrity failure when the stored object proves different', () =>
  Effect.gen(function* proven() {
    const { ingest, storage } = yield* setup();
    // Bytes of the right length but another content sit under the key (written outside the hop).
    yield* storage.service.put({
      body: Stream.make(encoder.encode('Q'.repeat(content.byteLength))),
      contentType: 'application/pdf',
      key: storageKey,
    });
    const faulty = yield* withObjectStorageFaults([
      {
        failure: new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'x' }),
        operation: 'put',
      },
    ]).pipe(Effect.provideService(ObjectStorage, storage.service));
    expect(failureTag(yield* Effect.exit(ingest({ storageOverride: faulty })))).toBe('MediaIntegrityFailed');
  }),
);

it.effect('answers a replay of the same bytes with the sealed identity and no second effect', () =>
  Effect.gen(function* replay() {
    const { callsOf, confirms, ingest } = yield* setup();
    const sealed = reserved({ processingStatus: 'ready', sealedAt });
    const result = yield* ingest({ asset: sealed });
    expect(result).toMatchObject({ contentSha256: digestOf(content), processingStatus: 'ready' });
    // The body was compared and nothing was written or read from the provider; the one effect is the decision.
    expect(yield* callsOf).toEqual([]);
    expect(yield* confirms).toEqual(['unverifiable']);
  }),
);

it.effect('is a conflict when a replay carries different bytes, and the sealed object is untouched', () =>
  Effect.gen(function* replayConflict() {
    const { callsOf, ingest } = yield* setup();
    const sealed = reserved({ processingStatus: 'ready', sealedAt });
    const other = encoder.encode('R'.repeat(content.byteLength));
    expect(failureTag(yield* Effect.exit(ingest({ asset: sealed, body: pieces(other) })))).toBe('MediaContentConflict');
    expect(yield* callsOf).toEqual([]);
  }),
);

/*
 * The byte PUT edge is accepted only for a reserved row in `uploaded`, bound to the principal and tenant that reserved it,
 * and writes at most the reserved size (decision 5, #1433). The matrix below pins the whole boundary in one place.
 */
const otherTenantId = '00000000-0000-4000-8000-000000000002';
const closedStatuses = ['uploaded', 'ready', 'failed', 'scanning'] as const;

it.effect('does not let another principal of the same tenant find the asset, whatever its status', () =>
  Effect.gen(function* statusOracle() {
    const { callsOf, confirms, ingest } = yield* setup();
    for (const processingStatus of closedStatuses) {
      const asset = reserved({ processingStatus, sealedAt: processingStatus === 'ready' ? sealedAt : null });
      expect(failureTag(yield* Effect.exit(ingest({ asset, principalId: stranger })))).toBe('MediaAssetNotFound');
    }
    // An unbound reservation has no principal to match, so nobody may send its bytes.
    expect(
      failureTag(
        yield* Effect.exit(ingest({ asset: reserved({ ingestedByPrincipalId: null }), principalId: stranger })),
      ),
    ).toBe('MediaAssetNotFound');
    expect(yield* callsOf).toEqual([]);
    expect(yield* confirms).toEqual([]);
  }),
);

it.effect('never writes for a sealed, failed or scanning asset, even for the principal that reserved it', () =>
  Effect.gen(function* neverWrites() {
    const { callsOf, confirms, ingest } = yield* setup();
    expect(
      failureTag(yield* Effect.exit(ingest({ asset: reserved({ processingStatus: 'ready', sealedAt }) }))),
    ).toBeUndefined();
    expect(failureTag(yield* Effect.exit(ingest({ asset: reserved({ processingStatus: 'failed' }) })))).toBe(
      'MediaIntegrityFailed',
    );
    expect(failureTag(yield* Effect.exit(ingest({ asset: reserved({ processingStatus: 'scanning' }) })))).toBe(
      'MediaNotReady',
    );
    expect(yield* callsOf).toEqual([]);
    // Each asked for a decision on no evidence; nothing was verified or written.
    expect(yield* confirms).toEqual(['unverifiable', 'unverifiable', 'unverifiable']);
  }),
);

it.effect('decides a replay on a sealed asset again: without the confirm capability no body byte is read', () =>
  Effect.gen(function* deniedReplay() {
    const { callsOf, ingest } = yield* setup();
    const pulled = yield* Ref.make(0);
    const exit = yield* Effect.exit(
      ingest({
        asset: reserved({ processingStatus: 'ready', sealedAt }),
        body: pieces(content).pipe(Stream.tap(() => Ref.update(pulled, (count) => count + 1))),
        sealedDecision: Effect.fail(new MediaForbidden({ code: 'media_forbidden', reason: 'revoked' })),
      }),
    );
    expect(failureTag(exit)).toBe('MediaForbidden');
    expect(yield* Ref.get(pulled)).toBe(0);
    expect(yield* callsOf).toEqual([]);
  }),
);

it.effect('decides a request for a failed or scanning asset too, before it tells anything of the row', () =>
  Effect.gen(function* deniedClosed() {
    const { callsOf, ingest } = yield* setup();
    const refused = Effect.fail(new MediaForbidden({ code: 'media_forbidden', reason: 'revoked' }));
    for (const processingStatus of ['failed', 'scanning'] as const) {
      const exit = yield* Effect.exit(ingest({ asset: reserved({ processingStatus }), sealedDecision: refused }));
      expect(failureTag(exit)).toBe('MediaForbidden');
    }
    expect(yield* callsOf).toEqual([]);
  }),
);

it.effect(
  'refuses a row whose storage key is not the one derived from the asset the caller named, before any call',
  () =>
    Effect.gen(function* boundToTenant() {
      const { callsOf, confirms, ingest } = yield* setup();
      // The key of the same asset id under another tenant, and of another asset id under this tenant.
      const foreignKey = deriveMediaStorageKey({ mediaAssetId: assetId, tenantId: otherTenantId });
      const siblingKey = deriveMediaStorageKey({ mediaAssetId: '00000000-0000-4000-8000-0000000000a2', tenantId });
      for (const key of [foreignKey, siblingKey]) {
        expect(failureTag(yield* Effect.exit(ingest({ asset: reserved({ storageKey: key }) })))).toBe(
          'MediaAssetNotFound',
        );
      }
      expect(yield* callsOf).toEqual([]);
      expect(yield* confirms).toEqual([]);
    }),
);

it.effect('hands the provider no more bytes than the reserved size, whatever the body and its stated length say', () =>
  Effect.gen(function* atMostReserved() {
    const { ingest, storage } = yield* setup();
    const received = yield* Ref.make(0);
    const counting: typeof storage.service = {
      ...storage.service,
      put: (request) =>
        storage.service.put({
          ...request,
          body: request.body.pipe(Stream.tap((chunk) => Ref.update(received, (total) => total + chunk.byteLength))),
        }),
    };
    // The request states the reserved length but the body is far longer: the body is cut at the declared size.
    const longBody = Stream.fromIterable(Array.from({ length: 40 }, () => encoder.encode('0123456789')));
    expect(
      failureTag(
        yield* Effect.exit(ingest({ body: longBody, contentLength: content.byteLength, storageOverride: counting })),
      ),
    ).toBe('MediaContentConflict');
    expect(yield* Ref.get(received)).toBeLessThanOrEqual(content.byteLength);
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
    // A body that states and sends a larger size than reserved reaches the provider not at all.
    yield* Ref.set(received, 0);
    expect(
      failureTag(
        yield* Effect.exit(
          ingest({ body: longBody, contentLength: content.byteLength * 40, storageOverride: counting }),
        ),
      ),
    ).toBe('MediaContentConflict');
    expect(yield* Ref.get(received)).toBe(0);
  }),
);

const disposedAsset = (overrides: Partial<MediaByteSourceOffer> = {}) =>
  reserved({ contentDisposalRequestedAt: sealedAt, ...overrides });

it.effect('takes no byte for a disposed asset, whatever its status', () =>
  Effect.gen(function* disposed() {
    const { callsOf, ingest } = yield* setup();
    const pulled = yield* Ref.make(0);
    for (const processingStatus of closedStatuses) {
      const exit = yield* Effect.exit(
        ingest({
          asset: disposedAsset({ processingStatus }),
          body: pieces(content).pipe(Stream.tap(() => Ref.update(pulled, (count) => count + 1))),
          sealedDecision: Effect.fail(new MediaForbidden({ code: 'media_forbidden', reason: 'revoked' })),
        }),
      );
      // A closed asset is decided under the confirm capability first, as every replay is.
      expect(failureTag(exit)).toBe(processingStatus === 'uploaded' ? 'MediaContentErased' : 'MediaForbidden');
    }
    expect(yield* Ref.get(pulled)).toBe(0);
    expect(yield* callsOf).toEqual([]);
  }),
);

it.effect('erases what it wrote when the disposal was accepted while the bytes were on their way', () =>
  Effect.gen(function* lateWrite() {
    const { callsOf, ingest, lateFindings, storage } = yield* setup();
    const exit = yield* Effect.exit(ingest({ contentDisposed: Effect.succeed(true) }));
    expect(failureTag(exit)).toBe('MediaContentErased');
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
    // Proven gone, so there is nothing to tell the disposal record.
    expect(yield* lateFindings).toEqual([]);
    expect((yield* callsOf).at(-1)).toBe('erase');
    // The marker is there although no executor ran: a database restore cannot forget this disposal silently.
    const markerKey = deriveMediaDisposalMarkerKey({ mediaAssetId: assetId, tenantId });
    expect(Option.isSome(yield* storage.peek(markerKey))).toBe(true);
  }),
);

it.effect('asks the marker when the row cannot be read again, and erases only an asset it marks', () =>
  Effect.gen(function* unreadRow() {
    const { ingest, storage } = yield* setup();
    const unread = Effect.fail(mediaUnavailable('injected'));
    // Nothing was marked, so no erasure has begun: the upload settles as it always does.
    yield* ingest({ contentDisposed: unread });
    expect(Option.isSome(yield* storage.peek(storageKey))).toBe(true);
    yield* storage.service.put({
      body: Stream.succeed(content),
      contentType: 'text/plain',
      key: deriveMediaDisposalMarkerKey({ mediaAssetId: assetId, tenantId }),
    });
    const exit = yield* Effect.exit(ingest({ contentDisposed: unread }));
    expect(failureTag(exit)).toBe('MediaContentErased');
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
  }),
);

it.effect('erases its write too when the provider kept the bytes but never confirmed them', () =>
  Effect.gen(function* uncertainLateWrite() {
    const { ingest, storage } = yield* setup();
    const faulty = yield* withObjectStorageFaults([
      {
        failure: new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'injected' }),
        operation: 'put',
        when: 'after',
      },
    ]).pipe(Effect.provideService(ObjectStorage, storage.service));
    const exit = yield* Effect.exit(ingest({ contentDisposed: Effect.succeed(true), storageOverride: faulty }));
    expect(failureTag(exit)).toBe('MediaContentErased');
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
  }),
);

it.effect('erases its write when the request is interrupted after the provider took the bytes', () =>
  Effect.gen(function* interruptedLateWrite() {
    const { ingest, storage } = yield* setup();
    const stored = yield* Deferred.make<boolean>();
    const hanging: typeof storage.service = {
      ...storage.service,
      // Only the transfer of the content never returns; the marker is written as usual.
      put: (request) =>
        request.key === storageKey
          ? storage.service
              .put(request)
              .pipe(Effect.andThen(Deferred.succeed(stored, true)), Effect.andThen(Effect.never))
          : storage.service.put(request),
    };
    const transfer = yield* Effect.forkChild(
      ingest({ contentDisposed: Effect.succeed(true), storageOverride: hanging }),
    );
    yield* Deferred.await(stored);
    expect(Option.isSome(yield* storage.peek(storageKey))).toBe(true);
    yield* Fiber.interrupt(transfer);
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
  }),
);

it.effect('hands the confirm Action what it could not erase of its own late write, and still answers erased', () =>
  Effect.gen(function* unerasedLateWrite() {
    const { ingest, lateFindings, storage } = yield* setup();
    const failing = yield* withObjectStorageFaults([
      {
        failure: new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'injected' }),
        operation: 'erase',
      },
    ]).pipe(Effect.provideService(ObjectStorage, storage.service));
    const exit = yield* Effect.exit(ingest({ contentDisposed: Effect.succeed(true), storageOverride: failing }));
    expect(failureTag(exit)).toBe('MediaContentErased');
    for (const kind of ['partial', 'blocked', 'indeterminate'] as const) {
      const unproven: typeof storage.service = {
        ...storage.service,
        erase: () => Effect.succeed<EraseResult>({ kind }),
      };
      const again = yield* Effect.exit(ingest({ contentDisposed: Effect.succeed(true), storageOverride: unproven }));
      expect(failureTag(again), kind).toBe('MediaContentErased');
    }
    const evidence = { outcome: 'late_write_left', providerId: 'in-memory-test-double', storageKey };
    expect(yield* lateFindings).toEqual(
      ['technical_failed', 'partial', 'blocked', 'indeterminate'].map((status) => ({ ...evidence, status })),
    );
    // A caller who may not confirm records nothing, and is still told the content was disposed of.
    const refused = yield* Effect.exit(
      ingest({ contentDisposed: Effect.succeed(true), lateWriteRefused: true, storageOverride: failing }),
    );
    expect(failureTag(refused)).toBe('MediaContentErased');
    expect(yield* lateFindings).toHaveLength(4);
  }),
);

it.effect('erases nothing without an accepted disposal, and nothing on a replay that wrote no byte', () =>
  Effect.gen(function* noErase() {
    const { callsOf, ingest } = yield* setup();
    yield* ingest();
    yield* ingest({ asset: reserved({ processingStatus: 'ready', sealedAt }), contentDisposed: Effect.succeed(true) });
    expect(yield* callsOf).not.toContain('erase');
  }),
);

it('parses only an exact decimal Content-Length', () => {
  expect(parseContentLength('12')).toBe(12);
  expect(parseContentLength('0')).toBe(0);
  for (const bad of [undefined, '', '-1', '1.5', '1e3', ' 5', '5 ', '0x10', '12345678901234567890']) {
    expect(parseContentLength(bad)).toBeUndefined();
  }
});

it('derives one confirm identity per attempt, never reusing a refusal, and carries no locator in it', () => {
  const first = confirmAssetRequest(mediaAssetRef, 'attempt-one');
  expect(first).toEqual(confirmAssetRequest(mediaAssetRef, 'attempt-one'));
  expect(confirmAssetRequest(mediaAssetRef, 'attempt-two').idempotencyKey).not.toBe(first.idempotencyKey);
  expect(first.idempotencyKey).toMatch(/^[0-9a-f]{64}$/u);
  expect(first.idempotencyKey).not.toContain(storageKey);
  expect(first.payload).toEqual({ mediaAssetRef });
});
