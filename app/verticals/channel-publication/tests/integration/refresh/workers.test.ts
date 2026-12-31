import { OutboxWorkerTenantScope } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerHandlerContext, OutboxWorkerTenantScopeView } from '@app/core-runtime/outbox/worker';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Effect, Exit, Layer, Option, Predicate, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import { WithdrawalIdSchema } from '../../../shared/lifecycle-identifiers.ts';
import { RefreshIntentIdSchema } from '../../../shared/operator-contracts.ts';
import { ActivationEpochSchema, PublicationTargetIdSchema } from '../../../src/domain/identifiers.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import { OwnerAdmission } from '../../../src/refresh/owner-admission.ts';
import type { OwnerAdmissionRun } from '../../../src/refresh/owner-admission.ts';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import { StorefrontRouteProbeUnavailable } from '../../../src/lifecycle/withdrawal.ts';
import { PublicPathProbeUnavailable } from '../../../src/serving/public-path-probe.ts';
import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import type { BuildOutcome } from '../../../src/ports/output-builder.ts';
import { holdText, noRestoreHold, restoreHoldOf } from '../../support/restore-hold.fixture.ts';
import type { RestoreHoldLayer } from '../../support/restore-hold.fixture.ts';
import { handleBuildRevision } from '../../../src/workers/build-revision.worker.ts';
import { handleConfirmWithdrawal } from '../../../src/workers/confirm-withdrawal.worker.ts';
import { makeLifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { testEvidence, testOwnerPorts } from '../../support/owner-ports.fixture.ts';
import { admit, candidate, confirmingOwners, databaseOf, refreshCrypto } from '../../support/refresh-world.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import { systemActionsOf } from '../../support/system-actions.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * The two delivery handlers (#1739, #1737, #1741) against PostgreSQL. Core's Tenant scope is a test implementation that
 * only runs the phase; the claim checks it makes in production are Core's own and are not proven here.
 */

const S = '"channel_publication"';

const passingScope = Layer.succeed(OutboxWorkerTenantScope, {
  run: (context, observe) =>
    observe({
      completionPublisher: { publish: () => Effect.die('completion belongs to Core delivery') },
      readOriginalActionInvocation: () => Effect.succeed(Option.none()),
      readWorkloadPrincipalEligibility: () => Effect.die('not used by this worker'),
      routineInvoker: { invoke: () => Effect.die('not used by this worker') },
      tenantId: context.tenantId,
    } satisfies OutboxWorkerTenantScopeView),
});

const contextOf = Effect.fnUntraced(function* contextOf(target: SeededTarget, workerKey: string, topic: string) {
  return attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: yield* uuid,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: 'commerce.channel-publication',
    deliveryId: yield* uuid,
    domainEventId: yield* uuid,
    legalEntityScope: 'forbidden',
    messageId: yield* uuid,
    producerModuleKey: 'commerce.channel-publication',
    tenantId: target.tenantId,
    tenantSequenceNo: 1n,
    topic,
    workerKey,
  }) satisfies OutboxWorkerHandlerContext;
});

const workerInputs = (world: LifecycleWorld, outcome: BuildOutcome, hold: RestoreHoldLayer = noRestoreHold) =>
  Layer.mergeAll(
    confirmingOwners,
    databaseOf(world),
    passingScope,
    StorefrontRouteProbeUnavailable,
    PublicPathProbeUnavailable,
    systemActionsOf(world),
    hold,
    Layer.succeed(OutputBuilders, { build: () => Effect.succeed(outcome) }),
  );

it.layer(Layer.merge(refreshCrypto, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'builds on a delivery of an admitted refresh, and checks a withdrawal also while the Tenant is held for a restore',
    () =>
      Effect.gen(function* deliveries() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* admit(world, target);

        const activationEpoch = ActivationEpochSchema.make(1);
        const targetId = PublicationTargetIdSchema.make(target.targetId);
        const data = { activationEpoch, intentId: RefreshIntentIdSchema.make(yield* uuid), targetId };
        const refresh = yield* contextOf(
          target,
          'commerce.channel-publication.build-revision',
          'commerce.channel-publication.refresh-admitted.v1',
        );
        yield* handleBuildRevision({ data }, refresh).pipe(
          Effect.provideContext(yield* Layer.build(workerInputs(world, yield* candidate(true)))),
        );
        const revisions = world
          .select(Count, `SELECT count(*)::int AS n FROM ${S}.published_revision WHERE target_id = $1`, [
            target.targetId,
          ])
          .pipe(Effect.map(([row]) => row?.n));
        expect(yield* revisions).toBe(1);

        yield* world.withdraw(target);
        const withdrawal = yield* contextOf(
          target,
          'commerce.channel-publication.confirm-withdrawal',
          'commerce.channel-publication.withdrawal-requested.v1',
        );
        const requested = { data: { activationEpoch, targetId, withdrawalId: WithdrawalIdSchema.make(yield* uuid) } };
        // The hold never stops the proof that a withdrawal took effect: the delivery completes and is not deferred.
        const confirmed = yield* handleConfirmWithdrawal(requested, withdrawal).pipe(
          Effect.provideContext(
            yield* Layer.build(workerInputs(world, yield* candidate(true), restoreHoldOf(holdText(target.tenantId)))),
          ),
          Effect.exit,
        );
        expect(Exit.isSuccess(confirmed)).toBe(true);
      }),
    60_000,
  );

  suite.effect(
    'takes in the signals of the named target under the delivery on a signal check, and builds nothing',
    () =>
      Effect.gen(function* signalCheck() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        const refresh = yield* contextOf(
          target,
          'commerce.channel-publication.build-revision',
          'commerce.channel-publication.refresh-admitted.v1',
        );
        const asked: string[] = [];
        const owners = testOwnerPorts({
          changes: {
            changesSince: ({ owner, scope }) =>
              OwnerReadAuthority.pipe(
                Effect.map((caller) => {
                  asked.push(`${owner}:${scope}:${Option.getOrUndefined(caller)?._tag ?? 'NOBODY'}`);
                  return {
                    _tag: 'Usable' as const,
                    evidence: testEvidence(owner),
                    value: { resume: OpaqueCursorSchema.make(`${owner}-${scope}`), signals: [] },
                  };
                }),
              ),
          },
        });
        const data = {
          activationEpoch: ActivationEpochSchema.make(1),
          ownerAdmitted: true as const,
          signalsOnly: true as const,
          targetId: PublicationTargetIdSchema.make(target.targetId),
        };
        yield* handleBuildRevision({ data }, refresh).pipe(
          Effect.provideContext(yield* Layer.build(Layer.merge(workerInputs(world, yield* candidate(true)), owners))),
        );

        expect(asked).toContain('CONTENT:STOREFRONT:Delivery');
        expect(asked).toContain('CATALOG:TENANT:Delivery');
        expect(asked.every((read) => read.endsWith(':Delivery'))).toBe(true);
        const attempts = yield* world.select(
          Count,
          `SELECT count(*)::int AS n FROM ${S}.generation_attempt WHERE target_id = $1`,
          [target.targetId],
        );
        expect(attempts[0]?.n).toBe(0);
      }),
    60_000,
  );

  suite.effect(
    'defers a request that arrives while another build of the target runs, so it is read again shortly',
    () =>
      Effect.gen(function* busyDelivery() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* admit(world, target);
        yield* world.startAttempt(target);

        const data = {
          activationEpoch: ActivationEpochSchema.make(1),
          intentId: RefreshIntentIdSchema.make(yield* uuid),
          targetId: PublicationTargetIdSchema.make(target.targetId),
        };
        const refresh = yield* contextOf(
          target,
          'commerce.channel-publication.build-revision',
          'commerce.channel-publication.refresh-admitted.v1',
        );
        const deferred = yield* handleBuildRevision({ data }, refresh).pipe(
          Effect.provideContext(yield* Layer.build(workerInputs(world, yield* candidate(true)))),
          Effect.flip,
        );
        expect(Predicate.isTagged(deferred, 'OutboxWorkerDeferred')).toBe(true);
      }),
    60_000,
  );

  suite.effect(
    'has the integration admit a request nobody admitted at once, and builds nothing from it',
    () =>
      Effect.gen(function* requestedAdmission() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* admit(world, target);
        const refresh = yield* contextOf(
          target,
          'commerce.channel-publication.build-revision',
          'commerce.channel-publication.refresh-admitted.v1',
        );
        const admitted = yield* Ref.make<readonly (OwnerAdmissionRun & { readonly targetId: string })[]>([]);
        const owners = Option.some({
          admit: (run: OwnerAdmissionRun, targetId: string) =>
            Ref.update(admitted, (runs) => [...runs, { ...run, targetId }]),
        });
        const data = {
          activationEpoch: ActivationEpochSchema.make(1),
          intentId: RefreshIntentIdSchema.make(yield* uuid),
          targetId: PublicationTargetIdSchema.make(target.targetId),
        };
        const outcome = yield* candidate(true);
        const deliver = Effect.fnUntraced(function* deliver(hold: RestoreHoldLayer) {
          const inputs = yield* Layer.build(workerInputs(world, outcome, hold));
          return yield* handleBuildRevision({ data }, refresh).pipe(
            Effect.provideService(OwnerAdmission, owners),
            Effect.provideContext(inputs),
          );
        });

        // While the Tenant is held for a restore nothing is asked for.
        yield* deliver(restoreHoldOf(holdText(target.tenantId)));
        expect(yield* Ref.get(admitted)).toEqual([]);

        yield* deliver(noRestoreHold);
        expect(yield* Ref.get(admitted)).toEqual([
          {
            compositionRevision: refresh.compositionRevision,
            idempotencyKey: `channel-publication.requested:${refresh.deliveryId}`,
            targetId: target.targetId,
            tenantId: target.tenantId,
          },
        ]);
        const attempts = yield* world.select(
          Count,
          `SELECT count(*)::int AS n FROM ${S}.generation_attempt WHERE target_id = $1`,
          [target.targetId],
        );
        expect(attempts[0]?.n).toBe(0);
      }),
    60_000,
  );
});
