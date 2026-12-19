import { Clock, Config, Context, Duration, Effect, Layer, Redacted, Schema } from 'effect';

import { StorefrontClientTokenThrottled } from './throttled.ts';

/*
 * The limits of the unauthenticated token endpoint. All are required deployment configuration with no unlimited
 * default. Counters live in this process, so each instance enforces its own share.
 */

export const STOREFRONT_TOKEN_LIMITS_VARIABLE = 'ONTOS_STOREFRONT_TOKEN_LIMITS';

const positive = (maximum: number) => Schema.Int.check(Schema.isBetween({ maximum, minimum: 1 }));

const StorefrontClientTokenLimitsSchema = Schema.Struct({
  failedAttemptsPerSource: positive(10_000),
  /**
   * How many trusted proxies append to `x-forwarded-for`. At least one: the server runtime hands Shell no peer
   * address, so without a proxy hop no request could be told from another.
   */
  forwardedForHops: positive(8),
  maxBodyBytes: positive(65_536),
  requestsPerSource: positive(1_000_000),
  requestsTotal: positive(10_000_000),
  windowSeconds: positive(3600),
});
export type StorefrontClientTokenLimits = typeof StorefrontClientTokenLimitsSchema.Type;

const limitsJson = Schema.fromJsonString(StorefrontClientTokenLimitsSchema);

export const loadStorefrontClientTokenLimits = Config.Redacted(STOREFRONT_TOKEN_LIMITS_VARIABLE).pipe(
  Effect.flatMap((value) => value.pipe(Redacted.value, Schema.decodeEffect(limitsJson, { onExcessProperty: 'error' }))),
);

/** Every request whose source no trusted party named shares this key. */
const UNATTRIBUTED_SOURCE = 'unattributed';
const MAXIMUM_SOURCE_LENGTH = 64;

/**
 * The address the trusted proxies saw. Only the hop they appended is read: everything left of it is the caller's own
 * text, which would otherwise mint a fresh budget per request.
 */
export const storefrontClientTokenSource = (
  forwardedFor: string | undefined,
  limits: Pick<StorefrontClientTokenLimits, 'forwardedForHops'>,
): string => {
  const candidate = forwardedFor?.split(',').at(-limits.forwardedForHops)?.trim();
  return candidate === undefined || candidate.length === 0 || candidate.length > MAXIMUM_SOURCE_LENGTH
    ? UNATTRIBUTED_SOURCE
    : candidate;
};

export interface StorefrontClientTokenThrottleService {
  /** Counts one request against its source and the deployment. */
  readonly admitRequest: (
    source: string,
    limits: StorefrontClientTokenLimits,
  ) => Effect.Effect<void, StorefrontClientTokenThrottled>;
  /**
   * Takes a failed-attempt slot before the secret is checked, so concurrent guesses cannot all pass. The returned
   * effect gives the slot back and is run when the attempt did not fail authentication.
   */
  readonly reserveAttempt: (
    source: string,
    limits: StorefrontClientTokenLimits,
  ) => Effect.Effect<Effect.Effect<void>, StorefrontClientTokenThrottled>;
}

export class StorefrontClientTokenThrottle extends Context.Service<
  StorefrontClientTokenThrottle,
  StorefrontClientTokenThrottleService
>()('@app/shell-super-app/api/auth/storefront-client/limits/StorefrontClientTokenThrottle') {}

/** Bounds the memory an unauthenticated caller can make this process hold. */
const MAXIMUM_TRACKED_SOURCES = 10_000;
const OVERFLOW_SOURCE = 'overflow';

interface Window {
  failures: number;
  requests: number;
  readonly startedAt: number;
}

interface ThrottleState {
  readonly sources: Map<string, Window>;
  total: Window;
}

const windowMillis = (limits: StorefrontClientTokenLimits) => Duration.toMillis(Duration.seconds(limits.windowSeconds));

const expired = (window: Window, now: number, limits: StorefrontClientTokenLimits) =>
  now - window.startedAt >= windowMillis(limits);

const openWindow = (now: number): Window => ({ failures: 0, requests: 0, startedAt: now });

const trackedKey = (
  { sources }: ThrottleState,
  source: string,
  now: number,
  limits: StorefrontClientTokenLimits,
): string => {
  if (sources.has(source) || sources.size < MAXIMUM_TRACKED_SOURCES) {
    return source;
  }
  for (const [key, window] of sources) {
    if (expired(window, now, limits)) {
      sources.delete(key);
    }
  }
  return sources.size < MAXIMUM_TRACKED_SOURCES ? source : OVERFLOW_SOURCE;
};

const windowOf = (state: ThrottleState, source: string, now: number, limits: StorefrontClientTokenLimits): Window => {
  const key = trackedKey(state, source, now, limits);
  const existing = state.sources.get(key);
  if (existing !== undefined && !expired(existing, now, limits)) {
    return existing;
  }
  const opened = openWindow(now);
  state.sources.set(key, opened);
  return opened;
};

const throttled = (window: Window, now: number, limits: StorefrontClientTokenLimits) =>
  new StorefrontClientTokenThrottled({
    retryAfterSeconds: Math.max(
      1,
      Math.ceil(Duration.toSeconds(Duration.millis(window.startedAt + windowMillis(limits) - now))),
    ),
  });

const countRequest = (state: ThrottleState, source: string, now: number, limits: StorefrontClientTokenLimits) => {
  if (state.total.requests === 0 || expired(state.total, now, limits)) {
    state.total = openWindow(now);
  }
  const window = windowOf(state, source, now, limits);
  if (window.requests >= limits.requestsPerSource) {
    return Effect.fail(throttled(window, now, limits));
  }
  // A source over its own limit spends nothing of the shared budget.
  if (state.total.requests >= limits.requestsTotal) {
    return Effect.fail(throttled(state.total, now, limits));
  }
  window.requests += 1;
  state.total.requests += 1;
  return Effect.void;
};

const releaseSlot = (window: Window) =>
  Effect.sync(() => {
    window.failures -= 1;
  });

const takeAttemptSlot = (state: ThrottleState, source: string, now: number, limits: StorefrontClientTokenLimits) => {
  const window = windowOf(state, source, now, limits);
  if (window.failures >= limits.failedAttemptsPerSource) {
    return Effect.fail(throttled(window, now, limits));
  }
  window.failures += 1;
  return Effect.succeed(releaseSlot(window));
};

export const makeStorefrontClientTokenThrottle = Effect.sync((): StorefrontClientTokenThrottleService => {
  const state: ThrottleState = { sources: new Map(), total: openWindow(0) };
  return {
    admitRequest: (source, limits) =>
      Clock.currentTimeMillis.pipe(Effect.flatMap((now) => countRequest(state, source, now, limits))),
    reserveAttempt: (source, limits) =>
      Clock.currentTimeMillis.pipe(Effect.flatMap((now) => takeAttemptSlot(state, source, now, limits))),
  };
});

export const StorefrontClientTokenThrottleLive = Layer.effect(
  StorefrontClientTokenThrottle,
  makeStorefrontClientTokenThrottle,
);
