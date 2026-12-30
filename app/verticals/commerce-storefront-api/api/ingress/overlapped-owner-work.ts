import { Context, Effect, Fiber, Option, Ref } from 'effect';

import { ChannelRequestState } from './channel-request-state.ts';
import type { OwnerTrail } from './channel-telemetry.ts';

type RequestState = typeof ChannelRequestState.Service;

const addToRequest = ({ owners, retryAfter }: RequestState, trail: OwnerTrail, delay: number | null) =>
  Ref.update(owners, (current) => ({ ...current, ...trail, called: [...current.called, ...trail.called] })).pipe(
    Effect.andThen(retryAfter === undefined || delay === null ? Effect.void : Ref.set(retryAfter, delay)),
  );

/**
 * Starts owner work beside the step that decides whether the request needs it, in the caller's scope. `answer` is taken
 * at most once, where the request would have asked: only there do its value, its failure and the owner and delay it
 * failed with become the request's, as if it had been asked then. Work never taken is interrupted with the scope: its
 * value and failure are dropped and it leaves the request nothing but the names of the owners it called.
 */
export const beginOwnerWork = Effect.fnUntraced(function* beginOwnerWork<Value, Failure, Requirements>(
  work: Effect.Effect<Value, Failure, Requirements>,
) {
  const request = Option.getOrUndefined(yield* Effect.serviceOption(ChannelRequestState));
  const owners = yield* Ref.make<OwnerTrail>({ called: [] });
  const retryAfter = yield* Ref.make<number | null>(null);
  const takeTrail = Ref.getAndSet(owners, { called: [] });
  const own =
    request === undefined
      ? work
      : work.pipe(Effect.provideContext(Context.make(ChannelRequestState, { ...request, owners, retryAfter })));
  if (request !== undefined) {
    // Runs once the fiber below has ended, so it names every owner of work that was never taken.
    yield* Effect.addFinalizer(() =>
      takeTrail.pipe(Effect.flatMap(({ called }) => addToRequest(request, { called }, null))),
    );
  }
  // The exit is the fiber's value, so a failure nobody takes is never reported as an unhandled one.
  const fiber = yield* own.pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
  const answer = Fiber.join(fiber).pipe(
    Effect.flatten,
    Effect.onInterrupt(() => Fiber.interrupt(fiber)),
    // Noted on whoever takes it: work begun inside other begun work leaves its failure with that work, not the request.
    Effect.ensuring(
      Effect.serviceOption(ChannelRequestState).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (taker) =>
              Effect.all([takeTrail, Ref.get(retryAfter)], { concurrency: 1 }).pipe(
                Effect.flatMap(([trail, delay]) => addToRequest(taker, trail, delay)),
              ),
          }),
        ),
      ),
    ),
  );
  return { answer };
});
