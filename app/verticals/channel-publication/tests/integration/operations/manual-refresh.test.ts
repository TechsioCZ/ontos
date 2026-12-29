import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { OutboxWorkerTenantScope } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerTenantScopeView } from '@app/core-runtime/outbox/worker';
import { createActionCollector } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Effect, Layer, Option, Predicate, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CreateTargetPayloadSchema } from '../../../shared/operator-contracts.ts';
import { OutboxPayloadSchema } from '../../../shared/outbox/commerce-channel-publication-refresh-admitted-v1.ts';
import { requestManualRefreshAction } from '../../../src/actions/request-manual-refresh.action.ts';
import { ActivationEpochSchema } from '../../../src/domain/identifiers.ts';
import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import { targetDiagnosticsService } from '../../../src/services/target-diagnostics.service.ts';
import { targetOperationsService } from '../../../src/services/target-operations.service.ts';
import { handleBuildRevision } from '../../../src/workers/build-revision.worker.ts';
import { artifactOf, builtOf, makeLifecycleWorld, scopeFor, textBytes } from '../../support/lifecycle-world.fixture.ts';
import { feedContextPayload, operatorOwners } from '../../support/operator-owners.fixture.ts';
import { databaseOf } from '../../support/refresh-world.fixture.ts';
import { noRestoreHold } from '../../support/restore-hold.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import { systemActionsOf } from '../../support/system-actions.fixture.ts';

/*
 * A manual refresh from the operator Action's service to the build worker's delivery handler and back to the outcome Read
 * (#1743, #1739), over real Tenant transactions on PostgreSQL. The owners, the feed builder and Core's delivery claim are
 * test implementations.
 */

const MODULE_KEY = 'commerce.channel-publication';
const PRINCIPAL = '00000000-0000-4000-8000-0000000000d6';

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

it.layer(Layer.mergeAll(Digest.layerWebCrypto, NodeCrypto.layer, operatorOwners), { excludeTestServices: true })(
  (suite) => {
    suite.effect(
      'a requested refresh is built by the delivery of its message and its outcome names the issuance',
      () =>
        Effect.gen(function* manualRefresh() {
          const world = yield* makeLifecycleWorld;
          const tenantId = yield* uuid;
          const registration = { accountKey: tenantId, sourceKey: 'eshop-feed', targetCountry: 'CZ' };
          const payload = yield* feedContextPayload.pipe(
            Effect.flatMap((feed) => Schema.decodeUnknownEffect(CreateTargetPayloadSchema)({ ...feed, registration })),
          );
          const collector = () =>
            createActionCollector(
              requestManualRefreshAction.descriptor.domainEvents,
              MODULE_KEY,
              requestManualRefreshAction.descriptor.accessEvidencePolicy,
            );
          const requested = collector();
          const { refreshIntentId, targetId } = yield* world.inTenant(tenantId, (transaction) =>
            Effect.gen(function* request() {
              const operations = yield* targetOperationsService(transaction);
              const created = yield* operations.createTarget({
                collector: collector(),
                payload,
                principalId: PRINCIPAL,
              });
              const epoch = { expectedActivationEpoch: ActivationEpochSchema.make(0), targetId: created.targetId };
              yield* operations.activateFeed(collector(), { ...epoch, output: 'HEUREKA' }, PRINCIPAL);
              const answer = yield* operations.requestManualRefresh(
                requested,
                { expectedActivationEpoch: ActivationEpochSchema.make(1), targetId: created.targetId },
                PRINCIPAL,
                '00000000-0000-4000-8000-0000000000bb',
              );
              return { refreshIntentId: answer.refreshIntentId, targetId: created.targetId };
            }),
          );
          const outcomeOfRequest = world.inTenant(tenantId, (transaction) =>
            Effect.gen(function* read() {
              const reads = yield* targetDiagnosticsService(transaction, yield* scopeFor(tenantId), undefined, {
                groups: [],
              });
              return yield* reads.operationOutcome({ operation: { _tag: 'Refresh', refreshIntentId }, targetId });
            }),
          );
          expect(yield* outcomeOfRequest).toMatchObject({ issued: false, state: 'REQUESTED' });

          // The worker is given exactly what the request announced.
          const [collected] = requested.snapshot().outboxMessages;
          const announced = yield* Schema.decodeUnknownEffect(OutboxPayloadSchema)(collected?.message.payloadJson);
          const delivery = attestOutboxWorkerHandlerContext({
            attemptNumber: 1,
            claimId: yield* uuid,
            compositionRevision: 'a'.repeat(64),
            consumerModuleKey: MODULE_KEY,
            deliveryId: yield* uuid,
            domainEventId: yield* uuid,
            legalEntityScope: 'forbidden',
            messageId: yield* uuid,
            producerModuleKey: MODULE_KEY,
            tenantId,
            tenantSequenceNo: 1n,
            topic: 'commerce.channel-publication.refresh-admitted.v1',
            workerKey: 'commerce.channel-publication.build-revision',
          });
          const built = yield* builtOf([yield* artifactOf('heureka.xml', 'FEED', textBytes('<SHOP></SHOP>'))]);
          yield* handleBuildRevision(announced, delivery).pipe(
            Effect.provideContext(
              yield* Layer.build(
                Layer.mergeAll(
                  databaseOf(world),
                  passingScope,
                  systemActionsOf(world),
                  noRestoreHold,
                  Layer.succeed(OutputBuilders, { build: () => Effect.succeed(built) }),
                  NodeServices.layer,
                ),
              ),
            ),
          );
          const outcome = yield* outcomeOfRequest;
          expect(Predicate.isTagged(outcome, 'RefreshOutcome')).toBe(true);
          expect(outcome).toMatchObject({ issued: true, requestedByCaller: true, state: 'SATISFIED' });
        }),
      60_000,
    );
  },
);
