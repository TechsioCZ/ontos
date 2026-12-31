import { defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { randomUUID } from 'node:crypto';

import { NodeCrypto } from '@effect/platform-node';
import { Layer, Effect, Fiber, Option, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { expect, it } from 'effect-rstest';

import { allowOwnerAuthorizationOverlay } from '../../../../packages/core-runtime/src/access/enforcement/owner-overlay.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeScriptedBoundAccessGate } from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import { openActionRuntimeOptions } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { openModuleEntrypointGateway } from '../../../../packages/core-runtime/tests/support/open-module-entrypoint-gateway.ts';
import { paymentRegistration } from '../../vertical.registration.ts';
import {
  computePaymentFunds,
  decidePrepaidCoverage,
  isPrepaidProofCurrent,
  PaymentFundsLedger,
  PrepaidCoverageDecision,
} from '../../src/domain/coverage.ts';
import type { PaymentFundsLedgerCase, PrepaidCoverageDecisionCase } from '../../src/domain/coverage.ts';
import { OutboxPayloadSchema as OutcomeChangedSchema } from '../../shared/outbox/payment-core-operation-outcome-changed-v1.ts';
import {
  interpretPaymentObservation,
  PaymentCorrectionEffect,
  PaymentEvidenceDecision,
} from '../../src/domain/evidence-interpretation.ts';
import type {
  PaymentEvidenceDecisionCase,
  QualifiedPaymentObservation,
} from '../../src/domain/evidence-interpretation.ts';
import { PaymentRefundBasisSchema } from '../../shared/domain/payment-refund-basis.ts';
import type { PaymentExecutionBinding } from '../../shared/domain/payment-execution-binding.ts';
import { PaymentRefundExecutionRouteSchema } from '../../shared/domain/refund-contract.ts';
import type { PaymentSourceBinding } from '../../shared/domain/source-statement.ts';
import { recordPaymentLocalEvidenceAction } from '../../src/actions/record-payment-local-evidence.action.ts';
import { paymentFundsSnapshotOf } from '../../src/persistence/payment-aggregate-persistence.ts';
import { configuredRefundExecutionRouteFor } from '../support/refund-execution-route.fixture.ts';
import { installPaymentTestCompositionAuthority } from './composition-authority-fixture.ts';
import { expectSqlFailure, failureCodeOf, makeTestScope } from './database-fixture.ts';
import {
  BANK_BINDING,
  COMPOSITION_R1,
  COMPOSITION_R2,
  evidenceAllowedPermission,
  evidenceContextAccess,
  evidenceScenarioOf,
  OUTCOME_CHANGED,
  principalOf,
  seedCoreScope,
} from './evidence-native-support.ts';
import type { EvidenceNativeDatabase, EvidenceScenario } from './evidence-native-support.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nativeDatabase = Effect.gen(function* evidenceNativeDatabase() {
  const { admin, runtime } = yield* testDatabaseClients;
  const coreAdmin = yield* makeTestDatabaseFromClient(admin, coreRelations);
  const database = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  return { coreAdmin, database, runtimeClient: runtime } satisfies EvidenceNativeDatabase;
});

/** The real Core Action and Read runtimes as they run under one approved Composition revision. */
const makeEvidenceRuntimes = Effect.fn('EvidenceNative.makeRuntimes')(function* makeEvidenceRuntimes(
  database: EvidenceNativeDatabase,
  compositionRevision: string,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const accessDecision = makeScriptedBoundAccessGate('allowed').bound;
  const actions = makeActionRuntime(
    { executor: database.database },
    makeActionRepository(crypto),
    evidenceAllowedPermission,
    testOperationalScopeResolver,
    {
      ...openActionRuntimeOptions,
      accessDecision,
      contextAccess: evidenceContextAccess,
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: paymentRegistration,
      resolveCompositionRevision: () => Effect.succeed(compositionRevision),
    },
  );
  const reads = makeReadRuntime(
    { executor: database.database },
    openModuleEntrypointGateway,
    testOperationalScopeResolver,
    evidenceContextAccess,
    {
      accessDecision,
      databaseIdentities: defineDatabaseIdentityEnrollment([]),
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: paymentRegistration,
    },
  );
  return { actions, reads };
});

const scenario = Effect.fn('EvidenceReconciliationTest.scenario')(function* scenario() {
  const database = yield* nativeDatabase;
  const scope = yield* makeTestScope;
  yield* seedCoreScope(database, scope);
  const r1 = yield* makeEvidenceRuntimes(database, COMPOSITION_R1);
  const r2 = yield* makeEvidenceRuntimes(database, COMPOSITION_R2);
  return evidenceScenarioOf({ native: database, r1, r2, scope });
});

const czk = (amountMinor: number) => ({ amountMinor, currency: 'CZK' as const });

const qualified = (
  overrides: Partial<QualifiedPaymentObservation> & Pick<QualifiedPaymentObservation, 'sourceAuthorityId'>,
): QualifiedPaymentObservation => ({
  amount: overrides.amount,
  correctsObservationId: overrides.correctsObservationId,
  economicEffectKey: overrides.economicEffectKey,
  factKind: overrides.factKind ?? 'COLLECTION_CONFIRMED',
  operationId: overrides.operationId,
  // The binding `evidence.recordObservation` writes its observation rows under.
  source: overrides.source ?? {
    accountRef: 'gopay-account-1',
    environment: 'production',
    sourceKind: 'PAYMENT_GATEWAY',
    sourceSystem: 'gopay',
  },
  sourceAuthorityId: overrides.sourceAuthorityId,
});

/** Interprets one qualified observation against the native aggregate loaded under the row lock. */
const interpret = (evidence: EvidenceScenario, paymentId: string, observation: QualifiedPaymentObservation) =>
  evidence.evidenceAggregate(paymentId).pipe(Effect.map((loaded) => interpretPaymentObservation(loaded, observation)));

/** A 1000 CZK gateway Payment whose collection is proven by one accepted provider observation. */
const confirmedCollection = Effect.fn('EvidenceReconciliationTest.confirmedCollection')(function* confirmed(
  evidence: EvidenceScenario,
) {
  const payment = yield* evidence.createPayment();
  const collect = yield* evidence.startOperation({
    amountMinor: 100_000,
    operationKey: 'collect-1',
    paymentId: payment.paymentId,
  });
  const authority = yield* evidence.configureAuthority();
  const receipt = yield* evidence.recordObservation({
    amountMinor: 100_000,
    economicEffectKey: 'gopay:payment:1',
    factKind: 'COLLECTION_CONFIRMED',
    occurrenceId: `callback-${randomUUID()}`,
    operationId: collect.operationId,
    paymentId: payment.paymentId,
    sourceAuthorityId: authority,
  });
  const decision = yield* interpret(
    evidence,
    payment.paymentId,
    qualified({ amount: czk(100_000), operationId: collect.operationId, sourceAuthorityId: authority }),
  );
  expect(PaymentEvidenceDecision.$is('TRANSITION')(decision)).toBe(true);
  const settled = yield* evidence.settle(payment.paymentId, collect.operationId, 1, 'EFFECT_CONFIRMED');
  return { authority, collect: settled, payment, receipt };
});

/** Readable summaries of the shared calculators' decisions (exhaustive matches, no hand tag checks). */
const ledgerSummary = (ledger: PaymentFundsLedgerCase) =>
  PaymentFundsLedger.$match(ledger, {
    Established: ({ collected, confirmedReturned, remaining }) =>
      `Established collected=${collected.amountMinor} returned=${confirmedReturned.amountMinor} remaining=${remaining.amountMinor}`,
    Held: ({ reason }) => `Held ${reason}`,
    NotCollected: () => 'NotCollected',
  });
const coverageSummary = (decision: PrepaidCoverageDecisionCase) =>
  PrepaidCoverageDecision.$match(decision, {
    Covered: () => 'Covered',
    Held: ({ reason }) => `Held ${reason}`,
    NotCovered: ({ reason }) => `NotCovered ${reason}`,
    ZeroPayable: () => 'ZeroPayable',
  });

const fundsOf = (evidence: EvidenceScenario, paymentId: string) =>
  evidence.evidenceAggregate(paymentId).pipe(Effect.map((loaded) => paymentFundsSnapshotOf(loaded.current)));

const correctionEffectTag = (decision: PaymentEvidenceDecisionCase) =>
  PaymentEvidenceDecision.$match(decision, {
    CONFLICT: () => 'CONFLICT',
    CORRECTION: ({ effect }) =>
      PaymentCorrectionEffect.$match(effect, {
        RECORD_ONLY: () => 'RECORD_ONLY',
        REDUCE_ESTABLISHED_COLLECTION: () => 'REDUCE_ESTABLISHED_COLLECTION',
        REOPEN_TO_CONFLICT: () => 'REOPEN_TO_CONFLICT',
      }),
    HOLD: () => 'HOLD',
    NO_CHANGE: () => 'NO_CHANGE',
    TRANSITION: () => 'TRANSITION',
  });

const GOPAY_SOURCE = {
  accountRef: 'gopay-account-1',
  environment: 'production',
  sourceKind: 'PAYMENT_GATEWAY',
  sourceSystem: 'GOPAY',
} as const;

/** The original gateway account as the configured GATEWAY_OUTCOME authority, configured through its Action. */
const configureGopay = (evidence: EvidenceScenario) =>
  evidence.configureSource({
    factFamily: 'GATEWAY_OUTCOME',
    reason: 'GoPay callbacks are the gateway outcome authority',
    refundRoute: false,
    source: GOPAY_SOURCE,
    status: 'ACTIVE',
    submitterPrincipalIds: [evidence.scope.principalId],
  });

/** One GoPay callback; `fields` carries exactly the statement members the scenario names. */
const gopayStatement = <
  Fields extends {
    readonly amount?: { readonly amountMinor: number; readonly currency: 'CZK' };
    readonly correctsObservationId?: string;
    readonly economicEffectKey?: string;
    readonly factKind: 'COLLECTION_CONFIRMED' | 'REFUND_CONFIRMED' | 'SOURCE_CORRECTION';
    readonly operationId?: string;
    readonly paymentId?: string;
  },
>(
  fields: Fields,
) => ({
  factFamily: 'GATEWAY_OUTCOME' as const,
  source: GOPAY_SOURCE,
  sourceOccurrenceId: `gopay-callback-${randomUUID()}`,
  sourceRevision: 0,
  ...fields,
});

const gopayRefundStatement = (fields: Parameters<typeof gopayStatement>[0]) => ({
  ...gopayStatement(fields),
  factFamily: 'REFUND_EXECUTION' as const,
});

/** A GoPay 1000 CZK collection confirmation of one COLLECT under the given economic effect key. */
const gopayChargeOf =
  (evidence: EvidenceScenario, paymentId: string, operationId: string) => (economicEffectKey: string) =>
    evidence.accept(
      gopayStatement({
        amount: czk(100_000),
        economicEffectKey,
        factKind: 'COLLECTION_CONFIRMED',
        operationId,
        paymentId,
      }),
    );

const itemsBasis = (itemRef: string, amountMinor: number) =>
  Schema.decodeUnknownSync(PaymentRefundBasisSchema)({
    _tag: 'REFUNDABLE_ITEMS',
    items: [{ amountMinor, currency: 'CZK', itemRef, sourceEvidenceRef: `aftercare-${itemRef}` }],
  });

const BANK_REFUND_SOURCE = {
  accountRef: 'refund-account-a',
  environment: 'production',
  sourceKind: 'BANK_ACCOUNTING',
  sourceSystem: 'erp-primary',
} as const;

/** A bank-transfer Payment whose 1000 CZK collection is confirmed. */
const collectedBankPayment = Effect.fn('collectedBankPayment')(function* collectedBankPayment(
  evidence: EvidenceScenario,
  operationKey: string,
) {
  const payment = yield* evidence.createPayment(100_000, BANK_BINDING, 'BANK_TRANSFER_ADVANCE');
  const collect = yield* evidence.startOperation({
    amountMinor: 100_000,
    binding: BANK_BINDING,
    operationKey,
    paymentId: payment.paymentId,
  });
  yield* evidence.settle(payment.paymentId, collect.operationId, 1, 'EFFECT_CONFIRMED');
  return { collect, payment };
});

/** A pending REFUND of the collection through the configured bank refund route. */
const pendingBankRefund = (
  evidence: EvidenceScenario,
  routeAuthorityId: string,
  paid: { readonly collect: { readonly operationId: string }; readonly payment: { readonly paymentId: string } },
  amountMinor = 60_000,
) =>
  evidence.inTransaction((aggregate) =>
    aggregate.insertOperation({
      amount: czk(amountMinor),
      binding: BANK_BINDING,
      initialOutcome: 'PENDING',
      kind: 'REFUND',
      materialRequest: { amountMinor, currency: 'CZK', kind: 'REFUND' },
      operationKey: `refund-${randomUUID()}`,
      paymentId: paid.payment.paymentId,
      provenance: evidence.provenance(),
      refundBasis: itemsBasis('item-1', amountMinor),
      refundExecutionRoute: Schema.decodeUnknownSync(PaymentRefundExecutionRouteSchema)({
        ...BANK_REFUND_SOURCE,
        routeKind: 'BANK_ACCOUNTING',
        sourceAuthorityId: routeAuthorityId,
        sourceAuthorityRevision: 1,
      }),
      targetOperationId: paid.collect.operationId,
    }),
  );

/** The bank's statement of one return (one source-scoped economic effect) against an operation. */
const bankReturnOf =
  (evidence: EvidenceScenario, economicEffectKey: string, amountMinor = 60_000) =>
  (paymentId: string, operationId: string) =>
    evidence.accept({
      amount: czk(amountMinor),
      economicEffectKey,
      factFamily: 'REFUND_EXECUTION',
      factKind: 'REFUND_CONFIRMED',
      operationId,
      paymentId,
      source: BANK_REFUND_SOURCE,
      sourceOccurrenceId: `bank-line-${randomUUID()}`,
      sourceRevision: 1,
    });

const closeReturnCase = (evidence: EvidenceScenario, caseId: string | undefined) =>
  evidence.decide({
    caseId: caseId ?? '',
    decision: { _tag: 'CLOSE_CASE', evidenceRef: 'erp-bank-return' },
    reason: 'The return is counted as a prior return of the collection',
  });

/** The source takes 100 CZK back from a return statement it issued. */
const correctReturn = (evidence: EvidenceScenario, paymentId: string, observationId: string) =>
  evidence.accept({
    amount: czk(10_000),
    correctsObservationId: observationId,
    economicEffectKey: `erp:bank-return:correction:${randomUUID()}`,
    factFamily: 'REFUND_EXECUTION',
    factKind: 'SOURCE_CORRECTION',
    paymentId,
    source: BANK_REFUND_SOURCE,
    sourceOccurrenceId: `bank-line-${randomUUID()}`,
    sourceRevision: 1,
  });

/** A bank return statement that names its Payment but no operation. */
const unassignedBankReturn = (
  evidence: EvidenceScenario,
  paymentId: string,
  economicEffectKey: string,
  amountMinor: number,
) =>
  evidence.accept({
    amount: czk(amountMinor),
    economicEffectKey,
    factFamily: 'REFUND_EXECUTION',
    factKind: 'REFUND_CONFIRMED',
    paymentId,
    source: BANK_REFUND_SOURCE,
    sourceOccurrenceId: `bank-line-${randomUUID()}`,
    sourceRevision: 1,
  });

const attachReturn = (
  evidence: EvidenceScenario,
  caseId: string | undefined,
  observationId: string,
  operationId: string,
) =>
  evidence.decide({
    caseId: caseId ?? '',
    decision: { _tag: 'ATTACH_EVIDENCE', observationId, operationId },
    reason: 'Operator assigns the bank line',
  });

const codCarrier = {
  accountRef: 'dpd-merchant-12',
  environment: 'production',
  sourceKind: 'CARRIER',
  sourceSystem: 'dpd',
} as const satisfies PaymentSourceBinding;

const codOfferBinding: PaymentExecutionBinding = {
  _tag: 'COD_DELIVERY_OFFER',
  capabilityEvidenceRef: 'dpd-cod-capability-evidence',
  carrier: { accountRef: 'dpd-merchant-12', environment: 'production', sourceSystem: 'dpd' },
  deliveryOfferRef: 'dpd-home-delivery-offer-1',
};

const posOperator = {
  accountRef: 'pos-drawer-1',
  environment: 'production',
  sourceKind: 'LOCAL_POS_OPERATOR',
  sourceSystem: 'store-pos',
} as const satisfies PaymentSourceBinding;

const pickupBinding: PaymentExecutionBinding = {
  _tag: 'PICKUP_CAPABILITY',
  capabilityEvidenceRef: 'pickup-capability-evidence-1',
  pickupCapabilityRef: 'pickup-prague-1',
};

/** A pending 1000 CZK COLLECT of a Payment whose execution binding names a selected capability. */
const capabilityCollect = Effect.fn('EvidenceReconciliationTest.capabilityCollect')(function* capabilityCollect(
  evidence: EvidenceScenario,
  binding: PaymentExecutionBinding,
  method: 'CASH_ON_DELIVERY' | 'PAY_ON_PICKUP_OR_ON_SITE',
) {
  const payment = yield* evidence.createPayment(100_000, binding, method);
  const collect = yield* evidence.startOperation({
    amountMinor: 100_000,
    binding,
    operationKey: 'collect-1',
    paymentId: payment.paymentId,
  });
  return { collect, payment };
});

/** Attaches a held observation to the COLLECT, then reports the refusal code and the COLLECT outcome. */
const attachHeldToCollect = Effect.fn('EvidenceReconciliationTest.attachHeldToCollect')(function* attachHeldToCollect(
  evidence: EvidenceScenario,
  held: { readonly observationId: string; readonly reconciliationCaseId?: string | undefined },
  paymentId: string,
  operationId: string,
) {
  const refusal = yield* failureCodeOf(
    evidence.decide({
      caseId: held.reconciliationCaseId ?? '',
      decision: { _tag: 'ATTACH_EVIDENCE', observationId: held.observationId, operationId },
      reason: 'Operator attaches the held collection statement',
    }),
  );
  const after = yield* evidence.inTransaction((aggregate) => aggregate.loadAggregate(paymentId));
  const outcome = after.operations.find((operation) => operation.operationId === operationId)?.outcome;
  return { outcome, refusal };
});

const correctionCountsOnceScenario = Effect.gen(function* correctionCountsOnce() {
  const evidence = yield* scenario();
  const payment = yield* evidence.createPayment(100_000, BANK_BINDING, 'BANK_TRANSFER_ADVANCE');
  const source = {
    accountRef: 'receipt-account-1',
    environment: 'production',
    sourceKind: 'BANK_ACCOUNTING',
    sourceSystem: 'erp-primary',
  } as const;
  const authority = yield* evidence.configureSource({
    factFamily: 'BANK_ACCOUNTING_RECEIPT',
    method: 'BANK_TRANSFER_ADVANCE',
    reason: 'The ERP receipt export is the bank receipt authority',
    refundRoute: false,
    source,
    status: 'ACTIVE',
    submitterPrincipalIds: [evidence.scope.principalId],
  });
  yield* evidence.startOperation({
    amountMinor: 100_000,
    binding: {
      _tag: 'BANK_ACCOUNTING_RECEIPT',
      receiptAuthority: {
        accountRef: source.accountRef,
        environment: source.environment,
        sourceAuthorityId: authority.sourceAuthorityId,
        sourceSystem: source.sourceSystem,
      },
    },
    operationKey: 'collect-1',
    paymentId: payment.paymentId,
  });
  const statement = <
    Fields extends {
      readonly amount: { readonly amountMinor: number; readonly currency: 'CZK' };
      readonly correctsObservationId?: string;
      readonly economicEffectKey: string;
      readonly factKind: 'COLLECTION_CONFIRMED' | 'SOURCE_CORRECTION';
    },
  >(
    fields: Fields,
  ) => ({
    factFamily: 'BANK_ACCOUNTING_RECEIPT' as const,
    paymentId: payment.paymentId,
    source,
    sourceOccurrenceId: `erp-export-${randomUUID()}`,
    sourceRevision: 1,
    ...fields,
  });
  const collected = () =>
    evidence.inTransaction((aggregate) =>
      aggregate
        .loadAggregate(payment.paymentId)
        .pipe(Effect.map((loaded) => ledgerSummary(computePaymentFunds(paymentFundsSnapshotOf(loaded))))),
    );
  const receipt = {
    amount: czk(100_000),
    economicEffectKey: 'bank:line:1',
    factKind: 'COLLECTION_CONFIRMED',
  } as const;
  const correctionOf = (correctsObservationId: string) => ({
    amount: czk(30_000),
    correctsObservationId,
    economicEffectKey: 'bank:line:1:correction',
    factKind: 'SOURCE_CORRECTION' as const,
  });
  const receiptA = yield* evidence.accept(statement(receipt));
  const correctionA = yield* evidence.accept(statement(correctionOf(receiptA.observationId)));
  expect(correctionA.interpretation).toBe('CORRECTION');
  expect(yield* collected()).toBe('Established collected=70000 returned=0 remaining=70000');
  // The ERP re-exports the receipt line and re-issues the same correction for the re-export.
  const receiptB = yield* evidence.accept(statement(receipt));
  expect(receiptB.interpretation).toBe('NO_CHANGE');
  const correctionB = yield* evidence.accept(statement(correctionOf(receiptB.observationId)));
  expect(correctionB).toMatchObject({ acceptanceOutcome: 'ACCEPTED_OBSERVATION', interpretation: 'NO_CHANGE' });
  expect(yield* collected()).toBe('Established collected=70000 returned=0 remaining=70000');
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('#1151 Duplicate and corroborating observations describe one effect and count once', () =>
    Effect.gen(function* duplicateAndCorroborating() {
      const evidence = yield* scenario();
      const { authority, collect, payment } = yield* confirmedCollection(evidence);
      // The identical source occurrence is idempotent: the native occurrence identity refuses a second row.
      const occurrenceId = `callback-dup-${randomUUID()}`;
      const spec = {
        amountMinor: 100_000,
        factKind: 'COLLECTION_CONFIRMED' as const,
        occurrenceId,
        operationId: collect.operationId,
        paymentId: payment.paymentId,
        sourceAuthorityId: authority,
      };
      yield* evidence.recordObservation(spec);
      yield* expectSqlFailure(evidence.recordObservation(spec), '23505', 'payment_observations_occurrence_uk');
      // A different qualified observation of the same economic effect corroborates; it adds no money.
      const corroboration = yield* interpret(
        evidence,
        payment.paymentId,
        qualified({
          amount: czk(100_000),
          economicEffectKey: 'gopay:payment:1',
          operationId: collect.operationId,
          sourceAuthorityId: authority,
        }),
      );
      expect(corroboration).toEqual(
        PaymentEvidenceDecision.NO_CHANGE({
          operationId: collect.operationId,
          reason: 'CORROBORATES_ESTABLISHED_OUTCOME',
        }),
      );
      const funds = computePaymentFunds(yield* fundsOf(evidence, payment.paymentId));
      expect(ledgerSummary(funds)).toBe('Established collected=100000 returned=0 remaining=100000');
      expect((yield* evidence.rows.transitions(collect.operationId)).map((row) => row.toOutcome)).toEqual([
        'PENDING',
        'EFFECT_CONFIRMED',
      ]);
    }),
  );

  suite.effect('#1151 Late refund does not erase collection or preserve a stale proof', () =>
    Effect.gen(function* lateRefund() {
      const evidence = yield* scenario();
      const { authority, collect, payment } = yield* confirmedCollection(evidence);
      const before = yield* fundsOf(evidence, payment.paymentId);
      expect(coverageSummary(decidePrepaidCoverage(before))).toBe('Covered');
      const loaded = yield* evidence.evidenceAggregate(payment.paymentId);
      const proofRevision = loaded.current.payment.coverageRevision;
      yield* evidence.issuePrepaidProof(payment.paymentId, proofRevision);

      const refund = yield* evidence.startOperation({
        amountMinor: 40_000,
        kind: 'REFUND',
        operationKey: 'refund-items-1',
        paymentId: payment.paymentId,
        refundBasis: {
          _tag: 'REFUNDABLE_ITEMS',
          items: [{ amountMinor: 40_000, currency: 'CZK', itemRef: 'line-1', sourceEvidenceRef: 'order-line-1' }],
        },
        refundExecutionRoute: yield* evidence.refundRouteOf(authority),
        targetOperationId: collect.operationId,
      });
      yield* evidence.recordObservation({
        amountMinor: 40_000,
        factKind: 'REFUND_CONFIRMED',
        operationId: refund.operationId,
        paymentId: payment.paymentId,
        sourceAuthorityId: authority,
      });
      const decision = yield* interpret(
        evidence,
        payment.paymentId,
        qualified({
          amount: czk(40_000),
          factKind: 'REFUND_CONFIRMED',
          operationId: refund.operationId,
          sourceAuthorityId: authority,
        }),
      );
      expect(decision).toEqual(
        PaymentEvidenceDecision.TRANSITION({
          expectedOutcomeRevision: 1,
          from: 'PENDING',
          operationId: refund.operationId,
          to: 'EFFECT_CONFIRMED',
        }),
      );
      yield* evidence.settle(payment.paymentId, refund.operationId, 1, 'EFFECT_CONFIRMED');

      // The refund is a separate effect; the proven collection and its history stay intact.
      const operations = yield* evidence.rows.operations(payment.paymentId);
      expect(operations.map((row) => [row.kind, row.outcome])).toEqual([
        ['COLLECT', 'EFFECT_CONFIRMED'],
        ['REFUND', 'EFFECT_CONFIRMED'],
      ]);
      expect((yield* evidence.rows.transitions(collect.operationId)).map((row) => row.toOutcome)).toEqual([
        'PENDING',
        'EFFECT_CONFIRMED',
      ]);
      // The previous prepaid proof cannot validate against the reduced coverage.
      const after = yield* evidence.evidenceAggregate(payment.paymentId);
      const decisionAfter = decidePrepaidCoverage(paymentFundsSnapshotOf(after.current));
      expect(coverageSummary(decisionAfter)).toBe('NotCovered CONFIRMED_RETURN_REDUCED_COVERAGE');
      expect(
        isPrepaidProofCurrent({
          currentCoverageRevision: after.current.payment.coverageRevision,
          decision: decisionAfter,
          proofCoverageRevision: proofRevision,
        }),
      ).toBe(false);
      expect(ledgerSummary(computePaymentFunds(paymentFundsSnapshotOf(after.current)))).toBe(
        'Established collected=100000 returned=40000 remaining=60000',
      );
    }),
  );

  suite.effect('#1151 a return that no Payment operation explains is held debt and blocks the stale proof', () =>
    Effect.gen(function* unmatchedReturn() {
      const evidence = yield* scenario();
      const { authority, collect, payment } = yield* confirmedCollection(evidence);
      const loaded = yield* evidence.evidenceAggregate(payment.paymentId);
      const proofRevision = loaded.current.payment.coverageRevision;
      const decision = yield* interpret(
        evidence,
        payment.paymentId,
        qualified({
          amount: czk(40_000),
          factKind: 'REFUND_CONFIRMED',
          operationId: collect.operationId,
          sourceAuthorityId: authority,
        }),
      );
      expect(decision).toEqual(
        PaymentEvidenceDecision.HOLD({ operationId: collect.operationId, reason: 'UNMATCHED_RETURN_EFFECT' }),
      );
      yield* evidence.openCase('AMBIGUOUS_FUNDS', payment.paymentId, collect.operationId);
      const after = yield* evidence.evidenceAggregate(payment.paymentId);
      const snapshot = paymentFundsSnapshotOf(after.current);
      expect(ledgerSummary(computePaymentFunds(snapshot))).toBe('Held UNRESOLVED_EVIDENCE');
      expect(
        isPrepaidProofCurrent({
          currentCoverageRevision: after.current.payment.coverageRevision,
          decision: decidePrepaidCoverage(snapshot),
          proofCoverageRevision: proofRevision,
        }),
      ).toBe(false);
      // No refund operation was fabricated for the observed return.
      expect(yield* evidence.rows.operations(payment.paymentId)).toHaveLength(1);
    }),
  );

  suite.effect(
    '#1151 A source corrects a statement rather than reversing money; history keeps the original evidence',
    () =>
      Effect.gen(function* sourceCorrection() {
        const evidence = yield* scenario();
        const { authority, collect, payment, receipt } = yield* confirmedCollection(evidence);
        const [receiptBefore] = yield* evidence.rows.observation(receipt);
        const proofRevision = (yield* evidence.evidenceAggregate(payment.paymentId)).current.payment.coverageRevision;
        yield* evidence.issuePrepaidProof(payment.paymentId, proofRevision);
        // The candidate is interpreted against the locked aggregate before it is recorded (source lane order).
        const decision = yield* interpret(
          evidence,
          payment.paymentId,
          qualified({
            correctsObservationId: receipt,
            factKind: 'SOURCE_CORRECTION',
            operationId: collect.operationId,
            sourceAuthorityId: authority,
          }),
        );
        expect(correctionEffectTag(decision)).toBe('REOPEN_TO_CONFLICT');
        // The same correction carrying a smaller amount reduces the established collection instead of
        // reopening it. It is interpreted here, while the collection is still EFFECT_CONFIRMED: after the
        // settle below the corrected fact no longer matches that outcome and every correction is RECORD_ONLY.
        const partial = yield* interpret(
          evidence,
          payment.paymentId,
          qualified({
            amount: czk(30_000),
            correctsObservationId: receipt,
            factKind: 'SOURCE_CORRECTION',
            operationId: collect.operationId,
            sourceAuthorityId: authority,
          }),
        );
        expect(correctionEffectTag(partial)).toBe('REDUCE_ESTABLISHED_COLLECTION');
        const correction = yield* evidence.recordObservation({
          correctionEffect: 'REOPEN_TO_CONFLICT',
          correctsObservationId: receipt,
          factKind: 'SOURCE_CORRECTION',
          operationId: collect.operationId,
          paymentId: payment.paymentId,
          sourceAuthorityId: authority,
        });
        yield* evidence.settle(payment.paymentId, collect.operationId, 2, 'CONFLICT');
        yield* evidence.openCase('OPERATION_CONFLICT', payment.paymentId, collect.operationId);

        // The original observation and its acceptance audit are immutable.
        const [receiptAfter] = yield* evidence.rows.observation(receipt);
        expect(receiptAfter).toEqual(receiptBefore);
        // No fictitious refund or reversal effect exists; coverage is held and the proof is unusable.
        const after = yield* evidence.evidenceAggregate(payment.paymentId);
        expect(after.current.operations.map((operation) => operation.kind)).toEqual(['COLLECT']);
        const snapshot = paymentFundsSnapshotOf(after.current);
        expect(ledgerSummary(computePaymentFunds(snapshot))).toBe('Held UNRESOLVED_EVIDENCE');
        expect(
          isPrepaidProofCurrent({
            currentCoverageRevision: after.current.payment.coverageRevision,
            decision: decidePrepaidCoverage(snapshot),
            proofCoverageRevision: proofRevision,
          }),
        ).toBe(false);

        // The explicit historical projection shows the statement, its correction lineage and the proof as issued.
        const history = yield* evidence.history(payment.paymentId);
        expect(history.projection).toBe('HISTORICAL_IMMUTABLE');
        expect(history.currentValidityClaimed).toBe(false);
        expect(
          history.observations.map((observation) => [
            observation.observationId,
            observation.factKind,
            Option.getOrUndefined(observation.correctsObservationId),
          ]),
        ).toEqual([
          [receipt, 'COLLECTION_CONFIRMED', undefined],
          [correction, 'SOURCE_CORRECTION', receipt],
        ]);
        expect(history.transitions.map((transition) => transition.toOutcome)).toEqual([
          'PENDING',
          'EFFECT_CONFIRMED',
          'CONFLICT',
        ]);
        expect(history.authorizations).toHaveLength(1);
        expect(history.operations.map((operation) => operation.provenance.compositionRevision)).toEqual([
          COMPOSITION_R1,
        ]);
      }),
  );

  suite.effect('#1151 a partial correction reduces Current coverage without a refund operation', () =>
    Effect.gen(function* partialCorrection() {
      const evidence = yield* scenario();
      const { authority, collect, payment, receipt } = yield* confirmedCollection(evidence);
      const proofRevision = (yield* evidence.evidenceAggregate(payment.paymentId)).current.payment.coverageRevision;
      yield* evidence.recordObservation({
        amountMinor: 30_000,
        correctionEffect: 'REDUCE_ESTABLISHED_COLLECTION',
        correctsObservationId: receipt,
        factKind: 'SOURCE_CORRECTION',
        operationId: collect.operationId,
        paymentId: payment.paymentId,
        sourceAuthorityId: authority,
      });
      yield* evidence.inTransaction((aggregate) => aggregate.bumpCoverageRevision(payment.paymentId));
      const after = yield* evidence.evidenceAggregate(payment.paymentId);
      const snapshot = paymentFundsSnapshotOf(after.current);
      expect(ledgerSummary(computePaymentFunds(snapshot))).toBe(
        'Established collected=70000 returned=0 remaining=70000',
      );
      expect(coverageSummary(decidePrepaidCoverage(snapshot))).toBe('NotCovered COLLECTION_REDUCED_BY_CORRECTION');
      expect(after.current.payment.coverageRevision).toBeGreaterThan(proofRevision);
      expect(after.current.operations).toHaveLength(1);
    }),
  );

  suite.effect(
    '#1151 a correction of a collection later reconciled not effected never reduces the retry that collected',
    () =>
      Effect.gen(function* correctionStaysWithItsCollection() {
        const evidence = yield* scenario();
        const { authority, collect, payment, receipt } = yield* confirmedCollection(evidence);
        yield* evidence.recordObservation({
          amountMinor: 1000,
          correctionEffect: 'REDUCE_ESTABLISHED_COLLECTION',
          correctsObservationId: receipt,
          factKind: 'SOURCE_CORRECTION',
          operationId: collect.operationId,
          paymentId: payment.paymentId,
          sourceAuthorityId: authority,
        });
        // Collection A is later reconciled as not effected, and retry B proves the whole collection.
        yield* evidence.settle(payment.paymentId, collect.operationId, 2, 'CONFLICT');
        yield* evidence.settle(payment.paymentId, collect.operationId, 3, 'NOT_EFFECTED_CONFIRMED');
        const retry = yield* evidence.startOperation({
          amountMinor: 100_000,
          operationKey: 'collect-retry',
          paymentId: payment.paymentId,
        });
        yield* evidence.settle(payment.paymentId, retry.operationId, 1, 'EFFECT_CONFIRMED');
        const snapshot = paymentFundsSnapshotOf((yield* evidence.evidenceAggregate(payment.paymentId)).current);
        expect(ledgerSummary(computePaymentFunds(snapshot))).toBe(
          'Established collected=100000 returned=0 remaining=100000',
        );
      }),
  );

  suite.effect(
    '#1151 governed reconciliation attaches qualified evidence, closes the case and never fabricates money',
    () =>
      Effect.gen(function* governedReconciliation() {
        const evidence = yield* scenario();
        const payment = yield* evidence.createPayment();
        const collect = yield* evidence.startOperation({
          amountMinor: 100_000,
          operationKey: 'collect-conflict',
          paymentId: payment.paymentId,
        });
        yield* evidence.settle(payment.paymentId, collect.operationId, 1, 'CONFLICT');
        const caseId = yield* evidence.openCase('OPERATION_CONFLICT', payment.paymentId, collect.operationId);
        const active = yield* evidence.configureAuthority();
        const revoked = yield* evidence.configureAuthority('REVOKED');
        const statement = (sourceAuthorityId?: string) =>
          evidence.recordObservation({
            acceptanceOutcome: sourceAuthorityId === undefined ? 'UNAUTHORIZED_SOURCE' : 'HELD_UNRESOLVED',
            amountMinor: 100_000,
            factKind: 'COLLECTION_CONFIRMED',
            operationId: collect.operationId,
            paymentId: payment.paymentId,
            sourceAuthorityId,
          });
        const fromRevoked = yield* statement(revoked);
        const unauthorized = yield* statement();
        const qualifiedStatement = yield* statement(active);
        const attach = (observationId: string) =>
          evidence.decide({
            caseId,
            decision: { _tag: 'ATTACH_EVIDENCE', observationId },
            reason: 'Bank statement proves the collection',
          });
        expect(yield* failureCodeOf(attach(fromRevoked))).toBe('payment_reconciliation_evidence_not_qualified');
        expect(yield* failureCodeOf(attach(unauthorized))).toBe('payment_reconciliation_evidence_not_qualified');
        expect(yield* failureCodeOf(attach(randomUUID()))).toBe('payment_reconciliation_evidence_not_found');

        const attached = yield* attach(qualifiedStatement);
        expect(attached).toMatchObject({ caseStatus: 'OPEN', decision: { decisionKind: 'ATTACH_EVIDENCE' } });
        expect(Option.getOrUndefined(attached.outcomeChange)).toMatchObject({
          fromOutcome: 'CONFLICT',
          toOutcome: 'EFFECT_CONFIRMED',
        });
        const transitions = yield* evidence.rows.transitions(collect.operationId);
        expect(transitions.at(-1)).toMatchObject({
          causeId: attached.decision.decisionId,
          causeKind: 'RECONCILIATION',
          toOutcome: 'EFFECT_CONFIRMED',
        });
        const [changed] = yield* evidence
          .outbox(OUTCOME_CHANGED)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(OutcomeChangedSchema))));
        expect(changed).toMatchObject({
          cause: { _tag: 'RECONCILIATION', decisionId: attached.decision.decisionId },
          fromOutcome: 'CONFLICT',
          toOutcome: 'EFFECT_CONFIRMED',
        });

        const coverageBefore = (yield* evidence.evidenceAggregate(payment.paymentId)).current.payment.coverageRevision;
        const closed = yield* evidence.decide({
          caseId,
          decision: { _tag: 'CLOSE_CASE', evidenceRef: 'bank-statement-2026-11-09' },
          reason: 'The conflict is resolved by the bank statement',
        });
        expect(closed).toMatchObject({ caseRevision: 2, caseStatus: 'CLOSED' });
        const coverageAfter = (yield* evidence.evidenceAggregate(payment.paymentId)).current.payment.coverageRevision;
        expect(coverageAfter).toBe(coverageBefore + 1);
        expect(
          yield* failureCodeOf(
            evidence.decide({ caseId, decision: { _tag: 'CLASSIFY_CONFLICT' }, reason: 'Late classification' }),
          ),
        ).toBe('payment_reconciliation_case_already_closed');
        expect(yield* evidence.rows.decisions(caseId)).toHaveLength(2);
        expect(yield* evidence.rows.operations(payment.paymentId)).toHaveLength(1);

        // A foreign scope cannot see or decide the case.
        const foreign = yield* scenario();
        expect(
          yield* failureCodeOf(
            foreign.decide({ caseId, decision: { _tag: 'CLASSIFY_CONFLICT' }, reason: 'Foreign decision' }),
          ),
        ).toBe('payment_reconciliation_case_not_found');
        expect(yield* failureCodeOf(foreign.history(payment.paymentId))).toBe('read_handler_not_found');
      }),
  );

  suite.effect('#1151 an operation case with no authoritative observation cannot classify a conflict', () =>
    Effect.gen(function* classifyConflict() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment();
      const collect = yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-classify',
        paymentId: payment.paymentId,
      });
      const caseId = yield* evidence.openCase('UNRESOLVED_OPERATION', payment.paymentId, collect.operationId);
      const classified = yield* failureCodeOf(
        evidence.decide({
          caseId,
          decision: { _tag: 'CLASSIFY_CONFLICT' },
          reason: 'Contradictory provider and bank statements',
        }),
      );
      expect(classified).toBe('payment_reconciliation_evidence_not_qualified');
      expect(yield* evidence.rows.decisions(caseId)).toEqual([]);
      const debt = yield* evidence.debt({ paymentId: payment.paymentId });
      expect(debt.awaitingEvidence.map((operation) => operation.outcome)).toEqual(['PENDING']);
      expect(debt.openCases.map((open) => open.caseId)).toEqual([caseId]);
      const scopeWide = yield* evidence.debt();
      expect(scopeWide.openCases.map((open) => open.caseId)).toContain(caseId);
    }),
  );

  suite.effect('#1151 concurrent reconciliation decisions on one case serialize: one closes, the other conflicts', () =>
    Effect.gen(function* concurrentDecisions() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment();
      const collect = yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-race-close',
        paymentId: payment.paymentId,
      });
      yield* evidence.settle(payment.paymentId, collect.operationId, 1, 'NOT_EFFECTED_CONFIRMED');
      const caseId = yield* evidence.openCase('UNRESOLVED_OPERATION', payment.paymentId, collect.operationId);
      // Two distinct Core invocations (distinct idempotency keys) race on the same case.
      const close = () =>
        evidence.decide({
          caseId,
          decision: { _tag: 'CLOSE_CASE', evidenceRef: 'provider-lookup-404' },
          reason: 'Provider lookup proves non-execution',
        });
      const fibers = yield* Effect.forEach([0, 1], () => Effect.forkChild(Effect.result(close())));
      const results = yield* Fiber.joinAll(fibers);
      expect(results.filter(Result.isSuccess)).toHaveLength(1);
      const failures = results.flatMap((result) => (Result.isFailure(result) ? [result.failure] : []));
      expect(failures.map((failure) => failure.code)).toEqual(['payment_reconciliation_case_already_closed']);
      expect(yield* evidence.rows.decisions(caseId)).toHaveLength(1);
    }),
  );

  suite.effect('#1151 Same business identity changes meaning: the reused operation key is a CONFLICT', () =>
    Effect.gen(function* changedMeaning() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment(120_000);
      yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-1000',
        paymentId: payment.paymentId,
      });
      expect(
        yield* failureCodeOf(
          evidence.startOperation({ amountMinor: 120_000, operationKey: 'collect-1000', paymentId: payment.paymentId }),
        ),
      ).toBe('payment_operation_material_conflict');
      expect(yield* evidence.rows.operations(payment.paymentId)).toHaveLength(1);
    }),
  );

  suite.effect('#1151 Closing a held return case never discards a qualified refund or restores full coverage', () =>
    Effect.gen(function* closeKeepsQualifiedReturn() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment();
      const collect = yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-1',
        paymentId: payment.paymentId,
      });
      yield* configureGopay(evidence);
      const confirmed = yield* evidence.accept(
        gopayStatement({
          amount: czk(100_000),
          economicEffectKey: 'gopay:payment:1',
          factKind: 'COLLECTION_CONFIRMED',
          operationId: collect.operationId,
          paymentId: payment.paymentId,
        }),
      );
      expect(confirmed).toMatchObject({ acceptanceOutcome: 'ACCEPTED_OBSERVATION', interpretation: 'TRANSITION' });
      // A qualified provider callback proves 400 CZK went back to the customer outside OntOS.
      const returned = yield* evidence.accept(
        gopayStatement({
          amount: czk(40_000),
          economicEffectKey: 'gopay:refund:1',
          factKind: 'REFUND_CONFIRMED',
          operationId: collect.operationId,
          paymentId: payment.paymentId,
        }),
      );
      expect(returned).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED', interpretation: 'HOLD' });
      expect(yield* evidence.coverage(payment.paymentId)).toBe('Held UNRESOLVED_EVIDENCE');

      // The return names the established COLLECT, so the funds reader already counts it once whether or not its
      // case is closed (#1150): closing with a free-text note keeps that money counted and leaves no open case.
      const closed = yield* evidence.decide({
        caseId: returned.reconciliationCaseId ?? '',
        decision: { _tag: 'CLOSE_CASE', evidenceRef: 'operator-note-ignore' },
        reason: 'Closing the held refund callback',
      });
      expect(closed.caseStatus).toBe('CLOSED');
      expect(yield* evidence.coverage(payment.paymentId)).toBe(
        'Established collected=100000 returned=40000 remaining=60000',
      );
      const debt = yield* evidence.debt({ paymentId: payment.paymentId });
      expect(debt.openCases.map((open) => open.caseId)).not.toContain(returned.reconciliationCaseId);
    }),
  );

  suite.effect(
    '#1151 A source corrects governed-attached collection evidence: the collection reopens like accepted evidence',
    () =>
      Effect.gen(function* correctionOfAttachedEvidence() {
        yield* installPaymentTestCompositionAuthority(COMPOSITION_R1);
        const evidence = yield* scenario();
        const payment = yield* evidence.createPayment();
        const collect = yield* evidence.startOperation({
          amountMinor: 100_000,
          operationKey: 'collect-1',
          paymentId: payment.paymentId,
        });
        yield* configureGopay(evidence);
        const recover = (trigger: 'EXECUTION_OUTCOME_UNKNOWN' | 'LOOKUP_AUTHORITY_UNAVAILABLE') =>
          evidence.recover({
            operationId: collect.operationId,
            paymentId: payment.paymentId,
            reason: 'Lost response',
            trigger,
          });
        yield* recover('EXECUTION_OUTCOME_UNKNOWN');
        yield* recover('LOOKUP_AUTHORITY_UNAVAILABLE');
        const [operationCase] = yield* evidence.rows.cases(payment.paymentId);
        const operationCaseId = operationCase?.caseId ?? '';
        yield* evidence.settle(payment.paymentId, collect.operationId, 2, 'CONFLICT');
        // The only collection statement arrives while the collection is in CONFLICT: held, then attached.
        const statement = yield* evidence.accept(
          gopayStatement({
            amount: czk(100_000),
            factKind: 'COLLECTION_CONFIRMED',
            operationId: collect.operationId,
            paymentId: payment.paymentId,
          }),
        );
        expect(statement.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        const attached = yield* evidence.decide({
          caseId: operationCaseId,
          decision: { _tag: 'ATTACH_EVIDENCE', observationId: statement.observationId },
          reason: 'The callback proves the collection',
        });
        expect(Option.getOrUndefined(attached.outcomeChange)).toMatchObject({ toOutcome: 'EFFECT_CONFIRMED' });
        for (const caseId of [operationCaseId, statement.reconciliationCaseId ?? '']) {
          const closed = yield* evidence.decide({
            caseId,
            decision: { _tag: 'CLOSE_CASE', evidenceRef: 'attached-callback' },
            reason: 'Resolved by attaching the callback',
          });
          expect(closed.caseStatus).toBe('CLOSED');
        }
        expect(yield* evidence.coverage(payment.paymentId)).toBe(
          'Established collected=100000 returned=0 remaining=100000',
        );

        // The authorized source now disproves that only statement.
        const correction = yield* evidence.accept(
          gopayStatement({
            correctsObservationId: statement.observationId,
            factKind: 'SOURCE_CORRECTION',
            operationId: collect.operationId,
            paymentId: payment.paymentId,
          }),
        );
        // The disproof of an attached statement is applied exactly like one of an accepted statement:
        // the collection returns to CONFLICT and its coverage is no longer established.
        expect(correction).toMatchObject({
          acceptanceOutcome: 'ACCEPTED_OBSERVATION',
          interpretation: 'CORRECTION',
          outcomeChange: { from: 'EFFECT_CONFIRMED', operationId: collect.operationId, to: 'CONFLICT' },
        });
        expect(yield* evidence.coverage(payment.paymentId)).not.toMatch(/^Established/u);
        const openCase = (yield* evidence.rows.cases(payment.paymentId)).find(
          (reconciliationCase) => reconciliationCase.status === 'OPEN',
        );
        const correctionCaseId = openCase?.caseId ?? '';
        // A free-text close cannot hand coverage back, and the disproven statement cannot be re-attached.
        const closeCorrection = () =>
          failureCodeOf(
            evidence.decide({
              caseId: correctionCaseId,
              decision: { _tag: 'CLOSE_CASE', evidenceRef: 'operator-note' },
              reason: 'Close the conflict of the disproven statement',
            }),
          );
        expect(
          yield* failureCodeOf(
            evidence.decide({
              caseId: correctionCaseId,
              decision: { _tag: 'ATTACH_EVIDENCE', observationId: statement.observationId },
              reason: 'Re-attach the disproven callback',
            }),
          ),
        ).toBe('payment_reconciliation_evidence_not_qualified');
        expect(yield* closeCorrection()).toBe('payment_reconciliation_obligation_unresolved');
        expect(yield* evidence.coverage(payment.paymentId)).not.toMatch(/^Established/u);
      }),
  );

  suite.effect('#1151 Unassigned received money stays held reconciliation debt; a free-text close is refused', () =>
    Effect.gen(function* unassignedMoneyStaysDebt() {
      const evidence = yield* scenario();
      yield* configureGopay(evidence);
      // 1000 CZK arrived, but the provider callback names no Payment this scope can prove.
      const unassigned = yield* evidence.accept(
        gopayStatement({ amount: czk(100_000), factKind: 'COLLECTION_CONFIRMED' }),
      );
      expect(unassigned).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED', interpretation: 'NOT_INTERPRETED' });
      const caseId = unassigned.reconciliationCaseId ?? '';
      expect(
        yield* failureCodeOf(
          evidence.decide({
            caseId,
            decision: { _tag: 'CLOSE_CASE', evidenceRef: 'nothing-to-see' },
            reason: 'Close the orphan callback',
          }),
        ),
      ).toBe('payment_reconciliation_obligation_unresolved');
      expect((yield* evidence.debt()).openCases.map((open) => open.caseId)).toContain(caseId);
    }),
  );

  suite.effect('#1151 One refund observation confirms at most one REFUND through governed attachment', () =>
    Effect.gen(function* oneObservationOneRefund() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment();
      const collect = yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-1',
        paymentId: payment.paymentId,
      });
      yield* evidence.settle(payment.paymentId, collect.operationId, 1, 'EFFECT_CONFIRMED');
      const refundExecutionRoute = yield* configuredRefundExecutionRouteFor(
        evidence.native.database,
        evidence.scope,
        payment.executionBinding,
      );
      const refund = (key: string) =>
        evidence.startOperation({
          amountMinor: 50_000,
          kind: 'REFUND',
          operationKey: key,
          paymentId: payment.paymentId,
          refundBasis: itemsBasis(key, 50_000),
          refundExecutionRoute,
          targetOperationId: collect.operationId,
        });
      const refundA = yield* refund('refund-a');
      const refundB = yield* refund('refund-b');
      // ONE provider statement (500 CZK returned) that names no operation: held debt.
      const singleReturn = () =>
        evidence.accept(
          gopayRefundStatement({
            amount: czk(50_000),
            economicEffectKey: 'gopay:refund:single',
            factKind: 'REFUND_CONFIRMED',
            paymentId: payment.paymentId,
          }),
        );
      const held = yield* singleReturn();
      expect(held.acceptanceOutcome).toBe('HELD_UNRESOLVED');
      const attachTo = (observationId: string, operationId: string) =>
        evidence.decide({
          caseId: held.reconciliationCaseId ?? '',
          decision: { _tag: 'ATTACH_EVIDENCE', observationId, operationId },
          reason: 'Operator attaches the provider refund statement',
        });
      const first = yield* attachTo(held.observationId, refundA.operationId);
      expect(Option.getOrUndefined(first.outcomeChange)).toMatchObject({ toOutcome: 'EFFECT_CONFIRMED' });
      expect(yield* failureCodeOf(attachTo(held.observationId, refundB.operationId))).toBe(
        'payment_reconciliation_evidence_not_qualified',
      );
      // A re-export of the same economic effect is not a second return either.
      const reExported = yield* singleReturn();
      expect(yield* failureCodeOf(attachTo(reExported.observationId, refundB.operationId))).toBe(
        'payment_reconciliation_evidence_not_qualified',
      );
      const loaded = yield* evidence.inTransaction((aggregate) => aggregate.loadAggregate(payment.paymentId));
      const outcomes = Object.fromEntries(
        loaded.operations.map((operation) => [operation.operationKey, operation.outcome]),
      );
      expect(outcomes).toEqual({
        'collect-1': 'EFFECT_CONFIRMED',
        'refund-a': 'EFFECT_CONFIRMED',
        'refund-b': 'PENDING',
      });
      const funds = computePaymentFunds({ ...paymentFundsSnapshotOf(loaded), unresolvedEvidence: false });
      expect(ledgerSummary(funds)).toBe('Established collected=100000 returned=50000 remaining=0');
    }),
  );

  suite.effect(
    '#1151 A second distinct return held against a confirmed REFUND cannot be attached or closed into it, so its money stays held',
    () =>
      Effect.gen(function* distinctReturnStaysHeld() {
        const evidence = yield* scenario();
        const payment = yield* evidence.createPayment();
        const collect = yield* evidence.startOperation({
          amountMinor: 100_000,
          operationKey: 'collect-1',
          paymentId: payment.paymentId,
        });
        yield* configureGopay(evidence);
        yield* evidence.accept(
          gopayStatement({
            amount: czk(100_000),
            economicEffectKey: 'gopay:payment:1',
            factKind: 'COLLECTION_CONFIRMED',
            operationId: collect.operationId,
            paymentId: payment.paymentId,
          }),
        );
        const refund = yield* evidence.startOperation({
          amountMinor: 40_000,
          kind: 'REFUND',
          operationKey: 'refund-1',
          paymentId: payment.paymentId,
          refundBasis: itemsBasis('item-1', 40_000),
          refundExecutionRoute: yield* configuredRefundExecutionRouteFor(
            evidence.native.database,
            evidence.scope,
            payment.executionBinding,
          ),
          targetOperationId: collect.operationId,
        });
        const returned = (economicEffectKey: string) =>
          evidence.accept(
            gopayRefundStatement({
              amount: czk(40_000),
              economicEffectKey,
              factKind: 'REFUND_CONFIRMED',
              operationId: refund.operationId,
              paymentId: payment.paymentId,
            }),
          );
        expect(yield* returned('gopay:refund:1')).toMatchObject({ acceptanceOutcome: 'ACCEPTED_OBSERVATION' });
        expect(yield* evidence.coverage(payment.paymentId)).toBe(
          'Established collected=100000 returned=40000 remaining=60000',
        );
        // The provider proves a second, distinct 400 CZK went back: it is held, not folded into refund-1.
        const second = yield* returned('gopay:refund:2');
        expect(second).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED', interpretation: 'HOLD' });
        expect(yield* evidence.coverage(payment.paymentId)).toBe('Held UNRESOLVED_EVIDENCE');
        const caseId = second.reconciliationCaseId ?? '';

        // Attaching it to refund-1 would count two returns as one and free 400 CZK to be returned again.
        expect(
          yield* failureCodeOf(
            evidence.decide({
              caseId,
              decision: { _tag: 'ATTACH_EVIDENCE', observationId: second.observationId },
              reason: 'Operator attaches the second refund callback',
            }),
          ),
        ).toBe('payment_reconciliation_evidence_not_qualified');
        expect(
          yield* failureCodeOf(
            evidence.decide({
              caseId,
              decision: { _tag: 'CLOSE_CASE', evidenceRef: 'operator-note' },
              reason: 'Close the second refund callback',
            }),
          ),
        ).toBe('payment_reconciliation_obligation_unresolved');

        // A correction of the held return that names another Payment is itself unresolved: it is no
        // authoritative disproof, so the case still cannot be closed and the money stays held.
        const otherPayment = yield* evidence.createPayment();
        const misdirected = yield* evidence.accept(
          gopayRefundStatement({
            correctsObservationId: second.observationId,
            economicEffectKey: 'gopay:refund:2:correction',
            factKind: 'SOURCE_CORRECTION',
            paymentId: otherPayment.paymentId,
          }),
        );
        expect(misdirected).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED' });
        expect(
          yield* failureCodeOf(
            evidence.decide({
              caseId,
              decision: { _tag: 'CLOSE_CASE', evidenceRef: 'operator-note' },
              reason: 'Close the second refund callback as corrected',
            }),
          ),
        ).toBe('payment_reconciliation_obligation_unresolved');
        expect(yield* evidence.coverage(payment.paymentId)).toBe('Held UNRESOLVED_EVIDENCE');
      }),
  );

  suite.effect('#1151 a second charge held after a partial correction cannot be attached into the same COLLECT', () =>
    Effect.gen(function* partiallyCorrectedChargeStaysDistinct() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment();
      const collect = yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-1',
        paymentId: payment.paymentId,
      });
      yield* configureGopay(evidence);
      const charge = gopayChargeOf(evidence, payment.paymentId, collect.operationId);
      const first = yield* charge('gopay:charge:1');
      expect(first).toMatchObject({ acceptanceOutcome: 'ACCEPTED_OBSERVATION' });
      const partial = yield* evidence.accept(
        gopayStatement({
          amount: czk(10_000),
          correctsObservationId: first.observationId,
          economicEffectKey: 'gopay:charge:1:correction',
          factKind: 'SOURCE_CORRECTION',
          operationId: collect.operationId,
          paymentId: payment.paymentId,
        }),
      );
      expect(partial).toMatchObject({ acceptanceOutcome: 'ACCEPTED_OBSERVATION' });
      const second = yield* charge('gopay:charge:2');
      expect(second).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED' });
      expect(
        yield* failureCodeOf(
          evidence.decide({
            caseId: second.reconciliationCaseId ?? '',
            decision: { _tag: 'ATTACH_EVIDENCE', observationId: second.observationId },
            reason: 'Operator attaches the second charge to the collection',
          }),
        ),
      ).toBe('payment_reconciliation_evidence_not_qualified');
      expect(yield* evidence.coverage(payment.paymentId)).toBe('Held UNRESOLVED_EVIDENCE');

      // A partial correction of the held second charge is no full disproof: its case still cannot close.
      const partialOfSecond = yield* evidence.accept(
        gopayStatement({
          amount: czk(10_000),
          correctsObservationId: second.observationId,
          economicEffectKey: 'gopay:charge:2:correction',
          factKind: 'SOURCE_CORRECTION',
          operationId: collect.operationId,
          paymentId: payment.paymentId,
        }),
      );
      expect(partialOfSecond.acceptanceOutcome).not.toBe('UNAUTHORIZED_SOURCE');
      expect(
        yield* failureCodeOf(
          evidence.decide({
            caseId: second.reconciliationCaseId ?? '',
            decision: { _tag: 'CLOSE_CASE', evidenceRef: 'operator-note' },
            reason: 'Close the second charge as corrected',
          }),
        ),
      ).toBe('payment_reconciliation_obligation_unresolved');
      expect(yield* evidence.coverage(payment.paymentId)).toBe('Held UNRESOLVED_EVIDENCE');
    }),
  );

  suite.effect(
    '#1150/#1152 Refund evidence from another refund route never confirms the REFUND through attachment',
    () =>
      Effect.gen(function* foreignRouteAttach() {
        const evidence = yield* scenario();
        const payment = yield* evidence.createPayment(100_000, BANK_BINDING, 'BANK_TRANSFER_ADVANCE');
        const collect = yield* evidence.startOperation({
          amountMinor: 100_000,
          binding: BANK_BINDING,
          operationKey: 'collect-1',
          paymentId: payment.paymentId,
        });
        yield* evidence.settle(payment.paymentId, collect.operationId, 1, 'EFFECT_CONFIRMED');
        const routeConfig = {
          factFamily: 'REFUND_EXECUTION',
          reason: 'The original bank refund executor',
          refundRoute: true,
          source: BANK_REFUND_SOURCE,
          status: 'ACTIVE',
          submitterPrincipalIds: [evidence.scope.principalId],
        } as const;
        const { sourceAuthorityId: routeA } = yield* evidence.configureSource(routeConfig);
        yield* evidence.configureRefundRoute('erp-secondary', 'refund-account-b');
        // The REFUND was requested through route A (stored immutably on the operation).
        const refund = yield* evidence.inTransaction((aggregate) =>
          aggregate.insertOperation({
            amount: czk(100_000),
            binding: BANK_BINDING,
            initialOutcome: 'PENDING',
            kind: 'REFUND',
            materialRequest: { amountMinor: 100_000, currency: 'CZK', kind: 'REFUND' },
            operationKey: 'refund-1',
            paymentId: payment.paymentId,
            provenance: evidence.provenance(),
            refundBasis: itemsBasis('item-1', 100_000),
            refundExecutionRoute: Schema.decodeUnknownSync(PaymentRefundExecutionRouteSchema)({
              accountRef: 'refund-account-a',
              environment: 'production',
              routeKind: 'BANK_ACCOUNTING',
              sourceAuthorityId: routeA,
              sourceAuthorityRevision: 1,
              sourceKind: 'BANK_ACCOUNTING',
              sourceSystem: 'erp-primary',
            }),
            targetOperationId: collect.operationId,
          }),
        );
        const statement = (sourceSystem: string, accountRef: string) => ({
          amount: czk(100_000),
          factFamily: 'REFUND_EXECUTION' as const,
          factKind: 'REFUND_CONFIRMED' as const,
          paymentId: payment.paymentId,
          source: { accountRef, environment: 'production', sourceKind: 'BANK_ACCOUNTING' as const, sourceSystem },
          sourceOccurrenceId: `bank-line-${randomUUID()}`,
          sourceRevision: 1,
        });
        // Route B's statement line names no operation: held, and attaching it is refused.
        const foreign = yield* evidence.accept(statement('erp-secondary', 'refund-account-b'));
        expect(foreign.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        const attach = (observationId: string, caseId: string) =>
          evidence.decide({
            caseId,
            decision: { _tag: 'ATTACH_EVIDENCE', observationId, operationId: refund.record.operationId },
            reason: 'Operator attaches the bank statement line',
          });
        expect(yield* failureCodeOf(attach(foreign.observationId, foreign.reconciliationCaseId ?? ''))).toBe(
          'payment_reconciliation_evidence_not_qualified',
        );
        const replacementConfig = { ...routeConfig, method: 'BANK_TRANSFER_ADVANCE' } as const;
        const replacement = yield* evidence.configureSource(replacementConfig);
        const sameBinding = yield* evidence.accept(statement('erp-primary', 'refund-account-a'));
        expect(sameBinding).toMatchObject({
          acceptanceOutcome: 'HELD_UNRESOLVED',
          sourceAuthorityId: replacement.sourceAuthorityId,
        });
        expect(yield* failureCodeOf(attach(sameBinding.observationId, sameBinding.reconciliationCaseId ?? ''))).toBe(
          'payment_reconciliation_evidence_not_qualified',
        );
        yield* evidence.configureSource({ ...replacementConfig, status: 'REVOKED' });
        const pending = yield* evidence.inTransaction((aggregate) => aggregate.loadAggregate(payment.paymentId));
        expect(pending.operations.find((operation) => operation.operationKey === 'refund-1')?.outcome).toBe('PENDING');
        // The same line from the original route A resolves it.
        const original = yield* evidence.accept(statement('erp-primary', 'refund-account-a'));
        const resolved = yield* attach(original.observationId, original.reconciliationCaseId ?? '');
        expect(Option.getOrUndefined(resolved.outcomeChange)).toMatchObject({ toOutcome: 'EFFECT_CONFIRMED' });
      }),
  );

  /**
   * #1151 one economic effect counts once in the whole scope: a return that already confirmed a REFUND of
   * one Payment is never also a prior return of another Payment's collection.
   */
  suite.effect('#1151 a return counted for another Payment is unresolved debt here, never a prior return', () =>
    Effect.gen(function* returnAttributedToAnotherPayment() {
      const evidence = yield* scenario();
      const first = yield* collectedBankPayment(evidence, 'collect-first');
      const routeA = yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const refund = yield* pendingBankRefund(evidence, routeA, first);
      const bankReturn = bankReturnOf(evidence, 'erp:bank-return:17');
      // The bank return confirms the REFUND of the first Payment.
      expect(yield* bankReturn(first.payment.paymentId, refund.record.operationId)).toMatchObject({
        acceptanceOutcome: 'ACCEPTED_OBSERVATION',
        interpretation: 'TRANSITION',
      });
      // The same bank return re-exported against the second Payment's collection is held...
      const second = yield* collectedBankPayment(evidence, 'collect-second');
      const reExported = yield* bankReturn(second.payment.paymentId, second.collect.operationId);
      expect(reExported).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED', interpretation: 'HOLD' });
      // ...and its case cannot be closed as "already counted": no money of the second Payment went back.
      expect(yield* failureCodeOf(closeReturnCase(evidence, reExported.reconciliationCaseId))).toBe(
        'payment_reconciliation_obligation_unresolved',
      );
      expect((yield* evidence.coverage(second.payment.paymentId)).startsWith('Held ')).toBe(true);
    }),
  );

  suite.effect('#1151 one return reported against the collections of two Payments is a prior return of one only', () =>
    Effect.gen(function* returnClaimedOnce() {
      const evidence = yield* scenario();
      yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const first = yield* collectedBankPayment(evidence, 'collect-first');
      const second = yield* collectedBankPayment(evidence, 'collect-second');
      const bankReturn = bankReturnOf(evidence, 'erp:bank-return:18');
      // Neither statement confirms a REFUND: both are held prior returns of their collections.
      const onFirst = yield* bankReturn(first.payment.paymentId, first.collect.operationId);
      const onSecond = yield* bankReturn(second.payment.paymentId, second.collect.operationId);
      expect([onFirst.acceptanceOutcome, onSecond.acceptanceOutcome]).toEqual(['HELD_UNRESOLVED', 'HELD_UNRESOLVED']);
      // Closing the first case claims the return for the first Payment...
      expect((yield* closeReturnCase(evidence, onFirst.reconciliationCaseId)).caseStatus).toBe('CLOSED');
      expect(yield* evidence.coverage(first.payment.paymentId)).toBe(
        'Established collected=100000 returned=60000 remaining=40000',
      );
      // ...so the second Payment can no longer count it: its case stays open and its funds stay held.
      expect(yield* failureCodeOf(closeReturnCase(evidence, onSecond.reconciliationCaseId))).toBe(
        'payment_reconciliation_obligation_unresolved',
      );
      expect((yield* evidence.coverage(second.payment.paymentId)).startsWith('Held ')).toBe(true);
    }),
  );

  suite.effect('#1151 a prior return claimed for a collection still confirms the REFUND that returned that money', () =>
    Effect.gen(function* claimedReturnConfirmsItsRefund() {
      const evidence = yield* scenario();
      const routeA = yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const paid = yield* collectedBankPayment(evidence, 'collect-first');
      // A 400 CZK refund is pending; with the 400 CZK prior return the 1000 CZK collection still covers both.
      const refund = yield* pendingBankRefund(evidence, routeA, paid, 40_000);
      const bankReturn = bankReturnOf(evidence, 'erp:bank-return:19', 40_000);
      // The bank first files the return against the collection; the operator closes it as a prior return.
      const misfiled = yield* bankReturn(paid.payment.paymentId, paid.collect.operationId);
      expect((yield* closeReturnCase(evidence, misfiled.reconciliationCaseId)).caseStatus).toBe('CLOSED');
      // The same return, now correlated to the REFUND that executed it, confirms that REFUND once.
      expect(yield* bankReturn(paid.payment.paymentId, refund.record.operationId)).toMatchObject({
        acceptanceOutcome: 'ACCEPTED_OBSERVATION',
        interpretation: 'TRANSITION',
      });
      expect(yield* evidence.coverage(paid.payment.paymentId)).toBe(
        'Established collected=100000 returned=40000 remaining=60000',
      );
    }),
  );

  suite.effect(
    '#1150 a return that governance assigns to its collection counts as a prior return of that collection',
    () =>
      Effect.gen(function* governedPriorReturn() {
        const evidence = yield* scenario();
        yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
        const paid = yield* collectedBankPayment(evidence, 'collect-first');
        // The bank reports a 600 CZK return of this Payment without saying which operation it belongs to.
        const unassigned = yield* evidence.accept({
          amount: czk(60_000),
          economicEffectKey: 'erp:bank-return:21',
          factFamily: 'REFUND_EXECUTION',
          factKind: 'REFUND_CONFIRMED',
          paymentId: paid.payment.paymentId,
          source: BANK_REFUND_SOURCE,
          sourceOccurrenceId: `bank-line-${randomUUID()}`,
          sourceRevision: 1,
        });
        expect(unassigned.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        const caseId = unassigned.reconciliationCaseId ?? '';
        // Governance assigns it to the collection it returned; the collection's own outcome does not change.
        const attached = yield* evidence.decide({
          caseId,
          decision: {
            _tag: 'ATTACH_EVIDENCE',
            observationId: unassigned.observationId,
            operationId: paid.collect.operationId,
          },
          reason: 'The bank line is a return of this collection',
        });
        expect(Option.isNone(attached.outcomeChange)).toBe(true);
        expect((yield* closeReturnCase(evidence, caseId)).caseStatus).toBe('CLOSED');
        expect(yield* evidence.coverage(paid.payment.paymentId)).toBe(
          'Established collected=100000 returned=60000 remaining=40000',
        );
      }),
  );

  suite.effect(
    '#1150 a partial correction of a counted prior return reduces that return, however it was assigned',
    () =>
      Effect.gen(function* correctedPriorReturn() {
        const evidence = yield* scenario();
        yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
        // One Payment whose 400 CZK return the bank named against the collection itself...
        const named = yield* collectedBankPayment(evidence, 'collect-named');
        const namedReturn = yield* bankReturnOf(
          evidence,
          'erp:bank-return:22',
          40_000,
        )(named.payment.paymentId, named.collect.operationId);
        yield* closeReturnCase(evidence, namedReturn.reconciliationCaseId);
        // ...and one whose 400 CZK return governance assigned to the collection.
        const assigned = yield* collectedBankPayment(evidence, 'collect-assigned');
        const assignedReturn = yield* evidence.accept({
          amount: czk(40_000),
          economicEffectKey: 'erp:bank-return:23',
          factFamily: 'REFUND_EXECUTION',
          factKind: 'REFUND_CONFIRMED',
          paymentId: assigned.payment.paymentId,
          source: BANK_REFUND_SOURCE,
          sourceOccurrenceId: `bank-line-${randomUUID()}`,
          sourceRevision: 1,
        });
        yield* evidence.decide({
          caseId: assignedReturn.reconciliationCaseId ?? '',
          decision: {
            _tag: 'ATTACH_EVIDENCE',
            observationId: assignedReturn.observationId,
            operationId: assigned.collect.operationId,
          },
          reason: 'The bank line is a return of this collection',
        });
        yield* closeReturnCase(evidence, assignedReturn.reconciliationCaseId);
        for (const [paid, statement] of [
          [named, namedReturn],
          [assigned, assignedReturn],
        ] as const) {
          expect(yield* evidence.coverage(paid.payment.paymentId)).toBe(
            'Established collected=100000 returned=40000 remaining=60000',
          );
          // 100 CZK of the return did not go back: the return now proves 300 CZK.
          expect(yield* correctReturn(evidence, paid.payment.paymentId, statement.observationId)).toMatchObject({
            acceptanceOutcome: 'ACCEPTED_OBSERVATION',
            interpretation: 'CORRECTION',
          });
          expect(yield* evidence.coverage(paid.payment.paymentId)).toBe(
            'Established collected=100000 returned=30000 remaining=70000',
          );
        }
      }),
  );

  suite.effect('#1150 an unapplied second correction of a counted prior return keeps its hold', () =>
    Effect.gen(function* secondCorrectionOfPriorReturn() {
      const evidence = yield* scenario();
      yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const paid = yield* collectedBankPayment(evidence, 'collect-first');
      const priorReturn = yield* bankReturnOf(
        evidence,
        'erp:bank-return:24',
        40_000,
      )(paid.payment.paymentId, paid.collect.operationId);
      yield* closeReturnCase(evidence, priorReturn.reconciliationCaseId);
      expect((yield* correctReturn(evidence, paid.payment.paymentId, priorReturn.observationId)).interpretation).toBe(
        'CORRECTION',
      );
      // A further, different correction cannot be told apart from a re-issue: it is held, not applied.
      const second = yield* correctReturn(evidence, paid.payment.paymentId, priorReturn.observationId);
      expect(second).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED', interpretation: 'HOLD' });
      // The funds still count the return it disproves, so its case cannot be closed as if nothing was owed.
      expect(
        yield* failureCodeOf(
          evidence.decide({
            caseId: second.reconciliationCaseId ?? '',
            decision: { _tag: 'CLOSE_CASE', evidenceRef: 'operator-note' },
            reason: 'Close the second correction',
          }),
        ),
      ).toBe('payment_reconciliation_obligation_unresolved');
      expect((yield* evidence.coverage(paid.payment.paymentId)).startsWith('Held ')).toBe(true);
    }),
  );

  suite.effect('#1151 one return effect stated with two amounts is held, never folded into the smaller REFUND', () =>
    Effect.gen(function* returnStatedWithTwoAmounts() {
      const evidence = yield* scenario();
      const routeA = yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const paid = yield* collectedBankPayment(evidence, 'collect-first');
      const refund = yield* pendingBankRefund(evidence, routeA, paid, 40_000);
      const key = 'erp:bank-return:25';
      // The bank states a 600 CZK return of the collection; the operator closes it as a prior return.
      const larger = yield* bankReturnOf(evidence, key, 60_000)(paid.payment.paymentId, paid.collect.operationId);
      yield* closeReturnCase(evidence, larger.reconciliationCaseId);
      // The same effect now stated as 400 CZK for the pending REFUND contradicts it: nothing is confirmed.
      const smaller = yield* bankReturnOf(evidence, key, 40_000)(paid.payment.paymentId, refund.record.operationId);
      expect(smaller).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED', interpretation: 'HOLD' });
      expect(
        yield* failureCodeOf(
          attachReturn(evidence, smaller.reconciliationCaseId, smaller.observationId, refund.record.operationId),
        ),
      ).toBe('payment_reconciliation_evidence_not_qualified');
      expect((yield* evidence.coverage(paid.payment.paymentId)).startsWith('Held ')).toBe(true);
      const debt = yield* evidence.debt({ paymentId: paid.payment.paymentId });
      expect(debt.openCases.length).toBeGreaterThan(0);
    }),
  );

  suite.effect('#1150 a corrected prior return and the REFUND later confirmed for the same money are one return', () =>
    Effect.gen(function* correctedReturnConfirmsRefund() {
      const evidence = yield* scenario();
      const routeA = yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const paid = yield* collectedBankPayment(evidence, 'collect-first');
      const refund = yield* pendingBankRefund(evidence, routeA, paid, 30_000);
      const key = 'erp:bank-return:29';
      // The bank first reports 400 CZK against the collection, then corrects it down to 300 CZK.
      const first = yield* bankReturnOf(evidence, key, 40_000)(paid.payment.paymentId, paid.collect.operationId);
      yield* closeReturnCase(evidence, first.reconciliationCaseId);
      expect((yield* correctReturn(evidence, paid.payment.paymentId, first.observationId)).interpretation).toBe(
        'CORRECTION',
      );
      // The same effect, now correlated to the 300 CZK REFUND, agrees with what the first statement still proves.
      expect(
        yield* bankReturnOf(evidence, key, 30_000)(paid.payment.paymentId, refund.record.operationId),
      ).toMatchObject({ acceptanceOutcome: 'ACCEPTED_OBSERVATION', interpretation: 'TRANSITION' });
      expect(yield* evidence.coverage(paid.payment.paymentId)).toBe(
        'Established collected=100000 returned=30000 remaining=70000',
      );
    }),
  );

  suite.effect('#1151 a copy of a confirmed return that states another amount is never closed as accounted for', () =>
    Effect.gen(function* copyWithAnotherAmount() {
      const evidence = yield* scenario();
      const routeA = yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const paid = yield* collectedBankPayment(evidence, 'collect-first');
      const refund = yield* pendingBankRefund(evidence, routeA, paid);
      const key = 'erp:bank-return:26';
      expect(
        (yield* bankReturnOf(evidence, key)(paid.payment.paymentId, refund.record.operationId)).interpretation,
      ).toBe('TRANSITION');
      // The same effect reported against the collection as 500 CZK disagrees with the confirmed 600 CZK.
      const copy = yield* bankReturnOf(evidence, key, 50_000)(paid.payment.paymentId, paid.collect.operationId);
      expect(copy.acceptanceOutcome).toBe('HELD_UNRESOLVED');
      expect(yield* failureCodeOf(closeReturnCase(evidence, copy.reconciliationCaseId))).toBe(
        'payment_reconciliation_obligation_unresolved',
      );
      expect((yield* evidence.coverage(paid.payment.paymentId)).startsWith('Held ')).toBe(true);
    }),
  );

  suite.effect('#1150 a return that confirmed a REFUND is never assigned to the collection as a second return', () =>
    Effect.gen(function* returnAssignedTwice() {
      const evidence = yield* scenario();
      const routeA = yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const paid = yield* collectedBankPayment(evidence, 'collect-first');
      const refund = yield* pendingBankRefund(evidence, routeA, paid, 50_000);
      const held = yield* unassignedBankReturn(evidence, paid.payment.paymentId, 'erp:bank-return:27', 50_000);
      const attached = yield* attachReturn(
        evidence,
        held.reconciliationCaseId,
        held.observationId,
        refund.record.operationId,
      );
      expect(Option.getOrUndefined(attached.outcomeChange)).toMatchObject({ toOutcome: 'EFFECT_CONFIRMED' });
      expect(
        yield* failureCodeOf(
          attachReturn(evidence, held.reconciliationCaseId, held.observationId, paid.collect.operationId),
        ),
      ).toBe('payment_reconciliation_evidence_not_qualified');
      yield* closeReturnCase(evidence, held.reconciliationCaseId);
      expect(yield* evidence.coverage(paid.payment.paymentId)).toBe(
        'Established collected=100000 returned=50000 remaining=50000',
      );
    }),
  );

  suite.effect('#1151 a held correction is not closed while the held statement it corrects can still be counted', () =>
    Effect.gen(function* correctionOfUnresolvedReturn() {
      const evidence = yield* scenario();
      yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const paid = yield* collectedBankPayment(evidence, 'collect-first');
      const held = yield* unassignedBankReturn(evidence, paid.payment.paymentId, 'erp:bank-return:28', 60_000);
      // The correction arrives before the return is assigned: it has no target to apply to yet.
      const correction = yield* correctReturn(evidence, paid.payment.paymentId, held.observationId);
      expect(correction.acceptanceOutcome).toBe('HELD_UNRESOLVED');
      // Closing it now would lose it: the return could then be assigned and counted at its full 600 CZK.
      expect(
        yield* failureCodeOf(
          evidence.decide({
            caseId: correction.reconciliationCaseId ?? '',
            decision: { _tag: 'CLOSE_CASE', evidenceRef: 'operator-note' },
            reason: 'Close the early correction',
          }),
        ),
      ).toBe('payment_reconciliation_obligation_unresolved');
      expect((yield* evidence.coverage(paid.payment.paymentId)).startsWith('Held ')).toBe(true);
    }),
  );

  suite.effect('#1150 a partially retracted refund receipt never restores the full refund through attachment', () =>
    Effect.gen(function* partiallyRetractedRefundReceipt() {
      const evidence = yield* scenario();
      const routeA = yield* evidence.configureRefundRoute('erp-primary', 'refund-account-a');
      const paid = yield* collectedBankPayment(evidence, 'collect-first');
      const refund = yield* pendingBankRefund(evidence, routeA, paid);
      const receipt = yield* bankReturnOf(evidence, 'erp:bank-return:20')(
        paid.payment.paymentId,
        refund.record.operationId,
      );
      expect(receipt.interpretation).toBe('TRANSITION');
      // 100 CZK of the 600 CZK return did not go back: the source corrects its receipt.
      const correction = yield* evidence.accept({
        amount: czk(10_000),
        correctsObservationId: receipt.observationId,
        economicEffectKey: 'erp:bank-return:20:correction',
        factFamily: 'REFUND_EXECUTION',
        factKind: 'SOURCE_CORRECTION',
        paymentId: paid.payment.paymentId,
        source: BANK_REFUND_SOURCE,
        sourceOccurrenceId: `bank-line-${randomUUID()}`,
        sourceRevision: 1,
      });
      expect(correction).toMatchObject({ acceptanceOutcome: 'ACCEPTED_OBSERVATION', interpretation: 'CORRECTION' });
      const debt = yield* evidence.debt({ paymentId: paid.payment.paymentId });
      expect(debt.unresolvedOperations.map((operation) => operation.operationId)).toEqual([refund.record.operationId]);
      // The receipt now proves 500 CZK: governance cannot use it to confirm the 600 CZK refund again.
      const caseId = debt.openCases[0]?.caseId ?? '';
      expect(debt.openCases).toHaveLength(1);
      yield* evidence.decide({
        caseId,
        decision: { _tag: 'CLASSIFY_CONFLICT' },
        reason: 'The source corrected its refund receipt',
      });
      expect(
        yield* failureCodeOf(
          evidence.decide({
            caseId,
            decision: {
              _tag: 'ATTACH_EVIDENCE',
              observationId: receipt.observationId,
              operationId: refund.record.operationId,
            },
            reason: 'Re-attach the original refund receipt',
          }),
        ),
      ).toBe('payment_reconciliation_evidence_not_qualified');
      expect((yield* evidence.coverage(paid.payment.paymentId)).startsWith('Held ')).toBe(true);
    }),
  );

  suite.effect(
    '#1152 reconciliation cannot attach a historical held bank receipt to a collection without an original binding',
    () =>
      Effect.gen(function* unboundHistoricalReceipt() {
        const evidence = yield* scenario();
        const payment = yield* evidence.createPayment(100_000, BANK_BINDING, 'BANK_TRANSFER_ADVANCE');
        const collect = yield* evidence.startOperation({
          amountMinor: 100_000,
          binding: BANK_BINDING,
          operationKey: 'legacy-collect',
          paymentId: payment.paymentId,
        });
        yield* evidence.settle(payment.paymentId, collect.operationId, 1, 'CONFLICT');
        const caseId = yield* evidence.openCase('OPERATION_CONFLICT', payment.paymentId, collect.operationId);
        const source = {
          accountRef: 'receipt-account-1',
          environment: 'production',
          sourceKind: 'BANK_ACCOUNTING',
          sourceSystem: 'erp-primary',
        } as const;
        const factFamily = 'BANK_ACCOUNTING_RECEIPT';
        const authority = yield* evidence.configureSource({
          factFamily,
          method: 'BANK_TRANSFER_ADVANCE',
          reason: 'Accounting owns bank receipts',
          refundRoute: false,
          source,
          status: 'ACTIVE',
          submitterPrincipalIds: [evidence.scope.principalId],
        });
        // The old runtime had admitted this held observation without pinning the receipt source on COLLECT.
        const observationId = yield* evidence.recordObservation({
          acceptanceOutcome: 'HELD_UNRESOLVED',
          amountMinor: 100_000,
          factKind: 'COLLECTION_CONFIRMED',
          operationId: collect.operationId,
          paymentId: payment.paymentId,
          source: { ...source, factFamily },
          sourceAuthorityId: authority.sourceAuthorityId,
        });
        expect(
          yield* failureCodeOf(
            evidence.decide({
              caseId,
              decision: { _tag: 'ATTACH_EVIDENCE', observationId },
              reason: 'Resolve the old case from its held bank receipt',
            }),
          ),
        ).toBe('payment_reconciliation_evidence_not_qualified');
        const [current] = yield* evidence.rows.operations(payment.paymentId);
        expect(current?.outcome).toBe('CONFLICT');
      }),
  );

  suite.effect(
    '#1151 A re-issued correction of a re-exported receipt reduces the established collection once',
    () => correctionCountsOnceScenario,
  );

  suite.effect(
    '#1152 a COD carrier statement held without the selected Delivery Offer never confirms COLLECT by attachment',
    () =>
      Effect.gen(function* codCapabilityAttach() {
        const evidence = yield* scenario();
        yield* evidence.configureSource({
          factFamily: 'COD_CUSTOMER_COLLECTION',
          method: 'CASH_ON_DELIVERY',
          reason: 'Configured COD carrier',
          refundRoute: false,
          source: codCarrier,
          status: 'ACTIVE',
          submitterPrincipalIds: [evidence.scope.principalId],
        });
        const { collect, payment } = yield* capabilityCollect(evidence, codOfferBinding, 'CASH_ON_DELIVERY');
        // The selected carrier names no Delivery Offer: CAPABILITY_NOT_CORRELATED held debt.
        const held = yield* evidence.accept({
          amount: czk(100_000),
          factFamily: 'COD_CUSTOMER_COLLECTION',
          factKind: 'COLLECTION_CONFIRMED',
          paymentId: payment.paymentId,
          source: codCarrier,
          sourceOccurrenceId: 'dpd-shipment-9',
          sourceRevision: 1,
        });
        expect(held.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        expect(yield* attachHeldToCollect(evidence, held, payment.paymentId, collect.operationId)).toEqual({
          outcome: 'PENDING',
          refusal: 'payment_reconciliation_evidence_not_qualified',
        });
      }),
  );

  suite.effect(
    '#1152 a POS statement held without the selected pickup capability never confirms COLLECT by attachment',
    () =>
      Effect.gen(function* pickupCapabilityAttach() {
        const evidence = yield* scenario();
        yield* evidence.configureSource({
          factFamily: 'LOCAL_POS_COLLECTION',
          method: 'PAY_ON_PICKUP_OR_ON_SITE',
          pickupCapabilityRef: pickupBinding.pickupCapabilityRef,
          reason: 'The store POS records pickup payments',
          refundRoute: false,
          source: posOperator,
          status: 'ACTIVE',
          submitterPrincipalIds: [evidence.scope.principalId],
        });
        const { collect, payment } = yield* capabilityCollect(evidence, pickupBinding, 'PAY_ON_PICKUP_OR_ON_SITE');
        // The POS receipt names no pickup capability: CAPABILITY_NOT_CORRELATED held debt.
        const held = yield* evidence.r1.actions.runAction({
          payload: {
            amount: czk(100_000),
            evidenceRef: 'pos-receipt-1',
            factFamily: 'LOCAL_POS_COLLECTION',
            factKind: 'COLLECTION_CONFIRMED',
            paymentId: payment.paymentId,
            reason: 'Customer paid at pickup',
            source: posOperator,
            sourceOccurrenceId: 'pos-receipt-1',
            sourceRevision: 1,
          },
          principal: principalOf(evidence.scope),
          registration: recordPaymentLocalEvidenceAction,
          transport: { correlationId: 'payment-evidence-pos', idempotencyKey: randomUUID() },
        });
        expect(held.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        expect(yield* attachHeldToCollect(evidence, held, payment.paymentId, collect.operationId)).toEqual({
          outcome: 'PENDING',
          refusal: 'payment_reconciliation_evidence_not_qualified',
        });
      }),
  );

  suite.effect(
    '#1152 a COD carrier confirmation naming the selected Delivery Offer, held only because its COLLECT is in conflict, resolves it by attachment',
    () =>
      Effect.gen(function* codConflictHeldAttach() {
        const evidence = yield* scenario();
        yield* evidence.configureSource({
          factFamily: 'COD_CUSTOMER_COLLECTION',
          method: 'CASH_ON_DELIVERY',
          reason: 'Configured COD carrier',
          refundRoute: false,
          source: codCarrier,
          status: 'ACTIVE',
          submitterPrincipalIds: [evidence.scope.principalId],
        });
        const { collect, payment } = yield* capabilityCollect(evidence, codOfferBinding, 'CASH_ON_DELIVERY');
        const handover = {
          amount: czk(100_000),
          deliveryOfferRef: 'dpd-home-delivery-offer-1',
          factFamily: 'COD_CUSTOMER_COLLECTION',
          factKind: 'COLLECTION_CONFIRMED',
          paymentId: payment.paymentId,
          source: codCarrier,
          sourceRevision: 1,
        } as const;
        const receipt = yield* evidence.accept({ ...handover, sourceOccurrenceId: 'dpd-shipment-1' });
        expect(receipt.outcomeChange).toEqual({
          from: 'PENDING',
          operationId: collect.operationId,
          to: 'EFFECT_CONFIRMED',
        });
        // The carrier retracts the original receipt: the COLLECT reopens to CONFLICT.
        const retraction = yield* evidence.accept({
          correctsObservationId: receipt.observationId,
          deliveryOfferRef: 'dpd-home-delivery-offer-1',
          factFamily: 'COD_CUSTOMER_COLLECTION',
          factKind: 'SOURCE_CORRECTION',
          paymentId: payment.paymentId,
          source: codCarrier,
          sourceOccurrenceId: 'dpd-shipment-1-retraction',
          sourceRevision: 1,
        });
        expect(retraction.outcomeChange?.to).toBe('CONFLICT');
        // A fresh confirmation for the selected Delivery Offer waits only for governed reconciliation.
        const fresh = yield* evidence.accept({ ...handover, sourceOccurrenceId: 'dpd-shipment-1-redelivered' });
        expect(fresh).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED', interpretation: 'HOLD' });
        yield* evidence.decide({
          caseId: fresh.reconciliationCaseId ?? '',
          decision: { _tag: 'ATTACH_EVIDENCE', observationId: fresh.observationId, operationId: collect.operationId },
          reason: 'The redelivered carrier confirmation proves the collection',
        });
        const after = yield* evidence.inTransaction((aggregate) => aggregate.loadAggregate(payment.paymentId));
        expect(after.operations.find((operation) => operation.operationId === collect.operationId)?.outcome).toBe(
          'EFFECT_CONFIRMED',
        );
      }),
  );

  suite.effect(
    '#1152 a carrier correction without the selected Delivery Offer never clears a held second COD receipt',
    () =>
      Effect.gen(function* uncorrelatedCorrectionStaysDebt() {
        const evidence = yield* scenario();
        yield* evidence.configureSource({
          factFamily: 'COD_CUSTOMER_COLLECTION',
          method: 'CASH_ON_DELIVERY',
          reason: 'Configured COD carrier',
          refundRoute: false,
          source: codCarrier,
          status: 'ACTIVE',
          submitterPrincipalIds: [evidence.scope.principalId],
        });
        const { payment } = yield* capabilityCollect(evidence, codOfferBinding, 'CASH_ON_DELIVERY');
        const receipt = (economicEffectKey: string, sourceOccurrenceId: string) =>
          evidence.accept({
            amount: czk(100_000),
            deliveryOfferRef: 'dpd-home-delivery-offer-1',
            economicEffectKey,
            factFamily: 'COD_CUSTOMER_COLLECTION',
            factKind: 'COLLECTION_CONFIRMED',
            paymentId: payment.paymentId,
            source: codCarrier,
            sourceOccurrenceId,
            sourceRevision: 1,
          });
        expect(yield* receipt('dpd:cod:1', 'dpd-shipment-1')).toMatchObject({
          acceptanceOutcome: 'ACCEPTED_OBSERVATION',
        });
        // A distinct second COD collection is held as debt.
        const second = yield* receipt('dpd:cod:2', 'dpd-shipment-2');
        expect(second).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED' });
        // The carrier "corrects" it without naming the selected Delivery Offer: no proven disproof.
        const uncorrelated = yield* evidence.accept({
          correctsObservationId: second.observationId,
          factFamily: 'COD_CUSTOMER_COLLECTION',
          factKind: 'SOURCE_CORRECTION',
          paymentId: payment.paymentId,
          source: codCarrier,
          sourceOccurrenceId: 'dpd-shipment-2-retraction',
          sourceRevision: 1,
        });
        expect(uncorrelated.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        expect(
          yield* failureCodeOf(
            evidence.decide({
              caseId: second.reconciliationCaseId ?? '',
              decision: { _tag: 'CLOSE_CASE', evidenceRef: 'operator-note' },
              reason: 'Close the second COD receipt as retracted',
            }),
          ),
        ).toBe('payment_reconciliation_obligation_unresolved');
      }),
  );

  suite.effect('#1151 a held second partial correction never removes the receipt from the distinct-charge check', () =>
    Effect.gen(function* heldPartialCorrectionKeepsIdentity() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment();
      const collect = yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-1',
        paymentId: payment.paymentId,
      });
      yield* configureGopay(evidence);
      const charge = gopayChargeOf(evidence, payment.paymentId, collect.operationId);
      const partialCorrection = (correctsObservationId: string, economicEffectKey: string) =>
        evidence.accept(
          gopayStatement({
            amount: czk(10_000),
            correctsObservationId,
            economicEffectKey,
            factKind: 'SOURCE_CORRECTION',
            operationId: collect.operationId,
            paymentId: payment.paymentId,
          }),
        );
      const first = yield* charge('gopay:charge:1');
      expect(yield* partialCorrection(first.observationId, 'gopay:charge:1:correction:a')).toMatchObject({
        acceptanceOutcome: 'ACCEPTED_OBSERVATION',
      });
      // A further partial correction under another key overlaps the first: it is held, not applied.
      expect(yield* partialCorrection(first.observationId, 'gopay:charge:1:correction:b')).toMatchObject({
        acceptanceOutcome: 'HELD_UNRESOLVED',
      });
      const second = yield* charge('gopay:charge:2');
      expect(second).toMatchObject({ acceptanceOutcome: 'HELD_UNRESOLVED' });
      expect(
        yield* failureCodeOf(
          evidence.decide({
            caseId: second.reconciliationCaseId ?? '',
            decision: { _tag: 'ATTACH_EVIDENCE', observationId: second.observationId },
            reason: 'Operator attaches the second charge to the collection',
          }),
        ),
      ).toBe('payment_reconciliation_evidence_not_qualified');
    }),
  );

  suite.effect(
    '#1151 a replacement charge reconciles the collection after its attached receipt was fully retracted',
    () =>
      Effect.gen(function* replacementAfterRetractedAttachment() {
        const evidence = yield* scenario();
        const payment = yield* evidence.createPayment();
        const collect = yield* evidence.startOperation({
          amountMinor: 100_000,
          operationKey: 'collect-1',
          paymentId: payment.paymentId,
        });
        yield* configureGopay(evidence);
        yield* evidence.settle(payment.paymentId, collect.operationId, 1, 'CONFLICT');
        const charge = gopayChargeOf(evidence, payment.paymentId, collect.operationId);
        const attach = (held: { readonly observationId: string; readonly reconciliationCaseId?: string | undefined }) =>
          evidence.decide({
            caseId: held.reconciliationCaseId ?? '',
            decision: { _tag: 'ATTACH_EVIDENCE', observationId: held.observationId, operationId: collect.operationId },
            reason: 'The gateway statement proves the collection',
          });
        // Charge 1 is held because of the conflict, then governance attaches it: collection confirmed.
        const first = yield* charge('gopay:charge:1');
        expect(first.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        expect(Option.getOrUndefined((yield* attach(first)).outcomeChange)).toMatchObject({
          toOutcome: 'EFFECT_CONFIRMED',
        });
        // The source fully retracts charge 1 and reports the replacement charge 2.
        const retraction = yield* evidence.accept(
          gopayStatement({
            correctsObservationId: first.observationId,
            economicEffectKey: 'gopay:charge:1:retraction',
            factKind: 'SOURCE_CORRECTION',
            paymentId: payment.paymentId,
          }),
        );
        expect(retraction.outcomeChange).toMatchObject({ to: 'CONFLICT' });
        const replacement = yield* charge('gopay:charge:2');
        expect(replacement.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        // The retracted charge can never be attached again; the replacement resolves the collection.
        expect(yield* failureCodeOf(attach(first))).toBe('payment_reconciliation_evidence_not_qualified');
        expect(Option.getOrUndefined((yield* attach(replacement)).outcomeChange)).toMatchObject({
          toOutcome: 'EFFECT_CONFIRMED',
        });
      }),
  );

  suite.effect('#1151 an attachment to an already confirmed operation keeps its target for later corrections', () =>
    Effect.gen(function* attachmentKeepsItsOperation() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment();
      const collect = yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-1',
        paymentId: payment.paymentId,
      });
      yield* configureGopay(evidence);
      yield* gopayChargeOf(evidence, payment.paymentId, collect.operationId)('gopay:payment:1');
      const route = yield* configuredRefundExecutionRouteFor(
        evidence.native.database,
        evidence.scope,
        payment.executionBinding,
      );
      const refundOf = (operationKey: string, item: string) =>
        evidence.startOperation({
          amountMinor: 10_000,
          kind: 'REFUND',
          operationKey,
          paymentId: payment.paymentId,
          refundBasis: itemsBasis(item, 10_000),
          refundExecutionRoute: route,
          targetOperationId: collect.operationId,
        });
      const refundA = yield* refundOf('refund-a', 'item-a');
      yield* refundOf('refund-b', 'item-b');
      const returnOfRefundA = {
        amount: czk(10_000),
        economicEffectKey: 'gopay:refund:1',
        factKind: 'REFUND_CONFIRMED',
        paymentId: payment.paymentId,
      } as const;
      expect(
        yield* evidence.accept(gopayRefundStatement({ ...returnOfRefundA, operationId: refundA.operationId })),
      ).toMatchObject({ acceptanceOutcome: 'ACCEPTED_OBSERVATION' });
      // The same return reported again without naming its REFUND: held on a case with no operation.
      const uncorrelated = yield* evidence.accept(gopayRefundStatement(returnOfRefundA));
      expect(uncorrelated.acceptanceOutcome).toBe('HELD_UNRESOLVED');
      yield* evidence.decide({
        caseId: uncorrelated.reconciliationCaseId ?? '',
        decision: {
          _tag: 'ATTACH_EVIDENCE',
          observationId: uncorrelated.observationId,
          operationId: refundA.operationId,
        },
        reason: 'The second report is the same return of refund A',
      });
      // A later correction that names only the attached statement still lands on refund A.
      const correction = yield* evidence.accept(
        gopayRefundStatement({
          correctsObservationId: uncorrelated.observationId,
          economicEffectKey: 'gopay:refund:1:correction',
          factKind: 'SOURCE_CORRECTION',
          paymentId: payment.paymentId,
        }),
      );
      const correctionCase = (yield* evidence.rows.cases(payment.paymentId)).find(
        (reconciliationCase) => reconciliationCase.caseId === correction.reconciliationCaseId,
      );
      expect(correctionCase?.operationId).toBe(refundA.operationId);
    }),
  );

  suite.effect(
    '#1151 a receipt fully retracted while its collection is already in conflict no longer blocks the replacement',
    () =>
      Effect.gen(function* retractionDuringConflict() {
        const evidence = yield* scenario();
        const payment = yield* evidence.createPayment();
        const collect = yield* evidence.startOperation({
          amountMinor: 100_000,
          operationKey: 'collect-1',
          paymentId: payment.paymentId,
        });
        yield* configureGopay(evidence);
        const charge = gopayChargeOf(evidence, payment.paymentId, collect.operationId);
        const first = yield* charge('gopay:charge:1');
        expect(first.acceptanceOutcome).toBe('ACCEPTED_OBSERVATION');
        // A distinct second charge is held, and governance classifies the collection as conflicting.
        const second = yield* charge('gopay:charge:2');
        expect(second.acceptanceOutcome).toBe('HELD_UNRESOLVED');
        const classified = yield* evidence.decide({
          caseId: second.reconciliationCaseId ?? '',
          decision: { _tag: 'CLASSIFY_CONFLICT' },
          reason: 'Two different charges are reported for one collection',
        });
        expect(Option.getOrUndefined(classified.outcomeChange)).toMatchObject({ toOutcome: 'CONFLICT' });
        expect(Option.getOrUndefined(classified.decision.evidenceRef)).toBe(second.observationId);
        // Only now the source fully retracts charge 1: recorded, with no outcome left to reopen.
        const retraction = yield* evidence.accept(
          gopayStatement({
            correctsObservationId: first.observationId,
            economicEffectKey: 'gopay:charge:1:retraction',
            factKind: 'SOURCE_CORRECTION',
            operationId: collect.operationId,
            paymentId: payment.paymentId,
          }),
        );
        expect(retraction.acceptanceOutcome).toBe('ACCEPTED_OBSERVATION');
        // The legitimate charge 2 now reconciles the collection.
        const attached = yield* evidence.decide({
          caseId: second.reconciliationCaseId ?? '',
          decision: { _tag: 'ATTACH_EVIDENCE', observationId: second.observationId },
          reason: 'Charge 2 is the collection; charge 1 was retracted',
        });
        expect(Option.getOrUndefined(attached.outcomeChange)).toMatchObject({ toOutcome: 'EFFECT_CONFIRMED' });
      }),
  );

  suite.effect('#1151 a reduction of a fully retracted receipt no longer reduces the replacement collection', () =>
    Effect.gen(function* reductionRetiresWithItsReceipt() {
      const evidence = yield* scenario();
      const payment = yield* evidence.createPayment();
      const collect = yield* evidence.startOperation({
        amountMinor: 100_000,
        operationKey: 'collect-1',
        paymentId: payment.paymentId,
      });
      yield* configureGopay(evidence);
      const charge = gopayChargeOf(evidence, payment.paymentId, collect.operationId);
      const first = yield* charge('gopay:charge:1');
      const correctionOf = <Fields extends { readonly economicEffectKey: string }>(fields: Fields) =>
        evidence.accept(
          gopayStatement({
            ...fields,
            correctsObservationId: first.observationId,
            factKind: 'SOURCE_CORRECTION',
            operationId: collect.operationId,
            paymentId: payment.paymentId,
          }),
        );
      // Charge 1 is reduced by 100 CZK, then fully retracted: the retraction is held as an overlap.
      expect(yield* correctionOf({ amount: czk(10_000), economicEffectKey: 'gopay:charge:1:reduction' })).toMatchObject(
        {
          acceptanceOutcome: 'ACCEPTED_OBSERVATION',
        },
      );
      const retraction = yield* correctionOf({ economicEffectKey: 'gopay:charge:1:retraction' });
      expect(retraction.acceptanceOutcome).toBe('HELD_UNRESOLVED');
      yield* evidence.decide({
        caseId: retraction.reconciliationCaseId ?? '',
        decision: { _tag: 'CLASSIFY_CONFLICT' },
        reason: 'The source retracted the reduced receipt',
      });
      // The replacement charge 2 is attached and re-establishes the same collection in full.
      const replacement = yield* charge('gopay:charge:2');
      expect(replacement.acceptanceOutcome).toBe('HELD_UNRESOLVED');
      const attached = yield* evidence.decide({
        caseId: replacement.reconciliationCaseId ?? '',
        decision: { _tag: 'ATTACH_EVIDENCE', observationId: replacement.observationId },
        reason: 'Charge 2 replaces the retracted charge 1',
      });
      expect(Option.getOrUndefined(attached.outcomeChange)).toMatchObject({ toOutcome: 'EFFECT_CONFIRMED' });
      const loaded = (yield* evidence.evidenceAggregate(payment.paymentId)).current;
      const funds = computePaymentFunds({ ...paymentFundsSnapshotOf(loaded), unresolvedEvidence: false });
      expect(ledgerSummary(funds)).toBe('Established collected=100000 returned=0 remaining=100000');
    }),
  );
});
