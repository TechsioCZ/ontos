import type { ActionServiceFactory, ScopedRoutineInvocationError, ScopedRoutineInvoker } from '@app/core-runtime';
import { PersistenceFailure, defineScopedRoutine } from '@app/core-runtime';
import type { RegisterStorefrontApplicationPayload } from '../../shared/actions/register-storefront-application.ts';
import type { ReviseStorefrontApplicationPayload } from '../../shared/actions/revise-storefront-application.ts';
import type {
  RegisterStorefrontClientBindingPayload,
  RevokeStorefrontClientBindingPayload,
} from '../../shared/actions/storefront-client-binding.ts';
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

const CommandContextSchema = Schema.Struct({
  actionInvocationId: ActionInvocationIdSchema,
  principalId: PrincipalIdSchema,
  recordedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
});
type CommandContext = typeof CommandContextSchema.Type;
type RegisterCommand = RegisterStorefrontApplicationPayload & CommandContext;
type ReviseCommand = ReviseStorefrontApplicationPayload & CommandContext;
type BindClientCommand = RegisterStorefrontClientBindingPayload & CommandContext;
type RevokeClientCommand = RevokeStorefrontClientBindingPayload & CommandContext;
type BindClientOutcome = typeof BindOutcomeSchema.Type;
type RevokeClientOutcome = typeof RevokeClientOutcomeSchema.Type;
type RegisterStorefrontApplicationOutcome = typeof RegisterOutcomeSchema.Type;
type ReviseStorefrontApplicationOutcome = typeof ReviseOutcomeSchema.Type;

export interface StorefrontAdministrationPersistence {
  readonly bindClient: (command: BindClientCommand) => Effect.Effect<BindClientOutcome, PersistenceFailure>;
  readonly register: (
    command: RegisterCommand,
  ) => Effect.Effect<RegisterStorefrontApplicationOutcome, PersistenceFailure>;
  readonly revise: (command: ReviseCommand) => Effect.Effect<ReviseStorefrontApplicationOutcome, PersistenceFailure>;
  readonly revokeClient: (command: RevokeClientCommand) => Effect.Effect<RevokeClientOutcome, PersistenceFailure>;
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
  register: (command) => invoke(transaction, registerRoutine, command, RegisterOutcomeSchema),
  revise: (command) => invoke(transaction, reviseRoutine, command, ReviseOutcomeSchema),
  revokeClient: (command) => invoke(transaction, revokeClientRoutine, command, RevokeClientOutcomeSchema),
});

export const storefrontAdministrationPersistenceForScope: ActionServiceFactory<StorefrontAdministrationPersistence> = (
  transaction,
) => Effect.succeed(storefrontAdministrationPersistence(transaction));
