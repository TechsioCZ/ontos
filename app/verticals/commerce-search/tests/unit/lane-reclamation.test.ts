/**
 * The reclamation of retired lanes, one lane at a time (#1703): a lane whose stored record does not decode or whose Core
 * step is refused is recorded on the lane with a growing backoff and never stops the other lanes of the pass, a lane
 * still backing off waits behind the due ones, and the next wake is the earliest retry or the follow-up of a lane that
 * is still deleting. The routines answer from memory; their SQL is proven on PostgreSQL by
 * `retired-lane-reclamation-postgres.test.ts`.
 */
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  makeInMemoryCoreSearchProjectionStore,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import { CoreSearchProjectionUnitSchema } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredRetireInput } from '@app/core-runtime/search/structured/contracts';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { DiscoveryLaneStores } from '../../src/projection/lane-build/core-store.ts';
import { RECLAMATION_BATCH, reclaimRetiredLanes, reclamationRetryMs } from '../../src/projection/lane-build/reclaim.ts';
import {
  discoveryGenerationReadRegistration,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { makeRunState } from '../../src/projection/run/run-state.ts';
import type { RunnerStore } from '../../src/projection/runner/run.ts';

const tenantId = 'c3948390-5bbc-464c-9d52-2507709eba16';
const seller = 'dbcf043e-eca2-43fa-9ac7-d2fd07481001';
const runnerId = 'reclamation-runner';
const malformed = '10000000-0000-4000-8000-000000000001';
const refused = '10000000-0000-4000-8000-000000000002';
const reclaimed = '10000000-0000-4000-8000-000000000003';
const waiting = '10000000-0000-4000-8000-000000000004';
const deleting = '10000000-0000-4000-8000-000000000005';
const emptyActive = {
  expectedActiveRevision: '1',
  expectedInvalidationRevision: '0',
  generationKey: '20000000-0000-4000-8000-000000000001',
  rebuildVersion: '3',
  state: 'EMPTY_ACTIVE',
};
/** A stored reclamation record as the column holds it, well formed or not. */
type StoredReclamation = Readonly<Record<string, string>> | null;
const row = (laneId: string, reclamation: StoredReclamation, failedAttempts: number, retryAtMs: string | null) => ({
  due: retryAtMs === null || Number(retryAtMs) <= 0,
  failedAttempts,
  laneId,
  reclamation,
  retryAtMs,
  sliceId: laneId.replace(/^1/u, '3'),
});

const isUnit = Schema.is(CoreSearchProjectionUnitSchema);
const nameOf = (sql: string) =>
  Object.values(runRoutines).find((routine) => new RegExp(`\\b${routine.name}\\b`, 'u').test(sql))?.name ?? 'unknown';

const unusedStore: RunnerStore = {
  acknowledge: () => Effect.die('unused'),
  claimLease: () => Effect.die('unused'),
  readRequests: () => Effect.die('unused'),
  release: () => Effect.die('unused'),
  rotateEnrollment: () => Effect.die('unused'),
};

const context = attestOutboxWorkerHandlerContext({
  ...discoveryProjectionWorker,
  attemptNumber: 1,
  claimId: seller,
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: discoveryGenerationReadRegistration.writerModuleKey,
  deliveryId: seller,
  domainEventId: seller,
  legalEntityScope: 'required',
  messageId: seller,
  tenantId,
  tenantSequenceNo: 1n,
});

/**
 * One reclamation pass over `lanes` as `read_retired_lanes` answers them: Core refuses the `refused` lane's unit and
 * still deletes for the `deleting` one. Answers the pass's wake with every routine call and every Core call.
 */
const pass = Effect.fnUntraced(function* pass(lanes: readonly ReturnType<typeof row>[]) {
  const dialect = new PgDialect();
  const routines: { readonly name: string; readonly params: readonly unknown[] }[] = [];
  const core: string[] = [];
  const answer = (name: string, params: readonly unknown[]): readonly object[] => {
    if (name === runRoutines.readRetiredLanes.name) {
      return lanes;
    }
    if (name === runRoutines.recordLaneReclamationAttempt.name) {
      const [failure, retryInMs] = params.slice(4);
      return [{ retryAtMs: failure === null ? null : String(retryInMs) }];
    }
    return name === runRoutines.writeLaneReclamation.name ? [{ applied: true }] : [];
  };
  const routineInvoker = scopedRoutineInvokerFromTransaction(
    (statement) => {
      const query = dialect.sqlToQuery(statement);
      const name = nameOf(query.sql);
      routines.push({ name, params: query.params });
      return Effect.succeed(answer(name, query.params));
    },
    { legalEntityId: seller, tenantId },
  );
  const stores: DiscoveryLaneStores['Service'] = {
    forRegistration: () => Effect.die('the reclamation opens no lane build store'),
    forRetirement: (registration) =>
      makeInMemoryCoreSearchCatchUp([registration]).pipe(
        Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([registration])),
        Effect.orDie,
        Effect.map(({ projectionStore, structuredStore }) => ({
          projection: {
            ...projectionStore,
            readGenerationForWorker: (input, worker) => {
              const sliceKey = isUnit(input) ? input.projection.sliceKey : 'unknown';
              core.push(`read:${sliceKey}`);
              return sliceKey === refused
                ? Effect.fail(
                    new CoreSearchProjectionInvalid({
                      code: 'core_search_projection_invalid',
                      reason: 'Discovery retirement requires a verified runner activation',
                    }),
                  )
                : projectionStore.readGenerationForWorker(input, worker);
            },
          },
          structured: {
            ...structuredStore,
            retireGenerations: ({ unit }: CoreSearchStructuredRetireInput) => {
              core.push(`retire:${unit.projection.sliceKey}`);
              return Effect.succeed({ deletedRows: 10, done: unit.projection.sliceKey !== deleting });
            },
          },
        })),
      ),
  };
  const scope = { legalEntityId: seller, routineInvoker, tenantId };
  const wake = yield* reclaimRetiredLanes(
    { context, runState: { forScope: makeRunState }, stores },
    { deadlineMs: Number.MAX_SAFE_INTEGER, runnerId, withLease: (work) => work(scope, unusedStore) },
  );
  return { core, routines, wake };
});

const attempts = (routines: readonly { readonly name: string; readonly params: readonly unknown[] }[]) =>
  routines.flatMap(({ name, params }) =>
    name === runRoutines.recordLaneReclamationAttempt.name ? [params.slice(3)] : [],
  );

it.effect('a lane that does not decode or that Core refuses backs off alone; the pass reclaims the others', () =>
  Effect.gen(function* independentLanes() {
    const { core, routines, wake } = yield* pass([
      row(malformed, { state: 'RESERVED' }, 3, null),
      row(refused, null, 2, null),
      row(reclaimed, emptyActive, 0, null),
      row(waiting, null, 5, '100000'),
    ]);
    // One bounded read with the runner's own batch size.
    expect(routines[0]).toEqual({
      name: runRoutines.readRetiredLanes.name,
      params: [tenantId, seller, runnerId, RECLAMATION_BATCH],
    });
    // The malformed lane never reaches Core; the refused lane stops at its first Core call; the next lane is reclaimed
    // all the same; the lane still backing off is not touched.
    expect(core).toEqual([`read:${refused}`, `retire:${reclaimed}`]);
    expect(
      routines.filter(({ name }) => name === runRoutines.writeLaneReclamation.name).map(({ params }) => params[3]),
    ).toEqual([reclaimed]);
    // Each failure is recorded on its own lane, its backoff doubling with the failures in a row before it.
    expect(attempts(routines)).toEqual([
      [malformed, 'MALFORMED_RECORD', reclamationRetryMs(3)],
      [refused, 'CORE_REFUSED', reclamationRetryMs(2)],
    ]);
    expect([reclamationRetryMs(0), reclamationRetryMs(2), reclamationRetryMs(3), reclamationRetryMs(40)]).toEqual([
      30_000, 120_000, 240_000, 3_600_000,
    ]);
    // The next turn is due when the earliest backoff ends: the waiting lane's, before both new ones.
    expect(wake).toEqual(Option.some(100_000));
  }),
);

it.effect('a lane that works again clears its failures and keeps the follow-up while it is still deleting', () =>
  Effect.gen(function* recovered() {
    const { core, routines, wake } = yield* pass([row(deleting, emptyActive, 4, null)]);
    expect(core).toEqual([`retire:${deleting}`]);
    expect(attempts(routines)).toEqual([[deleting, null, null]]);
    expect(wake).toEqual(Option.some(30_000));
    // Nothing retired is left: no wake at all.
    expect((yield* pass([])).wake).toEqual(Option.none());
  }),
);
