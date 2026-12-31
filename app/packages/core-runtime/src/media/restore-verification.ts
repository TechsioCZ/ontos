import { Effect, Match, Option, Schema } from 'effect';

import { assetStorage } from './asset-storage.ts';
import { MediaAssetIdSchema, MediaTenantIdSchema } from './identity.ts';
import { ObjectStorage } from './object-storage.ts';
import { mediaRecoveryRef } from './recovery-log.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaRenditionKey, deriveMediaStorageKey } from './storage-key.ts';
import type { MediaStorageKey } from './storage-key.ts';
import { statMediaAssetForRestore, verifyReadyMediaAsset } from './verified-read.ts';
import type { MediaVerifiableAsset } from './verified-read.ts';

/*
 * The read-only verification pass of a restore (#1792, #1557): for each Media Asset row of a restored tenant it asks the
 * object store for the object's stat (size and the technical pin recorded at confirm) and reads the whole object once
 * to compare its size and SHA-256 with the sealed identity. It then REPORTS. It is not a lifecycle step:
 * - it deletes nothing, writes nothing and never re-pins a row (of the object store port it calls only `stat`, `get`
 *   and `holds`, and it holds no database at all);
 * - it never hands a finding to the integrity Action: a restored object that differs is `integrity_failed` in the
 *   report and the row stays as it is, so a restore can never silently turn a healthy tenant's assets into `failed`;
 * - it never lifts a restore hold: the hold is lifted by an operator, with the reference of the reconciliation that
 *   judged this report together with the post-backup Privacy facts, which this pass does not know.
 *
 * A changed pin (`pin: 'changed'`) beside verified bytes is the expected result of a copy or a restore (the provider
 * derives another ETag): it is neither corruption nor a licence to re-confirm or delete. Nothing is claimed about a
 * backup copy or a retention period: `docs/architecture/CORE_MEDIA.md` states those rules (#1557, #1558).
 *
 * A disposed asset (ADR-0042) is judged by what is there, not by its sealed identity: the row's gate fact and the
 * marker object are the two records of a disposal, and a restore of one store can lose either. Content that came back
 * or a missing marker is reported, never repaired here: the operator runs the disposal route again. A restore that took
 * BOTH the database and the object store back to before a disposal leaves neither record, and nothing here can detect
 * it.
 */

/** The row facts the pass needs, beside the identity of the row it was read from. */
export interface RestoredMediaAssetRow extends MediaVerifiableAsset {
  /** Explicitly false for an image with no outstanding PUT, never inferred from an empty bucket. */
  readonly imageStagePending?: boolean;
  readonly mediaAssetId: string;
  readonly tenantId: string;
  /** Sealed rendition facts, not a second disposal identity. */
  readonly thumbnail?: {
    readonly byteSize: bigint;
    readonly contentSha256: string;
    readonly storageKey: string;
    readonly storageProvider: string;
  };
}

const RestoredMediaStatusSchema = Schema.Literals([
  /** The whole object was read: its size and SHA-256 are the sealed identity. */
  'verified',
  /** The whole object was read and its size or SHA-256 differs from the sealed identity. */
  'integrity_failed',
  /** The provider holds nothing under the key. */
  'missing_object',
  /** The provider could not answer, or is not the one the row names; nothing was proven. */
  'unavailable',
  /** The row cannot be verified: not a sealed `ready` identity, or a key that is not the derived one. */
  'not_verifiable',
  /**
   * The row records a disposal, the provider holds nothing under the key, earlier versions and uploads included, and
   * the marker is there.
   */
  'erased',
  /**
   * The row records a disposal and nothing is under the key, but the marker is not there: a database rolled back to
   * before the disposal would show the asset again and nothing would say otherwise.
   */
  'disposal_without_marker',
  /** Disposed of, by the row or the marker, and something is under the key: content came back or stayed. */
  'erased_content_present',
  /** The marker says the content was disposed of and the row does not: the database lost the disposal. */
  'marker_without_disposal',
]);
type RestoredMediaStatus = typeof RestoredMediaStatusSchema.Type;

/** Whether the pin recorded at confirm is still the provider's. Only ever evidence, never a verdict. */
const RestoredMediaPinSchema = Schema.Literals(['changed', 'matches', 'not_recorded', 'unchecked']);
type RestoredMediaPin = typeof RestoredMediaPinSchema.Type;

export interface RestoredMediaReport {
  /** Missing provider evidence is not evidence that the object is unencrypted. */
  readonly atRestEncryption?: 'provider_advertised' | 'unverified';
  readonly mediaAssetId: string;
  readonly pin: RestoredMediaPin;
  /**
   * The closed reason of an `unavailable` or `not_verifiable` status, and `disposal_not_recorded` for content that is
   * present while only the marker knows of the disposal.
   */
  readonly reason: string | undefined;
  /** The redacted reference of the object (never the key), the same one the recovery log carries. */
  readonly ref: string;
  readonly status: RestoredMediaStatus;
  readonly tenantId: string;
}

const isUuidPair = Schema.is(Schema.Struct({ mediaAssetId: MediaAssetIdSchema, tenantId: MediaTenantIdSchema }));

const reportOf = (
  row: RestoredMediaAssetRow,
  status: RestoredMediaStatus,
  pin: RestoredMediaPin,
  reason?: string,
): RestoredMediaReport => ({
  mediaAssetId: row.mediaAssetId,
  pin,
  reason,
  ref: mediaRecoveryRef(row.storageKey),
  status,
  tenantId: row.tenantId,
});

/** The pin as the stat found it: only a recorded pin can match or differ. */
const pinOf = (
  row: RestoredMediaAssetRow,
  stat: Effect.Success<ReturnType<typeof statMediaAssetForRestore>>,
): RestoredMediaPin => {
  if (stat.outcome === 'inconsistent_metadata' && stat.reason === 'object_replaced') {
    return 'changed';
  }
  if (stat.outcome !== 'present') {
    return 'unchecked';
  }
  return row.storageObjectVersionRef === null ? 'not_recorded' : 'matches';
};

/** Whether the marker object is there; `unknown` when the provider cannot answer. */
const markerOf = (key: MediaStorageKey) =>
  ObjectStorage.pipe(
    Effect.flatMap((storage) => storage.stat(key)),
    Effect.as('present' as const),
    Effect.catchTag('ObjectStorageObjectMissing', () => Effect.succeed('absent' as const)),
    Effect.orElseSucceed(() => 'unknown' as const),
  );

/** Whether anything is left of the content, not only a current object; `unknown` when the provider cannot answer. */
const contentOf = (key: MediaStorageKey) =>
  ObjectStorage.pipe(
    Effect.flatMap((storage) => storage.holds(key)),
    Effect.map((held) => (held ? ('present' as const) : ('absent' as const))),
    Effect.orElseSucceed(() => 'unknown' as const),
  );

/**
 * The report of an asset whose content was disposed of, by its row or by its marker, or none for an asset neither
 * of them knows as disposed. It reads no byte.
 */
const disposalReportOf = Effect.fn('MediaRestoreVerification.disposal')(function* disposalReportOf(
  row: RestoredMediaAssetRow,
  image: boolean,
) {
  const found = (status: RestoredMediaStatus, reason?: string) =>
    Option.some(reportOf(row, status, 'unchecked', reason));
  const recorded = row.contentDisposalRequestedAt !== null;
  if (!recorded) {
    const marker = yield* markerOf(deriveMediaDisposalMarkerKey(row));
    if (marker === 'absent') {
      return Option.none<RestoredMediaReport>();
    }
    // A marker that cannot be ruled out: the row is not judged, so it can never read as verified.
    if (marker === 'unknown') {
      return found('unavailable', 'provider_failure');
    }
  }
  const [content, thumbnail] = yield* Effect.all(
    [
      contentOf(deriveMediaStorageKey(row)),
      image
        ? contentOf(deriveMediaRenditionKey({ ...row, rendition: 'thumbnail' }))
        : Effect.succeed('absent' as const),
    ],
    { concurrency: 1 },
  );
  if (content === 'present' || thumbnail === 'present') {
    return found('erased_content_present', recorded ? undefined : 'disposal_not_recorded');
  }
  if (content === 'unknown' || thumbnail === 'unknown') {
    return found('unavailable', 'provider_failure');
  }
  if (!recorded) {
    return found('marker_without_disposal');
  }
  // Nothing there says something only about the provider that holds the asset.
  const storage = yield* ObjectStorage;
  if (storage.providerId !== row.storageProvider) {
    return found('unavailable', 'provider_mismatch');
  }
  const marker = yield* markerOf(deriveMediaDisposalMarkerKey(row));
  if (marker === 'unknown') {
    return found('unavailable', 'provider_failure');
  }
  return found(marker === 'present' ? 'erased' : 'disposal_without_marker');
});

const verifyContent = Effect.fn('MediaRestoreVerification.content')(function* verifyContent(
  row: RestoredMediaAssetRow,
) {
  const stat = yield* statMediaAssetForRestore(row);
  const pin = pinOf(row, stat);
  if (
    stat.outcome === 'inconsistent_metadata' &&
    (stat.reason === 'not_ready' || stat.reason === 'not_sealed' || stat.reason === 'identity_invalid')
  ) {
    return reportOf(row, 'not_verifiable', pin, stat.reason);
  }
  // A size that differs (or a replaced pin) still gets the full read: only a complete read proves what the bytes are.
  const read = yield* verifyReadyMediaAsset(row);
  return Match.value(read).pipe(
    Match.discriminatorsExhaustive('outcome')({
      inconsistent_metadata: ({ reason }) => reportOf(row, 'not_verifiable', pin, reason),
      integrity_failed: () => reportOf(row, 'integrity_failed', pin),
      missing_object: () => reportOf(row, 'missing_object', pin),
      unavailable: ({ reason }) => reportOf(row, 'unavailable', pin, reason),
      verified: ({ advertisesAtRestEncryption }): RestoredMediaReport => ({
        ...reportOf(row, 'verified', pin),
        atRestEncryption: advertisesAtRestEncryption === true ? 'provider_advertised' : 'unverified',
      }),
    }),
  );
});

const verifyAtProvider = Effect.fn('MediaRestoreVerification.atProvider')(function* verifyAtProvider(
  row: RestoredMediaAssetRow,
  image: boolean,
  thumbnailKey: MediaStorageKey,
) {
  const disposal = yield* disposalReportOf(row, image);
  if (Option.isSome(disposal)) {
    return disposal.value;
  }
  const full = yield* verifyContent(row);
  if (!image || full.status !== 'verified') {
    return full;
  }
  if (row.thumbnail === undefined) {
    // Never account for an asset with an unmanifested second object, even if the full content verified.
    const thumbnail = yield* contentOf(thumbnailKey);
    if (thumbnail === 'unknown') {
      return reportOf(row, 'unavailable', full.pin, 'provider_failure');
    }
    return thumbnail === 'present' ? reportOf(row, 'not_verifiable', full.pin, 'thumbnail_not_in_manifest') : full;
  }
  const thumbnail = yield* verifyContent({ ...row, ...row.thumbnail, storageObjectVersionRef: null });
  if (thumbnail.status !== 'verified') {
    return thumbnail;
  }
  return thumbnail.atRestEncryption === 'provider_advertised'
    ? full
    : { ...full, atRestEncryption: 'unverified' as const };
});

/**
 * Verifies one restored row against the object store: a stat, then one full read. A disposed or marked asset is only
 * looked for, never read. It cannot fail: every outcome,
 * a provider failure included, is a report, and the report names no storage key, provider or digest.
 */
export const verifyRestoredMediaAsset = Effect.fn('MediaRestoreVerification.verify')(function* verifyRestoredMediaAsset(
  row: RestoredMediaAssetRow,
) {
  // The pass reads only the object the row's own identity derives: a manifest row naming another key reads nothing.
  if (!isUuidPair(row) || deriveMediaStorageKey(row) !== row.storageKey) {
    return reportOf(row, 'not_verifiable', 'unchecked', 'storage_key_not_derived');
  }
  const thumbnailKey = deriveMediaRenditionKey({ ...row, rendition: 'thumbnail' });
  if (
    row.thumbnail !== undefined &&
    (row.thumbnail.storageKey !== thumbnailKey || row.thumbnail.storageProvider !== row.storageProvider)
  ) {
    return reportOf(row, 'not_verifiable', 'unchecked', 'thumbnail_identity_invalid');
  }
  // Mirror the manifest gate for direct Core callers too, including a still-inline migration source.
  if (
    row.imageStagePending === true ||
    (row.storageProvider.startsWith('r2-image:') && row.imageStagePending !== false)
  ) {
    return reportOf(row, 'unavailable', 'unchecked', 'image_stage_unresolved');
  }
  const provider = yield* assetStorage(row.storageProvider);
  if (Option.isNone(provider) || (!provider.value.image && row.thumbnail !== undefined)) {
    return reportOf(row, 'unavailable', 'unchecked', 'provider_mismatch');
  }
  const { image, storage } = provider.value;
  return yield* verifyAtProvider(row, image, thumbnailKey).pipe(Effect.updateService(ObjectStorage, () => storage));
});

export interface RestoredMediaSummary {
  readonly counts: Readonly<Record<RestoredMediaStatus, number>>;
  /**
   * True only when there was at least one row and every row was verified or is `erased`.
   * It lifts nothing: reconciliation and the Privacy facts are the operator's.
   */
  readonly everyAssetAccountedFor: boolean;
  readonly total: number;
}

const summarize = (reports: readonly RestoredMediaReport[]): RestoredMediaSummary => {
  const counts = {
    disposal_without_marker: 0,
    erased: 0,
    erased_content_present: 0,
    integrity_failed: 0,
    marker_without_disposal: 0,
    missing_object: 0,
    not_verifiable: 0,
    unavailable: 0,
    verified: 0,
  };
  for (const report of reports) {
    counts[report.status] += 1;
  }
  return {
    counts,
    everyAssetAccountedFor: reports.length > 0 && counts.verified + counts.erased === reports.length,
    total: reports.length,
  };
};

/** Verifies the rows one at a time, in order: no concurrency number is invented for a shared provider. */
export const verifyRestoredMediaAssets = Effect.fn('MediaRestoreVerification.verifyAll')(
  function* verifyRestoredMediaAssets(rows: readonly RestoredMediaAssetRow[]) {
    const reports = yield* Effect.forEach(rows, verifyRestoredMediaAsset, { concurrency: 1 });
    return { reports, summary: summarize(reports) };
  },
);
