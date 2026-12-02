import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { makePaymentTermRetirementSettlementLedger } from '../../src/integrations/customer-payment-term-retirement-settlement.ts';
import type { PaymentTermRetirementSettlementRecord } from '../../src/integrations/customer-payment-term-retirement-settlement.ts';

const ref = {
  moduleId: 'payment.term-catalog',
  resourceId: '00000000-0000-4000-8000-000000000001',
  resourceType: 'payment.term-catalog.payment-term',
  tenantId: '00000000-0000-4000-8000-000000000002',
} as const;
const scope = {
  authBindingId: '00000000-0000-4000-8000-000000000003',
  authContextRef: 'ledger',
  authMethod: 'session',
  correlationId: 'ledger',
  principalId: '00000000-0000-4000-8000-000000000004',
  tenantId: ref.tenantId,
} as const;
const record = (
  reservationRef: string,
  resourceId: string = ref.resourceId,
): PaymentTermRetirementSettlementRecord => ({
  aborted: false,
  attemptId: `attempt-${reservationRef}`,
  attemptScope: { ...scope },
  effectiveAt: '2030-01-01T00:00:00.000Z',
  equivalentPaymentTermRefs: [{ ...ref, resourceId }],
  invocationId: `invocation-${reservationRef}`,
  paymentTermRef: ref,
  reason: 'ledger',
  reservationRef: Option.some(reservationRef),
  settled: false,
});

it.effect('forgetting an entry never deletes the entry a retry recorded for the same key', () =>
  Effect.gen(function* compareAndDelete() {
    const ledger = yield* makePaymentTermRetirementSettlementLedger(8);
    const first = record('a');
    const retry = record('b');
    yield* ledger.record('key', first);
    yield* ledger.record('key', retry);
    yield* ledger.forget('key', first);
    expect(yield* ledger.recall('key')).toEqual(Option.some(retry));
    yield* ledger.forget('key', retry);
    expect(yield* ledger.recall('key')).toEqual(Option.none());
  }),
);

it.effect('a full ledger evicts only settled entries to admit a new reservation', () =>
  Effect.gen(function* evictsSettledOnly() {
    const ledger = yield* makePaymentTermRetirementSettlementLedger(2);
    const done = record('a');
    const open = record('b');
    yield* ledger.record('done', done);
    yield* ledger.record('open', open);
    yield* ledger.settle('done', done);
    expect(yield* ledger.admit('new')).toBe(true);
    expect(yield* ledger.recall('done')).toEqual(Option.none());
    expect(yield* ledger.recall('open')).toEqual(Option.some(open));
  }),
);

it.effect('a full ledger refuses a new reservation and never drops an unsettled entry', () =>
  Effect.gen(function* failClosedWhenFull() {
    const ledger = yield* makePaymentTermRetirementSettlementLedger(2);
    yield* ledger.record('one', record('a'));
    yield* ledger.record('two', record('b'));
    expect(yield* ledger.admit('three')).toBe(false);
    // A key that already has an entry may be admitted again: it replaces nothing else.
    expect(yield* ledger.admit('one')).toBe(true);
    expect(yield* ledger.recall('one')).toEqual(Option.some(record('a')));
    expect(yield* ledger.recall('two')).toEqual(Option.some(record('b')));
  }),
);

it.effect('a later attempt clears its own entry and every aborted entry of the tenant on the same terms only', () =>
  Effect.gen(function* releasable() {
    const ledger = yield* makePaymentTermRetirementSettlementLedger(8);
    const own = record('own');
    const abortedOther = record('aborted');
    const liveOther = record('live');
    const abortedElsewhere = record('elsewhere', '00000000-0000-4000-8000-0000000000ff');
    yield* ledger.record(`${ref.tenantId}:mine`, own);
    yield* ledger.record(`${ref.tenantId}:aborted`, abortedOther);
    yield* ledger.record(`${ref.tenantId}:live`, liveOther);
    yield* ledger.record(`${ref.tenantId}:elsewhere`, abortedElsewhere);
    yield* ledger.abort(`${ref.tenantId}:aborted`, abortedOther);
    yield* ledger.abort(`${ref.tenantId}:elsewhere`, abortedElsewhere);
    const cleared = yield* ledger.releasable(ref.tenantId, `${ref.tenantId}:mine`, [ref.resourceId]);
    expect(cleared.map(([key]) => key).toSorted()).toEqual([`${ref.tenantId}:aborted`, `${ref.tenantId}:mine`]);
  }),
);
