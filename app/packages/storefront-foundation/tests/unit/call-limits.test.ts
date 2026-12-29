import { CallLimits } from '@app/storefront-foundation/d24';
import { OwnerRateLimitedError } from '@app/storefront-foundation/resolution';
import { Layer, Context, Deferred, Duration, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

const calls = (count: number) => Array.from({ length: count }, (_, index) => index);

describe('the shared Storefront API limits', () => {
  it.effect('allows 32 simultaneous requests and admits the next once a slot opens', () =>
    Effect.gen(function* inFlight() {
      const limits = yield* Layer.build(CallLimits.layer).pipe(Effect.map(Context.get(CallLimits)));
      const gate = yield* Deferred.make<boolean>();
      let started = 0;
      const call = Effect.suspend(() => {
        started += 1;
        return Deferred.await(gate);
      });
      const requests = yield* Effect.forEach(calls(33), () => Effect.forkChild(limits.limited(call)));
      yield* Effect.yieldNow;
      expect(started).toBe(32);
      yield* Deferred.succeed(gate, true);
      yield* Fiber.joinAll(requests);
      expect(started).toBe(33);
    }),
  );

  it.effect('refills exactly 60 requests per second after a full burst', () =>
    Effect.gen(function* rate() {
      const limits = yield* Layer.build(CallLimits.layer).pipe(Effect.map(Context.get(CallLimits)));
      const burst = (count: number) =>
        Effect.forEach(calls(count), () => limits.limited(Effect.void), { discard: true });
      yield* burst(300);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* burst(60);
      expect(yield* limits.limited(Effect.void).pipe(Effect.flip)).toBeInstanceOf(OwnerRateLimitedError);
    }),
  );
});
