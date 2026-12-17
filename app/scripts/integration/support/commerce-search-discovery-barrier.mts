import { isDeepStrictEqual } from 'node:util';
import type { PgClient } from '@effect/sql-pg';
import { Deferred, Effect, Fiber, Schedule } from 'effect';
import type { HttpClient } from 'effect/http';
import type { Statement } from 'effect/sql';
import { observeDiscoveryStage, verifyDiscoveryResumed } from './commerce-search-discovery-stage.mts';
import { runDiscoveryCycleAround, runDiscoveryReplacementCycle } from './commerce-search-discovery-runner-cycle.mts';

type Input = Parameters<typeof runDiscoveryReplacementCycle>[0] & {
  readonly admin: PgClient.PgClient;
  readonly projectionRevision: string;
};
const failure = (reason: string) => new Error(`Discovery staged replacement: ${reason}`);
const waiterUnavailable = () => failure('waiter unavailable');
// Pin only this disposable fixture's existing serving lane. FK key-share checks remain compatible.
export const discoveryLaneLock = (
  input: Pick<
    Input,
    'tenantId' | 'legalEntityId' | 'languageTag' | 'marketId' | 'storefrontAppId' | 'projectionRevision'
  > & { readonly admin: Statement.Constructor },
) => input.admin<{ readonly pid: number }>`
  select pg_backend_pid() as pid from commerce_search.discovery_slices s
  join commerce_search.slice_lanes l on l.tenant_id=s.tenant_id and l.slice_id=s.slice_id and l.lane_id=s.serving_lane_id
  where s.tenant_id=${input.tenantId} and s.selling_legal_entity_id=${input.legalEntityId}
    and s.storefront_app_id=${input.storefrontAppId} and s.market_id=${input.marketId}
    and s.language_tag=${input.languageTag} and s.channel='B2C' and s.subject_class='GUEST'
    and s.state='ACTIVE' and l.state='SERVING'
    and l.lane_id::text || ':' || l.seal_revision::text || ':' || l.core_active_revision::text || ':' ||
      l.core_invalidation_revision::text = ${input.projectionRevision}
  for share of l`;
interface Waiter {
  readonly pid: number;
  readonly started: string;
  readonly successor: boolean;
}
const blocked = (admin: Statement.Constructor, holder: number) => admin`
  select pid, query_start::text as started,
    state='active' and wait_event_type='Lock' and strpos(query, '"commerce_search"."commerce_search_stage_lane_successor"(') > 0 as successor
  from pg_stat_activity where datname=current_database() and backend_type='client backend'
    and pid <> pg_backend_pid() and ${holder}::integer=any(pg_blocking_pids(pid))`;
export const discoveryWaiter = (admin: Statement.Constructor, holder: number) =>
  admin<Waiter>`select * from (${blocked(admin, holder)}) w limit 2`;
// Revalidate the exact execution and sole blocker relationship in the cancellation statement itself.
export const discoveryCancel = (admin: Statement.Constructor, holder: number, waiter: Waiter) => admin<{
  readonly cancelled: boolean;
}>`
  with waiting as materialized (${blocked(admin, holder)})
  select pg_cancel_backend(pid) as cancelled from waiting
  where pid=${waiter.pid}::integer and started=${waiter.started} and successor and (select count(*) from waiting)=1`;
export const checkDiscoveryWaiter = (rows: readonly Waiter[]) => {
  const [waiter] = rows;
  if (rows.length === 0) {
    return Effect.succeed(null);
  }
  return rows.length === 1 &&
    waiter?.successor === true &&
    Number.isSafeInteger(waiter.pid) &&
    waiter.pid > 0 &&
    waiter.started.length > 0
    ? Effect.succeed(waiter)
    : Effect.fail(failure('unexpected waiter'));
};
const interruptSuccessor = Effect.fnUntraced(function* interruptSuccessor(input: Input, holder: number) {
  const { admin } = input;
  const waiter = yield* discoveryWaiter(admin, holder).pipe(
    Effect.mapError(waiterUnavailable),
    Effect.flatMap(checkDiscoveryWaiter),
    Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (row) => row !== null }),
    Effect.timeoutOrElse({ duration: '45 seconds', orElse: () => Effect.fail(failure('no staged successor')) }),
  );
  if (waiter === null) {
    return yield* Effect.fail(failure('missing successor waiter'));
  }
  const stage = yield* observeDiscoveryStage(input);
  const rows = yield* discoveryCancel(admin, holder, waiter).pipe(
    Effect.mapError(() => failure('cancellation unavailable')),
  );
  if (rows.length !== 1 || rows[0]?.cancelled !== true) {
    return yield* Effect.fail(failure('successor no longer blocked'));
  }
  return stage;
});
export const interruptDiscoveryReplacement = Effect.fn('Discovery.interruptReplacement')(function* interrupt(
  input: Input,
  probe: Effect.Effect<void, Error, HttpClient.HttpClient>,
) {
  const held = yield* Deferred.make<number>();
  const lock = yield* input.admin
    .withTransaction(
      Effect.gen(function* hold() {
        const rows = yield* discoveryLaneLock(input);
        const [row] = rows;
        if (rows.length !== 1 || row === undefined) {
          return yield* Effect.fail(failure('missing lane'));
        }
        yield* Deferred.succeed(held, row.pid);
        return yield* Effect.never;
      }),
    )
    .pipe(
      Effect.mapError(() => failure('lane lock unavailable')),
      Effect.forkScoped,
    );
  const holder = yield* Effect.raceFirst(Deferred.await(held), Fiber.join(lock));
  const { projectionRevision, stage } = yield* runDiscoveryReplacementCycle(
    input,
    interruptSuccessor(input, holder),
    (failed) =>
      Effect.gen(function* duringFailure() {
        const verify = Effect.gen(function* unchanged() {
          const current = yield* observeDiscoveryStage(input);
          if (!isDeepStrictEqual(current, failed)) {
            yield* Effect.fail(failure('stage changed before retry'));
          }
        });
        yield* verify;
        yield* probe;
        yield* verify;
        yield* Fiber.interrupt(lock);
      }),
  );
  yield* verifyDiscoveryResumed(input, stage, projectionRevision);
  return projectionRevision;
}, Effect.scoped);

// Backends queued behind the staging statement itself, not behind the fixture's lane lock.
const behindStage = (admin: Statement.Constructor, stage: number) => admin<{ readonly pid: number }>`
  select pid from pg_stat_activity where datname=current_database() and backend_type='client backend'
    and pid <> pg_backend_pid() and ${stage}::integer=any(pg_blocking_pids(pid))`;

/**
 * Hold a REBUILD of the serving lane exactly where its staged successor waits to go live, start `during` there, then let
 * it go live. Unlike the interruption above it neither cancels nor proves the lane's generation history, so it also
 * holds a lane that has been rebuilt before. Answers the serving revision after the rebuild went live.
 *
 * The waiting staging statement keeps the seller's runner and the lane's slice locked, as it does for its few
 * milliseconds in production, and Core cancels it after its statement timeout. Work that serializes with it, such as a
 * configuration activation, may queue behind it: the hold then ends while the successor still waits, the staging
 * commits and `during` completes after it. Otherwise `during` completes while the successor still waits.
 */
export const holdDiscoveryReplacement = Effect.fn('Discovery.holdReplacement')(function* holdReplacement<R>(
  input: Input,
  during: Effect.Effect<void, Error, R>,
) {
  const held = yield* Deferred.make<number>();
  const lock = yield* input.admin
    .withTransaction(
      Effect.gen(function* hold() {
        const rows = yield* discoveryLaneLock(input);
        const [row] = rows;
        if (rows.length !== 1 || row === undefined) {
          return yield* Effect.fail(failure('missing lane'));
        }
        yield* Deferred.succeed(held, row.pid);
        return yield* Effect.never;
      }),
    )
    .pipe(
      Effect.mapError(() => failure('lane lock unavailable')),
      Effect.forkScoped,
    );
  const holder = yield* Effect.raceFirst(Deferred.await(held), Fiber.join(lock));
  const { idle } = yield* runDiscoveryCycleAround(
    input,
    Effect.gen(function* whileHeld() {
      const waiter = yield* discoveryWaiter(input.admin, holder).pipe(
        Effect.mapError(waiterUnavailable),
        Effect.flatMap(checkDiscoveryWaiter),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (row) => row !== null }),
        Effect.timeoutOrElse({ duration: '45 seconds', orElse: () => Effect.fail(failure('no staged successor')) }),
      );
      if (waiter === null) {
        return yield* Effect.fail(failure('missing successor waiter'));
      }
      // The same staged successor must still be waiting: nothing went live before the hold ends.
      const stillWaiting = discoveryWaiter(input.admin, holder).pipe(
        Effect.mapError(waiterUnavailable),
        Effect.flatMap(checkDiscoveryWaiter),
        Effect.flatMap((still) =>
          still?.pid === waiter.pid && still.started === waiter.started
            ? Effect.void
            : Effect.fail(failure('the staged successor stopped waiting while held')),
        ),
      );
      const running = yield* Effect.forkChild(during);
      const queued = behindStage(input.admin, waiter.pid).pipe(
        Effect.mapError(waiterUnavailable),
        Effect.repeat({
          schedule: Schedule.spaced('50 millis'),
          until: (rows) => rows.length > 0,
        }),
      );
      const first = yield* Effect.raceFirst(
        Fiber.join(running).pipe(Effect.as('completed' as const)),
        queued.pipe(Effect.as('queued' as const)),
      );
      yield* stillWaiting;
      yield* Fiber.interrupt(lock);
      if (first === 'queued') {
        yield* Fiber.join(running);
      }
      return yield* Effect.void;
    }),
  );
  if (idle.projectionRevision === input.projectionRevision) {
    return yield* Effect.fail(failure('the held rebuild never went live'));
  }
  return idle.projectionRevision;
}, Effect.scoped);
