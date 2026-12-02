import { PgClient } from '@effect/sql-pg';
import { eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { makeOutboxRepository } from '../outbox/repository.ts';

import { applicationCompositionAuthority, coreRelations } from '../db/schema.ts';
import type { CoreDatabaseExecutor } from '../db/types.ts';
import type { ActiveApplicationCompositionSnapshot } from '../modules/active-application-composition.ts';
import {
  lockApplicationCompositionPublication,
  publishApplicationCompositionAuthority,
} from '../modules/application-composition-authority.ts';

/** The caller supplies PgClient at its test composition root; Core keeps its relations private. */
export const testCoreDatabase = makeWithDefaults({ relations: coreRelations });

/** Run the production matcher without also starting a consumer. Use the fixture runtime database role. */
export const matchTestCoreOutbox = Effect.fn('OwnerEvidence.matchOutbox')(function* match(revision: string) {
  const repository = makeOutboxRepository(yield* testCoreDatabase, yield* SecureRandom.SecureRandom);
  return yield* repository.matchUnmatched(revision, yield* DateTime.nowAsDate).pipe(Effect.asVoid);
});

/** Synchronize with a concurrent matcher that may have caused the manual pass to skip this message. */
export const awaitTestCoreOutboxMessageLock = Effect.fn('OwnerEvidence.awaitOutboxMessageLock')(
  function* awaitLock(input: { readonly jobId: string; readonly tenantId: string; readonly topic: string }) {
    const client = yield* PgClient.PgClient;
    const rows = yield* client<{ outbox_message_id: string }>`select outbox_message_id from core.outbox_messages
    where tenant_id=${input.tenantId} and topic=${input.topic} and payload_json->>'jobId'=${input.jobId}
    limit 2 for update`.pipe(Effect.timeout('10 seconds'));
    if (rows.length !== 1) {
      return yield* Effect.die(`Expected exactly one admitted outbox message for ${input.topic}`);
    }
    // The caller must read deliveries in a new statement: this statement's snapshot can predate the matcher commit.
    return yield* Effect.void;
  },
);

/** Release a disposable fixture's dispatch queue without deleting append-only evidence. */
export const deleteTestCoreOutbox = Effect.fn('OwnerEvidence.deleteTestCoreOutbox')(
  function* deleteTestCoreOutboxEffect(client: PgClient.PgClient, tenantId: string) {
    yield* client.unsafe(
      `delete from core.outbox_attempts where outbox_delivery_id in (
    select outbox_delivery_id from core.outbox_deliveries where outbox_message_id in (
      select outbox_message_id from core.outbox_messages where tenant_id = $1))`,
      [tenantId],
    );
    yield* client.unsafe(
      `delete from core.outbox_deliveries where outbox_message_id in (
    select outbox_message_id from core.outbox_messages where tenant_id = $1)`,
      [tenantId],
    );
    yield* client.unsafe('delete from core.outbox_messages where tenant_id = $1', [tenantId]);
  },
);

/** Reset only test authority between sequential package suites; production work-drain checks still run. */
export const publishTestApplicationCompositionAuthority = Effect.fn('OwnerEvidence.publishTestAuthority')(
  function* publishTestAuthorityEffect(executor: CoreDatabaseExecutor, snapshot: ActiveApplicationCompositionSnapshot) {
    yield* executor.transaction(
      Effect.fn('OwnerEvidence.publishTestAuthorityTransaction')(
        function* publishTestAuthorityTransaction(transaction) {
          yield* lockApplicationCompositionPublication(transaction);
          yield* transaction
            .delete(applicationCompositionAuthority)
            .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
          yield* publishApplicationCompositionAuthority(transaction, snapshot);
        },
      ),
    );
  },
);

export { CoreDatabase, CoreDatabaseLive } from '../db/client.ts';

export { makeLiveOperationFixture } from './live-operations.ts';
