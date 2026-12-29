import { Effect, Fiber, Match, Option } from 'effect';
import { useEffect, useRef, useState } from 'react';

import type { LineLabelStore } from '../cart/cart-line-labels.ts';
import { newOperationKey } from '../cart/cart-operation-key.ts';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import {
  CheckoutPort,
  noticeOfChangeFailure,
  performChange,
  screenOfOpen,
  screenOfOpenFailure,
} from './checkout-model.ts';
import type {
  CheckoutChoices,
  CheckoutFailure,
  CheckoutReview,
  CheckoutScreenState,
  PendingChange,
  PendingSubmissionStore,
  ReviewDecision,
  ReviewNotice,
  SubmissionRef,
} from './checkout-model.ts';
import { useCheckoutEnvironment } from './checkout-runtime.ts';

/** A decision's key: made once when the customer decides, and sent again unchanged by every repeat of that decision. */
const decisionKey = (): string => browserRuntime.runSync(newOperationKey);

export interface CheckoutActions {
  /** Reads the outcome of the submission again; never submits. */
  readonly handleCheckOutcome: () => void;
  readonly handleConsentPrice: () => void;
  readonly handleReload: () => void;
  /** Repeats a change whose answer was lost, with the key it already carries. */
  readonly handleRetryChange: (pending: PendingChange) => void;
  /** Repeats the submission whose answer was lost, exactly: the same review, revision and key. */
  readonly handleRetrySubmit: () => void;
  readonly handleReview: (choices: CheckoutChoices) => void;
  /** Forgets a finished submission of this tab and opens Checkout of the Cart held now. */
  readonly handleStartOver: () => void;
  readonly handleSubmit: () => void;
}

export interface CheckoutController {
  readonly actions: CheckoutActions;
  readonly labels: LineLabelStore;
  readonly pending: boolean;
  readonly state: CheckoutScreenState;
}

const reviewOf = (state: CheckoutScreenState): CheckoutReview | undefined => {
  if (state.kind === 'REVIEW' || state.kind === 'SUBMIT_UNCERTAIN') {
    return state.review;
  }
  return undefined;
};

const decisionOf = (review: CheckoutReview): ReviewDecision => ({
  cartId: review.cartId,
  ifRevision: String(review.revision),
  operationKey: decisionKey(),
  reviewId: review.reviewId,
});

/** The screen state an open of Checkout leaves, whichever way it ended. */
const opened = (notice?: ReviewNotice) =>
  CheckoutPort.pipe(
    Effect.flatMap((port) => port.open()),
    Effect.match({
      onFailure: screenOfOpenFailure,
      onSuccess: (answer): CheckoutScreenState => {
        const state = screenOfOpen(answer);
        return notice !== undefined && state.kind === 'REVIEW' ? { ...state, notice } : state;
      },
    }),
  );

/** The outcome of a submission read again; a failed read keeps the outcome known before and says it is unverified. */
const outcomeOf = (ref: SubmissionRef, before: CheckoutScreenState) =>
  CheckoutPort.pipe(
    Effect.flatMap((port) => port.outcome(ref)),
    Effect.match({
      onFailure: (failure): CheckoutScreenState =>
        Match.value(failure).pipe(
          Match.tag('CheckoutAccessDenied', screenOfOpenFailure),
          Match.orElse((): CheckoutScreenState => ({
            kind: 'SUBMISSION',
            outcome: before.kind === 'SUBMISSION' ? before.outcome : { outcome: 'UNKNOWN' },
            ref,
            unverified: true,
          })),
        ),
      onSuccess: ({ outcome }): CheckoutScreenState => ({ kind: 'SUBMISSION', outcome, ref }),
    }),
  );

/**
 * One submission as decided. The decision is kept in the tab before it is sent, so a refresh or a lost answer returns to
 * it; its reference is kept once answered. A review answered instead submitted nothing and is shown again for fresh,
 * explicit actions; a refusal before anything was stored forgets the decision.
 */
const submitting = (decision: ReviewDecision, store: PendingSubmissionStore, review?: CheckoutReview) => {
  const forget = Effect.sync(() => store.clear());
  /** A refusal over a review keeps the review, with what happened beside it; without one it is the screen's state. */
  const keptOr = (notice: ReviewNotice, failure: CheckoutFailure): CheckoutScreenState =>
    review === undefined ? screenOfOpenFailure(failure) : { kind: 'REVIEW', notice, review };
  return Effect.sync(() => store.set({ decision })).pipe(
    Effect.andThen(CheckoutPort),
    Effect.flatMap((port) => port.submit(decision)),
    Effect.matchEffect({
      onFailure: (failure: CheckoutFailure): Effect.Effect<CheckoutScreenState, never, CheckoutPort> =>
        Match.value(failure).pipe(
          Match.tagsExhaustive({
            CheckoutAccessDenied: (denied) => Effect.as(forget, screenOfOpenFailure(denied)),
            CheckoutConflict: () => Effect.andThen(forget, opened({ kind: 'CHANGED_ELSEWHERE' })),
            CheckoutRejected: (rejected) =>
              Effect.as(forget, keptOr({ kind: 'REJECTED', reason: rejected.reason }, rejected)),
            CheckoutSelectionRequired: (required) => Effect.as(forget, screenOfOpenFailure(required)),
            CheckoutUnavailable: (unavailable) => Effect.as(forget, keptOr({ kind: 'UNAVAILABLE' }, unavailable)),
            CheckoutUncertain: ({ committed }) =>
              Effect.sync((): CheckoutScreenState => {
                if (committed !== true) {
                  return { decision, kind: 'SUBMIT_UNCERTAIN', review };
                }
                // The recorded call may have been refused. Recover only by reading its original submission.
                const ref: SubmissionRef = {
                  cartId: decision.cartId,
                  revision: decision.ifRevision,
                  submissionId: decision.reviewId,
                };
                store.set({ decision, ref });
                return { kind: 'SUBMISSION', outcome: { outcome: 'UNKNOWN' }, ref };
              }),
          }),
        ),
      onSuccess: (answer) =>
        Effect.sync((): CheckoutScreenState => {
          if (answer.kind === 'REVIEW') {
            store.clear();
            return { kind: 'REVIEW', notice: { kind: 'REVIEW_AFTER_SUBMIT' }, review: answer.review };
          }
          store.set({ decision, ref: answer.submission.ref });
          return { kind: 'SUBMISSION', outcome: answer.submission.outcome, ref: answer.submission.ref };
        }),
    }),
  );
};

/**
 * What the Checkout screen does with the Checkout port. Each decision of the customer is one request; an answer that
 * arrives after a newer decision was made is dropped, so an older answer never overwrites a newer one.
 */
export const useCheckoutController = (): CheckoutController => {
  const { labels, pending: store, runtime } = useCheckoutEnvironment();
  const [state, setState] = useState<CheckoutScreenState>({ kind: 'LOADING' });
  const [pending, setPending] = useState(true);
  const generation = useRef(0);

  // Set before the first request leaves and cleared when its answer is shown: a second click never sends a second one.
  const inFlight = useRef(false);

  const run = (operation: Effect.Effect<CheckoutScreenState, never, CheckoutPort>, busy?: CheckoutScreenState) => {
    generation.current += 1;
    const asked = generation.current;
    inFlight.current = true;
    setPending(true);
    if (busy !== undefined) {
      setState(busy);
    }
    runtime.runFork(
      operation.pipe(
        Effect.tap((next) =>
          Effect.sync(() => {
            if (asked === generation.current) {
              inFlight.current = false;
              setState(next);
              setPending(false);
            }
          }),
        ),
      ),
    );
  };

  /** A change of the review; a refusal keeps the review on screen with what happened beside it. */
  const change = (decided: PendingChange, review: CheckoutReview) =>
    run(
      performChange(decided).pipe(
        Effect.matchEffect({
          onFailure: (failure) => {
            const after = noticeOfChangeFailure(failure, decided);
            if (after.kind === 'REREAD') {
              return opened({ kind: 'CHANGED_ELSEWHERE' });
            }
            return Effect.succeed<CheckoutScreenState>(
              after.kind === 'SCREEN' ? after.state : { kind: 'REVIEW', notice: after.notice, review },
            );
          },
          onSuccess: (next) =>
            Effect.succeed<CheckoutScreenState>(
              decided.kind === 'CONSENT'
                ? { kind: 'REVIEW', notice: { kind: 'CONSENTED' }, review: next }
                : { kind: 'REVIEW', review: next },
            ),
        }),
      ),
    );

  // Checkout is opened once with the screen: a submission this tab already decided is returned to, never sent anew.
  useEffect(() => {
    const kept = store.get();
    const first: Effect.Effect<CheckoutScreenState, never, CheckoutPort> = Option.match(kept, {
      onNone: () => opened(),
      onSome: ({ decision, ref }) =>
        ref === undefined ? submitting(decision, store) : outcomeOf(ref, { kind: 'LOADING' }),
    });
    const asked = generation.current;
    const fiber = runtime.runFork(
      first.pipe(
        Effect.tap((next) =>
          Effect.sync(() => {
            if (asked === generation.current) {
              setState(next);
              setPending(false);
            }
          }),
        ),
      ),
    );
    return () => {
      runtime.runFork(Fiber.interrupt(fiber));
    };
  }, [runtime, store]);

  const actions: CheckoutActions = {
    handleCheckOutcome: () => {
      if (state.kind === 'SUBMISSION') {
        run(outcomeOf(state.ref, state), { ...state, checking: true });
      }
    },
    handleConsentPrice: () => {
      const review = reviewOf(state);
      if (review !== undefined) {
        change({ decision: decisionOf(review), kind: 'CONSENT' }, review);
      }
    },
    handleReload: () => run(opened()),
    handleRetryChange: (decided) => {
      const review = reviewOf(state);
      if (review !== undefined) {
        change(decided, review);
      }
    },
    handleRetrySubmit: () => {
      if (state.kind === 'SUBMIT_UNCERTAIN' && !inFlight.current) {
        run(submitting(state.decision, store, state.review));
      }
    },
    handleReview: (choices) => {
      const review = reviewOf(state);
      if (review !== undefined) {
        change(
          { change: { choices, ifRevision: String(review.revision), operationKey: decisionKey() }, kind: 'CHOICES' },
          review,
        );
      }
    },
    handleStartOver: () => {
      store.clear();
      run(opened(), { kind: 'LOADING' });
    },
    handleSubmit: () => {
      const review = reviewOf(state);
      if (review !== undefined && !inFlight.current) {
        run(submitting(decisionOf(review), store, review));
      }
    },
  };

  return { actions, labels, pending, state };
};
