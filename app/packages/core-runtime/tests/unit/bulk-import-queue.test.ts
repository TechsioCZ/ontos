// How long, and with how many connections, bulk imports wait for the Tenant row. PostgreSQL's side of the queue, its
// order and its rows, is proven by tests/integration/bulk-import-queue.test.ts.
import { Cause, Deferred, Effect, Exit, Fiber, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import authorizationCatalog from '../../../../topology/authorization-catalog.json' with { type: 'json' };
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  BULK_IMPORT_CONNECTIONS,
  BULK_IMPORT_WAIT_MS,
  BULK_IMPORT_WORKLOADS,
  openBulkImportQueue,
} from '../../src/actions/bulk-import-queue.ts';
import { WorkloadKeySchema } from '../../src/authorization/access-declaration.ts';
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
const joinAll = <Value, Failure>(fibers: readonly Fiber.Fiber<Value, Failure>[]) => Fiber.joinAll(fibers);

it('every listed workload is a published one', () => {
  const catalog = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(authorizationCatalog);
  for (const workload of BULK_IMPORT_WORKLOADS) {
    expect(catalog).toContain(`"${workload}"`);
  }
});

it.effect('imports hold two connections at most, and a customer needs none of their permits', () =>
  Effect.gen(function* fewConnections() {
    const turnOf = openBulkImportQueue();
    const release = yield* Deferred.make<null>();
    let open = 0;
    const held = Effect.sync(() => {
      open += 1;
    }).pipe(Effect.andThen(Deferred.await(release)));
    const imports = yield* Effect.forEach(Array.from({ length: 6 }), () =>
      turnOf(accessWorkload, scope).pipe(
        Effect.flatMap((turn) => turn.connect(held)),
        Effect.forkChild({ startImmediately: true }),
      ),
    );
    expect(open).toBe(BULK_IMPORT_CONNECTIONS);
    const customer = yield* turnOf(
      { reason: 'Orders', workloads: [WorkloadKeySchema.make('demo.storefront-client')] },
      scope,
    );
    expect(yield* customer.connect(Effect.succeed('ordered'))).toBe('ordered');
    yield* Deferred.succeed(release, null);
    yield* joinAll(imports);
    expect(open).toBe(6);
  }),
);

it.effect('waiting for a connection, for the turn and for the row shares one limit of 30 seconds', () =>
  Effect.gen(function* oneLimit() {
    const deadlines: string[] = [];
    const database = yield* makeTestDatabase((text, values) => {
      if (text.includes("set_config('statement_timeout'")) {
        deadlines.push(String(values[0]));
      }
      return text.includes('pg_advisory_xact_lock')
        ? Effect.sleep('10 seconds').pipe(Effect.as([]))
        : Effect.succeed([]);
    });
    const turnOf = openBulkImportQueue();
    const busy = yield* Effect.forEach(Array.from({ length: BULK_IMPORT_CONNECTIONS }), () =>
      turnOf(accessWorkload, scope).pipe(
        Effect.flatMap((turn) => turn.connect(Effect.sleep('5 seconds'))),
        Effect.forkChild({ startImmediately: true }),
      ),
    );
    const turn = yield* turnOf(accessWorkload, scope);
    const write = yield* turn
      .connect(database.transaction((transaction) => turn.lockTenant(transaction, Effect.succeed('locked'))))
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust('5 seconds');
    yield* TestClock.adjust('10 seconds');
    expect(yield* Fiber.join(write)).toBe('locked');
    yield* joinAll(busy);
    expect(deadlines).toEqual(['25000', '15000']);
  }),
);

it.effect('an import that waited too long or was interrupted gives its place away and starts nothing', () =>
  Effect.gen(function* givesItsPlaceAway() {
    const turnOf = openBulkImportQueue();
    const release = yield* Deferred.make<null>();
    const connect = <Value>(work: Effect.Effect<Value>) =>
      turnOf(accessWorkload, scope).pipe(
        Effect.flatMap((turn) => turn.connect(work)),
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
    const running = yield* Effect.forEach(Array.from({ length: BULK_IMPORT_CONNECTIONS }), () =>
      connect(release.pipe(Deferred.await)),
    );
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
    yield* joinAll(running);
    const next = yield* Effect.forEach(Array.from({ length: BULK_IMPORT_CONNECTIONS }), () => connect(work));
    yield* joinAll(next);
    expect(started).toBe(BULK_IMPORT_CONNECTIONS);
  }),
);
