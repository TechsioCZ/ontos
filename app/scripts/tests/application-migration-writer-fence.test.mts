import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { testSqlConnection } from '../../packages/core-runtime/tests/support/sql-connection.ts';
import {
  withMigrationAttempt,
  withMigrationWriter,
  withPgMigrationWriter,
} from '../application-migration-writer-fence.mts';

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
    const first = yield* withMigrationAttempt(connection, (token) =>
      withMigrationWriter(
        connection,
        token,
        'session',
        Effect.sync(() => {
          events.push('write');
          return token;
        }),
      ),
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
    yield* withMigrationAttempt(connection, (token) =>
      Effect.gen(function* stale() {
        expect(token).not.toBe(first);
        for (const invalid of [undefined, '', first, token.slice(1)]) {
          expect(yield* Effect.flip(withMigrationWriter(connection, invalid, 'session', write))).toBeInstanceOf(Error);
        }
      }),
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
        withMigrationAttempt(connection, (token) =>
          withMigrationWriter(connection, token, 'session', Effect.fail('failed')),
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
