import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { Hex } from 'effect/encoding';

import { mediaAssets as assets } from '../db/schema.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import type { MediaLinkTarget } from './media-image-store.ts';
import { mediaStoreUnavailable } from './media-store-unavailable.ts';
import { deriveMediaStorageKey } from './storage-key.ts';

interface ImageStage {
  readonly fullSha256: string;
  readonly owner: string;
  readonly provider: string;
  readonly thumbnailSha256: string | null;
}

// The full digest is already on the immutable reservation or sealed legacy asset. The second digest also
// distinguishes an omitted thumbnail. The owner is a domain-separated fingerprint, not a filename or a URL.
export const imageStageOwner = (target: MediaLinkTarget) => {
  const fields = [target.moduleKey, target.resourceType, target.resourceId, target.linkKind];
  const framed = fields.map((value) => `${value.length}:${value}`).join('');
  return Hex.encode(sha256(utf8ToBytes(`core.media.image.owner\0${framed}`)));
};
export const imageStageFields = (stage: ImageStage) => ({
  imageStageOwner: stage.owner,
  imageStageProvider: stage.provider,
  imageStageThumbnailSha256: stage.thumbnailSha256,
});
export const matchesImageStage = (stage: ImageStage) =>
  and(
    eq(assets.imageStageOwner, stage.owner),
    eq(assets.imageStageProvider, stage.provider),
    eq(assets.contentSha256, stage.fullSha256),
    stage.thumbnailSha256 === null
      ? isNull(assets.imageStageThumbnailSha256)
      : eq(assets.imageStageThumbnailSha256, stage.thumbnailSha256),
  ) ?? sql`false`;

// A retry cannot prove the previous writer has stopped. Even after successful adoption keep that outstanding
// identity in the reconciliation index. In particular, a negative HEAD cannot retire a timed-out PUT.
const noSingleWriter = {
  imageStageInvocationId: null,
  imageStageVerifiedAt: null,
  imageStageWriterId: null,
};
export const adoptImageStage = {
  ...noSingleWriter,
  imageStageOwner: sql`case when ${assets.imageStageRepeated} then ${assets.imageStageOwner} end`,
  imageStageProvider: sql`case when ${assets.imageStageRepeated} then ${assets.imageStageProvider} end`,
  imageStageThumbnailSha256: sql`case when ${assets.imageStageRepeated} then ${assets.imageStageThumbnailSha256} end`,
};

interface Reservation extends ImageStage {
  readonly byteSize: number;
  readonly legalEntityId: string | undefined;
  readonly mediaAssetId: string;
  readonly mimeType: string;
  readonly tenantId: string;
}

export const matchesReservation = (row: Reservation) =>
  and(
    matchesImageStage(row),
    eq(assets.tenantId, row.tenantId),
    eq(assets.mediaAssetId, row.mediaAssetId),
    row.legalEntityId === undefined ? isNull(assets.legalEntityId) : eq(assets.legalEntityId, row.legalEntityId),
    eq(assets.storageProvider, row.provider),
    eq(assets.storageKey, deriveMediaStorageKey(row)),
    eq(assets.mimeType, row.mimeType),
    eq(assets.byteSize, BigInt(row.byteSize)),
    eq(assets.processingStatus, 'uploaded'),
    isNull(assets.sealedAt),
    isNull(assets.storageObjectVersionRef),
    isNull(assets.ingestedByPrincipalId),
    isNull(assets.contentDisposalRequestedAt),
  ) ?? sql`false`;

/** Executed by the authorized owner preflight. No principal can use the general byte PUT route for this row. */
export const reserveImageStage = Effect.fn('CoreMedia.reserveImageStage')(function* reserveImageStage(
  tx: Pick<ScopedTransactionExecutor, 'insert' | 'scope'>,
  row: Reservation & { readonly writerId: string },
  invocationId: string,
  phase: 'reserve' | 'reused' | 'verified',
) {
  if (tx.scope.tenantId !== row.tenantId || tx.scope.legalEntityId !== row.legalEntityId) {
    return yield* mediaStoreUnavailable('Wrong image reservation scope');
  }
  // A completion can mark only the original writer, never another attempt with the same idempotency key.
  // If a restore lost the reservation, the insert arm can only recreate an uncertain (repeated) intent.
  const completing = phase !== 'reserve';
  const reserved = yield* tx
    .insert(assets)
    .values({
      ...imageStageFields(row),
      ...(completing
        ? { imageStageRepeated: true }
        : { imageStageInvocationId: invocationId, imageStageWriterId: row.writerId }),
      byteSize: BigInt(row.byteSize),
      contentSha256: row.fullSha256,
      displayFilename: 'image',
      ingestionSource: 'system',
      legalEntityId: row.legalEntityId ?? null,
      mediaAssetId: row.mediaAssetId,
      mimeType: row.mimeType,
      processingStatus: 'uploaded',
      storageKey: deriveMediaStorageKey(row),
      storageProvider: row.provider,
      tenantId: row.tenantId,
    })
    .onConflictDoUpdate({
      set:
        phase === 'verified'
          ? { imageStageVerifiedAt: sql`case when not ${assets.imageStageRepeated} then clock_timestamp() end` }
          : { ...noSingleWriter, imageStageRepeated: true },
      setWhere:
        and(
          matchesReservation(row),
          completing
            ? or(
                eq(assets.imageStageRepeated, true),
                and(
                  eq(assets.imageStageWriterId, row.writerId),
                  eq(assets.imageStageInvocationId, invocationId),
                  isNull(assets.imageStageVerifiedAt),
                ),
              )
            : undefined,
        ) ?? sql`false`,
      target: assets.mediaAssetId,
    })
    .returning({ mediaAssetId: assets.mediaAssetId })
    .pipe(Effect.mapError(mediaStoreUnavailable));
  if (reserved.length !== 1) {
    return yield* mediaStoreUnavailable('Image reservation not acquired');
  }
  return yield* Effect.void;
});
