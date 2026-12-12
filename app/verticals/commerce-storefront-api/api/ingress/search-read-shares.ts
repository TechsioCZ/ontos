/**
 * What the three storefront search routes (`search.list`, `search.full`, `search.suggestions`) share across requests
 * in one edge process (owner decision of 11 December 2026, ADR-0034 and ADR-0039 decision 2): the module state of the
 * Tenant, the Current application of the Storefront and the storefront search read assertion of the Storefront Client
 * and selling company. Each is kept at most five seconds and only as a success; a refusal or a failure is asked again
 * by the next request. Every other route reads each of them per request.
 *
 * A suspended or retired Storefront still stops searching at the next request: Commerce Search admits every search
 * against Storefront Registry itself (its Guest admission, and the Registry generation it is admitted under), so only
 * the origin list the edge checks may lag the Registry by up to five seconds.
 */
import type { StorefrontOwnerDelegation } from '@app/commerce-storefront-api-contracts/channel-request';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import { Context, DateTime, Deferred, Duration, Effect, Exit, Layer, Option, Predicate } from 'effect';

/** The longest a search route serves on a shared answer; the owner-approved revocation lag. */
const SEARCH_READ_SHARE_MILLIS = 5000;
/**
 * The part of a storefront search read assertion's life the edge leaves to Commerce Search, which may present it to
 * Shell again for the owners it asks while it answers.
 */
const SEARCH_READ_ASSERTION_MARGIN_MILLIS = 2000;
/** How many shared answers one process keeps before it drops the expired ones. */
const SWEEP_SIZE = 1024;
/**
 * How long before a shared answer ends one request starts asking again. Only that request waits for the new answer;
 * every other one keeps the held answer until it ends, so no burst of searches asks Shell or an owner at once.
 */
const REFRESH_AHEAD_MILLIS = 1000;

/** An answer the edge could not get (a 5xx problem), as opposed to a refusal. */
const isOutage = <Failure>(failure: Failure): boolean =>
  Predicate.hasProperty(failure, 'status') && Predicate.isNumber(failure.status) && failure.status >= 500;

type CurrentApplication = Extract<CurrentStorefrontApplicationResponse, { readonly outcome: 'CURRENT' }>;

interface Held<Value> {
  readonly endsAtMillis: number;
  readonly refreshAtMillis: number;
  readonly value: Value;
}

/**
 * Shared answers by key. An answer is asked once at a time per key: while no answer is held, concurrent requests
 * wait for the one being asked (and ask themselves only when it failed); while one is held, the first request in its
 * last `REFRESH_AHEAD_MILLIS` asks again and the others keep the held answer; when that ask fails, it keeps the held
 * answer too, until its end, when the ask met an outage (a refusal is answered). A failure is never kept.
 */
const makeShelf = <Value>() => {
  const held = new Map<string, Held<Value>>();
  const asking = new Map<string, Deferred.Deferred<Option.Option<Value>>>();
  const keep = (key: string, value: Value, endsAtMillis: number, nowMillis: number) => {
    if (held.size >= SWEEP_SIZE) {
      for (const [candidate, entry] of held) {
        if (entry.endsAtMillis <= nowMillis) {
          held.delete(candidate);
        }
      }
    }
    held.set(key, {
      endsAtMillis,
      refreshAtMillis: Math.max(nowMillis, endsAtMillis - REFRESH_AHEAD_MILLIS),
      value,
    });
  };
  /** Asks for `key` as the one request doing so, keeping a success until `endOf` says it ends. */
  const askAlone = <Failure, Requirements>(
    key: string,
    nowMillis: number,
    ask: Effect.Effect<Value, Failure, Requirements>,
    endOf: (value: Value) => number,
  ) => {
    const answered = Deferred.makeUnsafe<Option.Option<Value>>();
    asking.set(key, answered);
    return ask.pipe(
      Effect.tap((value) => Effect.sync(() => keep(key, value, endOf(value), nowMillis))),
      Effect.onExit((exit) =>
        Effect.sync(() => asking.delete(key)).pipe(
          Effect.andThen(Deferred.succeed(answered, Exit.isSuccess(exit) ? Option.some(exit.value) : Option.none())),
        ),
      ),
    );
  };
  return {
    share: Effect.fnUntraced(function* share<Failure, Requirements>(
      key: string,
      nowMillis: number,
      ask: Effect.Effect<Value, Failure, Requirements>,
      endOf: (value: Value) => number,
    ) {
      const entry = held.get(key);
      if (entry !== undefined && nowMillis < entry.endsAtMillis) {
        // A refresh ahead of the held answer's end that meets an outage keeps the held answer until that end; a refusal
        // is answered to the request that asked.
        return nowMillis < entry.refreshAtMillis || asking.has(key)
          ? entry.value
          : yield* askAlone(key, nowMillis, ask, endOf).pipe(
              Effect.catchIf(isOutage, () => Effect.succeed(entry.value)),
            );
      }
      const pending = asking.get(key);
      const shared = pending === undefined ? Option.none<Value>() : yield* Deferred.await(pending);
      return Option.isSome(shared) ? shared.value : yield* askAlone(key, nowMillis, ask, endOf);
    }),
  };
};

const applicationKey = (tenantId: string, storefrontAppId: string, channel: string) =>
  `${tenantId}\u0000${storefrontAppId}\u0000${channel}`;

/** Where an application stops being Current on its own: the shared answer ends there at the latest. */
const applicableUntilMillis = (answer: CurrentApplication): number =>
  Math.min(
    ...[answer.nextApplicabilityBoundary, answer.effectiveInterval.effectiveTo].flatMap((instant) =>
      instant === undefined ? [] : [DateTime.toEpochMillis(DateTime.makeUnsafe(instant))],
    ),
    Number.POSITIVE_INFINITY,
  );

/** The shared answers of one edge process, for the storefront search routes only. */
export const makeSearchReadShares = () => {
  const moduleStates = makeShelf<true>();
  const applications = makeShelf<CurrentApplication>();
  const delegations = makeShelf<{
    readonly delegation: StorefrontOwnerDelegation;
    readonly expiresAtEpochSeconds: number;
  }>();
  return {
    /** The Tenant's module state check, shared after it admitted the route. */
    moduleState: <Failure, Requirements>(
      tenantId: string,
      entrypointKey: string,
      nowMillis: number,
      check: Effect.Effect<void, Failure, Requirements>,
    ) =>
      moduleStates
        .share(
          `${tenantId}\u0000${entrypointKey}`,
          nowMillis,
          Effect.as(check, true as const),
          () => nowMillis + SEARCH_READ_SHARE_MILLIS,
        )
        .pipe(Effect.asVoid),
    /** The Current application, shared until it stops being applicable on its own, five seconds at most. */
    currentApplication: <Failure, Requirements>(
      scope: { readonly channel: string; readonly storefrontAppId: string; readonly tenantId: string },
      nowMillis: number,
      ask: Effect.Effect<CurrentApplication, Failure, Requirements>,
    ) =>
      applications.share(
        applicationKey(scope.tenantId, scope.storefrontAppId, scope.channel),
        nowMillis,
        ask,
        (answer) => Math.min(nowMillis + SEARCH_READ_SHARE_MILLIS, applicableUntilMillis(answer)),
      ),
    /**
     * The storefront search read assertion of one Storefront Client for one selling company and Storefront, shared
     * until `SEARCH_READ_ASSERTION_MARGIN_MILLIS` before it expires. Shell mints it at most that often per process.
     */
    searchDelegation: <Failure, Requirements>(
      key: string,
      nowMillis: number,
      issue: Effect.Effect<
        { readonly delegation: StorefrontOwnerDelegation; readonly expiresAtEpochSeconds: number },
        Failure,
        Requirements
      >,
    ) =>
      delegations
        .share(
          key,
          nowMillis,
          issue,
          ({ expiresAtEpochSeconds }) =>
            nowMillis +
            Math.min(SEARCH_READ_SHARE_MILLIS, Duration.toMillis(Duration.seconds(expiresAtEpochSeconds)) - nowMillis) -
            SEARCH_READ_ASSERTION_MARGIN_MILLIS,
        )
        .pipe(Effect.map(({ delegation }) => delegation)),
  };
};

type SearchReadSharesService = ReturnType<typeof makeSearchReadShares>;

export class SearchReadShares extends Context.Service<SearchReadShares, SearchReadSharesService>()(
  '@app/commerce-storefront-api/api/ingress/search-read-shares/SearchReadShares',
) {}

/** One set of shared search answers per edge process. */
export const SearchReadSharesLive = Layer.sync(SearchReadShares, () => makeSearchReadShares());
