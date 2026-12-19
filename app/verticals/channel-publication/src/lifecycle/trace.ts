import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, count, desc, eq } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import { TargetUnknown } from '../../shared/lifecycle-errors.ts';
import {
  generationAttempts,
  invalidations,
  issuances,
  publicationRevisions,
  publicationTargets,
  publishedRevisions,
  recipientAcknowledgements,
  revisionArtifacts,
  revisionEvidence,
  sourceEvidence,
  withdrawals,
} from '../database/schema.ts';
import { PublicationRevisionIdSchema } from '../domain/identifiers.ts';
import { receiptOf } from './evidence.ts';
import { withLifecyclePersistenceFailure } from './persistence-failure.ts';
import { probePublicServingRoutine } from './withdrawal.ts';

/*
 * What an operator may read about one target (#1737): the facts the lifecycle keeps apart, never one "done" flag. A
 * generation attempt, a stored revision, the issuance that made it published, the withdrawal of the target and the
 * recipient's receipt are different facts. A withdrawn target, a published revision that an invalidation or an expired
 * bound makes unanswerable, and a candidate that is merely not issued yet are different standings. The newest attempts,
 * invalidations and issuances are listed, so which signal stopped a revision and when an earlier one was issued can be
 * read. Whether the published revision is answered is asked of the database rule the public path uses.
 */

/** The most entries of one history list; the newest are kept. */
export const TRACE_HISTORY_LIMIT = 20;
/** The most evidence references of a revision that are listed; a revision can rest on one per item. */
export const TRACE_EVIDENCE_LIMIT = 50;

/** What the public path answers about the target's published revision now. */
const ServingSchema = Schema.Union([
  Schema.TaggedStruct('Serve', { revisionId: PublicationRevisionIdSchema }),
  Schema.TaggedStruct('DoNotServe', { reason: Schema.String }),
]);

interface TargetHistory {
  readonly attempts: readonly {
    readonly failureReason?: string | undefined;
    readonly generationSequence: number;
    readonly id: string;
    readonly startedAt: DateTime.Utc;
    readonly state: string;
  }[];
  readonly invalidations: readonly {
    readonly observedAt: DateTime.Utc;
    readonly owner?: string | undefined;
    readonly reason: string;
    readonly recordedAt: DateTime.Utc;
    readonly sequence: number;
    readonly subjectKey?: string | undefined;
  }[];
  readonly issuances: readonly {
    readonly activationEpoch: number;
    readonly issuedAt: DateTime.Utc;
    readonly previousRevisionId?: string | undefined;
    readonly revisionId: string;
  }[];
}

/** One stored document of a revision with the digest of exactly its bytes: the proof the revision can be checked against. */
interface ArtifactReference {
  readonly byteLength: number;
  readonly kind: string;
  readonly name: string;
  readonly sha256: string;
}

/** The owner evidence a revision rests on, by reference. A reference names the owner's statement; it is never a copy. */
interface EvidenceReference {
  readonly contractVersion: string;
  readonly owner: string;
  readonly reference: string;
  readonly role: string;
}

/** The basis a stored fact was built on: the authorized intent's epoch, the configuration version, the owner positions. */
interface BuiltOn {
  readonly activationEpoch: number;
  readonly configurationVersion: number;
  readonly invalidationSequenceSeen: number;
}

export interface TargetStanding {
  /** The configuration the target's next attempt will be built on. An older attempt or revision names its own. */
  readonly configuration: { readonly currentVersion: number };
  /** Newest first, at most `TRACE_HISTORY_LIMIT` of each. */
  readonly history: TargetHistory;
  readonly intent: { readonly epoch: number; readonly state: string };
  readonly latestAttempt?:
    | (BuiltOn & {
        /** The builder's detail and the bounded report of an attempt that ended without a candidate; operator only. */
        readonly failureDetail?: Schema.JsonObject | undefined;
        readonly failureReason?: string | undefined;
        readonly id: string;
        readonly state: string;
      })
    | undefined;
  /** The newest stored revision, whether or not it was ever issued. A revision is not the published one. */
  readonly latestRevision?:
    | (BuiltOn & {
        readonly artifacts: readonly ArtifactReference[];
        /** At most `TRACE_EVIDENCE_LIMIT`, by role and reference; the rest is counted. */
        readonly evidence: readonly EvidenceReference[];
        readonly evidenceOmitted: number;
        readonly id: string;
        readonly issued: boolean;
      })
    | undefined;
  readonly published?:
    | {
        readonly activationEpoch: number;
        readonly configurationVersion: number;
        readonly issuedAt: DateTime.Utc;
        readonly receipt: 'RECEIPT_CONFIRMED' | 'RECEIPT_UNKNOWN';
        readonly revisionId: string;
      }
    | undefined;
  /** What the public path answers about the published revision now, decided by the database rule it uses. */
  readonly serving: typeof ServingSchema.Type;
  readonly withdrawal?: { readonly epoch: number; readonly state: string } | undefined;
}

export const traceOver = (transaction: ScopedTransactionExecutor) => {
  const { tenantId } = transaction.scope;

  const historyOf = Effect.fn('Trace.history')(function* historyOf(targetId: string) {
    const [attempts, invalidated, issued] = yield* Effect.all(
      [
        transaction
          .select({
            failureReason: generationAttempts.failureReason,
            generationSequence: generationAttempts.generationSequence,
            id: generationAttempts.id,
            startedAt: generationAttempts.startedAt,
            state: generationAttempts.state,
          })
          .from(generationAttempts)
          .where(and(eq(generationAttempts.tenantId, tenantId), eq(generationAttempts.targetId, targetId)))
          .orderBy(desc(generationAttempts.generationSequence))
          .limit(TRACE_HISTORY_LIMIT),
        transaction
          .select()
          .from(invalidations)
          .where(and(eq(invalidations.tenantId, tenantId), eq(invalidations.targetId, targetId)))
          .orderBy(desc(invalidations.sequence))
          .limit(TRACE_HISTORY_LIMIT),
        transaction
          .select()
          .from(issuances)
          .where(and(eq(issuances.tenantId, tenantId), eq(issuances.targetId, targetId)))
          .orderBy(desc(issuances.issuedAt))
          .limit(TRACE_HISTORY_LIMIT),
      ],
      { concurrency: 1 },
    ).pipe(withLifecyclePersistenceFailure);
    return {
      attempts: attempts.map(({ failureReason, startedAt, ...attempt }) => ({
        ...attempt,
        failureReason: failureReason ?? undefined,
        startedAt: DateTime.fromDateUnsafe(startedAt),
      })),
      invalidations: invalidated.map(({ observedAt, owner, reason, recordedAt, sequence, subjectKey }) => ({
        observedAt: DateTime.fromDateUnsafe(observedAt),
        owner: owner ?? undefined,
        reason,
        recordedAt: DateTime.fromDateUnsafe(recordedAt),
        sequence,
        subjectKey: subjectKey ?? undefined,
      })),
      issuances: issued.map(({ activationEpoch, issuedAt, previousRevisionId, revisionId }) => ({
        activationEpoch,
        issuedAt: DateTime.fromDateUnsafe(issuedAt),
        previousRevisionId: previousRevisionId ?? undefined,
        revisionId,
      })),
    } satisfies TargetHistory;
  });

  const standing = Effect.fn('Trace.standing')(function* standing(targetId: string) {
    const [target] = yield* transaction
      .select()
      .from(publicationTargets)
      .where(and(eq(publicationTargets.tenantId, tenantId), eq(publicationTargets.id, targetId)))
      .pipe(withLifecyclePersistenceFailure);
    if (target === undefined) {
      return yield* new TargetUnknown({ code: 'target_not_found' });
    }
    const [[attempt], [revision], [pointer], acknowledged, [withdrawal]] = yield* Effect.all(
      [
        transaction
          .select()
          .from(generationAttempts)
          .where(and(eq(generationAttempts.tenantId, tenantId), eq(generationAttempts.targetId, targetId)))
          .orderBy(desc(generationAttempts.generationSequence))
          .limit(1),
        transaction
          .select()
          .from(publicationRevisions)
          .where(and(eq(publicationRevisions.tenantId, tenantId), eq(publicationRevisions.targetId, targetId)))
          .orderBy(desc(publicationRevisions.generationSequence))
          .limit(1),
        transaction
          .select({
            pointer: publishedRevisions,
            revision: publicationRevisions,
            switchedAt: publishedRevisions.switchedAt,
          })
          .from(publishedRevisions)
          .innerJoin(
            publicationRevisions,
            and(
              eq(publicationRevisions.tenantId, publishedRevisions.tenantId),
              eq(publicationRevisions.id, publishedRevisions.revisionId),
            ),
          )
          .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId))),
        transaction
          .select({ revisionId: recipientAcknowledgements.revisionId })
          .from(recipientAcknowledgements)
          .where(
            and(eq(recipientAcknowledgements.tenantId, tenantId), eq(recipientAcknowledgements.targetId, targetId)),
          ),
        transaction
          .select()
          .from(withdrawals)
          .where(and(eq(withdrawals.tenantId, tenantId), eq(withdrawals.targetId, targetId)))
          .orderBy(desc(withdrawals.activationEpoch))
          .limit(1),
      ],
      { concurrency: 1 },
    ).pipe(withLifecyclePersistenceFailure);
    const issuedIds =
      revision === undefined
        ? []
        : yield* transaction
            .select({ revisionId: issuances.revisionId })
            .from(issuances)
            .where(and(eq(issuances.tenantId, tenantId), eq(issuances.revisionId, revision.id)))
            .pipe(withLifecyclePersistenceFailure);
    const [artifacts, evidence, [counted]] =
      revision === undefined
        ? [[], [], []]
        : yield* Effect.all(
            [
              transaction
                .select({
                  byteLength: revisionArtifacts.byteLength,
                  kind: revisionArtifacts.kind,
                  name: revisionArtifacts.name,
                  sha256: revisionArtifacts.sha256,
                })
                .from(revisionArtifacts)
                .where(and(eq(revisionArtifacts.tenantId, tenantId), eq(revisionArtifacts.revisionId, revision.id)))
                .orderBy(revisionArtifacts.name),
              transaction
                .select({
                  contractVersion: sourceEvidence.contractVersion,
                  owner: sourceEvidence.owner,
                  reference: sourceEvidence.reference,
                  role: sourceEvidence.role,
                })
                .from(revisionEvidence)
                .innerJoin(
                  sourceEvidence,
                  and(
                    eq(sourceEvidence.tenantId, revisionEvidence.tenantId),
                    eq(sourceEvidence.id, revisionEvidence.evidenceId),
                  ),
                )
                .where(and(eq(revisionEvidence.tenantId, tenantId), eq(revisionEvidence.revisionId, revision.id)))
                .orderBy(sourceEvidence.role, sourceEvidence.reference)
                .limit(TRACE_EVIDENCE_LIMIT),
              transaction
                .select({ total: count() })
                .from(revisionEvidence)
                .where(and(eq(revisionEvidence.tenantId, tenantId), eq(revisionEvidence.revisionId, revision.id))),
            ],
            { concurrency: 1 },
          ).pipe(withLifecyclePersistenceFailure);
    const [probe] = yield* transaction
      .invoke(probePublicServingRoutine, [targetId])
      .pipe(withLifecyclePersistenceFailure);
    const serving =
      probe?.serve === true && pointer !== undefined
        ? ServingSchema.make({
            _tag: 'Serve',
            revisionId: PublicationRevisionIdSchema.make(pointer.revision.id),
          })
        : ServingSchema.make({ _tag: 'DoNotServe', reason: probe?.reason ?? 'NOT_ISSUED' });
    const history = yield* historyOf(targetId);
    return {
      configuration: { currentVersion: target.currentConfigurationVersion },
      history,
      intent: { epoch: target.activationEpoch, state: target.intentState },
      latestAttempt:
        attempt === undefined
          ? undefined
          : {
              activationEpoch: attempt.activationEpoch,
              configurationVersion: attempt.configurationVersion,
              failureDetail: attempt.failureDetail ?? undefined,
              failureReason: attempt.failureReason ?? undefined,
              id: attempt.id,
              invalidationSequenceSeen: attempt.invalidationSequenceSeen,
              state: attempt.state,
            },
      latestRevision:
        revision === undefined
          ? undefined
          : {
              activationEpoch: revision.activationEpoch,
              artifacts: artifacts.map(({ sha256, ...rest }) => ({
                ...rest,
                sha256: Buffer.from(sha256).toString('hex'),
              })),
              configurationVersion: revision.configurationVersion,
              evidence,
              evidenceOmitted: Math.max(0, (counted?.total ?? 0) - evidence.length),
              id: revision.id,
              invalidationSequenceSeen: revision.invalidationSequenceSeen,
              issued: issuedIds.length > 0,
            },
      published:
        pointer === undefined
          ? undefined
          : {
              activationEpoch: pointer.revision.activationEpoch,
              configurationVersion: pointer.revision.configurationVersion,
              issuedAt: DateTime.fromDateUnsafe(pointer.switchedAt),
              receipt: receiptOf(
                acknowledged.map(({ revisionId }) => revisionId),
                pointer.revision.id,
              ),
              revisionId: pointer.revision.id,
            },
      serving,
      withdrawal: withdrawal === undefined ? undefined : { epoch: withdrawal.activationEpoch, state: withdrawal.state },
    } satisfies TargetStanding;
  });

  return { standing };
};
