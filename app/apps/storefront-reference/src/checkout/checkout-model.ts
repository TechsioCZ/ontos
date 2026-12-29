import { StorefrontSelectorSchema } from '@app/commerce-storefront-api-contracts/retail-address';
import { Context, Effect, Match, Option, Schema } from 'effect';
import type { Effect as EffectType } from 'effect';

import type { CheckoutAccessDenied } from './checkout-access-denied-error.ts';
import type { CheckoutConflict } from './checkout-conflict-error.ts';
import type { CheckoutRejected } from './checkout-rejected-error.ts';
import type { CheckoutSelectionRequired } from './checkout-selection-required-error.ts';
import type { CheckoutUnavailable } from './checkout-unavailable-error.ts';
import type { CheckoutUncertain } from './checkout-uncertain-error.ts';
import type {
  ChoicesWireSchema,
  ProblemFieldSchema,
  ProblemReasonSchema,
  ReviewWire,
  TermsWireSchema,
} from './checkout-wire.ts';

/*
 * Checkout of the reference storefront as a customer meets it (E33 #2172). Nothing here reaches an owner: the screen is
 * built from what a typed `CheckoutPort` returns. Every customer intent is one request (ADR-0041): open the review,
 * change the choices, consent to a changed price, submit, read the outcome of a submission. Amounts, options, problems
 * and verdicts are the owners'; the screen computes no price, Tax or total and never submits on the customer's behalf.
 */

export type CheckoutChoices = typeof ChoicesWireSchema.Type;
export type CheckoutTerms = typeof TermsWireSchema.Type;
export type CheckoutReview = ReviewWire;
export type ProblemField = typeof ProblemFieldSchema.Type;
export type ProblemReason = typeof ProblemReasonSchema.Type;

export type CheckoutFailure =
  | CheckoutAccessDenied
  | CheckoutConflict
  | CheckoutRejected
  | CheckoutSelectionRequired
  | CheckoutUnavailable
  | CheckoutUncertain;

/** What opening Checkout answered. */
export type CheckoutOpenAnswer =
  | { readonly kind: 'EXPIRED' }
  | { readonly kind: 'NO_CART' }
  | { readonly kind: 'REVIEW'; readonly review: CheckoutReview };

/** The submission whose outcome is read again; what its submission answer stated. */
export const SubmissionRefSchema = Schema.Struct({
  cartId: StorefrontSelectorSchema,
  revision: Schema.String,
  submissionId: StorefrontSelectorSchema,
});

/** The Idempotency-Key of one decision, as the tab keeps it to repeat that decision. */
const OperationKeySchema = Schema.String.pipe(Schema.brand('CheckoutOperationKey'), Schema.decodeTo(Schema.String));
export type SubmissionRef = typeof SubmissionRefSchema.Type;

export const SubmissionOutcomeSchema = Schema.Union([
  Schema.Struct({ orderNumber: Schema.String, outcome: Schema.Literal('ACCEPTED') }),
  Schema.Struct({ outcome: Schema.Literals(['NOT_ACCEPTED', 'PROCESSING', 'SUBMITTED', 'UNKNOWN']) }),
]);
export type SubmissionOutcome = typeof SubmissionOutcomeSchema.Type;

export interface SubmissionAnswer {
  readonly outcome: SubmissionOutcome;
  readonly ref: SubmissionRef;
}

/** A submission answers its outcome, or the review to return to: then nothing was submitted. */
export type SubmitAnswer =
  | { readonly kind: 'REVIEW'; readonly review: CheckoutReview }
  | { readonly kind: 'SUBMISSION'; readonly submission: SubmissionAnswer };

/** One decision of the customer that changes something: the key is made once and sent again by every repeat of it. */
export interface Decided {
  readonly ifRevision: string;
  readonly operationKey: string;
}

export interface ChoicesChange extends Decided {
  readonly choices: CheckoutChoices;
}

/** The exact review the customer consents to or submits, at the revision it was shown at. */
export interface ReviewDecision extends Decided {
  /** The Cart the review is of: a submission sent again is judged against it even after it closed. */
  readonly cartId: string;
  readonly reviewId: string;
}

/**
 * Everything the Checkout screen asks of the application. One method is one intent and one public request (ADR-0041);
 * none of them is composed of two requests by the browser or the backend.
 */
export class CheckoutPort extends Context.Service<
  CheckoutPort,
  {
    readonly changeChoices: (change: ChoicesChange) => EffectType.Effect<CheckoutReview, CheckoutFailure>;
    readonly consentPrice: (decision: ReviewDecision) => EffectType.Effect<CheckoutReview, CheckoutFailure>;
    readonly open: () => EffectType.Effect<CheckoutOpenAnswer, CheckoutFailure>;
    readonly outcome: (ref: SubmissionRef) => EffectType.Effect<SubmissionAnswer, CheckoutFailure>;
    readonly submit: (decision: ReviewDecision) => EffectType.Effect<SubmitAnswer, CheckoutFailure>;
  }
>()('@app/storefront-reference/checkout/checkout-model/CheckoutPort') {}

/**
 * A submission the customer decided, kept in this tab so a refresh or a lost answer returns to the same submission: its
 * decision (to repeat with the same key while no answer came) and, once answered, its reference (to read its outcome).
 * It holds no secret and grants nothing: each request is authorized again by the visitor's own cookies.
 */
export const PendingSubmissionSchema = Schema.Struct({
  decision: Schema.Struct({
    cartId: StorefrontSelectorSchema,
    ifRevision: Schema.String,
    operationKey: OperationKeySchema,
    reviewId: StorefrontSelectorSchema,
  }),
  ref: Schema.optionalKey(SubmissionRefSchema),
});
export type PendingSubmission = typeof PendingSubmissionSchema.Type;

export interface PendingSubmissionStore {
  readonly clear: () => void;
  readonly get: () => Option.Option<PendingSubmission>;
  readonly set: (pending: PendingSubmission) => void;
}

const PENDING_KEY = 'ontos-checkout-submission';
const decodePending = Schema.decodeUnknownOption(Schema.fromJsonString(PendingSubmissionSchema));
const encodePending = Schema.encodeUnknownOption(Schema.fromJsonString(PendingSubmissionSchema));

/** The submission held for the life of one page, for a test and for a browser without session storage. */
export const memoryPendingStore = (): PendingSubmissionStore => {
  let held = Option.none<PendingSubmission>();
  return {
    clear: () => {
      held = Option.none();
    },
    get: () => held,
    set: (pending) => {
      held = Option.some(pending);
    },
  };
};

/** The submission held in the tab's session storage; storage that refuses is a tab that cannot return to it. */
export const sessionPendingStore = (storage: Storage): PendingSubmissionStore => ({
  clear: () => {
    try {
      storage.removeItem(PENDING_KEY);
    } catch {
      // Nothing is kept, so nothing is cleared.
    }
  },
  get: () => {
    try {
      return Option.fromNullishOr(storage.getItem(PENDING_KEY)).pipe(Option.flatMap(decodePending));
    } catch {
      return Option.none();
    }
  },
  set: (pending) => {
    Option.map(encodePending(pending), (text) => {
      try {
        storage.setItem(PENDING_KEY, text);
      } catch {
        // A tab that cannot keep it still holds the submission in the page until it is closed.
      }
    });
  },
});

/** A change that was sent and whose answer is lost: repeated, with the same key, by the customer's own action. */
export type PendingChange =
  | { readonly change: ChoicesChange; readonly kind: 'CHOICES' }
  | { readonly decision: ReviewDecision; readonly kind: 'CONSENT' };

/** What the screen says beside a review it shows again. */
export type ReviewNotice =
  /** A change of the Cart elsewhere refused the customer's change; the review was read again. */
  | { readonly kind: 'CHANGED_ELSEWHERE' }
  /** The customer consented to the changed price; they still submit as an action of its own. */
  | { readonly kind: 'CONSENTED' }
  | { readonly kind: 'REJECTED'; readonly reason: CheckoutRejected['reason'] }
  /** The submission found the terms changed or could not verify them: nothing was submitted. */
  | { readonly kind: 'REVIEW_AFTER_SUBMIT' }
  | { readonly kind: 'UNAVAILABLE' }
  | { readonly kind: 'UNCERTAIN_CHANGE'; readonly pending: PendingChange };

/** Every state the screen can be in. A problem over a review keeps the review: nothing the customer saw is wiped. */
export type CheckoutScreenState =
  | { readonly kind: 'EXPIRED' }
  | { readonly expired?: true; readonly kind: 'FORBIDDEN' }
  | { readonly kind: 'LOADING' }
  | { readonly kind: 'NO_CART' }
  | { readonly kind: 'REVIEW'; readonly notice?: ReviewNotice; readonly review: CheckoutReview }
  | { readonly kind: 'SELECTION_REQUIRED' }
  | {
      readonly checking?: true;
      readonly kind: 'SUBMISSION';
      readonly outcome: SubmissionOutcome;
      readonly ref: SubmissionRef;
      /** The last ask of the outcome failed: the outcome shown is the one known before, never a guess. */
      readonly unverified?: true;
    }
  | {
      readonly decision: ReviewDecision;
      readonly kind: 'SUBMIT_UNCERTAIN';
      readonly review?: CheckoutReview | undefined;
    }
  | { readonly kind: 'UNAVAILABLE' };

export const screenOfOpen = (answer: CheckoutOpenAnswer): CheckoutScreenState =>
  Match.value(answer).pipe(
    Match.discriminatorsExhaustive('kind')({
      EXPIRED: (): CheckoutScreenState => ({ kind: 'EXPIRED' }),
      NO_CART: (): CheckoutScreenState => ({ kind: 'NO_CART' }),
      REVIEW: ({ review }): CheckoutScreenState => ({ kind: 'REVIEW', review }),
    }),
  );

/**
 * A failure that leaves no review to show: an access refusal hides everything, a choice of subject asks for it, and
 * anything else is an outage, never an empty Cart.
 */
export const screenOfOpenFailure = (failure: CheckoutFailure): CheckoutScreenState =>
  Match.value(failure).pipe(
    Match.tagsExhaustive({
      CheckoutAccessDenied: ({ expired }): CheckoutScreenState =>
        expired === true ? { expired: true, kind: 'FORBIDDEN' } : { kind: 'FORBIDDEN' },
      CheckoutConflict: (): CheckoutScreenState => ({ kind: 'UNAVAILABLE' }),
      CheckoutRejected: (): CheckoutScreenState => ({ kind: 'UNAVAILABLE' }),
      CheckoutSelectionRequired: (): CheckoutScreenState => ({ kind: 'SELECTION_REQUIRED' }),
      CheckoutUnavailable: (): CheckoutScreenState => ({ kind: 'UNAVAILABLE' }),
      CheckoutUncertain: (): CheckoutScreenState => ({ kind: 'UNAVAILABLE' }),
    }),
  );

/** What a failed change of a review is to the customer: the review stays, with what happened beside it. */
export type ChangeFailure =
  | { readonly kind: 'NOTICE'; readonly notice: ReviewNotice }
  | { readonly kind: 'REREAD' }
  | { readonly kind: 'SCREEN'; readonly state: CheckoutScreenState };

export const noticeOfChangeFailure = (failure: CheckoutFailure, pending: PendingChange): ChangeFailure =>
  Match.value(failure).pipe(
    Match.tagsExhaustive({
      CheckoutAccessDenied: (denied): ChangeFailure => ({ kind: 'SCREEN', state: screenOfOpenFailure(denied) }),
      CheckoutConflict: (): ChangeFailure => ({ kind: 'REREAD' }),
      CheckoutRejected: ({ reason }): ChangeFailure => ({ kind: 'NOTICE', notice: { kind: 'REJECTED', reason } }),
      CheckoutSelectionRequired: (): ChangeFailure => ({ kind: 'SCREEN', state: { kind: 'SELECTION_REQUIRED' } }),
      CheckoutUnavailable: (): ChangeFailure => ({ kind: 'NOTICE', notice: { kind: 'UNAVAILABLE' } }),
      CheckoutUncertain: ({ committed }): ChangeFailure =>
        committed === true ? { kind: 'REREAD' } : { kind: 'NOTICE', notice: { kind: 'UNCERTAIN_CHANGE', pending } },
    }),
  );

/** Runs a change as it was decided; a repeat of the same `PendingChange` sends the same key. */
export const performChange = Effect.fn('CheckoutModel.performChange')(function* performing(pending: PendingChange) {
  const port = yield* CheckoutPort;
  return yield* Match.value(pending).pipe(
    Match.discriminatorsExhaustive('kind')({
      CHOICES: ({ change }) => port.changeChoices(change),
      CONSENT: ({ decision }) => port.consentPrice(decision),
    }),
  );
});

/** The problems of a review for one part of the form. */
export const problemsOf = (review: CheckoutReview, field: ProblemField): readonly ProblemReason[] =>
  review.problems.flatMap((problem) => (problem.field === field ? [problem.reason] : []));
