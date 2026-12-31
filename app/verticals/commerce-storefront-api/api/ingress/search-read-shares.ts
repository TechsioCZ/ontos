/**
 * What Guest storefront searches (`search.list`, `search.full`, `search.suggestions`) share across requests
 * in one edge process (owner decision of 11 December 2026, ADR-0034 and ADR-0039 decision 2): the module state of the
 * Tenant, the Current application of the Storefront and the storefront search read assertion of the Storefront Client
 * and selling company. Each is kept at most five seconds from the moment it was asked and only as a success; a refusal
 * or a failure is asked again by the next request. A Retail listing bypasses both held and in-flight answers for every
 * page.
 *
 * A suspended or retired Storefront, or a revoked client binding, still stops searching at the next request: Commerce
 * Search admits every search against Storefront Registry itself (its Guest admission, and the Registry generation it
 * is admitted under, which a revocation advances), so only the origin list the edge checks may lag the Registry by up
 * to five seconds.
 *
 * Every other read shares the Current application, and the name Shell shares its client's binding read under, too
 * (ADR-0034, 30 December 2026): there a suspension or a revoked binding may lag by the same five seconds. A change
 * asks both every time.
 */
import type { StorefrontOwnerDelegation } from '@app/commerce-storefront-api-contracts/channel-request';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { Clock, Context, DateTime, Deferred, Duration, Effect, Layer, Option, Predicate } from 'effect';
import type { Scope } from 'effect';

/** The longest a search route serves on a shared answer; the owner-approved revocation lag. */
const SEARCH_READ_SHARE_MILLIS = 5000;
/**
 * The part of a storefront search read assertion's life the edge leaves to Commerce Search, which may present it to
 * Shell again for the owners it asks while it answers.
 */
const SEARCH_READ_ASSERTION_MARGIN_MILLIS = 2000;
/** An assertion states its times in whole seconds, so it may have begun up to one second before it was asked for. */
const ISSUE_SECOND_MILLIS = 1000;
/** How long the database second learned from Shell is carried on: longer than any share of an answer it came with. */
const DATABASE_SECOND_REUSE_SECONDS = 60;
/** How many shared answers one process keeps before it drops the expired ones. */
const SWEEP_SIZE = 1024;

/** An answer the edge could not get (a 5xx problem), as opposed to a refusal. */
const isOutage = <Failure>(failure: Failure): boolean =>
  Predicate.hasProperty(failure, 'status') && Predicate.isNumber(failure.status) && failure.status >= 500;

/** A renewal still unanswered when the answer it renews ends: the edge got no answer in time, an outage. */
const renewalOutlivedHold = { _tag: 'RenewalOutlivedHold', status: 504 } as const;

type CurrentApplication = Extract<CurrentStorefrontApplicationResponse, { readonly outcome: 'CURRENT' }>;

interface Held<Value> {
  armed: boolean;
  readonly endsAtMillis: number;
  readonly renewAtMillis: number;
  readonly value: Value;
}

/**
 * Shared answers by key. An answer is asked once at a time per key. While none is held, the requests wait for the one
 * being asked, and each asks itself only when that one failed: only a cold key (the first request, or the first after
 * a whole hold without a request) makes a request wait for an owner. While one is held, every request takes it, and
 * the first in the second half of its hold starts its renewal in the background (`renew`), which no request waits
 * for: a renewal outlives the request that started it, so it takes nothing of that request's own, and it ends with the
 * answer it renews at the latest. A renewed success replaces the held answer; a refusal drops it, so the next request
 * asks and is answered the refusal; an outage keeps it until its end. A failure is never kept, and nothing is served
 * past the end its ask gave it.
 */
const makeShelf = <Value>(renewals: Scope.Scope) => {
  const held = new Map<string, Held<Value>>();
  const asking = new Map<string, Deferred.Deferred<boolean>>();
  const keep = (key: string, value: Value, endsAtMillis: number, askedAtMillis: number) => {
    if (held.size >= SWEEP_SIZE) {
      for (const [candidate, entry] of held) {
        if (entry.endsAtMillis <= askedAtMillis) {
          held.delete(candidate);
        }
      }
    }
    held.set(key, {
      armed: false,
      endsAtMillis,
      renewAtMillis: askedAtMillis + Math.max(0, endsAtMillis - askedAtMillis) / 2,
      value,
    });
  };
  /** Asks for `key` as the one request doing so, keeping a success until `endOf` says it ends. */
  const askAlone = <Failure, Requirements>(
    key: string,
    askedAtMillis: number,
    ask: Effect.Effect<Value, Failure, Requirements>,
    endOf: (value: Value, started: number) => number,
  ) => {
    const answered = Deferred.makeUnsafe<boolean>();
    asking.set(key, answered);
    return ask.pipe(
      Effect.tap((value) => Effect.sync(() => keep(key, value, endOf(value, askedAtMillis), askedAtMillis))),
      Effect.tapError((failure) =>
        Effect.sync(() => {
          if (!isOutage(failure)) {
            held.delete(key);
          }
        }),
      ),
      Effect.ensuring(Effect.sync(() => asking.delete(key)).pipe(Effect.andThen(Deferred.succeed(answered, true)))),
    );
  };
  /**
   * A renewal in the background, bounded by the end of the answer it renews (`heldUntilMillis`), which is also the
   * deadline it states onward: past that end the next request asks itself instead of waiting for it. One that has not
   * answered by then is an outage. Its failure is no request's answer; an outage is logged, without its cause.
   */
  const renewAlone = <Failure, Requirements>(
    key: string,
    askedAtMillis: number,
    heldUntilMillis: number,
    renew: Effect.Effect<Value, Failure, Requirements>,
    endOf: (value: Value, started: number) => number,
  ) =>
    askAlone(
      key,
      askedAtMillis,
      renew.pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(Math.max(0, heldUntilMillis - askedAtMillis)),
          orElse: () => Effect.fail(renewalOutlivedHold),
        }),
        Effect.updateService(RequestDeadline, () => Option.some(heldUntilMillis)),
      ),
      endOf,
    ).pipe(
      Effect.tapError((failure) =>
        isOutage(failure)
          ? Effect.logWarning('A shared storefront search answer could not be renewed; the held one serves to its end')
          : Effect.void,
      ),
      Effect.ignore,
    );
  return {
    share: Effect.fnUntraced(function* share<Failure, Requirements, RenewFailure, RenewRequirements>(
      key: string,
      nowMillis: number,
      ask: Effect.Effect<Value, Failure, Requirements>,
      renew: Effect.Effect<Value, RenewFailure, RenewRequirements>,
      endOf: (value: Value, started: number) => number,
      schedule = false,
    ): Effect.fn.Return<Value, Failure, Requirements | RenewRequirements> {
      const now = Math.max(nowMillis, yield* Clock.currentTimeMillis);
      const entry = held.get(key);
      // Only real traffic arms a single follow-up. Leave 1.5s for the two sequential exchanges;
      // the new five seconds start at the actual refresh ask, never its completion.
      const arm = (answer: Held<Value>) => {
        if (answer.armed || answer.endsAtMillis <= now) {
          return Effect.void;
        }
        answer.armed = true;
        return Effect.gen(function* refreshAdmission() {
          const delay = answer.endsAtMillis - 1500 - (yield* Clock.currentTimeMillis);
          if (delay > 0) {
            yield* Effect.sleep(delay);
          }
          const start = yield* Clock.currentTimeMillis;
          if (held.get(key) === answer && start < answer.endsAtMillis && !asking.has(key)) {
            yield* renewAlone(key, start, answer.endsAtMillis, renew, endOf);
          }
        }).pipe(Effect.forkIn(renewals), Effect.asVoid);
      };
      if (entry !== undefined && now < entry.endsAtMillis) {
        if (schedule) {
          yield* arm(entry);
        } else if (now >= entry.renewAtMillis && !asking.has(key)) {
          yield* Effect.forkIn(renewAlone(key, now, entry.endsAtMillis, renew, endOf), renewals);
        }
        return entry.value;
      }
      const pending = asking.get(key);
      if (pending === undefined) {
        const value = yield* askAlone(key, now, ask, endOf);
        const saved = held.get(key);
        if (schedule && saved !== undefined && saved.value === value) {
          yield* arm(saved);
        }
        return value;
      }
      // A wake-up is not authorization: check the current answer and its deadline again.
      yield* Deferred.await(pending);
      return yield* share(key, nowMillis, ask, renew, endOf, schedule);
    }),
  };
};

/** Where an application stops being Current on its own: the shared answer ends there at the latest. */
const applicableUntilMillis = (answer: CurrentApplication): number =>
  Math.min(
    ...[answer.nextApplicabilityBoundary, answer.effectiveInterval.effectiveTo].flatMap((instant) =>
      instant === undefined ? [] : [DateTime.toEpochMillis(DateTime.makeUnsafe(instant))],
    ),
    Number.POSITIVE_INFINITY,
  );

interface IssuedSearchDelegation {
  readonly delegation: StorefrontOwnerDelegation;
  /** How long the assertion lives from its issue. The edge has no database clock to measure its end with. */
  readonly lifeSeconds: number;
}

/** The latest second Shell's database can have been in when it answered an exchange this process started at `askedAtNanos`. */
interface DatabaseSecondBound {
  readonly askedAtNanos: bigint;
  readonly latestSecond: number;
}

/**
 * The shared answers of one edge process. Each is asked by the request that
 * needs it (`ask`) and renewed off every request (`renew`), in `renewals`, which ends with the process.
 */
export const makeSearchReadShares = (renewals: Scope.Scope) => {
  const moduleStates = makeShelf<true>(renewals);
  const applications = makeShelf<CurrentApplication>(renewals);
  const delegations = makeShelf<IssuedSearchDelegation>(renewals);
  type Admission = CurrentApplication & { readonly storefrontRequest: string };
  const admissions = makeShelf<Admission>(renewals);
  let databaseSecond: DatabaseSecondBound | undefined;
  return {
    /** Keeps what the newest search read assertion says about the clock of the database that issued it. */
    observeDatabaseSecond: (bound: DatabaseSecondBound) =>
      Effect.sync(() => {
        databaseSecond = bound;
      }),
    /**
     * The second the database that issues assertions is in at the latest, learned from Shell's own answers and carried
     * on by the monotonic clock. None before the first shared assertion: until then nothing is answered from a share
     * of one, so Shell itself judges every token presented here before an owner answers.
     */
    latestDatabaseSecond: Clock.monotonicTimeNanos.pipe(
      Effect.map((nanos) =>
        Option.fromUndefinedOr(databaseSecond).pipe(
          Option.map(({ askedAtNanos, latestSecond }) => ({
            elapsed: Duration.toSeconds(Duration.nanos(nanos - askedAtNanos)),
            latestSecond,
          })),
          Option.filter(({ elapsed }) => elapsed < DATABASE_SECOND_REUSE_SECONDS),
          Option.map(({ elapsed, latestSecond }) => latestSecond + elapsed),
        ),
      ),
    ),
    /** Publish the Shell binding name only with the Current answer it authorized. */
    admission: <Failure, Requirements, RenewFailure, RenewRequirements>(
      key: string,
      nowMillis: number,
      ask: Effect.Effect<Admission, Failure, Requirements>,
      renew: Effect.Effect<Admission, RenewFailure, RenewRequirements>,
    ) =>
      admissions.share(
        key,
        nowMillis,
        ask,
        renew,
        (answer, started) => Math.min(started + SEARCH_READ_SHARE_MILLIS, applicableUntilMillis(answer)),
        true,
      ),
    /** The Tenant's module state check, shared after it admitted the route; the check holds no request state. */
    moduleState: <Failure, Requirements>(
      tenantId: string,
      entrypointKey: string,
      nowMillis: number,
      check: Effect.Effect<void, Failure, Requirements>,
    ) => {
      const admitted = Effect.as(check, true as const);
      return moduleStates
        .share(
          `${tenantId}\u0000${entrypointKey}`,
          nowMillis,
          admitted,
          admitted,
          () => nowMillis + SEARCH_READ_SHARE_MILLIS,
        )
        .pipe(Effect.asVoid);
    },
    /** The Current application asked for one admitted client and Channel (`key`), shared until it stops being applicable on its own, five seconds at most. */
    currentApplication: <Failure, Requirements, RenewFailure, RenewRequirements>(
      key: string,
      nowMillis: number,
      ask: Effect.Effect<CurrentApplication, Failure, Requirements>,
      renew: Effect.Effect<CurrentApplication, RenewFailure, RenewRequirements>,
    ) =>
      applications.share(key, nowMillis, ask, renew, (answer) =>
        Math.min(nowMillis + SEARCH_READ_SHARE_MILLIS, applicableUntilMillis(answer)),
      ),
    /**
     * The storefront search read assertion of one Storefront Client for one selling company and Storefront, shared
     * until `SEARCH_READ_ASSERTION_MARGIN_MILLIS` before it expires, counted from the moment it was asked for. Shell mints it at most that often per process.
     */
    searchDelegation: <Failure, Requirements, RenewFailure, RenewRequirements>(
      key: string,
      nowMillis: number,
      issue: Effect.Effect<IssuedSearchDelegation, Failure, Requirements>,
      renew: Effect.Effect<IssuedSearchDelegation, RenewFailure, RenewRequirements>,
    ) =>
      delegations
        .share(
          key,
          nowMillis,
          issue,
          renew,
          ({ lifeSeconds }, startedAtMillis) =>
            startedAtMillis +
            Math.min(SEARCH_READ_SHARE_MILLIS, Duration.toMillis(Duration.seconds(lifeSeconds))) -
            SEARCH_READ_ASSERTION_MARGIN_MILLIS -
            ISSUE_SECOND_MILLIS,
        )
        .pipe(Effect.map(({ delegation }) => delegation)),
  };
};

type SearchReadSharesService = ReturnType<typeof makeSearchReadShares>;

export class SearchReadShares extends Context.Service<SearchReadShares, SearchReadSharesService>()(
  '@app/commerce-storefront-api/api/ingress/search-read-shares/SearchReadShares',
) {}

/** One set of shared search answers per edge process; their renewals end with it. */
export const SearchReadSharesLive = Layer.effect(
  SearchReadShares,
  Effect.scope.pipe(Effect.map((renewals) => makeSearchReadShares(renewals))),
);
