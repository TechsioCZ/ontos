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
type LaneInput = Pick<
  Input,
  'tenantId' | 'legalEntityId' | 'languageTag' | 'marketId' | 'storefrontAppId' | 'projectionRevision'
> & { readonly admin: Statement.Constructor };
const servingLane = (input: LaneInput, lock: string) => input.admin<{ readonly pid: number }>`
  select pg_backend_pid() as pid from commerce_search.discovery_slices s
  join commerce_search.slice_lanes l on l.tenant_id=s.tenant_id and l.slice_id=s.slice_id and l.lane_id=s.serving_lane_id
  where s.tenant_id=${input.tenantId} and s.selling_legal_entity_id=${input.legalEntityId}
    and s.storefront_app_id=${input.storefrontAppId} and s.market_id=${input.marketId}
    and s.language_tag=${input.languageTag} and s.channel='B2C' and s.subject_class='GUEST'
    and s.state='ACTIVE' and l.state='SERVING'
    and l.lane_id::text || ':' || l.seal_revision::text || ':' || l.core_active_revision::text || ':' ||
      l.core_invalidation_revision::text = ${input.projectionRevision}
  ${input.admin.literal(lock)}`;
// Pin only this disposable fixture's existing serving lane. FK key-share checks remain compatible.
export const discoveryLaneLock = (input: LaneInput) => servingLane(input, 'for share of l');
/** The same lane, read without a lock, so it never queues behind a waiting successor: does it still serve as held? */
export const discoveryLaneServing = (input: LaneInput) => servingLane(input, '');
interface Waiter {
  readonly pid: number;
  readonly started: string;
  readonly successor: boolean;
}
// PostgreSQL copies backend states and queries once, while lock waits are read live. So first find who waits for the
// holder, then read what it executes, then confirm that it still waits. Reading activity first reports a successor that
// queues in between under its previous statement. The lock wait itself comes from the lock manager: `wait_event` is
// published only after the backend has queued.
const blocked = (admin: Statement.Constructor, holder: number) => admin`
  with queued as materialized (
    select l.pid, h.holder from (select ${holder}::integer as holder) h
    join pg_locks l on not l.granted and l.pid <> pg_backend_pid() and h.holder=any(pg_blocking_pids(l.pid))
  )
  select a.pid, a.query_start::text as started,
    a.state='active' and strpos(a.query, '"commerce_search"."commerce_search_stage_lane_successor"(') > 0 as successor
  from queued q cross join lateral pg_stat_get_activity(q.pid) a
  where a.datid=(select oid from pg_database where datname=current_database()) and a.backend_type='client backend'
    and q.holder=any(pg_blocking_pids(a.pid))`;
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
 * Hold a REBUILD of the serving lane exactly where its staged successor waits to go live, start `during` there, then fail
 * that switch once and let it go live. Unlike the interruption above it does not prove the lane's generation history,
 * so it also holds a lane that has been rebuilt before. Answers the serving revision after the rebuild went live.
 *
 * The waiting staging statement keeps the seller's runner and the lane's slice locked, as it does for its few
 * milliseconds in production, and Core cancels it after its statement timeout. Work that serializes with it, such as a
 * configuration activation, may queue behind it. Either way, once `during` completed or queued, the fixture cancels the
 * still waiting staging statement: the switch fails and rolls back, the lane keeps serving its previous generation and
 * a queued activation goes on. `rolledBack` runs in that state, proven before and after by the lane still serving at
 * the held revision. Only then is the lane released, and the worker's own retry of the same request goes live.
 */
export const holdDiscoveryReplacement = Effect.fn('Discovery.holdReplacement')(function* holdReplacement<R, F>(
  input: Input,
  during: Effect.Effect<void, Error, R>,
  rolledBack: Effect.Effect<void, Error, F>,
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
  const stillServing = discoveryLaneServing(input).pipe(
    Effect.mapError(() => failure('serving lane unreadable')),
    Effect.flatMap((rows) =>
      rows.length === 1 ? Effect.void : Effect.fail(failure('the lane left its held revision before the release')),
    ),
  );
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
      const running = yield* Effect.forkChild(during);
      const queued = behindStage(input.admin, waiter.pid).pipe(
        Effect.mapError(waiterUnavailable),
        Effect.repeat({
          schedule: Schedule.spaced('50 millis'),
          until: (rows) => rows.length > 0,
        }),
      );
      yield* Effect.raceFirst(Fiber.join(running), Effect.asVoid(queued));
      // The same staged successor must still be waiting, and the cancellation revalidates it: nothing went live.
      const cancelled = yield* discoveryCancel(input.admin, holder, waiter).pipe(
        Effect.mapError(() => failure('cancellation unavailable')),
      );
      if (cancelled.length !== 1 || cancelled[0]?.cancelled !== true) {
        return yield* Effect.fail(failure('the staged successor stopped waiting while held'));
      }
      yield* Fiber.join(running);
      yield* stillServing;
      yield* rolledBack;
      yield* stillServing;
      yield* Fiber.interrupt(lock);
      return yield* Effect.void;
    }),
  );
  if (idle.projectionRevision === input.projectionRevision) {
    return yield* Effect.fail(failure('the held rebuild never went live'));
  }
  return idle.projectionRevision;
}, Effect.scoped);
