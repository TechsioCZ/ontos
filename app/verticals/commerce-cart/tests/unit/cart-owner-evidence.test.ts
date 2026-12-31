import { trustedNowAtEarliest, withTrustedClock } from '@app/core-runtime';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { VerifyPurchaseEvidenceResponseSchema } from '@app/assortment-contracts/verify-purchase-evidence';
import { VerifyCartAvailabilityEvidenceResponseSchema } from '@app/availability-contracts/verify-cart-availability-evidence';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { VerifyCurrencyEvidenceResponseSchema } from '@app/commerce-customer-context-contracts/verify-currency-evidence';
import { VerifyPaymentTermsEvidenceResponseSchema } from '@app/commerce-customer-context-contracts/verify-payment-terms-evidence';
import { VerifyQuantityEvidenceResponseSchema } from '@app/commerce-customer-context-contracts/verify-quantity-evidence';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { assortmentSelectionIs, issuedToHolder, sumAmounts } from '../../src/services/cart-owner-evidence.ts';
import { availabilityDecisionOf, evidenceVerifiers } from '../../src/services/cart-owner-evidence-verifiers.ts';
import type { CandidateOwnerCalls } from '../../src/services/cart-candidate-verification.service.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';
import { contextRef, guestScope, selectionOf, tenantId, unitRef } from '../support/cart-owner-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const digest = 'd'.repeat(64);
const principalId = '20000000-0000-4000-8000-0000000000a1';
const otherPrincipalId = '20000000-0000-4000-8000-0000000000b2';
const scope: CartScope = Schema.decodeUnknownSync(CartScopeSchema)({
  channelId: 'B2C',
  holder: {
    kind: 'PRINCIPAL',
    principalId,
    purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
  },
  marketId: '60000000-0000-4000-8000-000000000001',
  sellingLegalEntityId: '30000000-0000-4000-8000-000000000001',
  storefrontId: '70000000-0000-4000-8000-000000000001',
  tenantId,
});
const occurrenceOf = (id: string, variant: number, amount: string) => ({
  material: true,
  occurrenceId: id,
  requested: { amount, unitRef },
  resulting: { amount, unitRef },
  selection: selectionOf(variant),
});
const [first, second, third] = [
  '99999999-9999-4999-8999-000000000001',
  '99999999-9999-4999-8999-000000000002',
  '99999999-9999-4999-8999-000000000003',
];
const request = (occurrences: CandidateRequest['occurrences']): CandidateRequest => ({
  candidateMaterial: '{}',
  contextRef,
  occurrences,
  scope,
});
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const selectionJson = (variant: number) => ({
  configuration: { kind: 'NONE' },
  productRef: ref('commerce.catalog.product', '55555555-5555-4555-8555-555555555555'),
  variantKind: 'ATOMIC',
  variantRef: ref('commerce.catalog.variant', `66666666-6666-4666-8666-${variant.toString().padStart(12, '0')}`),
});

const decodeAssortment = Schema.decodeUnknownSync(VerifyPurchaseEvidenceResponseSchema);
const assortmentCurrent = (overrides: Readonly<Record<string, Schema.Json>> = {}) =>
  decodeAssortment({
    candidateDigest: digest,
    decidedAt: '2026-12-22T10:00:00.000Z',
    evidenceRef: `assortment:purchase:${uuid(1)}`,
    issuedTo: { kind: 'PRINCIPAL', principalId },
    outcome: 'ELIGIBLE',
    purpose: 'PURCHASE',
    selection: selectionJson(1),
    sourceRevisionRefs: ['rule:1'],
    status: 'CURRENT',
    subject: { kind: 'RETAIL_PROFILE', profileRef: 'profile-1' },
    validUntil: '2999-12-31T00:00:00.000Z',
    ...overrides,
  });
const decodeAvailability = Schema.decodeUnknownSync(VerifyCartAvailabilityEvidenceResponseSchema);
const availabilityCurrent = (overrides: Readonly<Record<string, Schema.Json>> = {}) =>
  decodeAvailability({
    candidateDigest: digest,
    evidenceRef: `availability:cart:${uuid(2)}`,
    issuedTo: { kind: 'RETAIL_PROFILE', principalId, profileRef: 'profile-1' },
    operation: 'PREPARE',
    outcome: 'AVAILABLE',
    quantity: { amount: '5', unitRef },
    selection: selectionOf(1),
    status: 'CURRENT',
    validUntil: '2999-12-31T00:00:00.000Z',
    ...overrides,
  });
const decodeQuantity = Schema.decodeUnknownSync(VerifyQuantityEvidenceResponseSchema);
const permitted = (lines: readonly { normalizedQuantity: string; occurrences: string[] }[]): Schema.Json => ({
  _tag: 'PERMITTED',
  lines,
});
const quantityCurrent = (overrides: Readonly<Record<string, Schema.Json>> = {}) =>
  decodeQuantity({
    candidateDigest: digest,
    evidenceRef: `ccc:quantity:${uuid(3)}`,
    issuedTo: { kind: 'RETAIL_PROFILE', principalId, profileRef: 'profile-1' },
    kind: 'QUANTITY',
    operation: 'PREPARE',
    outcome: permitted([{ normalizedQuantity: '2', occurrences: [first] }]),
    status: 'CURRENT',
    validUntil: '2999-12-31T00:00:00.000Z',
    ...overrides,
  });

const unavailable = () => Effect.succeed({ _tag: 'Unavailable', reason: 'outage', retryable: true } as const);
const ok = <Value>(value: Value) => Effect.succeed({ _tag: 'Ok', value } as const);
const callsOf = (calls: Partial<CandidateOwnerCalls>): CandidateOwnerCalls => ({
  assortment: unavailable,
  availability: unavailable,
  catalog: unavailable,
  context: unavailable,
  currency: unavailable,
  paymentTerms: unavailable,
  pricing: unavailable,
  quantity: unavailable,
  tax: unavailable,
  ...calls,
});
const verifiersOf = (
  calls: Partial<CandidateOwnerCalls>,
  evidence: Parameters<typeof evidenceVerifiers>[1]['evidence'],
  forScope: CartScope = scope,
  seen: number[] = [],
) =>
  evidenceVerifiers(
    callsOf(calls),
    { candidateDigest: digest, contextRef, evidence, operation: 'PREPARE', scope: forScope },
    (moment) => {
      seen.push(moment);
    },
  );
const assortmentRef = { evidenceRef: `assortment:purchase:${uuid(1)}` };

const verdictsOf = (answer: { readonly status: string; readonly verdicts?: readonly unknown[] }) =>
  answer.status === 'ANSWERED' ? answer.verdicts : undefined;

it.effect('accepts an Assortment decision only for the exact Selection, candidate and holder it was issued for', () =>
  Effect.gen(function* assortmentEvidence() {
    const one = request([occurrenceOf(first, 1, '2')]);
    const verify = (response: ReturnType<typeof assortmentCurrent>) =>
      verifiersOf({ assortment: () => ok(response) }, { assortment: [assortmentRef] }).assortment(one);
    expect(verdictsOf(yield* verify(assortmentCurrent()))).toEqual([
      { occurrenceId: first, outcome: 'CURRENT', owner: 'ASSORTMENT' },
    ]);
    expect(verdictsOf(yield* verify(assortmentCurrent({ outcome: 'INELIGIBLE' })))).toEqual([
      { occurrenceId: first, outcome: 'REJECTED', owner: 'ASSORTMENT', reason: 'NOT_PURCHASABLE' },
    ]);
    const mismatched = [
      assortmentCurrent({ candidateDigest: 'e'.repeat(64) }),
      assortmentCurrent({ issuedTo: { kind: 'PRINCIPAL', principalId: otherPrincipalId } }),
      assortmentCurrent({ subject: { kind: 'RETAIL_PROFILE', profileRef: 'profile-other' } }),
      assortmentCurrent({
        issuedTo: { guestEvidenceRef: 'ccc:guest-evidence:22222222-2222-4222-8222-222222222222', kind: 'GUEST' },
      }),
    ];
    for (const response of mismatched) {
      expect(verdictsOf(yield* verify(response))).toEqual([
        { occurrenceId: first, outcome: 'REJECTED', owner: 'ASSORTMENT', reason: 'CONTEXT_MISMATCH' },
      ]);
    }
    // A decision about another Selection is no decision about this one; an ended one is stale.
    expect(verdictsOf(yield* verify(assortmentCurrent({ selection: selectionJson(2) })))).toEqual([
      { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'ASSORTMENT', reason: 'EVIDENCE_MISSING' },
    ]);
    expect(verdictsOf(yield* verify(assortmentCurrent({ validUntil: '1960-01-01T00:00:00.000Z' })))).toEqual([
      { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'ASSORTMENT', reason: 'EVIDENCE_STALE' },
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('is never a positive when the owner is down, stale, mismatching or was given no reference', () =>
  Effect.gen(function* refusals() {
    const one = request([occurrenceOf(first, 1, '2')]);
    const none = yield* verifiersOf({}, {}).assortment(one);
    expect(none).toEqual({ status: 'UNAVAILABLE' });
    expect(verdictsOf(yield* verifiersOf({}, { assortment: [assortmentRef] }).assortment(one))).toEqual([
      { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'ASSORTMENT', reason: 'OWNER_UNAVAILABLE' },
    ]);
    const stale = verifiersOf(
      { assortment: () => ok(decodeAssortment({ status: 'STALE' })) },
      { assortment: [assortmentRef] },
    );
    expect(verdictsOf(yield* stale.assortment(one))).toEqual([
      { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'ASSORTMENT', reason: 'EVIDENCE_STALE' },
    ]);
    const foreign = verifiersOf(
      { assortment: () => ok(decodeAssortment({ reason: 'CONTEXT', status: 'MISMATCH' })) },
      { assortment: [assortmentRef] },
    );
    expect(verdictsOf(yield* foreign.assortment(one))).toEqual([
      { occurrenceId: first, outcome: 'REJECTED', owner: 'ASSORTMENT', reason: 'CONTEXT_MISMATCH' },
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('takes Availability over the summed demand of the occurrences of one Selection, and nothing else', () =>
  Effect.gen(function* availabilityEvidence() {
    const two = request([occurrenceOf(first, 1, '2'), occurrenceOf(second, 1, '3'), occurrenceOf(third, 2, '1')]);
    const seen: number[] = [];
    const verify = (response: ReturnType<typeof availabilityCurrent>) =>
      verifiersOf(
        { availability: () => ok(response) },
        { availability: [{ evidenceRef: `availability:cart:${uuid(2)}` }] },
        scope,
        seen,
      ).availability(two);
    const answered = verdictsOf(yield* verify(availabilityCurrent()));
    expect(answered).toEqual([
      { occurrenceId: first, outcome: 'CURRENT', owner: 'AVAILABILITY' },
      { occurrenceId: second, outcome: 'CURRENT', owner: 'AVAILABILITY' },
      // The third occurrence is another Selection: nothing was stated about it.
      { occurrenceId: third, outcome: 'UNVERIFIABLE', owner: 'AVAILABILITY', reason: 'EVIDENCE_MISSING' },
    ]);
    expect(seen).toEqual([Date.parse('2999-12-31T00:00:00.000Z')]);
    // Evidence about another demand of the same Selection is evidence about another purchase.
    expect(verdictsOf(yield* verify(availabilityCurrent({ quantity: { amount: '4', unitRef } })))?.slice(0, 2)).toEqual(
      [
        { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'AVAILABILITY', reason: 'EVIDENCE_STALE' },
        { occurrenceId: second, outcome: 'UNVERIFIABLE', owner: 'AVAILABILITY', reason: 'EVIDENCE_STALE' },
      ],
    );
    expect(verdictsOf(yield* verify(availabilityCurrent({ outcome: 'UNAVAILABLE' })))?.[0]).toEqual({
      occurrenceId: first,
      outcome: 'REJECTED',
      owner: 'AVAILABILITY',
      reason: 'NOT_AVAILABLE',
    });
    // Another operation, or evidence issued to another holder, is a mismatch.
    for (const response of [
      availabilityCurrent({ operation: 'READ' }),
      availabilityCurrent({
        issuedTo: { kind: 'RETAIL_PROFILE', principalId: otherPrincipalId, profileRef: 'profile-1' },
      }),
    ]) {
      expect(verdictsOf(yield* verify(response))?.[0]).toEqual({
        occurrenceId: first,
        outcome: 'REJECTED',
        owner: 'AVAILABILITY',
        reason: 'CONTEXT_MISMATCH',
      });
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('reads the Quantity outcome the owner states: a permission for the candidate quantity, or its refusal', () =>
  Effect.gen(function* quantityEvidence() {
    const one = request([occurrenceOf(first, 1, '2')]);
    const two = request([occurrenceOf(first, 1, '2'), occurrenceOf(second, 2, '3')]);
    const quantityRef = { evidenceRef: `ccc:quantity:${uuid(3)}` };
    const verify = (response: ReturnType<typeof quantityCurrent>, asked = one) =>
      verifiersOf({ quantity: () => ok(response) }, { quantity: quantityRef }).quantity(asked);
    // a permission that resolved exactly the quantity of the candidate
    expect(verdictsOf(yield* verify(quantityCurrent()))).toEqual([
      { occurrenceId: first, outcome: 'CURRENT', owner: 'QUANTITY_RESOLUTION' },
    ]);
    // a permission for another quantity is evidence about another purchase, never a pass
    expect(
      verdictsOf(
        yield* verify(quantityCurrent({ outcome: permitted([{ normalizedQuantity: '3', occurrences: [first] }]) })),
      ),
    ).toEqual([
      { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'QUANTITY_RESOLUTION', reason: 'EVIDENCE_STALE' },
    ]);
    // the quantities of lines the owner resolved together are summed from the candidate's own amounts
    expect(
      verdictsOf(
        yield* verify(
          quantityCurrent({ outcome: permitted([{ normalizedQuantity: '5', occurrences: [first, second] }]) }),
          two,
        ),
      ),
    ).toEqual([
      { occurrenceId: first, outcome: 'CURRENT', owner: 'QUANTITY_RESOLUTION' },
      { occurrenceId: second, outcome: 'CURRENT', owner: 'QUANTITY_RESOLUTION' },
    ]);
    // an occurrence no permitted line names is unproven, and a line this candidate does not hold is stale
    expect(verdictsOf(yield* verify(quantityCurrent({ outcome: permitted([]) })))).toEqual([
      { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'QUANTITY_RESOLUTION', reason: 'EVIDENCE_INDETERMINATE' },
    ]);
    expect(
      verdictsOf(
        yield* verify(
          quantityCurrent({ outcome: permitted([{ normalizedQuantity: '2', occurrences: [first, third] }]) }),
        ),
      ),
    ).toEqual([
      { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'QUANTITY_RESOLUTION', reason: 'EVIDENCE_STALE' },
    ]);
    // the owner's refusal: typed for the lines it names, the rest of the candidate is left unproven
    const refusal = {
      _tag: 'REFUSED',
      actualQuantity: '2',
      limit: '5',
      occurrences: [first],
      reason: 'BELOW_MINIMUM',
    } as const satisfies Schema.Json;
    expect(verdictsOf(yield* verify(quantityCurrent({ outcome: refusal }), two))).toEqual([
      { occurrenceId: first, outcome: 'REJECTED', owner: 'QUANTITY_RESOLUTION', reason: 'QUANTITY_RULE_VIOLATED' },
      { occurrenceId: second, outcome: 'UNVERIFIABLE', owner: 'QUANTITY_RESOLUTION', reason: 'EVIDENCE_INDETERMINATE' },
    ]);
    expect(verdictsOf(yield* verify(quantityCurrent({ candidateDigest: 'e'.repeat(64) })))).toEqual([
      { occurrenceId: first, outcome: 'REJECTED', owner: 'QUANTITY_RESOLUTION', reason: 'CONTEXT_MISMATCH' },
    ]);
    expect(verdictsOf(yield* verifiersOf({}, { quantity: quantityRef }).quantity(one))).toEqual([
      { occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'QUANTITY_RESOLUTION', reason: 'OWNER_UNAVAILABLE' },
    ]);
    expect(yield* verifiersOf({}, {}).quantity(one)).toEqual({ status: 'UNAVAILABLE' });
  }).pipe(withStandInDatabaseClock),
);

const decodeCurrency = Schema.decodeUnknownSync(VerifyCurrencyEvidenceResponseSchema);
const czk = { _tag: 'PERMITTED', currencyCode: 'CZK' } as const satisfies Schema.Json;
const currencyCurrent = (outcome: Schema.Json) =>
  decodeCurrency({
    candidateDigest: digest,
    evidenceRef: `ccc:currency:${uuid(4)}`,
    issuedTo: { kind: 'RETAIL_PROFILE', principalId, profileRef: 'profile-1' },
    kind: 'CURRENCY',
    operation: 'PREPARE',
    outcome,
    status: 'CURRENT',
    validUntil: '2999-12-31T00:00:00.000Z',
  });
const heldTerm = {
  moduleId: 'payment.term-catalog',
  resourceId: 'cccccccc-cccc-4ccc-8ccc-000000000030',
  resourceType: 'payment.term-catalog.payment-term',
  tenantId,
} as const;
const decodePaymentTerms = Schema.decodeUnknownSync(VerifyPaymentTermsEvidenceResponseSchema);
const paymentTermsCurrent = (paymentTermRef: Schema.Json = heldTerm) =>
  decodePaymentTerms({
    candidateDigest: digest,
    evidenceRef: `ccc:payment-terms:${uuid(5)}`,
    issuedTo: { kind: 'RETAIL_PROFILE', principalId, profileRef: 'profile-1' },
    kind: 'PAYMENT_TERMS',
    operation: 'PREPARE',
    outcome: { _tag: 'PERMITTED', paymentTermRef },
    status: 'CURRENT',
    validUntil: '2999-12-31T00:00:00.000Z',
  });
const withTerm = { ...request([occurrenceOf(first, 1, '2')]), choices: { paymentTerm: heldTerm } };

it.effect('verifies the held currency and Payment Term as the owner resolved them, and nothing it did not state', () =>
  Effect.gen(function* heldChoiceEvidence() {
    const currencyRef = { evidenceRef: `ccc:currency:${uuid(4)}` };
    const termsRef = { evidenceRef: `ccc:payment-terms:${uuid(5)}` };
    const currency = (response: ReturnType<typeof currencyCurrent>) =>
      verifiersOf({ currency: () => ok(response) }, { currency: currencyRef }).currency();
    const terms = (response: ReturnType<typeof paymentTermsCurrent>) =>
      verifiersOf({ paymentTerms: () => ok(response) }, { paymentTerms: termsRef }).paymentTerms(withTerm);
    // No currency is assumed: the owner's resolution is stated with its verdict, and the evaluation compares it with the
    // currency Pricing priced the candidate in.
    expect(yield* currency(currencyCurrent(czk))).toEqual({
      currencyCode: 'CZK',
      status: 'ANSWERED',
      verdict: { outcome: 'CURRENT', owner: 'PURCHASE_CURRENCY' },
    });
    expect(yield* currency(currencyCurrent({ _tag: 'PERMITTED', currencyCode: 'EUR' }))).toEqual({
      currencyCode: 'EUR',
      status: 'ANSWERED',
      verdict: { outcome: 'CURRENT', owner: 'PURCHASE_CURRENCY' },
    });
    expect(yield* terms(paymentTermsCurrent())).toEqual({
      status: 'ANSWERED',
      verdict: { outcome: 'CURRENT', owner: 'PAYMENT_TERMS' },
    });
    // the owner resolved another term than the one the Cart holds
    expect(
      yield* terms(paymentTermsCurrent({ ...heldTerm, resourceId: 'cccccccc-cccc-4ccc-8ccc-000000000060' })),
    ).toEqual({
      status: 'ANSWERED',
      verdict: { outcome: 'REJECTED', owner: 'PAYMENT_TERMS', reason: 'MANDATORY_CHOICE_UNRESOLVED' },
    });
    // no reference, an outage, or a candidate that holds no Payment Term: never a positive
    expect(yield* verifiersOf({}, {}).currency()).toEqual({ status: 'UNAVAILABLE' });
    expect(yield* verifiersOf({}, { currency: currencyRef }).currency()).toEqual({ status: 'UNAVAILABLE' });
    expect(yield* verifiersOf({}, {}).paymentTerms(withTerm)).toEqual({ status: 'UNAVAILABLE' });
    expect(
      yield* verifiersOf({ paymentTerms: () => ok(paymentTermsCurrent()) }, { paymentTerms: termsRef }).paymentTerms(
        request([occurrenceOf(first, 1, '2')]),
      ),
    ).toEqual({ status: 'UNAVAILABLE' });
  }).pipe(withStandInDatabaseClock),
);

it('compares what an owner issued to with the holder of the claimed scope, Guest continuity included', () => {
  const guestEvidenceRef = 'ccc:guest-evidence:22222222-2222-4222-8222-222222222222';
  // A bare Principal is not the holder of a signed-in Cart: only with the purchasing subject proven by the same answer.
  expect(issuedToHolder({ kind: 'PRINCIPAL', principalId }, scope)).toBe(false);
  expect(issuedToHolder({ kind: 'PRINCIPAL', principalId }, scope, true)).toBe(true);
  expect(issuedToHolder({ kind: 'PRINCIPAL', principalId: otherPrincipalId }, scope, true)).toBe(false);
  expect(issuedToHolder({ kind: 'RETAIL_PROFILE', principalId, profileRef: 'profile-1' }, scope)).toBe(true);
  expect(issuedToHolder({ kind: 'RETAIL_PROFILE', principalId, profileRef: 'profile-2' }, scope)).toBe(false);
  expect(issuedToHolder({ counterpartyRef: 'profile-1', kind: 'COUNTERPARTY', principalId }, scope)).toBe(false);
  expect(issuedToHolder({ kind: 'PRINCIPAL', principalId: otherPrincipalId }, scope)).toBe(false);
  expect(issuedToHolder({ guestEvidenceRef, kind: 'GUEST' }, scope)).toBe(false);
  expect(issuedToHolder({ guestEvidenceRef, kind: 'GUEST' }, guestScope)).toBe(true);
  expect(issuedToHolder({ kind: 'PRINCIPAL', principalId }, guestScope)).toBe(false);
});

it('sums decimal demand exactly and matches an Assortment Selection only by its exact references', () => {
  expect(sumAmounts(['2', '3'])).toBe('5');
  expect(sumAmounts(['0.1', '0.2'])).toBe('0.3');
  expect(sumAmounts(['1.50', '2.5'])).toBe('4.00');
  expect(sumAmounts(['0.001'])).toBe('0.001');
  const stated = Schema.decodeUnknownSync(VerifyPurchaseEvidenceResponseSchema)({
    candidateDigest: digest,
    decidedAt: '2026-12-22T10:00:00.000Z',
    evidenceRef: `assortment:purchase:${uuid(1)}`,
    issuedTo: { kind: 'PRINCIPAL', principalId },
    outcome: 'ELIGIBLE',
    purpose: 'PURCHASE',
    selection: selectionJson(1),
    sourceRevisionRefs: ['rule:1'],
    status: 'CURRENT',
    subject: { kind: 'RETAIL_PROFILE', profileRef: 'profile-1' },
    validUntil: '2999-12-31T00:00:00.000Z',
  });
  if (stated.status !== 'CURRENT') {
    return;
  }
  expect(assortmentSelectionIs(stated.selection, selectionOf(1))).toBe(true);
  expect(assortmentSelectionIs(stated.selection, selectionOf(2))).toBe(false);
});

it('reads no stock statement into an Availability outcome that is none (#1954)', () => {
  expect(availabilityDecisionOf('AVAILABLE')).toBe('POSITIVE');
  expect(availabilityDecisionOf('UNAVAILABLE')).toBe('NEGATIVE');
  // An indeterminate owner answer is no refusal of the purchase and no pass: it is unverifiable, never NOT_AVAILABLE.
  expect(availabilityDecisionOf('INDETERMINATE')).toBe('INDETERMINATE');
  expect(availabilityDecisionOf('NOT_OFFERED')).toBe('INDETERMINATE');
});

it.effect.each([1, 20])('asks the database for the time once to verify a whole candidate of %i lines', (lines) =>
  Effect.gen(function* oneClockQuestion() {
    const databaseNow = DateTime.makeUnsafe('2026-12-31T10:00:00.000Z');
    let statements = 0;
    const connection = testSqlConnection(() =>
      Effect.sync(() => {
        statements += 1;
        return [{ operation_at: DateTime.toDateUtc(databaseNow) }];
      }),
    );
    const client = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* testCoreDatabase.pipe(Effect.provideContext(client));
    const numbers = Array.from({ length: lines }, (_, index) => index + 1);
    const candidate = request(numbers.map((line) => occurrenceOf(uuid(1000 + line), line, '2')));
    const refs = numbers.map((line) => ({ evidenceRef: `assortment:purchase:${uuid(line)}` }));
    const verifiers = verifiersOf(
      {
        assortment: ({ evidenceRef }) =>
          ok(
            assortmentCurrent({
              evidenceRef,
              selection: selectionJson(refs.findIndex((held) => held.evidenceRef === evidenceRef) + 1),
            }),
          ),
      },
      {
        assortment: refs,
        availability: numbers.map((line) => ({ evidenceRef: `availability:cart:${uuid(line)}` })),
        currency: { evidenceRef: `ccc:currency:${uuid(4)}` },
        paymentTerms: { evidenceRef: `ccc:payment-terms:${uuid(5)}` },
        quantity: { evidenceRef: `ccc:quantity:${uuid(3)}` },
      },
    );
    const answer = yield* Effect.gen(function* verifyWhole() {
      const assortment = yield* verifiers.assortment(candidate);
      yield* verifiers.availability(candidate);
      yield* verifiers.quantity(candidate);
      yield* verifiers.currency();
      yield* verifiers.paymentTerms(candidate);
      // What the Cart then writes takes its time from the same instant.
      yield* trustedNowAtEarliest;
      return assortment;
    }).pipe(withTrustedClock(database));
    expect(verdictsOf(answer)).toEqual(
      numbers.map((line) => ({ occurrenceId: uuid(1000 + line), outcome: 'CURRENT', owner: 'ASSORTMENT' })),
    );
    expect(statements).toBe(1);
  }),
);
