import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Console, Data, DateTime, Effect, FileSystem, Layer, Logger, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { isImageProvider } from '../packages/core-runtime/src/media/asset-storage.ts';
import { MediaAssetIdSchema, MediaTenantIdSchema } from '../packages/core-runtime/src/media/identity.ts';
import { MEDIA_IMAGE_LIMITS } from '../packages/core-runtime/src/media/media-image-contract.ts';
import {
  MediaContentSha256Schema,
  MediaProcessingStatusSchema,
} from '../packages/core-runtime/src/media/public-contract.ts';
import { r2ImageLifecycleLayer } from '../packages/core-runtime/src/media/r2-image-storage.ts';
import { verifyRestoredMediaAssets } from '../packages/core-runtime/src/media/restore-verification.ts';
import type { RestoredMediaAssetRow } from '../packages/core-runtime/src/media/restore-verification.ts';
import { s3ObjectStorageLayer } from '../packages/core-runtime/src/media/s3-object-storage.ts';
import {
  MediaStorageKeySchema,
  deriveMediaRenditionKey,
  deriveMediaStorageKey,
} from '../packages/core-runtime/src/media/storage-key.ts';

/*
 * The read-only verification pass of a restore (#1792; the runbook is "Restore protection and reconciliation" in
 * docs/architecture/CORE_MEDIA.md). It reads a manifest of Media Asset rows exported from the restored database (JSON
 * Lines on standard input, one row per line; the runbook gives the read-only query), stats each object and reads it once
 * to compare its size and SHA-256 with the sealed identity, and prints a JSON report. It uses the object store credentials
 * of CORE_MEDIA_S3_* (documents) and CORE_MEDIA_IMAGE_S3_* (images). Only stat, get and holds: it writes nothing, records no
 * integrity failure and lifts no restore hold. A disposed asset is only looked for (its object and its disposal marker):
 * content that came back or a missing marker is reported, and running the disposal again is the disposal route's job.
 *
 * Usage: node scripts/verify-restored-media.mts < manifest.jsonl
 * Exit code 1 unless there was a row and every row is `verified` or `erased` (disposed, nothing left under its key and
 * its marker there).
 */

const ByteSizeSchema = Schema.String.check(Schema.isPattern(/^\d{1,19}$/u));
// Only R2 images have a second SQL record for the same object. The object cannot prove that row survived.
const FullSchema = Schema.Struct({
  byteSize: ByteSizeSchema.check(
    Schema.makeFilter((value) => Number(value) > 0 && Number(value) <= MEDIA_IMAGE_LIMITS.fullMaxBytes),
  ),
  contentSha256: MediaContentSha256Schema,
  hasBytes: Schema.Literal(false),
  mediaAssetId: MediaAssetIdSchema,
  storageKey: MediaStorageKeySchema,
  storageProvider: Schema.String,
  tenantId: MediaTenantIdSchema,
});
const ThumbnailSchema = Schema.Struct({
  byteSize: ByteSizeSchema.check(
    Schema.makeFilter((value) => Number(value) > 0 && Number(value) <= MEDIA_IMAGE_LIMITS.thumbnailMaxBytes),
  ),
  contentSha256: MediaContentSha256Schema,
  storageKey: MediaStorageKeySchema,
  storageProvider: Schema.String.check(Schema.isPattern(/^\S+$/u)),
});

const ManifestRowSchema = Schema.Struct({
  byteSize: ByteSizeSchema,
  contentDisposalRequestedAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  contentSha256: Schema.OptionFromNullOr(Schema.String),
  full: Schema.optionalKey(FullSchema),
  imageStagePending: Schema.optionalKey(Schema.Literal(false)),
  mediaAssetId: MediaAssetIdSchema,
  processingStatus: MediaProcessingStatusSchema,
  sealedAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  storageKey: MediaStorageKeySchema,
  storageObjectVersionRef: Schema.OptionFromNullOr(Schema.String),
  storageProvider: Schema.String,
  tenantId: MediaTenantIdSchema,
  thumbnail: Schema.optionalKey(ThumbnailSchema),
}).check(
  Schema.makeFilter((row) => {
    const { full, thumbnail } = row;
    if (!isImageProvider(row.storageProvider)) {
      return !row.storageProvider.startsWith('r2-image:') && full === undefined && thumbnail === undefined;
    }
    return (
      row.imageStagePending === false &&
      full !== undefined &&
      full.tenantId === row.tenantId &&
      full.mediaAssetId === row.mediaAssetId &&
      full.storageProvider === row.storageProvider &&
      full.storageKey === row.storageKey &&
      row.storageKey === deriveMediaStorageKey(row) &&
      full.byteSize === row.byteSize &&
      Option.contains(row.contentSha256, full.contentSha256) &&
      (thumbnail === undefined ||
        (thumbnail.storageProvider === row.storageProvider &&
          thumbnail.storageKey === deriveMediaRenditionKey({ ...row, rendition: 'thumbnail' })))
    );
  }),
);
const ManifestLineSchema = Schema.fromJsonString(ManifestRowSchema);
const ReportTextSchema = Schema.fromJsonString(Schema.Unknown);

export class RestoredMediaManifestError extends Data.TaggedError('RestoredMediaManifestError')<{
  readonly reason: string;
}> {}

const rowOf = (manifest: typeof ManifestRowSchema.Type): RestoredMediaAssetRow => {
  const asset = {
    byteSize: BigInt(manifest.byteSize),
    contentDisposalRequestedAt: manifest.contentDisposalRequestedAt.pipe(
      Option.map((requested) => DateTime.toDateUtc(requested)),
      Option.getOrNull,
    ),
    contentSha256: Option.getOrNull(manifest.contentSha256),
    mediaAssetId: manifest.mediaAssetId,
    processingStatus: manifest.processingStatus,
    sealedAt: manifest.sealedAt.pipe(
      Option.map((sealed) => DateTime.toDateUtc(sealed)),
      Option.getOrNull,
    ),
    storageKey: manifest.storageKey,
    storageObjectVersionRef: Option.getOrNull(manifest.storageObjectVersionRef),
    storageProvider: manifest.storageProvider,
    tenantId: manifest.tenantId,
  };
  const row = manifest.imageStagePending === false ? { ...asset, imageStagePending: false as const } : asset;
  const { thumbnail } = manifest;
  return thumbnail === undefined ? row : { ...row, thumbnail: { ...thumbnail, byteSize: BigInt(thumbnail.byteSize) } };
};

/** The manifest rows of a text of JSON Lines. A line that is not a row refuses the whole manifest before any object is read. */
export const parseManifest = Effect.fn('RestoredMedia.parse')(function* parseManifest(text: string) {
  const rows = yield* Effect.forEach(
    text.split('\n').filter((line) => line.trim().length > 0),
    (line, index) =>
      Schema.decodeUnknownEffect(ManifestLineSchema, { onExcessProperty: 'error' })(line).pipe(
        Effect.map(rowOf),
        Effect.mapError(
          () => new RestoredMediaManifestError({ reason: `Manifest line ${index + 1} is not a valid row` }),
        ),
      ),
  );
  // Duplicate joined rows are corruption, not two independent objects. Check before starting any I/O.
  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const key = `${row.tenantId}:${row.mediaAssetId}`.toLowerCase();
    if (seen.has(key)) {
      return yield* new RestoredMediaManifestError({ reason: `Manifest line ${index + 1} repeats an asset` });
    }
    seen.add(key);
  }
  return rows;
});

/** Verifies every row of the manifest against the object store port and returns the report. */
export const verifyRestoredMedia = Effect.fn('RestoredMedia.verify')(function* verifyRestoredMedia(text: string) {
  return yield* verifyRestoredMediaAssets(yield* parseManifest(text));
});

const readStandardInput = Effect.gen(function* readInput() {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString('/dev/stdin');
});

const verifyStandardInput = Effect.gen(function* verifyInput() {
  const report = yield* verifyRestoredMedia(yield* readStandardInput);
  yield* Console.log(yield* Schema.encodeEffect(ReportTextSchema)(report));
  return report.summary.everyAssetAccountedFor;
});

const runVerification = Effect.matchEffect(verifyStandardInput, {
  onFailure: (error) => Console.error('The restore verification did not run:', error).pipe(Effect.as(false)),
  onSuccess: (everyAssetAccountedFor) => Effect.succeed(everyAssetAccountedFor),
});

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const verified = await Effect.runPromise(
    runVerification.pipe(
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          r2ImageLifecycleLayer.pipe(Layer.provideMerge(s3ObjectStorageLayer), Layer.provide(FetchHttpClient.layer)),
        ).pipe(
          // Include layer startup warnings: standard output is reserved for the JSON report.
          Layer.provideMerge(Layer.succeed(Logger.LogToStderr, true)),
        ),
      ),
    ),
  );
  if (!verified) {
    process.exitCode = 1;
  }
}
