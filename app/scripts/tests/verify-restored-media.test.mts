import { sha256 } from '@noble/hashes/sha2.js';
import { Effect, Schema, Stream, Struct } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { ImageObjectStorage, ObjectStorage } from '../../packages/core-runtime/src/media/object-storage.ts';
import { deriveMediaRenditionKey, deriveMediaStorageKey } from '../../packages/core-runtime/src/media/storage-key.ts';
import { makeInMemoryObjectStorage } from '../../packages/core-runtime/src/testing/media-object-storage.ts';
import { RestoredMediaManifestError, parseManifest, verifyRestoredMedia } from '../verify-restored-media.mts';

/*
 * The operator script of the restore verification pass (#1792): its manifest (JSON Lines exported from the restored
 * database) and its report. The object store is the in-memory port double (never storage proof); the same pass through
 * the real S3 adapter is `core-media-restore-verification-s3`.
 */

const tenantId = '00000000-0000-4000-8000-000000000001';
const bytes = new TextEncoder().encode('a restored file');
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const manifestRow = (mediaAssetId: string) => ({
  byteSize: String(bytes.byteLength),
  contentDisposalRequestedAt: null,
  contentSha256: Hex.encode(sha256(bytes)),
  mediaAssetId,
  processingStatus: 'ready',
  // The shape `to_json(timestamptz)` gives in the runbook's query.
  sealedAt: '2026-11-20T10:00:00+00:00',
  storageKey: deriveMediaStorageKey({ mediaAssetId, tenantId }),
  storageObjectVersionRef: null,
  storageProvider: 'in-memory-test-double',
  tenantId,
});

const manifestOf = (lines: readonly unknown[]) => lines.map((line) => jsonText(line)).join('\n');

it.effect('reports each manifest row and says everything is accounted for only when it is', () =>
  Effect.gen(function* report() {
    const storage = yield* makeInMemoryObjectStorage();
    const present = '00000000-0000-4000-8000-0000000000a1';
    const absent = '00000000-0000-4000-8000-0000000000a2';
    yield* storage.service.put({
      body: Stream.make(bytes),
      contentType: 'application/octet-stream',
      key: deriveMediaStorageKey({ mediaAssetId: present, tenantId }),
    });
    const { reports, summary } = yield* verifyRestoredMedia(
      manifestOf([manifestRow(present), manifestRow(absent)]),
    ).pipe(Effect.provideService(ObjectStorage, storage.service));
    expect(reports.map(({ status }) => status)).toEqual(['verified', 'missing_object']);
    expect(summary).toMatchObject({ everyAssetAccountedFor: false, total: 2 });
    // The report names no storage key.
    expect(jsonText(reports)).not.toContain('core-media/v1/');
  }),
);

it.effect('does not account for a recorded disposal whose marker the store no longer holds', () =>
  Effect.gen(function* missingMarker() {
    const storage = yield* makeInMemoryObjectStorage();
    const disposed = '00000000-0000-4000-8000-0000000000a3';
    const { reports, summary } = yield* verifyRestoredMedia(
      manifestOf([{ ...manifestRow(disposed), contentDisposalRequestedAt: '2026-11-21T10:00:00+00:00' }]),
    ).pipe(Effect.provideService(ObjectStorage, storage.service));
    expect(reports.map(({ status }) => status)).toEqual(['disposal_without_marker']);
    expect(summary).toMatchObject({ counts: { disposal_without_marker: 1 }, everyAssetAccountedFor: false, total: 1 });
  }),
);

it.effect('says nothing is verified for an empty manifest', () =>
  Effect.gen(function* empty() {
    const storage = yield* makeInMemoryObjectStorage();
    const { summary } = yield* verifyRestoredMedia('\n').pipe(Effect.provideService(ObjectStorage, storage.service));
    expect(summary).toMatchObject({ everyAssetAccountedFor: false, total: 0 });
  }),
);

it.effect('refuses a manifest line that is not a row, before any object is read', () =>
  Effect.gen(function* invalid() {
    const storage = yield* makeInMemoryObjectStorage();
    const text = manifestOf([manifestRow('00000000-0000-4000-8000-0000000000a1'), { extra: 1 }]);
    const failure = yield* verifyRestoredMedia(text).pipe(
      Effect.provideService(ObjectStorage, storage.service),
      Effect.flip,
    );
    expect(failure).toBeInstanceOf(RestoredMediaManifestError);
    expect(failure.reason).toContain('line 2');
    expect(yield* storage.calls).toEqual([]);
  }),
);

const imageId = '00000000-0000-4000-8000-0000000000a4';
const secondId = '00000000-0000-4000-8000-0000000000a5';
const providerId = 'r2-image:0123456789abcdef';
const thumbnailBytes = new TextEncoder().encode('small');
const parent = { ...manifestRow(imageId), imageStagePending: false, storageProvider: providerId };
const full = {
  byteSize: parent.byteSize,
  contentSha256: parent.contentSha256,
  hasBytes: false,
  mediaAssetId: imageId,
  storageKey: parent.storageKey,
  storageProvider: providerId,
  tenantId,
};
const image = { ...parent, full };
const thumbnail = {
  byteSize: String(thumbnailBytes.byteLength),
  contentSha256: Hex.encode(sha256(thumbnailBytes)),
  storageKey: deriveMediaRenditionKey({ mediaAssetId: imageId, rendition: 'thumbnail', tenantId }),
  storageProvider: providerId,
};

it.effect('decodes both decimal byte counts exactly and keeps a missing thumbnail absent', () =>
  Effect.gen(function* decodeVariants() {
    const [pair, single] = yield* parseManifest(manifestOf([{ ...image, thumbnail }, manifestRow(secondId)]));
    expect(pair?.byteSize).toBe(BigInt(bytes.byteLength));
    expect(pair?.thumbnail).toEqual({ ...thumbnail, byteSize: BigInt(thumbnailBytes.byteLength) });
    expect(single).not.toHaveProperty('thumbnail');
  }),
);

it.effect('refuses partial, extra or mispaired thumbnail facts before any object I/O on either store', () =>
  Effect.gen(function* invalidVariants() {
    const documents = yield* makeInMemoryObjectStorage();
    const images = yield* makeInMemoryObjectStorage({ providerId });
    const foreign = deriveMediaRenditionKey({ mediaAssetId: imageId, rendition: 'thumbnail', tenantId: secondId });
    const other = deriveMediaRenditionKey({ mediaAssetId: secondId, rendition: 'thumbnail', tenantId });
    for (const invalid of [
      null,
      { storageKey: thumbnail.storageKey },
      { ...thumbnail, extra: true },
      { ...thumbnail, byteSize: 5 },
      { ...thumbnail, byteSize: '0' },
      { ...thumbnail, contentSha256: 'not-a-digest' },
      { ...thumbnail, storageKey: foreign },
      { ...thumbnail, storageKey: other },
      { ...thumbnail, storageKey: image.storageKey },
      { ...thumbnail, storageProvider: documents.service.providerId },
    ]) {
      const text = manifestOf([manifestRow(secondId), { ...image, thumbnail: invalid }]);
      const failure = yield* verifyRestoredMedia(text).pipe(
        Effect.provideService(ObjectStorage, documents.service),
        Effect.provideService(ImageObjectStorage, images.service),
        Effect.flip,
      );
      expect(failure.reason).toContain('line 2');
    }
    expect(yield* documents.calls).toEqual([]);
    expect(yield* images.calls).toEqual([]);
  }),
);

it.effect('a declared thumbnail must verify on the image store; a missing image binding never probes documents', () =>
  Effect.gen(function* verifyVariants() {
    const documents = yield* makeInMemoryObjectStorage();
    const images = yield* makeInMemoryObjectStorage({ providerId });
    const text = manifestOf([{ ...image, thumbnail }]);
    const verify = verifyRestoredMedia(text).pipe(Effect.provideService(ObjectStorage, documents.service));
    expect((yield* verify).summary.everyAssetAccountedFor).toBe(false);
    yield* images.service.put({ body: Stream.make(bytes), contentType: 'image/jpeg', key: image.storageKey });
    const fullOnly = verifyRestoredMedia(manifestOf([image])).pipe(
      Effect.provideService(ObjectStorage, documents.service),
      Effect.provideService(ImageObjectStorage, images.service),
    );
    expect((yield* fullOnly).summary.everyAssetAccountedFor).toBe(true);
    const bound = verify.pipe(Effect.provideService(ImageObjectStorage, images.service));
    expect((yield* bound).summary.everyAssetAccountedFor).toBe(false);
    yield* images.service.put({
      body: Stream.make(thumbnailBytes),
      contentType: 'image/jpeg',
      key: thumbnail.storageKey,
    });
    expect((yield* fullOnly).summary.everyAssetAccountedFor).toBe(false);
    const complete = yield* bound;
    expect(complete.summary).toMatchObject({ everyAssetAccountedFor: true, total: 1 });
    expect(jsonText(complete)).not.toContain('core-media/v1/');
    expect(yield* documents.calls).toEqual([]);
  }),
);

it.effect('a missing, mixed, duplicate or torn full SQL row stops the whole pass before any object I/O', () =>
  Effect.gen(function* tornFull() {
    const documents = yield* makeInMemoryObjectStorage();
    const images = yield* makeInMemoryObjectStorage({ providerId });
    const wrongKey = deriveMediaStorageKey({ mediaAssetId: secondId, tenantId });
    const invalid = [
      parent,
      { ...parent, thumbnail },
      { ...image, contentSha256: null },
      { ...image, storageProvider: 'database' },
      { ...image, storageProvider: 's3:0123456789abcdef' },
      { ...image, full: { ...full, storageKey: wrongKey }, storageKey: wrongKey },
      ...[
        null,
        [full, full],
        { ...full, hasBytes: true },
        { ...full, storageKey: null, storageProvider: null },
        { ...full, tenantId: secondId },
        { ...full, mediaAssetId: secondId },
        { ...full, storageProvider: 'r2-image:aaaaaaaaaaaaaaaa' },
        { ...full, storageKey: wrongKey },
        { ...full, byteSize: '1' },
        { ...full, contentSha256: 'a'.repeat(64) },
      ].map((value) => ({ ...image, full: value, thumbnail })),
    ];
    for (const rows of [
      [image, image],
      [image, { ...image, thumbnail }],
      ...invalid.map((row) => [manifestRow(secondId), row]),
    ]) {
      const failure = yield* verifyRestoredMedia(manifestOf(rows)).pipe(
        Effect.provideService(ObjectStorage, documents.service),
        Effect.provideService(ImageObjectStorage, images.service),
        Effect.flip,
      );
      expect(failure.reason).toContain('line 2');
    }
    expect(yield* documents.calls).toEqual([]);
    expect(yield* images.calls).toEqual([]);
  }),
);

it.effect('full-only and paired R2 manifests never probe another bucket or same-suffix document storage', () =>
  Effect.gen(function* wrongBucket() {
    const documents = yield* makeInMemoryObjectStorage({ providerId: 's3:0123456789abcdef' });
    const images = yield* makeInMemoryObjectStorage({ providerId: 'r2-image:aaaaaaaaaaaaaaaa' });
    for (const row of [image, { ...image, thumbnail }]) {
      const result = yield* verifyRestoredMedia(manifestOf([row])).pipe(
        Effect.provideService(ObjectStorage, documents.service),
        Effect.provideService(ImageObjectStorage, images.service),
      );
      expect(result.summary.everyAssetAccountedFor).toBe(false);
      expect(result.reports[0]?.status).toBe('unavailable');
    }
    expect(yield* documents.calls).toEqual([]);
    expect(yield* images.calls).toEqual([]);
  }),
);

it.effect('an unresolved image PUT or missing R2 stage evidence stops restore before either provider is called', () =>
  Effect.gen(function* unresolvedStage() {
    const documents = yield* makeInMemoryObjectStorage();
    const images = yield* makeInMemoryObjectStorage({ providerId });
    const disposed = { ...image, contentDisposalRequestedAt: '2026-11-21T10:00:00+00:00' };
    for (const row of [
      Struct.omit(disposed, ['imageStagePending']),
      { ...disposed, imageStagePending: true },
      { ...image, imageStagePending: true },
      { ...manifestRow(imageId), imageStagePending: true, storageProvider: 'database' },
    ]) {
      const failure = yield* verifyRestoredMedia(manifestOf([manifestRow(secondId), row])).pipe(
        Effect.provideService(ObjectStorage, documents.service),
        Effect.provideService(ImageObjectStorage, images.service),
        Effect.flip,
      );
      expect(failure.reason).toContain('line 2');
    }
    expect(yield* documents.calls).toEqual([]);
    expect(yield* images.calls).toEqual([]);
  }),
);
