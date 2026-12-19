import { eq } from 'drizzle-orm';
import { NodeCrypto } from '@effect/platform-node';
import { Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConfig } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import { tenants } from '../../src/db/schema.ts';
import { makeTenantServingStatus } from '../../src/modules/tenant-serving-status.ts';

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Tenant serving status', (suite) => {
  suite.effect('serves an active Tenant only, never a suspended, archived or unknown one', () =>
    Effect.gen(function* verifyServingStatus() {
      const crypto = yield* SecureRandom.SecureRandom;
      const tenantId = yield* crypto.uuidV4();
      const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
      const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
      yield* Effect.addFinalizer(() =>
        database.executor.delete(tenants).where(eq(tenants.tenantId, tenantId)).pipe(Effect.orDie),
      );
      const status = makeTenantServingStatus(database);
      expect(yield* status.isServed(tenantId)).toBe(false);
      yield* database.executor.insert(tenants).values({
        defaultLocale: 'en',
        name: 'Serving status',
        slug: `serving-status-${tenantId}`,
        status: 'active',
        tenantId,
      });
      expect(yield* status.isServed(tenantId)).toBe(true);
      for (const refused of ['suspended', 'archived'] as const) {
        yield* database.executor.update(tenants).set({ status: refused }).where(eq(tenants.tenantId, tenantId));
        expect(yield* status.isServed(tenantId)).toBe(false);
      }
    }),
  );
});
