#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { AccessProjectionCompiler } from '@app/core-runtime/access/intent/projection-compiler';
import { recoverTenantAccessWrite } from '@app/core-runtime/access/intent/projection-writer';
import { TenantIntentLoaderLive } from '@app/core-runtime/access/intent/tenant-intent-loader';
import { AccessWriteJournalStoreLive } from '@app/core-runtime/access/lifecycle/persistence/journal-store';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { DatabaseConfig, parseDatabaseConfig } from '@app/core-runtime';
import { Config, Console, Effect, Layer, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';

/**
 * `access:write:recover` — frees a tenant whose access write ended with its process while it held the
 * tenant's fence. The operator names the tenant and the operation the refusals report as the holder, and
 * states with `--confirm-writer-stopped` that the process which ran it no longer does; nothing in the store
 * can tell. `--operator` and `--reason` are required and are written to the log with the operation. The recovery itself refuses any operation that does not hold the fence.
 */

export class AccessWriteRecoveryCommandError extends Schema.TaggedError<AccessWriteRecoveryCommandError>()(
  'AccessWriteRecoveryCommandError',
  { reason: Schema.String },
) {}

const MAX_OPERATOR_LENGTH = 200;
const MAX_REASON_LENGTH = 2000;
const canonicalUuid = Schema.String.check(Schema.isUUID(), Schema.isPattern(/^[^A-Z]*$/u));
const BoundedText = (maximum: number) =>
  Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum), Schema.isPattern(/^[^\r\n\t]*$/u));
const ArgumentsSchema = Schema.Struct({
  operationId: canonicalUuid.pipe(Schema.brand('AccessOperationId')),
  operator: BoundedText(MAX_OPERATOR_LENGTH),
  reason: BoundedText(MAX_REASON_LENGTH),
  tenantId: canonicalUuid.pipe(Schema.brand('TenantId')),
});

const refusal = (reason: string) => new AccessWriteRecoveryCommandError({ reason });

const runtimeLayer = Layer.unwrap(
  Effect.gen(function* recoveryRuntime() {
    const adminUrl = yield* Config.Redacted('DATABASE_ADMIN_URL');
    const configuration = yield* parseDatabaseConfig({ DATABASE_URL: Redacted.value(adminUrl) });
    const spiceDb = yield* loadSpiceDbConfig();
    const database = CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(DatabaseConfig, configuration)),
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
    );
    const engine = Layer.effect(
      AccessProjectionCompiler,
      Effect.acquireRelease(
        Effect.sync(() => makeAccessProjectionTransport(spiceDb)),
        (transport) => Effect.sync(() => transport.close()),
      ).pipe(Effect.map((transport) => makeAccessProjectionCompiler(transport))),
    );
    const stores = Layer.mergeAll(TenantIntentLoaderLive, AccessWriteJournalStoreLive).pipe(Layer.provide(database));
    return Layer.mergeAll(engine, stores, SecureRandom.layerWebCrypto);
  }),
);

const command = Command.make(
  'access-write-recover',
  {
    confirmWriterStopped: Flag.Boolean('confirm-writer-stopped').pipe(Flag.withDefault(false)),
    operationId: Flag.String('operation-id').pipe(Flag.withDescription('Operation that holds the scope fence')),
    operator: Flag.String('operator').pipe(Flag.withDescription('Who recovers, written to the log')),
    reason: Flag.String('reason').pipe(Flag.withDescription('Why, written to the log')),
    tenantId: Flag.String('tenant-id').pipe(Flag.withDescription('Tenant whose fence it holds')),
  },
  ({ confirmWriterStopped, operationId, operator, reason, tenantId }) =>
    Effect.gen(function* recoverAccessWriteCommand() {
      if (!confirmWriterStopped) {
        return yield* refusal(
          'Stop the process that ran the operation, then pass --confirm-writer-stopped; a running writer must not be recovered',
        );
      }
      const input = yield* Schema.decodeEffect(ArgumentsSchema)({ operationId, operator, reason, tenantId }).pipe(
        Effect.mapError(() =>
          refusal(
            'Expected lowercase --tenant-id and --operation-id UUIDs and a single-line --operator ' +
              `(at most ${String(MAX_OPERATOR_LENGTH)} characters) and --reason (at most ${String(MAX_REASON_LENGTH)})`,
          ),
        ),
      );
      const recovered = yield* recoverTenantAccessWrite(input).pipe(
        Effect.mapError((error) => ('code' in error ? refusal(`${error.code}: ${error.reason}`) : error)),
      );
      return yield* Console.log(
        recovered.outcome === 'completed'
          ? `Projected the tenant's current access intent as operation ${recovered.operationId}, superseding ${recovered.supersededOperationId}; the scope fence is Ready`
          : `Released the scope fence of access operation ${recovered.operationId}, which had already committed`,
      );
    }),
).pipe(Command.provide(() => runtimeLayer));

const isCommandError = Schema.is(AccessWriteRecoveryCommandError);

export const main = Command.run(command, { version: '1.0.0' }).pipe(
  // A refusal prints its reason alone, never the stack of a failure the operator can act on.
  Effect.tapError((failure) =>
    Console.error(`Access write recovery failed: ${isCommandError(failure) ? failure.reason : String(failure)}`),
  ),
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
    { disableErrorReporting: true },
  );
}
