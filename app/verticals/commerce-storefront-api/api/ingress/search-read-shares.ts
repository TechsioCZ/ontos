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
import { Context, DateTime, Duration, Effect, Layer } from 'effect';

/** The longest a search route serves on a shared answer; the owner-approved revocation lag. */
const SEARCH_READ_SHARE_MILLIS = 5000;
/**
 * The part of a storefront search read assertion's life the edge leaves to Commerce Search, which may present it to
 * Shell again for the owners it asks while it answers.
 */
const SEARCH_READ_ASSERTION_MARGIN_MILLIS = 2000;
/** How many shared answers one process keeps before it drops the expired ones. */
const SWEEP_SIZE = 1024;

type CurrentApplication = Extract<CurrentStorefrontApplicationResponse, { readonly outcome: 'CURRENT' }>;

interface Held<Value> {
  readonly expiresAtMillis: number;
  readonly value: Value;
}

const makeShelf = <Value>() => {
  const held = new Map<string, Held<Value>>();
  return {
    drop: (key: string) => {
      held.delete(key);
    },
    get: (key: string, nowMillis: number): Value | undefined => {
      const entry = held.get(key);
      return entry === undefined || entry.expiresAtMillis <= nowMillis ? undefined : entry.value;
    },
    set: (key: string, value: Value, expiresAtMillis: number, nowMillis: number) => {
      if (held.size >= SWEEP_SIZE) {
        for (const [candidate, entry] of held) {
          if (entry.expiresAtMillis <= nowMillis) {
            held.delete(candidate);
          }
        }
      }
      held.set(key, { expiresAtMillis, value });
    },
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
  const delegations = makeShelf<StorefrontOwnerDelegation>();
  return {
    /** The Tenant's module state check, shared after it admitted the route. */
    moduleState: <Failure, Requirements>(
      tenantId: string,
      entrypointKey: string,
      nowMillis: number,
      check: Effect.Effect<void, Failure, Requirements>,
    ) => {
      const key = `${tenantId}\u0000${entrypointKey}`;
      return moduleStates.get(key, nowMillis) === undefined
        ? check.pipe(
            Effect.tap(() =>
              Effect.sync(() => moduleStates.set(key, true, nowMillis + SEARCH_READ_SHARE_MILLIS, nowMillis)),
            ),
          )
        : Effect.void;
    },
    /** The Current application, shared until it stops being applicable on its own, five seconds at most. */
    currentApplication: Effect.fnUntraced(function* currentApplication<Failure, Requirements>(
      scope: { readonly channel: string; readonly storefrontAppId: string; readonly tenantId: string },
      nowMillis: number,
      ask: Effect.Effect<CurrentApplication, Failure, Requirements>,
    ) {
      const key = applicationKey(scope.tenantId, scope.storefrontAppId, scope.channel);
      const held = applications.get(key, nowMillis);
      if (held !== undefined) {
        return held;
      }
      const answer = yield* ask;
      applications.set(
        key,
        answer,
        Math.min(nowMillis + SEARCH_READ_SHARE_MILLIS, applicableUntilMillis(answer)),
        nowMillis,
      );
      return answer;
    }),
    /**
     * The storefront search read assertion of one Storefront Client for one selling company and Storefront, shared
     * until `SEARCH_READ_ASSERTION_MARGIN_MILLIS` before it expires. Shell mints it at most that often per process.
     */
    searchDelegation: Effect.fnUntraced(function* searchDelegation<Failure, Requirements>(
      key: string,
      nowMillis: number,
      issue: Effect.Effect<
        { readonly delegation: StorefrontOwnerDelegation; readonly expiresAtEpochSeconds: number },
        Failure,
        Requirements
      >,
    ) {
      const held = delegations.get(key, nowMillis);
      if (held !== undefined) {
        return held;
      }
      const { delegation, expiresAtEpochSeconds } = yield* issue;
      const life = Math.min(
        SEARCH_READ_SHARE_MILLIS,
        Duration.toMillis(Duration.seconds(expiresAtEpochSeconds)) - nowMillis,
      );
      if (life > SEARCH_READ_ASSERTION_MARGIN_MILLIS) {
        delegations.set(key, delegation, nowMillis + life - SEARCH_READ_ASSERTION_MARGIN_MILLIS, nowMillis);
      }
      return delegation;
    }),
  };
};

type SearchReadSharesService = ReturnType<typeof makeSearchReadShares>;

export class SearchReadShares extends Context.Service<SearchReadShares, SearchReadSharesService>()(
  '@app/commerce-storefront-api/api/ingress/search-read-shares/SearchReadShares',
) {}

/** One set of shared search answers per edge process. */
export const SearchReadSharesLive = Layer.sync(SearchReadShares, () => makeSearchReadShares());
