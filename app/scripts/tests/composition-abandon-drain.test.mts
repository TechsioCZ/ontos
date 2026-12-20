import { Effect, Result } from 'effect';
import { expect, it } from 'effect-rstest';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { testSqlConnection } from '../../packages/core-runtime/tests/support/sql-connection.ts';
import { PublisherConnection } from '../application-composition-publication-backend.mts';
import { abandonDrainAsOperator } from '../composition-abandon-drain.mts';

const revision = 'a'.repeat(64);
for (const state of ['draining', 'lost lock', 'busy', 'sealed', 'migrated', 'expired', 'replaced'] as const) {
  it.effect(`operator recovery uses only the publication holder: ${state}`, () =>
    Effect.gen(function* recover() {
      const events: string[] = [];
      const executor = yield* makeTestDatabase(() => Effect.die('unexpected pool transaction'));
      const connection = testSqlConnection((sql) => {
        if (sql.includes('1879048192') || sql.includes('pg_catalog.pg_locks')) {
          return Effect.succeed([{ ok: true }]);
        }
        if (sql.includes('pg_try_advisory_lock')) {
          return Effect.succeed([{ granted: state !== 'busy' }]);
        }
        if (sql.includes('pg_advisory_unlock')) {
          events.push('unlock');
          return Effect.succeed([{ released: state !== 'busy' }]);
        }
        if (sql.includes('from pg_locks')) {
          events.push('verify');
          return Effect.succeed([{ held: state !== 'lost lock' }]);
        }
        if (sql.includes('transaction_isolation')) {
          return Effect.succeed([{ isolation: 'read committed' }]);
        }
        if (sql.includes('from "core"."application_composition_authority"')) {
          events.push('read');
          return Effect.succeed([
            {
              phase: state === 'sealed' || state === 'migrated' ? state : 'draining',
              revision: state === 'replaced' ? 'b'.repeat(64) : revision,
              unexpired: state !== 'expired',
            },
          ]);
        }
        if (sql.includes('insert into "core"."application_composition_drain_abandonments"')) {
          events.push('record');
          return Effect.succeed([{ a: 'record', b: '2026-10-02T16:00:00Z', c: '2026-10-02T16:00:00Z', d: 'admin' }]);
        }
        events.push(sql);
        return Effect.succeed([]);
      });
      const result = yield* abandonDrainAsOperator({ operator: 'operator', reason: 'stopped', revision }).pipe(
        Effect.provideService(PublisherConnection, () => Effect.succeed(connection)),
        Effect.provideService(CoreDatabase, { executor }),
        Effect.result,
      );
      expect(Result.isSuccess(result)).toBe(state === 'draining');
      if (state === 'busy') {
        expect(events).toEqual(['unlock']);
      } else if (state === 'lost lock') {
        expect(events).toEqual(['BEGIN', 'verify', 'ROLLBACK', 'unlock']);
      } else {
        expect(events).toEqual([
          'BEGIN',
          'verify',
          'read',
          ...(state === 'draining' ? ['record', 'COMMIT'] : ['ROLLBACK']),
          'unlock',
        ]);
      }
    }),
  );
}
