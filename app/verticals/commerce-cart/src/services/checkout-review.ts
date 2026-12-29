import { CheckoutReviewSchema, CheckoutTermsSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutIntent, CheckoutReview, CheckoutTerms } from '@app/commerce-cart-contracts/domain/checkout';
import { Schema } from 'effect';

interface StoredReview {
  readonly evidence: readonly string[];
  readonly review: CheckoutReview;
  readonly submitted: boolean;
}

interface CurrentReview {
  readonly evidence: readonly string[];
  readonly pricingChanged: boolean;
  readonly review: Pick<CheckoutReview, 'choices' | 'deliveryOffers' | 'paymentMethods' | 'problems' | 'terms'>;
}

const sameTerms = Schema.toEquivalence(CheckoutTermsSchema);
const sameReview = Schema.toEquivalence(CheckoutReviewSchema);
const sameReferences = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

// An incomplete recheck (including an outage or clearing a choice) must not erase the price
// the customer saw. A second change while the dialog is open needs its own confirmation.
const priceBaseline = (previous: CheckoutReview | undefined, terms: CheckoutTerms | undefined) => {
  if (previous?.terms === undefined) {
    return previous?.previousTerms;
  }
  if (terms === undefined && previous.priceConsentRequired) {
    return previous.previousTerms ?? previous.terms;
  }
  if (terms !== undefined && sameTerms(previous.terms, terms)) {
    return previous.priceConsentRequired ? previous.previousTerms : undefined;
  }
  return previous.terms;
};

const proposalFor = (saved: StoredReview | undefined, current: CurrentReview, nextId: string): CheckoutReview => {
  const prior = saved?.review;
  const { problems, terms } = current.review;
  const componentChange =
    prior?.terms !== undefined && terms !== undefined && saved?.evidence[0] !== current.evidence[0];
  const baseline = priceBaseline(prior, terms) ?? (componentChange ? prior.terms : undefined);
  const changed = terms !== undefined && baseline !== undefined && !sameTerms(baseline, terms);
  const consent = changed || componentChange || current.pricingChanged || prior?.priceConsentRequired === true;
  const proposed: CheckoutReview = {
    ...current.review,
    canSubmit: problems.length === 0 && terms !== undefined && !consent,
    kind: 'REVIEW',
    priceConsentRequired: consent,
    reviewId: prior?.reviewId ?? nextId,
  };
  return baseline === undefined ? proposed : { ...proposed, previousTerms: baseline };
};

export const evaluateReview = (
  saved: StoredReview | undefined,
  current: CurrentReview,
  intent: CheckoutIntent,
  nextId: string,
) => {
  const proposed = proposalFor(saved, current, nextId);
  const complete = proposed.problems.length === 0 && proposed.terms !== undefined;
  const identical =
    saved !== undefined && sameReview(saved.review, proposed) && sameReferences(saved.evidence, current.evidence);
  if (
    identical &&
    intent.kind === 'CONFIRM_PRICE' &&
    proposed.priceConsentRequired &&
    complete &&
    intent.reviewId === proposed.reviewId
  ) {
    const confirmed: CheckoutReview = {
      ...current.review,
      canSubmit: true,
      kind: 'REVIEW',
      priceConsentRequired: false,
      reviewId: nextId,
    };
    return { kind: 'CONFIRMED', review: confirmed } as const;
  }
  if (!identical) {
    return { kind: 'UPDATED', review: { ...proposed, reviewId: nextId } } as const;
  }
  if (!saved.submitted && intent.kind === 'SUBMIT' && intent.reviewId === proposed.reviewId && proposed.canSubmit) {
    return { kind: 'FREEZE', review: proposed } as const;
  }
  return { kind: 'UNCHANGED', review: proposed } as const;
};
