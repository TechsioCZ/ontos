// How long, and with how many connections, bulk imports wait for the Tenant row. PostgreSQL's side of the queue, its
// order and its rows, is proven by tests/integration/bulk-import-queue.test.ts.
import { Cause, Deferred, Effect, Exit, Fiber, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import authorizationCatalog from '../../../../topology/authorization-catalog.json' with { type: 'json' };
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  BULK_IMPORT_WAIT_MS,
  BULK_IMPORT_WORKLOADS,
  openBulkImportQueue,
} from '../../src/actions/bulk-import-queue.ts';
import { WorkloadKeySchema } from '../../src/authorization/access-declaration.ts';
import { openBulkImportPlaces } from '../../src/db/bulk-import-places.ts';
import { makeTestDatabase } from '../support/database.ts';

const accessWorkload = {
  reason: 'Imports stock',
  workloads: [WorkloadKeySchema.make('commerce.inventory.source-write')],
} as const;
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:import:run:1',
    authMethod: 'system',
    principalId: '10000000-0000-4000-8000-000000000001',
    tenantId: '20000000-0000-4000-8000-000000000001',
  }),
  correlationId: 'import',
};
const timedOut = <Value, Failure>(exit: Exit.Exit<Value, Failure>) =>
  Exit.isFailure(exit) &&
  Option.exists(Cause.findErrorOption(exit.cause), Predicate.isTagged('ModuleStateCheckUnavailableError'));

it('every listed workload is a published one', () => {
  const catalog = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(authorizationCatalog);
  for (const workload of BULK_IMPORT_WORKLOADS) {
    expect(catalog).toContain(`"${workload}"`);
  }
});

it.effect('a company holds one connection, all companies two, and a customer needs none of their places', () =>
  Effect.gen(function* fewConnections() {
    const places = openBulkImportPlaces();
    const open: string[] = [];
    /** Starts one import, in an Action runtime of its own, that ends with its `release`. */
    const start = Effect.fnUntraced(function* startImport(tenantId: string) {
      const release = yield* Deferred.make<null>();
      const turn = yield* openBulkImportQueue(places)(accessWorkload, { ...scope, tenantId });
      const run = yield* turn
        .connect(Effect.sync(() => open.push(tenantId)).pipe(Effect.andThen(Deferred.await(release))))
        .pipe(Effect.forkChild({ startImmediately: true }));
      return { release, run };
    });
    const imports = yield* Effect.forEach(['a', 'a', 'a', 'b', 'c', 'b'], start);
    // The first company's queue keeps no place from the second one.
    expect(open).toEqual(['a', 'b']);
    const customer = yield* openBulkImportQueue(places)(
      { reason: 'Orders', workloads: [WorkloadKeySchema.make('demo.storefront-client')] },
      scope,
    );
    expect(yield* customer.connect(Effect.succeed('ordered'))).toBe('ordered');
    yield* Effect.forEach(imports, ({ release }) => Deferred.succeed(release, null), { discard: true });
    yield* Effect.forEach(imports, ({ run }) => Fiber.join(run), { discard: true });
    expect(open.toSorted()).toEqual(['a', 'a', 'a', 'b', 'b', 'c']);
  }),
);

it.effect('waiting for a connection, for the turn and for the row shares one limit of 15 seconds', () =>
  Effect.gen(function* oneLimit() {
    const deadlines: string[] = [];
    const database = yield* makeTestDatabase((text, values) => {
      if (text.includes("set_config('statement_timeout'")) {
        deadlines.push(String(values[0]));
      }
      return text.includes('pg_advisory_xact_lock')
        ? Effect.sleep('5 seconds').pipe(Effect.as([]))
        : Effect.succeed([]);
    });
    const turnOf = openBulkImportQueue(openBulkImportPlaces());
    const busy = yield* turnOf(accessWorkload, scope).pipe(
      Effect.flatMap((turn) => turn.connect(Effect.sleep('4 seconds'))),
      Effect.forkChild({ startImmediately: true }),
    );
    const turn = yield* turnOf(accessWorkload, scope);
    const write = yield* turn
      .connect(database.transaction((transaction) => turn.lockTenant(transaction, Effect.succeed('locked'))))
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust('4 seconds');
    yield* TestClock.adjust('5 seconds');
    expect(yield* Fiber.join(write)).toBe('locked');
    yield* Fiber.join(busy);
    expect(deadlines).toEqual(['11000', '6000']);
  }),
);

it.effect('an import that waited too long or was interrupted gives its place away and starts nothing', () =>
  Effect.gen(function* givesItsPlaceAway() {
    const turnOf = openBulkImportQueue(openBulkImportPlaces());
    const release = yield* Deferred.make<null>();
    const connect = <Value>(work: Effect.Effect<Value>) =>
      turnOf(accessWorkload, scope).pipe(
        Effect.flatMap((turn) => turn.connect(work)),
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
    const running = yield* connect(release.pipe(Deferred.await));
    let started = 0;
    const work = Effect.sync(() => {
      started += 1;
    });
    const late = yield* connect(work);
    const interrupted = yield* connect(work);
    yield* Fiber.interrupt(interrupted);
    yield* TestClock.adjust(BULK_IMPORT_WAIT_MS);
    expect(timedOut(yield* Fiber.join(late))).toBe(true);
    expect(started).toBe(0);
    yield* Deferred.succeed(release, null);
    yield* Fiber.join(running);
    yield* Fiber.join(yield* connect(work));
    expect(started).toBe(1);
  }),
);
