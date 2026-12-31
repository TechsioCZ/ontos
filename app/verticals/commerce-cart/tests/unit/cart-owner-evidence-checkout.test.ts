import { VerifyPurchaseEvidenceResponseSchema } from '@app/assortment-contracts/verify-purchase-evidence';
import { VerifyCartAvailabilityEvidenceResponseSchema } from '@app/availability-contracts/verify-cart-availability-evidence';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { evidenceVerifiers } from '../../src/services/cart-owner-evidence-verifiers.ts';
import type { CandidateOwnerCalls } from '../../src/services/cart-candidate-verification.service.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';
import { contextRef, selectionOf, tenantId, unitRef } from '../support/cart-owner-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E33 #2148: the Cart marks the Availability answer of a candidate as a checkout submission's only when every occurrence
 * is positive on evidence Availability verified now for exactly `CHECKOUT_SUBMISSION`, bound to this candidate, operation,
 * holder and summed demand. A Cart preparation's evidence, a shortage, an outage or a partial answer carries no mark, and
 * the Assortment answer never carries one.
 */
const digest = 'd'.repeat(64);
const principalId = '20000000-0000-4000-8000-0000000000a1';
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
const [first, second, third] = [
  '99999999-9999-4999-8999-000000000001',
  '99999999-9999-4999-8999-000000000002',
  '99999999-9999-4999-8999-000000000003',
];
const occurrenceOf = (id: string, variant: number, amount: string) => ({
  material: true,
  occurrenceId: id,
  requested: { amount, unitRef },
  resulting: { amount, unitRef },
  selection: selectionOf(variant),
});
const request = (occurrences: CandidateRequest['occurrences']): CandidateRequest => ({
  candidateMaterial: '{}',
  contextRef,
  occurrences,
  scope,
});
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

const decodeAvailability = Schema.decodeUnknownSync(VerifyCartAvailabilityEvidenceResponseSchema);
const availabilityJson = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  candidateDigest: digest,
  evidenceRef: `availability:cart:${uuid(2)}`,
  issuedTo: { kind: 'RETAIL_PROFILE', principalId, profileRef: 'profile-1' },
  operation: 'READ',
  outcome: 'AVAILABLE',
  quantity: { amount: '5', unitRef },
  requestedUse: 'CHECKOUT_SUBMISSION',
  selection: selectionOf(1),
  status: 'CURRENT',
  validUntil: '2999-12-31T00:00:00.000Z',
  ...overrides,
});
const availabilityCurrent = (overrides: Readonly<Record<string, Schema.Json>> = {}) =>
  decodeAvailability(availabilityJson(overrides));
const { requestedUse: _use, ...statesNoUse } = availabilityJson();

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
/** Every validity end the verifier narrowed the receipt to; the receipt never outlives the evidence. */
const narrowed: number[] = [];
const verifiersOf = (
  calls: Partial<CandidateOwnerCalls>,
  evidence: Parameters<typeof evidenceVerifiers>[1]['evidence'],
) =>
  evidenceVerifiers(
    callsOf(calls),
    { candidateDigest: digest, contextRef, evidence, operation: 'READ', scope },
    (moment) => {
      narrowed.push(moment);
    },
  );
const availabilityRef = (n: number) => ({ evidenceRef: `availability:cart:${uuid(n)}` });

/** Two independent occurrences of one Selection, 3 + 2: the summed demand Availability decided on is 5. */
const summed = request([occurrenceOf(first, 1, '3'), occurrenceOf(second, 1, '2')]);

const availabilityOf = (
  responses: readonly ReturnType<typeof availabilityCurrent>[],
  candidate: CandidateRequest = summed,
) => {
  let asked = 0;
  return verifiersOf(
    {
      availability: () => {
        const response = responses[Math.min(asked, responses.length - 1)];
        asked += 1;
        return response === undefined ? unavailable() : ok(response);
      },
    },
    { availability: responses.map((_, index) => availabilityRef(index + 2)) },
  ).availability(candidate);
};

it.effect('marks the answer when every occurrence is AVAILABLE for exactly the checkout submission', () =>
  Effect.gen(function* marked() {
    narrowed.length = 0;
    expect(yield* availabilityOf([availabilityCurrent()])).toEqual({
      checkoutSubmission: true,
      status: 'ANSWERED',
      verdicts: [
        { occurrenceId: first, outcome: 'CURRENT', owner: 'AVAILABILITY' },
        { occurrenceId: second, outcome: 'CURRENT', owner: 'AVAILABILITY' },
      ],
    });
    // Two Selections, each with its own verified submission evidence.
    const two = request([occurrenceOf(first, 1, '5'), occurrenceOf(third, 2, '1')]);
    const answer = yield* availabilityOf(
      [availabilityCurrent(), availabilityCurrent({ quantity: { amount: '1', unitRef }, selection: selectionOf(2) })],
      two,
    );
    expect(answer).toMatchObject({ checkoutSubmission: true, status: 'ANSWERED' });
    // The receipt is narrowed to the end of every piece of evidence the mark rests on.
    expect(narrowed).toEqual([
      Date.parse('2999-12-31T00:00:00.000Z'),
      Date.parse('2999-12-31T00:00:00.000Z'),
      Date.parse('2999-12-31T00:00:00.000Z'),
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('never marks Cart preparation evidence or an answer that states no use', () =>
  Effect.gen(function* preparation() {
    for (const response of [
      availabilityCurrent({ requestedUse: 'CART_PREPARATION' }),
      decodeAvailability(statesNoUse),
    ]) {
      const answer = yield* availabilityOf([response]);
      expect(answer).toEqual({
        status: 'ANSWERED',
        verdicts: [
          { occurrenceId: first, outcome: 'CURRENT', owner: 'AVAILABILITY' },
          { occurrenceId: second, outcome: 'CURRENT', owner: 'AVAILABILITY' },
        ],
      });
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('never marks a shortage, another summed demand, another scope or operation, or stale evidence', () =>
  Effect.gen(function* refusals() {
    const otherwise = [
      // Two occurrences of 3 against 5: the owner states UNAVAILABLE for the whole 6, never a pass for either.
      availabilityCurrent({ outcome: 'UNAVAILABLE' }),
      // Evidence of another summed demand of the same Selection is evidence of another purchase.
      availabilityCurrent({ quantity: { amount: '6', unitRef } }),
      // Another holder, candidate or operation is a mismatch; ended evidence is stale.
      availabilityCurrent({ issuedTo: { kind: 'RETAIL_PROFILE', principalId, profileRef: 'profile-other' } }),
      availabilityCurrent({ candidateDigest: 'e'.repeat(64) }),
      availabilityCurrent({ operation: 'PREPARE' }),
      availabilityCurrent({ validUntil: '1960-01-01T00:00:00.000Z' }),
      decodeAvailability({ status: 'STALE' }),
      decodeAvailability({ reason: 'SUBJECT', status: 'MISMATCH' }),
    ];
    for (const response of otherwise) {
      const answer = yield* availabilityOf([response]);
      expect(answer).not.toHaveProperty('checkoutSubmission');
    }
  }),
);

it.effect('never marks an outage, a missing reference, or an answer that covers only part of the candidate', () =>
  Effect.gen(function* partial() {
    expect(yield* verifiersOf({}, {}).availability(summed)).toEqual({ status: 'UNAVAILABLE' });
    const down = yield* verifiersOf({}, { availability: [availabilityRef(2)] }).availability(summed);
    expect(down).not.toHaveProperty('checkoutSubmission');
    // The second Selection has no evidence of its own: the first one's does not cover it.
    const uncovered = yield* availabilityOf(
      [availabilityCurrent({ quantity: { amount: '5', unitRef } })],
      request([occurrenceOf(first, 1, '5'), occurrenceOf(third, 2, '1')]),
    );
    expect(uncovered).not.toHaveProperty('checkoutSubmission');
    // One reference for the submission and another one that is not: no mark, whatever the verdicts.
    const mixed = yield* availabilityOf(
      [
        availabilityCurrent(),
        availabilityCurrent({
          quantity: { amount: '1', unitRef },
          requestedUse: 'CART_PREPARATION',
          selection: selectionOf(2),
        }),
      ],
      request([occurrenceOf(first, 1, '5'), occurrenceOf(third, 2, '1')]),
    );
    expect(mixed).toMatchObject({ status: 'ANSWERED' });
    expect(mixed).not.toHaveProperty('checkoutSubmission');
  }).pipe(withStandInDatabaseClock),
);

it.effect('never marks the Assortment answer, whose PURCHASE decision is the same for every use', () =>
  Effect.gen(function* assortment() {
    const eligible = yield* Schema.decodeUnknownEffect(VerifyPurchaseEvidenceResponseSchema)({
      candidateDigest: digest,
      decidedAt: '2026-12-22T10:00:00.000Z',
      evidenceRef: `assortment:purchase:${uuid(1)}`,
      issuedTo: { kind: 'PRINCIPAL', principalId },
      outcome: 'ELIGIBLE',
      purpose: 'PURCHASE',
      selection: {
        configuration: { kind: 'NONE' },
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: '55555555-5555-4555-8555-555555555555',
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
        variantKind: 'ATOMIC',
        variantRef: {
          moduleId: 'commerce.catalog',
          resourceId: '66666666-6666-4666-8666-000000000001',
          resourceType: 'commerce.catalog.variant',
          tenantId,
        },
      },
      sourceRevisionRefs: ['rule:1'],
      status: 'CURRENT',
      subject: { kind: 'RETAIL_PROFILE', profileRef: 'profile-1' },
      validUntil: '2999-12-31T00:00:00.000Z',
    });
    const answer = yield* verifiersOf(
      { assortment: () => ok(eligible) },
      { assortment: [{ evidenceRef: `assortment:purchase:${uuid(1)}` }] },
    ).assortment(summed);
    expect(answer).toEqual({
      status: 'ANSWERED',
      verdicts: [
        { occurrenceId: first, outcome: 'CURRENT', owner: 'ASSORTMENT' },
        { occurrenceId: second, outcome: 'CURRENT', owner: 'ASSORTMENT' },
      ],
    });
  }).pipe(withStandInDatabaseClock),
);
