import { randomUUID } from 'node:crypto';

import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { PgClient } from '@effect/sql-pg';
import { assert } from 'effect-rstest';
import { Effect } from 'effect';

import { resolveDeadOutboxDelivery } from '../../../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import { symmyBulkOwnerOperationOf } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import { symmyBulkOwnerCall } from '../../shared/domain/symmy-bulk-owner-request.ts';
import { settleReleasedSymmyJob } from '../../src/administration/settle-released-job.ts';
import type { SymmyEffectAdapter } from '../../src/services/symmy-effect-adapters.service.ts';
import { symmyJobWorkerUnavailable } from '../../src/services/symmy-job-worker-error.ts';
import { symmyJobRetryPolicy, symmyJobWorkerKey } from '../../src/services/symmy-worker-identity.service.ts';

export const bulkPriceOperation = {
  entrypointKey: 'commerce.pricing.define-price',
  moduleId: 'commerce.pricing',
  schemaVersion: '2',
} as const;
const neverAlone = () => Effect.die('A Price of this job is only sent in a bulk call');
const requestHash = 'a'.repeat(64);

/** What becomes of a call: whether Pricing commits it, and whether Core can be asked about it afterwards. */
export interface BulkPriceFault {
  readonly commits: boolean;
  readonly lookupFails: boolean;
}

/**
 * Pricing as the job worker meets it when no reply comes back. The transport and the owner are stand-ins: a call that
 * commits is the row Core saves for it, with the first Price created and every other one held, in the form Pricing's own
 * Action writes in `define-prices-bulk-runtime-postgres.test.ts`. The worker, its ledger, the Outbox, Core's lookup and
 * the settlement are the real ones.
 */
export const makeBulkPriceOwner = Effect.fn('SymmyBulkPriceOwner.make')(function* makeBulkPriceOwner(
  admin: PgClient.PgClient,
  { executorId, tenantId }: { readonly executorId: string; readonly tenantId: string },
) {
  const bulk = symmyBulkOwnerOperationOf(bulkPriceOperation.entrypointKey);
  assert.isDefined(bulk);
  const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
  const sent: string[] = [];
  let fault: BulkPriceFault = { commits: true, lookupFails: false };
  // Core's lookup of an original call runs this function; nothing else in a delivery of these Prices does.
  const lookupBreaks = admin`alter function trust.source_effect_outcome(text,text,jsonb)
    rename to source_effect_outcome_away`;
  const lookupReturns = admin`alter function trust.source_effect_outcome_away(text,text,jsonb)
    rename to source_effect_outcome`;
  const adapter: SymmyEffectAdapter = {
    bulk: {
      actionKey: bulk.actionKey,
      call: (claimed) => symmyBulkOwnerCall(bulk, claimed).pipe(Effect.mapError(symmyJobWorkerUnavailable)),
      itemLimit: 8,
      resolve: ({ effect }) => Effect.succeed(effect),
      send: Effect.fn('SymmyBulkPriceOwner.send')(function* sendWithoutReply(input) {
        const authContextRef = `job:${input.context.workerKey}:run:${input.context.deliveryId}`;
        yield* input.recordOwnerRequest({ authContextRef, executorPrincipalId: executorId, requestHash });
        sent.push(input.idempotencyKey);
        if (fault.commits) {
          const reply = {
            encoded: {
              items: input.effects.map(({ ref }, index) => ({
                itemKey: ref.effectId,
                outcome: 'COMPLETED',
                result:
                  index === 0
                    ? { change: 'CREATED', outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' }
                    : { outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD' },
              })),
            },
            kind: 'result',
          };
          yield* admin`insert into core.action_invocations
            (action_invocation_id,tenant_id,principal_id,action_key,status,request_hash,auth_context_ref,
              idempotency_key,completed_at,committed_reply_json)
            values (${randomUUID()},${tenantId},${executorId},${bulk.actionKey},'succeeded',${requestHash},
              ${authContextRef},${input.idempotencyKey},clock_timestamp(),${JSON.stringify(reply)}::jsonb)`.pipe(
            Effect.orDie,
          );
        }
        if (fault.lookupFails) {
          yield* lookupBreaks.pipe(Effect.orDie);
        }
        return yield* symmyJobWorkerUnavailable();
      }),
    },
    execute: neverAlone,
    operation: bulkPriceOperation,
    recover: neverAlone,
  };

  /** Runs the last attempt of a job's delivery with its fault, after which Core can be asked again. */
  const lastAttempt = Effect.fn('SymmyBulkPriceOwner.lastAttempt')(function* lastAttempt<Value, Failure, Requirements>(
    jobId: string,
    becomes: BulkPriceFault,
    deliver: Effect.Effect<Value, Failure, Requirements>,
  ) {
    fault = becomes;
    const spent = yield* admin`insert into core.outbox_deliveries
        (outbox_message_id,worker_key,consumer_module_key,status,attempts_count)
      select m.outbox_message_id,${symmyJobWorkerKey},'integration.symmy','pending',${symmyJobRetryPolicy.maxAttempts - 1}
      from core.outbox_messages m
      where m.topic='integration.symmy.job-admitted.v1' and m.payload_json->>'jobId'=${jobId}
      returning outbox_delivery_id`;
    assert.equal(spent.length, 1);
    return yield* deliver.pipe(Effect.ensuring(becomes.lookupFails ? lookupReturns.pipe(Effect.orDie) : Effect.void));
  });

  /** What the ledger, the Outbox and Core hold of a job, its Prices in the order they were sent. */
  const facts = Effect.fn('SymmyBulkPriceOwner.facts')(function* facts(jobId: string) {
    const effects = yield* admin<{
      readonly invoked: boolean;
      readonly key: string | null;
      readonly state: string;
      readonly status: string | null;
    }>`select e.state,e.outcome->>'status' as status,e.owner_call->>'idempotencyKey' as key,
        e.owner_invocation_id is not null as invoked
      from symmy_integration.job_effects e
      where e.tenant_id=${tenantId} and e.job_id=${jobId}
      order by array_position(array(select jsonb_array_elements_text(e.owner_call->'effectIds')),e.effect_id::text)`;
    const [delivery] = yield* admin<{ readonly attempts: number; readonly status: string }>`
      select d.status,d.attempts_count as attempts from core.outbox_deliveries d
      join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
      where m.payload_json->>'jobId'=${jobId} and d.worker_key=${symmyJobWorkerKey}`;
    const [calls] = yield* admin<{ readonly count: number }>`select count(*)::integer as count
      from core.action_invocations where tenant_id=${tenantId} and action_key=${bulk.actionKey}
        and idempotency_key=${sent.at(-1) ?? ''}`;
    return {
      calls: calls?.count,
      delivery,
      ends: effects.map(({ invoked, state, status }) => ({ invoked, state, status })),
      pinned: effects.every(({ key }) => key === sent.at(-1)),
    };
  });

  /** What the boot step and the operator command do: release the dead delivery and settle its job in one transaction. */
  const settle = Effect.fn('SymmyBulkPriceOwner.settle')(function* settleDeadJob(jobId: string) {
    const [message] = yield* admin<{ readonly id: string }>`select outbox_message_id::text as id
      from core.outbox_messages where topic='integration.symmy.job-admitted.v1' and payload_json->>'jobId'=${jobId}`;
    assert.isDefined(message);
    const input = {
      operatorName: 'operator',
      outboxMessageId: message.id,
      reason: 'The delivery of this test is dead',
      tenantId,
    };
    return yield* database.transaction((transaction) =>
      resolveDeadOutboxDelivery(transaction, { ...input, action: 'release', workerKey: symmyJobWorkerKey }).pipe(
        Effect.andThen(settleReleasedSymmyJob(transaction, { ...input, jobId })),
      ),
    );
  });
  return { adapter, facts, lastAttempt, sent, settle };
});
