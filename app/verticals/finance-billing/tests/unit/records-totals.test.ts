import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { RecordsResponseSchema } from '../../shared/apis/records.ts';
import type { RecordsRequest, InvoiceSchema } from '../../shared/apis/records.ts';
import { recordsRead } from '../../src/api/records.read.ts';
import { financeBillingRegistration } from '../../vertical.registration.ts';

const principal = {
  authBindingId: 'a0000000-0000-4000-8000-000000000071',
  authContextRef: 'session:finance-totals',
  authMethod: 'session' as const,
  correlationId: 'finance-totals',
  legalEntityId: 'a0000000-0000-4000-8000-000000000002',
  principalId: 'a0000000-0000-4000-8000-000000000070',
  tenantId: 'a0000000-0000-4000-8000-000000000001',
};
const invoice = (resourceId: string, changes: Partial<typeof InvoiceSchema.Encoded> = {}) => ({
  accountingCorrelation: resourceId,
  accountingSyncState: 'NOT_SYNCED',
  businessState: 'CONFIRMED',
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: 'a0000000-0000-4000-8000-000000000012',
    resourceType: 'party.registry.counterparty',
    tenantId: principal.tenantId,
  },
  createdAt: '2026-10-06T12:00:00Z',
  currency: 'CZK',
  direction: 'OUTGOING',
  documentNumber: resourceId,
  dueDate: '2026-10-01',
  issueDate: '2026-10-01',
  paidMinor: 0,
  paymentState: 'UNPAID',
  ref: {
    moduleId: 'finance.billing',
    resourceId,
    resourceType: 'finance.billing.invoice',
    tenantId: principal.tenantId,
  },
  totalMinor: 1000,
  updatedAt: '2026-10-06T12:00:00Z',
  ...changes,
});
const ledger = {
  financialPlanEntries: [],
  invoices: [
    invoice('unpaid'),
    invoice('partly-paid', { paidMinor: 300, paymentState: 'PARTIALLY_PAID' }),
    invoice('paid', { paidMinor: 1000, paymentState: 'PAID' }),
    invoice('incoming', { direction: 'INCOMING' }),
    invoice('draft', { businessState: 'DRAFT' }),
    invoice('voided', { businessState: 'VOIDED' }),
  ],
};

const read = Effect.fn('Test.readLedger')(function* readLedger(input: RecordsRequest) {
  const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
  const harness = yield* makeReadTestHarness({
    accessDecision: gate.bound,
    executeOwnerQuery: () => Effect.succeed([{ revision: 3, state: ledger }]),
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-07T00:00:00Z')),
    ownerAuthorizationDecision: 'allowed',
    ownerRegistration: financeBillingRegistration,
    scope: principal,
  });
  return yield* harness.runtime
    .runRead({
      input,
      principal,
      registration: recordsRead,
      transport: { correlationId: principal.correlationId },
    })
    .pipe(Effect.provideService(AccessDecisionGate, gate.accessDecision));
});

it.layer(NodeCrypto.layer)('the Finance records read', (suite) => {
  suite.effect('totals without the ledger are the ledger’s own totals, with the number of invoices behind them', () =>
    Effect.gen(function* ledgerTotals() {
      const decode = Schema.decodeUnknownEffect(Schema.toType(RecordsResponseSchema));
      const totals = yield* decode(yield* read({ totalsOnly: true }));
      const records = yield* decode(yield* read({}));
      expect(totals.indicators).toEqual(records.indicators);
      expect(totals.indicators.receivablesOutstandingMinor).toBe(1700);
      expect(totals.recordCount).toBe(6);
      expect(totals.state).toEqual({ financialPlanEntries: [], invoices: [] });
      expect(records).not.toHaveProperty('recordCount');
    }),
  );
});
