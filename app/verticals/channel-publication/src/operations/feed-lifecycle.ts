import type { ActionCollectorMethods, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, count, desc, eq, gte, notExists, sql } from 'drizzle-orm';
import { DateTime, Effect, Match } from 'effect';

import type {
  ActivateFeedPayloadSchema,
  AttestRegistrationReleasePayloadSchema,
  DeactivateFeedPayloadSchema,
  RecoverTargetPayloadSchema,
  RequestManualRefreshPayloadSchema,
} from '../../shared/operator-contracts.ts';
import {
  ActivationEpochConflict,
  FeedReactivationRefused,
  RegistrationNotHeld,
  TargetNotActive,
  TargetNotAFeed,
  TargetOutputMismatch,
  TargetStillActive,
} from '../../shared/operator-errors.ts';
import {
  generationAttempts,
  intentEvents,
  publicationTargets,
  recipientOfferKeys,
  recipientRegistrationClaims,
  refreshIntents,
} from '../database/schema.ts';
import { ActivationEpochSchema, PublicationTargetIdSchema } from '../domain/identifiers.ts';
import { RefreshIntentIdSchema } from '../../shared/operator-contracts.ts';
import { BusinessIntentKeys } from '../domain/intent.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { withdrawalOver } from '../lifecycle/withdrawal.ts';
import type { withdrawalDomainEvents } from '../lifecycle/withdrawal.ts';
import { storeContextEvidence, verifyDeclaredContext } from './context-verification.ts';
import { requestRefresh } from './refresh-request.ts';
import type { refreshRequestedDomainEvents } from './refresh-request.ts';
import { claimsOfTarget, contextOfTarget, lockTarget, publishedRevisionOf } from './target-store.ts';
import type { TargetRow } from './target-store.ts';

/*
 * The intent to publish (#1721, #1737, #1741, #1743). Every operation names the activation epoch it was decided on, so
 * a request made before a withdrawal can never revive the target, and only an activation opens a new epoch. None of them
 * issues anything: an activated or recovered target is built and checked like any other, and an accepted request is not
 * an issuance.
 */

type RefreshCollector = ActionCollectorMethods<typeof refreshRequestedDomainEvents>;

const requireEpoch = (target: TargetRow, expected: number) =>
  target.activationEpoch === expected
    ? Effect.void
    : Effect.fail(new ActivationEpochConflict({ code: 'activation_epoch_conflict' }));

const requireFeed = (target: TargetRow) =>
  target.output === 'SITEMAP' ? Effect.fail(new TargetNotAFeed({ code: 'target_is_not_a_feed' })) : Effect.void;

const requireOutput = (target: TargetRow, declared: string) =>
  requireFeed(target).pipe(
    Effect.andThen(
      target.output === declared
        ? Effect.void
        : Effect.fail(new TargetOutputMismatch({ code: 'target_output_conflict' })),
    ),
  );

/** Opens the next epoch: the event that records it first, as the database requires, then the target. */
const openEpoch = Effect.fn('FeedLifecycle.openEpoch')(function* openEpoch(
  transaction: ScopedTransactionExecutor,
  target: TargetRow,
  kind: 'ACTIVATED' | 'RECOVERED',
  principalId: string,
) {
  const { tenantId } = transaction.scope;
  const evidence = yield* contextOfTarget(target).pipe(Effect.flatMap(verifyDeclaredContext));
  const epoch = ActivationEpochSchema.make(target.activationEpoch + 1);
  const key = BusinessIntentKeys.activation(PublicationTargetIdSchema.make(target.id), epoch);
  yield* transaction
    .insert(intentEvents)
    .values({
      activationEpoch: epoch,
      actorPrincipalId: principalId,
      businessIntentKey: key,
      kind,
      targetId: target.id,
      tenantId,
    })
    .pipe(withLifecyclePersistenceFailure);
  yield* transaction
    .update(publicationTargets)
    .set({ activationEpoch: epoch, intentState: 'ACTIVE', version: sql`${publicationTargets.version} + 1` })
    .where(and(eq(publicationTargets.tenantId, tenantId), eq(publicationTargets.id, target.id)))
    .pipe(withLifecyclePersistenceFailure);
  yield* storeContextEvidence(transaction, target.id, evidence);
  return { epoch, key };
});

const holdsRegistration = (transaction: ScopedTransactionExecutor, targetId: string) =>
  claimsOfTarget(transaction, targetId).pipe(Effect.map((claims) => claims.some((claim) => claim.state === 'HELD')));

export const activateFeed = Effect.fn('TargetOperations.activateFeed')(function* activateFeed(
  transaction: ScopedTransactionExecutor,
  collector: RefreshCollector,
  { expectedActivationEpoch, output, targetId }: typeof ActivateFeedPayloadSchema.Type,
  principalId: string,
) {
  const target = yield* lockTarget(transaction, targetId);
  yield* requireOutput(target, output);
  yield* requireEpoch(target, expectedActivationEpoch);
  if (target.intentState === 'ACTIVE') {
    return { activationEpoch: expectedActivationEpoch, outcome: 'ALREADY_ACTIVE' as const };
  }
  if (!(yield* holdsRegistration(transaction, target.id))) {
    return yield* new RegistrationNotHeld({ code: 'registration_not_held' });
  }
  const { epoch, key } = yield* openEpoch(transaction, target, 'ACTIVATED', principalId);
  const refreshIntentId = yield* requestRefresh(transaction, collector, {
    activationEpoch: epoch,
    businessIntentKey: key,
    kind: 'CONFIGURATION',
    principalId,
    targetId: target.id,
  });
  return { activationEpoch: epoch, outcome: 'ACTIVATED' as const, refreshIntentId };
});

/** The operator's Publication Withdrawal. The withdrawal itself decides about a stale or repeated epoch. */
export const deactivateFeed = Effect.fn('TargetOperations.deactivateFeed')(function* deactivateFeed(
  transaction: ScopedTransactionExecutor,
  collector: ActionCollectorMethods<typeof withdrawalDomainEvents>,
  { expectedActivationEpoch, output, targetId }: typeof DeactivateFeedPayloadSchema.Type,
  principalId: string,
) {
  const target = yield* lockTarget(transaction, targetId);
  yield* requireOutput(target, output);
  const withdrawn = yield* withdrawalOver(transaction).recordAndAnnounce(collector, {
    actorPrincipalId: principalId,
    epoch: expectedActivationEpoch,
    targetId,
  });
  return Match.value(withdrawn).pipe(
    Match.tag('NotWithdrawn', ({ reason }) => ({ outcome: 'NOT_WITHDRAWN' as const, reason })),
    Match.tag('AlreadyWithdrawn', ({ epoch, withdrawalId }) => ({
      activationEpoch: epoch,
      outcome: 'ALREADY_WITHDRAWN' as const,
      withdrawalId,
    })),
    Match.tag('Withdrawn', ({ epoch, withdrawalId }) => ({
      activationEpoch: epoch,
      outcome: 'WITHDRAWN' as const,
      withdrawalId,
    })),
    Match.exhaustive,
  );
});

/**
 * The manual request of this epoch that no attempt has taken yet. The next build answers it, and that build also
 * answers whoever asks again meanwhile, so asking again records and announces nothing.
 */
const pendingManualRequest = Effect.fn('FeedLifecycle.pendingManualRequest')(function* pendingManualRequest(
  transaction: ScopedTransactionExecutor,
  target: TargetRow,
) {
  const { tenantId } = transaction.scope;
  const takenBy = transaction
    .select({ id: generationAttempts.id })
    .from(generationAttempts)
    .where(
      and(
        eq(generationAttempts.tenantId, tenantId),
        eq(generationAttempts.targetId, target.id),
        gte(generationAttempts.startedAt, refreshIntents.requestedAt),
      ),
    );
  const [pending] = yield* transaction
    .select({ id: refreshIntents.id })
    .from(refreshIntents)
    .where(
      and(
        eq(refreshIntents.tenantId, tenantId),
        eq(refreshIntents.targetId, target.id),
        eq(refreshIntents.activationEpoch, target.activationEpoch),
        eq(refreshIntents.kind, 'MANUAL'),
        eq(refreshIntents.state, 'REQUESTED'),
        notExists(takenBy),
      ),
    )
    .orderBy(desc(refreshIntents.requestedAt))
    .limit(1)
    .pipe(withLifecyclePersistenceFailure);
  return pending === undefined ? undefined : RefreshIntentIdSchema.make(pending.id);
});

export const requestManualRefresh = Effect.fn('TargetOperations.requestManualRefresh')(function* manualRefresh(
  transaction: ScopedTransactionExecutor,
  collector: RefreshCollector,
  { expectedActivationEpoch, targetId }: typeof RequestManualRefreshPayloadSchema.Type,
  principalId: string,
  requestId: string,
) {
  const target = yield* lockTarget(transaction, targetId);
  yield* requireFeed(target);
  yield* requireEpoch(target, expectedActivationEpoch);
  if (target.intentState !== 'ACTIVE') {
    return yield* new TargetNotActive({ code: 'target_not_active' });
  }
  // The target is locked, so two requests cannot both find none pending.
  const refreshIntentId =
    (yield* pendingManualRequest(transaction, target)) ??
    (yield* requestRefresh(transaction, collector, {
      activationEpoch: target.activationEpoch,
      businessIntentKey: BusinessIntentKeys.manualRefresh(targetId, expectedActivationEpoch, requestId),
      kind: 'MANUAL',
      principalId,
      targetId: target.id,
    }));
  return { activationEpoch: expectedActivationEpoch, outcome: 'REQUESTED' as const, refreshIntentId };
});

/** Whether an attempt holds the target now, and whether the published revision is what the target asks for now. */
const standingOfWork = Effect.fn('FeedLifecycle.standingOfWork')(function* standingOfWork(
  transaction: ScopedTransactionExecutor,
  target: TargetRow,
) {
  const [[running], revision] = yield* Effect.all(
    [
      transaction
        .select({ leaseExpiresAt: generationAttempts.leaseExpiresAt })
        .from(generationAttempts)
        .where(
          and(
            eq(generationAttempts.tenantId, transaction.scope.tenantId),
            eq(generationAttempts.targetId, target.id),
            eq(generationAttempts.state, 'RUNNING'),
          ),
        )
        .pipe(withLifecyclePersistenceFailure),
      publishedRevisionOf(transaction, target.id),
    ],
    { concurrency: 1 },
  );
  const now = DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.orDie));
  return {
    current:
      revision !== undefined &&
      revision.activationEpoch === target.activationEpoch &&
      revision.configurationVersion === target.currentConfigurationVersion &&
      revision.invalidationSequenceSeen >= target.invalidationSequence &&
      (revision.validUntil === null || revision.validUntil.getTime() > now),
    inProgress: running !== undefined && running.leaseExpiresAt.getTime() > now,
  };
});

/**
 * Takes up work whose outcome the operator does not know. What actually happened is read first: an attempt still at work
 * is left alone and a published revision that is already current is not rebuilt. Recovery never activates a feed; only a
 * withdrawn sitemap, a standard output, is authorized again here.
 */
export const recoverTarget = Effect.fn('TargetOperations.recoverTarget')(function* recoverTarget(
  transaction: ScopedTransactionExecutor,
  collector: RefreshCollector,
  { expectedActivationEpoch, targetId }: typeof RecoverTargetPayloadSchema.Type,
  principalId: string,
  requestId: string,
) {
  const target = yield* lockTarget(transaction, targetId);
  yield* requireEpoch(target, expectedActivationEpoch);
  const request = (epoch: number, businessIntentKey: string) =>
    requestRefresh(transaction, collector, {
      activationEpoch: epoch,
      businessIntentKey,
      kind: 'MANUAL',
      principalId,
      targetId: target.id,
    });
  if (target.intentState !== 'ACTIVE') {
    if (target.intentState === 'NEVER_ACTIVATED') {
      return yield* new TargetNotActive({ code: 'target_not_active' });
    }
    if (target.output !== 'SITEMAP') {
      return yield* new FeedReactivationRefused({ code: 'target_lifecycle_withdrawn' });
    }
    const { epoch, key } = yield* openEpoch(transaction, target, 'RECOVERED', principalId);
    const refreshIntentId = yield* request(epoch, key);
    return { activationEpoch: epoch, outcome: 'REAUTHORIZED' as const, refreshIntentId };
  }
  const { current, inProgress } = yield* standingOfWork(transaction, target);
  if (inProgress) {
    return { activationEpoch: expectedActivationEpoch, outcome: 'IN_PROGRESS' as const };
  }
  if (current) {
    return { activationEpoch: expectedActivationEpoch, outcome: 'ALREADY_CURRENT' as const };
  }
  const refreshIntentId = yield* request(
    target.activationEpoch,
    BusinessIntentKeys.manualRefresh(targetId, expectedActivationEpoch, requestId),
  );
  return { activationEpoch: expectedActivationEpoch, outcome: 'REFRESH_REQUESTED' as const, refreshIntentId };
});

/**
 * Releases the registration of a withdrawn or never activated feed on the operator's attestation that the recipient no
 * longer reads it for this target, with the offer ids the target held there, so another target can take both.
 */
export const attestRegistrationRelease = Effect.fn('TargetOperations.attestRegistrationRelease')(function* release(
  transaction: ScopedTransactionExecutor,
  { attestationRef, targetId }: typeof AttestRegistrationReleasePayloadSchema.Type,
  principalId: string,
) {
  const { tenantId } = transaction.scope;
  const target = yield* lockTarget(transaction, targetId);
  yield* requireFeed(target);
  if (target.intentState === 'ACTIVE') {
    return yield* new TargetStillActive({ code: 'target_lifecycle_active' });
  }
  const claims = yield* claimsOfTarget(transaction, target.id);
  if (claims.length === 0) {
    return yield* new RegistrationNotHeld({ code: 'registration_not_held' });
  }
  if (claims.every((claim) => claim.state !== 'HELD')) {
    return { outcome: 'ALREADY_RELEASED' as const, releasedOfferKeys: 0 };
  }
  const releasedAt = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
  yield* transaction
    .update(recipientRegistrationClaims)
    .set({
      attestedByPrincipalId: principalId,
      releaseAttestationRef: attestationRef,
      releasedAt,
      state: 'RELEASED',
    })
    .where(
      and(
        eq(recipientRegistrationClaims.tenantId, tenantId),
        eq(recipientRegistrationClaims.targetId, target.id),
        eq(recipientRegistrationClaims.state, 'HELD'),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
  const heldKeys = and(
    eq(recipientOfferKeys.tenantId, tenantId),
    eq(recipientOfferKeys.targetId, target.id),
    eq(recipientOfferKeys.state, 'HELD'),
  );
  const [held] = yield* transaction
    .select({ total: count() })
    .from(recipientOfferKeys)
    .where(heldKeys)
    .pipe(withLifecyclePersistenceFailure);
  yield* transaction
    .update(recipientOfferKeys)
    .set({ releasedAt, state: 'RELEASED' })
    .where(heldKeys)
    .pipe(withLifecyclePersistenceFailure);
  return { outcome: 'RELEASED' as const, releasedOfferKeys: held?.total ?? 0 };
});
