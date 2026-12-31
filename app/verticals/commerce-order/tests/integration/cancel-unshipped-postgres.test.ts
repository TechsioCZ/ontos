import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Layer, Effect, Exit, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { CancelUnshippedPayloadSchema } from '../../shared/actions/cancel-unshipped.ts';
import { handleCancelUnshipped } from '../../src/actions/cancel-unshipped.action.ts';
import { orderCancellations } from '../../src/db/order-cancellations.ts';
import { directBundleHash, directOrderPersistence } from '../../src/services/direct-order-persistence.ts';
import type { ReadDispatch } from '../../src/services/order-cancellation.service.ts';
import { makeCancellationService, orderCancellationService } from '../../src/services/order-cancellation.service.ts';
import { orderDetailRows, orderStaffRecordsOf } from '../../src/services/order-staff-records.ts';
import { commercialScenario } from '../support/accepted-commercial.ts';
import { acceptedPricing } from '../support/accepted-pricing.ts';
import { directOrderInput, submissionFor } from '../support/direct-order.ts';
import { inScope, orderRecordsLayer } from '../support/order-records-database.ts';
import { moduleActor, verifiedScope } from '../support/verified-gateway-scope.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const uuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));
const actor = moduleActor('commerce-order');
const staff = (tenantId: string, legalEntityId: string) =>
  verifiedScope({
    authContextRef: 'session:staff',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'session',
    legalEntityId,
    tenantId,
  });

const tenUnits = Effect.fn('CancellationTest.tenUnits')(function* tenUnits(owner: ReturnType<typeof verifiedScope>) {
  const { commit, prepare } = yield* directOrderInput(owner);
  const original = prepare.bundle;
  const quantity = '10';
  const purchase = { ...original.purchase, lines: [{ ...original.purchase.lines[0], quantity }] as const };
  const bundle = {
    ...original,
    commercial: commercialScenario(purchase, 'card', original.orderCommitmentTime),
    purchase,
  };
  const bundleHash = yield* directBundleHash(bundle);
  const binding = { ...prepare.binding, bundleHash };
  const [item] = commit.proofs.items;
  const proofs = {
    ...commit.proofs,
    binding,
    items: [
      {
        ...item,
        assortment: { ...item.assortment, bundleHash },
        inventory: { ...item.inventory, bundleHash, quantity },
      },
    ] as const,
    payment: { ...commit.proofs.payment, bundleHash },
    pricing: acceptedPricing(bundle, binding),
  };
  return {
    commit: { ...commit, authority: { ...commit.authority, bundleHash }, binding, proofs },
    prepare: { binding, bundle },
  };
});

const protect = (observe: ReadDispatch) => (target: Parameters<ReadDispatch>[0]) =>
  observe(target).pipe(Effect.map((facts) => ({ ...facts, protectedThroughCommit: true })));

const confirmation =
  (scope: ReturnType<typeof staff>, request: typeof CancelUnshippedPayloadSchema.Type, readDispatch: ReadDispatch) =>
  (invocation: string, caller = scope, input = request, allowed = true) =>
    inScope(caller, (transaction) =>
      handleCancelUnshipped(input, {
        actionInvocationId: invocation,
        decideOwnAccess: () =>
          Effect.succeed({
            evidence: [],
            outcome: allowed ? 'ALLOWED' : 'DENIED',
            reasons: [{ code: allowed ? 'allow.granted' : 'deny.insufficient_grant' }],
            selectors: [],
          }),
        recordDataAccess: () => Effect.void,
        scope: caller,
        services: makeCancellationService(transaction, {
          fulfillment: protect(readDispatch),
          scope: caller,
        }),
      }),
    );

const race = (refresh: boolean) =>
  Effect.gen(function* test() {
    const tenantId = yield* uuid;
    const legalEntityId = yield* uuid;
    const owner = verifiedScope({ legalEntityId, tenantId }, { actor });
    const scope = staff(tenantId, legalEntityId);
    const { commit, prepare } = yield* tenUnits(owner);
    const preparationId = yield* uuid;
    const commitmentId = yield* uuid;
    const submission = yield* submissionFor(prepare.bundle);
    yield* inScope(owner, (tx) =>
      directOrderPersistence(tx, { operationId: preparationId, scope: owner }).receive(submission),
    );
    yield* inScope(owner, (tx) =>
      directOrderPersistence(tx, { operationId: preparationId, scope: owner })
        .prepare(prepare)
        .pipe(
          Effect.andThen(
            directOrderPersistence(tx, { operationId: preparationId, scope: owner }).record(commit.proofs),
          ),
        ),
    );
    const { result } = yield* inScope(owner, (tx) =>
      directOrderPersistence(tx, { operationId: commitmentId, scope: owner }).commit(commit),
    );
    const orderId = result.orderRef.resourceId;
    const detail = inScope(scope, (tx) => orderStaffRecordsOf(tx).byId(orderId));
    const before = yield* detail;
    expect(before).toMatchObject([{ record: { number: result.orderNumber, orderRef: result.orderRef } }]);
    const [line] = prepare.bundle.purchase.lines;
    const request = yield* Schema.decodeUnknownEffect(CancelUnshippedPayloadSchema)({
      confirmed: true,
      dispatchRevision: 'dispatch-1',
      lineId: line.lineId,
      orderId,
      previouslyCancelled: '0',
      quantity: '6',
      reason: 'Buyer request',
      shipped: '4',
      unit: line.unit,
    });
    let dispatch = { dispatchRevision: 'dispatch-1', shipped: '4', unit: line.unit };
    const observe: ReadDispatch = (target) => Effect.succeed({ ...target, ...dispatch });
    const read = (source?: ReadDispatch) => inScope(scope, (tx) => orderDetailRows(tx, orderId, line.lineId, source));
    const unknown = { cancelled: '0', status: 'UNKNOWN' };
    for (const source of [
      undefined,
      (target: Parameters<ReadDispatch>[0]) => Effect.succeed({ ...target, ...dispatch, unit: 'other' }),
    ]) {
      const [row] = yield* read(source);
      expect(row?.record.lines[0]).toHaveProperty('cancellationBalance', unknown);
    }
    expect(yield* read(observe)).toMatchObject([
      {
        record: {
          lines: [
            {
              cancellationBalance: {
                cancelled: '0',
                dispatchRevision: 'dispatch-1',
                remaining: '6',
                shipped: '4',
                status: 'KNOWN',
              },
              quantity: '10',
              unit: line.unit,
            },
          ],
        },
      },
    ]);
    const cancel = confirmation(scope, request, observe);
    if (refresh) {
      dispatch = { ...dispatch, dispatchRevision: 'dispatch-2', shipped: '5' };
      expect(yield* cancel('stale').pipe(Effect.flip)).toMatchObject({ code: 'confirmation_stale' });
      expect(yield* read(observe)).toMatchObject([
        {
          record: {
            lines: [
              {
                cancellationBalance: {
                  cancelled: '0',
                  dispatchRevision: 'dispatch-2',
                  remaining: '5',
                  shipped: '5',
                  status: 'KNOWN',
                },
                quantity: '10',
              },
            ],
          },
        },
      ]);
      const updated = { ...request, ...dispatch };
      expect(yield* cancel('too-many', scope, updated).pipe(Effect.flip)).toMatchObject({ code: 'quantity_invalid' });
      expect(yield* cancel('refreshed', scope, { ...updated, quantity: '5' })).toMatchObject({
        cancelled: '5',
        remaining: '0',
        shipped: '5',
      });
      return;
    }
    yield* inScope(scope, (tx) =>
      orderCancellationService(tx, scope).pipe(Effect.flatMap((service) => service.cancel(request, 'live'))),
    ).pipe(Effect.flip);
    yield* cancel('over', scope, { ...request, quantity: '7' }).pipe(Effect.flip);
    yield* cancel('read-only', scope, request, false).pipe(Effect.flip);
    yield* cancel('tenant', staff(yield* uuid, legalEntityId)).pipe(Effect.flip);
    yield* cancel('seller', staff(tenantId, yield* uuid)).pipe(Effect.flip);
    yield* cancel('line', scope, {
      ...request,
      lineId: CancelUnshippedPayloadSchema.fields.lineId.make('foreign'),
    }).pipe(Effect.flip);
    const outcomes = yield* Effect.all([Effect.exit(cancel('first')), Effect.exit(cancel('second'))], {
      concurrency: 2,
    });
    expect(outcomes.filter(Exit.isSuccess).map(({ value }) => value)).toMatchObject([
      { cancelled: '6', ordered: '10', remaining: '0', shipped: '4' },
    ]);
    yield* cancel('first').pipe(Effect.flip);
    const rows = yield* inScope(scope, (tx) => tx.select().from(orderCancellations));
    expect(rows).toMatchObject([
      {
        legalEntityId,
        lineId: line.lineId,
        orderId,
        principalId: scope.principalId,
        quantity: request.quantity,
        reason: request.reason,
        tenantId,
        unit: line.unit,
      },
    ]);
    expect(yield* detail).toEqual(before);
    expect((yield* read())[0]?.record.lines[0]).toHaveProperty('cancellationBalance', { ...unknown, cancelled: '6' });
    expect(yield* read(observe)).toMatchObject([
      {
        record: {
          lines: [
            {
              cancellationBalance: { cancelled: '6', remaining: '0', shipped: '4', status: 'KNOWN' },
              lastCancellation: { cancelled: '6', remaining: '0', shipped: '4' },
              lineId: line.lineId,
              quantity: '10',
              unit: line.unit,
            },
          ],
          number: result.orderNumber,
          orderRef: result.orderRef,
          payable: prepare.bundle.commercial.payable,
        },
      },
    ]);
  });

it.layer(Layer.merge(orderRecordsLayer({ makeTestDatabaseFromClient, makeTestPgClient }), standInDatabaseClock), {
  excludeTestServices: true,
  timeout: 120_000,
})((suite) => {
  suite.effect('serializes confirmations on one accepted line and preserves the original staff detail', () =>
    race(false),
  );
  suite.effect('refreshes dispatch before accepting a new confirmation for only five pieces', () => race(true));
});
