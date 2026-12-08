import type { ActionServiceFactory, ScopedRoutineInvocationError, ScopedRoutineInvoker } from '@app/core-runtime';
import { PersistenceFailure, defineScopedRoutine } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import type {
  RegisterStorefrontApplicationPayload,
  ReviseStorefrontApplicationPayload,
} from '../../shared/action-contracts.ts';
import type {
  RegisterStorefrontClientBindingPayload,
  RevokeStorefrontClientBindingPayload,
} from '../../shared/actions/storefront-client-binding.ts';
import { StorefrontApplicationResourceIdSchema } from '../../shared/resources/storefront-application.ts';
import { Effect, Match, Schema } from 'effect';
import { indexStorefrontApplication } from '../search/storefront-application-staff-index.ts';
import type { StorefrontApplicationStaffIndexWrite } from '../search/storefront-application-staff-index.ts';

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
  /** Indexes a created application through the staff writers of this module in the same transaction. */
  readonly register: (
    command: RegisterCommand,
  ) => Effect.Effect<RegisterStorefrontApplicationOutcome, PersistenceFailure, CoreSearchStaffWriters>;
  /** Indexes a revised application through the staff writers of this module in the same transaction. */
  readonly revise: (
    command: ReviseCommand,
  ) => Effect.Effect<ReviseStorefrontApplicationOutcome, PersistenceFailure, CoreSearchStaffWriters>;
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

const isNotProvisioned = Schema.is(CoreSearchStaffNotProvisioned);
/**
 * The command's failure when its staff entry cannot be written. A Tenant whose OntOS Search corpus
 * Core has not provisioned is named as such, so the operator activates the module; nothing is
 * skipped.
 */
const indexingUnavailable = (cause: unknown): PersistenceFailure =>
  new PersistenceFailure({
    cause,
    reason: isNotProvisioned(cause)
      ? 'OntOS Search is not provisioned for this Tenant: activate Storefront Registry for the Tenant before changing Storefront applications'
      : 'The Storefront application OntOS Search entry could not be written in its transaction',
  });

/**
 * Indexes in the Storefront application unit of the OntOS staff corpus every head revision a
 * command of this business transaction committed: a created application and a revised one, each
 * once. A replayed command commits no revision and writes nothing. A staff write that fails, an
 * unprovisioned unit included, fails the command, so the application and its entry commit or roll
 * back together. Client binding commands change no indexed fact and never ask for a writer.
 */
const indexingStorefrontAdministration = (
  persistence: StorefrontAdministrationPersistence,
  write: Pick<StorefrontApplicationStaffIndexWrite, 'scope' | 'transaction'>,
): StorefrontAdministrationPersistence => {
  const indexed = (storefrontApplicationId: string, revision: number) =>
    indexStorefrontApplication({ ...write, revision, storefrontApplicationId }).pipe(
      Effect.mapError(indexingUnavailable),
    );
  return {
    ...persistence,
    register: (command) =>
      persistence.register(command).pipe(
        Effect.tap((outcome) =>
          Match.value(outcome).pipe(
            Match.tag('created', ({ revision, storefrontApplicationId }) => indexed(storefrontApplicationId, revision)),
            Match.orElse(() => Effect.void),
          ),
        ),
      ),
    revise: (command) =>
      persistence.revise(command).pipe(
        Effect.tap((outcome) =>
          Match.value(outcome).pipe(
            Match.tag('revised', ({ revision, storefrontApplicationId }) => indexed(storefrontApplicationId, revision)),
            Match.orElse(() => Effect.void),
          ),
        ),
      ),
  };
};

export const storefrontAdministrationPersistenceForScope: ActionServiceFactory<StorefrontAdministrationPersistence> = (
  transaction,
  scope,
) =>
  Effect.succeed(
    indexingStorefrontAdministration(storefrontAdministrationPersistence(transaction), { scope, transaction }),
  );
