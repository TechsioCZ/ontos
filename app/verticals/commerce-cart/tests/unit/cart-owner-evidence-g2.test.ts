import { VerifyPurchaseEvidenceResponseSchema } from '@app/assortment-contracts/verify-purchase-evidence';
import { VerifyCartAvailabilityEvidenceResponseSchema } from '@app/availability-contracts/verify-cart-availability-evidence';
import { CartOwnerVerdictSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { evidenceVerifiers } from '../../src/services/cart-owner-evidence-verifiers.ts';
import type { CandidateOwnerCalls } from '../../src/services/cart-candidate-verification.service.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';
import { decideCartReadiness } from '../../src/services/cart-evaluation.ts';
import { contextRef, packagedSetSelection, selectionOf, tenantId, unitRef } from '../support/cart-owner-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
const occurrenceOf = (id: string, variant: number, amount: string) => ({
  material: true,
  occurrenceId: id,
  requested: { amount, unitRef },
  resulting: { amount, unitRef },
  selection: selectionOf(variant),
});
const [first, second] = ['99999999-9999-4999-8999-000000000001', '99999999-9999-4999-8999-000000000002'];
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

/*
 * E29 #1954 (Availability over the summed demand) and #1946 (a mixed basis is refused), at the Cart's own verification
 * of the evidence the owners issued. The 5 / 4 / +1 table itself is decided by Availability (its own suite); these tests
 * show what the Cart does with the evidence: it sums the demand of one exact Selection, pools nothing else, and takes
 * no owner answer that belongs to another candidate.
 */
const verifyAvailability = (response: ReturnType<typeof availabilityCurrent>, candidate: CandidateRequest) =>
  verifiersOf(
    { availability: () => ok(response) },
    { availability: [{ evidenceRef: `availability:cart:${uuid(2)}` }] },
  ).availability(candidate);
const packagedOccurrence = (id: string, amount: string) => ({
  ...occurrenceOf(id, 9, amount),
  selection: packagedSetSelection(1, 5),
});

it.effect('sums 3 + 3 of one Selection to the demand 6 that Availability judged, and no other amount (#1954)', () =>
  Effect.gen(function* summedDemand() {
    const candidate = request([occurrenceOf(first, 1, '3'), occurrenceOf(second, 1, '3')]);
    const current = [first, second].map((occurrenceId) => ({
      occurrenceId,
      outcome: 'CURRENT',
      owner: 'AVAILABILITY',
    }));
    expect(
      verdictsOf(yield* verifyAvailability(availabilityCurrent({ quantity: { amount: '6', unitRef } }), candidate)),
    ).toEqual(current);
    // The evidence for 5 pieces (what the stock would cover) is evidence about another purchase: nothing is proven.
    expect(
      verdictsOf(yield* verifyAvailability(availabilityCurrent({ quantity: { amount: '5', unitRef } }), candidate)),
    ).toEqual(
      [first, second].map((occurrenceId) => ({
        occurrenceId,
        outcome: 'UNVERIFIABLE',
        owner: 'AVAILABILITY',
        reason: 'EVIDENCE_STALE',
      })),
    );
    // A known shortage of the combined 6 refuses both occurrences with the Availability reason.
    expect(
      verdictsOf(
        yield* verifyAvailability(
          availabilityCurrent({ outcome: 'UNAVAILABLE', quantity: { amount: '6', unitRef } }),
          candidate,
        ),
      ),
    ).toEqual(
      [first, second].map((occurrenceId) => ({
        occurrenceId,
        outcome: 'REJECTED',
        owner: 'AVAILABILITY',
        reason: 'NOT_AVAILABLE',
      })),
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('does not pool a Package Option or a Set with the plain Selection of the same Variant (#1954)', () =>
  Effect.gen(function* notPooled() {
    const candidate = request([occurrenceOf(first, 9, '1'), packagedOccurrence(second, '3')]);
    // Evidence for the plain Selection and 1 piece: the packaged occurrence is another Selection and gets nothing.
    expect(
      verdictsOf(
        yield* verifyAvailability(
          availabilityCurrent({ quantity: { amount: '1', unitRef }, selection: selectionOf(9) }),
          candidate,
        ),
      ),
    ).toEqual([
      { occurrenceId: first, outcome: 'CURRENT', owner: 'AVAILABILITY' },
      { occurrenceId: second, outcome: 'UNVERIFIABLE', owner: 'AVAILABILITY', reason: 'EVIDENCE_MISSING' },
    ]);
    // Evidence for 4 on the plain Selection would only hold if the two were pooled: it is stale.
    expect(
      verdictsOf(
        yield* verifyAvailability(
          availabilityCurrent({ quantity: { amount: '4', unitRef }, selection: selectionOf(9) }),
          candidate,
        ),
      )?.[0],
    ).toEqual({
      occurrenceId: first,
      outcome: 'UNVERIFIABLE',
      owner: 'AVAILABILITY',
      reason: 'EVIDENCE_STALE',
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'refuses the owner whose evidence belongs to another candidate and keeps the others, so a mixed basis blocks (#1946)',
  () =>
    Effect.gen(function* mixedBasis() {
      const candidate = request([occurrenceOf(first, 1, '2')]);
      const verifiers = verifiersOf(
        {
          assortment: () => ok(assortmentCurrent()),
          availability: () =>
            ok(availabilityCurrent({ candidateDigest: 'e'.repeat(64), quantity: { amount: '2', unitRef } })),
        },
        {
          assortment: [assortmentRef],
          availability: [{ evidenceRef: `availability:cart:${uuid(2)}` }],
        },
      );
      const assortment = verdictsOf(yield* verifiers.assortment(candidate)) ?? [];
      const availability = verdictsOf(yield* verifiers.availability(candidate)) ?? [];
      expect(assortment).toEqual([{ occurrenceId: first, outcome: 'CURRENT', owner: 'ASSORTMENT' }]);
      expect(availability).toEqual([
        { occurrenceId: first, outcome: 'REJECTED', owner: 'AVAILABILITY', reason: 'CONTEXT_MISMATCH' },
      ]);
      const mixed = decideCartReadiness({
        authority: { outcome: 'CURRENT', owner: 'PURCHASING_CONTEXT' },
        occurrenceIds: [first],
        reconfirmation: { kind: 'NOT_REQUIRED' },
        revision: 2,
        status: 'OPEN',
        verdicts: yield* Schema.decodeUnknownEffect(Schema.Array(CartOwnerVerdictSchema))([
          ...assortment,
          ...availability,
        ]),
      });
      expect(mixed.state).toBe('NOT_READY');
      expect(mixed.blockers).toContainEqual({
        code: 'AVAILABILITY',
        occurrenceId: first,
        outcome: 'REJECTED',
        owner: 'AVAILABILITY',
        reason: 'CONTEXT_MISMATCH',
      });
    }).pipe(withStandInDatabaseClock),
);

it.effect('judges the five rows of the demand table through the summed demand the Cart builds (#1954)', () =>
  Effect.gen(function* tableRows() {
    // Row 1: 5 in stock, 4 held, +1 asked: the demand of the candidate is 5 and Availability answered AVAILABLE for 5.
    const plusOne = request([occurrenceOf(first, 1, '4'), occurrenceOf(second, 1, '1')]);
    expect(
      verdictsOf(yield* verifyAvailability(availabilityCurrent({ quantity: { amount: '5', unitRef } }), plusOne)),
    ).toEqual([first, second].map((occurrenceId) => ({ occurrenceId, outcome: 'CURRENT', owner: 'AVAILABILITY' })));
    // Row 2: 5 in stock, 4 held, +3 asked: the demand is 7, UNAVAILABLE, the add is refused; evidence for the held 4 alone
    // is evidence about another purchase and proves nothing about the 7.
    const plusThree = request([occurrenceOf(first, 1, '4'), occurrenceOf(second, 1, '3')]);
    expect(
      verdictsOf(
        yield* verifyAvailability(
          availabilityCurrent({ outcome: 'UNAVAILABLE', quantity: { amount: '7', unitRef } }),
          plusThree,
        ),
      )?.[1],
    ).toEqual({ occurrenceId: second, outcome: 'REJECTED', owner: 'AVAILABILITY', reason: 'NOT_AVAILABLE' });
    expect(
      verdictsOf(
        yield* verifyAvailability(availabilityCurrent({ quantity: { amount: '4', unitRef } }), plusThree),
      )?.[1],
    ).toEqual({
      occurrenceId: second,
      outcome: 'UNVERIFIABLE',
      owner: 'AVAILABILITY',
      reason: 'EVIDENCE_STALE',
    });
    // Row 3: 5 in stock, no Cart, +6 asked: UNAVAILABLE for 6.
    const six = request([occurrenceOf(first, 1, '6')]);
    expect(
      verdictsOf(
        yield* verifyAvailability(
          availabilityCurrent({ outcome: 'UNAVAILABLE', quantity: { amount: '6', unitRef } }),
          six,
        ),
      ),
    ).toEqual([{ occurrenceId: first, outcome: 'REJECTED', owner: 'AVAILABILITY', reason: 'NOT_AVAILABLE' }]);
    // Row 4: Availability cannot verify (its operation gives no answer): nothing is proven and no shortage is invented.
    expect(
      verdictsOf(
        yield* verifiersOf({}, { availability: [{ evidenceRef: `availability:cart:${uuid(2)}` }] }).availability(
          request([occurrenceOf(first, 1, '1')]),
        ),
      ),
    ).toEqual([{ occurrenceId: first, outcome: 'UNVERIFIABLE', owner: 'AVAILABILITY', reason: 'OWNER_UNAVAILABLE' }]);
    // Row 5: a held 4 against 2 in stock stays 4 and is a known shortage of the held occurrence, not a change of it.
    const held = request([occurrenceOf(first, 1, '4')]);
    expect(
      verdictsOf(
        yield* verifyAvailability(
          availabilityCurrent({ outcome: 'UNAVAILABLE', quantity: { amount: '4', unitRef } }),
          held,
        ),
      ),
    ).toEqual([{ occurrenceId: first, outcome: 'REJECTED', owner: 'AVAILABILITY', reason: 'NOT_AVAILABLE' }]);
    expect(held.occurrences[0]?.requested.amount).toBe('4');
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'takes no PURCHASE statement that is a visibility one, and none without the reference of an issued decision (#1952)',
  () =>
    Effect.gen(function* notVisibility() {
      // The wire shape of the evidence states the purpose PURCHASE and nothing else: a VISIBILITY outcome cannot be decoded.
      expect(() => assortmentCurrent({ purpose: 'VISIBILITY' })).toThrow();
      const one = request([occurrenceOf(first, 1, '2')]);
      // A cached ALLOW without the reference of a decision issued for this candidate proves nothing.
      expect(yield* verifiersOf({ assortment: () => ok(assortmentCurrent()) }, {}).assortment(one)).toEqual({
        status: 'UNAVAILABLE',
      });
    }),
);
