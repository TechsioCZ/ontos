import { CheckoutTermsSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutReview, CheckoutTerms } from '@app/commerce-cart-contracts/domain/checkout';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { checkoutAllowed, coversSubmission } from '../../src/services/checkout-authority.ts';
import { evaluateReview } from '../../src/services/checkout-review.ts';

const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';
const third = '00000000-0000-4000-8000-000000000003';
const terms = Schema.decodeUnknownSync(CheckoutTermsSchema)({
  currencyCode: 'CZK',
  displayMode: 'GROSS',
  goods: '1210.00',
  lines: [{ amount: '1000.00', occurrenceId: first, quantity: '1', unitId: second }],
  payable: '1309.00',
  shipping: '99.00',
});
const current = (prices: CheckoutTerms) => ({
  evidence: ['pricing-revision', 'delivery-revision'],
  pricingChanged: false,
  review: {
    choices: { deliveryOfferId: 'delivery', paymentMethodId: 'card' },
    deliveryOffers: [{ amount: prices.shipping, currencyCode: prices.currencyCode, id: 'delivery', label: 'Home' }],
    paymentMethods: [{ id: 'card', label: 'Card' }],
    problems: [],
    terms: prices,
  },
});
const stored = (review: CheckoutReview) => ({ evidence: current(terms).evidence, review, submitted: false });
const original = stored(evaluateReview(undefined, current(terms), { kind: 'READ' }, first).review);
const submit = { kind: 'SUBMIT', reviewId: first } as const;

it('freezes only the exact review the customer explicitly submits', () => {
  expect(evaluateReview(original, current(terms), submit, second).kind).toBe('FREEZE');
  expect(evaluateReview(original, current(terms), { ...submit, reviewId: second }, third).kind).not.toBe('FREEZE');
  expect(evaluateReview({ ...original, submitted: true }, current(terms), submit, third).kind).not.toBe('FREEZE');
  expect(evaluateReview(original, current(terms), { kind: 'READ' }, second).kind).toBe('UNCHANGED');
});

it('requires a separate price consent and a new submit for a cent either way and for offsetting changes', () => {
  for (const changes of [
    { payable: '1309.01', shipping: '99.01' },
    { payable: '1308.99', shipping: '98.99' },
    { goods: '1160.00', payable: '1309.00', shipping: '149.00' },
  ]) {
    const assessed = current({ ...terms, ...changes });
    const updated = evaluateReview(original, assessed, submit, second);
    expect(updated.kind).toBe('UPDATED');
    expect(updated.review).toMatchObject({
      canSubmit: false,
      previousTerms: terms,
      priceConsentRequired: true,
      reviewId: second,
    });
    const pending = stored(updated.review);
    const retry = evaluateReview(pending, assessed, { kind: 'SUBMIT', reviewId: second }, third);
    expect(retry.kind).toBe('UNCHANGED');
    expect(retry.review.priceConsentRequired).toBe(true);
    const consent = evaluateReview(pending, assessed, { kind: 'CONFIRM_PRICE', reviewId: second }, third);
    expect(consent.kind).toBe('CONFIRMED');
    expect(consent.review).toMatchObject({ canSubmit: true, priceConsentRequired: false, reviewId: third });
    const confirmed = stored(consent.review);
    expect(evaluateReview(confirmed, assessed, { kind: 'SUBMIT', reviewId: third }, first).kind).toBe('FREEZE');
  }
});

it('cannot confirm another change with a stale dialog or erase a pending change by clearing delivery', () => {
  const changed = current({ ...terms, payable: '1318', shipping: '108' });
  const pending = stored(evaluateReview(original, changed, submit, second).review);
  const again = current({ ...terms, payable: '1321', shipping: '111' });
  const replaced = evaluateReview(pending, again, { kind: 'CONFIRM_PRICE', reviewId: second }, third);
  expect(replaced.kind).toBe('UPDATED');
  expect(replaced.review.previousTerms).toEqual(changed.review.terms);
  expect(replaced.review.canSubmit).toBe(false);
  const incomplete = evaluateReview(
    pending,
    {
      evidence: [],
      pricingChanged: false,
      review: {
        choices: {},
        deliveryOffers: [],
        paymentMethods: [],
        problems: [{ field: 'delivery', reason: 'REQUIRED' }],
      },
    },
    { choices: {}, kind: 'REVIEW' },
    third,
  );
  const restored = evaluateReview(stored(incomplete.review), changed, { kind: 'READ' }, first);
  expect(restored.review).toMatchObject({ canSubmit: false, previousTerms: terms, priceConsentRequired: true });
});

it('keeps an outage distinct from a price change and invalidates a changed service with the same total', () => {
  const value = current(terms);
  const outage = evaluateReview(
    original,
    { ...value, review: { ...value.review, problems: [{ field: 'payment', reason: 'UNAVAILABLE' }] } },
    submit,
    second,
  );
  expect(outage.review).toMatchObject({ canSubmit: false, priceConsentRequired: false });
  const moved = evaluateReview(
    original,
    { ...value, evidence: ['pricing-revision', 'different-offer'] },
    submit,
    second,
  );
  expect(moved.kind).toBe('UPDATED');
  expect(moved.review.reviewId).toBe(second);
});

it('requires the current submission grant for submission and recovery, even with content disclosure', () => {
  const proof = { catalog: [], disclosure: 'CONTENT' } as const;
  for (const kind of ['SUBMIT', 'RECOVER'] as const) {
    expect(checkoutAllowed(kind, proof)).toBe(false);
    expect(checkoutAllowed(kind, { ...proof, checkoutAuthority: 'PREPARE' })).toBe(false);
    expect(checkoutAllowed(kind, { ...proof, checkoutAuthority: 'SUBMIT' })).toBe(true);
    expect(checkoutAllowed(kind, { ...proof, checkoutAuthority: 'SUBMIT', disclosure: 'ACKNOWLEDGEMENT_ONLY' })).toBe(
      false,
    );
  }
});

it('retains the amount shown when owner price components change under the same payable', () => {
  const reassessed = { ...current(terms), evidence: ['changed-components', 'delivery-revision'] };
  const changed = evaluateReview(original, reassessed, submit, second);
  expect(changed.review).toMatchObject({
    canSubmit: false,
    previousTerms: terms,
    priceConsentRequired: true,
    terms,
  });
  const held = { ...stored(changed.review), evidence: reassessed.evidence };
  expect(evaluateReview(held, reassessed, { kind: 'CONFIRM_PRICE', reviewId: second }, third).kind).toBe('CONFIRMED');
});

it('keeps saved contact and address data behind preparation rights, including a refresh', () => {
  const answer = { catalog: [], checkoutAuthority: 'READ', disclosure: 'CONTENT' } as const;
  for (const kind of ['READ', 'REVIEW', 'CONFIRM_PRICE'] as const) {
    expect(checkoutAllowed(kind, answer)).toBe(false);
    expect(checkoutAllowed(kind, { ...answer, checkoutAuthority: 'PREPARE' })).toBe(true);
  }
});

it('requires fresh purchase eligibility and submission availability for every independent occurrence', () => {
  const lines = [{ occurrenceId: first }, { occurrenceId: second }];
  const verdicts = (owner: 'ASSORTMENT' | 'AVAILABILITY') =>
    lines.map(({ occurrenceId }) => ({ occurrenceId, outcome: 'CURRENT', owner }) as const);
  const assortment = { status: 'ANSWERED', verdicts: verdicts('ASSORTMENT') } as const;
  const availability = { status: 'ANSWERED', verdicts: verdicts('AVAILABILITY') } as const;
  const receipt = {
    assortment,
    availability: { ...availability, checkoutSubmission: true },
    catalog: [],
    disclosure: 'CONTENT',
  } as const;
  expect(coversSubmission(receipt, lines)).toBe(true);
  expect(coversSubmission({ ...receipt, availability }, lines)).toBe(false);
  expect(coversSubmission({ ...receipt, assortment: { status: 'UNAVAILABLE' } }, lines)).toBe(false);
  expect(coversSubmission(receipt, [{ occurrenceId: first }, { occurrenceId: third }])).toBe(false);
  expect(coversSubmission(receipt, [{ occurrenceId: first }, { occurrenceId: first }])).toBe(false);
});
