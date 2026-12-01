#!/usr/bin/env node
import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { changeStorefrontClientEnrollment } from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import type { StorefrontClientEnrollmentCommand } from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from './application-composition-authority-publication.mts';

/*
 * The operator command that connects one Storefront Client, and ends it, in any deployment (#1417). It is authorized
 * by holding the administrative database identity; no HTTP route offers it. Runbook:
 * `docs/runbooks/commerce-storefront-client-credentials.md`.
 */

export class StorefrontClientCommandError extends Schema.TaggedError<StorefrontClientCommandError>()(
  'StorefrontClientCommandError',
  { reason: Schema.String },
) {}

const LOWERCASE_PATTERN = /^[^A-Z]*$/u;
const MAX_OPERATOR_LENGTH = 200;
const MAX_REASON_LENGTH = 2000;

const canonicalUuid = Schema.String.check(Schema.isUUID(), Schema.isPattern(LOWERCASE_PATTERN));
const TenantIdSchema = canonicalUuid.pipe(Schema.brand('StorefrontClientCommandTenantId'));
const PrincipalIdSchema = canonicalUuid.pipe(Schema.brand('StorefrontClientCommandPrincipalId'));
const BoundedText = (maximum: number) =>
  Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum), Schema.isPattern(/^[^\r\n\t]*$/u));

export const StorefrontClientArgumentsSchema = Schema.Struct({
  operator: BoundedText(MAX_OPERATOR_LENGTH),
  principalId: PrincipalIdSchema,
  reason: BoundedText(MAX_REASON_LENGTH),
  tenantId: TenantIdSchema,
});
export type StorefrontClientFlags = typeof StorefrontClientArgumentsSchema.Encoded;

/** Validates operator input before any database connection is opened. */
export const decodeStorefrontClientArguments = (flags: StorefrontClientFlags) =>
  Schema.decodeEffect(StorefrontClientArgumentsSchema)(flags).pipe(
    Effect.mapError(
      () =>
        new StorefrontClientCommandError({
          reason:
            'Expected lowercase --tenant-id and --principal-id UUIDs and a single-line ' +
            `--operator (at most ${String(MAX_OPERATOR_LENGTH)} characters) and --reason (at most ${String(MAX_REASON_LENGTH)})`,
        }),
    ),
  );

const identityFlags = {
  operator: Flag.String('operator').pipe(Flag.withDescription('Who decides, recorded with the change')),
  principalId: Flag.String('principal-id').pipe(Flag.withDescription('The service Principal that is the client_id')),
  reason: Flag.String('reason').pipe(Flag.withDescription('Why, recorded with the change')),
  tenantId: Flag.String('tenant-id').pipe(Flag.withDescription('Tenant of the Principal')),
};

const listed = (workloadKeys: readonly string[]) => (workloadKeys.length === 0 ? 'none' : workloadKeys.join(', '));

const run = Effect.fn('StorefrontClientCommand.run')(function* runCommand(command: StorefrontClientEnrollmentCommand) {
  const database = yield* CoreDatabase;
  const receipt = yield* changeStorefrontClientEnrollment(database.executor, command);
  const verb = command.action === 'register' ? 'Registered' : 'Revoked';
  yield* Console.log(
    `${verb}: ${listed(receipt.changedWorkloads)}. Active workloads of Principal ${command.principalId}: ${listed(
      receipt.activeWorkloads,
    )}`,
  );
});

/** The runtime logs a typed failure without its fields, so the operator is told the reason first. */
const sayWhy = <Value, Failure extends { readonly reason: string }, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) => Effect.tapError(effect, ({ reason }) => Console.error(`Nothing was changed: ${reason}`));

const commandServices = () => Layer.mergeAll(ApplicationCompositionAuthorityAdminDatabaseLive, NodeCrypto.layer);

const registerCommand = Command.make(
  'register',
  {
    ...identityFlags,
    identityProvider: Flag.Boolean('identity-provider').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Also bind core.identity-provider, which a storefront with signed-in customers needs'),
    ),
    rebindRevoked: Flag.Boolean('rebind-revoked').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Bind a revoked client again; revoke its old keys first'),
    ),
  },
  ({ identityProvider, rebindRevoked, ...flags }) =>
    decodeStorefrontClientArguments(flags).pipe(
      Effect.flatMap((input) => run({ ...input, action: 'register', identityProvider, rebindRevoked })),
      sayWhy,
    ),
).pipe(
  Command.withDescription('Register one service Principal as a Storefront Client; repeating it changes nothing'),
  Command.provide(commandServices),
);

const revokeCommand = Command.make('revoke', identityFlags, (flags) =>
  decodeStorefrontClientArguments(flags).pipe(
    Effect.flatMap((input) => run({ ...input, action: 'revoke' })),
    sayWhy,
  ),
).pipe(
  Command.withDescription('End the Storefront Client workload bindings; repeating it changes nothing'),
  Command.provide(commandServices),
);

const cli = Command.make('storefront-client').pipe(Command.withSubcommands([registerCommand, revokeCommand]));

export const main = Command.run({ version: '1.0.0' })(cli);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
  );
}
