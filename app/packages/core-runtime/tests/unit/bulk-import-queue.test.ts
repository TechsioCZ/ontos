// How long, and with how many connections, bulk imports wait for the Tenant row. PostgreSQL's side of the queue, its
// order and its rows, is proven by tests/integration/bulk-import-queue.test.ts.
import { Cause, Deferred, Effect, Exit, Fiber, Option, Predicate, Schema, Tracer } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import authorizationCatalog from '../../../../topology/authorization-catalog.json' with { type: 'json' };
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  BULK_IMPORT_WAIT_MS,
  BULK_IMPORT_WORKLOADS,
  NOTHING_TO_PREPARE,
  openBulkImportQueue,
} from '../../src/actions/bulk-import-queue.ts';
import { WorkloadKeySchema } from '../../src/authorization/access-declaration.ts';
import type { AccessWorkload } from '../../src/authorization/access-declaration.ts';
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

/** Records the spans of the two waits, in the order they began. */
const recordWaits = () => {
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options);
      if (span.name.startsWith('BulkImportQueue.wait')) {
        spans.push(span);
      }
      return span;
    },
  });
  const waits = () =>
    spans.map(({ attributes, name, status }) => {
      expect([...attributes]).toEqual([]);
      if (!Predicate.isTagged(status, 'Ended')) {
        return `${name}: open`;
      }
      const stopped = Exit.isFailure(status.exit) && Cause.hasInterruptsOnly(status.exit.cause);
      const refused = Exit.isFailure(status.exit) ? 'failure' : 'success';
      const milliseconds = Number(status.endTime - status.startTime) / 1e6;
      return `${name}: ${milliseconds} ms, ${stopped ? 'interrupted' : refused}`;
    });
  return { tracer, waits };
};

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
      .connect(database.transaction((transaction) => turn.lockTenant(transaction, NOTHING_TO_PREPARE, Effect.void)))
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust('4 seconds');
    yield* TestClock.adjust('5 seconds');
    yield* Fiber.join(write);
    yield* Fiber.join(busy);
    expect(deadlines).toEqual(['11000', '6000']);
  }),
);

/** One import that prepares; the deadlines it sets, and when it asked for the row. */
const preparingImport = Effect.fn(function* preparingImport(preparation: Effect.Effect<string>) {
  const steps: string[] = [];
  const database = yield* makeTestDatabase((text, values) => {
    if (text.includes("set_config('statement_timeout'")) {
      steps.push(`deadline:${String(values[0])}`);
    }
    return Effect.succeed([]);
  });
  const turn = yield* openBulkImportQueue(openBulkImportPlaces())(accessWorkload, scope);
  const run = yield* turn
    .connect(
      database.transaction((transaction) =>
        turn.lockTenant(
          transaction,
          Option.some(preparation),
          Effect.sync(() => {
            steps.push('row');
          }),
        ),
      ),
    )
    .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
  return { run, steps };
});

it.effect('what the preparation takes is gone from the wait for the row', () =>
  Effect.gen(function* preparationCounts() {
    const { run, steps } = yield* preparingImport(Effect.sleep('9 seconds').pipe(Effect.as('plan')));
    yield* TestClock.adjust('9 seconds');
    expect(yield* Fiber.join(run)).toEqual(Exit.succeed(Option.some('plan')));
    expect(steps).toEqual(['deadline:15000', 'deadline:15000', 'deadline:6000', 'row']);
  }),
);

it.effect('a preparation of any number of short steps ends at the limit and never asks for the row', () =>
  Effect.gen(function* preparationEnds() {
    const { run, steps } = yield* preparingImport(
      Effect.sleep('1 second').pipe(Effect.repeat({ times: 100 }), Effect.as('plan')),
    );
    yield* TestClock.adjust(BULK_IMPORT_WAIT_MS);
    expect(timedOut(yield* Fiber.join(run))).toBe(true);
    expect(steps).not.toContain('row');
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

it.effect('the wait for a place and the wait for the turn are told apart, and nobody else opens either span', () => {
  const { tracer, waits } = recordWaits();
  return Effect.gen(function* separateWaits() {
    const database = yield* makeTestDatabase((text) =>
      text.includes('pg_advisory_xact_lock') ? Effect.sleep('5 seconds').pipe(Effect.as([])) : Effect.succeed([]),
    );
    const turnOf = openBulkImportQueue(openBulkImportPlaces());
    const busy = yield* turnOf(accessWorkload, scope).pipe(
      Effect.flatMap((turn) => turn.connect(Effect.sleep('4 seconds'))),
      Effect.forkChild({ startImmediately: true }),
    );
    const write = Effect.fnUntraced(function* write(workload: AccessWorkload) {
      const turn = yield* turnOf(workload, scope);
      yield* turn.connect(
        database.transaction((transaction) =>
          turn
            // Neither the preparation nor the row belongs to one of the two waits.
            .lockTenant(transaction, Option.some(Effect.sleep('2 seconds')), Effect.sleep('1 second'))
            .pipe(Effect.andThen(Effect.sleep('3 seconds'))),
        ),
      );
    });
    const queued = yield* write(accessWorkload).pipe(Effect.forkChild({ startImmediately: true }));
    const customer = yield* write({
      reason: 'Orders',
      workloads: [WorkloadKeySchema.make('demo.storefront-client')],
    }).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust('15 seconds');
    yield* Effect.forEach([busy, queued, customer], (fiber) => Fiber.join(fiber), { discard: true });
    expect(waits()).toEqual([
      'BulkImportQueue.waitPermit: 0 ms, success',
      'BulkImportQueue.waitPermit: 4000 ms, success',
      'BulkImportQueue.waitAdvisory: 5000 ms, success',
    ]);
  }).pipe(Effect.withTracer(tracer));
});

it.effect('an import stopped at either wait ends its span and leaves no place taken', () => {
  const { tracer, waits } = recordWaits();
  return Effect.gen(function* stoppedWaits() {
    const places = openBulkImportPlaces();
    const occupancy = () => places.occupancy?.();
    const asked = yield* Deferred.make<null>();
    const database = yield* makeTestDatabase((text) =>
      text.includes('pg_advisory_xact_lock')
        ? Deferred.succeed(asked, null).pipe(Effect.andThen(Effect.never))
        : Effect.succeed([]),
    );
    const write = Effect.gen(function* write() {
      const turn = yield* openBulkImportQueue(places)(accessWorkload, scope);
      return yield* turn.connect(
        database.transaction((transaction) => turn.lockTenant(transaction, NOTHING_TO_PREPARE, Effect.void)),
      );
    }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
    const holder = yield* write;
    yield* Deferred.await(asked);
    const interrupted = yield* write;
    const late = yield* write;
    expect(occupancy()).toEqual({ running: 1, waiting: 2 });
    yield* Fiber.interrupt(interrupted);
    expect(occupancy()).toEqual({ running: 1, waiting: 1 });
    yield* TestClock.adjust(BULK_IMPORT_WAIT_MS);
    expect(timedOut(yield* Fiber.join(late))).toBe(true);
    expect(occupancy()).toEqual({ running: 1, waiting: 0 });
    yield* Fiber.interrupt(holder);
    expect(occupancy()).toEqual({ running: 0, waiting: 0 });
    expect(waits()).toEqual([
      'BulkImportQueue.waitPermit: 0 ms, success',
      'BulkImportQueue.waitAdvisory: 15000 ms, interrupted',
      'BulkImportQueue.waitPermit: 0 ms, interrupted',
      'BulkImportQueue.waitPermit: 15000 ms, failure',
    ]);
  }).pipe(Effect.withTracer(tracer));
});

it.effect('the imports of a company get its place in the order they came, past one that gave up', () =>
  Effect.gen(function* inOrder() {
    const places = openBulkImportPlaces();
    const order: string[] = [];
    const start = Effect.fnUntraced(function* startImport(label: string) {
      const turn = yield* openBulkImportQueue(places)(accessWorkload, scope);
      return yield* turn
        .connect(Effect.sync(() => order.push(label)).pipe(Effect.andThen(Effect.sleep('1 second'))))
        .pipe(Effect.forkChild({ startImmediately: true }));
    });
    const first = yield* start('first');
    const second = yield* start('second');
    const gaveUp = yield* start('gave up');
    const third = yield* start('third');
    const fourth = yield* start('fourth');
    yield* Fiber.interrupt(gaveUp);
    yield* TestClock.adjust('4 seconds');
    yield* Effect.forEach([first, second, third, fourth], (fiber) => Fiber.join(fiber), { discard: true });
    expect(order).toEqual(['first', 'second', 'third', 'fourth']);
  }),
);

it.effect('a batch whose caller waits passes a backlog of job writes, and the backlog still moves on', () =>
  Effect.gen(function* callerBeforeBacklog() {
    const places = openBulkImportPlaces();
    const order: string[] = [];
    const start = Effect.fnUntraced(function* startImport(label: string, workload: string) {
      const turn = yield* openBulkImportQueue(places)(
        { reason: label, workloads: [WorkloadKeySchema.make(workload)] },
        scope,
      );
      return yield* turn
        .connect(Effect.sync(() => order.push(label)).pipe(Effect.andThen(Effect.sleep('2 seconds'))))
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
    });
    // Sixteen seconds of job writes: in the order they came, the admission would give up at fifteen.
    const jobs = yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], (job) =>
      start(`job ${job}`, 'party.registry.source-write'),
    );
    const admission = yield* start('admission', 'integration.symmy-admit');
    const stock = yield* start('stock', 'commerce.inventory.source-write');
    yield* TestClock.adjust('30 seconds');
    expect(Exit.isSuccess(yield* Fiber.join(admission))).toBe(true);
    expect(Exit.isSuccess(yield* Fiber.join(stock))).toBe(true);
    yield* Effect.forEach(jobs, (job) => Fiber.join(job), { discard: true });
    expect(order.slice(0, 5)).toEqual(['job 1', 'admission', 'stock', 'job 2', 'job 3']);
  }),
);

it.effect('the transactions of one Action share the limit, and its own work between them costs nothing of it', () =>
  Effect.gen(function* oneLimitForAnAction() {
    const deadlines: string[] = [];
    const database = yield* makeTestDatabase((text, values) => {
      if (text.includes("set_config('statement_timeout'")) {
        deadlines.push(String(values[0]));
      }
      return text.includes('pg_advisory_xact_lock')
        ? Effect.sleep('5 seconds').pipe(Effect.as([]))
        : Effect.succeed([]);
    });
    const turn = yield* openBulkImportQueue(openBulkImportPlaces())(accessWorkload, scope);
    const transact = turn.connect(
      database.transaction((transaction) =>
        turn.lockTenant(transaction, NOTHING_TO_PREPARE, Effect.void).pipe(Effect.andThen(Effect.sleep('20 seconds'))),
      ),
    );
    const action = yield* transact.pipe(Effect.andThen(transact), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust('50 seconds');
    yield* Fiber.join(action);
    expect(deadlines).toEqual(['15000', '10000', '10000', '5000']);
  }),
);
