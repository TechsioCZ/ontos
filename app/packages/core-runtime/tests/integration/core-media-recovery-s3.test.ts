import { sha256 } from '@noble/hashes/sha2.js';
import { NodeCrypto } from '@effect/platform-node';
import { Cause, DateTime, Effect, Exit, Layer, Option, Predicate, Ref, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { Scope } from 'effect';
import { Hex } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { observeContent, observeOutcome } from '../../../../scripts/integration/support/core-media-observations.mts';
import { TenantMediaAssetKeySchema, mediaAssetRefFor } from '../../src/media/identity.ts';
import { ObjectStorage } from '../../src/media/object-storage.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import type { S3ObjectStorageConfigValue } from '../../src/media/s3-config.ts';
import { makeS3ObjectStorage } from '../../src/media/s3-object-storage.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { AssetDownloadAuthorizationSchema } from '../../src/media/download-contract.ts';
import { MediaDownloadAborted, streamConfirmedBytes } from '../../src/media/download.ts';
import { MediaIntegrityFailed, MediaUnavailable } from '../../src/media/errors.ts';
import { MediaIntegrityRecorder } from '../../src/media/integrity-recorder.ts';
import { statCurrentMediaAsset, verifyReadyMediaAsset } from '../../src/media/verified-read.ts';
import type { MediaVerifiableAsset } from '../../src/media/verified-read.ts';
import { startS3FaultProxy } from '../support/s3-fault-proxy.ts';
import {
  pointAt,
  recordKey,
  s3EvidenceName,
  s3FaultInjectableConfig,
  s3ProviderConfig,
  s3Providers,
  spaceSameKeyWrites,
} from '../support/s3-provider-under-test.ts';
import type { S3ProviderUnderTest } from '../support/s3-provider-under-test.ts';
import type { S3FaultProxy } from '../support/s3-fault-proxy.ts';

/*
 * EVIDENCE LEVEL: INTEGRATION EXECUTED against an S3-compatible EMULATOR (MinIO) and against the R2-behaviour MOCK built
 * from documentation, NEITHER IS Cloudflare R2 (the provider rows are in tests/support/s3-provider-under-test.ts).
 *
 * The verified read of a READY asset through the REAL S3 adapter and a real HTTP exchange. Every fault is
 * CONTROLLED FAULT INJECTION by the proxy in tests/support (or an out-of-band write for the corruption), not a real
 * incident, and none of it proves R2: its rows stay NOT VERIFIED until a real endpoint is configured and run by its
 * owner. The emulator row runs only when CORE_MEDIA_S3_* points at a LOOPBACK server; with none supplied it is skipped.
 * The mock rows need no configuration.
 */

const withProxy = <Value, Failure, Requirement>(
  ctx: { readonly skip: () => void },
  use: (proxy: S3FaultProxy, base: S3ObjectStorageConfigValue) => Effect.Effect<Value, Failure, Requirement>,
): Effect.Effect<Value, Failure, Requirement | Scope.Scope | S3ProviderUnderTest> =>
  s3FaultInjectableConfig(ctx).pipe(
    Effect.flatMap((base) => Effect.flatMap(startS3FaultProxy(base.endpoint), (proxy) => use(proxy, base))),
  );

const encoder = new TextEncoder();
const MIB = 1024 * 1024;
const digestOf = (bytes: Uint8Array) => Hex.encode(sha256(bytes));
const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const freshKey = Effect.gen(function* freshKeyEffect() {
  const identity = yield* Schema.decodeUnknownEffect(TenantMediaAssetKeySchema)({
    mediaAssetId: yield* nextUuid,
    tenantId: yield* nextUuid,
  }).pipe(Effect.orDie);
  const key = deriveMediaStorageKey(identity);
  yield* recordKey(key);
  return key;
});

/** Deterministic bytes in chunks, never held whole. */
const patterned = (totalBytes: number, chunkBytes: number, seed: number) =>
  Stream.unfold({ offset: 0, state: seed }, (cursor) => {
    if (cursor.offset >= totalBytes) {
      return Effect.undefined;
    }
    const size = Math.min(chunkBytes, totalBytes - cursor.offset);
    const chunk = new Uint8Array(size);
    let { state } = cursor;
    for (let index = 0; index < size; index += 1) {
      state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
      chunk[index] = Math.floor(state / 16_777_216);
    }
    return Effect.succeed([chunk, { offset: cursor.offset + size, state }] as const);
  });

const digestOfStream = (body: Stream.Stream<Uint8Array>) =>
  Stream.runCollect(body).pipe(Effect.map((chunks) => digestOf(Buffer.concat(chunks))));

/** The row of a ready asset whose object is stored under `key` with the given content. */
const readyRow = (
  storage: ObjectStorageService,
  key: ReturnType<typeof deriveMediaStorageKey>,
  content: { readonly byteSize: number; readonly contentSha256: string },
): MediaVerifiableAsset => ({
  byteSize: BigInt(content.byteSize),
  contentDisposalRequestedAt: null,
  contentSha256: content.contentSha256,
  processingStatus: 'ready',
  sealedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
  storageKey: key,
  storageObjectVersionRef: null,
  storageProvider: storage.providerId,
});

const verify = (storage: ObjectStorageService, row: MediaVerifiableAsset) =>
  verifyReadyMediaAsset(row).pipe(Effect.provideService(ObjectStorage, storage));

const SIZE = 3 * MIB;

const observeVerified = (
  ctx: Parameters<typeof observeOutcome>[0],
  label: string,
  found: Effect.Success<ReturnType<typeof verify>>,
  contentSha256: string,
) => {
  observeOutcome(ctx, label, 'verified', found.outcome);
  expect(found).toMatchObject({ contentSha256, outcome: 'verified' });
};

/** A finding's identity of some content, as an evidence fingerprint. */
const sealedContent = (identity: { readonly byteSize: number | bigint; readonly contentSha256: string }) => ({
  byteSize: Number(identity.byteSize),
  sha256: identity.contentSha256,
});

for (const provider of s3Providers) {
  it.layer(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer, provider.layer), { excludeTestServices: true })(
    `core media verified read through the S3 adapter [${provider.label}]`,
    (suite) => {
      suite.effect(
        'verifies a stored object, and an outage of any kind is unavailable until the same bytes answer again',
        (ctx) =>
          Effect.scoped(
            withProxy(ctx, (proxy, base) =>
              Effect.gen(function* outages() {
                const on = yield* s3EvidenceName;
                const storage = yield* makeS3ObjectStorage({
                  ...pointAt(base, proxy.origin),
                  requestTimeoutMillis: Option.some(400),
                });
                const key = yield* freshKey;
                const bytes = patterned(SIZE, MIB, 7);
                const contentSha256 = yield* digestOfStream(bytes);
                yield* storage.put({
                  body: patterned(SIZE, MIB, 7),
                  byteSize: SIZE,
                  contentType: 'application/octet-stream',
                  key,
                });
                const row = readyRow(storage, key, { byteSize: SIZE, contentSha256 });
                observeVerified(ctx, `before any fault, ${on}`, yield* verify(storage, row), contentSha256);
                // CONTROLLED FAULT: a provider 503, a reset, a hang and a connection cut mid-body, each on its own request.
                const faults = [
                  [{ code: 'ServiceUnavailable', kind: 'status', status: 503 }, 'GET'],
                  [{ kind: 'reset-before' }, 'GET'],
                  [{ kind: 'hang' }, 'GET'],
                  [{ after: MIB, kind: 'truncate-body' }, 'GET'],
                  [{ kind: 'reset-before' }, 'HEAD'],
                ] as const;
                for (const [fault, method] of faults) {
                  proxy.setRules([{ fault, method }]);
                  const outcome = yield* verify(storage, row);
                  observeOutcome(ctx, `${fault.kind} on ${method}, ${on}`, 'unavailable', outcome.outcome);
                  // A spent fault leaves the same bytes verified: the outage promoted nothing and changed nothing.
                  observeVerified(
                    ctx,
                    `after ${fault.kind} on ${method}, ${on}`,
                    yield* verify(storage, row),
                    contentSha256,
                  );
                }
                observeOutcome(ctx, `every fault was injected, ${on}`, true, proxy.injected().length >= faults.length);
              }),
            ),
          ),
      );

      suite.effect(
        'the Current stat check confirms a stored object with one HEAD and no body, and an outage, a missing object and another length are each their own answer',
        (ctx) =>
          Effect.scoped(
            withProxy(ctx, (proxy, base) =>
              Effect.gen(function* currentStat() {
                const on = yield* s3EvidenceName;
                const storage = yield* makeS3ObjectStorage({
                  ...pointAt(base, proxy.origin),
                  // This fault proxy serves only the MinIO and mock rows with known content ETags.
                  contentEtags: true,
                  requestTimeoutMillis: Option.some(400),
                });
                const stat = (row: MediaVerifiableAsset) =>
                  statCurrentMediaAsset(row).pipe(Effect.provideService(ObjectStorage, storage));
                const key = yield* freshKey;
                const content = encoder.encode('the confirmed bytes');
                const pinless = readyRow(storage, key, {
                  byteSize: content.byteLength,
                  contentSha256: digestOf(content),
                });
                // Nothing stored yet: the provider's 404 is a missing object, never absence of the asset.
                observeOutcome(
                  ctx,
                  `stat with nothing stored, ${on}`,
                  'missing_object',
                  (yield* stat(pinless)).outcome,
                );
                yield* storage.put({ body: Stream.make(content), contentType: 'text/plain', key });
                // Without the pin the confirm step records, the size alone confirms nothing.
                observeOutcome(
                  ctx,
                  `stat of a row without a pin, ${on}`,
                  'inconsistent_metadata',
                  (yield* stat(pinless)).outcome,
                );
                const read = yield* verify(storage, pinless);
                observeVerified(ctx, `read back before the stat, ${on}`, read, digestOf(content));
                const row = {
                  ...pinless,
                  storageObjectVersionRef: read.outcome === 'verified' ? (read.versionRef ?? null) : null,
                };
                const requestsBefore = proxy.requests();
                const present = yield* stat(row);
                observeOutcome(ctx, `stat of the stored object, ${on}`, 'present', present.outcome);
                expect(present).toEqual({ byteSize: content.byteLength, outcome: 'present' });
                // One exchange (a HEAD): no object body was requested for the answer.
                observeOutcome(ctx, `provider requests of one stat, ${on}`, 1, proxy.requests() - requestsBefore);
                // CONTROLLED FAULT: a provider 503, a reset and a hang on the HEAD are each unavailable, then the same answer.
                for (const fault of [
                  { code: 'ServiceUnavailable', kind: 'status', status: 503 },
                  { kind: 'reset-before' },
                  { kind: 'hang' },
                ] as const) {
                  proxy.setRules([{ fault, method: 'HEAD' }]);
                  observeOutcome(ctx, `stat under ${fault.kind}, ${on}`, 'unavailable', (yield* stat(row)).outcome);
                  observeOutcome(ctx, `stat after ${fault.kind}, ${on}`, 'present', (yield* stat(row)).outcome);
                }
                // Another recorded length: inconsistent with the stored object, and nothing claims corruption.
                const inconsistent = yield* stat({ ...row, byteSize: BigInt(content.byteLength + 1) });
                observeOutcome(
                  ctx,
                  `stat of another recorded length, ${on}`,
                  'inconsistent_metadata',
                  inconsistent.outcome,
                );
                expect(inconsistent).toEqual({ outcome: 'inconsistent_metadata', reason: 'declared_size_differs' });
              }),
            ),
          ),
      );

      suite.effect(
        'answers a provider 404 as a missing object and a completely read object of another length as proven corruption',
        (ctx) =>
          Effect.gen(function* missingAndLength() {
            const base = yield* s3ProviderConfig(ctx);
            const on = yield* s3EvidenceName;
            const storage = yield* makeS3ObjectStorage(base);
            const key = yield* freshKey;
            const content = encoder.encode('the confirmed bytes');
            const contentSha256 = digestOf(content);
            const missing = yield* verify(
              storage,
              readyRow(storage, key, { byteSize: content.byteLength, contentSha256 }),
            );
            observeOutcome(ctx, `verified read with a provider 404, ${on}`, 'missing_object', missing.outcome);
            yield* storage.put({
              body: Stream.make(encoder.encode('another, longer object body')),
              contentType: 'text/plain',
              key,
            });
            const other = encoder.encode('another, longer object body');
            const outcome = yield* verify(
              storage,
              readyRow(storage, key, { byteSize: content.byteLength, contentSha256 }),
            );
            observeOutcome(ctx, `object of another length, ${on}`, 'integrity_failed', outcome.outcome);
            if (outcome.outcome === 'integrity_failed') {
              observeContent(
                ctx,
                `object of another length as read, ${on}`,
                other,
                sealedContent(outcome.finding.observed),
              );
            }
          }),
      );

      suite.effect('proves corruption only from a complete read of the recorded length whose digest differs', (ctx) =>
        Effect.gen(function* corruption() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const key = yield* freshKey;
          const original = encoder.encode('the confirmed bytes of one asset!');
          const tampered = encoder.encode('THE CONFIRMED BYTES OF ONE ASSET!');
          expect(tampered.byteLength).toBe(original.byteLength);
          // The deployment states the provider honours create-only writes, so an out-of-band overwrite uses the other mode.
          const createOnly = yield* makeS3ObjectStorage(base);
          const overwriting = yield* makeS3ObjectStorage({ ...base, conditionalCreate: 'unsupported' });
          yield* createOnly.put({ body: Stream.make(original), contentType: 'text/plain', key });
          const row = readyRow(createOnly, key, { byteSize: original.byteLength, contentSha256: digestOf(original) });
          observeOutcome(ctx, `sealed object, ${on}`, 'verified', (yield* verify(createOnly, row)).outcome);
          yield* spaceSameKeyWrites;
          yield* overwriting.put({ body: Stream.make(tampered), contentType: 'text/plain', key });
          const outcome = yield* verify(createOnly, row);
          observeOutcome(ctx, `same length SHA-256 mismatch, ${on}`, 'integrity_failed', outcome.outcome);
          if (outcome.outcome === 'integrity_failed') {
            observeContent(ctx, `tampered bytes as read, ${on}`, tampered, sealedContent(outcome.finding.observed));
            observeContent(
              ctx,
              `identity the finding names as sealed, ${on}`,
              original,
              sealedContent(outcome.finding.recorded),
            );
          }
        }),
      );
    },
  );
}

const freshIdentity = Effect.gen(function* freshIdentityEffect() {
  return yield* Schema.decodeUnknownEffect(TenantMediaAssetKeySchema)({
    mediaAssetId: yield* nextUuid,
    tenantId: yield* nextUuid,
  }).pipe(Effect.orDie);
});

/** A recorder that only counts the findings it was handed. */
const countingRecorder = (count: Ref.Ref<number>): typeof MediaIntegrityRecorder.Service => ({
  record: () => Ref.update(count, (value) => value + 1),
});

const failureOf = <Value, Failure>(exit: Exit.Exit<Value, Failure>) =>
  Exit.isFailure(exit) ? exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined) : undefined;

const reasonOf = <Failure>(failure: Failure) =>
  Predicate.hasProperty(failure, 'reason') ? String(failure.reason) : 'MISSING';

/** The download of a stored object through the REAL S3 adapter: the byte half of the governed download. */
for (const provider of s3Providers) {
  it.layer(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer, provider.layer), { excludeTestServices: true })(
    `core media download bytes through the S3 adapter [${provider.label}]`,
    (suite) => {
      suite.effect(
        'delivers exactly the confirmed bytes, aborts corrupt ones without a clean end and records only proven corruption',
        (ctx) =>
          Effect.scoped(
            withProxy(ctx, (proxy, base) =>
              Effect.gen(function* downloadThroughS3() {
                const on = yield* s3EvidenceName;
                // No adapter timeout: this suite injects resets and cuts, never a hang, and a loaded machine must not flake.
                const storage = yield* makeS3ObjectStorage(pointAt(base, proxy.origin));
                const overwriting = yield* makeS3ObjectStorage({ ...base, conditionalCreate: 'unsupported' });
                const identity = yield* freshIdentity;
                const key = deriveMediaStorageKey(identity);
                yield* recordKey(key);
                const original = patterned(SIZE, MIB, 11);
                const contentSha256 = yield* digestOfStream(original);
                yield* storage.put({ body: original, byteSize: SIZE, contentType: 'application/octet-stream', key });
                const row = readyRow(storage, key, { byteSize: SIZE, contentSha256 });
                const authorization = yield* Schema.decodeUnknownEffect(AssetDownloadAuthorizationSchema)({
                  byteSize: SIZE,
                  contentSha256,
                  displayFilename: 'contract.pdf',
                  mediaAssetRef: mediaAssetRefFor(identity),
                  mimeType: 'application/octet-stream',
                }).pipe(Effect.orDie);
                const recorded = yield* Ref.make(0);
                const recorder = countingRecorder(recorded);
                const download = (current: MediaVerifiableAsset = row) =>
                  streamConfirmedBytes(current, authorization).pipe(
                    Effect.provideService(ObjectStorage, storage),
                    Effect.provideService(MediaIntegrityRecorder, recorder),
                  );

                // The confirmed bytes, in full, with a clean end.
                const delivered = yield* download();
                const chunks = yield* Stream.runCollect(delivered.body);
                const sent = Buffer.concat(yield* Stream.runCollect(original));
                observeContent(ctx, `download of the confirmed bytes, ${on}`, sent, Buffer.concat(chunks));

                // CONTROLLED FAULT: a connection cut mid-body is an aborted body and proves nothing.
                proxy.setRules([{ fault: { after: MIB, kind: 'truncate-body' }, method: 'GET' }]);
                const cut = yield* download();
                const cutExit = yield* cut.body.pipe(Stream.runDrain, Effect.exit);
                observeOutcome(
                  ctx,
                  `cut body aborts, ${on}`,
                  true,
                  cutExit.pipe(failureOf, Schema.is(MediaDownloadAborted)),
                );
                observeOutcome(ctx, `cut body reason, ${on}`, 'unavailable', cutExit.pipe(failureOf, reasonOf));
                // CONTROLLED FAULT: the provider is unreachable before the first byte: an unavailable request.
                proxy.setRules([{ fault: { kind: 'reset-before' }, method: 'GET' }]);
                const unreachable = (yield* Effect.exit(download())).pipe(failureOf, Schema.is(MediaUnavailable));
                observeOutcome(ctx, `unreachable provider is unavailable, ${on}`, true, unreachable);
                observeOutcome(ctx, `findings recorded by the faults, ${on}`, 0, yield* Ref.get(recorded));

                // The same bytes still verify after the faults: nothing was promoted or changed.
                const again = yield* download();
                const afterFaults = Buffer.concat(yield* Stream.runCollect(again.body));
                observeContent(ctx, `download after the faults, ${on}`, sent, afterFaults);

                // Out-of-band replacement with same-size bytes: the body aborts, never ending cleanly, and it is recorded.
                const tampered = patterned(SIZE, MIB, 12);
                yield* spaceSameKeyWrites;
                yield* overwriting.put({
                  body: tampered,
                  byteSize: SIZE,
                  contentType: 'application/octet-stream',
                  key,
                });
                const corrupt = yield* download();
                const corruptExit = yield* corrupt.body.pipe(Stream.runDrain, Effect.exit);
                observeOutcome(
                  ctx,
                  `replaced body aborts, ${on}`,
                  true,
                  corruptExit.pipe(failureOf, Schema.is(MediaDownloadAborted)),
                );
                observeOutcome(
                  ctx,
                  `replaced body reason, ${on}`,
                  'integrity_failed',
                  corruptExit.pipe(failureOf, reasonOf),
                );
                observeOutcome(ctx, `findings recorded after the mismatch, ${on}`, 1, yield* Ref.get(recorded));

                // Another size of a completely read object is proven corruption too: refused before any byte.
                yield* spaceSameKeyWrites;
                yield* overwriting.put({
                  body: Stream.make(encoder.encode('another, longer object body')),
                  contentType: 'text/plain',
                  key,
                });
                const otherSize = (yield* Effect.exit(download())).pipe(failureOf, Schema.is(MediaIntegrityFailed));
                observeOutcome(ctx, `another size is refused as integrity failed, ${on}`, true, otherSize);
                observeOutcome(ctx, `findings recorded after another size, ${on}`, 2, yield* Ref.get(recorded));
              }),
            ),
          ),
      );
    },
  );
}
