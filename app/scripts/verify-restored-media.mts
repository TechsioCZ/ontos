import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Console, Data, DateTime, Effect, FileSystem, Layer, Logger, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { MediaAssetIdSchema, MediaTenantIdSchema } from '../packages/core-runtime/src/media/identity.ts';
import { MediaProcessingStatusSchema } from '../packages/core-runtime/src/media/public-contract.ts';
import { verifyRestoredMediaAssets } from '../packages/core-runtime/src/media/restore-verification.ts';
import type { RestoredMediaAssetRow } from '../packages/core-runtime/src/media/restore-verification.ts';
import { s3ObjectStorageLayer } from '../packages/core-runtime/src/media/s3-object-storage.ts';
import { MediaStorageKeySchema } from '../packages/core-runtime/src/media/storage-key.ts';

/*
 * The read-only verification pass of a restore (#1792; the runbook is "Restore protection and reconciliation" in
 * docs/architecture/CORE_MEDIA.md). It reads a manifest of Media Asset rows exported from the restored database (JSON
 * Lines on standard input, one row per line; the runbook gives the read-only query), stats each object and reads it once
 * to compare its size and SHA-256 with the sealed identity, and prints a JSON report. It uses the object store credentials
 * of CORE_MEDIA_S3_*, and only the port's stat, get and holds: it deletes nothing, writes nothing, re-pins nothing, records no
 * integrity failure and lifts no restore hold. A disposed asset is only looked for (its object and its disposal marker):
 * content that came back or a missing marker is reported, and running the disposal again is the disposal route's job.
 *
 * Usage: pnpm media:verify-restored < manifest.jsonl
 * Exit code 1 unless there was a row and every row is `verified` or `erased` (disposed, nothing left under its key and
 * its marker there).
 */

const ManifestRowSchema = Schema.Struct({
  byteSize: Schema.String.check(Schema.isPattern(/^\d{1,19}$/u)),
  contentDisposalRequestedAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  contentSha256: Schema.OptionFromNullOr(Schema.String),
  mediaAssetId: MediaAssetIdSchema,
  processingStatus: MediaProcessingStatusSchema,
  sealedAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  storageKey: MediaStorageKeySchema,
  storageObjectVersionRef: Schema.OptionFromNullOr(Schema.String),
  storageProvider: Schema.String,
  tenantId: MediaTenantIdSchema,
});
const ManifestLineSchema = Schema.fromJsonString(ManifestRowSchema);
const ReportTextSchema = Schema.fromJsonString(Schema.Unknown);

export class RestoredMediaManifestError extends Data.TaggedError('RestoredMediaManifestError')<{
  readonly reason: string;
}> {}

const rowOf = (manifest: typeof ManifestRowSchema.Type): RestoredMediaAssetRow => ({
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
});

/** The manifest rows of a text of JSON Lines. A line that is not a row refuses the whole manifest before any object is read. */
export const parseManifest = (text: string) =>
  Effect.forEach(
    text.split('\n').filter((line) => line.trim().length > 0),
    (line, index) =>
      Schema.decodeUnknownEffect(ManifestLineSchema, { onExcessProperty: 'error' })(line).pipe(
        Effect.map(rowOf),
        Effect.mapError(
          () => new RestoredMediaManifestError({ reason: `Manifest line ${index + 1} is not a valid row` }),
        ),
      ),
  );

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
        Layer.mergeAll(
          NodeServices.layer,
          // The report is the only thing on standard output; the recovery log lines go to standard error.
          Layer.succeed(Logger.LogToStderr, true),
          s3ObjectStorageLayer.pipe(Layer.provide(FetchHttpClient.layer)),
        ),
      ),
    ),
  );
  if (!verified) {
    process.exitCode = 1;
  }
}
