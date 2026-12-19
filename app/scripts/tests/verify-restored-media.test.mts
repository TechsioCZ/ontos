import { sha256 } from '@noble/hashes/sha2.js';
import { Effect, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { ObjectStorage } from '../../packages/core-runtime/src/media/object-storage.ts';
import { deriveMediaStorageKey } from '../../packages/core-runtime/src/media/storage-key.ts';
import { makeInMemoryObjectStorage } from '../../packages/core-runtime/src/testing/media-object-storage.ts';
import { RestoredMediaManifestError, verifyRestoredMedia } from '../verify-restored-media.mts';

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
