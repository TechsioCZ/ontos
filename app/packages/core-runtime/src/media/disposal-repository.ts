import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { actionInvocations, mediaAssetDisposals, mediaAssets, mediaProposalImages } from '../db/schema.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import { MEDIA_ERASED_DISPLAY_FILENAME, MediaDisposalStatusSchema } from './disposal-contract.ts';
import type { MediaDisposalDecision, MediaDisposalStatus } from './disposal-contract.ts';
import { MediaDisposalBlocked, mediaUnavailable } from './errors.ts';
import type { MediaAssetId } from './identity.ts';

export interface RecordMediaDisposalRequestInput {
  readonly actionInvocationId: string;
  readonly decision: MediaDisposalDecision;
  readonly mediaAssetId: MediaAssetId;
  readonly principalId: string;
}

/**
 * The Actions whose saved reply describes an asset's content: its file name, its confirmed bytes, its public address.
 */
const CONTENT_REPLY_ACTION_KEYS = [
  'core.media.confirm-asset',
  'core.media.grant-public-use',
  'core.media.rename-display-filename',
];

const persistenceUnavailable = (cause: unknown) =>
  mediaUnavailable('Media disposal persistence is temporarily unavailable', cause);

/**
 * The disposals of one Core-owned scoped transaction. The Tenant comes from that scope alone; which company's asset
 * the caller may touch is decided by reading the asset through the asset repository first.
 */
export const mediaDisposalRepositoryFromTransaction = (transaction: ScopedTransactionExecutor) => {
  const { tenantId } = transaction.scope;

  const find = Effect.fn('MediaDisposalRepository.find')(function* find(mediaAssetId: MediaAssetId) {
    const [row] = yield* transaction
      .select()
      .from(mediaAssetDisposals)
      .where(and(eq(mediaAssetDisposals.tenantId, tenantId), eq(mediaAssetDisposals.mediaAssetId, mediaAssetId)))
      .limit(1)
      .pipe(Effect.mapError(persistenceUnavailable));
    return Option.fromUndefinedOr(row);
  });

  return {
    find,
    /** The record of an asset whose gate fact is set: its decision and a status Core can read. */
    findAccepted: Effect.fn('MediaDisposalRepository.findAccepted')(function* findAccepted(mediaAssetId: MediaAssetId) {
      const row = yield* find(mediaAssetId);
      if (Option.isNone(row)) {
        return yield* mediaUnavailable('A disposed asset carries no disposal record');
      }
      const { decisionRef, decisionRevision } = row.value;
      const status = yield* Schema.decodeUnknownEffect(MediaDisposalStatusSchema)(row.value.status).pipe(
        Effect.mapError((cause) => mediaUnavailable('The recorded disposal status is not readable', cause)),
      );
      return { decisionRef, decisionRevision, status };
    }),
    /** What an erasure attempt or a late write proved of an accepted disposal. The caller holds the asset row. */
    recordOutcome: Effect.fn('MediaDisposalRepository.recordOutcome')(function* recordOutcome(
      mediaAssetId: MediaAssetId,
      status: Exclude<MediaDisposalStatus, 'requested'>,
    ) {
      const now = yield* DateTime.nowAsDate;
      yield* transaction
        .update(mediaAssetDisposals)
        .set({ executedAt: now, status, updatedAt: now })
        .where(and(eq(mediaAssetDisposals.tenantId, tenantId), eq(mediaAssetDisposals.mediaAssetId, mediaAssetId)))
        .pipe(Effect.mapError(persistenceUnavailable));
    }),
    /**
     * Accepts one disposal: sets the gate fact every reader checks, clears the file names and the external source
     * reference, drops the saved Action replies that describe the content (a same-key retry then answers
     * `ActionAlreadyCommitted`), and records the decision. The caller holds the asset row and has seen that it is not
     * disposed yet.
     */
    recordRequest: Effect.fn('MediaDisposalRepository.recordRequest')(function* recordRequest(
      input: RecordMediaDisposalRequestInput,
    ) {
      // This separate statement follows the asset FOR UPDATE lock. A concurrent reserve must either
      // have committed its claim already or see the disposal gate before it can commit a claim.
      const active = yield* transaction
        .select({ asset: mediaProposalImages.mediaAssetId })
        .from(mediaProposalImages)
        .where(
          and(
            eq(mediaProposalImages.tenantId, tenantId),
            eq(mediaProposalImages.mediaAssetId, input.mediaAssetId),
            isNull(mediaProposalImages.releasedAt),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(persistenceUnavailable));
      if (active.length !== 0) {
        return yield* new MediaDisposalBlocked({
          code: 'media_disposal_blocked',
          reason: 'A proposal still holds this image',
        });
      }
      const now = yield* DateTime.nowAsDate;
      yield* transaction
        .update(mediaAssets)
        .set({
          contentDisposalRequestedAt: now,
          displayFilename: MEDIA_ERASED_DISPLAY_FILENAME,
          externalSourceRef: null,
          originalFilename: null,
          updatedAt: now,
        })
        .where(and(eq(mediaAssets.tenantId, tenantId), eq(mediaAssets.mediaAssetId, input.mediaAssetId)))
        .pipe(Effect.mapError(persistenceUnavailable));
      yield* transaction
        .update(actionInvocations)
        .set({ committedReplyJson: null })
        .where(
          and(
            eq(actionInvocations.tenantId, tenantId),
            inArray(actionInvocations.actionKey, CONTENT_REPLY_ACTION_KEYS),
            sql`lower(${actionInvocations.committedReplyJson} #>> '{encoded,mediaAssetRef,resourceId}') = lower(${input.mediaAssetId})`,
          ),
        )
        .pipe(Effect.mapError(persistenceUnavailable));
      yield* transaction
        .insert(mediaAssetDisposals)
        .values({
          blockerAssessedByRef: input.decision.blockerAssessment.assessedByRef,
          decisionRef: input.decision.decisionRef,
          decisionRevision: input.decision.decisionRevision,
          mediaAssetId: input.mediaAssetId,
          requestActionInvocationId: input.actionInvocationId,
          requestedAt: now,
          requestedByPrincipalId: input.principalId,
          status: 'requested' satisfies MediaDisposalStatus,
          tenantId,
          updatedAt: now,
        })
        .pipe(Effect.mapError(persistenceUnavailable));
      return yield* Effect.void;
    }),
  };
};
