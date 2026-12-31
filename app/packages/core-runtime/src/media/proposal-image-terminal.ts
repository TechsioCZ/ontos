import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { computeCanonicalValueHash } from '../actions/canonical-value-hash.ts';
import {
  accessFrozenCommands as frozen,
  accessProposals as proposals,
  actionInvocations as owners,
  mediaAssets as assets,
  mediaAssetRenditions as parts,
  mediaProposalImages as claims,
} from '../db/schema.ts';
import type { CoreTransaction } from '../db/types.ts';
import { deriveMediaStorageKey } from './storage-key.ts';

interface Identity {
  readonly commandDigest: string;
  readonly expiresAt: Date;
  readonly proposalId: string;
  readonly proposalInvocationId: string;
  readonly requesterPrincipalId: string;
  readonly tenantId: string;
}
interface ProtectedAsset {
  readonly actionKey: string;
  readonly bindingHash: string;
  readonly byteSize: bigint;
  readonly fullSha256: string | null;
  readonly legalEntityId: string | null;
  readonly mediaAssetId: string;
  readonly mimeType: string;
  readonly originalRequestHash: string;
  readonly provider: string;
  readonly sealed: boolean;
  readonly sealedParts: readonly object[] | null;
  readonly thumbnailSha256: string | null;
  readonly writerId: string;
}

// A terminal workload has no owner registration or permission to reopen the command. Persist a seal at the
// verified freeze, not a second copy of the payload. Relational metadata must reproduce it exactly.
// Only relational UUIDs round-trip through PostgreSQL's lowercase spelling. The original command,
// request digest and binding fingerprint (including the exact owner input) stay byte-for-byte unchanged.
export const protectionHash = (identity: Identity, asset: ProtectedAsset) =>
  computeCanonicalValueHash({
    actionKey: asset.actionKey,
    bindingHash: asset.bindingHash,
    byteSize: asset.byteSize,
    commandDigest: identity.commandDigest,
    domain: 'core.media.protected-image/1',
    expiresAt: identity.expiresAt,
    fullSha256: asset.fullSha256,
    legalEntityId: asset.legalEntityId?.toLowerCase() ?? null,
    mediaAssetId: asset.mediaAssetId.toLowerCase(),
    mimeType: asset.mimeType,
    originalRequestHash: asset.originalRequestHash,
    proposalId: identity.proposalId.toLowerCase(),
    proposalInvocationId: identity.proposalInvocationId.toLowerCase(),
    provider: asset.provider,
    requesterPrincipalId: identity.requesterPrincipalId.toLowerCase(),
    sealed: asset.sealed,
    sealedParts: asset.sealedParts,
    tenantId: identity.tenantId.toLowerCase(),
    thumbnailSha256: asset.thumbnailSha256,
    writerId: asset.writerId.toLowerCase(),
  });
export const isImageEnd = Schema.is(Schema.Literals(['expired', 'lapsed', 'rejected']));

export const lockRenditions = (
  tx: Pick<CoreTransaction, 'select'>,
  b: { readonly mediaAssetId: string; readonly provider: string; readonly tenantId: string },
) =>
  tx
    .select({
      byteSize: parts.byteSize,
      contentSha256: parts.contentSha256,
      height: parts.height,
      mimeType: parts.mimeType,
      object: sql<boolean>`(${parts.storageProvider} = ${b.provider} and ${parts.bytes} is null) is true`,
      rendition: parts.rendition,
      storageKey: parts.storageKey,
      width: parts.width,
    })
    .from(parts)
    .where(and(eq(parts.tenantId, b.tenantId), eq(parts.mediaAssetId, b.mediaAssetId)))
    .orderBy(parts.rendition)
    .for('share');

// Both callers already hold the proposal row: either the winning terminal CAS or the exact abort's
// SELECT FOR UPDATE. Lock order is proposal -> asset -> claim. A missing/mixed/legacy reference is not
// permission to reclaim, and must not prevent the authority decision itself from reaching terminal state.
export const releaseIdleProposalImage = Effect.fn('CoreMedia.releaseIdleProposalImage')(
  function* releaseIdleProposalImage(
    tx: Pick<CoreTransaction, 'select' | 'update'>,
    end: Identity & { readonly status: 'expired' | 'lapsed' | 'rejected' },
  ) {
    if (!isImageEnd(end.status)) {
      return false;
    }
    const idle = and(
      eq(claims.tenantId, end.tenantId),
      eq(claims.proposalId, end.proposalId),
      eq(claims.proposalInvocationId, end.proposalInvocationId),
      isNotNull(claims.protectionHash),
      isNull(claims.releasedAt),
      isNull(claims.readerId),
      isNull(claims.executionInvocationId),
    );

    const rows = yield* tx
      .select({
        actionKey: owners.actionKey,
        bindingHash: claims.bindingHash,
        byteSize: assets.byteSize,
        fullSha256: assets.contentSha256,
        legalEntityId: assets.legalEntityId,
        mediaAssetId: assets.mediaAssetId,
        mimeType: assets.mimeType,
        originalRequestHash: owners.requestHash,
        protectionHash: claims.protectionHash,
        provider: assets.storageProvider,
        sealed: sql<boolean>`${assets.sealedAt} is not null`,
        storageKey: assets.storageKey,
        thumbnailSha256: assets.imageStageThumbnailSha256,
        writerId: claims.writerId,
      })
      .from(claims)
      .innerJoin(
        proposals,
        and(
          eq(proposals.tenantId, claims.tenantId),
          eq(proposals.proposalId, claims.proposalId),
          eq(proposals.actionInvocationId, claims.proposalInvocationId),
        ),
      )
      .innerJoin(
        frozen,
        and(
          eq(frozen.tenantId, proposals.tenantId),
          eq(frozen.proposalId, proposals.proposalId),
          eq(frozen.scopeId, proposals.scopeId),
          eq(frozen.commandDigest, proposals.commandDigest),
        ),
      )
      .innerJoin(
        owners,
        and(
          eq(owners.tenantId, claims.tenantId),
          eq(owners.actionInvocationId, claims.proposalInvocationId),
          eq(owners.actionKey, frozen.actionKey),
          eq(owners.principalId, proposals.requesterPrincipalId),
        ),
      )
      .innerJoin(
        assets,
        and(
          eq(assets.tenantId, claims.tenantId),
          eq(assets.mediaAssetId, claims.mediaAssetId),
          sql`${assets.legalEntityId} is not distinct from ${owners.legalEntityId}`,
        ),
      )
      .where(
        and(
          idle,
          eq(proposals.status, end.status),
          isNotNull(proposals.endedAt),
          isNull(proposals.executionOperationId),
          eq(proposals.commandDigest, end.commandDigest),
          eq(proposals.requesterPrincipalId, end.requesterPrincipalId),
          eq(proposals.expiresAt, end.expiresAt),
          eq(owners.status, 'proposed'),
          isNotNull(owners.completedAt),
          isNull(assets.contentDisposalRequestedAt),
          isNull(assets.storageObjectVersionRef),
          eq(assets.imageStageRepeated, false),
          or(
            and(
              eq(assets.processingStatus, 'uploaded'),
              isNull(assets.sealedAt),
              eq(assets.imageStageProvider, assets.storageProvider),
              eq(assets.imageStageOwner, claims.bindingHash),
              eq(assets.imageStageWriterId, claims.writerId),
              eq(assets.imageStageInvocationId, claims.proposalInvocationId),
              isNotNull(assets.imageStageVerifiedAt),
            ),
            and(eq(assets.processingStatus, 'ready'), isNotNull(assets.sealedAt), isNull(assets.imageStageProvider)),
          ),
        ),
      )
      .for('update', { of: assets });
    const [row] = rows;
    if (
      rows.length !== 1 ||
      row === undefined ||
      row.protectionHash === null ||
      row.storageKey !== deriveMediaStorageKey({ mediaAssetId: row.mediaAssetId, tenantId: end.tenantId })
    ) {
      return false;
    }
    const identity = { mediaAssetId: row.mediaAssetId, tenantId: end.tenantId };
    const sealedParts = row.sealed ? yield* lockRenditions(tx, { ...identity, provider: row.provider }) : null;
    const thumbnailSha256 =
      sealedParts === null
        ? row.thumbnailSha256
        : (sealedParts.find((part) => part.rendition === 'thumbnail')?.contentSha256 ?? null);
    if (protectionHash(end, { ...row, sealedParts, thumbnailSha256 }) !== row.protectionHash) {
      return false;
    }
    const released = yield* tx
      .update(claims)
      .set({ releasedAt: sql`clock_timestamp()` })
      .where(
        and(
          idle,
          eq(claims.mediaAssetId, row.mediaAssetId),
          eq(claims.writerId, row.writerId),
          eq(claims.bindingHash, row.bindingHash),
          eq(claims.protectionHash, row.protectionHash),
        ),
      )
      .returning({ id: claims.proposalId });
    return released.length === 1;
  },
);
