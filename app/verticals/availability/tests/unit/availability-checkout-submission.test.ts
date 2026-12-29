import {
  AvailabilityCartEvidenceVerifyResponseSchema,
  AvailabilityConsumerRequestSchema,
  AvailabilityPurchaseContextSchema,
  asksAboutPurchaseCandidate,
} from '@app/availability-contracts/current-availability-values';
import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { prepareCartAvailability } from '../../src/services/availability-cart-preparation.service.ts';
import type { CartPreparationPorts } from '../../src/services/availability-cart-preparation.service.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';
import { cartInputOf, preparationRequest, purchaseContext, scope } from '../support/availability-cart-preparation.ts';

/*
 * E33 #2148: a checkout submission is decided for one exact purchase candidate only when it names the candidate's
 * purchase-purpose context, its independent occurrences and the Assortment PURCHASE evidence, exactly as a Cart
 * preparation does; it is never asked on a customer's own session, and the evidence it is verified with states its use.
 */
const asked = Schema.decodeUnknownSync(AvailabilityPurchaseContextSchema)(purchaseContext);
const input = cartInputOf(makeCurrentnessInput(['5'], '5'), 'CHECKOUT_SUBMISSION');
const candidate = Schema.encodeSync(AvailabilityConsumerRequestSchema)(
  preparationRequest(input, ['3', '2'], asked, 'CHECKOUT_SUBMISSION'),
);
const decode = Schema.decodeUnknownResult(AvailabilityConsumerRequestSchema);

it('accepts a checkout submission that names its whole candidate, or none of it', () => {
  const named = decode(candidate);
  expect(Result.isSuccess(named)).toBe(true);
  if (Result.isSuccess(named)) {
    expect(asksAboutPurchaseCandidate(named.success)).toBe(true);
  }
  const { assortmentEvidenceRef: _ref, demand: _demand, purchaseContext: _context, ...bare } = candidate;
  const plain = decode(bare);
  expect(Result.isSuccess(plain)).toBe(true);
  if (Result.isSuccess(plain)) {
    expect(asksAboutPurchaseCandidate(plain.success)).toBe(false);
  }
});

it('refuses a checkout submission that names only part of its candidate', () => {
  const { assortmentEvidenceRef: _ref, ...withoutAssortment } = candidate;
  const { purchaseContext: _context, ...withoutContext } = candidate;
  const { demand: _demand, ...withoutDemand } = candidate;
  for (const partial of [withoutAssortment, withoutContext, withoutDemand]) {
    expect(Result.isFailure(decode(partial))).toBe(true);
  }
});

it('refuses a checkout submission whose quantity is not the exact sum of its occurrences', () => {
  expect(Result.isFailure(decode({ ...candidate, quantity: { ...candidate.quantity, amount: '6' } }))).toBe(true);
});

it('keeps the candidate fields away from an informational request and an order commitment', () => {
  for (const requestedUse of ['INFORMATIONAL', 'ORDER_COMMITMENT'] as const) {
    expect(Result.isFailure(decode({ ...candidate, requestedUse }))).toBe(true);
    expect(asksAboutPurchaseCandidate({ purchaseContext: asked, requestedUse })).toBe(false);
  }
});

it('states the use of verified evidence, and an answer that states none is no submission evidence', () => {
  const current = {
    candidateDigest: asked.claim.candidateDigest,
    evidenceRef: 'availability:cart:10000000-0000-4000-8000-000000000001',
    issuedTo: { guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111', kind: 'GUEST' },
    operation: 'READ',
    outcome: 'AVAILABLE',
    quantity: candidate.quantity,
    selection: candidate.selection,
    status: 'CURRENT',
    validUntil: '2099-01-01T00:00:00.000Z',
  } as const;
  const decodeAnswer = Schema.decodeUnknownSync(AvailabilityCartEvidenceVerifyResponseSchema);
  expect(decodeAnswer({ ...current, requestedUse: 'CHECKOUT_SUBMISSION' })).toMatchObject({
    requestedUse: 'CHECKOUT_SUBMISSION',
  });
  expect(decodeAnswer(current)).not.toHaveProperty('requestedUse');
  expect(() => decodeAnswer({ ...current, requestedUse: 'INFORMATIONAL' })).toThrow();
});

it.effect('refuses a checkout candidate asked on a customer session before any owner is asked', () =>
  Effect.gen(function* sessionRefused() {
    const ports: CartPreparationPorts = {
      decide: () => Effect.die('nothing is decided on a customer session'),
      inTransaction: () => Effect.die('nothing is stored on a customer session'),
      scope,
      verifyContext: () => Effect.succeed(Option.none()),
    };
    const refused = yield* prepareCartAvailability(
      preparationRequest(input, ['3', '2'], asked, 'CHECKOUT_SUBMISSION'),
      ports,
    ).pipe(Effect.flip);
    expect(refused.code).toBe('read_permission_denied');
  }),
);
