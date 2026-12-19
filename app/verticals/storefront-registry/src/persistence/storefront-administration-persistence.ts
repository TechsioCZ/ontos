import type {
  ChangeStorefrontLanguagePayloadSchema,
  ChangeStorefrontAddressPayloadSchema,
  ManageStorefrontReaderPayloadSchema,
} from '../../shared/action-contracts.ts';
import type { ActionServiceFactory, ScopedRoutineInvocationError, ScopedRoutineInvoker } from '@app/core-runtime';
import { PersistenceFailure, defineScopedRoutine } from '@app/core-runtime';
import { StorefrontHostSchema } from '@app/storefront-registry-contracts/storefront-host';
import type { RegisterStorefrontApplicationPayload } from '../../shared/actions/register-storefront-application.ts';
import type { ReviseStorefrontApplicationPayload } from '../../shared/actions/revise-storefront-application.ts';
import type {
  RegisterStorefrontClientBindingPayload,
  RevokeStorefrontClientBindingPayload,
} from '../../shared/actions/storefront-client-binding.ts';
import type {
  ClaimStorefrontHostPayload,
  ReleaseStorefrontHostPayload,
  TransferStorefrontHostPayload,
} from '../../shared/actions/storefront-host.ts';
import type { SetStorefrontDispatchTimePayload } from '../../shared/actions/set-storefront-dispatch-time.ts';
import { StorefrontApplicationResourceIdSchema } from '../../shared/resources/storefront-application.ts';
import { Effect, Schema } from 'effect';

const OWNER_MODULE_KEY = 'commerce.storefront-registry';
const positiveRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const generation = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const uuid = Schema.String.check(Schema.isUUID());
const ActionInvocationIdSchema = uuid.pipe(Schema.brand('StorefrontActionInvocationId'), Schema.decodeTo(uuid));
const PrincipalIdSchema = uuid.pipe(Schema.brand('StorefrontPrincipalId'), Schema.decodeTo(uuid));

const ConflictOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('application_already_registered', {}),
  Schema.TaggedStruct('application_not_found', {}),
  Schema.TaggedStruct('revision_conflict', { actualRevision: positiveRevision }),
  Schema.TaggedStruct('retired_lifecycle_terminal', {}),
]);
const RegisterOutcomeSchema = Schema.Union([
  ConflictOutcomeSchema,
  Schema.TaggedStruct('created', {
    changed: Schema.Literal(true),
    generation,
    revision: Schema.Literal(1),
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
  Schema.TaggedStruct('reused', {
    changed: Schema.Literal(false),
    generation,
    revision: Schema.Literal(1),
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
]);
const ReviseOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('routing_address_conflict', {}),
  Schema.TaggedStruct('routing_host_not_current', {}),
  ConflictOutcomeSchema,
  Schema.TaggedStruct('revised', {
    changed: Schema.Literal(true),
    generation,
    previousRevision: positiveRevision,
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
  Schema.TaggedStruct('reused', {
    changed: Schema.Literal(false),
    generation,
    previousRevision: positiveRevision,
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
]);

const BindOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('application_already_bound', {}),
  Schema.TaggedStruct('application_not_found', {}),
  Schema.TaggedStruct('binding_revoked', {}),
  Schema.TaggedStruct('principal_already_bound', {}),
  Schema.TaggedStruct('created', {
    changed: Schema.Literal(true),
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
  Schema.TaggedStruct('reused', {
    changed: Schema.Literal(false),
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
]);
const RevokeClientOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('binding_not_found', {}),
  Schema.TaggedStruct('revision_conflict', { actualRevision: positiveRevision }),
  Schema.TaggedStruct('revoked', {
    changed: Schema.Literal(true),
    previousRevision: positiveRevision,
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
  Schema.TaggedStruct('reused', {
    changed: Schema.Literal(false),
    previousRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
]);

const hostName = StorefrontHostSchema;
const ClaimHostOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('application_identity_mismatch', {}),
  Schema.TaggedStruct('application_not_current', {}),
  Schema.TaggedStruct('application_not_found', {}),
  Schema.TaggedStruct('host_already_claimed', {}),
  Schema.TaggedStruct('host_history_protected', {}),
  Schema.TaggedStruct('host_limit_reached', {}),
  Schema.TaggedStruct('revision_conflict', { actualRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  Schema.TaggedStruct('claimed', {
    changed: Schema.Literal(true),
    host: hostName,
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
  Schema.TaggedStruct('reused', {
    changed: Schema.Literal(false),
    host: hostName,
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
]);
const TransferHostOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('application_identity_mismatch', {}),
  Schema.TaggedStruct('application_not_current', {}),
  Schema.TaggedStruct('application_not_found', {}),
  Schema.TaggedStruct('host_already_claimed', {}),
  Schema.TaggedStruct('host_limit_reached', {}),
  Schema.TaggedStruct('host_not_found', {}),
  Schema.TaggedStruct('reservation_preservation_unproven', {}),
  Schema.TaggedStruct('revision_conflict', {}),
  Schema.TaggedStruct('transferred', {
    changed: Schema.Boolean,
    host: hostName,
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
]);
const ReleaseHostOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('host_not_found', {}),
  Schema.TaggedStruct('revision_conflict', { actualRevision: positiveRevision }),
  Schema.TaggedStruct('released', {
    changed: Schema.Literal(true),
    host: hostName,
    previousRevision: positiveRevision,
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
  Schema.TaggedStruct('reused', {
    changed: Schema.Literal(false),
    host: hostName,
    previousRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    revision: positiveRevision,
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
]);

const SetDispatchTimeOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('stored', { changed: Schema.Boolean }),
  Schema.TaggedStruct('application_not_found', {}),
  Schema.TaggedStruct('application_retired', {}),
]);
const MutationRowSchema = Schema.Struct({ payload: Schema.Unknown });
const parameters = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'input', type: 'jsonb' },
] as const;
const registerRoutine = defineScopedRoutine({
  name: 'register_storefront_application',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.register',
  schema: 'storefront_registry',
});
const reviseRoutine = defineScopedRoutine({
  name: 'revise_storefront_application',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.revise',
  schema: 'storefront_registry',
});

const bindClientRoutine = defineScopedRoutine({
  name: 'register_storefront_client_binding',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.bind-client',
  schema: 'storefront_registry',
});
const revokeClientRoutine = defineScopedRoutine({
  name: 'revoke_storefront_client_binding',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.revoke-client',
  schema: 'storefront_registry',
});

const claimHostRoutine = defineScopedRoutine({
  name: 'claim_storefront_host',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.claim-host',
  schema: 'storefront_registry',
});
const transferHostRoutine = defineScopedRoutine({
  name: 'transfer_storefront_host',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.transfer-host',
  schema: 'storefront_registry',
});

const releaseHostRoutine = defineScopedRoutine({
  name: 'release_storefront_host',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.release-host',
  schema: 'storefront_registry',
});
const setDispatchTimeRoutine = defineScopedRoutine({
  name: 'set_storefront_dispatch_time',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.set-dispatch-time',
  schema: 'storefront_registry',
});

const CommandContextSchema = Schema.Struct({
  actionInvocationId: ActionInvocationIdSchema,
  principalId: PrincipalIdSchema,
  recordedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
});
type CommandContext = typeof CommandContextSchema.Type;
type RegisterCommand = RegisterStorefrontApplicationPayload & CommandContext;
type ReviseCommand = (ReviseStorefrontApplicationPayload | typeof ChangeStorefrontLanguagePayloadSchema.Type) &
  CommandContext;
type BindClientCommand = RegisterStorefrontClientBindingPayload & CommandContext;
type RevokeClientCommand = RevokeStorefrontClientBindingPayload & CommandContext;
type BindClientOutcome = typeof BindOutcomeSchema.Type;
type RevokeClientOutcome = typeof RevokeClientOutcomeSchema.Type;
/** The host a command names is already normalized by the handler; the routine accepts no other spelling. */
type NormalizedHostCommand<Payload extends { readonly host: string }> = Omit<Payload, 'host'> &
  CommandContext & { readonly host: string; readonly hostNormalizerVersion: number };
type ClaimHostCommand = NormalizedHostCommand<ClaimStorefrontHostPayload>;
type ReleaseHostCommand = NormalizedHostCommand<ReleaseStorefrontHostPayload>;
type TransferHostCommand = NormalizedHostCommand<TransferStorefrontHostPayload>;
type ClaimHostOutcome = typeof ClaimHostOutcomeSchema.Type;
type ReleaseHostOutcome = typeof ReleaseHostOutcomeSchema.Type;
type TransferHostOutcome = typeof TransferHostOutcomeSchema.Type;
/** `localDevelopment` is this process's profile: the routine admits a loopback origin only when it is true. */
type SetDispatchTimeCommand = SetStorefrontDispatchTimePayload & CommandContext;
type SetDispatchTimeOutcome = typeof SetDispatchTimeOutcomeSchema.Type;
type RegisterStorefrontApplicationOutcome = typeof RegisterOutcomeSchema.Type;
type ReviseStorefrontApplicationOutcome = typeof ReviseOutcomeSchema.Type;

export interface StorefrontAdministrationPersistence {
  readonly bindClient: (command: BindClientCommand) => Effect.Effect<BindClientOutcome, PersistenceFailure>;
  readonly claimHost: (command: ClaimHostCommand) => Effect.Effect<ClaimHostOutcome, PersistenceFailure>;
  readonly register: (
    command: RegisterCommand,
  ) => Effect.Effect<RegisterStorefrontApplicationOutcome, PersistenceFailure>;
  readonly releaseHost: (command: ReleaseHostCommand) => Effect.Effect<ReleaseHostOutcome, PersistenceFailure>;
  readonly revise: (command: ReviseCommand) => Effect.Effect<ReviseStorefrontApplicationOutcome, PersistenceFailure>;
  readonly revokeClient: (command: RevokeClientCommand) => Effect.Effect<RevokeClientOutcome, PersistenceFailure>;
  readonly setDispatchTime: (
    command: SetDispatchTimeCommand,
  ) => Effect.Effect<SetDispatchTimeOutcome, PersistenceFailure>;
  readonly transferHost: (command: TransferHostCommand) => Effect.Effect<TransferHostOutcome, PersistenceFailure>;
}

const unavailable = (cause: unknown): PersistenceFailure =>
  new PersistenceFailure({ cause, reason: 'Storefront administration persistence is temporarily unavailable' });

const invoke = <A, I extends object>(
  transaction: ScopedRoutineInvoker,
  routine: typeof registerRoutine,
  input: I,
  schema: Schema.Decoder<A>,
): Effect.Effect<A, PersistenceFailure> =>
  transaction.invoke(routine, [input]).pipe(
    Effect.mapError((cause: ScopedRoutineInvocationError) => unavailable(cause)),
    Effect.flatMap(([row]) =>
      row === undefined
        ? Effect.fail(unavailable(`The ${routine.routineKey} routine returned no outcome`))
        : Schema.decodeUnknownEffect(schema)(row.payload).pipe(Effect.mapError(unavailable)),
    ),
  );

export const storefrontAdministrationPersistence = (
  transaction: ScopedRoutineInvoker,
): StorefrontAdministrationPersistence => ({
  bindClient: (command) => invoke(transaction, bindClientRoutine, command, BindOutcomeSchema),
  claimHost: (command) => invoke(transaction, claimHostRoutine, command, ClaimHostOutcomeSchema),
  register: (command) => invoke(transaction, registerRoutine, command, RegisterOutcomeSchema),
  releaseHost: (command) => invoke(transaction, releaseHostRoutine, command, ReleaseHostOutcomeSchema),
  revise: (command) => invoke(transaction, reviseRoutine, command, ReviseOutcomeSchema),
  revokeClient: (command) => invoke(transaction, revokeClientRoutine, command, RevokeClientOutcomeSchema),
  setDispatchTime: (command) => invoke(transaction, setDispatchTimeRoutine, command, SetDispatchTimeOutcomeSchema),
  transferHost: (command) => invoke(transaction, transferHostRoutine, command, TransferHostOutcomeSchema),
});

export const storefrontAdministrationPersistenceForScope: ActionServiceFactory<StorefrontAdministrationPersistence> = (
  transaction,
) => Effect.succeed(storefrontAdministrationPersistence(transaction));

const changeAddressRoutine = defineScopedRoutine({
  name: 'change_storefront_address',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.change-address',
  schema: 'storefront_registry',
});
const revisionMutationOutcome = Schema.Union([
  Schema.TaggedStruct('conflict', {}),
  Schema.TaggedStruct('accepted', { changed: Schema.Boolean, revision: positiveRevision }),
]);

export interface StorefrontAddressPersistence {
  readonly change: (
    command: CommandContext & typeof ChangeStorefrontAddressPayloadSchema.Type,
  ) => Effect.Effect<typeof revisionMutationOutcome.Type, PersistenceFailure>;
}

export const storefrontAddressPersistenceForScope: ActionServiceFactory<StorefrontAddressPersistence> = (transaction) =>
  Effect.succeed({ change: (command) => invoke(transaction, changeAddressRoutine, command, revisionMutationOutcome) });

const manageReaderRoutine = defineScopedRoutine({
  name: 'manage_storefront_reader',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters,
  resultSchema: MutationRowSchema,
  routineKey: 'storefront-administration.manage-reader',
  schema: 'storefront_registry',
});
export interface StorefrontReaderPersistence {
  readonly change: (
    command: CommandContext & typeof ManageStorefrontReaderPayloadSchema.Type,
  ) => Effect.Effect<typeof revisionMutationOutcome.Type, PersistenceFailure>;
}

export const storefrontReaderPersistenceForScope: ActionServiceFactory<StorefrontReaderPersistence> = (transaction) =>
  Effect.succeed({ change: (command) => invoke(transaction, manageReaderRoutine, command, revisionMutationOutcome) });
