import { sha256 } from '@noble/hashes/sha2.js';
import { DateTime, Effect, Option, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { ObjectStorage, ObjectStorageNetworkError } from '../../src/media/object-storage.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import { verifyRestoredMediaAsset, verifyRestoredMediaAssets } from '../../src/media/restore-verification.ts';
import type { RestoredMediaAssetRow } from '../../src/media/restore-verification.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { makeInMemoryObjectStorage, withObjectStorageFaults } from '../../src/testing/media-object-storage.ts';
import type { InMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';

/*
 * The read-only verification pass of a restore (#1792). It stats and reads the object of each restored row and
 * REPORTS: a changed pin beside verified bytes is evidence, a differing size or SHA-256 is `integrity_failed`
 * in the report, a missing object and an outage are their own answers, and nothing is ever written, deleted or
 * re-pinned. The provider here is the in-memory double (never storage proof); the same pass against the MinIO
 * emulator is `core-media-restore-verification-s3` (integration).
 */

const tenantId = '00000000-0000-4000-8000-000000000001';
const assetId = '00000000-0000-4000-8000-0000000000a1';
const content = new TextEncoder().encode('the confirmed bytes of one restored asset');
const digestOf = (bytes: Uint8Array) => Hex.encode(sha256(bytes));
const key = deriveMediaStorageKey({ mediaAssetId: assetId, tenantId });
const PROVIDER = 'in-memory-test-double';

const rowOf = (overrides: Partial<RestoredMediaAssetRow> = {}): RestoredMediaAssetRow => ({
  byteSize: BigInt(content.byteLength),
  contentSha256: digestOf(content),
  mediaAssetId: assetId,
  processingStatus: 'ready',
  sealedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
  storageKey: key,
  storageObjectVersionRef: null,
  storageProvider: PROVIDER,
  tenantId,
  ...overrides,
});

const stored = (bytes: Uint8Array, options: { readonly versionRefs?: boolean } = {}) =>
  Effect.gen(function* withObject() {
    const storage = yield* makeInMemoryObjectStorage(options);
    yield* storage.service.put({ body: Stream.make(bytes), contentType: 'application/octet-stream', key });
    return storage;
  });

const verify = (storage: Pick<InMemoryObjectStorage, 'service'>, row = rowOf()) =>
  verifyRestoredMediaAsset(row).pipe(Effect.provideService(ObjectStorage, storage.service));

const callsAfterSetup = (storage: Effect.Success<ReturnType<typeof stored>>) =>
  storage.calls.pipe(Effect.map((calls) => calls.map(({ operation }) => operation).filter((op) => op !== 'put')));

const advertising = (store: InMemoryObjectStorage): ObjectStorageService => ({
  ...store.service,
  stat: (objectKey) =>
    store.service.stat(objectKey).pipe(Effect.map((stat) => ({ ...stat, advertisesAtRestEncryption: true as const }))),
});

it.effect(
  'verifies a restored object whose size and SHA-256 are the sealed identity, with a stat and one read only',
  () =>
    Effect.gen(function* healthy() {
      const storage = yield* stored(content);
      const report = yield* verify(storage);
      expect(report).toMatchObject({
        atRestEncryption: 'unverified',
        mediaAssetId: assetId,
        pin: 'not_recorded',
        status: 'verified',
        tenantId,
      });
      // Nothing but a stat, then a read (whose own consistency check stats again): no put beyond the fixture, no delete.
      expect(yield* callsAfterSetup(storage)).toEqual(['stat', 'get', 'stat']);
      expect(Object.keys(storage.service).toSorted()).toEqual(
        ['get', 'maximumObjectBytes', 'providerId', 'put', 'stat'].filter((name) => name in storage.service).toSorted(),
      );
    }),
);

it.effect(
  'attributes HEAD encryption evidence only to the same verified object, even after a restore changes its pin',
  () =>
    Effect.gen(function* encryptionEvidence() {
      const storage = yield* stored(content, { versionRefs: true });
      const service = advertising(storage);
      const restored = yield* verify({ service }, rowOf({ storageObjectVersionRef: 'v0' }));
      expect(restored).toMatchObject({ atRestEncryption: 'provider_advertised', pin: 'changed', status: 'verified' });
      expect(yield* callsAfterSetup(storage)).toEqual(['stat', 'get', 'stat']);

      const corrupt = yield* verify({ service }, rowOf({ contentSha256: 'a'.repeat(64) }));
      expect(corrupt.status).toBe('integrity_failed');
      expect(corrupt).not.toHaveProperty('atRestEncryption');

      const unpinned = advertising(yield* stored(content));
      expect(yield* verify({ service: unpinned })).toMatchObject({
        atRestEncryption: 'unverified',
        status: 'verified',
      });

      // Only the initial HEAD advertises encryption. That fact cannot speak for the later verified read.
      const responses = [service, storage.service];
      const replaced: ObjectStorageService = {
        ...service,
        stat: (objectKey) => (responses.shift() ?? storage.service).stat(objectKey),
      };
      expect(yield* verify({ service: replaced })).toMatchObject({
        atRestEncryption: 'unverified',
        status: 'verified',
      });
    }),
);

it.effect(
  'reports a changed pin beside verified bytes as evidence only: the expected result of a copy or a restore',
  () =>
    Effect.gen(function* changedPin() {
      const storage = yield* stored(content, { versionRefs: true });
      // The row was sealed against another stored object of the same bytes (pin v0); the restore wrote it again (v1).
      const report = yield* verify(storage, rowOf({ storageObjectVersionRef: 'v0' }));
      expect(report.status).toBe('verified');
      expect(report.pin).toBe('changed');
      const unchanged = yield* verify(storage, rowOf({ storageObjectVersionRef: 'v1' }));
      expect(unchanged).toMatchObject({ atRestEncryption: 'unverified', pin: 'matches', status: 'verified' });
    }),
);

it.effect('reports another size or another SHA-256 as integrity_failed in the report and changes nothing', () =>
  Effect.gen(function* differs() {
    for (const restored of [
      // An older version of the file: another size and another digest.
      new TextEncoder().encode('an older version of the file'),
      // Same length, other bytes.
      new TextEncoder().encode('the confirmed bytes of one restored ASSET'),
    ]) {
      const storage = yield* stored(restored);
      const report = yield* verify(storage);
      expect(report.status).toBe('integrity_failed');
      expect(Object.keys(report).toSorted()).toEqual(['mediaAssetId', 'pin', 'reason', 'ref', 'status', 'tenantId']);
      // The object store was only read: the restored object is untouched and nothing was written.
      expect(Option.getOrUndefined(yield* storage.peek(key))).toEqual(restored);
      expect(yield* callsAfterSetup(storage)).not.toContain('put');
    }
  }),
);

it.effect('reports a missing object, an outage and a foreign provider as their own answers, never as corruption', () =>
  Effect.gen(function* others() {
    const empty = yield* makeInMemoryObjectStorage();
    expect(yield* verify(empty)).toMatchObject({ status: 'missing_object' });

    const storage = yield* stored(content);
    const faulty = yield* withObjectStorageFaults([
      {
        failure: new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'injected outage' }),
        operation: 'stat',
        times: 2,
      },
    ]).pipe(Effect.provideService(ObjectStorage, storage.service));
    const outage = yield* verifyRestoredMediaAsset(rowOf()).pipe(Effect.provideService(ObjectStorage, faulty));
    expect(outage.status).toBe('unavailable');

    // A restore into another bucket changes the provider identity: nothing is judged against it.
    expect(yield* verify(storage, rowOf({ storageProvider: 's3:another-bucket' }))).toMatchObject({
      reason: 'provider_mismatch',
      status: 'unavailable',
    });
  }),
);

it.effect('verifies nothing for a row that is not a sealed ready identity or whose key is not the derived one', () =>
  Effect.gen(function* notVerifiable() {
    const storage = yield* stored(content);
    const before = (yield* storage.calls).length;
    for (const [row, reason] of [
      [rowOf({ processingStatus: 'uploaded', sealedAt: null }), 'not_ready'],
      [rowOf({ processingStatus: 'failed' }), 'not_ready'],
      [rowOf({ contentSha256: null }), 'not_sealed'],
      [rowOf({ storageKey: deriveMediaStorageKey({ mediaAssetId: tenantId, tenantId }) }), 'storage_key_not_derived'],
      [rowOf({ mediaAssetId: 'not-a-uuid' }), 'storage_key_not_derived'],
    ] as const) {
      expect(yield* verify(storage, row)).toMatchObject({ reason, status: 'not_verifiable' });
    }
    // A row naming another key reads nothing; a not-ready row stats nothing it would refuse.
    const calls = (yield* storage.calls).slice(before).map(({ operation }) => operation);
    expect(calls).not.toContain('get');
  }),
);

it.effect('summarises a whole tenant and says everyAssetVerified only when every row verified', () =>
  Effect.gen(function* summary() {
    const storage = yield* stored(content);
    const good = yield* verifyRestoredMediaAssets([rowOf(), rowOf()]).pipe(
      Effect.provideService(ObjectStorage, storage.service),
    );
    expect(good.summary).toEqual({
      counts: { integrity_failed: 0, missing_object: 0, not_verifiable: 0, unavailable: 0, verified: 2 },
      everyAssetVerified: true,
      total: 2,
    });
    const mixed = yield* verifyRestoredMediaAssets([rowOf(), rowOf({ contentSha256: 'a'.repeat(64) })]).pipe(
      Effect.provideService(ObjectStorage, storage.service),
    );
    expect(mixed.summary.everyAssetVerified).toBe(false);
    expect(mixed.summary.counts.integrity_failed).toBe(1);
    expect(Schema.is(Schema.Array(Schema.Unknown))(mixed.reports)).toBe(true);
  }),
);
