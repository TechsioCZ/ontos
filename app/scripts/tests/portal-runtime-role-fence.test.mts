import { Effect, Exit, Option } from 'effect';
import { TransactionConnection } from 'effect/sql/SqlClient';
import { expect, it } from 'effect-rstest';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { testSqlConnection } from '../../packages/core-runtime/tests/support/sql-connection.ts';
import { portalReleaseGuard } from '../../verticals/commerce-customer-context/scripts/bootstrap-portal-auth-runtime-role.mts';

it.effect('requires a release attempt and rejects malformed standalone attempts', () =>
  Effect.gen(function* invalid() {
    for (const selection of [
      portalReleaseGuard(true),
      portalReleaseGuard(false, ''),
      portalReleaseGuard(false, 'bad'),
      portalReleaseGuard(true, 'bad'),
    ]) {
      expect(Exit.isFailure(yield* Effect.exit(selection))).toBe(true);
    }
  }),
);

it.effect('checks the actual transaction before provisioning, including supplied standalone attempts', () =>
  Effect.gen(function* admission() {
    const service = TransactionConnection(999);
    const events: string[] = [];
    const work = Effect.sync(() => {
      events.push('write');
    });
    const local = yield* portalReleaseGuard(false);
    yield* local(service, work);
    expect(events.splice(0)).toEqual(['write']);
    for (const release of [false, true]) {
      const guard = yield* portalReleaseGuard(release, '01'.repeat(16));
      expect(Exit.isFailure(yield* Effect.exit(guard(service, work)))).toBe(true);
      for (const current of [false, true]) {
        const connection = testSqlConnection((sql, params) =>
          Effect.sync(() => {
            if (sql.includes('pg_try_advisory_xact_lock_shared')) {
              events.push('lock');
              return [{ ok: true }];
            }
            expect(sql).toContain('pg_locks');
            expect(params).toEqual([16_843_009, 16_843_009, 16_843_009, 16_843_009]);
            events.push('verify');
            return [{ ok: current }];
          }),
        );
        const exit = yield* Effect.exit(guard(service, work).pipe(Effect.provideService(service, [connection, 0])));
        expect(Exit.isSuccess(exit)).toBe(current);
        expect(events.splice(0)).toEqual(current ? ['lock', 'verify', 'write'] : ['lock', 'verify']);
      }
    }
  }),
);

it.effect('refuses a completed portal transaction before any fence SQL', () =>
  Effect.gen(function* ended() {
    const events: string[] = [];
    const { $client: client } = yield* makeTestDatabase((sql) => {
      events.push(sql);
      return Effect.succeed([]);
    });
    const pin = Option.getOrThrow(yield* client.withTransaction(Effect.serviceOption(client.transactionService)));
    const guard = yield* portalReleaseGuard(false, '01'.repeat(16));
    yield* guard(client.transactionService, Effect.void).pipe(
      Effect.provideService(client.transactionService, pin),
      Effect.flip,
    );
    expect(events).toEqual(['BEGIN', 'COMMIT']);
  }),
);
