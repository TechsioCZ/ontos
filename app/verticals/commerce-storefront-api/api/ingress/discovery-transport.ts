import { outboundExchangeBound, REQUEST_DEADLINE_HEADER } from '@app/core-runtime/execution/request-deadline';
import { Cause, Clock, Context, DateTime, Duration, Effect, MutableRef, Option, Predicate } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { AdmittedRouteDeadline } from './channel-routes.ts';
import type { ChannelRouteKey } from './channel-routes.ts';

export type SearchRouteKey = Extract<ChannelRouteKey, `search.${string}`>;
export const listingRoute = 'search.list';

/** One clock across grants, wire dispatches and owner replies. Each new lease can only shorten the read. */
export class RetailReadWindow {
  dispatchedAt = Number.POSITIVE_INFINITY;
  receivedAt = Number.NEGATIVE_INFINITY;
  checkedAt: number;
  until: number;

  constructor(checkedAt: number, until: number) {
    this.checkedAt = checkedAt;
    this.until = until;
  }

  /** A window for reads that run beside this one's: each window judges only its own dispatch and receipt. */
  beside() {
    return new RetailReadWindow(this.checkedAt, this.until);
  }

  /** Takes the clock and the leases of a window beside this one, once its answer is used. */
  join({ checkedAt, until }: RetailReadWindow) {
    this.checkedAt = Math.max(this.checkedAt, checkedAt);
    this.until = Math.min(this.until, until);
  }

  shorten(end: DateTime.Utc) {
    this.until = Math.min(this.until, DateTime.toEpochMillis(end));
    return this.checkedAt < this.until;
  }

  observed(time: DateTime.Utc) {
    const at = DateTime.toEpochMillis(time);
    return this.dispatchedAt <= at && at <= this.receivedAt;
  }

  accepts(now: number) {
    if (!(this.checkedAt <= now && now < this.until)) {
      // Transport failures are mapped by the client. A later clock sample must not revive this read.
      this.until = Number.NEGATIVE_INFINITY;
      return false;
    }
    this.checkedAt = now;
    return true;
  }
}

/**
 * The transport of one discovery read: the owner gets the remaining deadline, never a fresh budget.
 * Only Search's call needs to keep its HTTP Retry-After.
 */
const retryAfterKeepingTransport =
  <Answer>(
    run: (send: Effect.Effect<Response, Cause.TimeoutError | Cause.UnknownError>) => Answer,
    transport: {
      readonly deadlineMillis: number;
      readonly fetch: typeof globalThis.fetch;
      readonly window: RetailReadWindow | undefined;
    },
    retryAfter?: MutableRef.MutableRef<string | null>,
  ) =>
  (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Answer =>
    run(
      Effect.gen(function* sendSearchRead() {
        let boundMillis = yield* outboundExchangeBound(Duration.millis(transport.deadlineMillis));
        if (transport.window !== undefined) {
          const now = yield* Clock.currentTimeMillis;
          if (!transport.window.accepts(now)) {
            return yield* new Cause.UnknownError('Retail read expired');
          }
          transport.window.dispatchedAt = now;
          boundMillis = Math.min(boundMillis, transport.window.until - now);
        }
        const headers = new globalThis.Headers(init?.headers);
        headers.set(REQUEST_DEADLINE_HEADER, String(boundMillis));
        const response = yield* Effect.tryPromise({
          // A transport error can quote the request body. Client spans export its cause before HTTP mapping.
          catch: (cause) =>
            new Cause.UnknownError(
              Predicate.hasProperty(cause, 'name') && cause.name === 'AbortError'
                ? 'Search transport aborted'
                : 'Search transport failed',
            ),
          try: (signal): PromiseLike<Response> =>
            transport.fetch(input, {
              ...init,
              headers,
              signal:
                init?.signal === undefined || init.signal === null ? signal : AbortSignal.any([init.signal, signal]),
            }),
        }).pipe(Effect.timeout(Duration.millis(boundMillis)));
        if (transport.window !== undefined) {
          const receivedAt = yield* Clock.currentTimeMillis;
          if (!transport.window.accepts(receivedAt)) {
            return yield* new Cause.UnknownError('Retail read expired');
          }
          transport.window.receivedAt = receivedAt;
        }
        return response;
      }).pipe(
        Effect.tap((response) =>
          retryAfter === undefined
            ? Effect.void
            : Effect.sync(() => MutableRef.set(retryAfter, response.headers.get('retry-after'))),
        ),
      ),
    );

export const discoveryTransport = Effect.fnUntraced(function* discoveryTransport(
  routeKey: SearchRouteKey,
  retryAfter?: MutableRef.MutableRef<string | null>,
  window?: RetailReadWindow,
) {
  const fetch = yield* FetchHttpClient.Fetch;
  const admitted = yield* Effect.serviceOption(AdmittedRouteDeadline);
  if (Option.isNone(admitted) || admitted.value.routeKey !== routeKey) {
    return yield* Effect.die(
      new Cause.IllegalArgumentError('Discovery transport requires the admitted route deadline'),
    );
  }
  const { deadlineMillis } = admitted.value;
  const run = Effect.runPromiseWith(yield* Effect.context());
  return Context.make(
    FetchHttpClient.Fetch,
    retryAfterKeepingTransport(run, { deadlineMillis, fetch, window }, retryAfter),
  );
});
