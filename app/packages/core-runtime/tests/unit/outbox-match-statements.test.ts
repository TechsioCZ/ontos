import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { PersistenceFailure } from '../../src/database/persistence-failure.ts';
import { makeOutboxRepository } from '../../src/outbox/repository.ts';
import { makeTestDatabase } from '../support/database.ts';

const revision = 'a'.repeat(64);
const now = DateTime.toDateUtc(DateTime.makeUnsafe('2026-08-03T10:00:00Z'));
const producerModuleKey = 'producer.fixture';
const topic = 'producer.fixture.product-changed';
const DeliveryBatchSchema = Schema.Unknown.pipe(Schema.Array, Schema.fromJsonString);

const subscription = (index: number, subscribedTopic = topic) => {
  const consumerModuleKey = `consumer.fixture${index}`;
  const workerKey = `${consumerModuleKey}.projector`;
  return {
    consumerModuleKey,
    entrypoint: {
      access: 'background',
      authorization: { kind: 'owner_local_background' },
      entrypointKey: workerKey,
      moduleKey: consumerModuleKey,
      role: 'worker',
      scope: 'tenant',
    },
    producerModuleKey,
    topic: subscribedTopic,
    workerKey,
  };
};
const messageIds = Array.from(
  { length: 100 },
  (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
);

interface MatchOptions {
  /** Answers the nth insert with the rows PostgreSQL returns for a batch of `size` deliveries. */
  readonly insert?: (batch: number, size: number) => Effect.Effect<readonly object[], SqlError>;
  readonly subscriptions: readonly object[];
}

const match = Effect.fn('TestOutboxMatch.match')(function* match({ insert, subscriptions }: MatchOptions) {
  const statements: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
  const batches: (typeof DeliveryBatchSchema.Type)[] = [];
  const database = yield* makeTestDatabase((statement, params) => {
    statements.push({ params, sql: statement });
    if (statement.includes('transaction_isolation')) {
      return Effect.succeed([{ isolation: 'read committed' }]);
    }
    if (statement.includes('from "core"."application_composition_authority"')) {
      return Effect.succeed([{ phase: 'active', revision, subscriptionsJson: subscriptions, unexpired: true }]);
    }
    if (statement.startsWith('select') && statement.includes('from "core"."outbox_messages"')) {
      return Effect.succeed(messageIds.map((messageId) => ({ messageId, producerModuleKey, topic })));
    }
    if (statement.startsWith('insert into "core"."outbox_deliveries"')) {
      const batch = Schema.decodeUnknownSync(DeliveryBatchSchema)(params[0]);
      batches.push(batch);
      return insert === undefined
        ? Effect.succeed(batch.map(() => ({ inserted: 1 })))
        : insert(batches.length, batch.length);
    }
    return Effect.succeed([]);
  });
  const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
  const exit = yield* repository.matchUnmatched(revision, now).pipe(Effect.result);
  return { batches, exit, statements };
});

it.layer(NodeCrypto.layer)('outbox match statements', (suite) => {
  suite.effect('delivers in message then subscription order, with one parameter per write list', () =>
    Effect.gen(function* matchOrder() {
      const subscriptions = [subscription(2), subscription(9, `${topic}-other`), subscription(1)];
      const { batches, exit, statements } = yield* match({ subscriptions });
      expect(exit).toMatchObject({ success: { deliveriesCreated: 200, messagesMatched: 100 } });
      expect(batches).toEqual([
        messageIds.flatMap((outboxMessageId) =>
          ['consumer.fixture2', 'consumer.fixture1'].map((consumerModuleKey) => ({
            consumerModuleKey,
            outboxMessageId,
            workerKey: `${consumerModuleKey}.projector`,
          })),
        ),
      ]);
      const inserted = statements.find(({ sql }) => sql.startsWith('insert'));
      expect(inserted?.params).toHaveLength(1);
      expect(inserted?.sql).toContain('on conflict do nothing');
      const marked = statements.find(({ sql }) => sql.startsWith('update "core"."outbox_messages"'));
      expect(marked?.params).toHaveLength(2);
      expect(marked?.params[1]).toBe(`{${messageIds.join(',')}}`);
      expect(marked?.sql).toContain('"matched_at" is null');
      expect(statements.at(-1)?.sql).toBe('COMMIT');
    }),
  );

  suite.effect('counts only inserted deliveries across bounded batches', () =>
    Effect.gen(function* matchCounts() {
      const { batches, exit } = yield* match({
        insert: (_batch, size) => Effect.succeed(Array.from({ length: size - 1 }, () => ({ inserted: 1 }))),
        subscriptions: Array.from({ length: 12 }, (_, index) => subscription(index)),
      });
      expect(batches.map((batch) => batch.length)).toEqual([1000, 200]);
      expect(exit).toMatchObject({ success: { deliveriesCreated: 1198, messagesMatched: 100 } });
    }),
  );

  suite.effect('a failed later batch rolls back and leaves every message unmatched for the retry', () =>
    Effect.gen(function* matchRollback() {
      const driverError = new SqlError({ reason: new ConnectionError({ cause: new Error('later batch failed') }) });
      const { exit, statements } = yield* match({
        insert: (batch, size) =>
          batch === 2
            ? Effect.fail(driverError)
            : Effect.succeed(Array.from({ length: size }, () => ({ inserted: 1 }))),
        subscriptions: Array.from({ length: 12 }, (_, index) => subscription(index)),
      });
      expect(exit).toMatchObject({ failure: expect.any(PersistenceFailure) });
      expect(statements.some(({ sql }) => sql.startsWith('update'))).toBe(false);
      expect(statements.at(-1)?.sql).toBe('ROLLBACK');
    }),
  );
});
