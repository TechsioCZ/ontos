import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';

import { PgClient } from '@effect/sql-pg';
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from 'effect';
import { ChildProcessSpawner } from 'effect/process';
import { Statement } from 'effect/sql';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import { discoveryProjectionWorker } from '../../verticals/commerce-search/src/projection/run/registration.ts';
import {
  discoveryDeliveryStatement,
  discoveryNoticesStatement,
  discoverySellerWakesStatement,
  makeDiscoveryTurns,
  observeDiscoveryIdle,
} from '../integration/support/commerce-search-discovery-runner-cycle.mts';
import { waitForDiscoveryWorker } from '../integration/support/commerce-search-discovery-worker.mts';
import { hostProofTeardown } from '../outbox-worker-host-proof-teardown.mts';

const admin = Statement.make(Effect.die('offline statement only'), PgClient.makeCompiler(), [], (rows) => rows);
const tenantId = '00000000-0000-4000-8000-000000000002';

it.effect('scopes settled Search notices to the Tenant and excludes projection work', () =>
  Effect.gen(function* noticeQuery() {
    const awaitedWorkerKey = 'commerce.search.observe-market-catalog-market-suspended';
    const [sql, parameters] = discoveryNoticesStatement(
      { admin, awaitedWorkerKey, tenantId },
      '2030-01-01T00:00:00Z',
    ).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts).toHaveLength(1);
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    expect(parameters).toContain(tenantId);
    expect(parameters).toContain(awaitedWorkerKey);
    expect(parameters).toContain(discoveryProjectionWorker.workerKey);
  }),
);

it.effect('counts open seller wakes other than the lease holder key', () =>
  Effect.gen(function* sellerWakesQuery() {
    const legalEntityId = '00000000-0000-4000-8000-000000000003';
    const [sql, parameters] = discoverySellerWakesStatement({ admin, legalEntityId, tenantId }).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts).toHaveLength(1);
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    for (const value of [
      tenantId,
      legalEntityId,
      discoveryProjectionWorker.workerKey,
      discoveryProjectionWorker.topic,
    ]) {
      expect(parameters).toContain(value);
    }
  }),
);

it.effect('joins the governed wake, ordered lease and serving lane revision in one observation', () =>
  Effect.gen(function* checkObservationStatement() {
    const basis = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
      incarnation: '00000000-0000-4000-8000-000000000001',
      inventoryEpoch: '3',
      locale: 'cs-CZ',
      schemaVersion: '1',
      sourceEpoch: '7',
      tenantId,
    });
    const [sql, parameters] = discoveryDeliveryStatement(
      {
        admin,
        expectedCatalogBasis: basis,
        languageTag: basis.locale,
        legalEntityId: '00000000-0000-4000-8000-000000000003',
        marketId: 'cz',
        requestId: '00000000-0000-4000-8000-000000000004',
        storefrontAppId: 'shop',
        tenantId: basis.tenantId,
      },
      '2030-01-01T00:00:00Z',
    ).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    for (const value of [basis.locale, 'cz', 'shop']) {
      expect(parameters).toContain(value);
    }
  }),
);

const laneId = 'c0ffee00-0000-4000-8000-000000000001';
const deferred = {
  idle: true,
  lease_delivery_id: 'holder',
  lease_settlement: 'deferred',
  lease_status: 'pending',
  projection_revision: `${laneId}:2:9007199254740993:0`,
  request_settlement: 'completed',
  request_status: 'done',
};

it.effect('separates the current holder claim from finished attempts at deadline', () =>
  Effect.gen(function* deadline() {
    const nextTurn = makeDiscoveryTurns();
    let sequence = 0;
    const active = {
      ...deferred,
      attempt_age_ms: 310,
      claim_ms: 690,
      idle: false,
      lease_ms: 180,
      lease_status: 'processing',
      request_order: 'older',
      requested_count: 2,
    };
    for (const [row, expected] of [
      [
        active,
        'requestVsOwner=older holder=processing last=deferred attemptAgeMs=310 claimExpiryDeltaMs=690 dueDeltaMs=unknown leaseExpiryDeltaMs=180 requested=2',
      ],
      [{ ...active, claim_ms: -50, lease_ms: 0 }, 'claimExpiryDeltaMs=-50 dueDeltaMs=unknown leaseExpiryDeltaMs=0'],
      [
        { ...deferred, due_ms: 1200, idle: false, lease_released: true, request_order: 'older' },
        'requestVsOwner=older holder=pending last=deferred attemptAgeMs=unknown claimExpiryDeltaMs=unknown dueDeltaMs=1200 leaseExpiryDeltaMs=released',
      ],
      [
        {
          ...deferred,
          claim_ms: Number.NaN,
          idle: false,
          lease_settlement: 'private',
          lease_status: 'private',
          request_order: 'private',
        },
        'requestVsOwner=unknown holder=unknown last=unobserved attemptAgeMs=unknown claimExpiryDeltaMs=unknown',
      ],
      [undefined, 'request=unobserved last=unobserved requestVsOwner=unknown holder=unobserved'],
    ] as const) {
      const observer = yield* observeDiscoveryIdle(
        Effect.succeed(row === undefined ? [] : [row]),
        50,
        nextTurn('RECONCILE'),
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(50);
      const { message } = yield* Fiber.join(observer);
      sequence += 1;
      expect(message).toContain(`Discovery runner deadline: stage=RECONCILE turn=${sequence} `);
      expect(message).toContain(expected);
      expect(message).not.toContain('private');
      expect(message).not.toContain(laneId);
    }
  }),
);

const controlledWorker = Effect.gen(function* makeWorker() {
  const stopped = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const stop = (code: number) => Deferred.succeed(stopped, ChildProcessSpawner.ExitCode(code)).pipe(Effect.asVoid);
  return {
    exitCode: Deferred.await(stopped),
    isRunning: Deferred.isDone(stopped).pipe(Effect.map((done) => !done)),
    kill: () => stop(0),
    stop,
  };
});

it.effect('spaces reads while waiting for the lease holder, then reaps the worker', () =>
  Effect.gen(function* poll() {
    const worker = yield* controlledWorker;
    let reads = 0;
    const read = Effect.sync(() => {
      reads += 1;
      return reads === 1 ? [] : [deferred];
    });
    const cycle = yield* waitForDiscoveryWorker(worker, observeDiscoveryIdle(read, 500)).pipe(Effect.forkChild);
    yield* TestClock.adjust('99 millis');
    expect(reads).toBe(1);
    expect(yield* worker.isRunning).toBe(true);
    yield* TestClock.adjust('1 milli');
    expect(yield* Fiber.join(cycle)).toStrictEqual({
      deliveryId: 'holder',
      projectionRevision: deferred.projection_revision,
    });
    expect(yield* worker.isRunning).toBe(false);
  }),
);

it.effect('requires a complete serving revision and lease holder on the same idle row', () =>
  Effect.gen(function* incompleteObservation() {
    const worker = yield* controlledWorker;
    const rows = [
      { ...deferred, lease_delivery_id: null },
      { ...deferred, projection_revision: null },
      { ...deferred, projection_revision: laneId },
      { ...deferred, projection_revision: 'holder:2:4:0' },
      { ...deferred, projection_revision: `${laneId.toUpperCase()}:2:4:0` },
      { ...deferred, projection_revision: `${laneId}:2:4` },
      { ...deferred, projection_revision: `${laneId}:2:04:0` },
      { ...deferred, projection_revision: `${laneId}:2:4:-1` },
    ];
    const waitMs = rows.length * 100 - 1;
    const idle = observeDiscoveryIdle(
      Effect.sync(() => rows.splice(0, 1)),
      waitMs,
    );
    const cycle = yield* waitForDiscoveryWorker(worker, idle).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust(waitMs);
    expect(rows).toHaveLength(0);
    expect(yield* Fiber.join(cycle)).toBeInstanceOf(Error);
    expect(yield* worker.isRunning).toBe(false);
  }),
);

it.effect('fails even a clean exit before idle rather than waiting on a blocked read', () =>
  Effect.gen(function* earlyExit() {
    const worker = yield* controlledWorker;
    yield* worker.stop(0);
    const error = yield* waitForDiscoveryWorker(worker, Effect.never).pipe(Effect.flip);
    expect(error).toBeInstanceOf(Error);
  }),
);

it.effect('does not report success when the worker fails during shutdown', () =>
  Effect.gen(function* failedShutdown() {
    const worker = yield* controlledWorker;
    const idle = observeDiscoveryIdle(Effect.succeed([deferred]), 500);
    const error = yield* waitForDiscoveryWorker({ ...worker, kill: () => worker.stop(1) }, idle).pipe(Effect.flip);
    expect(error).toBeInstanceOf(Error);
  }),
);

it.effect('rejects duplicate evidence and still stops the worker', () =>
  Effect.gen(function* duplicateDelivery() {
    const worker = yield* controlledWorker;
    const idle = observeDiscoveryIdle(Effect.succeed([deferred, deferred]), 500);
    const error = yield* waitForDiscoveryWorker(worker, idle).pipe(Effect.flip);
    expect(error).toBeInstanceOf(Error);
    expect(yield* worker.isRunning).toBe(false);
  }),
);

it('accepts interruption only when worker finalizers did not fail or die', () => {
  const interrupt = Cause.interrupt();
  const codes: number[] = [];
  for (const cause of [
    interrupt,
    Cause.combine(interrupt, Cause.fail(new Error('failed'))),
    Cause.combine(interrupt, Cause.die(new Error('defect'))),
  ]) {
    hostProofTeardown(Exit.failCause(cause), (code) => {
      codes.push(code);
    });
  }
  expect(codes).toEqual([0, 1, 1]);
});

it.effect('retains the observation failure when shutdown also fails', () =>
  Effect.gen(function* failedObservationAndShutdown() {
    const worker = yield* controlledWorker;
    const observation = new Error('observation failed');
    const cause = yield* Effect.flip(
      Effect.sandbox(waitForDiscoveryWorker({ ...worker, kill: () => worker.stop(130) }, Effect.fail(observation))),
    );
    expect(cause.reasons).toHaveLength(2);
    expect(cause.reasons.some((reason) => Cause.isFailReason(reason) && reason.error === observation)).toBe(true);
  }),
);
