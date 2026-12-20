import { Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { testSqlConnection } from '../../packages/core-runtime/tests/support/sql-connection.ts';
import {
  drainMigrationWriters,
  withMigrationAttempt,
  withMigrationWriter,
  withPgMigrationWriter,
} from '../application-migration-writer-fence.mts';

const unexpectedEviction = Effect.die(new Error('unexpected eviction'));
const fixture = () => {
  const events: string[] = [];
  const words = new Map<string, unknown>();
  let busy = true;
  const connection = testSqlConnection((sql, params) =>
    Effect.sync(() => {
      const slot = /\((?<slot>187904819[3-6]),/u.exec(sql)?.groups?.['slot'];
      let ok = true;
      if (slot !== undefined) {
        if (sql.includes('unlock')) {
          events.push('revoke');
          ok = words.delete(slot);
        } else {
          events.push('install');
          words.set(slot, params[0]);
        }
      } else if (sql.includes('pg_locks')) {
        if (params.length) {
          events.push('verify');
          ok = words.size === 4 && [...words.values()].every((word, i) => word === params[i]);
        } else {
          events.push('owner');
        }
      } else if (sql.includes('shared')) {
        events.push(sql.includes('unlock') ? 'leave' : 'join');
      } else if (sql.includes('unlock')) {
        events.push('open');
      } else if (busy) {
        busy = false;
        events.push('blocked');
        ok = false;
      } else {
        events.push('close');
      }
      return [{ ok }];
    }),
  );
  return { connection, events, words };
};
it.live(
  'drains predecessors before issuing a fresh identity and rejects stale children even during a new attempt',
  Effect.fn(function* testFence() {
    const { connection, events, words } = fixture();
    const first = yield* withMigrationAttempt(
      connection,
      (token) =>
        withMigrationWriter(
          connection,
          token,
          'session',
          Effect.sync(() => {
            events.push('write');
            return token;
          }),
          unexpectedEviction,
        ),
      unexpectedEviction,
    );
    expect(events).toEqual([
      'blocked',
      'close',
      'owner',
      ...Array.from({ length: 4 }, () => 'install'),
      'open',
      'join',
      'verify',
      'write',
      'leave',
      'close',
      ...Array.from({ length: 4 }, () => 'revoke'),
      'open',
    ]);
    expect(words.size).toBe(0);
    const write = Effect.sync(() => events.push('unexpected'));
    yield* withMigrationAttempt(
      connection,
      (token) =>
        Effect.gen(function* stale() {
          expect(token).not.toBe(first);
          for (const invalid of [undefined, '', first, token.slice(1)]) {
            expect(
              yield* Effect.flip(withMigrationWriter(connection, invalid, 'session', write, unexpectedEviction)),
            ).toBeInstanceOf(Error);
          }
        }),
      unexpectedEviction,
    );
    expect(events).not.toContain('unexpected');
    expect(events.filter((event) => event === 'leave')).toHaveLength(2);
  }),
);
it.live(
  'revokes the attempt and releases the session gate on writer failure',
  Effect.fn(function* testFence() {
    const { connection, events, words } = fixture();
    expect(
      yield* Effect.flip(
        withMigrationAttempt(
          connection,
          (token) => withMigrationWriter(connection, token, 'session', Effect.fail('failed'), unexpectedEviction),
          unexpectedEviction,
        ),
      ),
    ).toBe('failed');
    expect(events.slice(-7)).toEqual(['leave', 'close', ...Array.from({ length: 4 }, () => 'revoke'), 'open']);
    expect(words.size).toBe(0);
  }),
);
it.live(
  'checks the live publisher on a separate statement after transaction admission and leaves release to rollback',
  Effect.fn(function* testFence() {
    const statements: string[] = [];
    const client = {
      query: (sql: string) => {
        statements.push(sql);
        return Promise.resolve({ rows: [{ ok: statements.length === 1 }] });
      },
    };
    const token = 'f'.repeat(32);
    expect(
      yield* Effect.flip(
        withPgMigrationWriter(
          client.query,
          token,
          'transaction',
          Effect.sync(() => statements.push('write')),
          unexpectedEviction,
        ),
      ),
    ).toBeInstanceOf(Error);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain('pg_try_advisory_xact_lock_shared');
    expect(statements[1]).toContain('m.pid = p.pid');
    expect(statements[1]).toContain('current_database()');
    expect(statements[1]).not.toContain(token);
  }),
);
it.effect('waits for predecessors and verifies ownership before allowing authority changes', () =>
  Effect.gen(function* drain() {
    const { connection, events } = fixture();
    const fiber = yield* drainMigrationWriters(connection, unexpectedEviction).pipe(
      Effect.andThen(Effect.sync(() => events.push('mutate'))),
      Effect.forkChild,
    );
    yield* TestClock.adjust('99 millis');
    expect(events).toEqual(['blocked']);
    yield* TestClock.adjust('1 millis');
    yield* Fiber.join(fiber);
    expect(events).toEqual(['blocked', 'close', 'owner', 'open', 'mutate']);
  }),
);
it.effect('never reports a timed-out drain as successful', () =>
  Effect.gen(function* timeout() {
    const events: string[] = [];
    const connection = testSqlConnection(() => Effect.succeed([{ ok: false }]));
    const fiber = yield* drainMigrationWriters(
      connection,
      Effect.sync(() => {
        events.push('evict');
      }),
    ).pipe(Effect.andThen(Effect.sync(() => events.push('mutate'))), Effect.exit, Effect.forkChild);
    yield* TestClock.adjust('30 seconds');
    expect(Exit.isFailure(yield* Fiber.join(fiber))).toBe(true);
    expect(events).toEqual(['evict']);
  }),
);
it.live(
  'evicts the physical writer on ambiguous acquisition or aborted-session unlock without more SQL',
  Effect.fn(function* aborted() {
    for (const failAt of [1, 3]) {
      const events: string[] = [];
      const result = yield* Effect.exit(
        withPgMigrationWriter(
          () => {
            events.push('query');
            return events.length === failAt
              ? Promise.reject(new Error('aborted'))
              : Promise.resolve({ rows: [{ ok: true }] });
          },
          'a'.repeat(32),
          'session',
          Effect.void,
          Effect.sync(() => {
            events.push('destroy');
          }),
        ),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(events).toEqual([...Array.from({ length: failAt }, () => 'query'), 'destroy']);
    }
  }),
);
it.effect('evicts a publisher on a refused marker unlock and fails the attempted publication', () =>
  Effect.gen(function* failedRevoke() {
    const events: string[] = [];
    const connection = testSqlConnection((sql) =>
      Effect.succeed([{ ok: !sql.includes('pg_advisory_unlock(1879048193') }]),
    );
    const result = yield* Effect.exit(
      withMigrationAttempt(
        connection,
        () => Effect.sync(() => events.push('work')),
        Effect.sync(() => {
          events.push('destroy');
        }),
      ),
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(events).toEqual(['work', 'destroy']);
  }),
);
