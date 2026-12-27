import { DateTime, Effect, Option, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { readGatewayCustomerAction } from '../../src/api/gateway-customer-action.read.ts';
import { readGatewayReturnStatus } from '../../src/api/gateway-return-status.read.ts';
import { customerActionOf } from '../../src/persistence/psp-dispatch-read-persistence.ts';
import type { PspDispatchReadPersistence } from '../../src/persistence/psp-dispatch-read-persistence.ts';
import { paymentUnavailable } from '../../shared/domain/payment-unavailable.ts';

const operationId = '0f8b5c1e-3a2d-4c7b-9e1f-5a6b7c8d9e0f';
const paymentId = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const returnToken = 'AbCdEfGhIjKlMnOpQrStUv';

const persistenceWith = (overrides: Partial<PspDispatchReadPersistence>): PspDispatchReadPersistence => ({
  selectCustomerAction: () => Effect.succeed(Option.none()),
  selectReconciliationDebt: () => Effect.succeed({ nextAfterOperationId: Option.none(), rows: [] }),
  selectReturnStatus: () => Effect.succeed(Option.none()),
  ...overrides,
});

it.effect('#1156 The customer redirect is returned exactly as the persistence answers it', () =>
  Effect.gen(function* customerRedirect() {
    const seen: unknown[] = [];
    const result = yield* readGatewayCustomerAction(
      { operationId, paymentId },
      persistenceWith({
        selectCustomerAction: (query) => {
          seen.push(query);
          return Effect.succeed(
            Option.some({ redirectUrl: 'https://checkout.stripe.test/c/pay/cs_1', status: 'REDIRECT_AVAILABLE' }),
          );
        },
      }),
    );
    expect(result).toEqual({ redirectUrl: 'https://checkout.stripe.test/c/pay/cs_1', status: 'REDIRECT_AVAILABLE' });
    expect(seen).toEqual([{ operationId, paymentId }]);
  }),
);

it.effect('#1156 A customer action without a provider acknowledgement carries no redirect URL', () =>
  Effect.gen(function* awaitingProvider() {
    const result = yield* readGatewayCustomerAction(
      { operationId, paymentId },
      persistenceWith({ selectCustomerAction: () => Effect.succeed(Option.some({ status: 'AWAITING_PROVIDER' })) }),
    );
    expect(result).toEqual({ status: 'AWAITING_PROVIDER' });
    expect('redirectUrl' in result).toBe(false);
  }),
);

it.effect('#1156 An operation outside the trusted scope is a typed not-found', () =>
  Effect.gen(function* customerNotFound() {
    const failure = yield* Effect.flip(readGatewayCustomerAction({ operationId, paymentId }, persistenceWith({})));
    expect(Predicate.isTagged(failure, 'ReadHandlerNotFound')).toBe(true);
  }),
);

it.effect('#1156 A failed customer action read is typed unavailable', () =>
  Effect.gen(function* customerUnavailable() {
    const failure = yield* Effect.flip(
      readGatewayCustomerAction(
        { operationId, paymentId },
        persistenceWith({ selectCustomerAction: () => Effect.fail(paymentUnavailable('read failed')) }),
      ),
    );
    expect(Predicate.isTagged(failure, 'ReadHandlerUnavailable')).toBe(true);
  }),
);

it.effect('#1157 A return token outside the trusted scope is a typed not-found', () =>
  Effect.gen(function* returnNotFound() {
    const failure = yield* Effect.flip(readGatewayReturnStatus({ returnToken }, persistenceWith({})));
    expect(Predicate.isTagged(failure, 'ReadHandlerNotFound')).toBe(true);
  }),
);

it.effect('#1157 The return status reports only the Payment-owned outcome and dispatch state', () =>
  Effect.gen(function* returnStatus() {
    const seen: unknown[] = [];
    const result = yield* readGatewayReturnStatus(
      { returnToken },
      persistenceWith({
        selectReturnStatus: (token) => {
          seen.push(token);
          return Effect.succeed(Option.some({ dispatchState: 'ACKNOWLEDGED', outcome: 'PENDING' }));
        },
      }),
    );
    expect(result).toEqual({ dispatchState: 'ACKNOWLEDGED', outcome: 'PENDING' });
    expect(seen).toEqual([returnToken]);
  }),
);

it.effect('#1157 A failed return status read is typed unavailable', () =>
  Effect.gen(function* returnUnavailable() {
    const failure = yield* Effect.flip(
      readGatewayReturnStatus(
        { returnToken },
        persistenceWith({ selectReturnStatus: () => Effect.fail(paymentUnavailable('read failed')) }),
      ),
    );
    expect(Predicate.isTagged(failure, 'ReadHandlerUnavailable')).toBe(true);
  }),
);

it('#2166 #2196 Only the original acknowledged redirect is available before its exclusive deadline', () => {
  const preparedAt = new Date('2026-11-12T10:00:00.000Z');
  const row = {
    customerRedirectUrl: 'https://checkout.stripe.test/c/pay/cs_1',
    kind: 'COLLECT',
    method: 'ONLINE_GATEWAY',
    outcome: 'PENDING',
    preparedAt,
    providerFamily: 'STRIPE',
    replayExpiresAt: new Date('2026-11-13T10:00:00.000Z'),
    requestBody: null,
    state: 'ACKNOWLEDGED',
  };
  const at = (offset: number) => DateTime.makeUnsafe(preparedAt.getTime() + offset);
  const original = {
    expiresAt: '2026-11-12T10:30:00.000Z',
    redirectUrl: row.customerRedirectUrl,
    startsAt: preparedAt.toISOString(),
    status: 'REDIRECT_AVAILABLE',
  };
  expect(customerActionOf(row, at(0))).toEqual(original);
  expect(customerActionOf(row, at(1_799_999))).toEqual(original);
  for (const offset of [-1, 1_800_000, 1_800_001]) {
    expect(customerActionOf(row, at(offset))).toEqual({ status: 'NOT_AVAILABLE' });
  }
  const shorter = {
    ...row,
    requestBody: new TextEncoder().encode(`expires_at=${preparedAt.getTime() / 1000 + 60}`),
  };
  expect(customerActionOf(shorter, at(59_999))).toEqual({ ...original, expiresAt: '2026-11-12T10:01:00.000Z' });
  expect(customerActionOf(shorter, at(60_000))).toEqual({ status: 'NOT_AVAILABLE' });
  expect(customerActionOf({ ...row, preparedAt: null }, at(0))).toEqual({ status: 'NOT_AVAILABLE' });
  expect(customerActionOf({ ...row, outcome: 'EFFECT_CONFIRMED' }, at(0))).toEqual({ status: 'NOT_AVAILABLE' });
  expect(customerActionOf({ ...row, method: 'BANK_TRANSFER_ADVANCE', state: null }, at(2_000_000))).toEqual({
    status: 'AWAITING_PROVIDER',
  });
});
