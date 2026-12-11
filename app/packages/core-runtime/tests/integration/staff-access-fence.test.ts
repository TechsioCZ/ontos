import { sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../src/db/schema.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { observeStaffAccessFence } from '../../src/search/foundation/staff-access-fence.ts';
import { makeTestDatabaseFromClient, testDatabaseClients } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

/*
 * The staff access fence moves exactly when the tenant's access intent is written: an access intent write advances
 * the tenant's generation through its statement trigger in the writer's own transaction, so the next fence statement
 * after the commit sees another digest, and another tenant's fence does not move.
 */

const slugOf = (tenantId: string): string => ['fence', tenantId].join('-');

const scopeOf = (tenantId: string, principalId: string): OperationalScope => ({
  authContextRef: 'job:staff-access-fence-test',
  authMethod: 'system',
  correlationId: ['staff-access-fence', tenantId].join('-'),
  principalId,
  tenantId,
});

it.layer(SecureRandom.layerWebCrypto)('the staff access fence', (suite) => {
  suite.effect('an access intent write moves its own tenant fence in the writer transaction, and no other', () =>
    Effect.scoped(
      Effect.gen(function* fenceMovesOnIntentWrite() {
        const random = yield* SecureRandom.SecureRandom;
        const randomUUID = () => random.uuidV4();
        const { admin, runtime: runtimeClient } = yield* testDatabaseClients;
        const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
        const tenants = [yield* randomUUID(), yield* randomUUID()] as const;
        const principalId = yield* randomUUID();
        const scopeId = yield* randomUUID();
        for (const tenantId of tenants) {
          yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
          values (${tenantId}::uuid, ${slugOf(tenantId)}, 'FICTIONAL fence Tenant', 'active', 'cs')`;
        }
        const [writer, other] = tenants;
        const fenceOf = (tenantId: string) =>
          runtime.transaction((transaction) =>
            installOperationalScope(
              transaction,
              scopeOf(tenantId, principalId),
              FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
            ).pipe(Effect.andThen(observeStaffAccessFence(transaction, { principalId, tenantId }))),
          );
        const before = yield* fenceOf(writer);
        const otherBefore = yield* fenceOf(other);
        expect(before.ready).toBe(true);

        // One access intent write: the tenant's own access scope, written by the shared runtime under its scope.
        const inWriter = yield* runtime.transaction((transaction) =>
          Effect.gen(function* writeIntent() {
            yield* installOperationalScope(
              transaction,
              scopeOf(writer, principalId),
              FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
            );
            yield* transaction.execute(
              sql`insert into core.access_scopes (scope_id, tenant_id, tenant_context_id) values (${scopeId}::uuid, ${writer}::uuid, ${writer}::uuid)`,
              'objects',
            );
            return yield* observeStaffAccessFence(transaction, { principalId, tenantId: writer });
          }),
        );
        // The writer's own transaction already sees the moved fence; every later reader does after the commit.
        expect(inWriter.digest).not.toBe(before.digest);
        const after = yield* fenceOf(writer);
        expect(after.digest).toBe(inWriter.digest);
        expect((yield* fenceOf(other)).digest).toBe(otherBefore.digest);
        // A fence unchanged by any write reads the same digest again.
        expect((yield* fenceOf(writer)).digest).toBe(after.digest);
      }),
    ),
  );
});
