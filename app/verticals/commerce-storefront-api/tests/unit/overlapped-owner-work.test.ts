import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import { Cause, Context, Deferred, Effect, Exit, Ref } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { refuseOwnerFailure } from '../../api/ingress/channel-gateway.ts';
import { ChannelRequestState } from '../../api/ingress/channel-request-state.ts';
import { answeredOutcome } from '../../api/ingress/channel-telemetry.ts';
import type { OwnerTrail } from '../../api/ingress/channel-telemetry.ts';
import { beginOwnerWork } from '../../api/ingress/overlapped-owner-work.ts';

const channel = {
  refuse: (cause: Parameters<typeof makeStorefrontProblem>[0]): Effect.Effect<never, StorefrontProblem> =>
    makeStorefrontProblem(cause, 'overlap').pipe(Effect.flatMap(Effect.fail)),
};

/** An owner called and failed with a delay, noted on the state of whoever runs it. */
const throttledOwner = Effect.gen(function* throttledOwner() {
  const { owners } = yield* ChannelRequestState;
  yield* Ref.update(owners, (trail) => ({ ...trail, called: [...trail.called, 'availability'] }));
  return yield* refuseOwnerFailure(channel, { code: 'PRODUCT_DATA_UNAVAILABLE', retryAfterSeconds: 9 });
});

const makeRequest = Effect.gen(function* makeRequest() {
  const owners = yield* Ref.make<OwnerTrail>({ called: ['commerce-search'] });
  const retryAfter = yield* Ref.make<number | null>(null);
  const answered = yield* Ref.make(answeredOutcome({}));
  return { owners, retryAfter, state: Context.make(ChannelRequestState, { answered, owners, retryAfter }) };
});

describe('Owner work begun beside the step that decides whether it is needed', () => {
  it.effect('gives a taken failure, its owner and its delay to the request only when it is taken', () =>
    Effect.gen(function* takenFailure() {
      const { owners, retryAfter, state } = yield* makeRequest;
      yield* Effect.gen(function* takeLate() {
        const { answer } = yield* beginOwnerWork(throttledOwner);
        yield* Effect.yieldNow;
        expect(yield* Ref.get(owners)).toStrictEqual({ called: ['commerce-search'] });
        expect(yield* Ref.get(retryAfter)).toBeNull();
        const taken = yield* Effect.exit(answer);
        expect(Exit.isFailure(taken)).toBe(true);
        expect(yield* Ref.get(owners)).toStrictEqual({
          called: ['commerce-search', 'availability'],
          failed: { code: 'PRODUCT_DATA_UNAVAILABLE', owner: 'availability' },
        });
        expect(yield* Ref.get(retryAfter)).toBe(9);
      }).pipe(Effect.scoped, Effect.provideContext(state));
      // Taken once: the end of the scope notes nothing twice.
      expect((yield* Ref.get(owners)).called).toStrictEqual(['commerce-search', 'availability']);
    }),
  );

  it.effect('drops a failure nobody takes, leaving the request only the name of the owner it called', () =>
    Effect.gen(function* droppedFailure() {
      const { owners, retryAfter, state } = yield* makeRequest;
      yield* beginOwnerWork(throttledOwner).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.scoped,
        Effect.provideContext(state),
      );
      expect(yield* Ref.get(owners)).toStrictEqual({ called: ['commerce-search', 'availability'] });
      expect(yield* Ref.get(retryAfter)).toBeNull();
    }),
  );

  it.effect('drops a defect nobody takes, and dies of one that is taken', () =>
    Effect.gen(function* defects() {
      const { state } = yield* makeRequest;
      const defect = Effect.die(new Cause.IllegalArgumentError('broken'));
      const dropped = yield* beginOwnerWork(defect).pipe(
        Effect.as('decided'),
        Effect.scoped,
        Effect.provideContext(state),
      );
      expect(dropped).toBe('decided');
      const taken = yield* beginOwnerWork(defect).pipe(
        Effect.flatMap(({ answer }) => answer),
        Effect.scoped,
        Effect.provideContext(state),
        Effect.exit,
      );
      expect(Exit.isFailure(taken) && Cause.hasDies(taken.cause)).toBe(true);
    }),
  );

  it.effect('interrupts work that is still running when the request is decided without it', () =>
    Effect.gen(function* interrupted() {
      const { state } = yield* makeRequest;
      const stopped = yield* Deferred.make<boolean>();
      yield* beginOwnerWork(Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(stopped, true)))).pipe(
        Effect.scoped,
        Effect.provideContext(state),
      );
      expect(yield* Deferred.await(stopped)).toBe(true);
    }),
  );
});
