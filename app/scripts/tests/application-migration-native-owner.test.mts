import { Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';
import { runNativeSession } from '../application-migration-native-owner.mts';

for (const scenario of ['accepted', 'stale', 'missing', 'failed migration', 'failed unlock']) {
  it.effect(`native session: ${scenario}`, () =>
    Effect.gen(function* session() {
      const events: string[] = [];
      const connect = () => {
        events.push('connect');
        return Promise.resolve();
      };
      const end = () => {
        events.push('end');
        return Promise.resolve();
      };
      const query = (sql: string) => {
        let step = 'unexpected';
        if (sql.includes('pg_locks')) {
          step = 'verify';
        } else if (sql.includes('unlock_shared')) {
          step = 'unlock';
        } else if (sql.includes('pg_try_advisory_lock_shared')) {
          step = 'lock';
        }
        events.push(step);
        return Promise.resolve({
          rows: [
            {
              ok: !(step === 'verify' && scenario === 'stale') && !(step === 'unlock' && scenario === 'failed unlock'),
            },
          ],
        });
      };
      const client = { connect, end, query };
      const result = yield* Effect.exit(
        runNativeSession(client, scenario === 'missing' ? undefined : 'a'.repeat(32), (wire) =>
          Effect.suspend(() => {
            events.push(wire === client ? 'migrate' : 'wrong client');
            if (scenario === 'failed migration') {
              return Effect.fail(new Error('failed'));
            }
            return Effect.void;
          }),
        ),
      );
      expect(Exit.isSuccess(result)).toBe(scenario === 'accepted');
      expect(events).toEqual(
        scenario === 'missing'
          ? ['connect', 'end']
          : ['connect', 'lock', 'verify', ...(scenario === 'stale' ? [] : ['migrate']), 'unlock', 'end'],
      );
    }),
  );
}
