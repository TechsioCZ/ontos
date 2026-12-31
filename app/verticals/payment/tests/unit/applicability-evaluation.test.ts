import { PaymentTermDefinitionSnapshotSchema } from '@app/payment-term-catalog-contracts/payment-term';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { PaymentMethodApplicabilityRequestSchema } from '../../shared/apis/payment-method-applicability.ts';
import type {
  PaymentMethodBranchApplicability,
  PaymentMethodBranchSelection,
  PaymentMethodEnablementState,
} from '../../shared/domain/applicability-contract.ts';
import {
  PaymentBankAccountingReceiptBindingSchema,
  PaymentCodDeliveryOfferBindingSchema,
} from '../../shared/domain/payment-execution-binding.ts';
import { PaymentIntentViewSchema } from '../../shared/domain/lifecycle-views.ts';
import { PAYMENT_METHODS } from '../../shared/domain/payment-vocabulary.ts';
import type { PaymentTermOrigin } from '../../shared/domain/payment-vocabulary.ts';
import { evaluatePaymentMethodApplicability } from '../../src/domain/applicability-evaluation.ts';
import type { PaymentTermUseEvidence } from '../../src/ports/payment-term-evidence-port.ts';
import {
  applicabilityOwnerEvidenceFixture,
  codSupported,
  GOPAY_PRODUCTION,
  immediateSnapshot,
  legacyNetDaysSnapshot,
  netDaysSnapshot,
  notUsableTerm,
  OWNER_EVIDENCE_UNAVAILABLE,
  pickupSupported,
  PPL_COD_CARRIER,
  purchasingContextFor,
  STRIPE_PRODUCTION,
  termRefFor,
  usableTerm,
} from '../support/applicability-owner-evidence.fixture.ts';
import type { ApplicabilityOwnerEvidenceScript } from '../support/applicability-owner-evidence.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const scope = { legalEntityId: '22222222-2222-4222-8222-222222222222', tenantId };
const termRef = termRefFor(tenantId, '33333333-3333-4333-8333-333333333333');
const net14 = netDaysSnapshot(termRef, 14);
const purchasingContext = purchasingContextFor(tenantId, 'buyer-a');
const immediate = immediateSnapshot(termRef);

const allEnabled: readonly PaymentMethodEnablementState[] = PAYMENT_METHODS.map((method) => ({
  enabled: true,
  method,
  revision: 1,
}));

const script = (overrides: Partial<ApplicabilityOwnerEvidenceScript> = {}): ApplicabilityOwnerEvidenceScript => ({
  codCapability: codSupported,
  enabledGatewayBindings: [GOPAY_PRODUCTION],
  pickupCapability: pickupSupported,
  termUse: () => usableTerm(net14, 'entitlement-A'),
  ...overrides,
});

const evaluate = (
  selections: readonly PaymentMethodBranchSelection[],
  owners: ApplicabilityOwnerEvidenceScript = script(),
  enablements: readonly PaymentMethodEnablementState[] = allEnabled,
  paymentTermRef = termRef,
  paymentTermOrigin: PaymentTermOrigin = 'EXPLICIT_CHOICE',
) => {
  const fixture = applicabilityOwnerEvidenceFixture(owners);
  return evaluatePaymentMethodApplicability({
    amount: { amountMinor: 125_000, currency: 'CZK' },
    customerConfigurationId: 'customer-configuration-1',
    enablements,
    gateways: fixture.gateway,
    paymentTermOrigin,
    paymentTermRef,
    purchase: { _tag: 'PURCHASING_CONTEXT', purchasingContext },
    scope,
    selections,
  }).pipe(
    Effect.provideContext(fixture.context),
    Effect.map((branches) => ({ branches, calls: fixture.calls })),
  );
};

const only = (branches: readonly PaymentMethodBranchApplicability[]) => {
  expect(branches).toHaveLength(1);
  const [branch] = branches;
  if (branch === undefined) {
    return expect.unreachable('one branch result');
  }
  return branch;
};

const findingsOf = (branch: PaymentMethodBranchApplicability) =>
  branch.outcome === 'AVAILABLE' ? [] : branch.findings.map(({ check, reason }) => `${check}:${reason}`);

describe('#1147 Payment method applicability — Gherkin acceptance', () => {
  it.effect('#1147 COD is unavailable on the selected carrier product', () =>
    Effect.gen(function* codUnsupportedOnSelectedOffer() {
      const { branches, calls } = yield* evaluate(
        [{ deliveryOfferRef: 'offer-ppl-parcel', method: 'CASH_ON_DELIVERY' }],
        script({
          codCapability: (deliveryOfferRef) => ({
            _tag: 'NOT_SUPPORTED',
            deliveryOfferRef,
            reason: 'OFFER_NOT_COD_CAPABLE',
          }),
        }),
      );
      const branch = only(branches);
      expect(branch.outcome).toBe('UNSUPPORTED_CAPABILITY');
      expect(findingsOf(branch)).toEqual(['DELIVERY_CAPABILITY:OFFER_NOT_COD_CAPABLE']);
      // Only the exact selected offer was asked about; no other offer or method was tried or returned.
      expect(calls.deliveryOffers).toEqual(['offer-ppl-parcel']);
      expect(branches.map(({ method }) => method)).toEqual(['CASH_ON_DELIVERY']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 NET_DAYS customer pays early online', () =>
    Effect.gen(function* netDaysEarlyOnline() {
      const { branches } = yield* evaluate([{ method: 'ONLINE_GATEWAY', selectedBinding: GOPAY_PRODUCTION }]);
      const branch = only(branches);
      expect(branch.outcome).toBe('AVAILABLE');
      if (branch.outcome === 'AVAILABLE') {
        expect(branch.executionBinding).toEqual(GOPAY_PRODUCTION);
        // The resolved term stays NET_DAYS(14) under its unchanged Ref; method choice never replaces it.
        expect(branch.term.paymentTermRef).toEqual(termRef);
        expect(branch.term.semanticSnapshot.semantics).toEqual(net14.semantics);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 Deferred invoice is requested with IMMEDIATE', () =>
    Effect.gen(function* deferredWithImmediate() {
      const { branches } = yield* evaluate(
        [{ method: 'DEFERRED_INVOICE' }],
        script({ termUse: () => usableTerm(immediate, 'entitlement-A') }),
      );
      const branch = only(branches);
      expect(branch.outcome).toBe('INCOMPATIBLE_TERM');
      expect(findingsOf(branch)).toEqual(['PAYMENT_TERM:TERM_NOT_DEFERRABLE']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 QR instructions are generated: bank transfer applicability records no collection', () =>
    Effect.gen(function* bankTransferNoCollection() {
      const { branches } = yield* evaluate([{ method: 'BANK_TRANSFER_ADVANCE' }]);
      const branch = only(branches);
      expect(branch.outcome).toBe('AVAILABLE');
      if (branch.outcome === 'AVAILABLE') {
        // Receipt is evidenced later by bank/accounting authority; nothing here is a collection fact.
        expect(Schema.is(PaymentBankAccountingReceiptBindingSchema)(branch.executionBinding)).toBe(true);
        expect(new Set(Object.keys(branch))).toEqual(
          new Set(['enablementRevision', 'executionBinding', 'method', 'outcome', 'term']),
        );
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 Required COD evidence cannot be verified while bank transfer stays AVAILABLE (H1094-01=A)', () =>
    Effect.gen(function* codOutageIndependentBank() {
      const { branches, calls } = yield* evaluate(
        [{ deliveryOfferRef: 'offer-ppl-parcel', method: 'CASH_ON_DELIVERY' }, { method: 'BANK_TRANSFER_ADVANCE' }],
        script({ codCapability: () => OWNER_EVIDENCE_UNAVAILABLE }),
      );
      expect(branches.map(({ method, outcome }) => `${method}:${outcome}`)).toEqual([
        'CASH_ON_DELIVERY:UNAVAILABLE_TO_VERIFY',
        'BANK_TRANSFER_ADVANCE:AVAILABLE',
      ]);
      const [cod] = branches;
      expect(cod === undefined ? [] : findingsOf(cod)).toEqual(['DELIVERY_CAPABILITY:EVIDENCE_UNAVAILABLE']);
      // Neither branch is selected for the customer: the result carries no choice, only per-branch outcomes.
      expect(branches.every((branch) => !('selected' in branch))).toBe(true);
      expect(calls.deliveryOffers).toEqual(['offer-ppl-parcel']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 A separate entitlement period is cancelled: unaffected A and pA stay usable', () =>
    Effect.gen(function* separatePeriodCancelled() {
      // The owner (CCC) still proves entitlement A and preference pA Current after cancelling future period B.
      let periodBCancelled = false;
      const owners = script({
        termUse: () => usableTerm(net14, periodBCancelled ? 'entitlement-A:after-B-cancel' : 'entitlement-A'),
      });
      const before = only((yield* evaluate([{ method: 'DEFERRED_INVOICE' }], owners)).branches);
      periodBCancelled = true;
      const after = only((yield* evaluate([{ method: 'DEFERRED_INVOICE' }], owners)).branches);
      expect(before.outcome).toBe('AVAILABLE');
      expect(after.outcome).toBe('AVAILABLE');
      if (after.outcome === 'AVAILABLE') {
        // Payment consumes the owner's exact Current decision; an equal term Ref alone invalidates nothing.
        expect(after.term.entitlementEvidenceRef).toBe('entitlement-A:after-B-cancel');
        expect(after.term.paymentTermRef).toEqual(termRef);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 Cancelled entitlement cannot authorize deferred payment', () =>
    Effect.gen(function* cancelledEntitlement() {
      const { branches } = yield* evaluate(
        [{ method: 'DEFERRED_INVOICE' }],
        script({ termUse: () => notUsableTerm(termRef, 'ENTITLEMENT_NOT_CURRENT') }),
      );
      const branch = only(branches);
      expect(branch.outcome).not.toBe('AVAILABLE');
      expect(branch.outcome).toBe('INCOMPATIBLE_TERM');
      // Definition existence or a historical schedule is not Current entitlement.
      expect(findingsOf(branch)).toEqual(['PAYMENT_TERM:ENTITLEMENT_NOT_CURRENT']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 Reusable term does not create an invoice due date', () =>
    Effect.gen(function* noFabricatedInvoiceDates() {
      const { branches } = yield* evaluate([{ method: 'DEFERRED_INVOICE' }]);
      const branch = only(branches);
      expect(branch.outcome).toBe('AVAILABLE');
      if (branch.outcome === 'AVAILABLE') {
        // The exact reusable owner snapshot passes through unchanged; Payment derives no concrete date.
        // The owner's reusable rule (dueDateAnchor INVOICE_ISSUE_DATE) is kept verbatim inside its snapshot.
        expect(branch.term.semanticSnapshot).toEqual(net14);
        const { semanticSnapshot: _ownerSnapshot, ...paymentTermFacts } = branch.term;
        const paymentOwned = JSON.stringify({ ...branch, term: paymentTermFacts });
        expect(paymentOwned).not.toMatch(/due|issue|\d{4}-\d{2}-\d{2}/iu);
        expect(new Set(Object.keys(branch.term))).toEqual(
          new Set(['entitlementEvidenceRef', 'origin', 'paymentTermRef', 'semanticSnapshot']),
        );
      }
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1147 Payment method applicability — branch rules', () => {
  it.effect('#1147 gateway branch without an explicit selected binding is MISSING_REQUIRED_INPUT', () =>
    Effect.gen(function* gatewayWithoutSelection() {
      const { branches, calls } = yield* evaluate(
        [{ method: 'ONLINE_GATEWAY' }],
        script({ enabledGatewayBindings: [GOPAY_PRODUCTION, STRIPE_PRODUCTION] }),
      );
      const branch = only(branches);
      expect(branch.outcome).toBe('MISSING_REQUIRED_INPUT');
      // Row order of the enabled list never selects an account: C17 is not even asked.
      expect(calls.gatewayListings).toEqual([]);
      expect(calls.gatewayBindings).toEqual([]);
    }),
  );

  it.effect('#1147 gateway binding that is not enabled in its qualified environment is NOT_ENABLED', () =>
    Effect.gen(function* gatewayEnvironmentQualified() {
      const sandbox = { ...GOPAY_PRODUCTION, environment: 'sandbox' };
      const { branches, calls } = yield* evaluate([{ method: 'ONLINE_GATEWAY', selectedBinding: sandbox }]);
      const branch = only(branches);
      expect(branch.outcome).toBe('NOT_ENABLED');
      expect(findingsOf(branch)).toEqual(['GATEWAY_BINDING:BINDING_NOT_ENABLED']);
      expect(calls.gatewayBindings).toEqual([sandbox]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 C17 gateway outage is UNAVAILABLE_TO_VERIFY, never NOT_ENABLED or empty', () =>
    Effect.gen(function* gatewayOutage() {
      const { branches } = yield* evaluate(
        [{ method: 'ONLINE_GATEWAY', selectedBinding: GOPAY_PRODUCTION }, { method: 'BANK_TRANSFER_ADVANCE' }],
        script({ enabledGatewayBindings: OWNER_EVIDENCE_UNAVAILABLE }),
      );
      expect(branches.map(({ outcome }) => outcome)).toEqual(['UNAVAILABLE_TO_VERIFY', 'AVAILABLE']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 owner evidence about a different subject is CONFLICTING_CONFIGURATION', () =>
    Effect.gen(function* evidenceSubjectMismatch() {
      const otherTerm = termRefFor(tenantId, '44444444-4444-4444-8444-444444444444');
      const { branches } = yield* evaluate(
        [
          { method: 'BANK_TRANSFER_ADVANCE' },
          { deliveryOfferRef: 'offer-ppl-parcel', method: 'CASH_ON_DELIVERY' },
          { method: 'PAY_ON_PICKUP_OR_ON_SITE', pickupCapabilityRef: 'pickup-prague' },
        ],
        script({
          codCapability: () => codSupported('offer-other'),
          pickupCapability: () => pickupSupported('pickup-brno'),
          termUse: (method) =>
            method === 'BANK_TRANSFER_ADVANCE'
              ? usableTerm(netDaysSnapshot(otherTerm, 14), 'entitlement-A')
              : usableTerm(net14, 'entitlement-A'),
        }),
      );
      expect(branches.map((branch) => `${branch.outcome}:${findingsOf(branch).join(',')}`)).toEqual([
        'CONFLICTING_CONFIGURATION:PAYMENT_TERM:EVIDENCE_SUBJECT_MISMATCH',
        'CONFLICTING_CONFIGURATION:DELIVERY_CAPABILITY:EVIDENCE_SUBJECT_MISMATCH',
        'CONFLICTING_CONFIGURATION:PICKUP_CAPABILITY:EVIDENCE_SUBJECT_MISMATCH',
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 a foreign-tenant PaymentTermRef is never sent to the owner and is CONFLICTING_CONFIGURATION', () =>
    Effect.gen(function* foreignTermRef() {
      const foreign = termRefFor('99999999-9999-4999-8999-999999999999', termRef.resourceId);
      const { branches, calls } = yield* evaluate([{ method: 'BANK_TRANSFER_ADVANCE' }], script(), allEnabled, foreign);
      const branch = only(branches);
      expect(branch.outcome).toBe('CONFLICTING_CONFIGURATION');
      expect(findingsOf(branch)).toEqual(['PAYMENT_TERM:FOREIGN_TERM_REFERENCE']);
      expect(calls.termMethods).toEqual([]);
    }),
  );

  it.effect('#1147 merchant enablement: unconfigured, disabled and duplicated methods', () =>
    Effect.gen(function* merchantEnablement() {
      const enablements: readonly PaymentMethodEnablementState[] = [
        { enabled: false, method: 'BANK_TRANSFER_ADVANCE', revision: 2 },
        { enabled: true, method: 'DEFERRED_INVOICE', revision: 1 },
        { enabled: true, method: 'DEFERRED_INVOICE', revision: 3 },
      ];
      const { branches, calls } = yield* evaluate(
        [
          { method: 'BANK_TRANSFER_ADVANCE' },
          { method: 'DEFERRED_INVOICE' },
          { method: 'ONLINE_GATEWAY', selectedBinding: GOPAY_PRODUCTION },
        ],
        script(),
        enablements,
      );
      expect(branches.map((branch) => `${branch.outcome}:${findingsOf(branch).join(',')}`)).toEqual([
        'NOT_ENABLED:METHOD_ENABLEMENT:DISABLED',
        'CONFLICTING_CONFIGURATION:METHOD_ENABLEMENT:DUPLICATE_CONFIGURATION',
        'NOT_ENABLED:METHOD_ENABLEMENT:NOT_CONFIGURED',
      ]);
      // A method the merchant does not offer needs no owner evidence call.
      expect(calls.termMethods).toEqual([]);
      expect(calls.gatewayBindings).toEqual([]);
    }),
  );

  it.effect('#1147 term owner outage blocks every branch that genuinely requires the common term evidence', () =>
    Effect.gen(function* termOutage() {
      const { branches } = yield* evaluate(
        [{ method: 'BANK_TRANSFER_ADVANCE' }, { method: 'DEFERRED_INVOICE' }],
        script({ termUse: () => OWNER_EVIDENCE_UNAVAILABLE }),
      );
      expect(branches.map((branch) => `${branch.outcome}:${findingsOf(branch).join(',')}`)).toEqual([
        'UNAVAILABLE_TO_VERIFY:PAYMENT_TERM:EVIDENCE_UNAVAILABLE',
        'UNAVAILABLE_TO_VERIFY:PAYMENT_TERM:EVIDENCE_UNAVAILABLE',
      ]);
    }),
  );

  it.effect('#1147 every owner NOT_USABLE reason stays INCOMPATIBLE_TERM with the owner reason', () =>
    Effect.gen(function* notUsableReasons() {
      const reasons: Extract<PaymentTermUseEvidence, { _tag: 'NOT_USABLE' }>['reason'][] = [
        'TERM_NOT_FOUND',
        'TERM_RETIRED',
        'TERM_SEMANTICS_INCOMPATIBLE',
        'ENTITLEMENT_NOT_CURRENT',
        'POLICY_DENIED',
      ];
      for (const reason of reasons) {
        const branch = only(
          (yield* evaluate([{ method: 'DEFERRED_INVOICE' }], script({ termUse: () => notUsableTerm(termRef, reason) })))
            .branches,
        );
        expect(`${branch.outcome}:${findingsOf(branch).join(',')}`).toBe(`INCOMPATIBLE_TERM:PAYMENT_TERM:${reason}`);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 a retained v1 term remains readable without qualifying for new deferred payment', () =>
    Effect.gen(function* legacySemanticsStayHistorical() {
      const legacyRef = termRefFor(tenantId, '55555555-5555-4555-8555-555555555555');
      const legacy = legacyNetDaysSnapshot(legacyRef, 30);
      const retainedTerm = PaymentIntentViewSchema.fields.termSemanticEvidence;
      const encoded = yield* Schema.encodeEffect(retainedTerm)(legacy);
      const decoded = yield* Schema.decodeUnknownEffect(retainedTerm)(encoded);
      expect(decoded).toEqual(legacy);
      expect(decoded.semantics).toEqual({
        calculationRuleVersion: 1,
        calendarRule: 'CALENDAR_DAYS_UTC',
        days: 30,
        dueDateAnchor: 'INVOICE_ISSUED_AT',
        kind: 'NET_DAYS',
      });

      // CCC fails its Current resolution when C15 returns unsupported semantics.
      const { branches } = yield* evaluate(
        [{ method: 'DEFERRED_INVOICE' }],
        script({ termUse: () => OWNER_EVIDENCE_UNAVAILABLE }),
        allEnabled,
        legacyRef,
      );
      const branch = only(branches);
      expect(branch.outcome).toBe('UNAVAILABLE_TO_VERIFY');
      expect(findingsOf(branch)).toEqual(['PAYMENT_TERM:EVIDENCE_UNAVAILABLE']);
    }),
  );

  it.effect('#1147 COD and pickup: supported capability yields the exact capability binding', () =>
    Effect.gen(function* capabilityBindings() {
      const { branches } = yield* evaluate([
        { deliveryOfferRef: 'offer-ppl-parcel', method: 'CASH_ON_DELIVERY' },
        { method: 'PAY_ON_PICKUP_OR_ON_SITE', pickupCapabilityRef: 'pickup-prague' },
      ]);
      expect(branches.map((branch) => (branch.outcome === 'AVAILABLE' ? branch.executionBinding : branch))).toEqual([
        {
          _tag: 'COD_DELIVERY_OFFER',
          capabilityEvidenceRef: 'cod-capability:offer-ppl-parcel',
          carrier: PPL_COD_CARRIER,
          deliveryOfferRef: 'offer-ppl-parcel',
        },
        {
          _tag: 'PICKUP_CAPABILITY',
          capabilityEvidenceRef: 'pickup-capability:pickup-prague',
          pickupCapabilityRef: 'pickup-prague',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 COD binding records the carrier the Delivery owner confirmed for the selected offer', () =>
    Effect.gen(function* codBindingCarrier() {
      const dpd = { accountRef: 'dpd-merchant-12', environment: 'production', sourceSystem: 'dpd' };
      const branch = only(
        (yield* evaluate(
          [{ deliveryOfferRef: 'offer-dpd-home', method: 'CASH_ON_DELIVERY' }],
          script({ codCapability: (deliveryOfferRef) => codSupported(deliveryOfferRef, dpd) }),
        )).branches,
      );
      const binding = branch.outcome === 'AVAILABLE' ? branch.executionBinding : undefined;
      expect(
        Schema.is(PaymentCodDeliveryOfferBindingSchema)(binding) && [
          binding.capabilityEvidenceRef,
          binding.carrier,
          binding.deliveryOfferRef,
        ],
      ).toEqual(['cod-capability:offer-dpd-home', dpd, 'offer-dpd-home']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 pickup: missing selection, unsupported capability and outage stay distinct', () =>
    Effect.gen(function* pickupOutcomes() {
      const unsupported = only(
        (yield* evaluate(
          [{ method: 'PAY_ON_PICKUP_OR_ON_SITE', pickupCapabilityRef: 'pickup-prague' }],
          script({
            pickupCapability: (pickupCapabilityRef) => ({
              _tag: 'NOT_SUPPORTED',
              pickupCapabilityRef,
              reason: 'COLLECTION_NOT_SUPPORTED',
            }),
          }),
        )).branches,
      );
      const outage = only(
        (yield* evaluate(
          [{ method: 'PAY_ON_PICKUP_OR_ON_SITE', pickupCapabilityRef: 'pickup-prague' }],
          script({ pickupCapability: () => OWNER_EVIDENCE_UNAVAILABLE }),
        )).branches,
      );
      const missing = only((yield* evaluate([{ method: 'PAY_ON_PICKUP_OR_ON_SITE' }])).branches);
      const missingCod = only((yield* evaluate([{ method: 'CASH_ON_DELIVERY' }])).branches);
      expect([unsupported, outage, missing, missingCod].map((branch) => branch.outcome)).toEqual([
        'UNSUPPORTED_CAPABILITY',
        'UNAVAILABLE_TO_VERIFY',
        'MISSING_REQUIRED_INPUT',
        'MISSING_REQUIRED_INPUT',
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 a definitive owner fact outranks an outage of another required check; all findings kept', () =>
    Effect.gen(function* outcomePrecedence() {
      const branch = only(
        (yield* evaluate(
          [{ deliveryOfferRef: 'offer-ppl-parcel', method: 'CASH_ON_DELIVERY' }],
          script({
            codCapability: () => OWNER_EVIDENCE_UNAVAILABLE,
            termUse: () => notUsableTerm(termRef, 'POLICY_DENIED'),
          }),
        )).branches,
      );
      expect(branch.outcome).toBe('INCOMPATIBLE_TERM');
      expect(findingsOf(branch)).toEqual(['PAYMENT_TERM:POLICY_DENIED', 'DELIVERY_CAPABILITY:EVIDENCE_UNAVAILABLE']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 all five Launch methods evaluate independently in request order', () =>
    Effect.gen(function* allLaunchMethods() {
      const { branches } = yield* evaluate([
        { method: 'ONLINE_GATEWAY', selectedBinding: GOPAY_PRODUCTION },
        { method: 'DEFERRED_INVOICE' },
        { deliveryOfferRef: 'offer-ppl-parcel', method: 'CASH_ON_DELIVERY' },
        { method: 'BANK_TRANSFER_ADVANCE' },
        { method: 'PAY_ON_PICKUP_OR_ON_SITE', pickupCapabilityRef: 'pickup-prague' },
      ]);
      expect(branches.map(({ method, outcome }) => `${method}:${outcome}`)).toEqual([
        'ONLINE_GATEWAY:AVAILABLE',
        'DEFERRED_INVOICE:AVAILABLE',
        'CASH_ON_DELIVERY:AVAILABLE',
        'BANK_TRANSFER_ADVANCE:AVAILABLE',
        'PAY_ON_PICKUP_OR_ON_SITE:AVAILABLE',
      ]);
    }).pipe(withStandInDatabaseClock),
  );
});

const retiredOn = (effectiveTo: string) =>
  Schema.decodeUnknownSync(PaymentTermDefinitionSnapshotSchema)({
    ...net14,
    lifecycle: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo, state: 'RETIRED' },
  });

describe('#1147 applicability term currentness and purchase scope', () => {
  const atNovember = TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe('2026-11-09T00:00:00.000Z')));

  it.effect('#1147 a USABLE answer carrying an already retired C15 snapshot is not a usable Current term', () =>
    Effect.gen(function* retiredSnapshot() {
      yield* atNovember;
      const { branches } = yield* evaluate(
        [{ method: 'DEFERRED_INVOICE' }],
        script({ termUse: () => usableTerm(retiredOn('2026-02-01T00:00:00.000Z'), 'entitlement-A') }),
      );
      const branch = only(branches);
      expect(branch.outcome).toBe('CONFLICTING_CONFIGURATION');
      expect(findingsOf(branch)).toEqual(['PAYMENT_TERM:TERM_RETIRED']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 a scheduled future retirement does not end a Current term early', () =>
    Effect.gen(function* scheduledRetirement() {
      yield* atNovember;
      const { branches } = yield* evaluate(
        [{ method: 'DEFERRED_INVOICE' }],
        script({ termUse: () => usableTerm(retiredOn('2027-01-01T00:00:00.000Z'), 'entitlement-A') }),
      );
      expect(only(branches).outcome).toBe('AVAILABLE');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#1147 the term owner is asked about the exact purchase, and a foreign-Tenant buyer is a conflict', () =>
    Effect.gen(function* purchaseScopedQuestion() {
      const { branches, calls } = yield* evaluate([{ method: 'DEFERRED_INVOICE' }]);
      expect(only(branches).outcome).toBe('AVAILABLE');
      expect(calls.termPurchases).toEqual([{ _tag: 'PURCHASING_CONTEXT', purchasingContext }]);

      const fixture = applicabilityOwnerEvidenceFixture(script());
      const foreign = yield* evaluatePaymentMethodApplicability({
        amount: { amountMinor: 125_000, currency: 'CZK' },
        customerConfigurationId: 'customer-configuration-1',
        enablements: allEnabled,
        gateways: fixture.gateway,
        paymentTermOrigin: 'EXPLICIT_CHOICE',
        paymentTermRef: termRef,
        purchase: {
          _tag: 'PURCHASING_CONTEXT',
          purchasingContext: purchasingContextFor('99999999-9999-4999-8999-999999999999', 'buyer-a'),
        },
        scope,
        selections: [{ method: 'DEFERRED_INVOICE' }],
      }).pipe(Effect.provideContext(fixture.context));
      const foreignBranch = only(foreign);
      expect(foreignBranch.outcome).toBe('CONFLICTING_CONFIGURATION');
      expect(findingsOf(foreignBranch)).toEqual(['PAYMENT_TERM:EVIDENCE_SUBJECT_MISMATCH']);
      expect(fixture.calls.termPurchases).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#2128 applicability keeps the actual #1960 term origin', () => {
  it.effect('#2128 a Guest policy default and a profile preference are verified and returned as such', () =>
    Effect.gen(function* actualOrigins() {
      for (const origin of ['POLICY_FALLBACK', 'PREFERRED_ENTITLEMENT'] as const) {
        const { branches, calls } = yield* evaluate(
          [{ method: 'ONLINE_GATEWAY', selectedBinding: GOPAY_PRODUCTION }],
          script({ termUse: () => usableTerm(immediate, 'entitlement-A', origin) }),
          allEnabled,
          termRef,
          origin,
        );
        const branch = only(branches);
        expect(branch.outcome).toBe('AVAILABLE');
        expect(branch.outcome === 'AVAILABLE' ? branch.term.origin : undefined).toBe(origin);
        // The stated origin reaches the term owner unchanged; Payment never restates a default as a choice.
        expect(calls.termOrigins).toEqual([origin]);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('#2128 usable evidence of another origin than the stated one is a conflict, never a substitute', () =>
    Effect.gen(function* foreignOrigin() {
      const mismatches = [
        ['POLICY_FALLBACK', 'EXPLICIT_CHOICE'],
        ['EXPLICIT_CHOICE', 'POLICY_FALLBACK'],
        ['PREFERRED_ENTITLEMENT', 'POLICY_FALLBACK'],
      ] as const;
      for (const [stated, answered] of mismatches) {
        const { branches } = yield* evaluate(
          [{ method: 'BANK_TRANSFER_ADVANCE' }],
          script({ termUse: () => usableTerm(immediate, 'entitlement-A', answered) }),
          allEnabled,
          termRef,
          stated,
        );
        const branch = only(branches);
        expect(branch.outcome).toBe('CONFLICTING_CONFIGURATION');
        expect(findingsOf(branch)).toEqual(['PAYMENT_TERM:EVIDENCE_SUBJECT_MISMATCH']);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it('#2128 the request states the origin optionally; schema v1 requests without it still decode', () => {
    const decode = Schema.decodeUnknownSync(PaymentMethodApplicabilityRequestSchema);
    const v1 = {
      amount: { amountMinor: 130_900, currency: 'CZK' },
      branches: [{ method: 'BANK_TRANSFER_ADVANCE' }],
      customerConfigurationId: 'customer-configuration-1',
      paymentTermRef: termRef,
      purchasingContext,
    };
    expect(decode(v1).paymentTermOrigin).toBeUndefined();
    expect(decode({ ...v1, paymentTermOrigin: 'POLICY_FALLBACK' }).paymentTermOrigin).toBe('POLICY_FALLBACK');
    expect(() => decode({ ...v1, paymentTermOrigin: 'IMMEDIATE' })).toThrow();
  });
});

describe('#1147 applicability request contract', () => {
  const decode = Schema.decodeUnknownSync(PaymentMethodApplicabilityRequestSchema);
  const valid = {
    amount: { amountMinor: 125_000, currency: 'CZK' },
    branches: [{ method: 'BANK_TRANSFER_ADVANCE' }],
    customerConfigurationId: 'customer-configuration-1',
    paymentTermRef: termRef,
    purchasingContext,
  };

  it('#1147 accepts an exact CZK purchase context and rejects duplicate, empty or foreign-currency requests', () => {
    expect(decode(valid).branches).toEqual([{ method: 'BANK_TRANSFER_ADVANCE' }]);
    expect(() => decode({ ...valid, branches: [] })).toThrow();
    expect(() =>
      decode({ ...valid, branches: [{ method: 'BANK_TRANSFER_ADVANCE' }, { method: 'BANK_TRANSFER_ADVANCE' }] }),
    ).toThrow();
    expect(() => decode({ ...valid, amount: { amountMinor: 125_000, currency: 'EUR' } })).toThrow();
    expect(() => decode({ ...valid, amount: { amountMinor: 1250.5, currency: 'CZK' } })).toThrow();
    expect(() => decode({ ...valid, branches: [{ method: 'GOPAY' }] })).toThrow();
    const { purchasingContext: _withoutContext, ...withoutPurchasingContext } = valid;
    expect(() => decode(withoutPurchasingContext)).toThrow();
  });
});
