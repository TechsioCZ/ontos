import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Predicate, Schema } from 'effect';
import { expect, it, rs } from 'effect-rstest';

import { CommitDirectSchema } from '../../shared/domain/direct-order.ts';
import { OrderCommitmentRejected } from '../../shared/domain/order-commitment.ts';
import { commitOrderAction } from '../../src/actions/commit-order.action.ts';
import { requiresPurchaseRecovery } from '../../src/services/order-authorization-overlay.ts';
import { ApprovalOwnerGateway } from '../../src/services/approval-owner-gateway.ts';
import type { OrderCommitmentServices } from '../../src/services/order-commitment.service.ts';
import { commerceOrderRegistration } from '../../vertical.registration.ts';
import { directOrderInput } from '../support/direct-order.ts';
import { verifiedScope } from '../support/verified-gateway-scope.ts';

const scope = verifiedScope();
const principal = {
  authBindingId: scope.authBindingId,
  authContextRef: 'better-auth-session:direct-order',
  authMethod: 'session',
  legalEntityId: scope.legalEntityId,
  principalId: scope.principalId,
  tenantId: scope.tenantId,
} as const;
const orderRef = {
  moduleId: 'commerce.order',
  resourceId: 'order:opaque',
  resourceType: 'commerce.order.order',
  tenantId: principal.tenantId,
} as const;
const receipt = { orderNumber: '0000000041', orderRef, revision: 2, status: 'COMMITTED' } as const;
const unreachable = () => Effect.die('Unexpected owner operation');
const setup = Effect.fn('DirectOrderActionTest.setup')(function* setup(mode: 'allowed' | 'denied' | 'rejected') {
  const { commit } = yield* directOrderInput(scope);
  const payload = yield* Schema.encodeEffect(Schema.toCodecJson(CommitDirectSchema))(commit);
  let first = true;
  const commitDirect = rs.fn<OrderCommitmentServices['commitDirect']>((input) => {
    expect(input).toEqual(commit);
    if (mode === 'rejected') {
      return Effect.fail(new OrderCommitmentRejected({ code: 'order_commitment_conflict', reason: 'Invalid binding' }));
    }
    const response = { first, result: receipt };
    first = false;
    return Effect.succeed(response);
  });
  const services: OrderCommitmentServices = {
    cancel: unreachable,
    commit: unreachable,
    commitDirect,
    completeConsumption: unreachable,
    completePreparation: unreachable,
    direct: () => ({
      close: unreachable,
      commit: unreachable,
      fail: unreachable,
      outcome: unreachable,
      prepare: unreachable,
      receive: unreachable,
      record: unreachable,
      stopSubmission: unreachable,
      submissionOutcome: unreachable,
    }),
    loadWork: unreachable,
    prepare: unreachable,
    reconcile: unreachable,
    recordPrecommitFailure: unreachable,
    recordProofSet: unreachable,
    revalidate: unreachable,
  };
  const harness = yield* makeActionTestHarness({
    access: mode === 'denied' ? 'denied' : 'allowed',
    onOwnerAuthorization: () => 'allowed',
    onOwnerReplayAuthorization: (input) => (requiresPurchaseRecovery(input) ? 'denied' : 'allowed'),
    ownerRegistration: commerceOrderRegistration,
    services: [bindActionTestServices(commitOrderAction, services)],
  });
  const run = (idempotencyKey: string) =>
    harness.runtime.runAction({
      payload,
      principal,
      registration: commitOrderAction,
      savedReply: 'answer',
      transport: { correlationId: 'direct-order', idempotencyKey },
    });
  return { commitDirect, run, snapshot: harness.snapshot };
});

it.layer(Layer.mergeAll(NodeCrypto.layer, Layer.mock(ApprovalOwnerGateway, {}), UnrecordedStaffWritersLive))(
  (suite) => {
    suite.effect(
      'publishes only the first direct acceptance and returns only the receipt on a fresh invocation of the same purchase',
      () =>
        Effect.gen(function* acceptDirectOrder() {
          const { run, snapshot } = yield* setup('allowed');
          expect(yield* run('commit:1')).toEqual(receipt);
          const payload = {
            eventId: 'accepted:order:opaque',
            legalEntityId: principal.legalEntityId,
            orderRef,
            version: 'commerce.order.accepted.v1',
          };
          const [accepted] = snapshot().committed;
          expect(accepted?.evidence.domainEvents).toHaveLength(1);
          expect(accepted?.evidence.domainEvents[0]?.eventType).toBe(payload.version);
          expect(accepted?.evidence.domainEvents[0]?.payloadJson).toEqual(payload);
          expect(accepted?.evidence.outboxMessages).toEqual([
            {
              domainEventIndex: 0,
              message: { payloadJson: payload, producerModuleKey: 'commerce.order', topic: 'commerce.order.accepted' },
            },
          ]);
          expect(yield* run('commit:2')).toEqual(receipt);
          const [, retry] = snapshot().committed;
          expect(retry?.evidence.domainEvents).toEqual([]);
          expect(retry?.evidence.outboxMessages).toEqual([]);
        }),
    );

    suite.effect('withholds the saved receipt when the replay overlay denies the identical direct request', () =>
      Effect.gen(function* refuseReplay() {
        const { commitDirect, run, snapshot } = yield* setup('allowed');
        expect(yield* run('commit:1')).toEqual(receipt);
        expect(Predicate.isTagged(yield* Effect.flip(run('commit:1')), 'ActionPermissionDenied')).toBe(true);
        expect(commitDirect).toHaveBeenCalledOnce();
        expect(snapshot().committed).toHaveLength(1);
      }),
    );
    for (const [mode, tag] of [
      ['denied', 'ActionPermissionDenied'],
      ['rejected', 'OrderCommitmentRejected'],
    ] as const) {
      suite.effect(`releases nothing when the direct commit is ${mode}`, () =>
        Effect.gen(function* refuseDirectOrder() {
          const { commitDirect, run, snapshot } = yield* setup(mode);
          expect(Predicate.isTagged(yield* Effect.flip(run('commit:1')), tag)).toBe(true);
          if (mode === 'denied') {
            expect(commitDirect).not.toHaveBeenCalled();
          }
          expect(snapshot().committed.flatMap(({ evidence }) => evidence.domainEvents)).toEqual([]);
          expect(snapshot().committed.flatMap(({ evidence }) => evidence.outboxMessages)).toEqual([]);
        }),
      );
    }
  },
);
