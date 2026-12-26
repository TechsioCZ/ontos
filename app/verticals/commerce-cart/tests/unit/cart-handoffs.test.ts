import {
  CartHandoffConfirmedTermsSchema,
  CartHandoffSourceSchema,
  CartHandoffSubmissionSchema,
  buildCartHandoffSource,
  buildDirectPathCandidateOutput,
  decideCheckoutEntry,
  decideOrderCommitmentContext,
  matchRecoveryRevision,
  submissionMatches,
} from '@app/commerce-cart-contracts/domain/cart-handoff';
import type { CartHandoffSubmission } from '@app/commerce-cart-contracts/domain/cart-handoff';
import { CheckoutTermsSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutTerms } from '@app/commerce-cart-contracts/domain/checkout';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { draftOf, occ1, occ2 } from '../support/cart-draft-fixture.ts';

const source = (cart: ReturnType<typeof draftOf>, purpose: 'CHECKOUT_ENTRY' | 'DELIVERY_OFFER' = 'DELIVERY_OFFER') => {
  const built = buildCartHandoffSource({ cart, purpose });
  if (built.kind !== 'SOURCE') {
    throw new Error(`no source: ${built.refusal}`);
  }
  return built.source;
};

describe('Delivery Offer input and handoff source (#1992)', () => {
  it('hands over every occurrence independently, with both quantities and the exact revision', () => {
    const cart = draftOf(
      [
        { amount: '1.5', preparedTo: '2', selectionId: occ1 },
        { amount: '1.5', preparedTo: '2', selectionId: occ2 },
      ],
      { revision: 4 },
    );
    const handoff = source(cart);
    expect(Schema.is(CartHandoffSourceSchema)(handoff)).toBe(true);
    expect(handoff.revision).toBe(4);
    expect(handoff.cartRef).toEqual(cart.cartRef);
    // two value-identical occurrences stay two, with their own identity; decimal precision is exact
    expect(handoff.occurrences.map(({ occurrenceId }) => occurrenceId)).toEqual([occ1, occ2]);
    expect(handoff.occurrences.map(({ requested }) => requested.amount)).toEqual(['1.5', '1.5']);
    expect(handoff.occurrences.map(({ resulting }) => resulting.amount)).toEqual(['2', '2']);
    expect(handoff.occurrences[0]?.selection).toEqual(cart.entries[0]?.selection);
  });

  it('keeps the requested quantity as the resulting one when Catalog changed nothing', () => {
    expect(source(draftOf([{ amount: '3', selectionId: occ1 }])).occurrences[0]?.resulting.amount).toBe('3');
  });

  it('creates no approval, commitment, reservation or time, and states shipping as not determined', () => {
    const handoff = source(draftOf([{ amount: '1', selectionId: occ1 }]));
    expect(handoff.creates).toEqual({
      approval: 'NONE',
      commitment: 'NONE',
      orderCommitmentTime: 'NONE',
      reservation: 'NONE',
    });
    expect(handoff.shipping).toBe('NOT_DETERMINED');
    expect(handoff.preferences).toEqual([]);
    expect(handoff).not.toHaveProperty('goodsPricing');
    expect(JSON.stringify(handoff)).not.toMatch(/price|discount|tax|reserv(?!ation)/iu);
  });

  it('passes only the preferences really given and the verified goods price mode by reference', () => {
    const built = buildCartHandoffSource({
      cart: draftOf([{ amount: '1', selectionId: occ1 }]),
      goodsPricing: { currencyCode: 'CZK', termsRef: 'terms-1' },
      preferences: [{ kind: 'PICKUP_POINT', origin: 'EXPLICIT', ref: 'pp-1' }],
      purpose: 'DELIVERY_OFFER',
    });
    expect(built.kind === 'SOURCE' && built.source.goodsPricing).toEqual({ currencyCode: 'CZK', termsRef: 'terms-1' });
    expect(built.kind === 'SOURCE' && built.source.preferences).toEqual([
      { kind: 'PICKUP_POINT', origin: 'EXPLICIT', ref: 'pp-1' },
    ]);
  });

  it('refuses to hand over a CLOSED or an empty Cart', () => {
    expect(
      buildCartHandoffSource({
        cart: draftOf([{ amount: '1', selectionId: occ1 }], { status: 'CLOSED' }),
        purpose: 'DELIVERY_OFFER',
      }),
    ).toEqual({ kind: 'REFUSED', refusal: 'CART_CLOSED' });
    expect(buildCartHandoffSource({ cart: draftOf([]), purpose: 'DELIVERY_OFFER' })).toEqual({
      kind: 'REFUSED',
      refusal: 'EMPTY_CART',
    });
  });
});

const ready = { blockers: [], revision: 3, state: 'READY' } as const;
const entry = (overrides: Partial<Parameters<typeof decideCheckoutEntry>[0]> = {}) =>
  decideCheckoutEntry({
    authority: 'CURRENT',
    cart: { revision: 3, status: 'OPEN' },
    presentedRevision: 3,
    readiness: ready,
    ...overrides,
  });

describe('Checkout entry (#1995)', () => {
  it('lets a READY, authorized, exact revision in and leaves the Cart OPEN', () => {
    expect(entry()).toEqual({ kind: 'ENTER', stays: 'OPEN' });
  });

  it('never sends a revision that moved since it was shown, nor replaces it silently', () => {
    expect(entry({ cart: { revision: 4, status: 'OPEN' }, readiness: { ...ready, revision: 4 } })).toEqual({
      currentRevision: 4,
      kind: 'REVISION_CHANGED',
    });
    expect(entry({ readiness: { ...ready, revision: 2 } })).toEqual({ currentRevision: 3, kind: 'REVISION_CHANGED' });
  });

  it('stops on a lost authority, a closed or missing Cart, and keeps unavailable apart from denied', () => {
    expect(entry({ authority: 'DENIED' })).toEqual({ kind: 'REFUSED', reason: 'AUTHORITY_DENIED' });
    expect(entry({ authority: 'UNAVAILABLE' })).toEqual({ kind: 'REFUSED', reason: 'AUTHORITY_UNAVAILABLE' });
    expect(entry({ cart: { revision: 3, status: 'CLOSED' } })).toEqual({ kind: 'REFUSED', reason: 'CART_CLOSED' });
    expect(entry({ cart: null })).toEqual({ kind: 'REFUSED', reason: 'NO_OPEN_CART' });
  });

  it('blocks on a changed price or a missing owner proof even when the revision is unchanged', () => {
    const blocker = {
      code: 'PRICE_RECONFIRMATION',
      outcome: 'REJECTED',
      owner: 'PRICING',
      reason: 'PRICE_RECONFIRMATION_REQUIRED',
    } as const;
    expect(entry({ readiness: { blockers: [blocker], revision: 3, state: 'NOT_READY' } })).toEqual({
      blockers: [blocker],
      kind: 'BLOCKED',
    });
    const unknown = {
      code: 'PRICING',
      outcome: 'UNVERIFIABLE',
      owner: 'PRICING',
      reason: 'OWNER_UNAVAILABLE',
    } as const;
    expect(entry({ readiness: { blockers: [unknown], revision: 3, state: 'UNVERIFIABLE' } })).toEqual({
      blockers: [unknown],
      kind: 'UNVERIFIABLE',
    });
  });
});

describe('Order commitment context (#1996)', () => {
  const handoff = source(draftOf([{ amount: '2', selectionId: occ1 }]), 'CHECKOUT_ENTRY');
  it('fails closed without the #1935 producer evidence and invents none', () => {
    expect(
      decideOrderCommitmentContext({ evidence: { status: 'UNAVAILABLE' }, source: handoff, submissionRef: 'sub-1' }),
    ).toEqual({
      code: 'COMMITMENT_EVIDENCE_UNAVAILABLE',
      kind: 'UNAVAILABLE',
    });
  });
  it('carries the evidence and only the frozen commitment time that the candidate holds', () => {
    const context = decideOrderCommitmentContext({
      evidence: { evidenceRef: 'ev-1', status: 'ISSUED' },
      frozenCommitmentTime: '2026-12-21T10:00:00.000Z',
      source: handoff,
      submissionRef: 'sub-1',
    });
    expect(context).toMatchObject({
      evidenceRef: 'ev-1',
      kind: 'CONTEXT_READY',
      orderCommitmentTime: '2026-12-21T10:00:00.000Z',
      submissionRef: 'sub-1',
    });
    const withoutTime = decideOrderCommitmentContext({
      evidence: { evidenceRef: 'ev-1', status: 'ISSUED' },
      source: handoff,
      submissionRef: 'sub-1',
    });
    expect(withoutTime.kind === 'CONTEXT_READY' && withoutTime.orderCommitmentTime).toBeUndefined();
  });
});

describe('Direct-path candidate output and recovery after retention (#1993)', () => {
  const sourceCart = draftOf(
    [
      { amount: '1.5', selectionId: occ1 },
      { amount: '1.5', selectionId: occ2 },
    ],
    { revision: 2 },
  );
  const closing = { revision: 3, revisionId: '50000000-0000-4000-8000-000000000003' };

  it('keeps both occurrences and the exact decimal quantity, and separates source and closing revision', () => {
    const output = buildDirectPathCandidateOutput({ closing, source: sourceCart });
    expect(output?.occurrences.map(({ requested }) => requested.amount)).toEqual(['1.5', '1.5']);
    expect(output?.sourceRevision).toEqual({ revision: 2, revisionId: sourceCart.revisionRef.revisionId });
    expect(output?.closingRevision).toEqual(closing);
    expect(output).not.toHaveProperty('approval');
    expect(output).not.toHaveProperty('principal');
  });

  it('refuses a closing revision that does not directly follow the source or reuses its id, and a CLOSED source', () => {
    expect(
      buildDirectPathCandidateOutput({ closing: { ...closing, revision: 5 }, source: sourceCart }),
    ).toBeUndefined();
    expect(
      buildDirectPathCandidateOutput({
        closing: { revision: 3, revisionId: sourceCart.revisionRef.revisionId },
        source: sourceCart,
      }),
    ).toBeUndefined();
    expect(
      buildDirectPathCandidateOutput({
        closing,
        source: draftOf([{ amount: '1', selectionId: occ1 }], { status: 'CLOSED' }),
      }),
    ).toBeUndefined();
  });

  it('recovers by the source revision and refuses the closing revision or any other in its place', () => {
    const stored = { closingRevisionId: 'closing-id', sourceRevisionId: 'source-id' };
    expect(matchRecoveryRevision(stored, { revisionId: 'source-id' })).toBe('SOURCE');
    expect(matchRecoveryRevision(stored, { revisionId: 'closing-id' })).toBe('CLOSING_REVISION_SUBSTITUTED');
    expect(matchRecoveryRevision(stored, { revisionId: 'other' })).toBe('MISMATCH');
  });
});

describe('Frozen direct submission for E34 (#2152, #2155)', () => {
  const sourceCart = draftOf([{ amount: '1.5', selectionId: occ1 }], { revision: 2 });
  const closing = { revision: 3, revisionId: '50000000-0000-4000-8000-000000000003' };
  const terms: CheckoutTerms = {
    currencyCode: 'CZK',
    displayMode: 'GROSS',
    goods: '1210',
    lines: [{ amount: '1210', occurrenceId: occ1, quantity: '1.5', unitId: 'm' }],
    payable: '1309',
    shipping: '99',
  };
  const submission: CartHandoffSubmission = {
    choices: { deliveryOfferId: 'offer-1', paymentMethodId: 'card' },
    closingRevision: closing,
    evidence: ['checkout-choices.v1', 'delivery-offer:offer-1@3'],
    orderCommitmentTime: '2026-12-26T10:00:00.000Z',
    path: 'DIRECT',
    reviewId: '90000000-0000-4000-8000-000000000001',
    sourceRevision: { revision: 2, revisionId: sourceCart.revisionRef.revisionId },
    submissionId: '90000000-0000-4000-8000-000000000002',
    terms,
  };

  it('carries the confirmed Checkout terms unchanged and no personal data', () => {
    // the confirmed terms keep the Checkout shape exactly, so what the customer saw is what E34 compares
    const handedTerms: typeof CartHandoffConfirmedTermsSchema.Type = terms;
    expect(
      Schema.decodeUnknownSync(CartHandoffConfirmedTermsSchema)(Schema.encodeSync(CheckoutTermsSchema)(terms)),
    ).toEqual(handedTerms);
    expect(Schema.is(CartHandoffSubmissionSchema)(submission)).toBe(true);
    expect(Object.keys(CartHandoffSubmissionSchema.fields.choices.fields).toSorted()).toEqual([
      'deliveryOfferId',
      'paymentMethodId',
      'paymentTermId',
    ]);
    for (const personal of ['contact', 'destination', 'invoice']) {
      expect(CartHandoffSubmissionSchema.fields).not.toHaveProperty(personal);
      expect(CartHandoffSubmissionSchema.fields.choices.fields).not.toHaveProperty(personal);
    }
    expect(JSON.stringify(submission)).not.toMatch(/contact|email|phone|invoice|destination|recipient/iu);
  });

  it('adds the submission to the output only for its own source and closing revision', () => {
    expect(buildDirectPathCandidateOutput({ closing, source: sourceCart, submission })?.submission).toEqual(submission);
    expect(
      buildDirectPathCandidateOutput({
        closing: { ...closing, revisionId: '50000000-0000-4000-8000-000000000009' },
        source: sourceCart,
        submission,
      }),
    ).toBeUndefined();
    expect(
      buildDirectPathCandidateOutput({
        closing,
        source: sourceCart,
        submission: { ...submission, sourceRevision: { ...submission.sourceRevision, revision: 1 } },
      }),
    ).toBeUndefined();
    // the approved v1 path keeps its output without a submission
    expect(buildDirectPathCandidateOutput({ closing, source: sourceCart })).not.toHaveProperty('submission');
  });

  it('matches a submission only by its own revision and stored identity', () => {
    expect(submissionMatches(submission, { revision: 2, submissionRef: submission.reviewId })).toBe(true);
    expect(submissionMatches(submission, { revision: 2, submissionRef: submission.submissionId })).toBe(true);
    expect(submissionMatches(submission, { revision: 2, submissionRef: '90000000-0000-4000-8000-000000000003' })).toBe(
      false,
    );
    expect(submissionMatches(submission, { revision: 3, submissionRef: submission.reviewId })).toBe(false);
  });

  it('passes the stored T and the submission on with the producer evidence, and nothing without it', () => {
    const handoff = source(draftOf([{ amount: '1.5', selectionId: occ1 }], { revision: 2 }), 'CHECKOUT_ENTRY');
    const context = decideOrderCommitmentContext({
      evidence: { evidenceRef: 'ev-1', status: 'ISSUED' },
      source: handoff,
      submission,
      submissionRef: submission.reviewId,
    });
    expect(context).toMatchObject({
      kind: 'CONTEXT_READY',
      orderCommitmentTime: submission.orderCommitmentTime,
      submission,
      submissionRef: submission.reviewId,
    });
    expect(
      decideOrderCommitmentContext({
        evidence: { status: 'UNAVAILABLE' },
        source: handoff,
        submission,
        submissionRef: submission.reviewId,
      }),
    ).toEqual({ code: 'COMMITMENT_EVIDENCE_UNAVAILABLE', kind: 'UNAVAILABLE' });
  });
});
