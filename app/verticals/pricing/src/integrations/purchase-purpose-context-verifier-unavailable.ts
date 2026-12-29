import { Data } from 'effect';

/** The owner could not be asked or its answer is not the one asked for. Never a refusal of the context. */
export class PurchasePurposeContextVerifierUnavailable extends Data.TaggedError(
  'PurchasePurposeContextVerifierUnavailable',
)<{
  readonly cause?: unknown;
  readonly reason: 'OWNER_UNAVAILABLE' | 'ANSWER_UNVERIFIABLE';
}> {}
