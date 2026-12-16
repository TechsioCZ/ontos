import { Effect, Match, Schema } from 'effect';

import { MediaAssetIdSchema, MediaTenantIdSchema } from './identity.ts';
import { mediaRecoveryRef } from './recovery-log.ts';
import { deriveMediaStorageKey } from './storage-key.ts';
import { statReadyMediaAsset, verifyReadyMediaAsset } from './verified-read.ts';
import type { MediaVerifiableAsset } from './verified-read.ts';

/*
 * The read-only verification pass of a restore (#1792, #1557): for each Media Asset row of a restored tenant it asks the
 * object store for the object's stat (size and the technical pin recorded at confirm) and reads the whole object once
 * to compare its size and SHA-256 with the sealed identity. It then REPORTS. It is not a lifecycle step:
 * - it deletes nothing, writes nothing and never re-pins a row (it holds the object store port, which has no delete,
 *   and no database at all);
 * - it never hands a finding to the integrity Action: a restored object that differs is `integrity_failed` in the
 *   report and the row stays as it is, so a restore can never silently turn a healthy tenant's assets into `failed`;
 * - it never lifts a restore hold: the hold is lifted by an operator, with the reference of the reconciliation that
 *   judged this report together with the post-backup Privacy facts, which this pass does not know.
 *
 * A changed pin (`pin: 'changed'`) beside verified bytes is the expected result of a copy or a restore (the provider
 * derives another ETag): it is neither corruption nor a licence to re-confirm or delete. Nothing is claimed about a
 * backup copy, a retention period or an erasure: `docs/architecture/CORE_MEDIA.md` states those rules (#1557, #1558).
 */

/** The row facts the pass needs, beside the identity of the row it was read from. */
export interface RestoredMediaAssetRow extends MediaVerifiableAsset {
  readonly mediaAssetId: string;
  readonly tenantId: string;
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
  /** The closed reason of an `unavailable` or `not_verifiable` status. */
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
  stat: Effect.Success<ReturnType<typeof statReadyMediaAsset>>,
): RestoredMediaPin => {
  if (stat.outcome === 'inconsistent_metadata' && stat.reason === 'object_replaced') {
    return 'changed';
  }
  if (stat.outcome !== 'present') {
    return 'unchecked';
  }
  return row.storageObjectVersionRef === null ? 'not_recorded' : 'matches';
};

/**
 * Verifies one restored row against the object store: a stat, then one full read. It cannot fail: every outcome,
 * a provider failure included, is a report, and the report names no storage key, provider or digest.
 */
export const verifyRestoredMediaAsset = Effect.fn('MediaRestoreVerification.verify')(function* verifyRestoredMediaAsset(
  row: RestoredMediaAssetRow,
) {
  // The pass reads only the object the row's own identity derives: a manifest row naming another key reads nothing.
  if (!isUuidPair(row) || deriveMediaStorageKey(row) !== row.storageKey) {
    return reportOf(row, 'not_verifiable', 'unchecked', 'storage_key_not_derived');
  }
  const stat = yield* statReadyMediaAsset(row);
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

export interface RestoredMediaSummary {
  readonly counts: Readonly<Record<RestoredMediaStatus, number>>;
  /** True only when there was at least one row and every row was verified. It lifts nothing: reconciliation and the Privacy facts are the operator's. */
  readonly everyAssetVerified: boolean;
  readonly total: number;
}

const summarize = (reports: readonly RestoredMediaReport[]): RestoredMediaSummary => {
  const counts = { integrity_failed: 0, missing_object: 0, not_verifiable: 0, unavailable: 0, verified: 0 };
  for (const report of reports) {
    counts[report.status] += 1;
  }
  return {
    counts,
    everyAssetVerified: reports.length > 0 && counts.verified === reports.length,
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
