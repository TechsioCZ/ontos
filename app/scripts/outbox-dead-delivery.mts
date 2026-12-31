#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Cause, Console, Effect, Layer, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import { ApplicationCompositionAuthorityError } from '../packages/core-runtime/src/modules/application-composition-authority.ts';
import {
  OutboxDeliveryResolutionError,
  describeDeadOutboxDeliveries,
  listDeadOutboxDeliveries,
  resolveDeadOutboxDelivery,
} from '../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import type {
  DeadOutboxDelivery,
  OutboxDeliveryResolutionReceipt,
} from '../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from './application-composition-authority-publication.mts';

export class OutboxDeadDeliveryCommandError extends Schema.TaggedError<OutboxDeadDeliveryCommandError>()(
  'OutboxDeadDeliveryCommandError',
  { reason: Schema.String },
) {
  /** The code-authored reason is the failure line the runtime prints; without it the line names only the class. */
  override get message(): string {
    return this.reason;
  }
}

const WORKER_KEY_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const COMPOSITION_REVISION_PATTERN = /^[a-f0-9]{64}$/u;
const LOWERCASE_PATTERN = /^[^A-Z]*$/u;
const MAX_OPERATOR_LENGTH = 200;
const MAX_REASON_LENGTH = 2000;
const MAX_LIST_LIMIT = 500;

const canonicalUuid = Schema.String.check(Schema.isUUID(), Schema.isPattern(LOWERCASE_PATTERN));
const TenantIdSchema = canonicalUuid.pipe(Schema.brand('OutboxResolutionTenantId'));
const MessageIdSchema = canonicalUuid.pipe(Schema.brand('OutboxResolutionMessageId'));
const WorkerKeySchema = Schema.String.check(Schema.isPattern(WORKER_KEY_PATTERN)).pipe(
  Schema.brand('OutboxResolutionWorkerKey'),
);
const RevisionSchema = Schema.String.check(Schema.isPattern(COMPOSITION_REVISION_PATTERN)).pipe(
  Schema.brand('OutboxResolutionCompositionRevision'),
);
const BoundedText = (maximum: number) =>
  Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum), Schema.isPattern(/^[^\r\n\t]*$/u));

/** One exact dead delivery and the durable operator evidence for acting on it. */
export const OutboxDeadDeliveryResolutionArgumentsSchema = Schema.Struct({
  messageId: MessageIdSchema,
  operator: BoundedText(MAX_OPERATOR_LENGTH),
  reason: BoundedText(MAX_REASON_LENGTH),
  tenantId: TenantIdSchema,
  workerKey: WorkerKeySchema,
});
export type OutboxDeadDeliveryResolutionFlags = typeof OutboxDeadDeliveryResolutionArgumentsSchema.Encoded;

export const OutboxDeadDeliveryListArgumentsSchema = Schema.Struct({
  limit: Schema.Int.check(Schema.isBetween({ maximum: MAX_LIST_LIMIT, minimum: 1 })),
  tenantId: Schema.optional(TenantIdSchema),
  trackedRevision: Schema.optional(RevisionSchema),
});
export type OutboxDeadDeliveryListFlags = typeof OutboxDeadDeliveryListArgumentsSchema.Encoded;

const invalidArguments = (reason: string) => () => new OutboxDeadDeliveryCommandError({ reason });

/** Validates operator input before any database connection is opened. */
export const decodeOutboxDeadDeliveryResolutionArguments = (flags: OutboxDeadDeliveryResolutionFlags) =>
  Schema.decodeEffect(OutboxDeadDeliveryResolutionArgumentsSchema)(flags).pipe(
    Effect.mapError(
      invalidArguments(
        'Expected lowercase --tenant-id and --message-id UUIDs, an owned --worker-key, and a single-line ' +
          `--operator (at most ${String(MAX_OPERATOR_LENGTH)} characters) and --reason (at most ${String(MAX_REASON_LENGTH)})`,
      ),
    ),
  );

export const decodeOutboxDeadDeliveryListArguments = (flags: OutboxDeadDeliveryListFlags) =>
  Schema.decodeEffect(OutboxDeadDeliveryListArgumentsSchema)(flags).pipe(
    Effect.mapError(
      invalidArguments(
        `Expected an optional lowercase --tenant-id UUID, an optional 64-hex --tracked-revision, and --limit from 1 to ${String(MAX_LIST_LIMIT)}`,
      ),
    ),
  );

/**
 * The outcome of one resolution, as a public log may carry it (the DEV workflow mode `outbox-dead-delivery` prints it
 * into a public GitHub Actions log): the action, the delivery id and the ids that name the delivery, nothing else. The
 * receipt's `recordedBy` is a database role name and stays in the resolution ledger.
 */
export const resolutionOutcomeLine = (
  receipt: Pick<
    OutboxDeliveryResolutionReceipt,
    'action' | 'outboxDeliveryId' | 'outboxMessageId' | 'tenantId' | 'workerKey'
  >,
): string =>
  `${receipt.action === 'redrive' ? 'Redrove' : 'Released'} delivery ${receipt.outboxDeliveryId}: ` +
  `--tenant-id ${receipt.tenantId} --message-id ${receipt.outboxMessageId} --worker-key ${receipt.workerKey}`;

const isResolutionError = Schema.is(OutboxDeliveryResolutionError);
const isAuthorityError = Schema.is(ApplicationCompositionAuthorityError);
const isCommandError = Schema.is(OutboxDeadDeliveryCommandError);

/** A failure's code and code-authored reason, or its class alone: never its cause, which can name a role or a host. */
const failureSummary = (problem: { readonly _tag: string }): string => {
  if (isResolutionError(problem) || isAuthorityError(problem)) {
    return `${problem.code}: ${problem.reason}`;
  }
  return isCommandError(problem) ? problem.reason : problem._tag;
};

const causeSummary = (cause: Cause.Cause<{ readonly _tag: string }>): string =>
  Option.match(Cause.findErrorOption(cause), { onNone: () => 'a defect or an interruption', onSome: failureSummary });

/**
 * A failed resolution as a public log may carry it. The database's own errors (a connection, a login, a trigger) can
 * name roles, hosts and connection details, so their cause never leaves this process.
 */
export const resolutionFailure = (action: 'redrive' | 'release', cause: Cause.Cause<{ readonly _tag: string }>) =>
  new OutboxDeadDeliveryCommandError({ reason: `The ${action} did not take effect (${causeSummary(cause)})` });

/** A failed list, summarized as a failed resolution is. */
export const listFailure = (cause: Cause.Cause<{ readonly _tag: string }>) =>
  new OutboxDeadDeliveryCommandError({ reason: `The list did not complete (${causeSummary(cause)})` });

/**
 * One dead delivery of `list`, on one line: the arguments that name it, its delivery id, consumer, tracked revision,
 * the time it died and its last error, whose line breaks and other control characters become spaces so that it stays
 * on this line. The STABLE workflow mode `outbox-dead-delivery` (ops/zerops-stable/outbox-dead-delivery.mjs) reads it
 * and prints only the ids, the worker key, the attempts and the time.
 */
export const deadDeliveryListLine = (delivery: DeadOutboxDelivery): string =>
  `${describeDeadOutboxDeliveries([delivery])} delivery=${delivery.outboxDeliveryId} ` +
  `outcome=check-required consumer=${delivery.consumerModuleKey} trackedRevision=${delivery.completionOriginalRevision ?? 'none'} ` +
  `deadSince=${delivery.updatedAt.toISOString()} ` +
  `lastError=${delivery.lastError === null ? 'none' : delivery.lastError.replaceAll(/\p{Cc}+/gu, ' ')}`;

const resolutionFlags = {
  messageId: Flag.String('message-id').pipe(Flag.withDescription('Dead delivery Outbox message id')),
  operator: Flag.String('operator').pipe(Flag.withDescription('Who decides, recorded with the resolution')),
  reason: Flag.String('reason').pipe(Flag.withDescription('Why, recorded with the resolution')),
  tenantId: Flag.String('tenant-id').pipe(Flag.withDescription('Tenant that owns the message')),
  workerKey: Flag.String('worker-key').pipe(Flag.withDescription('Consumer Worker key of the delivery')),
};

const resolveCommand = (action: 'redrive' | 'release', description: string) =>
  Command.make(action, resolutionFlags, (flags) =>
    Effect.gen(function* resolveDeadDelivery() {
      const input = yield* decodeOutboxDeadDeliveryResolutionArguments(flags);
      const database = yield* CoreDatabase;
      const receipt = yield* database.executor.transaction((transaction) =>
        resolveDeadOutboxDelivery(transaction, {
          action,
          operatorName: input.operator,
          outboxMessageId: input.messageId,
          reason: input.reason,
          tenantId: input.tenantId,
          workerKey: input.workerKey,
        }),
      );
      yield* Console.log(resolutionOutcomeLine(receipt));
    }).pipe(Effect.catchCause((cause) => Effect.fail(resolutionFailure(action, cause)))),
  ).pipe(
    Command.withDescription(description),
    // Opening the database fails the same way: summarized, never with its cause.
    Command.provide(() =>
      ApplicationCompositionAuthorityAdminDatabaseLive.pipe(
        Layer.catchCause((cause) => Layer.effect(CoreDatabase, Effect.fail(resolutionFailure(action, cause)))),
      ),
    ),
  );

const listCommand = Command.make(
  'list',
  {
    limit: Flag.Int('limit').pipe(Flag.withDefault(100)),
    tenantId: Flag.String('tenant-id').pipe(Flag.optional),
    trackedRevision: Flag.String('tracked-revision').pipe(Flag.optional),
  },
  ({ limit, tenantId, trackedRevision }) =>
    Effect.gen(function* listDeadDeliveries() {
      const flags = {
        limit,
        tenantId: Option.getOrUndefined(tenantId),
        trackedRevision: Option.getOrUndefined(trackedRevision),
      } satisfies OutboxDeadDeliveryListFlags;
      const input = yield* decodeOutboxDeadDeliveryListArguments(flags);
      const database = yield* CoreDatabase;
      const dead = yield* listDeadOutboxDeliveries(database.executor, input);
      if (dead.length === 0) {
        return yield* Console.log('No dead Outbox deliveries match.');
      }
      for (const delivery of dead) {
        yield* Console.log(deadDeliveryListLine(delivery));
      }
      return yield* Effect.void;
    }).pipe(Effect.catchCause((cause) => Effect.fail(listFailure(cause)))),
).pipe(
  Command.withDescription('List dead Outbox deliveries, optionally only those tracked for one composition'),
  Command.provide(() =>
    ApplicationCompositionAuthorityAdminDatabaseLive.pipe(
      Layer.catchCause((cause) => Layer.effect(CoreDatabase, Effect.fail(listFailure(cause)))),
    ),
  ),
);

const cli = Command.make('outbox-dead-delivery').pipe(
  Command.withSubcommands([
    listCommand,
    resolveCommand('redrive', 'Return one dead delivery to pending with a fresh attempt budget'),
    resolveCommand('release', 'Resolve one dead delivery without delivery, clearing its completion debt'),
  ]),
);

export const main = Command.run({ version: '1.0.0' })(cli);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
  );
}
