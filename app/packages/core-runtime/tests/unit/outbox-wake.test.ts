// @effect-diagnostics strictEffectProvide:off -- Test-owned scripted Core client; expires: 2026-12-31.
import { DateTime, Effect, Layer } from 'effect';
import type { Effect as EffectType } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import type { SqlError } from 'effect/sql/SqlError';

import { makeOutboxWake } from '../../src/outbox/repository.ts';
import { testCoreDatabase } from '../../src/testing/owner-evidence.ts';
import { scriptedPgClientLayer } from '../../src/testing/scripted-pg-client.ts';
import { testSqlConnection } from '../support/sql-connection.ts';

interface RecordedStatement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

const request = {
  consumerModuleKey: 'commerce.search',
  payloadEquals: { sellingLegalEntityId: '30000000-0000-4000-8000-000000000001' },
  producerModuleKey: 'commerce.search',
  tenantId: '20000000-0000-4000-8000-000000000001',
  topic: 'commerce.search.projection-work-requested.v1',
  wakeAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-09T10:00:00.000Z')),
  workerKey: 'commerce.search.run-search-projection-work',
} as const;

const advanceWith = (
  execute: (sql: string, params: readonly unknown[]) => EffectType.Effect<readonly object[], SqlError>,
) =>
  Effect.gen(function* advanceWithScriptedCore() {
    const database = yield* testCoreDatabase;
    return yield* makeOutboxWake(database).advance(request);
  }).pipe(
    Effect.provide(
      scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    ),
  );

it.effect('advance binds the tenant, topic, worker and payload filters', () =>
  Effect.gen(function* advanceIsScoped() {
    const statements: RecordedStatement[] = [];
    yield* advanceWith((sql, params) => {
      statements.push({ params, sql });
      return Effect.succeed([]);
    });
    const write = statements.find(({ sql }) => /^\s*update/iu.test(sql));
    expect(write?.params).toEqual(
      expect.arrayContaining([
        request.workerKey,
        request.consumerModuleKey,
        request.tenantId,
        request.producerModuleKey,
        request.topic,
        'pending',
        'processing',
        '2026-12-09T10:00:00.000Z',
        '30000000-0000-4000-8000-000000000001',
        'sellingLegalEntityId',
      ]),
    );
  }),
);
