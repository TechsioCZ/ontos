import { Data } from 'effect';

/** Pricing could not be asked or its answer is not the one asked for. Never a statement about the terms. */
export class PricingTermsVerifierUnavailable extends Data.TaggedError('PricingTermsVerifierUnavailable')<{
  readonly cause?: unknown;
  readonly reason: 'OWNER_UNAVAILABLE' | 'ANSWER_UNVERIFIABLE';
}> {}
