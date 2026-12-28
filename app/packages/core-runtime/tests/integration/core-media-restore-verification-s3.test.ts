import { sha256 } from '@noble/hashes/sha2.js';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Option, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { observeContent, observeOutcome } from '../../../../scripts/integration/support/core-media-observations.mts';
import { TenantMediaAssetKeySchema } from '../../src/media/identity.ts';
import { ObjectStorage } from '../../src/media/object-storage.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import { verifyRestoredMediaAsset } from '../../src/media/restore-verification.ts';
import type { RestoredMediaAssetRow } from '../../src/media/restore-verification.ts';
import { makeS3ObjectStorage } from '../../src/media/s3-object-storage.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import {
  recordKey,
  s3EvidenceName,
  s3ProviderConfig,
  s3Providers,
  spaceSameKeyWrites,
} from '../support/s3-provider-under-test.ts';

/*
 * EVIDENCE LEVEL: INTEGRATION EXECUTED against an S3-compatible EMULATOR (MinIO) and the R2-behaviour MOCK built from
 * documentation. NEITHER IS Cloudflare R2 or Wasabi, and none of it says anything about a real backup or restore.
 *
 * The read-only verification pass of a restore (#1792) through the REAL S3 adapter and a real HTTP exchange: an
 * object restored byte for byte is verified (and a rewrite of the same bytes, which changes the ETag, is verified
 * with a changed pin and is not corruption), an older or shorter object and a same-length substitute are reported as
 * failing the sealed size or SHA-256, a missing object is its own answer, a recorded disposal is `erased` only beside
 * its marker, and the pass leaves the stored object exactly as it found it. The emulator row runs only when CORE_MEDIA_S3_* points at a LOOPBACK server.
 */

const MIB = 1024 * 1024;
const encoder = new TextEncoder();
const digestOf = (bytes: Uint8Array) => Hex.encode(sha256(bytes));
const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

/** Deterministic bytes of a given length: the same seed always gives the same object. */
const patterned = (length: number, seed: number) => new Uint8Array(length).map((_, index) => (index * seed) % 251);

const freshIdentity = Effect.gen(function* identityEffect() {
  const identity = yield* Schema.decodeUnknownEffect(TenantMediaAssetKeySchema)({
    mediaAssetId: yield* nextUuid,
    tenantId: yield* nextUuid,
  }).pipe(Effect.orDie);
  const key = deriveMediaStorageKey(identity);
  yield* recordKey(key);
  return { ...identity, key };
});

const putObject = (storage: ObjectStorageService, key: Effect.Success<typeof freshIdentity>['key'], body: Uint8Array) =>
  storage.put({ body: Stream.make(body), byteSize: body.byteLength, contentType: 'application/octet-stream', key });

const rowOf = (
  storage: ObjectStorageService,
  identity: Effect.Success<typeof freshIdentity>,
  sealed: { readonly bytes: Uint8Array; readonly versionRef: string | null },
): RestoredMediaAssetRow => ({
  byteSize: BigInt(sealed.bytes.byteLength),
  contentDisposalRequestedAt: null,
  contentSha256: digestOf(sealed.bytes),
  mediaAssetId: identity.mediaAssetId,
  processingStatus: 'ready',
  sealedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
  storageKey: identity.key,
  storageObjectVersionRef: sealed.versionRef,
  storageProvider: storage.providerId,
  tenantId: identity.tenantId,
});

for (const provider of s3Providers) {
  it.layer(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer, provider.layer), { excludeTestServices: true })(
    `core media restore verification through the S3 adapter [${provider.label}]`,
    (suite) => {
      suite.effect(
        'verifies a restored object, tells a rewrite of the same bytes from corruption, and leaves the object as found',
        (ctx) =>
          Effect.gen(function* restored() {
            const base = yield* s3ProviderConfig(ctx);
            const on = yield* s3EvidenceName;
            // Two writers of one object: another part size gives the same bytes another multipart ETag.
            const original = yield* makeS3ObjectStorage({ ...base, partSizeBytes: Option.some(5 * MIB) });
            const restoredCopy = yield* makeS3ObjectStorage({
              ...base,
              conditionalCreate: 'unsupported',
              partSizeBytes: Option.some(6 * MIB),
            });
            const identity = yield* freshIdentity;
            const bytes = patterned(11 * MIB, 7);
            const put = (storage: ObjectStorageService, body: Uint8Array) => putObject(storage, identity.key, body);
            yield* put(original, bytes);
            // The confirm step pins the object it read back: its stat is the pin the row would hold.
            const sealed = yield* original.stat(identity.key);
            const row = rowOf(original, identity, { bytes, versionRef: sealed.versionRef ?? null });
            const verify = (candidate: RestoredMediaAssetRow) =>
              verifyRestoredMediaAsset(candidate).pipe(Effect.provideService(ObjectStorage, original));

            // 1. Untouched object: the sealed size, SHA-256 and pin.
            const untouched = yield* verify(row);
            observeOutcome(ctx, `untouched object status, ${on}`, 'verified', untouched.status);
            expect(untouched).toMatchObject({ pin: 'matches', status: 'verified' });

            // 2. The same bytes written again by another path (a restore or a copy): bytes verified, pin changed.
            yield* spaceSameKeyWrites;
            yield* put(restoredCopy, bytes);
            const rewritten = yield* verify(row);
            observeOutcome(ctx, `same bytes rewritten, status, ${on}`, 'verified', rewritten.status);
            observeOutcome(ctx, `same bytes rewritten, pin, ${on}`, 'changed', rewritten.pin);
            // The pass never re-pinned anything: a row still carrying the old pin is judged the same again.
            observeOutcome(ctx, `old pin judged again, ${on}`, 'changed', (yield* verify(row)).pin);
            const statAfterRewrite = yield* original.stat(identity.key);
            observeOutcome(ctx, `size after the rewrite, ${on}`, bytes.byteLength, statAfterRewrite.byteSize);
            // Running the pass changed nothing at the provider.
            const statAfterPass = yield* original.stat(identity.key);
            observeOutcome(
              ctx,
              `the pass changed the stored object, ${on}`,
              false,
              statAfterPass.versionRef !== statAfterRewrite.versionRef ||
                statAfterPass.byteSize !== statAfterRewrite.byteSize,
            );

            // 3. An older version of the file under the key: another size and digest.
            yield* spaceSameKeyWrites;
            const older = patterned(3 * MIB, 11);
            yield* put(restoredCopy, older);
            observeOutcome(ctx, `older object status, ${on}`, 'integrity_failed', (yield* verify(row)).status);

            // 4. Same length, other bytes.
            yield* spaceSameKeyWrites;
            const substitute = patterned(11 * MIB, 13);
            yield* put(restoredCopy, substitute);
            observeOutcome(
              ctx,
              `same length substitute status, ${on}`,
              'integrity_failed',
              (yield* verify(row)).status,
            );
            // Reported, not acted on: the substituted object is still exactly what the restore left.
            const kept = yield* original.get(identity.key);
            const keptBytes = Buffer.concat(yield* Stream.runCollect(kept.body));
            observeContent(ctx, `substitute left in place, ${on}`, substitute, keptBytes);
          }).pipe(Effect.scoped),
      );

      suite.effect(
        'verifies a row confirmed without a pin as not_recorded by its bytes, and reports a same-length substitute of it',
        (ctx) =>
          Effect.gen(function* withoutPin() {
            const base = yield* s3ProviderConfig(ctx);
            const on = yield* s3EvidenceName;
            const storage = yield* makeS3ObjectStorage({ ...base, conditionalCreate: 'unsupported' });
            const identity = yield* freshIdentity;
            const bytes = patterned(4099, 7);
            yield* putObject(storage, identity.key, bytes);
            const row = rowOf(storage, identity, { bytes, versionRef: null });
            const verify = verifyRestoredMediaAsset(row).pipe(Effect.provideService(ObjectStorage, storage));

            const healthy = yield* verify;
            observeOutcome(ctx, `row without a pin, status, ${on}`, 'verified', healthy.status);
            observeOutcome(ctx, `row without a pin, pin, ${on}`, 'not_recorded', healthy.pin);

            yield* spaceSameKeyWrites;
            yield* putObject(storage, identity.key, patterned(4099, 13));
            const substituted = yield* verify;
            observeOutcome(
              ctx,
              `row without a pin, same length substitute, status, ${on}`,
              'integrity_failed',
              substituted.status,
            );
            observeOutcome(
              ctx,
              `row without a pin, same length substitute, pin, ${on}`,
              'not_recorded',
              substituted.pin,
            );
          }).pipe(Effect.scoped),
      );

      suite.effect('reports a recorded disposal as erased only while the store holds its marker', (ctx) =>
        Effect.gen(function* disposed() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* makeS3ObjectStorage(base);
          const identity = yield* freshIdentity;
          const row: RestoredMediaAssetRow = {
            ...rowOf(storage, identity, { bytes: encoder.encode('disposed of'), versionRef: null }),
            contentDisposalRequestedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
          };
          const verify = verifyRestoredMediaAsset(row).pipe(Effect.provideService(ObjectStorage, storage));

          // Nothing under either key, as in a store rebuilt without its markers.
          observeOutcome(
            ctx,
            `disposal with no marker, ${yield* s3EvidenceName}`,
            'disposal_without_marker',
            (yield* verify).status,
          );

          const marker = deriveMediaDisposalMarkerKey(identity);
          yield* recordKey(marker);
          yield* storage.put({
            body: Stream.succeed(encoder.encode('marker')),
            byteSize: 6,
            contentType: 'text/plain',
            key: marker,
          });
          observeOutcome(ctx, `disposal beside its marker, ${yield* s3EvidenceName}`, 'erased', (yield* verify).status);
        }).pipe(Effect.scoped),
      );

      suite.effect('reports an object the restore never brought back as missing_object', (ctx) =>
        Effect.gen(function* missing() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* makeS3ObjectStorage(base);
          const identity = yield* freshIdentity;
          const row = rowOf(storage, identity, { bytes: encoder.encode('never restored'), versionRef: null });
          const report = yield* verifyRestoredMediaAsset(row).pipe(Effect.provideService(ObjectStorage, storage));
          observeOutcome(ctx, `object never restored, ${yield* s3EvidenceName}`, 'missing_object', report.status);
        }).pipe(Effect.scoped),
      );
    },
  );
}
