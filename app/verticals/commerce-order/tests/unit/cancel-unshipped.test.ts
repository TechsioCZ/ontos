import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { CancelUnshippedPayloadSchema } from '../../shared/actions/cancel-unshipped.ts';
import { cancelUnshippedAction, handleCancelUnshipped } from '../../src/actions/cancel-unshipped.action.ts';
import { cancellationBalance } from '../../src/services/order-cancellation.service.ts';

const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000001',
    authContextRef: 'session:staff',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'session',
    legalEntityId: '30000000-0000-4000-8000-000000000001',
    principalId: '40000000-0000-4000-8000-000000000001',
    tenantId: '20000000-0000-4000-8000-000000000001',
  }),
  correlationId: 'cancellation',
};
const line = {
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  lineId: CancelUnshippedPayloadSchema.fields.lineId.make('line-1'),
  orderId: CancelUnshippedPayloadSchema.fields.orderId.make('order-1'),
  tenantId: scope.tenantId,
};
const original = { quantity: '10', unit: 'pcs' };
const dispatch = { ...line, dispatchRevision: 'shipment-4', protectedThroughCommit: true, shipped: '4', unit: 'pcs' };
const request = Schema.decodeUnknownSync(CancelUnshippedPayloadSchema)({
  ...dispatch,
  confirmed: true,
  previouslyCancelled: '0',
  quantity: '6',
  reason: 'Buyer request',
});
const balance = (change = {}, prior = '0', facts = {}) =>
  cancellationBalance({ ...request, ...change }, line, original, prior, { ...dispatch, ...facts });

it('requires explicit confirmation, reason and a positive decimal', () => {
  for (const change of [
    { confirmed: false },
    { reason: ' ' },
    { quantity: '0.00' },
    { quantity: '-1' },
    { quantity: '1e2' },
  ]) {
    expect(Schema.is(CancelUnshippedPayloadSchema)({ ...request, ...change })).toBe(false);
  }
});

it.effect('keeps the original ten and rejects repeated or stale confirmation', () =>
  Effect.gen(function* test() {
    const result = yield* balance();
    expect(result).toEqual({
      cancelled: '6',
      lineId: CancelUnshippedPayloadSchema.fields.lineId.make('line-1'),
      ordered: '10',
      orderId: CancelUnshippedPayloadSchema.fields.orderId.make('order-1'),
      remaining: '0',
      shipped: '4',
      unit: 'pcs',
    });
    expect((yield* Effect.flip(balance({}, result.cancelled))).code).toBe('confirmation_stale');
    expect((yield* Effect.flip(balance({ quantity: '7' }))).code).toBe('quantity_invalid');
    expect((yield* Effect.flip(balance({ unit: 'm' }))).code).toBe('quantity_invalid');
    expect((yield* balance({ quantity: '0.0000000000000001' })).cancelled).toBe('0.0000000000000001');
    const fifth = { dispatchRevision: 'shipment-5', shipped: '5' };
    expect((yield* Effect.flip(balance({}, '0', fifth))).code).toBe('confirmation_stale');
    expect((yield* Effect.flip(balance(fifth, '0', fifth))).code).toBe('quantity_invalid');
    expect((yield* balance({ ...fifth, quantity: '5' }, '0', fifth)).remaining).toBe('0');
    expect((yield* balance({ previouslyCancelled: '0.1', quantity: '0.2' }, '0.1')).remaining).toBe('5.7');
  }),
);

it.effect('refuses unprotected, unverifiable and foreign Fulfillment evidence', () =>
  Effect.gen(function* test() {
    for (const facts of [
      { protectedThroughCommit: false },
      { shipped: 'unknown' },
      { tenantId: 'other' },
      { legalEntityId: 'other' },
      { orderId: 'other' },
      { lineId: 'other' },
      { unit: 'm' },
    ]) {
      expect((yield* Effect.flip(balance({}, '0', facts))).code).toBe('cancellation_unavailable');
    }
  }),
);

it.effect('checks effective staff run access on this Order for direct calls', () =>
  Effect.gen(function* test() {
    const { descriptor } = cancelUnshippedAction;
    expect(descriptor.accessDeclaration).toMatchObject({
      key: 'commerce.order.order.cancel.unshipped',
      modes: ['run', 'propose'],
    });
    expect(descriptor.accessTarget?.(request, scope)).toEqual({ moduleKey: 'commerce.order', recordKey: line.orderId });
    expect(descriptor.legalEntityScope).toBe('required');
    expect(descriptor.idempotency).toBe('required');
    let writes = 0;
    const context: Parameters<typeof handleCancelUnshipped>[1] = {
      actionInvocationId: 'invocation',
      decideOwnAccess: ({ carrier, target }) => {
        expect(carrier.accessDeclaration).toEqual(descriptor.accessDeclaration);
        expect(target?.recordKey).toBe(line.orderId);
        return Effect.succeed({
          evidence: [],
          outcome: 'ALLOWED',
          reasons: [{ code: 'allow.granted' }],
          selectors: [],
        });
      },
      recordDataAccess: (event) => {
        expect(event.targetResourceId).toBe(line.orderId);
        return Effect.void;
      },
      scope,
      services: {
        cancel: (input, id) => {
          expect(id).toBe('invocation');
          writes += 1;
          return cancellationBalance(input, line, original, '0', dispatch);
        },
      },
    };
    for (const authMethod of ['system', 'api_key', 'support_impersonation'] as const) {
      yield* Effect.flip(handleCancelUnshipped(request, { ...context, scope: { ...scope, authMethod } }));
    }
    const { authenticationNamespaceId: staff, ...customer } = scope;
    expect(staff).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
    yield* Effect.flip(handleCancelUnshipped(request, { ...context, scope: customer }));
    for (const outcome of ['DENIED', 'NEEDS_APPROVAL', 'UNAVAILABLE'] as const) {
      yield* Effect.flip(
        handleCancelUnshipped(request, {
          ...context,
          decideOwnAccess: () =>
            Effect.succeed({ evidence: [], outcome, reasons: [{ code: 'deny.insufficient_grant' }], selectors: [] }),
        }),
      );
    }
    expect(writes).toBe(0);
    yield* handleCancelUnshipped(request, context);
    expect(writes).toBe(1);
  }),
);
