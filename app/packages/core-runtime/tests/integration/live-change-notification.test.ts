import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect, Queue } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { coreRelations, tenants } from '../../src/db/schema.ts';
import { LIVE_CHANGE_CHANNEL, liveChangeNotification } from '../../src/live/change-notification.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

it.layer(NodeCrypto.layer, { excludeTestServices: true })('live change notification', (suite) => {
  suite.effect('delivers what an update returns once, only when a row changed and its transaction committed', () =>
    Effect.gen(function* notifiedByCommit() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* makeTestPgClient(connections.admin.connectionString);
      const database = yield* makeTestDatabaseFromClient(admin, coreRelations);
      const tenantId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
      yield* Effect.addFinalizer(() =>
        admin.unsafe('delete from core.tenants where tenant_id = $1', [tenantId]).pipe(Effect.orDie),
      );
      const received = yield* admin.listen(LIVE_CHANGE_CHANNEL);
      const change = (moduleKey: string) =>
        database.transaction((transaction) =>
          transaction
            .update(tenants)
            .set({ name: moduleKey })
            .where(sql`${tenants.tenantId} = ${tenantId}`)
            .returning({
              notified: liveChangeNotification({ legalEntityId: null, moduleKeys: [moduleKey], tenantId }),
              tenantId: tenants.tenantId,
            }),
        );
      expect(yield* change('core.missing')).toEqual([]);
      yield* admin.unsafe(
        `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Live', 'active', 'en')`,
        [tenantId, `live-${tenantId}`],
      );
      yield* Effect.ignore(
        admin.withTransaction(change('core.undone').pipe(Effect.andThen(Effect.fail('rolled back')))),
      );
      expect(yield* change('core.committed')).toMatchObject([{ tenantId }]);
      expect(yield* change('core.last')).toHaveLength(1);
      // Other suites share the channel; this tenant's payloads arrive in commit order.
      const mine: string[] = [];
      while (mine.at(-1) !== `${tenantId}||core.last`) {
        const { payload } = yield* Queue.take(received);
        if (payload.startsWith(tenantId)) {
          mine.push(payload);
        }
      }
      expect(mine).toEqual([`${tenantId}||core.committed`, `${tenantId}||core.last`]);
    }).pipe(Effect.scoped, Effect.timeout('30 seconds')),
  );
});
