#!/usr/bin/env node
/**
 * Boot step: settles every Symmy job whose execution delivery went dead with steps still unfinished, so that no job
 * stays `running` forever. Such a delivery never runs again; before this release a step sent without a confirmed
 * answer stayed open after the delivery's last attempt. The worker now settles it unavailable on that attempt, unless it
 * was sent in a bulk call Core holds or cannot be asked about: then the owner's saved reply settles it here.
 *
 * For each such job, in its own transaction as the native administrator: the dead delivery is released
 * (`core.outbox_delivery_resolutions`, the operator's own record) and the job settled exactly as the operator command
 * `scripts/ops/settle-released-symmy-job.mts --apply` does (`settleReleasedSymmyJob`): the admission fence is
 * cancelled, a step whose owner call committed settles from the owner's reply, every other unfinished step ends
 * `denied` and a step behind a dependency that did not succeed `unsupported`, recorded as a
 * `integration.symmy.job.operator-settled` audit event. Symmy then reads the job as `completed_partial` (some steps
 * were accepted) or `completed_none`. A job whose settlement is refused (an owner invocation that must be reconciled
 * by hand) is left as it is and named in the boot log; it never fails the boot.
 *
 * Requires ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage, DATABASE_URL and DATABASE_ADMIN_URL.
 */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Config, Console, Effect, Layer, Result, Schema } from 'effect';

import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { resolveDeadOutboxDelivery } from '../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import { settleReleasedSymmyJob } from '../../verticals/symmy-integration/src/administration/settle-released-job.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from '../application-composition-authority-publication.mts';

const workerKey = 'integration.symmy.execute-symmy-job';
const operatorName = 'symmy-demo-dead-job-settlement (boot)';
export const symmyDeadJobSettlementReason =
  'The execution delivery of this Symmy job went dead with steps unfinished; the release settles them so the job reaches a final phase instead of staying running';

class SymmyDeadJobSettlementError extends Schema.TaggedError<SymmyDeadJobSettlementError>()(
  'SymmyDeadJobSettlementError',
  { reason: Schema.String },
) {}

const Uuid = Schema.String.check(Schema.isUUID());
const DeadJobSchema = Schema.Struct({
  jobId: Uuid.pipe(Schema.brand('SymmyImportJobId')),
  outboxMessageId: Uuid.pipe(Schema.brand('OutboxMessageId')),
  tenantId: Uuid.pipe(Schema.brand('TenantId')),
});

/** Every Symmy job whose execution delivery is dead while one of its steps is unfinished. */
export const listDeadSymmyJobs = Effect.fn('SymmyDeadJobSettlement.list')(function* list() {
  const database = yield* CoreDatabase;
  const rows = yield* database.executor.execute(
    sql`select m.tenant_id::text as "tenantId", m.outbox_message_id::text as "outboxMessageId",
        m.payload_json->>'jobId' as "jobId"
      from core.outbox_deliveries d
      join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
      where d.status='dead' and d.worker_key=${workerKey} and d.consumer_module_key='integration.symmy'
        and m.producer_module_key='integration.symmy' and m.topic='integration.symmy.job-admitted.v1'
        and exists (select 1 from symmy_integration.job_effects e
          where e.tenant_id=m.tenant_id and e.job_id::text=m.payload_json->>'jobId' and e.state<>'settled')
      order by d.updated_at, d.outbox_delivery_id`,
    'objects',
  );
  return yield* Schema.decodeUnknownEffect(Schema.Array(DeadJobSchema))(rows);
});

/** Releases each dead delivery and settles its job, one transaction per job; returns what happened to each. */
export const settleDeadSymmyJobs = Effect.fn('SymmyDeadJobSettlement.settle')(function* settle() {
  const database = yield* CoreDatabase;
  const jobs = yield* listDeadSymmyJobs();
  const settled: string[] = [];
  const refused: string[] = [];
  for (const job of jobs) {
    const outcome = yield* database.executor
      .transaction((transaction) =>
        resolveDeadOutboxDelivery(transaction, {
          action: 'release',
          operatorName,
          outboxMessageId: job.outboxMessageId,
          reason: symmyDeadJobSettlementReason,
          tenantId: job.tenantId,
          workerKey,
        }).pipe(
          Effect.andThen(
            settleReleasedSymmyJob(transaction, {
              jobId: job.jobId,
              operatorName,
              outboxMessageId: job.outboxMessageId,
              reason: symmyDeadJobSettlementReason,
              tenantId: job.tenantId,
            }),
          ),
        ),
      )
      .pipe(Effect.result);
    if (Result.isSuccess(outcome)) {
      const { denied, reconciled, unsupported } = outcome.success;
      settled.push(
        `${job.jobId} (${String(reconciled)} reconciled, ${String(denied)} denied, ${String(unsupported)} unsupported)`,
      );
    } else {
      refused.push(job.jobId);
    }
  }
  return { refused, settled };
});

const program = Effect.gen(function* settleOnBoot() {
  const environment = yield* Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT');
  if (environment !== 'stage') {
    return yield* new SymmyDeadJobSettlementError({ reason: 'The dead Symmy job settlement runs on stage only' });
  }
  const { refused, settled } = yield* settleDeadSymmyJobs();
  for (const job of settled) {
    yield* Console.log(`[symmy-demo-dead-job-settlement] settled job ${job}`);
  }
  for (const job of refused) {
    yield* Console.error(
      `[symmy-demo-dead-job-settlement] job ${job} left running: its owner calls must be reconciled with scripts/ops/settle-released-symmy-job.mts`,
    );
  }
  return yield* Console.log(
    `[symmy-demo-dead-job-settlement] ${String(settled.length)} settled, ${String(refused.length)} left for an operator`,
  );
});

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.effectDiscard(program).pipe(
      Layer.provide(ApplicationCompositionAuthorityAdminDatabaseLive),
      Layer.provide(NodeServices.layer),
      Layer.build,
      Effect.scoped,
      Effect.tapError(() => Console.error('[symmy-demo-dead-job-settlement] failed; no job was settled')),
    ),
  );
}
