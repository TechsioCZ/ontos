import { outboundExchangeBound, REQUEST_DEADLINE_HEADER } from '@app/core-runtime/execution/request-deadline';
import { Cause, Clock, Context, DateTime, Duration, Effect, MutableRef, Option, Predicate } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { AdmittedRouteDeadline } from './channel-routes.ts';
import type { ChannelRouteKey } from './channel-routes.ts';
import { OwnerClock } from './owner-clock.ts';

export type SearchRouteKey = Extract<ChannelRouteKey, `search.${string}`>;
export const listingRoute = 'search.list';

/**
 * The window of one read. Dispatches, receipts and the deadline are this process's own times; an owner's instants and
 * leases are the owners', and only {@link OwnerClock} relates the two. Each new lease can only shorten the read.
 */
export class RetailReadWindow {
  dispatchedAt = Number.POSITIVE_INFINITY;
  receivedAt = Number.NEGATIVE_INFINITY;
  checkedAt: number;
  private deadline: number;
  private lease = Number.POSITIVE_INFINITY;
  private readonly owners: OwnerClock;

  constructor(checkedAt: number, until: number, owners = new OwnerClock()) {
    this.checkedAt = checkedAt;
    this.deadline = until;
    this.owners = owners;
  }

  /** This process's time at which the read ends: its deadline, or the earliest lease an owner gave it. */
  get until() {
    return Math.min(this.deadline, this.owners.localEnd(this.lease));
  }

  /** The latest instant an owner named to this read. */
  get ownerInstant() {
    return DateTime.make(this.owners.reached);
  }

  /** The latest the owners' clock can stand at `now`; none before an owner named an instant to this read. */
  ownerNow(now: DateTime.Utc) {
    return DateTime.make(this.owners.latestAt(DateTime.toEpochMillis(now)));
  }

  /** A window for reads that run beside this one's: each window judges only its own dispatch and receipt. */
  beside() {
    const window = new RetailReadWindow(this.checkedAt, this.deadline, this.owners.copy());
    window.lease = this.lease;
    return window;
  }

  /** Takes the clocks and the leases of a window beside this one, once its answer is used. */
  join({ checkedAt, deadline, lease, owners }: RetailReadWindow) {
    this.checkedAt = Math.max(this.checkedAt, checkedAt);
    this.deadline = Math.min(this.deadline, deadline);
    this.lease = Math.min(this.lease, lease);
    this.owners.join(owners);
  }

  /** Ends the read no later than this process's own time `until`. */
  endBy(until: number) {
    this.deadline = Math.min(this.deadline, until);
  }

  /** Ends the read with a lease an owner stated in its own time. */
  shorten(end: DateTime.Utc) {
    this.lease = Math.min(this.lease, DateTime.toEpochMillis(end));
    return this.checkedAt < this.until;
  }

  observed(time: DateTime.Utc) {
    return this.owners.observes(DateTime.toEpochMillis(time), this.dispatchedAt, this.receivedAt);
  }

  accepts(now: number) {
    if (!(this.checkedAt <= now && now < this.until)) {
      // Transport failures are mapped by the client. A later clock sample must not revive this read.
      this.deadline = Number.NEGATIVE_INFINITY;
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
