/**
 * The deadline of the request a governed execution serves: the instant its caller stops waiting for the answer.
 *
 * A caller states it on every governed module exchange as `x-ontos-deadline-ms`, the milliseconds it still waits. The
 * receiving handler bounds its whole work by it and hands the rest to its own calls, so nested owner work ends when
 * the outermost caller gave up (a storefront edge's route deadline), instead of running on for a caller that left.
 * The header can only shorten the receiver's own bounds; an absent or unreadable one leaves them as they are.
 */
import { Clock, Context, Duration, Effect, Option } from 'effect';
import type { Headers } from 'effect/http';

/** Milliseconds the caller still waits for this answer, stated on each governed module exchange. */
export const REQUEST_DEADLINE_HEADER = 'x-ontos-deadline-ms';

/** The absolute instant (epoch milliseconds) the request this fiber serves is no longer awaited, when one is known. */
export const RequestDeadline = Context.Reference<Option.Option<number>>(
  '@app/core-runtime/execution/request-deadline/RequestDeadline',
  { defaultValue: Option.none },
);

/** A stated remaining wait: a whole number of milliseconds, at most a day. Anything else states nothing. */
const statedRemainingMillis = (value: string | undefined): Option.Option<number> => {
  if (value === undefined || !/^\d{1,9}$/u.test(value)) {
    return Option.none();
  }
  const millis = Number(value);
  return millis <= 86_400_000 ? Option.some(millis) : Option.none();
};

/** What is left of this fiber's request deadline (never below 0), when one is known. */
export const remainingRequestMillis: Effect.Effect<Option.Option<number>> = Effect.gen(
  function* remainingRequestMillis() {
    const deadline = yield* RequestDeadline;
    if (Option.isNone(deadline)) {
      return Option.none();
    }
    const now = yield* Clock.currentTimeMillis;
    return Option.some(Math.max(0, deadline.value - now));
  },
);

/** The bound of one outbound exchange: the exchange's own limit, shortened to what is left of the request deadline. */
export const outboundExchangeBound = (ownLimit: Duration.Input) =>
  remainingRequestMillis.pipe(
    Effect.map((remaining) => {
      const own = Duration.toMillis(ownLimit);
      return Option.match(remaining, { onNone: () => own, onSome: (left) => Math.min(own, left) });
    }),
  );

const boundByStatedDeadline = Effect.fn('RequestDeadline.boundByStated')(function* boundByStatedDeadline<
  A,
  E,
  R,
  Expired,
>(effect: Effect.Effect<A, E, R>, headers: Headers.Headers, onExpired: () => Expired) {
  const stated = statedRemainingMillis(headers[REQUEST_DEADLINE_HEADER]);
  if (Option.isNone(stated)) {
    return yield* effect;
  }
  const now = yield* Clock.currentTimeMillis;
  const inherited = yield* RequestDeadline;
  const deadline = Option.match(inherited, {
    onNone: () => now + stated.value,
    onSome: (earlier) => Math.min(earlier, now + stated.value),
  });
  return yield* effect.pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(Math.max(0, deadline - now)),
      orElse: () => Effect.fail(onExpired()),
    }),
    // oxlint-disable-next-line effect-native/no-effect-provide-in-library -- The deadline is a fact of the one inbound request this work serves; no composition root knows it. expires: 2027-06-30.
    Effect.provideService(RequestDeadline, Option.some(deadline)),
  );
});

/**
 * Runs an effect under the deadline its caller stated in `headers`: the deadline becomes the fiber's `RequestDeadline`
 * (an earlier one already in force stays), and the work is interrupted once it passes, failing with `onExpired()`
 * instead. Without a stated deadline the effect runs unchanged.
 */
export const withStatedRequestDeadline =
  <Expired>(headers: Headers.Headers, onExpired: () => Expired) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | Expired, R> =>
    boundByStatedDeadline(effect, headers, onExpired);
