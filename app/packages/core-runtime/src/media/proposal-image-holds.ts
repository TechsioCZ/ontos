import { and, eq, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm';
import { Effect, Predicate } from 'effect';
import { computeCanonicalValueHash } from '../actions/canonical-value-hash.ts';
import {
  accessFrozenCommands as frozen,
  accessProposals as proposals,
  actionInvocations as invocations,
  mediaAssets as assets,
  mediaProposalImages as claims,
} from '../db/schema.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import { matchesReservation, reserveImageStage } from './image-stage.ts';
import { mediaStoreUnavailable as unavailable } from './media-store-unavailable.ts';
import type { ProposalImageBinding, ProposalImageHold } from './proposal-image.ts';
import { isImageEnd, lockRenditions, protectionHash, releaseIdleProposalImage } from './proposal-image-terminal.ts';
import { deriveMediaStorageKey, deriveMediaRenditionKey } from './storage-key.ts';

export type MediaTx = Pick<ScopedTransactionExecutor, 'scope' | 'insert' | 'select' | 'update'>;
export interface Reader extends ProposalImageHold {
  readonly executionInvocationId: string;
  readonly readerId: string;
}
export const invalid = () => unavailable('Invalid proposal image hold');
// A proposal reservation is never an ordinary RUN stage, even for an identical account, target and bytes.
export const bindingHash = (binding: ProposalImageBinding) =>
  computeCanonicalValueHash({ binding, domain: 'core.media.proposal-image/1' });
const stage = (b: ProposalImageBinding) => ({
  byteSize: b.full.byteSize,
  fullSha256: b.full.sha256,
  legalEntityId: b.legalEntityId,
  mediaAssetId: b.mediaAssetId,
  mimeType: b.full.mimeType,
  owner: bindingHash(b),
  provider: b.provider,
  tenantId: b.tenantId,
  thumbnailSha256: b.thumbnail?.sha256 ?? null,
});
const scopeMatches = (tx: MediaTx, b: ProposalImageBinding) =>
  tx.scope.tenantId === b.tenantId && tx.scope.legalEntityId === b.legalEntityId;
const assetWhere = (b: ProposalImageBinding) =>
  and(
    eq(assets.tenantId, b.tenantId),
    eq(assets.mediaAssetId, b.mediaAssetId),
    b.legalEntityId === undefined ? isNull(assets.legalEntityId) : eq(assets.legalEntityId, b.legalEntityId),
  );
const claimWhere = (b: ProposalImageBinding) =>
  and(
    eq(claims.tenantId, b.tenantId),
    eq(claims.mediaAssetId, b.mediaAssetId),
    eq(claims.proposalInvocationId, b.proposalInvocationId),
    eq(claims.bindingHash, bindingHash(b)),
    isNull(claims.releasedAt),
  );
const invocationWhere = (b: ProposalImageBinding) =>
  and(
    eq(invocations.tenantId, b.tenantId),
    eq(invocations.actionInvocationId, b.proposalInvocationId),
    eq(invocations.actionKey, b.actionKey),
    eq(invocations.requestHash, b.originalRequestHash),
    eq(invocations.principalId, b.requesterPrincipalId),
    b.legalEntityId === undefined ? isNull(invocations.legalEntityId) : eq(invocations.legalEntityId, b.legalEntityId),
  );

export const locations = (b: ProposalImageBinding) => {
  const location = (rendition: 'full' | 'thumbnail', part: ProposalImageBinding['full']) => ({
    byteSize: part.byteSize,
    contentSha256: part.sha256,
    height: part.height,
    mediaAssetId: b.mediaAssetId,
    mimeType: part.mimeType,
    rendition,
    storageKey: deriveMediaRenditionKey({ ...b, rendition }),
    storageProvider: b.provider,
    tenantId: b.tenantId,
    width: part.width,
  });
  const full = location('full', b.full);
  return b.thumbnail === undefined ? [full] : [full, location('thumbnail', b.thumbnail)];
};

// Lock before looking at claims. The same lock gates disposal. A sealed Catalog asset can be shared but is
// never rewritten, and its actual SQL rendition set must be identical to what the command will reopen.
const lockAsset = Effect.fn('CoreMedia.lockProposalAsset')(function* lockAsset(
  tx: MediaTx,
  b: ProposalImageBinding,
  allowNew: boolean,
) {
  if (!scopeMatches(tx, b)) {
    return yield* invalid();
  }
  const [asset] = yield* tx
    .select({
      sealedAt: assets.sealedAt,
      valid: sql<boolean>`(${or(
        matchesReservation(stage(b)),
        and(
          eq(assets.processingStatus, 'ready'),
          isNotNull(assets.sealedAt),
          isNull(assets.contentDisposalRequestedAt),
          isNull(assets.imageStageProvider),
          eq(assets.storageProvider, b.provider),
          eq(assets.storageKey, deriveMediaStorageKey(b)),
          isNull(assets.storageObjectVersionRef),
          eq(assets.contentSha256, b.full.sha256),
          eq(assets.mimeType, b.full.mimeType),
          eq(assets.byteSize, BigInt(b.full.byteSize)),
        ),
      )}) is true`,
    })
    .from(assets)
    .where(assetWhere(b))
    .for('update')
    .pipe(Effect.mapError(unavailable));
  if (asset === undefined && allowNew) {
    return asset;
  }
  if (asset === undefined || !asset.valid) {
    return yield* invalid();
  }
  if (asset.sealedAt === null) {
    return null;
  }
  if (b.actionKey !== 'commerce.catalog.assign-catalog-media') {
    return yield* invalid();
  }
  const rows = yield* lockRenditions(tx, b).pipe(Effect.mapError(unavailable));
  const expected = locations(b);
  if (
    rows.length !== expected.length ||
    expected.some(
      (part) =>
        !rows.some(
          (row) =>
            row.object &&
            row.rendition === part.rendition &&
            row.storageKey === part.storageKey &&
            row.contentSha256 === part.contentSha256 &&
            row.mimeType === part.mimeType &&
            row.byteSize === part.byteSize &&
            row.width === (part.width ?? null) &&
            row.height === (part.height ?? null),
        ),
    )
  ) {
    return yield* invalid();
  }
  return asset.sealedAt;
});

// The invocation is locked before the asset, then the claim. A received invocation is retryable, a
// rejected invocation can only close its settled writer. A parked or executing proposal forbids both.
const lockWriter = Effect.fn('CoreMedia.lockProposalWriter')(function* lockWriter(
  tx: MediaTx,
  b: ProposalImageBinding,
  phase: 'reserve' | 'end',
) {
  if (!scopeMatches(tx, b)) {
    return yield* invalid();
  }
  const received = and(eq(invocations.status, 'received'), isNull(invocations.completedAt));
  const owner = yield* tx
    .select({ id: invocations.actionInvocationId })
    .from(invocations)
    .where(
      and(
        invocationWhere(b),
        phase === 'reserve'
          ? received
          : or(received, and(eq(invocations.status, 'rejected'), isNotNull(invocations.completedAt))),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(proposals)
            .where(
              and(
                eq(proposals.tenantId, b.tenantId),
                or(
                  eq(proposals.actionInvocationId, b.proposalInvocationId),
                  eq(proposals.executionOperationId, b.proposalInvocationId),
                ),
              ),
            ),
        ),
      ),
    )
    .for('update')
    .pipe(Effect.mapError(unavailable));
  if (owner.length !== 1) {
    return yield* invalid();
  }
  return yield* Effect.void;
});

const unparked = (b: ProposalImageBinding, writerId: string) =>
  and(
    eq(claims.tenantId, b.tenantId),
    eq(claims.proposalInvocationId, b.proposalInvocationId),
    eq(claims.mediaAssetId, b.mediaAssetId),
    eq(claims.bindingHash, bindingHash(b)),
    eq(claims.writerId, writerId),
    isNull(claims.proposalId),
    isNull(claims.protectionHash),
    isNull(claims.readerId),
    isNull(claims.executionInvocationId),
  );
const settlement = (binding: ProposalImageBinding, writerId: string, sealedAt: Date | null) =>
  computeCanonicalValueHash({
    binding,
    domain: 'core.media.settled-writer/1',
    sealedAt,
    writerId: writerId.toLowerCase(),
  });

// A fresh pair is reusable only after *both* creations completed and verified. Transfer that exact
// reservation to a new nonce on retry; never issue a second PUT or erase a repeated-writer signal.
const transferStage = Effect.fn('CoreMedia.transferProposalStage')(function* transferStage(
  tx: MediaTx,
  b: ProposalImageBinding,
  writerId: string,
  nextWriterId?: string,
) {
  const changed = yield* tx
    .update(assets)
    .set(
      nextWriterId === undefined
        ? { imageStageVerifiedAt: sql`clock_timestamp()` }
        : { imageStageVerifiedAt: null, imageStageWriterId: nextWriterId },
    )
    .where(
      and(
        matchesReservation(stage(b)),
        eq(assets.imageStageRepeated, false),
        eq(assets.imageStageInvocationId, b.proposalInvocationId),
        eq(assets.imageStageWriterId, writerId),
        nextWriterId === undefined ? isNull(assets.imageStageVerifiedAt) : isNotNull(assets.imageStageVerifiedAt),
      ),
    )
    .returning({ id: assets.mediaAssetId })
    .pipe(Effect.mapError(unavailable));
  if (changed.length !== 1) {
    return yield* invalid();
  }
  return yield* Effect.void;
});

export const settleWriterClaim = Effect.fn('CoreMedia.settleProposalWriter')(function* settleWriterClaim(
  tx: MediaTx,
  b: ProposalImageBinding,
  writerId: string,
  sealedAt: Date | null,
) {
  yield* lockWriter(tx, b, 'end');
  const current = yield* lockAsset(tx, b, false);
  if (current === undefined || current?.getTime() !== sealedAt?.getTime()) {
    return yield* invalid();
  }
  const changed = yield* tx
    .update(claims)
    .set({ releasedAt: sql`clock_timestamp()`, settledWriterHash: settlement(b, writerId, sealedAt) })
    .where(and(unparked(b, writerId), isNull(claims.releasedAt), isNull(claims.settledWriterHash)))
    .returning({ id: claims.writerId })
    .pipe(Effect.mapError(unavailable));
  if (changed.length !== 1) {
    return yield* invalid();
  }
  if (sealedAt === null) {
    yield* transferStage(tx, b, writerId);
  }
  return yield* Effect.void;
});

export const reserveClaim = Effect.fn('CoreMedia.reserveProposalClaim')(function* reserveClaim(
  tx: MediaTx,
  b: ProposalImageBinding,
  writerId: string,
) {
  yield* lockWriter(tx, b, 'reserve');
  const sealedAt = yield* lockAsset(tx, b, true);
  if (sealedAt === undefined) {
    yield* reserveImageStage(tx, { ...stage(b), writerId }, b.proposalInvocationId, 'reserve');
  } else {
    const [prior] = yield* tx
      .select({ settledWriterHash: claims.settledWriterHash, writerId: claims.writerId })
      .from(claims)
      .where(and(eq(claims.tenantId, b.tenantId), eq(claims.proposalInvocationId, b.proposalInvocationId)))
      .for('update')
      .pipe(Effect.mapError(unavailable));
    if (prior !== undefined) {
      if (
        prior.writerId.toLowerCase() === writerId.toLowerCase() ||
        prior.settledWriterHash === null ||
        prior.settledWriterHash !== settlement(b, prior.writerId, sealedAt)
      ) {
        return yield* invalid();
      }
      const changed = yield* tx
        .update(claims)
        .set({ releasedAt: null, settledWriterHash: null, writerId })
        .where(
          and(
            unparked(b, prior.writerId),
            isNotNull(claims.releasedAt),
            eq(claims.settledWriterHash, prior.settledWriterHash),
          ),
        )
        .returning({ id: claims.writerId })
        .pipe(Effect.mapError(unavailable));
      if (changed.length !== 1) {
        return yield* invalid();
      }
      if (sealedAt === null) {
        yield* transferStage(tx, b, prior.writerId, writerId);
      }
      return { readOnly: true, sealedAt };
    }
    // An orphaned stage with no writer receipt is not a new identity.
    if (sealedAt === null) {
      return yield* invalid();
    }
  }
  yield* tx
    .insert(claims)
    .values({
      bindingHash: bindingHash(b),
      mediaAssetId: b.mediaAssetId,
      proposalInvocationId: b.proposalInvocationId,
      tenantId: b.tenantId,
      writerId,
    })
    .pipe(Effect.mapError(unavailable));
  return { readOnly: sealedAt !== undefined, sealedAt: sealedAt ?? null };
});

const lockCommand = Effect.fn('CoreMedia.lockProposalCommand')(function* lockCommand(
  tx: MediaTx,
  hold: ProposalImageHold,
  phase: 'pending' | 'approved' | 'abort' | Pick<Reader, 'executionInvocationId'>,
) {
  const b = hold.binding;
  if (!scopeMatches(tx, b)) {
    return yield* invalid();
  }
  const rows = yield* tx
    .select({ execution: proposals.executionOperationId, status: proposals.status })
    .from(proposals)
    .innerJoin(frozen, and(eq(frozen.tenantId, proposals.tenantId), eq(frozen.proposalId, proposals.proposalId)))
    .innerJoin(invocations, invocationWhere(b))
    .where(
      and(
        phase === 'pending'
          ? and(eq(invocations.status, 'received'), isNull(invocations.completedAt))
          : and(eq(invocations.status, 'proposed'), isNotNull(invocations.completedAt)),
        eq(proposals.tenantId, b.tenantId),
        eq(proposals.proposalId, hold.proposalId),
        eq(proposals.actionInvocationId, b.proposalInvocationId),
        eq(proposals.requesterPrincipalId, b.requesterPrincipalId),
        eq(proposals.commandDigest, hold.commandDigest),
        eq(proposals.expiresAt, hold.expiresAt),
        eq(frozen.commandDigest, hold.commandDigest),
        eq(frozen.actionKey, b.actionKey),
        phase === 'pending' || phase === 'approved' ? sql`${proposals.expiresAt} > clock_timestamp()` : undefined,
      ),
    )
    .for('update', { of: proposals })
    .pipe(Effect.mapError(unavailable));
  const [row] = rows;
  if (row === undefined || rows.length !== 1) {
    return yield* invalid();
  }
  // Approval opens a read, not adoption. The owner handler runs after the exact mandate execution CAS
  // inside the same transaction. An aborted reader can never undo that CAS or free another hold.
  if (Predicate.isObject(phase)) {
    if (row.status !== 'executed' || row.execution !== phase.executionInvocationId) {
      return yield* invalid();
    }
  } else if (phase === 'abort') {
    if (!isImageEnd(row.status) && row.status !== 'approved') {
      return yield* invalid();
    }
  } else if (row.status !== phase) {
    return yield* invalid();
  }
  return row.status;
});

const identityOf = (hold: ProposalImageHold) => ({
  commandDigest: hold.commandDigest,
  expiresAt: hold.expiresAt,
  proposalId: hold.proposalId,
  proposalInvocationId: hold.binding.proposalInvocationId,
  requesterPrincipalId: hold.binding.requesterPrincipalId,
  tenantId: hold.binding.tenantId,
});

export const protectClaim = Effect.fn('CoreMedia.protectProposalClaim')(function* protectClaim(
  tx: MediaTx,
  hold: ProposalImageHold,
  writerId: string,
  created: boolean,
  sealed: boolean,
) {
  const b = hold.binding;
  yield* lockCommand(tx, hold, 'pending');
  if (((yield* lockAsset(tx, b, false)) !== null) !== sealed) {
    return yield* invalid();
  }
  const changed = yield* tx
    .update(claims)
    .set({
      proposalId: hold.proposalId,
      protectionHash:
        sealed || created
          ? protectionHash(identityOf(hold), {
              actionKey: b.actionKey,
              bindingHash: bindingHash(b),
              byteSize: BigInt(b.full.byteSize),
              fullSha256: b.full.sha256,
              legalEntityId: b.legalEntityId ?? null,
              mediaAssetId: b.mediaAssetId,
              mimeType: b.full.mimeType,
              originalRequestHash: b.originalRequestHash,
              provider: b.provider,
              sealed,
              sealedParts: sealed
                ? locations(b).map(({ byteSize, contentSha256, height, mimeType, rendition, storageKey, width }) => ({
                    byteSize,
                    contentSha256,
                    height: height ?? null,
                    mimeType,
                    object: true,
                    rendition,
                    storageKey,
                    width: width ?? null,
                  }))
                : null,
              thumbnailSha256: b.thumbnail?.sha256 ?? null,
              writerId,
            })
          : null,
    })
    .where(and(claimWhere(b), eq(claims.writerId, writerId), isNull(claims.proposalId)))
    .returning({ id: claims.proposalId })
    .pipe(Effect.mapError(unavailable));
  if (changed.length !== 1) {
    return yield* invalid();
  }
  if (!sealed) {
    yield* reserveImageStage(tx, { ...stage(b), writerId }, b.proposalInvocationId, created ? 'verified' : 'reused');
  }
  return yield* Effect.void;
});

export const openReader = Effect.fn('CoreMedia.openProposalReader')(function* openReader(tx: MediaTx, reader: Reader) {
  yield* lockCommand(tx, reader, 'approved');
  const sealedAt = yield* lockAsset(tx, reader.binding, false);
  const changed = yield* tx
    .update(claims)
    .set({ executionInvocationId: reader.executionInvocationId, readerId: reader.readerId })
    .where(and(claimWhere(reader.binding), eq(claims.proposalId, reader.proposalId), isNull(claims.readerId)))
    .returning({ id: claims.readerId })
    .pipe(Effect.mapError(unavailable));
  if (changed.length !== 1) {
    return yield* invalid();
  }
  return sealedAt ?? null;
});

// A reader never ages out. Only its exact execution and random nonce may finish it. A terminal transition
// may release an idle protected hold, never an unfinished writer or an outstanding reader.
export const finishClaim = Effect.fn('CoreMedia.finishProposalClaim')(function* finishClaim(
  tx: MediaTx,
  operation: { readonly hold: Reader; readonly kind: 'abort' | 'adopt' },
) {
  const { hold } = operation;
  const status = yield* lockCommand(tx, hold, operation.kind === 'adopt' ? operation.hold : operation.kind);
  yield* lockAsset(tx, hold.binding, false);
  const changed = yield* tx
    .update(claims)
    .set({
      executionInvocationId: null,
      readerId: null,
      releasedAt: operation.kind === 'abort' ? null : sql`clock_timestamp()`,
    })
    .where(
      and(
        claimWhere(hold.binding),
        eq(claims.proposalId, hold.proposalId),
        eq(claims.readerId, hold.readerId),
        eq(claims.executionInvocationId, hold.executionInvocationId),
      ),
    )
    .returning({ id: claims.proposalId })
    .pipe(Effect.mapError(unavailable));
  if (changed.length !== 1) {
    return yield* invalid();
  }
  if (operation.kind === 'abort' && isImageEnd(status)) {
    yield* releaseIdleProposalImage(tx, { ...identityOf(hold), status }).pipe(Effect.mapError(unavailable));
  }
  return yield* Effect.void;
});
