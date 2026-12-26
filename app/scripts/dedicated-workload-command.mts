import { NodeCrypto } from '@effect/platform-node';
import { Console, Context, Effect, Layer, Schema, Struct } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';

import type {
  DedicatedEnrollmentCommand,
  StorefrontClientEnrollmentError,
  StorefrontClientEnrollmentReceipt,
} from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import type { CoreDatabaseExecutor } from '../packages/core-runtime/src/db/types.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from './application-composition-authority-publication.mts';
import { StorefrontClientCore, StorefrontClientCoreLive } from './storefront-client-core.mts';
import { StorefrontClientCommandError } from './storefront-client-error.mts';
import { RevokeArgumentsSchema } from './storefront-client.mts';
import { listed, operatorGatewayContext, sayWhy } from './storefront-operator.mts';

/*
 * The `register` and `revoke` of an operator command that gives one machine Principal its one dedicated workload. The
 * binding is written over the administrative database identity; the operator is the Principal of
 * `ONTOS_OPERATOR_API_KEY`, recorded with the change.
 */

/** The Core side of the enrollment, apart from I/O so a test can stand in for the database. */
export class DedicatedWorkloadCore extends Context.Service<
  DedicatedWorkloadCore,
  {
    readonly change: (
      command: DedicatedEnrollmentCommand,
    ) => Effect.Effect<StorefrontClientEnrollmentReceipt, StorefrontClientCommandError, SecureRandom.SecureRandom>;
  }
>()('@app/scripts/DedicatedWorkloadCore') {}

type ChangeEnrollment = (
  executor: CoreDatabaseExecutor,
  command: DedicatedEnrollmentCommand,
) => Effect.Effect<StorefrontClientEnrollmentReceipt, StorefrontClientEnrollmentError, SecureRandom.SecureRandom>;

const dedicatedWorkloadCoreLive = (change: ChangeEnrollment) =>
  Layer.effect(
    DedicatedWorkloadCore,
    Effect.gen(function* dedicatedWorkloadCore() {
      const { executor } = yield* CoreDatabase;
      return {
        change: (command) =>
          change(executor, command).pipe(Effect.mapError(({ reason }) => new StorefrontClientCommandError({ reason }))),
      };
    }),
  );

const DedicatedArgumentsSchema = Schema.Struct(Struct.omit(RevokeArgumentsSchema.fields, ['expectedRevision']));
type DedicatedFlags = typeof DedicatedArgumentsSchema.Encoded;

/** Validates operator input before any connection is opened. */
export const decodeDedicatedArguments = (flags: DedicatedFlags) =>
  Schema.decodeEffect(DedicatedArgumentsSchema)(flags).pipe(
    Effect.mapError(
      () =>
        new StorefrontClientCommandError({
          reason:
            'Expected lowercase --tenant-id and --principal-id UUIDs, a bare https --shell-origin (http only on loopback) ' +
            'and a single-line --reason',
        }),
    ),
  );

export const changeDedicatedWorkload = Effect.fn('DedicatedWorkloadCommand.change')(function* change(
  input: typeof DedicatedArgumentsSchema.Type,
  action: { readonly action: 'register'; readonly rebindRevoked: boolean } | { readonly action: 'revoke' },
  operatorAudience?: 'shell-super-app',
) {
  const core = yield* DedicatedWorkloadCore;
  const { activeCompositionRevision } = yield* StorefrontClientCore;
  const { operatorPrincipalId } = yield* operatorGatewayContext(
    { ...input, activeCompositionRevision },
    operatorAudience,
  );
  const receipt = yield* core.change({
    ...action,
    operator: operatorPrincipalId,
    principalId: input.principalId,
    reason: input.reason,
    tenantId: input.tenantId,
  });
  yield* Console.log(
    `${action.action === 'register' ? 'Registered' : 'Revoked'} as ${operatorPrincipalId}: Core workloads changed now: ` +
      `${listed(receipt.changedWorkloads)}. Active workloads of the Principal: ${listed(receipt.activeWorkloads)}`,
  );
  return receipt;
});

interface DedicatedWorkloadCommand {
  readonly change: ChangeEnrollment;
  readonly name: string;
  readonly operatorAudience?: 'shell-super-app';
  readonly registerDescription: string;
  readonly revokeDescription: string;
}

export const dedicatedWorkloadCommand = ({
  change,
  name,
  operatorAudience,
  registerDescription,
  revokeDescription,
}: DedicatedWorkloadCommand) => {
  const commandServices = () => {
    const admin = Layer.mergeAll(ApplicationCompositionAuthorityAdminDatabaseLive, NodeCrypto.layer);
    return Layer.mergeAll(
      dedicatedWorkloadCoreLive(change).pipe(Layer.provide(admin)),
      StorefrontClientCoreLive.pipe(Layer.provide(admin)),
      NodeCrypto.layer,
      FetchHttpClient.layer,
    );
  };
  const flags = {
    principalId: Flag.String('principal-id').pipe(Flag.withDescription('The Principal the workload is bound to')),
    reason: Flag.String('reason').pipe(Flag.withDescription('Why, recorded with the change')),
    shellOrigin: Flag.String('shell-origin').pipe(
      Flag.withDescription('Origin of the Shell, e.g. https://shell.example'),
    ),
    tenantId: Flag.String('tenant-id').pipe(Flag.withDescription('Tenant of the Principal and of the operator')),
  };
  const registerCommand = Command.make(
    'register',
    {
      ...flags,
      rebindRevoked: Flag.Boolean('rebind-revoked').pipe(
        Flag.withDefault(false),
        Flag.withDescription('Bind again a Principal whose binding was revoked'),
      ),
    },
    ({ rebindRevoked, ...identity }) =>
      decodeDedicatedArguments(identity).pipe(
        Effect.flatMap((input) =>
          changeDedicatedWorkload(input, { action: 'register', rebindRevoked }, operatorAudience),
        ),
        sayWhy,
      ),
  ).pipe(Command.withDescription(registerDescription), Command.provide(commandServices));
  const revokeCommand = Command.make('revoke', flags, (identity) =>
    decodeDedicatedArguments(identity).pipe(
      Effect.flatMap((input) => changeDedicatedWorkload(input, { action: 'revoke' }, operatorAudience)),
      sayWhy,
    ),
  ).pipe(Command.withDescription(revokeDescription), Command.provide(commandServices));
  return Command.make(name).pipe(Command.withSubcommands([registerCommand, revokeCommand]));
};
