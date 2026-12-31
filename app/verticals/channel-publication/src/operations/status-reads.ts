import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { DateTime, Effect, Option, Predicate } from 'effect';

import { refreshIntents, withdrawals } from '../database/schema.ts';
import type { publicationRevisions } from '../database/schema.ts';
import {
  ActivationEpochSchema,
  GenerationAttemptIdSchema,
  InvalidationSequenceSchema,
  PublicationRevisionIdSchema,
} from '../domain/identifiers.ts';
import { decideServing } from '../domain/revisions.ts';
import type { StatusSummaryResponseContract } from '../../shared/diagnostic-contracts.ts';
import { RefreshIntentIdSchema } from '../../shared/operator-contracts.ts';
import { WithdrawalIdSchema } from '../../shared/lifecycle-identifiers.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { traceOver } from '../lifecycle/trace.ts';
import type { TargetStanding } from '../lifecycle/trace.ts';
import { intentOf } from '../lifecycle/withdrawal.ts';
import { decodeFailureDetail, observeLatestAttempt } from './attempt-observation.ts';
import { SubjectKeySchema } from './item-key.ts';
import { publishedRevisionOf } from './target-store.ts';
import type { TargetRow } from './target-store.ts';
import { readTarget } from './target-summary.ts';
import { pathEffectOf, pathsOfWithdrawal } from './withdrawal-paths.ts';

/*
 * The status of one target (#1742): intent, the published revision, the last issuance, the last attempt, the open
 * refresh requests and the withdrawal are stated apart and never folded into one "done".
 */

/** The most open refresh requests listed; the rest are counted. */
const OPEN_REQUEST_LIMIT = 20;

type PublishedRow = typeof publicationRevisions.$inferSelect;

/**
 * Whether the stored state withholds the published revision. The restore hold is applied where a request is served,
 * so it is not part of this answer, which is named for what it is.
 */
const servingOf = (target: TargetRow, published: PublishedRow | undefined, now: DateTime.Utc) => {
  const base = {
    intent: intentOf(target),
    invalidationSequence: InvalidationSequenceSchema.make(target.invalidationSequence),
    now,
  };
  if (published === undefined) {
    return decideServing(base);
  }
  const pointer = {
    activationEpoch: ActivationEpochSchema.make(published.activationEpoch),
    invalidationSequenceSeen: InvalidationSequenceSchema.make(published.invalidationSequenceSeen),
    revisionId: PublicationRevisionIdSchema.make(published.id),
  };
  return decideServing({
    ...base,
    published:
      published.validUntil === null
        ? pointer
        : { ...pointer, validUntil: DateTime.fromDateUnsafe(published.validUntil) },
  });
};

const attemptOf = (attempt: NonNullable<TargetStanding['latestAttempt']>) => {
  const basis = {
    activationEpoch: attempt.activationEpoch,
    attemptId: GenerationAttemptIdSchema.make(attempt.id),
    configurationVersion: attempt.configurationVersion,
    invalidationSequenceSeen: attempt.invalidationSequenceSeen,
    state: attempt.state,
  };
  const reasoned = attempt.failureReason === undefined ? basis : { ...basis, failureReason: attempt.failureReason };
  const detail = decodeFailureDetail(attempt.failureDetail ?? null);
  return Predicate.isTagged(detail, 'Some') ? { ...reasoned, failureDetail: detail.value } : reasoned;
};

const historyOf = ({ attempts, invalidations, issuances }: TargetStanding['history']) => ({
  attempts: attempts.map(({ failureReason, generationSequence, id, startedAt, state }) => {
    const attempt = { attemptId: GenerationAttemptIdSchema.make(id), generationSequence, startedAt, state };
    return failureReason === undefined ? attempt : { ...attempt, failureReason };
  }),
  invalidations: invalidations.map(({ observedAt, owner, reason, recordedAt, sequence, subjectKey }) => {
    const signal = { observedAt, reason, recordedAt, sequence };
    const owned = owner === undefined ? signal : { ...signal, owner };
    return subjectKey === undefined ? owned : { ...owned, subjectKey: SubjectKeySchema.make(subjectKey) };
  }),
  issuances: issuances.map(({ activationEpoch, issuedAt, previousRevisionId, revisionId }) => {
    const issuance = { activationEpoch, issuedAt, revisionId: PublicationRevisionIdSchema.make(revisionId) };
    return previousRevisionId === undefined
      ? issuance
      : { ...issuance, previousRevisionId: PublicationRevisionIdSchema.make(previousRevisionId) };
  }),
});

const openRequestsOf = Effect.fn('StatusReads.openRequests')(function* openRequestsOf(
  transaction: ScopedTransactionExecutor,
  targetId: string,
  principalId: string,
) {
  const open = and(
    eq(refreshIntents.tenantId, transaction.scope.tenantId),
    eq(refreshIntents.targetId, targetId),
    inArray(refreshIntents.state, ['REQUESTED', 'UNRESOLVED']),
  );
  const [[all], listed] = yield* Effect.all(
    [
      transaction.select({ total: count() }).from(refreshIntents).where(open),
      transaction
        .select()
        .from(refreshIntents)
        .where(open)
        .orderBy(desc(refreshIntents.requestedAt), desc(refreshIntents.id))
        .limit(OPEN_REQUEST_LIMIT),
    ],
    { concurrency: 1 },
  ).pipe(withLifecyclePersistenceFailure);
  return {
    openRefreshRequests: listed.map(({ id, kind, requestedAt, requestedByPrincipalId, state }) => ({
      kind,
      refreshIntentId: RefreshIntentIdSchema.make(id),
      requestedAt: DateTime.fromDateUnsafe(requestedAt),
      requestedByCaller: requestedByPrincipalId === principalId,
      state,
    })),
    openRefreshRequestsOmitted: Math.max(0, (all?.total ?? 0) - listed.length),
  };
});

const latestWithdrawalOf = Effect.fn('StatusReads.withdrawal')(function* latestWithdrawalOf(
  transaction: ScopedTransactionExecutor,
  targetId: string,
) {
  const [withdrawal] = yield* transaction
    .select()
    .from(withdrawals)
    .where(and(eq(withdrawals.tenantId, transaction.scope.tenantId), eq(withdrawals.targetId, targetId)))
    .orderBy(desc(withdrawals.activationEpoch))
    .limit(1)
    .pipe(withLifecyclePersistenceFailure);
  if (withdrawal === undefined) {
    return Option.none();
  }
  const paths = yield* pathsOfWithdrawal(transaction, withdrawal.id);
  return Option.some({
    epoch: withdrawal.activationEpoch,
    paths: paths.map(pathEffectOf),
    state: withdrawal.state,
    withdrawalId: WithdrawalIdSchema.make(withdrawal.id),
  });
});

export const statusSummary = Effect.fn('StatusReads.summary')(function* statusSummary(
  transaction: ScopedTransactionExecutor,
  targetId: string,
  principalId: string,
) {
  const { summary, target } = yield* readTarget(transaction, targetId);
  const [standing, published, requests, withdrawal, observation] = yield* Effect.all(
    [
      traceOver(transaction).standing(targetId),
      publishedRevisionOf(transaction, targetId),
      openRequestsOf(transaction, targetId, principalId),
      latestWithdrawalOf(transaction, targetId),
      observeLatestAttempt(transaction, target),
    ],
    { concurrency: 1 },
  );
  const serving = servingOf(target, published, yield* trustedNow.pipe(Effect.orDie));
  const status = {
    ...requests,
    history: historyOf(standing.history),
    invalidationSequence: target.invalidationSequence,
    itemProblems: observation.coverage,
    serving: Predicate.isTagged(serving, 'Serve')
      ? { state: 'NOT_REFUSED_BY_STORED_STATE' as const }
      : { reason: serving.reason, state: 'REFUSED' as const },
    target: summary,
  };
  const retention = observation.report?.retention;
  const [issuance] = standing.history.issuances;
  const assessed = retention === undefined ? status : { ...status, retention };
  const issued =
    issuance === undefined
      ? assessed
      : {
          ...assessed,
          lastIssuance: {
            issuedAt: issuance.issuedAt,
            revisionId: PublicationRevisionIdSchema.make(issuance.revisionId),
          },
        };
  const attempted =
    standing.latestAttempt === undefined ? issued : { ...issued, latestAttempt: attemptOf(standing.latestAttempt) };
  const revision = standing.latestRevision;
  const revised =
    revision === undefined
      ? attempted
      : {
          ...attempted,
          latestRevision: {
            artifacts: revision.artifacts,
            evidence: revision.evidence,
            evidenceOmitted: revision.evidenceOmitted,
            issued: revision.issued,
            revisionId: PublicationRevisionIdSchema.make(revision.id),
          },
        };
  const withdrawn = Option.match(withdrawal, {
    onNone: () => revised,
    onSome: (effective) => ({ ...revised, withdrawal: effective }),
  });
  const unpublished: typeof StatusSummaryResponseContract.Type = withdrawn;
  if (published === undefined || standing.published === undefined) {
    return unpublished;
  }
  const current = {
    activationEpoch: standing.published.activationEpoch,
    configurationVersion: standing.published.configurationVersion,
    issuedAt: standing.published.issuedAt,
    itemCount: published.itemCount,
    receipt: standing.published.receipt,
    revisionId: PublicationRevisionIdSchema.make(standing.published.revisionId),
  };
  return {
    ...unpublished,
    published:
      published.validUntil === null
        ? current
        : { ...current, validUntil: DateTime.fromDateUnsafe(published.validUntil) },
  };
});
