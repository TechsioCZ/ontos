import '../d24/server-only.ts';
import { Effect, Schema } from 'effect';

import { PAGE_CALL_BUDGET_SPENT } from '../d24/d24-page.ts';
import { OwnerUnavailableError } from '../resolution/owner-unavailable-error.ts';

const isUnavailable = Schema.is(OwnerUnavailableError);

/** Where a read failed: with the page's own failure, passed on; with any other, `otherwise`. */
const unlessBudgetSpent = <E, A>(error: E, otherwise: Effect.Effect<A>): Effect.Effect<A, OwnerUnavailableError> =>
  isUnavailable(error) && error.ownerCode === PAGE_CALL_BUDGET_SPENT ? Effect.fail(error) : otherwise;

/** `orLeftOut` for a read whose failure the page states: the failure is turned into what the page says of it. */
export const orFailedAs = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  failedAs: (error: E) => A,
): Effect.Effect<A, OwnerUnavailableError, R> =>
  Effect.matchEffect(read, {
    onFailure: (error) => unlessBudgetSpent(error, Effect.succeed(failedAs(error))),
    onSuccess: Effect.succeed,
  });

/**
 * A read the page can do without: when its owner cannot answer, the page shows its own words for it and carries on.
 * The one failure that is not the owner's is the page having no calls left. It is not an owner's answer and not an outage of
 * one read: every read that follows fails the same, so it is passed on, and the page fails whole and never shows a part of
 * itself that depended on which read was late.
 */
export const orLeftOut = <A, E, R>(read: Effect.Effect<A, E, R>, left: A): Effect.Effect<A, OwnerUnavailableError, R> =>
  orFailedAs(read, () => left);

/** `orLeftOut` for a read that answers nothing: when it cannot be done, it is skipped. */
export const orSkipped = <E, R>(read: Effect.Effect<void, E, R>): Effect.Effect<void, OwnerUnavailableError, R> =>
  Effect.matchEffect(read, {
    onFailure: (error) => unlessBudgetSpent(error, Effect.void),
    onSuccess: () => Effect.void,
  });
