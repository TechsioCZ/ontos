import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option } from 'effect';

import { mediaAssetDisposals, mediaAssets } from '../db/schema.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import { MEDIA_ERASED_DISPLAY_FILENAME } from './disposal-contract.ts';
import type { MediaDisposalDecision, MediaDisposalStatus } from './disposal-contract.ts';
import { mediaUnavailable } from './errors.ts';
import type { MediaAssetId } from './identity.ts';

export interface RecordMediaDisposalRequestInput {
  readonly actionInvocationId: string;
  readonly decision: MediaDisposalDecision;
  readonly mediaAssetId: MediaAssetId;
  readonly principalId: string;
}

const persistenceUnavailable = (cause: unknown) =>
  mediaUnavailable('Media disposal persistence is temporarily unavailable', cause);

/**
 * The disposals of one Core-owned scoped transaction. The Tenant comes from that scope alone; which company's asset
 * the caller may touch is decided by reading the asset through the asset repository first.
 */
export const mediaDisposalRepositoryFromTransaction = (transaction: ScopedTransactionExecutor) => {
  const { tenantId } = transaction.scope;

  return {
    find: Effect.fn('MediaDisposalRepository.find')(function* find(mediaAssetId: MediaAssetId) {
      const [row] = yield* transaction
        .select()
        .from(mediaAssetDisposals)
        .where(and(eq(mediaAssetDisposals.tenantId, tenantId), eq(mediaAssetDisposals.mediaAssetId, mediaAssetId)))
        .limit(1)
        .pipe(Effect.mapError(persistenceUnavailable));
      return Option.fromUndefinedOr(row);
    }),
    /**
     * Accepts one disposal: sets the gate fact every reader checks, clears the file names and the external source
     * reference, and records the decision. The caller holds the asset row and has seen that it is not disposed yet.
     */
    recordRequest: Effect.fn('MediaDisposalRepository.recordRequest')(function* recordRequest(
      input: RecordMediaDisposalRequestInput,
    ) {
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
    }),
  };
};
