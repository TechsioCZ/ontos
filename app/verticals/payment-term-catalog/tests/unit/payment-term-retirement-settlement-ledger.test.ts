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
const record = (reservationRef: string): PaymentTermRetirementSettlementRecord => ({
  effectiveAt: '2030-01-01T00:00:00.000Z',
  equivalentPaymentTermRefs: [ref],
  paymentTermRef: ref,
  reason: 'ledger',
  reservationRef,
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
