import { sha256 } from '@noble/hashes/sha2.js';
import { DateTime, Effect, Option, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { ImageObjectStorage, ObjectStorage, ObjectStorageNetworkError } from '../../src/media/object-storage.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import { verifyRestoredMediaAsset, verifyRestoredMediaAssets } from '../../src/media/restore-verification.ts';
import type { RestoredMediaAssetRow } from '../../src/media/restore-verification.ts';
import {
  deriveMediaDisposalMarkerKey,
  deriveMediaRenditionKey,
  deriveMediaStorageKey,
} from '../../src/media/storage-key.ts';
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
  contentDisposalRequestedAt: null,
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
      // The marker is looked for, then a stat and a read (whose own consistency check stats again): no put beyond the
      // fixture, no delete.
      expect(yield* callsAfterSetup(storage)).toEqual(['stat', 'stat', 'get', 'stat']);
      expect(Object.keys(storage.service).toSorted()).toEqual(
        ['erase', 'get', 'holds', 'maximumObjectBytes', 'providerId', 'put', 'stat']
          .filter((name) => name in storage.service)
          .toSorted(),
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
      expect(yield* callsAfterSetup(storage)).toEqual(['stat', 'stat', 'get', 'stat']);

      const corrupt = yield* verify({ service }, rowOf({ contentSha256: 'a'.repeat(64) }));
      expect(corrupt.status).toBe('integrity_failed');
      expect(corrupt).not.toHaveProperty('atRestEncryption');

      const unpinned = advertising(yield* stored(content));
      expect(yield* verify({ service: unpinned })).toMatchObject({
        atRestEncryption: 'unverified',
        status: 'verified',
      });

      // Only the initial HEAD advertises encryption. That fact cannot speak for the later verified read.
      const contentHeads: boolean[] = [];
      const replaced: ObjectStorageService = {
        ...service,
        stat: (objectKey) => {
          if (objectKey !== key) {
            return storage.service.stat(objectKey);
          }
          const source = contentHeads.length === 0 ? service : storage.service;
          return source.stat(objectKey).pipe(
            Effect.tap((stat) =>
              Effect.sync(() => {
                contentHeads.push(stat.advertisesAtRestEncryption === true);
              }),
            ),
          );
        },
      };
      expect(yield* verify({ service: replaced })).toMatchObject({
        atRestEncryption: 'unverified',
        status: 'verified',
      });
      expect(contentHeads).toEqual([true, false]);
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
    // A row naming another key reads nothing; a not-ready row is only looked up for a disposal marker.
    const calls = (yield* storage.calls).slice(before).map(({ operation }) => operation);
    expect(calls).not.toContain('get');
  }),
);

const markerKey = deriveMediaDisposalMarkerKey({ mediaAssetId: assetId, tenantId });
const disposedRow = (overrides: Partial<RestoredMediaAssetRow> = {}) =>
  rowOf({ contentDisposalRequestedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)), ...overrides });

/** A store holding any of the content and the disposal marker, and the calls made after that. */
const holding = Effect.fn('RestoreVerificationTest.holding')(function* holding(present: {
  readonly content?: boolean;
  readonly marker?: boolean;
}) {
  const storage = yield* makeInMemoryObjectStorage();
  for (const object of [...(present.content === true ? [key] : []), ...(present.marker === true ? [markerKey] : [])]) {
    yield* storage.service.put({ body: Stream.make(content), contentType: 'application/octet-stream', key: object });
  }
  const before = (yield* storage.calls).length;
  const operations = storage.calls.pipe(Effect.map((calls) => calls.slice(before).map(({ operation }) => operation)));
  return { operations, storage };
});

it.effect('reports a disposed or marked asset by what is there, reading no byte and changing nothing', () =>
  Effect.gen(function* disposals() {
    for (const [present, row, expected] of [
      [{ marker: true }, disposedRow(), { status: 'erased' }],
      // Never uploaded and disposed of: the marker is what says so.
      [{ marker: true }, disposedRow({ processingStatus: 'uploaded', sealedAt: null }), { status: 'erased' }],
      // Nothing is there, the marker neither: the store lost it, or the disposal never got as far as writing it.
      [{}, disposedRow(), { status: 'disposal_without_marker' }],
      [{}, disposedRow({ processingStatus: 'uploaded', sealedAt: null }), { status: 'disposal_without_marker' }],
      // The object store was rolled back: the content is back, with or without its marker.
      [{ content: true }, disposedRow(), { status: 'erased_content_present' }],
      [{ content: true, marker: true }, disposedRow(), { status: 'erased_content_present' }],
      // The database was rolled back: only the marker knows.
      [{ marker: true }, rowOf(), { status: 'marker_without_disposal' }],
      [
        { marker: true },
        rowOf({ processingStatus: 'uploaded', sealedAt: null }),
        { status: 'marker_without_disposal' },
      ],
      [{ content: true, marker: true }, rowOf(), { reason: 'disposal_not_recorded', status: 'erased_content_present' }],
      // Another provider holds the asset: an empty key here proves nothing about it.
      [
        {},
        disposedRow({ storageProvider: 's3:another-bucket' }),
        { reason: 'provider_mismatch', status: 'unavailable' },
      ],
    ] as const) {
      const { operations, storage } = yield* holding(present);
      const report = yield* verify(storage, row);
      expect(report).toMatchObject({ pin: 'unchecked', ...expected });
      expect((yield* operations).filter((operation) => operation !== 'stat' && operation !== 'holds')).toEqual([]);
    }
  }),
);

it.effect('never answers erased while an earlier version or unfinished upload is left behind the key', () =>
  Effect.gen(function* residue() {
    const { storage } = yield* holding({ marker: true });
    // What a versioned bucket answers: a stat finds no current object, and something is still held under the key.
    const versioned = { ...storage.service, holds: () => Effect.succeed(true) };
    for (const [row, reason] of [
      [disposedRow(), undefined],
      [rowOf(), 'disposal_not_recorded'],
    ] as const) {
      const report = yield* verifyRestoredMediaAsset(row).pipe(Effect.provideService(ObjectStorage, versioned));
      expect(report).toMatchObject({ reason, status: 'erased_content_present' });
    }
  }),
);

it.effect('never answers verified or erased while the provider cannot say what is there', () =>
  Effect.gen(function* outage() {
    for (const [row, operation] of [
      [rowOf(), 'stat'],
      [disposedRow(), 'holds'],
    ] as const) {
      const { storage } = yield* holding({ content: true });
      const faulty = yield* withObjectStorageFaults([
        {
          failure: new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'injected outage' }),
          operation,
        },
      ]).pipe(Effect.provideService(ObjectStorage, storage.service));
      const report = yield* verifyRestoredMediaAsset(row).pipe(Effect.provideService(ObjectStorage, faulty));
      expect(report).toMatchObject({ reason: 'provider_failure', status: 'unavailable' });
    }
  }),
);

it.effect('never answers erased for a recorded disposal whose marker the provider cannot read', () =>
  Effect.gen(function* unreadMarker() {
    const { storage } = yield* holding({ marker: true });
    const faulty = yield* withObjectStorageFaults([
      {
        failure: new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'injected outage' }),
        operation: 'stat',
      },
    ]).pipe(Effect.provideService(ObjectStorage, storage.service));
    const report = yield* verifyRestoredMediaAsset(disposedRow()).pipe(Effect.provideService(ObjectStorage, faulty));
    expect(report).toMatchObject({ reason: 'provider_failure', status: 'unavailable' });
  }),
);

it.effect('counts an erased asset as accounted for, and content that came back or a lost record as not', () =>
  Effect.gen(function* disposedSummary() {
    for (const [present, row, everyAssetAccountedFor] of [
      [{ marker: true }, disposedRow(), true],
      [{}, disposedRow(), false],
      [{ content: true, marker: true }, disposedRow(), false],
      [{ marker: true }, rowOf(), false],
    ] as const) {
      const { storage } = yield* holding(present);
      const { summary } = yield* verifyRestoredMediaAssets([row]).pipe(
        Effect.provideService(ObjectStorage, storage.service),
      );
      expect(summary).toMatchObject({ everyAssetAccountedFor, total: 1 });
    }
  }),
);

it.effect('summarises a whole tenant and says everyAssetAccountedFor only when every row is', () =>
  Effect.gen(function* summary() {
    const storage = yield* stored(content);
    const good = yield* verifyRestoredMediaAssets([rowOf(), rowOf()]).pipe(
      Effect.provideService(ObjectStorage, storage.service),
    );
    expect(good.summary).toEqual({
      counts: {
        disposal_without_marker: 0,
        erased: 0,
        erased_content_present: 0,
        integrity_failed: 0,
        marker_without_disposal: 0,
        missing_object: 0,
        not_verifiable: 0,
        unavailable: 0,
        verified: 2,
      },
      everyAssetAccountedFor: true,
      total: 2,
    });
    const mixed = yield* verifyRestoredMediaAssets([rowOf(), rowOf({ contentSha256: 'a'.repeat(64) })]).pipe(
      Effect.provideService(ObjectStorage, storage.service),
    );
    expect(mixed.summary.everyAssetAccountedFor).toBe(false);
    expect(mixed.summary.counts.integrity_failed).toBe(1);
    expect(Schema.is(Schema.Array(Schema.Unknown))(mixed.reports)).toBe(true);
  }),
);

it.effect(
  'verifies a manifest thumbnail, refuses missing, changed or unexplained bytes, and never reads disposed content',
  () =>
    Effect.gen(function* thumbnailRestore() {
      const storage = yield* stored(content);
      const documents = yield* makeInMemoryObjectStorage({ providerId: 'documents' });
      const verifyImage = (images: InMemoryObjectStorage, row = rowOf()) =>
        verify(documents, { ...row, imageStagePending: false, storageProvider: 'r2-image:0123456789abcdef' }).pipe(
          Effect.provideService(ImageObjectStorage, { ...images.service, providerId: 'r2-image:0123456789abcdef' }),
        );
      const bytes = new TextEncoder().encode('smaller');
      const thumbnail = {
        byteSize: BigInt(bytes.length),
        contentSha256: digestOf(bytes),
        storageKey: deriveMediaRenditionKey({ mediaAssetId: assetId, rendition: 'thumbnail', tenantId }),
        storageProvider: 'r2-image:0123456789abcdef',
      };
      expect((yield* verifyImage(storage, rowOf({ thumbnail }))).status).toBe('missing_object');
      yield* storage.service.put({ body: Stream.make(bytes), contentType: 'image/jpeg', key: thumbnail.storageKey });
      expect((yield* verifyImage(storage)).status).toBe('not_verifiable');
      expect((yield* verifyImage(storage, rowOf({ thumbnail }))).status).toBe('verified');
      expect(
        (yield* verifyImage(storage, rowOf({ thumbnail: { ...thumbnail, contentSha256: digestOf(content) } }))).status,
      ).toBe('integrity_failed');
      expect((yield* verifyImage(storage, rowOf({ thumbnail: { ...thumbnail, storageKey: key } }))).status).toBe(
        'not_verifiable',
      );
      const { storage: disposed } = yield* holding({ marker: true });
      yield* disposed.service.put({ body: Stream.make(bytes), contentType: 'image/jpeg', key: thumbnail.storageKey });
      expect((yield* verifyImage(disposed, disposedRow())).status).toBe('erased_content_present');
      expect(yield* callsAfterSetup(disposed)).not.toContain('get');
      expect((yield* verify(documents, rowOf({ storageProvider: thumbnail.storageProvider, thumbnail }))).status).toBe(
        'unavailable',
      );
      expect(yield* documents.calls).toEqual([]);
    }),
);

it.effect('pending or omitted image writer evidence blocks both verification and erasure before any probes', () =>
  Effect.gen(function* unsettledRestore() {
    const { storage } = yield* holding({ marker: true });
    const docs = yield* makeInMemoryObjectStorage({ providerId: 'docs' });
    const providerId = 'r2-image:0123456789abcdef';
    const image = { ...disposedRow(), storageProvider: providerId };
    const check = (row: RestoredMediaAssetRow) =>
      verifyRestoredMediaAssets([row]).pipe(
        Effect.provideService(ObjectStorage, docs.service),
        Effect.provideService(ImageObjectStorage, { ...storage.service, providerId }),
      );
    const live = rowOf({ storageProvider: providerId });
    for (const row of [
      image,
      { ...image, imageStagePending: true },
      live,
      { ...live, imageStagePending: true },
      rowOf({ imageStagePending: true, storageProvider: 'database' }),
    ]) {
      const { reports, summary } = yield* check(row);
      expect(reports).toMatchObject([{ reason: 'image_stage_unresolved', status: 'unavailable' }]);
      expect(summary.everyAssetAccountedFor).toBe(false);
    }
    expect(yield* callsAfterSetup(storage)).toEqual([]);
    expect((yield* check({ ...image, imageStagePending: false })).reports).toMatchObject([{ status: 'erased' }]);
    expect(yield* callsAfterSetup(storage)).not.toContain('get');
    expect(yield* docs.calls).toEqual([]);
  }),
);
