import { loadActiveApplicationComposition, trustedNow, withTrustedClock } from '@app/core-runtime';
import { ActiveApplicationCompositionService } from '@app/core-runtime/outbox/worker';
import { and, eq } from 'drizzle-orm';
import { DateTime, Duration, Effect, Layer, Option, Schedule, Schema } from 'effect';

import { ChannelPublicationDatabase } from '../database/client.ts';
import { publicationTargets } from '../database/schema.ts';
import { PublicationTargetIdSchema, PublicationTenantIdSchema } from '../domain/identifiers.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import { contained } from './contained.ts';
import { refreshFactsOf } from './facts.ts';
import { OwnerAdmission } from './owner-admission.ts';
import { DUE_AGE_WARNING_MS, SCHEDULER_TICK_MS, SIGNAL_CHECK_MS, dueSlotOf } from './policy.ts';
import { inTenantLogContext } from './request-identity-seam.ts';
import { RestoreHold } from './restore-hold.ts';
import { intakeChangeSignals, signalFeedTargetsOf } from './signals.ts';
import { statedConfig } from './stated-config.ts';
import { RefreshSystemActions } from './system-actions.ts';
import { refreshSchedulerWorkload, signalIntakeWorkload } from './system-workloads.ts';
import { inTenantTransaction } from './tenant-transaction.ts';
import { continueUnadmitted } from './unadmitted.ts';

/*
 * The refresh scheduler (#1738): the module's own loop in its worker process, on the precedent of the Payment
 * reconciliation driver; the platform has no scheduler. For every Tenant the deployment names, it takes in change
 * signals (or, where owners answer only inside a claimed delivery, has the integration admit one that does), sees which active targets are due and runs the registered admission Action for each under the Tenant's
 * enrolled refresh-scheduler workload. It decides nothing itself: the Action decides again under the target's lock. A
 * Tenant that is not named or not enrolled is never scheduled, and a Tenant held for a restore (`restore-hold.ts`) is
 * not scheduled at all: no signal is taken in and nothing is admitted. Every reason for doing nothing is logged.
 */

const MODULE_ID = 'commerce.channel-publication';
/** The most admissions asked for one Tenant in one tick, so one Tenant's backlog does not starve the others. */
const ADMISSIONS_PER_TICK = 20;
/** The Tenants to schedule, as a JSON array of their ids. It names no secret. */
const TENANTS_VARIABLE = 'ONTOS_CHANNEL_PUBLICATION_SCHEDULER_TENANTS';

const TenantsSchema = PublicationTenantIdSchema.pipe(Schema.Array, Schema.fromJsonString);

interface Deployment {
  readonly appId: string;
  readonly buildMarker: string;
}

/** The target's due occasion now, if it has one. */
const dueOf = (transaction: LifecycleTransaction, now: number) =>
  Effect.fn('RefreshScheduler.dueOf')(function* dueOfTarget(target: typeof publicationTargets.$inferSelect) {
    const { facts } = yield* refreshFactsOf(transaction, target);
    const slot = dueSlotOf(facts, now);
    if (slot === undefined) {
      return Option.none();
    }
    return Option.some({
      overdue: facts.nextDueAt !== undefined && now - facts.nextDueAt > DUE_AGE_WARNING_MS,
      sellingLegalEntityId: target.sellingLegalEntityId ?? undefined,
      since: facts.nextDueAt ?? 0,
      slot: slot.slot,
      targetId: target.id,
    });
  });

/** The active targets of the Tenant that are due now, the longest overdue first, and how many are long overdue. */
export const dueTargetsOf = Effect.fn('RefreshScheduler.due')(function* dueTargetsOf(
  transaction: LifecycleTransaction,
) {
  const targets = yield* transaction
    .select()
    .from(publicationTargets)
    .where(
      and(eq(publicationTargets.tenantId, transaction.scope.tenantId), eq(publicationTargets.intentState, 'ACTIVE')),
    )
    .orderBy(publicationTargets.id)
    .pipe(withLifecyclePersistenceFailure);
  const now = DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.orDie));
  const found = yield* Effect.forEach(targets, dueOf(transaction, now), { concurrency: 1 });
  const due = found.flatMap(Option.toArray);
  return {
    due: due.toSorted((left, right) => left.since - right.since),
    overdue: due.filter(({ overdue }) => overdue).length,
  };
});

/** Asks the admission Action for one due target; one refused admission does not stop the rest. */
const admitDue = Effect.fn('RefreshScheduler.admit')(function* admitDue(
  {
    compositionRevision,
    minute,
    tenantId,
  }: { readonly compositionRevision: string; readonly minute: number; readonly tenantId: string },
  {
    sellingLegalEntityId,
    slot,
    targetId,
  }: { readonly sellingLegalEntityId: string | undefined; readonly slot: string; readonly targetId: string },
) {
  const idempotencyKey = `channel-publication.refresh:${targetId}:${slot}:${minute}`;
  const target = PublicationTargetIdSchema.make(targetId);
  const owners = yield* OwnerAdmission;
  if (Option.isSome(owners)) {
    yield* owners.value.admit({ compositionRevision, idempotencyKey, sellingLegalEntityId, tenantId }, target);
    return;
  }
  const actions = yield* RefreshSystemActions;
  yield* actions.admitScheduledRefresh({ idempotencyKey, tenantId }, { targetId: target });
});

/**
 * The admissions of one tick. With more due targets than one tick asks for, the window moves each minute, so a target
 * whose admission keeps failing never keeps the others waiting.
 */
const windowOf = <Value>(due: readonly Value[], minute: number): readonly Value[] => {
  if (due.length <= ADMISSIONS_PER_TICK) {
    return due;
  }
  const start = (minute * ADMISSIONS_PER_TICK) % due.length;
  return [...due.slice(start), ...due.slice(0, start)].slice(0, ADMISSIONS_PER_TICK);
};

/**
 * The change signals of one Tenant. Where owners are asked only inside a claimed delivery, the Tenant's integration
 * admits one check per feed and interval, and that delivery takes the signals in.
 */
const takeInSignals = Effect.fn('RefreshScheduler.signals')(function* takeInSignals({
  compositionRevision,
  tenantId,
}: {
  readonly compositionRevision: string;
  readonly tenantId: string;
}) {
  const owners = yield* OwnerAdmission;
  if (Option.isNone(owners)) {
    return yield* intakeChangeSignals(tenantId);
  }
  const actions = yield* RefreshSystemActions;
  yield* actions.enrolled(signalIntakeWorkload, tenantId);
  const slot = Math.floor(DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.orDie)) / SIGNAL_CHECK_MS);
  const feeds = yield* inTenantTransaction(tenantId, signalFeedTargetsOf);
  return yield* Effect.forEach(
    feeds,
    (speakers) =>
      contained(
        Effect.firstSuccessOf(
          speakers.map(({ sellingLegalEntityId, targetId }) =>
            owners.value.admit(
              {
                compositionRevision,
                idempotencyKey: `channel-publication.signals:${targetId}:${slot}`,
                sellingLegalEntityId: sellingLegalEntityId ?? undefined,
                signalsOnly: true,
                tenantId,
              },
              PublicationTargetIdSchema.make(targetId),
            ),
          ),
        ),
        'A change signal check was not admitted',
      ).pipe(Effect.annotateLogs({ targetIds: speakers.map(({ targetId }) => targetId) })),
    { concurrency: 1, discard: true },
  );
});

/** One Tenant of one tick. Signal intake failing does not stop admissions. */
const scheduleTenant = Effect.fn('RefreshScheduler.tenant')(function* scheduleTenant(input: {
  readonly compositionRevision: string;
  readonly tenantId: string;
}) {
  const { compositionRevision, tenantId } = input;
  // While a restore is being reconciled, asking would only record requests no worker may answer.
  if (yield* (yield* RestoreHold).holds(tenantId)) {
    yield* Effect.logWarning('Scheduling is held until the restore of the Tenant is reconciled');
    return;
  }
  yield* contained(takeInSignals({ compositionRevision, tenantId }), 'Change signals could not be taken in');
  // Without the enrollment nothing is read for admission; the Action checks it again for every target.
  const actions = yield* RefreshSystemActions;
  yield* actions.enrolled(refreshSchedulerWorkload, tenantId);
  const { due, overdue } = yield* inTenantTransaction(tenantId, dueTargetsOf);
  if (overdue > 0) {
    yield* Effect.logWarning('Publication targets are long overdue').pipe(Effect.annotateLogs({ overdue }));
  }
  // Two replicas in one minute state the same key; the Action's own record of the occasion is what makes it once.
  const minute = Math.floor(DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.orDie)) / 60_000);
  yield* Effect.forEach(
    windowOf(due, minute),
    (target) =>
      contained(
        admitDue({ compositionRevision, minute, tenantId }, target).pipe(
          Effect.tapError(() => (target.overdue ? continueUnadmitted(tenantId, target) : Effect.void)),
        ),
        'A due refresh was not admitted',
      ).pipe(Effect.annotateLogs({ targetId: target.targetId })),
    { concurrency: 1, discard: true },
  );
});

/** Says why a tick did nothing, so a deployment that schedules nothing is never silent. */
const idle = <const Outcome extends string>(outcome: Outcome, message: string) =>
  Effect.logWarning(message).pipe(Effect.as(outcome));

/**
 * One tick. Without named Tenants or an approved release of this build it schedules nothing and says why.
 */
export const schedulerTick = Effect.fn('RefreshScheduler.tick')(function* schedulerTick(deployment: Deployment) {
  const authority = yield* ActiveApplicationCompositionService;
  const named = yield* statedConfig(TENANTS_VARIABLE);
  if (Option.isNone(named)) {
    return yield* idle('NOT_CONFIGURED', `Scheduled refresh is off: ${TENANTS_VARIABLE} names no Tenants`);
  }
  const { composition } = yield* loadActiveApplicationComposition(authority);
  const approved = composition.modules.find(({ moduleId }) => moduleId === MODULE_ID);
  if (
    approved === undefined ||
    approved.deployment.appId !== deployment.appId ||
    approved.deployment.buildMarker !== deployment.buildMarker
  ) {
    return yield* idle('RELEASE_NOT_APPROVED', 'Scheduled refresh is held: this build is not the approved release');
  }
  const tenants = yield* Schema.decodeEffect(TenantsSchema)(named.value);
  // No Core operation surrounds a tick, so it names the module's own database as its clock.
  const { executor } = yield* ChannelPublicationDatabase;
  yield* Effect.forEach(
    tenants,
    (tenantId) =>
      contained(
        scheduleTenant({ compositionRevision: composition.revision, tenantId }),
        'A Tenant could not be scheduled',
      ).pipe(withTrustedClock(executor), inTenantLogContext(tenantId)),
    { concurrency: 1, discard: true },
  );
  return 'TICKED' as const;
});

/** The loop: one tick per interval for the lifetime of the worker's scope; a failed tick is logged and repeated. */
export const refreshSchedulerLive = (deployment: Deployment) =>
  Layer.effectDiscard(
    contained(schedulerTick(deployment), 'A refresh scheduler tick failed').pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(SCHEDULER_TICK_MS))),
      Effect.delay(Duration.millis(SCHEDULER_TICK_MS)),
      Effect.forkScoped,
    ),
  );
