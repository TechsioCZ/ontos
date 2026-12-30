import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { LIVE_CHANGE_CHANNEL } from '../../src/live/change-notification.ts';
import type { OutboxClaim } from '../../src/outbox/repository.ts';
import { makeOutboxRepository } from '../../src/outbox/repository.ts';
import { makeTestDatabase } from '../support/database.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const claim: OutboxClaim = {
  attemptId: 'attempt-1',
  attemptNumber: 1,
  claimId: 'runtime:1',
  consumerModuleKey: 'finance.billing',
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  messageId: 'message-1',
  payloadJson: {},
  producerModuleKey: 'producer.core',
  retryPolicy: { initialBackoffMs: 1000, maxAttempts: 5, maxBackoffMs: 60_000, multiplier: 2 },
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'producer.core.message-created',
  workerKey: 'finance.billing.worker',
};

/** The statements that complete one delivery, transaction control included. */
const completing = Effect.fnUntraced(function* completing(delivery: OutboxClaim) {
  const statements: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
  const executor = yield* makeTestDatabase((sql, params) =>
    Effect.sync(() => {
      statements.push({ params, sql });
      return [{ attemptId: 'attempt-1', deliveryId: 'delivery-1', notified: null }];
    }),
  );
  yield* makeOutboxRepository(executor, yield* SecureRandom.SecureRandom).complete(delivery, yield* DateTime.nowAsDate);
  return statements;
});

it.layer(NodeCrypto.layer)('the live change of a completed delivery', (suite) => {
  suite.effect('is queued by the completing statement itself, tenant-wide, for a worker that announces it', () =>
    Effect.gen(function* announced() {
      const silent = yield* completing(claim);
      const announcing = yield* completing({ ...claim, announcesLiveChange: true });
      expect(announcing).toHaveLength(silent.length);
      expect(silent.some(({ sql }) => sql.includes('pg_notify'))).toBe(false);
      const [notifying, ...more] = announcing.filter(({ sql }) => sql.includes('pg_notify'));
      expect(more).toEqual([]);
      expect(notifying?.sql).toMatch(/^update "core"."outbox_deliveries"/u);
      expect(notifying?.params).toEqual(expect.arrayContaining([LIVE_CHANGE_CHANNEL, `${tenantId}||finance.billing`]));
    }),
  );
});
