import type { OperationalScope } from '@app/core-runtime';
import { Layer, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  OrderTerminalNonCommitQuerySchema,
  OrderTerminalNonCommitSchema,
} from '../../shared/apis/order-commitment-state.ts';
import { orderCommitmentReadServices } from '../../src/api/order-commitment-read-support.ts';
import { directOrderInput, submissionFor } from '../support/direct-order.ts';
import { freshScope, request, uuid } from '../support/direct-order-database.ts';
import { inScope, OrderRecordsDatabase, orderRecordsLayer } from '../support/order-records-database.ts';
import { moduleActor, verifiedScope } from '../support/verified-gateway-scope.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const prepareGuest = Effect.gen(function* prepareGuest() {
  const scope = yield* freshScope;
  const { commit, prepare } = yield* directOrderInput(scope, 'GUEST');
  const input = yield* submissionFor(prepare.bundle);
  yield* request(scope, (store) => store.receive(input));
  yield* request(scope, (store) => store.prepare(prepare));
  const { attemptId, legalEntityId, submissionId, tenantId } = prepare.binding;
  const actor = moduleActor('payment');
  const payment = verifiedScope({ legalEntityId, tenantId }, { actor });
  const read = (purchaseCorrelationId: string = submissionId, caller: OperationalScope = payment) =>
    inScope(payment, (tx) =>
      Effect.gen(function* readClosure() {
        const service = yield* orderCommitmentReadServices(tx, caller, 'a'.repeat(64));
        const terminalNonCommit = yield* Schema.decodeUnknownEffect(OrderTerminalNonCommitQuerySchema)({
          attemptId,
          purchaseCorrelationId,
        });
        return yield* service.loadState({ terminalNonCommit });
      }),
    );
  return { actor, binding: prepare.binding, commit, payment, read, scope };
});

const closedGuestScenario = Effect.gen(function* closedGuest() {
  yield* TestClock.setTime(Date.parse('2026-12-27T00:00:00Z'));
  const { actor, binding, commit, payment, read, scope } = yield* prepareGuest;
  const { attemptId, legalEntityId, submissionId, tenantId } = binding;
  expect(yield* read()).toMatchObject({ attemptId, reason: 'ATTEMPT_OPEN' });
  expect(
    yield* inScope(payment, (tx) =>
      orderCommitmentReadServices(tx, payment, 'a'.repeat(64)).pipe(
        Effect.flatMap((service) => service.loadState({ direct: binding })),
      ),
    ).pipe(Effect.flip),
  ).toMatchObject({ code: 'read_handler_not_found' });
  yield* request(scope, (store) => store.fail(commit));
  expect(yield* read()).toMatchObject({ reason: 'NOT_CLOSED_AGAINST_LATE_COMMIT' });
  yield* request(scope, (store) => store.close({ binding, expectedRevision: 2 }));
  const closure = yield* read();
  expect(Schema.is(OrderTerminalNonCommitSchema.members[0])(closure)).toBe(true);
  expect(closure).toMatchObject({
    attemptId,
    closedRevision: 3,
    terminalNonCommitEvidenceRef: expect.stringMatching(/^order-closure:[a-f0-9]{64}$/u),
  });
  yield* TestClock.adjust('3 minutes');
  expect(yield* read()).toEqual(closure);
  expect(yield* read('submission-other')).toMatchObject({ attemptId, reason: 'ATTEMPT_NOT_FOUND' });
  const otherSeller = verifiedScope({ legalEntityId: yield* uuid, tenantId }, { actor });
  const otherTenant = verifiedScope({ legalEntityId, tenantId: yield* uuid }, { actor });
  const withPrincipal = verifiedScope({ legalEntityId, principalId: actor.principalId, tenantId }, { actor });
  for (const caller of [otherSeller, otherTenant, withPrincipal]) {
    expect(yield* read(submissionId, caller).pipe(Effect.flip)).toMatchObject({ code: 'read_handler_not_found' });
  }
  yield* TestClock.adjust('1 day');
  expect(yield* read()).toEqual(closure);
  const { admin } = yield* OrderRecordsDatabase;
  expect(
    yield* admin`select kind, revision from commerce_order.commitment_history
        where tenant_id = ${tenantId} and legal_entity_id = ${legalEntityId} and attempt_id = ${attemptId}
        order by revision`,
  ).toEqual([
    { kind: 'PREPARED', revision: 1 },
    { kind: 'PRECOMMIT_FAILED', revision: 2 },
    { kind: 'CANCELLED', revision: 3 },
  ]);
});

it.layer(Layer.merge(orderRecordsLayer({ makeTestDatabaseFromClient, makeTestPgClient }), standInDatabaseClock), {
  excludeTestServices: true,
  timeout: 120_000,
})((suite) => {
  suite.effect('Payment can replay only the exact frozen Guest closure after authority expires', () =>
    Effect.flatMap(Layer.build(TestClock.layer()), (clock) => closedGuestScenario.pipe(Effect.provideContext(clock))),
  );

  suite.effect('Payment cannot establish non-commit for an accepted Guest order', () =>
    Effect.gen(function* committedGuest() {
      const { binding, commit, read, scope } = yield* prepareGuest;
      yield* request(scope, (store) => store.record(commit.proofs));
      yield* request(scope, (store) => store.commit(commit));
      const result = yield* read();
      expect(Schema.is(OrderTerminalNonCommitSchema.members[1])(result)).toBe(true);
      expect(result).toMatchObject({
        attemptId: binding.attemptId,
        reason: 'ORDER_COMMITTED',
      });
    }),
  );
});
