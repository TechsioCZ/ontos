import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, inArray } from 'drizzle-orm';
import { DateTime, Effect, Match, Schema } from 'effect';

import type { OperationOutcomeRequestContract } from '../../shared/diagnostic-contracts.ts';
import {
  configurationVersions,
  intentEvents,
  issuances,
  publicationRevisions,
  refreshIntents,
  withdrawals,
} from '../database/schema.ts';
import { GenerationAttemptIdSchema } from '../domain/identifiers.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { readTarget } from './target-summary.ts';
import { publishedRevisionOf } from './target-store.ts';
import type { TargetRow } from './target-store.ts';
import { pathEffectOf, pathsOfWithdrawal } from './withdrawal-paths.ts';

/*
 * What became of one recorded operation of a target (#1743, #1744), so a caller who lost a reply can read the stored
 * facts instead of repeating the change. An accepted request and its effect are stated apart.
 */

const notFound = { _tag: 'NotFound' as const };

const activationOutcome = Effect.fn('OutcomeRead.activation')(function* activationOutcome(
  transaction: ScopedTransactionExecutor,
  targetId: string,
  activationEpoch: number,
  principalId: string,
) {
  const { tenantId } = transaction.scope;
  const [event] = yield* transaction
    .select()
    .from(intentEvents)
    .where(
      and(
        eq(intentEvents.tenantId, tenantId),
        eq(intentEvents.targetId, targetId),
        eq(intentEvents.activationEpoch, activationEpoch),
        inArray(intentEvents.kind, ['ACTIVATED', 'RECOVERED']),
      ),
    )
    .orderBy(intentEvents.recordedAt)
    .limit(1)
    .pipe(withLifecyclePersistenceFailure);
  if (event === undefined) {
    return notFound;
  }
  const issued = yield* transaction
    .select({ revisionId: issuances.revisionId })
    .from(issuances)
    .where(
      and(
        eq(issuances.tenantId, tenantId),
        eq(issuances.targetId, targetId),
        eq(issuances.activationEpoch, activationEpoch),
      ),
    )
    .limit(1)
    .pipe(withLifecyclePersistenceFailure);
  return {
    _tag: 'ActivationOutcome' as const,
    issuedInEpoch: issued.length > 0,
    recordedAt: DateTime.fromDateUnsafe(event.recordedAt),
    requestedByCaller: event.actorPrincipalId === principalId,
  };
});

const configurationOutcome = Effect.fn('OutcomeRead.configuration')(function* configurationOutcome(
  transaction: ScopedTransactionExecutor,
  target: TargetRow,
  version: number,
  principalId: string,
) {
  const { tenantId } = transaction.scope;
  const [row] = yield* transaction
    .select()
    .from(configurationVersions)
    .where(
      and(
        eq(configurationVersions.tenantId, tenantId),
        eq(configurationVersions.targetId, target.id),
        eq(configurationVersions.version, version),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
  if (row === undefined) {
    return notFound;
  }
  const published = yield* publishedRevisionOf(transaction, target.id);
  return {
    _tag: 'ConfigurationOutcome' as const,
    effective: target.currentConfigurationVersion === version,
    publishedOnIt: published?.configurationVersion === version,
    recordedAt: DateTime.fromDateUnsafe(row.createdAt),
    requestedByCaller: row.createdByPrincipalId === principalId,
  };
});

const refreshOutcome = Effect.fn('OutcomeRead.refresh')(function* refreshOutcome(
  transaction: ScopedTransactionExecutor,
  targetId: string,
  refreshIntentId: string,
  principalId: string,
) {
  const { tenantId } = transaction.scope;
  const [intent] = yield* transaction
    .select()
    .from(refreshIntents)
    .where(
      and(
        eq(refreshIntents.tenantId, tenantId),
        eq(refreshIntents.targetId, targetId),
        eq(refreshIntents.id, refreshIntentId),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
  if (intent === undefined) {
    return notFound;
  }
  const attemptId = intent.satisfiedByAttemptId;
  const issued =
    attemptId === null
      ? []
      : yield* transaction
          .select({ revisionId: issuances.revisionId })
          .from(publicationRevisions)
          .innerJoin(
            issuances,
            and(
              eq(issuances.tenantId, publicationRevisions.tenantId),
              eq(issuances.revisionId, publicationRevisions.id),
            ),
          )
          .where(and(eq(publicationRevisions.tenantId, tenantId), eq(publicationRevisions.attemptId, attemptId)))
          .limit(1)
          .pipe(withLifecyclePersistenceFailure);
  const state = yield* Schema.decodeUnknownEffect(
    Schema.Literals(['REJECTED', 'REQUESTED', 'SATISFIED', 'UNRESOLVED']),
  )(intent.state).pipe(Effect.orDie);
  const outcome = {
    _tag: 'RefreshOutcome' as const,
    issued: issued.length > 0,
    recordedAt: DateTime.fromDateUnsafe(intent.requestedAt),
    requestedByCaller: intent.requestedByPrincipalId === principalId,
    state,
  };
  return attemptId === null ? outcome : { ...outcome, attemptId: GenerationAttemptIdSchema.make(attemptId) };
});

const withdrawalOutcome = Effect.fn('OutcomeRead.withdrawal')(function* withdrawalOutcome(
  transaction: ScopedTransactionExecutor,
  targetId: string,
  withdrawalId: string,
  principalId: string,
) {
  const [withdrawal] = yield* transaction
    .select()
    .from(withdrawals)
    .where(
      and(
        eq(withdrawals.tenantId, transaction.scope.tenantId),
        eq(withdrawals.targetId, targetId),
        eq(withdrawals.id, withdrawalId),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
  if (withdrawal === undefined) {
    return notFound;
  }
  const state = yield* Schema.decodeUnknownEffect(Schema.Literals(['ACCEPTED', 'COMPLETE', 'PARTIALLY_VERIFIED']))(
    withdrawal.state,
  ).pipe(Effect.orDie);
  const paths = yield* pathsOfWithdrawal(transaction, withdrawalId);
  return {
    _tag: 'WithdrawalOutcome' as const,
    epoch: withdrawal.activationEpoch,
    paths: paths.map(pathEffectOf),
    recordedAt: DateTime.fromDateUnsafe(withdrawal.requestedAt),
    requestedByCaller: withdrawal.requestedByPrincipalId === principalId,
    state,
  };
});

export const operationOutcome = Effect.fn('OutcomeRead.operation')(function* operationOutcome(
  transaction: ScopedTransactionExecutor,
  { operation, targetId }: typeof OperationOutcomeRequestContract.Type,
  principalId: string,
) {
  const { target } = yield* readTarget(transaction, targetId);
  return yield* Match.valueTags(operation, {
    Activation: ({ activationEpoch }) => activationOutcome(transaction, targetId, activationEpoch, principalId),
    Configuration: ({ configurationVersion }) =>
      configurationOutcome(transaction, target, configurationVersion, principalId),
    Refresh: ({ refreshIntentId }) => refreshOutcome(transaction, targetId, refreshIntentId, principalId),
    Withdrawal: ({ withdrawalId }) => withdrawalOutcome(transaction, targetId, withdrawalId, principalId),
  });
});
