import { defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { Layer, Clock, Deferred, Effect, Fiber, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { AcceptPaymentObservationPayloadSchema } from '../../shared/actions/accept-payment-observation.ts';
import { ConfigurePaymentSourceAuthorityPayloadSchema } from '../../shared/actions/configure-payment-source-authority.ts';
import { RecordPaymentLocalEvidencePayloadSchema } from '../../shared/actions/record-payment-local-evidence.ts';
import { isBankAccountingReceiptBinding } from '../../shared/domain/payment-execution-binding.ts';
import type { PaymentExecutionBinding } from '../../shared/domain/payment-execution-binding.ts';
import { PaymentRefundBasisSchema } from '../../shared/domain/payment-refund-basis.ts';
import type { PaymentMethod } from '../../shared/domain/payment-vocabulary.ts';
import {
  acceptPaymentObservationAction,
  handleAcceptPaymentObservation,
} from '../../src/actions/accept-payment-observation.action.ts';
import {
  configurePaymentSourceAuthorityAction,
  handleConfigurePaymentSourceAuthority,
} from '../../src/actions/configure-payment-source-authority.action.ts';
import {
  handleRecordPaymentLocalEvidence,
  recordPaymentLocalEvidenceAction,
} from '../../src/actions/record-payment-local-evidence.action.ts';
import { paymentAggregatePersistenceForTransaction } from '../../src/persistence/payment-aggregate-persistence.ts';
import type { PaymentRecord } from '../../src/persistence/payment-aggregate-persistence.ts';
import {
  paymentSourceServicesForTransaction,
  selectBankReceiptAuthorities,
} from '../../src/persistence/payment-source-persistence.ts';
import type { PaymentSourceServices } from '../../src/persistence/payment-source-persistence.ts';
import { seedSourceAuthority } from '../support/refund-native-runtime.ts';
import { refundExecutionRouteOf } from '../support/refund-execution-route.fixture.ts';
import type { ConfiguredRefundAuthority } from '../support/refund-execution-route.fixture.ts';
import type { PaymentTestDatabase, PaymentTestScope } from './database-fixture.ts';
import {
  COMPOSITION_REVISION,
  awaitQueuedLockWaiters,
  collectInput,
  failureCodeOf,
  makeTestScope,
  newPaymentInput,
  operationalScopeOf,
  paymentTestRelations,
  provenanceFor,
  randomUuid,
  withPersistence,
} from './database-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * Native PostgreSQL acceptance of the external/offline source boundary (#1152, ingress half of #1151).
 * Each statement runs the real registered handler with its real service factory and Core Action
 * collector inside one Core-scoped transaction, exactly as the Action runtime installs it, against the
 * worktree database. Bank/ERP, carrier, POS and manual-route statements are public-contract fixtures
 * of those external sources; Payment setup uses the foundation aggregate primitives.
 */

const R2 = 'd'.repeat(64);

/** Public-contract fixtures of external source bindings. */
const erpBank = {
  accountRef: 'CZ6508000000192000145399',
  environment: 'production',
  sourceKind: 'BANK_ACCOUNTING',
  sourceSystem: 'erp-helios',
} as const;
const pplCarrier = {
  accountRef: 'ppl-cod-contract-1',
  environment: 'production',
  sourceKind: 'CARRIER',
  sourceSystem: 'ppl',
} as const;
const storePos = {
  accountRef: 'pos-drawer-1',
  environment: 'production',
  sourceKind: 'LOCAL_POS_OPERATOR',
  sourceSystem: 'store-pos',
} as const;
const treasuryDesk = {
  accountRef: 'treasury-manual-1',
  environment: 'production',
  sourceKind: 'MANUAL_EXTERNAL_REFUND',
  sourceSystem: 'treasury-desk',
} as const;

const bankBinding: PaymentExecutionBinding = { _tag: 'BANK_ACCOUNTING_RECEIPT' };
const codBinding: PaymentExecutionBinding = {
  _tag: 'COD_DELIVERY_OFFER',
  capabilityEvidenceRef: 'cod-capability-evidence-1',
  carrier: {
    accountRef: pplCarrier.accountRef,
    environment: pplCarrier.environment,
    sourceSystem: pplCarrier.sourceSystem,
  },
  deliveryOfferRef: 'ppl-delivery-offer-1',
};
const pickupBinding: PaymentExecutionBinding = {
  _tag: 'PICKUP_CAPABILITY',
  capabilityEvidenceRef: 'pickup-capability-evidence-1',
  pickupCapabilityRef: 'pickup-prague-1',
};

interface ActionBase {
  readonly actionInvocationId: string;
  readonly compositionRevision: string;
  readonly scope: ReturnType<typeof operationalScopeOf>;
}

/** One Core-scoped owner transaction carrying the Action's real services, as the runtime installs them. */
const inActionTransaction = <A, E>(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  compositionRevision: string,
  body: (services: PaymentSourceServices, base: ActionBase) => Effect.Effect<A, E>,
) =>
  database.transaction((transaction) =>
    Effect.gen(function* scopedAction() {
      const operational = operationalScopeOf(scope);
      const scoped = yield* installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([]));
      const services = yield* paymentSourceServicesForTransaction(scoped, operational, compositionRevision);
      const actionInvocationId = yield* randomUuid;
      return yield* body(services, { actionInvocationId, compositionRevision, scope: operational });
    }),
  );

/**
 * Configures one authority through the real handler. Unless the scenario names other submitters, the
 * scope's own principal is the bound source principal, since every statement here runs as that principal.
 */
const configure = Effect.fn('SourceTest.configure')(function* configure(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  encoded: ConfigureWithoutSubmitters & Partial<Pick<ConfigureEncoded, 'submitterPrincipalIds'>>,
) {
  const payload = yield* Schema.decodeUnknownEffect(ConfigurePaymentSourceAuthorityPayloadSchema)({
    ...encoded,
    submitterPrincipalIds: encoded.submitterPrincipalIds ?? [scope.principalId],
  });
  return yield* inActionTransaction(database, scope, COMPOSITION_REVISION, (services, base) => {
    const { descriptor } = configurePaymentSourceAuthorityAction;
    const collector = createActionCollector(
      descriptor.domainEvents,
      'payment.core',
      descriptor.accessEvidencePolicy,
      descriptor.auditEvidenceSchema,
    );
    return handleConfigurePaymentSourceAuthority(payload, { ...base, ...collector, services });
  });
});

const accept = Effect.fn('SourceTest.accept')(function* accept(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  encoded: typeof AcceptPaymentObservationPayloadSchema.Encoded,
  compositionRevision: string = COMPOSITION_REVISION,
) {
  const payload = yield* Schema.decodeUnknownEffect(AcceptPaymentObservationPayloadSchema)(encoded);
  return yield* inActionTransaction(database, scope, compositionRevision, (services, base) => {
    const { descriptor } = acceptPaymentObservationAction;
    const collector = createActionCollector(
      descriptor.domainEvents,
      'payment.core',
      descriptor.accessEvidencePolicy,
      descriptor.auditEvidenceSchema,
    );
    return handleAcceptPaymentObservation(payload, { ...base, ...collector, services }).pipe(
      Effect.map((result) => ({ evidence: collector.snapshot(), invocationId: base.actionInvocationId, result })),
    );
  });
});

const recordLocal = Effect.fn('SourceTest.recordLocal')(function* recordLocal(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  encoded: typeof RecordPaymentLocalEvidencePayloadSchema.Encoded,
) {
  const payload = yield* Schema.decodeUnknownEffect(RecordPaymentLocalEvidencePayloadSchema)(encoded);
  return yield* inActionTransaction(database, scope, COMPOSITION_REVISION, (services, base) => {
    const { descriptor } = recordPaymentLocalEvidenceAction;
    const collector = createActionCollector(
      descriptor.domainEvents,
      'payment.core',
      descriptor.accessEvidencePolicy,
      descriptor.auditEvidenceSchema,
    );
    return handleRecordPaymentLocalEvidence(payload, { ...base, ...collector, services }).pipe(
      Effect.map((result) => ({ evidence: collector.snapshot(), result })),
    );
  });
});

const createPayment = Effect.fn('SourceTest.createPayment')(function* createPayment(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  method: PaymentMethod,
  executionBinding: PaymentExecutionBinding,
) {
  const input = yield* newPaymentInput(scope);
  const created = yield* withPersistence(database, scope, (persistence) =>
    persistence.insertPayment({ ...input, executionBinding, method }),
  );
  return created.record;
});

const startCollect = Effect.fn('SourceTest.startCollect')(function* startCollect(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  payment: PaymentRecord,
) {
  const input = yield* collectInput(scope, { amountMinor: 100_000, paymentId: payment.paymentId }, 'collect-1');
  const created = yield* database.transaction((transaction) =>
    Effect.gen(function* seedCollection() {
      const scoped = yield* installOperationalScope(
        transaction,
        operationalScopeOf(scope),
        defineDatabaseIdentityEnrollment([]),
      );
      const { executionBinding, method } = payment;
      const candidates =
        method === 'BANK_TRANSFER_ADVANCE' || method === 'DEFERRED_INVOICE'
          ? yield* selectBankReceiptAuthorities(scoped, method)
          : [];
      const [only] = candidates;
      const binding =
        isBankAccountingReceiptBinding(executionBinding) && only !== undefined && candidates.length === 1
          ? { ...executionBinding, receiptAuthority: only }
          : executionBinding;
      return yield* paymentAggregatePersistenceForTransaction(scoped).insertOperation({ ...input, binding });
    }),
  );
  return created.record;
});

const startRefund = Effect.fn('SourceTest.startRefund')(function* startRefund(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  payment: PaymentRecord,
  collectOperationId: string,
  refundAuthority: ConfiguredRefundAuthority,
) {
  const refundExecutionRoute = yield* refundExecutionRouteOf(refundAuthority);
  const provenance = yield* provenanceFor(scope);
  const refundBasis = yield* Schema.decodeUnknownEffect(PaymentRefundBasisSchema)({
    _tag: 'REFUNDABLE_ITEMS',
    items: [{ amountMinor: 100_000, currency: 'CZK', itemRef: 'order-item-1', sourceEvidenceRef: 'aftercare-claim-1' }],
  });
  const created = yield* withPersistence(database, scope, (persistence) =>
    persistence.insertOperation({
      amount: { amountMinor: 100_000, currency: 'CZK' },
      binding: payment.executionBinding,
      initialOutcome: 'PENDING',
      kind: 'REFUND',
      materialRequest: { amountMinor: 100_000, itemRefs: ['order-item-1'], kind: 'REFUND' },
      operationKey: 'refund-1',
      paymentId: payment.paymentId,
      provenance,
      refundBasis,
      refundExecutionRoute,
      targetOperationId: collectOperationId,
    }),
  );
  return created.record;
});

const aggregateOf = (database: PaymentTestDatabase, scope: PaymentTestScope, paymentId: string) =>
  withPersistence(database, scope, (persistence) => persistence.loadAggregate(paymentId));

const outcomeOf = Effect.fn('SourceTest.outcomeOf')(function* outcomeOf(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  paymentId: string,
  operationId: string,
) {
  const aggregate = yield* aggregateOf(database, scope, paymentId);
  return aggregate.operations.find((operation) => operation.operationId === operationId)?.outcome;
});

type AcceptEncoded = typeof AcceptPaymentObservationPayloadSchema.Encoded;
type ConfigureEncoded = typeof ConfigurePaymentSourceAuthorityPayloadSchema.Encoded;
type ConfigureWithoutSubmitters = Omit<ConfigureEncoded, 'submitterPrincipalIds'>;

const bankReceipt = (paymentId: string, overrides: Partial<AcceptEncoded> = {}): AcceptEncoded => ({
  amount: { amountMinor: 100_000, currency: 'CZK' },
  evidenceRef: 'erp-receipt-voucher-17',
  factFamily: 'BANK_ACCOUNTING_RECEIPT',
  factKind: 'COLLECTION_CONFIRMED',
  paymentId,
  source: erpBank,
  sourceOccurredAt: '2026-11-08T09:15:00.000Z',
  sourceOccurrenceId: 'bank-line-2026-11-08-17',
  sourceRevision: 1,
  ...overrides,
});

const authorityFor = (
  source: ConfigureEncoded['source'],
  factFamily: ConfigureEncoded['factFamily'],
  method: PaymentMethod,
  refundRoute = false,
): ConfigureWithoutSubmitters => ({
  factFamily,
  method,
  reason: `Configured ${factFamily} authority`,
  refundRoute,
  source,
  status: 'ACTIVE',
});

const nativeDatabase = Effect.gen(function* nativeDatabase() {
  const { admin, runtime } = yield* testDatabaseClients;
  const database = yield* makeTestDatabaseFromClient(runtime, paymentTestRelations);
  const scope = yield* makeTestScope;
  const countRows = (table: 'observations' | 'reconciliation_cases' | 'operation_outcome_transitions') =>
    admin
      .unsafe<{ count: number }>(
        `select count(*)::integer as count from payment.${table} where tenant_id = $1 and legal_entity_id = $2`,
        [scope.tenantId, scope.legalEntityId],
      )
      .pipe(Effect.map((rows) => rows[0]?.count ?? -1));
  return { admin, countRows, database, runtimeClient: runtime, scope };
});

describe('#1152 external/offline source boundary on native PostgreSQL', () => {
  it.live('#1152 QR exists without bank receipt: collection is not confirmed and a QR instruction is no receipt', () =>
    Effect.scoped(
      Effect.gen(function* qrWithoutReceipt() {
        const { countRows, database, scope } = yield* nativeDatabase;
        yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
        const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
        const collect = yield* startCollect(database, scope, payment);
        const refused = yield* failureCodeOf(
          accept(database, scope, bankReceipt(payment.paymentId, { factKind: 'COLLECTION_PENDING' })),
        );
        expect(refused).toBe('payment_source_fact_unsupported');
        expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('PENDING');
        expect(yield* countRows('observations')).toBe(0);
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1152 ERP owns the exact accounting receipt: accepted as qualified evidence, Symmy transport is not proof',
    () =>
      Effect.scoped(
        Effect.gen(function* erpReceipt() {
          const { countRows, database, scope } = yield* nativeDatabase;
          yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
          const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
          const collect = yield* startCollect(database, scope, payment);

          const symmy = yield* failureCodeOf(
            accept(database, scope, bankReceipt(payment.paymentId, { source: { ...erpBank, sourceSystem: 'symmy' } })),
          );
          expect(symmy).toBe('payment_source_authority_forbidden');
          expect(yield* countRows('observations')).toBe(0);

          const accepted = yield* accept(database, scope, bankReceipt(payment.paymentId));
          expect(accepted.result.acceptanceOutcome).toBe('ACCEPTED_OBSERVATION');
          expect(accepted.result.interpretation).toBe('TRANSITION');
          expect(accepted.result.operationId).toBe(collect.operationId);
          expect(accepted.result.outcomeChange).toEqual({
            from: 'PENDING',
            operationId: collect.operationId,
            to: 'EFFECT_CONFIRMED',
          });
          expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('EFFECT_CONFIRMED');
          expect(accepted.evidence.domainEvents.map((event) => event.eventType)).toEqual([
            'payment.core.operation-outcome-changed.v1',
          ]);
          expect(accepted.evidence.outboxMessages).toHaveLength(1);
          expect(accepted.evidence.outboxMessages[0]?.message.topic).toBe('payment.core.operation-outcome-changed.v1');
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 Unauthorized manual mark paid: a method without a configured local source changes nothing', () =>
    Effect.scoped(
      Effect.gen(function* unauthorizedMarkPaid() {
        const { countRows, database, scope } = yield* nativeDatabase;
        const payment = yield* createPayment(database, scope, 'PAY_ON_PICKUP_OR_ON_SITE', pickupBinding);
        const collect = yield* startCollect(database, scope, payment);
        const posEvidence = {
          amount: { amountMinor: 100_000, currency: 'CZK' },
          evidenceRef: 'pos-receipt-881',
          factFamily: 'LOCAL_POS_COLLECTION',
          factKind: 'COLLECTION_CONFIRMED',
          paymentId: payment.paymentId,
          pickupCapabilityRef: 'pickup-prague-1',
          reason: 'Customer paid at the pickup counter',
          source: storePos,
          sourceOccurrenceId: 'pos-receipt-881',
          sourceRevision: 1,
        } as const;
        expect(yield* failureCodeOf(recordLocal(database, scope, posEvidence))).toBe(
          'payment_source_authority_forbidden',
        );
        // Operator evidence cannot be smuggled through the integration Action even once configured.
        yield* configure(database, scope, {
          ...authorityFor(storePos, 'LOCAL_POS_COLLECTION', 'PAY_ON_PICKUP_OR_ON_SITE'),
          pickupCapabilityRef: pickupBinding.pickupCapabilityRef,
        });
        const { evidenceRef: _evidenceRef, reason: _reason, ...asIngress } = posEvidence;
        expect(yield* failureCodeOf(accept(database, scope, asIngress))).toBe('payment_source_authority_forbidden');
        const before = yield* aggregateOf(database, scope, payment.paymentId);
        expect(before.payment.coverageRevision).toBe(payment.coverageRevision);
        expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('PENDING');
        expect(yield* countRows('observations')).toBe(0);

        // With the configured local source, the permitted operator records exact governed evidence.
        const recorded = yield* recordLocal(database, scope, posEvidence);
        expect(recorded.result.interpretation).toBe('TRANSITION');
        expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('EFFECT_CONFIRMED');
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1152 A receipt belongs to another account or tenant: same amount and reference never mutate the target',
    () =>
      Effect.scoped(
        Effect.gen(function* foreignReceipt() {
          const { admin, countRows, database, scope } = yield* nativeDatabase;
          yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
          const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
          const collect = yield* startCollect(database, scope, payment);
          for (const source of [
            { ...erpBank, accountRef: 'CZ0000000000000000000001' },
            { ...erpBank, environment: 'sandbox' },
          ]) {
            expect(yield* failureCodeOf(accept(database, scope, bankReceipt(payment.paymentId, { source })))).toBe(
              'payment_source_authority_forbidden',
            );
          }
          // Same amount and variable symbol, no exact Payment identity: unassigned held debt only.
          const { paymentId: _paymentId, ...withoutPayment } = bankReceipt(payment.paymentId, {
            sourceOccurrenceId: 'bank-line-vs-20261108',
          });
          const uncorrelated = yield* accept(database, scope, withoutPayment);
          expect(uncorrelated.result.acceptanceOutcome).toBe('HELD_UNRESOLVED');
          expect(uncorrelated.result.paymentId).toBeUndefined();

          // A foreign Tenant/Selling Legal Entity with its own valid authority names this Payment.
          const foreign = yield* makeTestScope;
          yield* configure(
            database,
            foreign,
            authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'),
          );
          const foreignResult = yield* accept(database, foreign, bankReceipt(payment.paymentId));
          expect(foreignResult.result.acceptanceOutcome).toBe('HELD_UNRESOLVED');
          expect(foreignResult.result.paymentId).toBeUndefined();
          const [foreignRow] = yield* admin.unsafe<{ payment_id: string | null }>(
            'select payment_id from payment.observations where observation_id = $1',
            [foreignResult.result.observationId],
          );
          expect(foreignRow?.payment_id).toBeNull();

          const after = yield* aggregateOf(database, scope, payment.paymentId);
          expect(after.payment.coverageRevision).toBe(payment.coverageRevision);
          expect(after.openReconciliationCaseCount).toBe(0);
          expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('PENDING');
          expect(yield* countRows('observations')).toBe(1);
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1152 COD collection precedes remittance: collection recorded, remittance stays a separate unproven fact',
    () =>
      Effect.scoped(
        Effect.gen(function* codBeforeRemittance() {
          const { admin, database, scope } = yield* nativeDatabase;
          yield* configure(database, scope, authorityFor(pplCarrier, 'COD_CUSTOMER_COLLECTION', 'CASH_ON_DELIVERY'));
          yield* configure(database, scope, authorityFor(erpBank, 'COD_REMITTANCE', 'CASH_ON_DELIVERY'));
          const payment = yield* createPayment(database, scope, 'CASH_ON_DELIVERY', codBinding);
          const collect = yield* startCollect(database, scope, payment);
          const collected = yield* accept(database, scope, {
            amount: { amountMinor: 100_000, currency: 'CZK' },
            deliveryOfferRef: 'ppl-delivery-offer-1',
            factFamily: 'COD_CUSTOMER_COLLECTION',
            factKind: 'COLLECTION_CONFIRMED',
            paymentId: payment.paymentId,
            source: pplCarrier,
            sourceOccurrenceId: 'ppl-shipment-1-cod-collected',
            sourceRevision: 1,
          });
          expect(collected.result.interpretation).toBe('TRANSITION');
          expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('EFFECT_CONFIRMED');
          const settlements = admin
            .unsafe<{ count: number }>(
              "select count(*)::integer as count from payment.observations where payment_id = $1 and fact_kind = 'SETTLEMENT_OBSERVED'",
              [payment.paymentId],
            )
            .pipe(Effect.map((rows) => rows[0]?.count));
          expect(yield* settlements).toBe(0);

          const remitted = yield* accept(database, scope, {
            amount: { amountMinor: 98_500, currency: 'CZK' },
            factFamily: 'COD_REMITTANCE',
            factKind: 'SETTLEMENT_OBSERVED',
            paymentId: payment.paymentId,
            source: erpBank,
            sourceOccurrenceId: 'bank-line-ppl-remittance-7',
            sourceRevision: 1,
          });
          expect(remitted.result.interpretation).toBe('NO_CHANGE');
          expect(remitted.evidence.domainEvents).toEqual([]);
          expect(yield* settlements).toBe(1);
          expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('EFFECT_CONFIRMED');
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1152 a collection statement without the exact amount and currency never confirms, through either Action',
    () =>
      Effect.scoped(
        Effect.gen(function* collectionWithoutAmount() {
          const { countRows, database, scope } = yield* nativeDatabase;
          yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
          yield* configure(database, scope, {
            ...authorityFor(storePos, 'LOCAL_POS_COLLECTION', 'PAY_ON_PICKUP_OR_ON_SITE'),
            pickupCapabilityRef: pickupBinding.pickupCapabilityRef,
          });
          const bankPayment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
          const bankCollect = yield* startCollect(database, scope, bankPayment);
          const { amount: _bankAmount, ...bankWithoutAmount } = bankReceipt(bankPayment.paymentId);
          expect(yield* failureCodeOf(accept(database, scope, bankWithoutAmount))).toBe(
            'payment_source_fact_unsupported',
          );
          expect(yield* outcomeOf(database, scope, bankPayment.paymentId, bankCollect.operationId)).toBe('PENDING');

          const pickupPayment = yield* createPayment(database, scope, 'PAY_ON_PICKUP_OR_ON_SITE', pickupBinding);
          const pickupCollect = yield* startCollect(database, scope, pickupPayment);
          const operatorMarksPaid = {
            evidenceRef: 'pos-receipt-without-amount',
            factFamily: 'LOCAL_POS_COLLECTION',
            factKind: 'COLLECTION_CONFIRMED',
            paymentId: pickupPayment.paymentId,
            pickupCapabilityRef: 'pickup-prague-1',
            reason: 'Operator marks the pickup paid',
            source: storePos,
            sourceOccurrenceId: 'pos-receipt-without-amount',
            sourceRevision: 1,
          } as const;
          expect(yield* failureCodeOf(recordLocal(database, scope, operatorMarksPaid))).toBe(
            'payment_source_fact_unsupported',
          );
          expect(yield* outcomeOf(database, scope, pickupPayment.paymentId, pickupCollect.operationId)).toBe('PENDING');
          expect(yield* countRows('observations')).toBe(0);
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 Delivery does not prove collection: a DELIVERED signal is never promoted', () =>
    Effect.scoped(
      Effect.gen(function* deliveredIsNotCollected() {
        const { countRows, database, scope } = yield* nativeDatabase;
        // The carrier contract here only proves remittance, not customer collection.
        yield* configure(database, scope, authorityFor(pplCarrier, 'COD_REMITTANCE', 'CASH_ON_DELIVERY'));
        const payment = yield* createPayment(database, scope, 'CASH_ON_DELIVERY', codBinding);
        const collect = yield* startCollect(database, scope, payment);
        const delivered = {
          deliveryOfferRef: 'ppl-delivery-offer-1',
          factFamily: 'COD_CUSTOMER_COLLECTION',
          factKind: 'COLLECTION_CONFIRMED',
          paymentId: payment.paymentId,
          source: pplCarrier,
          sourceOccurrenceId: 'ppl-shipment-1-delivered',
          sourceRevision: 1,
        } as const;
        expect(yield* failureCodeOf(accept(database, scope, delivered))).toBe('payment_source_authority_forbidden');
        yield* configure(database, scope, authorityFor(pplCarrier, 'COD_CUSTOMER_COLLECTION', 'CASH_ON_DELIVERY'));
        // Even from the collection authority, a delivery notice without the collected amount is no collection.
        expect(yield* failureCodeOf(accept(database, scope, delivered))).toBe('payment_source_fact_unsupported');
        expect(yield* failureCodeOf(accept(database, scope, { ...delivered, factKind: 'UNRECOGNIZED' }))).toBe(
          'payment_source_fact_unsupported',
        );
        expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('PENDING');
        expect(yield* countRows('observations')).toBe(0);
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1152 Accounting corrects a mistaken receipt: audit stays, coverage is reconciled, no money return is invented',
    () =>
      Effect.scoped(
        Effect.gen(function* accountingCorrection() {
          const { admin, database, scope } = yield* nativeDatabase;
          yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
          const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
          const collect = yield* startCollect(database, scope, payment);
          const receipt = yield* accept(database, scope, bankReceipt(payment.paymentId));
          const confirmed = yield* aggregateOf(database, scope, payment.paymentId);

          const correction = yield* accept(database, scope, {
            amount: { amountMinor: 100_000, currency: 'CZK' },
            correctsObservationId: receipt.result.observationId,
            factFamily: 'BANK_ACCOUNTING_RECEIPT',
            factKind: 'SOURCE_CORRECTION',
            paymentId: payment.paymentId,
            source: erpBank,
            sourceOccurrenceId: 'bank-line-2026-11-08-17-storno',
            sourceRevision: 1,
          });
          expect(correction.result.acceptanceOutcome).toBe('ACCEPTED_OBSERVATION');
          expect(correction.result.interpretation).toBe('CORRECTION');
          expect(correction.result.reconciliationCaseId).toBeDefined();
          const corrected = yield* aggregateOf(database, scope, payment.paymentId);
          expect(corrected.operations.map((operation) => [operation.kind, operation.outcome])).toEqual([
            ['COLLECT', 'CONFLICT'],
          ]);
          expect(corrected.payment.coverageRevision).toBeGreaterThan(confirmed.payment.coverageRevision);
          expect(corrected.openReconciliationCaseCount).toBe(1);
          const [original] = yield* admin.unsafe<{ acceptance_outcome: string; fact_kind: string }>(
            'select acceptance_outcome, fact_kind from payment.observations where observation_id = $1',
            [receipt.result.observationId],
          );
          expect(original).toEqual({ acceptance_outcome: 'ACCEPTED_OBSERVATION', fact_kind: 'COLLECTION_CONFIRMED' });
          expect(collect.operationId).toBe(corrected.operations[0]?.operationId);
          // The correction keeps its exact claimed amount and effect as evidence; reopening the receipt to
          // CONFLICT holds the funds instead of also deducting the claimed amount from coverage.
          const [storedCorrection] = yield* admin.unsafe<{ amount_minor: number; correction_effect: string }>(
            'select amount_minor::integer as amount_minor, correction_effect from payment.observations where observation_id = $1',
            [correction.result.observationId],
          );
          expect(storedCorrection).toEqual({ amount_minor: 100_000, correction_effect: 'REOPEN_TO_CONFLICT' });
          expect(corrected.collectionCorrections).toEqual([]);
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1152 source correction versus actual reversal: a partial correction reduces coverage, a real refund is separate',
    () =>
      Effect.scoped(
        Effect.gen(function* correctionVersusRefund() {
          const { database, scope } = yield* nativeDatabase;
          yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
          const refundRoute = yield* configure(
            database,
            scope,
            authorityFor(erpBank, 'REFUND_EXECUTION', 'BANK_TRANSFER_ADVANCE', true),
          );
          const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
          const collect = yield* startCollect(database, scope, payment);
          const receipt = yield* accept(database, scope, bankReceipt(payment.paymentId));
          const partial = yield* accept(database, scope, {
            amount: { amountMinor: 40_000, currency: 'CZK' },
            correctsObservationId: receipt.result.observationId,
            factFamily: 'BANK_ACCOUNTING_RECEIPT',
            factKind: 'SOURCE_CORRECTION',
            paymentId: payment.paymentId,
            source: erpBank,
            sourceOccurrenceId: 'bank-line-17-partial-correction',
            sourceRevision: 1,
          });
          expect(partial.result.interpretation).toBe('CORRECTION');
          const reduced = yield* aggregateOf(database, scope, payment.paymentId);
          expect(reduced.collectionCorrections).toEqual([{ amountMinor: 40_000, currency: 'CZK' }]);
          expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('EFFECT_CONFIRMED');

          const refund = yield* startRefund(database, scope, payment, collect.operationId, refundRoute);
          const returned = yield* accept(database, scope, {
            amount: { amountMinor: 100_000, currency: 'CZK' },
            factFamily: 'REFUND_EXECUTION',
            factKind: 'REFUND_CONFIRMED',
            operationId: refund.operationId,
            paymentId: payment.paymentId,
            source: erpBank,
            sourceOccurrenceId: 'bank-outgoing-line-3',
            sourceRevision: 1,
          });
          expect(returned.result.interpretation).toBe('TRANSITION');
          const after = yield* aggregateOf(database, scope, payment.paymentId);
          expect(after.operations.map((operation) => [operation.kind, operation.outcome])).toEqual([
            ['COLLECT', 'EFFECT_CONFIRMED'],
            ['REFUND', 'EFFECT_CONFIRMED'],
          ]);
          expect(after.collectionCorrections).toEqual([{ amountMinor: 40_000, currency: 'CZK' }]);
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1151 a later full retraction of a partially corrected receipt is held for reconciliation, never dropped',
    () =>
      Effect.scoped(
        Effect.gen(function* furtherCorrectionIsHeld() {
          const { database, scope } = yield* nativeDatabase;
          yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
          const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
          const collect = yield* startCollect(database, scope, payment);
          const receipt = yield* accept(database, scope, bankReceipt(payment.paymentId));
          const correctionOf = (sourceOccurrenceId: string, amountMinor: number, economicEffectKey: string) =>
            accept(database, scope, {
              amount: { amountMinor, currency: 'CZK' },
              correctsObservationId: receipt.result.observationId,
              economicEffectKey,
              factFamily: 'BANK_ACCOUNTING_RECEIPT',
              factKind: 'SOURCE_CORRECTION',
              paymentId: payment.paymentId,
              source: erpBank,
              sourceOccurrenceId,
              sourceRevision: 1,
            });
          const partial = yield* correctionOf('bank-line-17-partial', 10_000, 'bank-correction-17-1');
          expect(partial.result.interpretation).toBe('CORRECTION');
          const reduced = yield* aggregateOf(database, scope, payment.paymentId);
          expect(reduced.collectionCorrections).toEqual([{ amountMinor: 10_000, currency: 'CZK' }]);

          // The re-export of the same partial correction counts once.
          const reissued = yield* correctionOf('bank-line-17-partial-reexport', 10_000, 'bank-correction-17-1');
          expect(reissued.result.interpretation).toBe('NO_CHANGE');
          expect(reissued.result.reconciliationCaseId).toBeUndefined();

          // A new full retraction of the same receipt is a distinct disproof: held with a case, not deduplicated.
          const retraction = yield* correctionOf('bank-line-17-storno', 100_000, 'bank-correction-17-2');
          expect(retraction.result.acceptanceOutcome).toBe('HELD_UNRESOLVED');
          expect(retraction.result.reconciliationCaseId).toBeDefined();
          const held = yield* aggregateOf(database, scope, payment.paymentId);
          expect(held.openReconciliationCaseCount).toBe(1);
          expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('EFFECT_CONFIRMED');
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 COD funds are refunded by the merchant: bank route proves the refund, duplicates count once', () =>
    Effect.scoped(
      Effect.gen(function* codMerchantRefund() {
        const { countRows, database, scope } = yield* nativeDatabase;
        yield* configure(database, scope, authorityFor(pplCarrier, 'COD_CUSTOMER_COLLECTION', 'CASH_ON_DELIVERY'));
        const carrierRefund = yield* failureCodeOf(
          configure(database, scope, authorityFor(pplCarrier, 'REFUND_EXECUTION', 'CASH_ON_DELIVERY', true)),
        );
        expect(carrierRefund).toBe('payment_source_configuration_invalid');
        const refundRoute = yield* configure(
          database,
          scope,
          authorityFor(erpBank, 'REFUND_EXECUTION', 'CASH_ON_DELIVERY', true),
        );
        const payment = yield* createPayment(database, scope, 'CASH_ON_DELIVERY', codBinding);
        const collect = yield* startCollect(database, scope, payment);
        yield* accept(database, scope, {
          amount: { amountMinor: 100_000, currency: 'CZK' },
          deliveryOfferRef: 'ppl-delivery-offer-1',
          factFamily: 'COD_CUSTOMER_COLLECTION',
          factKind: 'COLLECTION_CONFIRMED',
          paymentId: payment.paymentId,
          source: pplCarrier,
          sourceOccurrenceId: 'ppl-shipment-1-cod-collected',
          sourceRevision: 1,
        });
        const refund = yield* startRefund(database, scope, payment, collect.operationId, refundRoute);
        const carrierClaim = yield* failureCodeOf(
          accept(database, scope, {
            amount: { amountMinor: 100_000, currency: 'CZK' },
            deliveryOfferRef: 'ppl-delivery-offer-1',
            factFamily: 'REFUND_EXECUTION',
            factKind: 'REFUND_CONFIRMED',
            operationId: refund.operationId,
            paymentId: payment.paymentId,
            source: pplCarrier,
            sourceOccurrenceId: 'ppl-shipment-1-refund',
            sourceRevision: 1,
          }),
        );
        expect(carrierClaim).toBe('payment_source_authority_forbidden');

        const bankRefund = {
          amount: { amountMinor: 100_000, currency: 'CZK' },
          economicEffectKey: 'bank-transfer-ref-551',
          factFamily: 'REFUND_EXECUTION',
          factKind: 'REFUND_CONFIRMED',
          operationId: refund.operationId,
          paymentId: payment.paymentId,
          source: erpBank,
          sourceOccurrenceId: 'bank-outgoing-line-551',
          sourceRevision: 1,
        } as const;
        const proven = yield* accept(database, scope, bankRefund);
        expect(proven.result.interpretation).toBe('TRANSITION');
        const redelivered = yield* accept(database, scope, bankRefund);
        expect(redelivered.result.acceptanceOutcome).toBe('DUPLICATE');
        expect(redelivered.result.duplicateOfOutcome).toBe('ACCEPTED_OBSERVATION');
        expect(redelivered.result.observationId).toBe(proven.result.observationId);
        expect(redelivered.evidence.domainEvents).toEqual([]);
        const corroborating = yield* accept(database, scope, {
          ...bankRefund,
          sourceOccurrenceId: 'bank-statement-2026-11-09-line-4',
        });
        expect(corroborating.result.interpretation).toBe('NO_CHANGE');
        const after = yield* aggregateOf(database, scope, payment.paymentId);
        expect(after.operations.map((operation) => [operation.kind, operation.outcome])).toEqual([
          ['COLLECT', 'EFFECT_CONFIRMED'],
          ['REFUND', 'EFFECT_CONFIRMED'],
        ]);
        expect(after.activeClaims.map((claim) => claim.itemRef)).toEqual(['order-item-1']);
        // CREATION x2 + collection confirmation + one refund confirmation: the same effect counted once.
        expect(yield* countRows('operation_outcome_transitions')).toBe(4);
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 Manual route lacks refund-effect proof: an operator assertion never confirms the refund', () =>
    Effect.scoped(
      Effect.gen(function* manualRefundRoute() {
        const { database, scope } = yield* nativeDatabase;
        yield* configure(database, scope, {
          ...authorityFor(storePos, 'LOCAL_POS_COLLECTION', 'PAY_ON_PICKUP_OR_ON_SITE'),
          pickupCapabilityRef: pickupBinding.pickupCapabilityRef,
        });
        const refundRoute = yield* configure(
          database,
          scope,
          authorityFor(treasuryDesk, 'REFUND_EXECUTION', 'PAY_ON_PICKUP_OR_ON_SITE', true),
        );
        const payment = yield* createPayment(database, scope, 'PAY_ON_PICKUP_OR_ON_SITE', pickupBinding);
        const collect = yield* startCollect(database, scope, payment);
        yield* recordLocal(database, scope, {
          amount: { amountMinor: 100_000, currency: 'CZK' },
          evidenceRef: 'pos-receipt-111',
          factFamily: 'LOCAL_POS_COLLECTION',
          factKind: 'COLLECTION_CONFIRMED',
          operationId: collect.operationId,
          paymentId: payment.paymentId,
          pickupCapabilityRef: pickupBinding.pickupCapabilityRef,
          reason: 'The customer paid the collection at the POS',
          source: storePos,
          sourceOccurrenceId: 'pos-receipt-111',
          sourceRevision: 1,
        });
        const refund = yield* startRefund(database, scope, payment, collect.operationId, refundRoute);
        const manual = {
          amount: { amountMinor: 100_000, currency: 'CZK' },
          evidenceRef: 'treasury-transfer-order-12',
          factFamily: 'REFUND_EXECUTION',
          factKind: 'REFUND_PENDING',
          operationId: refund.operationId,
          paymentId: payment.paymentId,
          reason: 'Manual transfer ordered from the merchant account',
          source: treasuryDesk,
          sourceOccurrenceId: 'treasury-order-12',
          sourceRevision: 1,
        } as const;
        const requested = yield* recordLocal(database, scope, manual);
        expect(requested.result.acceptanceOutcome).toBe('ACCEPTED_OBSERVATION');
        const asserted = yield* failureCodeOf(
          recordLocal(database, scope, {
            ...manual,
            factKind: 'REFUND_CONFIRMED',
            sourceOccurrenceId: 'treasury-12-done',
          }),
        );
        expect(asserted).toBe('payment_unavailable');
        expect(yield* outcomeOf(database, scope, payment.paymentId, refund.operationId)).toBe('PENDING');
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1152 Legacy POS and manual authorities can be revoked, while their unsupported configuration cannot be created or reactivated',
    () =>
      Effect.scoped(
        Effect.gen(function* revokeLegacyAuthorities() {
          const { database, scope } = yield* nativeDatabase;
          const legacyPos = authorityFor(storePos, 'LOCAL_POS_COLLECTION', 'PAY_ON_PICKUP_OR_ON_SITE');
          const manualBase = authorityFor(treasuryDesk, 'REFUND_EXECUTION', 'PAY_ON_PICKUP_OR_ON_SITE', true);
          for (const method of ['BANK_TRANSFER_ADVANCE', 'DEFERRED_INVOICE', 'CASH_ON_DELIVERY'] as const) {
            expect(yield* failureCodeOf(configure(database, scope, { ...manualBase, method }))).toBe(
              'payment_source_configuration_invalid',
            );
          }
          const { method: _method, ...manualNeutral } = manualBase;
          expect(yield* failureCodeOf(configure(database, scope, manualNeutral))).toBe(
            'payment_source_configuration_invalid',
          );
          const legacyAuthorities: readonly ConfigureWithoutSubmitters[] = [
            legacyPos,
            manualNeutral,
            { ...manualBase, method: 'CASH_ON_DELIVERY' },
          ];
          for (const legacy of legacyAuthorities) {
            expect(yield* failureCodeOf(configure(database, scope, { ...legacy, status: 'REVOKED' }))).toBe(
              'payment_source_configuration_invalid',
            );
            const originalId = yield* seedSourceAuthority(database, scope, {
              ...legacy.source,
              factFamily: legacy.factFamily,
              method: legacy.method,
              refundRoute: legacy.refundRoute,
            });
            expect(yield* failureCodeOf(configure(database, scope, legacy))).toBe(
              'payment_source_configuration_invalid',
            );
            const revoked = yield* configure(database, scope, { ...legacy, expectedRevision: 1, status: 'REVOKED' });
            expect(revoked).toMatchObject({
              changed: true,
              revision: 2,
              sourceAuthorityId: originalId,
              status: 'REVOKED',
            });
            const replay = yield* configure(database, scope, { ...legacy, status: 'REVOKED' });
            expect(replay).toMatchObject({
              changed: false,
              revision: 2,
              sourceAuthorityId: originalId,
              status: 'REVOKED',
            });
          }
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 Late bank evidence under a compatible runtime: R2 provenance recorded, R1 lineage untouched', () =>
    Effect.scoped(
      Effect.gen(function* lateEvidence() {
        const { admin, database, scope } = yield* nativeDatabase;
        yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
        const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
        const collect = yield* startCollect(database, scope, payment);
        expect(collect.provenance.compositionRevision).toBe(COMPOSITION_REVISION);
        const late = yield* accept(database, scope, bankReceipt(payment.paymentId), R2);
        const [observation] = yield* admin.unsafe<{ action_invocation_id: string; composition_revision: string }>(
          'select action_invocation_id, composition_revision from payment.observations where observation_id = $1',
          [late.result.observationId],
        );
        expect(observation).toEqual({ action_invocation_id: late.invocationId, composition_revision: R2 });
        const transitions = yield* admin.unsafe<{ composition_revision: string; to_outcome: string }>(
          'select composition_revision, to_outcome from payment.operation_outcome_transitions where operation_id = $1 order by outcome_revision',
          [collect.operationId],
        );
        expect(transitions).toEqual([
          { composition_revision: COMPOSITION_REVISION, to_outcome: 'PENDING' },
          { composition_revision: R2, to_outcome: 'EFFECT_CONFIRMED' },
        ]);
        const [operation] = yield* admin.unsafe<{ composition_revision: string }>(
          'select composition_revision from payment.payment_operations where operation_id = $1',
          [collect.operationId],
        );
        expect(operation?.composition_revision).toBe(COMPOSITION_REVISION);
        expect(late.evidence.domainEvents[0]?.payloadJson).toMatchObject({
          cause: { _tag: 'OBSERVATION', observationId: late.result.observationId },
          originalActionInvocationId: collect.provenance.actionInvocationId,
          originalCompositionRevision: COMPOSITION_REVISION,
          provenance: { actionInvocationId: late.invocationId, compositionRevision: R2 },
        });
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 duplicate source occurrences and revisions: replay is idempotent, changed content conflicts', () =>
    Effect.scoped(
      Effect.gen(function* duplicates() {
        const { countRows, database, scope } = yield* nativeDatabase;
        yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
        const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
        yield* startCollect(database, scope, payment);
        const receipt = { ...bankReceipt(payment.paymentId), economicEffectKey: 'bank-transfer-duplicate-revision' };
        const first = yield* accept(database, scope, receipt);
        const again = yield* accept(database, scope, receipt);
        expect(again.result.acceptanceOutcome).toBe('DUPLICATE');
        expect(again.result.observationId).toBe(first.result.observationId);
        const changed = yield* failureCodeOf(
          accept(database, scope, { ...receipt, amount: { amountMinor: 99_000, currency: 'CZK' } }),
        );
        expect(changed).toBe('payment_source_occurrence_conflict');
        const revised = yield* accept(database, scope, { ...receipt, sourceRevision: 2 });
        expect(revised.result.acceptanceOutcome).toBe('ACCEPTED_OBSERVATION');
        expect(revised.result.interpretation).toBe('NO_CHANGE');
        expect(yield* countRows('observations')).toBe(2);
        expect(yield* countRows('operation_outcome_transitions')).toBe(2);
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 contradictory observations: later non-collection evidence makes the operation CONFLICT debt', () =>
    Effect.scoped(
      Effect.gen(function* contradictory() {
        const { database, scope } = yield* nativeDatabase;
        yield* configure(database, scope, authorityFor(pplCarrier, 'COD_CUSTOMER_COLLECTION', 'CASH_ON_DELIVERY'));
        const payment = yield* createPayment(database, scope, 'CASH_ON_DELIVERY', codBinding);
        const collect = yield* startCollect(database, scope, payment);
        const collected = {
          amount: { amountMinor: 100_000, currency: 'CZK' },
          deliveryOfferRef: 'ppl-delivery-offer-1',
          factFamily: 'COD_CUSTOMER_COLLECTION',
          factKind: 'COLLECTION_CONFIRMED',
          paymentId: payment.paymentId,
          source: pplCarrier,
          sourceOccurrenceId: 'ppl-shipment-1-cod-collected',
          sourceRevision: 1,
        } as const;
        yield* accept(database, scope, collected);
        const contradiction = yield* accept(database, scope, {
          ...collected,
          factKind: 'COLLECTION_NOT_EFFECTED',
          sourceOccurrenceId: 'ppl-shipment-1-refused',
        });
        expect(contradiction.result.acceptanceOutcome).toBe('CONFLICT');
        expect(contradiction.result.outcomeChange).toEqual({
          from: 'EFFECT_CONFIRMED',
          operationId: collect.operationId,
          to: 'CONFLICT',
        });
        const after = yield* aggregateOf(database, scope, payment.paymentId);
        expect(after.openReconciliationCaseCount).toBe(1);
        expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('CONFLICT');
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live(
    '#1152 exact amount/currency mismatch: amount contradiction is held conflict, a foreign currency is refused',
    () =>
      Effect.scoped(
        Effect.gen(function* amountMismatch() {
          const { countRows, database, scope } = yield* nativeDatabase;
          yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
          const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
          const collect = yield* startCollect(database, scope, payment);
          const foreignCurrency = yield* failureCodeOf(
            accept(database, scope, bankReceipt(payment.paymentId, { amount: { amountMinor: 4000, currency: 'EUR' } })),
          );
          expect(foreignCurrency).toBe('payment_source_currency_mismatch');
          expect(yield* countRows('observations')).toBe(0);
          const short = yield* accept(
            database,
            scope,
            bankReceipt(payment.paymentId, { amount: { amountMinor: 90_000, currency: 'CZK' } }),
          );
          expect(short.result.acceptanceOutcome).toBe('CONFLICT');
          expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).not.toBe(
            'EFFECT_CONFIRMED',
          );
          const after = yield* aggregateOf(database, scope, payment.paymentId);
          expect(after.openReconciliationCaseCount).toBe(1);
        }),
      ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 independent-method availability: a revoked bank authority does not block COD carrier evidence', () =>
    Effect.scoped(
      Effect.gen(function* independentMethods() {
        const { database, scope } = yield* nativeDatabase;
        const bank = yield* configure(
          database,
          scope,
          authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'),
        );
        yield* configure(database, scope, authorityFor(pplCarrier, 'COD_CUSTOMER_COLLECTION', 'CASH_ON_DELIVERY'));
        const revoked = yield* configure(database, scope, {
          ...authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'),
          expectedRevision: bank.revision,
          reason: 'Bank feed retired',
          status: 'REVOKED',
        });
        expect([revoked.changed, revoked.revision, revoked.status]).toEqual([true, 2, 'REVOKED']);
        const bankPayment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
        yield* startCollect(database, scope, bankPayment);
        expect(yield* failureCodeOf(accept(database, scope, bankReceipt(bankPayment.paymentId)))).toBe(
          'payment_source_authority_forbidden',
        );
        const codPayment = yield* createPayment(database, scope, 'CASH_ON_DELIVERY', codBinding);
        const codCollect = yield* startCollect(database, scope, codPayment);
        yield* accept(database, scope, {
          amount: { amountMinor: 100_000, currency: 'CZK' },
          deliveryOfferRef: 'ppl-delivery-offer-1',
          factFamily: 'COD_CUSTOMER_COLLECTION',
          factKind: 'COLLECTION_CONFIRMED',
          paymentId: codPayment.paymentId,
          source: pplCarrier,
          sourceOccurrenceId: 'ppl-shipment-9-cod-collected',
          sourceRevision: 1,
        });
        expect(yield* outcomeOf(database, scope, codPayment.paymentId, codCollect.operationId)).toBe(
          'EFFECT_CONFIRMED',
        );
      }),
    ).pipe(withStandInDatabaseClock),
  );

  it.live('#1152 source authority configuration is revisioned, idempotent and fenced', () =>
    Effect.scoped(
      Effect.gen(function* configuration() {
        const { admin, database, scope } = yield* nativeDatabase;
        const payload = authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE');
        const created = yield* configure(database, scope, payload);
        expect([created.changed, created.revision]).toEqual([true, 1]);
        const unchanged = yield* configure(database, scope, payload);
        expect([unchanged.changed, unchanged.revision, unchanged.sourceAuthorityId]).toEqual([
          false,
          1,
          created.sourceAuthorityId,
        ]);
        const fenced = yield* failureCodeOf(
          configure(database, scope, { ...payload, expectedRevision: 7, status: 'REVOKED' }),
        );
        expect(fenced).toBe('payment_source_authority_revision_conflict');
        const history = yield* admin.unsafe<{ revision: number; status: string }>(
          'select revision, status from payment.source_authority_revisions where source_authority_id = $1 order by revision',
          [created.sourceAuthorityId],
        );
        expect(history).toEqual([{ revision: 1, status: 'ACTIVE' }]);
      }),
    ).pipe(withStandInDatabaseClock),
  );
});

describe('#1151 source ingress concurrency on native PostgreSQL', () => {
  it.live('#1151 Duplicate and corroborating observations describe one effect: concurrent redelivery serializes', () =>
    Effect.scoped(
      Effect.gen(function* concurrentRedelivery() {
        const { admin, countRows, database, runtimeClient, scope } = yield* nativeDatabase;
        yield* configure(database, scope, authorityFor(erpBank, 'BANK_ACCOUNTING_RECEIPT', 'BANK_TRANSFER_ADVANCE'));
        const payment = yield* createPayment(database, scope, 'BANK_TRANSFER_ADVANCE', bankBinding);
        const collect = yield* startCollect(database, scope, payment);
        const locked = yield* Deferred.make<number>();
        const release = yield* Deferred.make<boolean>();
        const payload = yield* Schema.decodeUnknownEffect(AcceptPaymentObservationPayloadSchema)(
          bankReceipt(payment.paymentId),
        );

        const receivedAtMs = yield* Clock.currentTimeMillis;
        const verifiedAtMs = receivedAtMs + 1000;
        const pauseQualification = Effect.gen(function* pauseQualification() {
          // The backend holding the authority lock, read on this transaction's own connection.
          const [backend] = yield* runtimeClient
            .unsafe<{ readonly pid: number }>('select pg_backend_pid() as pid')
            .pipe(Effect.orDie);
          yield* Deferred.succeed(locked, backend?.pid ?? 0);
          yield* Deferred.await(release);
          yield* TestClock.setTime(verifiedAtMs);
        });

        // Pause A's real qualification after it takes the source authority lock.
        const first = yield* inActionTransaction(database, scope, COMPOSITION_REVISION, (services, base) => {
          const source: PaymentSourceServices['source'] = {
            ...services.source,
            lockAuthorities: (...args: Parameters<typeof services.source.lockAuthorities>) =>
              services.source.lockAuthorities(...args).pipe(Effect.tap(pauseQualification)),
          };
          return Effect.scoped(
            Layer.build(TestClock.layer()).pipe(
              Effect.flatMap((clock) =>
                Effect.provideContext(
                  Effect.gen(function* acceptWhileHolding() {
                    yield* TestClock.setTime(receivedAtMs);
                    const { descriptor } = acceptPaymentObservationAction;
                    const collector = createActionCollector(
                      descriptor.domainEvents,
                      'payment.core',
                      descriptor.accessEvidencePolicy,
                      descriptor.auditEvidenceSchema,
                    );
                    return yield* handleAcceptPaymentObservation(payload, {
                      ...base,
                      ...collector,
                      services: { ...services, source },
                    });
                  }),
                  clock,
                ),
              ),
            ),
          );
        }).pipe(Effect.forkChild);
        const holderPid = yield* Deferred.await(locked);

        // Delivery B of the identical occurrence races through the real handler.
        const second = yield* accept(database, scope, bankReceipt(payment.paymentId)).pipe(Effect.forkChild);
        // PostgreSQL proves B queues behind A's source authority lock (not merely slow) before A proceeds.
        expect(
          yield* awaitQueuedLockWaiters(admin, { expected: 1, holderPid }).pipe(
            Effect.ensuring(Deferred.succeed(release, true)),
          ),
        ).toBeGreaterThan(0);

        const winner = yield* Fiber.join(first);
        const loser = yield* Fiber.join(second);
        expect(winner.acceptanceOutcome).toBe('ACCEPTED_OBSERVATION');
        expect(loser.result.acceptanceOutcome).toBe('DUPLICATE');
        expect(loser.result.observationId).toBe(winner.observationId);
        expect(loser.evidence.outboxMessages).toEqual([]);
        const [observation] = yield* admin.unsafe<{ received_at: Date; verified_at: Date }>(
          'select received_at, verified_at from payment.observations where observation_id = $1',
          [winner.observationId],
        );
        expect(observation?.received_at.getTime()).toBe(receivedAtMs);
        expect(observation?.verified_at.getTime()).toBe(verifiedAtMs);
        expect(yield* outcomeOf(database, scope, payment.paymentId, collect.operationId)).toBe('EFFECT_CONFIRMED');
        expect(yield* countRows('observations')).toBe(1);
        expect(yield* countRows('operation_outcome_transitions')).toBe(2);
      }),
    ).pipe(withStandInDatabaseClock),
  );
});
