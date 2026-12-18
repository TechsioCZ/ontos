import './server-only.ts';
import { Clock, Context, Effect, Layer, Ref, Semaphore } from 'effect';

import { OwnerRateLimitedError } from '../resolution/owner-rate-limited-error.ts';

/** The Storefront API serves at most this many requests of one client at once. */
export const STOREFRONT_API_MAXIMUM_IN_FLIGHT = 32;
/** The Storefront API's limit, shared by every visitor of one storefront: this many requests in this many seconds. */
export const STOREFRONT_API_RATE = { requests: 300, seconds: 5 } as const;

interface Bucket {
  readonly at: number;
  readonly tokens: number;
}

export interface CallLimitsService {
  /** Acquire a slot before spending a token so that an abandoned queued call costs nothing. */
  readonly limited: <A, E, R>(call: Effect.Effect<A, E, R>) => Effect.Effect<A, E | OwnerRateLimitedError, R>;
}

export interface CallLimitsOptions {
  readonly inFlight: number;
  readonly rate: { readonly requests: number; readonly seconds: number };
}

/** A token bucket that refills continuously. `take` takes a token or says how many milliseconds one is away. */
const makeBucket = Effect.fn('CallLimits.makeBucket')(function* makeBucket({
  requests,
  seconds,
}: CallLimitsOptions['rate']) {
  const refillPerMillisecond = requests / (seconds * 1000);
  const start = yield* Clock.currentTimeMillis;
  const bucket = yield* Ref.make<Bucket>({ at: start, tokens: requests });

  const take = Effect.gen(function* takeToken() {
    const read = yield* Clock.currentTimeMillis;
    return yield* Ref.modify(bucket, ({ at, tokens }): [number | undefined, Bucket] => {
      // Two fibers may read the clock in either order: the bucket's time never goes back, so no token is credited twice.
      const now = Math.max(at, read);
      const filled = Math.min(requests, tokens + (now - at) * refillPerMillisecond);
      return filled >= 1
        ? [undefined, { at: now, tokens: filled - 1 }]
        : [Math.ceil((1 - filled) / refillPerMillisecond), { at: now, tokens: filled }];
    });
  });
  return { take };
});

const makeLimits = Effect.fn('CallLimits.make')(function* makeLimits(options: CallLimitsOptions) {
  const slots = yield* Semaphore.make(options.inFlight);
  const { take } = yield* makeBucket(options.rate);

  const limited = Effect.fn('CallLimits.limited')(function* limited<A, E, R>(call: Effect.Effect<A, E, R>) {
    return yield* slots.withPermits(1)(
      Effect.gen(function* underPermit() {
        const wait = yield* take;
        if (wait !== undefined) {
          return yield* new OwnerRateLimitedError({
            reason: 'The Storefront API rate limit of this storefront is used up',
            retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)),
          });
        }
        return yield* call;
      }),
    );
  });
  return { limited };
});

/** The process shares 32 slots and a continuously refilled bucket of 300 requests per five seconds. */
export class CallLimits extends Context.Service<CallLimits, CallLimitsService>()(
  '@app/storefront-foundation/d24/call-limits/CallLimits',
) {
  /** Other limits, for a test that cannot make 300 calls to find the 301st refused. */
  static readonly layerWith = (options: CallLimitsOptions) => Layer.effect(CallLimits, makeLimits(options));

  /** The limits of the API itself. */
  static readonly layer = CallLimits.layerWith({
    inFlight: STOREFRONT_API_MAXIMUM_IN_FLIGHT,
    rate: STOREFRONT_API_RATE,
  });
}
