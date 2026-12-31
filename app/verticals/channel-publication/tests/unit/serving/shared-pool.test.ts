import { DATABASE_POOLS, DatabaseConfig, OwnerDatabasePool } from '@app/core-runtime';
import { scriptedPgClientLayer } from '@app/core-runtime/testing/scripted-pg-client';
import { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Context, Effect, Fiber, Layer, Ref } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';

import { publicServingConfigLive } from '../../../api/public-documents-server.ts';
import { PublicDocuments } from '../../../src/serving/public-documents.service.ts';
import { PublicServingConfig } from '../../../src/serving/public-serving-config.ts';
import { servingLayer } from '../../support/public-documents-harness.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';

const servingIn = (cap: string) =>
  Layer.build(publicServingConfigLive).pipe(
    Effect.map((context) => Context.get(context, PublicServingConfig)),
    Effect.provideService(DatabaseConfig, {
      connectionString: 'postgresql://ontos_runtime:x@127.0.0.1:5432/ontos',
      expectedRole: 'ontos_runtime',
    }),
    Effect.provideService(OwnerDatabasePool, DATABASE_POOLS.ownerPrivate),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ ONTOS_DATABASE_POOL_MAX_CONNECTIONS: cap, ONTOS_DATABASE_POOL_SHARED: 'true' }),
    ),
  );

it.effect('leaves a third of the pool it shares to the other owners of its process', () =>
  Effect.gen(function* poolShares() {
    // The caps of the shop's and the import's process on STABLE, and of both on DEV.
    for (const [cap, streams] of [
      ['10', 3],
      ['6', 2],
      ['3', 1],
    ] as const) {
      const { databasePoolSize, maxConcurrentResponses } = yield* servingIn(cap);
      expect({ databasePoolSize, maxConcurrentResponses }).toEqual({
        databasePoolSize: Number(cap),
        maxConcurrentResponses: streams,
      });
    }
  }),
);

it.effect('holds no more connections for lookups than its bound and answers 503 after a second of waiting', () =>
  Effect.gen(function* boundedLookups() {
    const reserved = yield* Ref.make(0);
    const database = yield* Ref.update(reserved, (count) => count + 1).pipe(
      Effect.andThen(Effect.never),
      scriptedPgClientLayer,
      Layer.provide(Reactivity.layer),
      Layer.build,
    );
    const client = Context.get(database, PgClient.PgClient);
    const services = yield* Layer.build(servingLayer(client, { databasePoolSize: 6, maxConcurrentResponses: 2 }));
    const { open } = Context.get(services, PublicDocuments);
    const requests = yield* Effect.forEach(
      Array.from({ length: 5 }),
      () => Effect.forkChild(open({ method: 'GET', publicKey: 'a'.repeat(43) })),
      { concurrency: 1 },
    );
    yield* TestClock.adjust('1 second');
    expect(yield* Ref.get(reserved)).toBe(2);
    for (const waiting of requests.slice(2)) {
      expectTagged(yield* Fiber.join(waiting), 'Unavailable', {});
    }
    yield* Fiber.interruptAll(requests);
    // Their places are free again.
    yield* open({ method: 'GET', publicKey: 'a'.repeat(43) }).pipe(Effect.timeoutOption('1 second'), Effect.forkChild);
    yield* TestClock.adjust('1 second');
    expect(yield* Ref.get(reserved)).toBe(3);
  }),
);
