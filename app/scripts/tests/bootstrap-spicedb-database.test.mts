import { Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';
import { testSqlConnection } from '../../packages/core-runtime/tests/support/sql-connection.ts';
import { bootstrapSpiceDatabase } from '../postgres/bootstrap-spicedb-database.mts';

const configuration = {
  adminUrl: 'postgres://localhost/app',
  database: 'spicedb',
  password: 'unit-test',
  user: 'spicedb',
} as const;
for (const scenario of ['missing', 'stale', 'admitted', 'ambiguous', 'local'] as const) {
  it.effect(`SpiceDB writer: ${scenario}`, () =>
    Effect.gen(function* checkSpiceWriter() {
      const statements: string[] = [];
      const connection = testSqlConnection((sql) =>
        Effect.sync(() => {
          statements.push(sql);
          if (sql.includes('pg_database') && !sql.includes('pg_locks')) {
            return [];
          }
          if (sql.includes('pg_locks')) {
            return [{ ok: scenario !== 'stale' }];
          }
          return [{ ok: !sql.includes('pg_roles') && (!sql.includes('unlock') || scenario !== 'ambiguous') }];
        }),
      );
      const exit = yield* Effect.exit(
        bootstrapSpiceDatabase(
          connection,
          configuration,
          scenario !== 'local' && scenario !== 'stale',
          scenario === 'missing' || scenario === 'local' ? undefined : 'a'.repeat(32),
          Effect.sync(() => {
            statements.push('evict');
          }),
        ),
      );
      expect(Exit.isSuccess(exit)).toBe(scenario === 'admitted' || scenario === 'local');
      if (scenario === 'missing') {
        expect(statements).toEqual([]);
        return;
      }
      const work: unknown[] = [
        expect.stringContaining('pg_roles'),
        expect.stringContaining('create role'),
        expect.stringContaining('pg_database'),
        'create database spicedb owner spicedb',
      ];
      expect(statements).toEqual(
        scenario === 'local'
          ? work
          : [
              expect.stringContaining('pg_try_advisory_lock_shared'),
              expect.stringContaining('pg_locks'),
              ...(scenario === 'stale' ? [] : work),
              expect.stringContaining('pg_advisory_unlock_shared'),
              ...(scenario === 'ambiguous' ? ['evict'] : []),
            ],
      );
    }),
  );
}
