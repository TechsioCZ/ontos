import { observeOperation } from './operation-telemetry.ts';
import {
  isActionRegistration,
  decodeActionPostAttemptResult,
  getActionPostAttemptHook,
  decodeActionPayload,
  decodeActionResult,
  getActionAccessAmountResolver,
  getActionAccessTargetResolver,
  getActionOwnerFactsResolver,
  getActionReducesAuthorityResolver,
  getActionDecodedSuccessHook,
  getActionOwnerPermissionTargetResolver,
  getActionHandler,
  getActionResourcePermissionTargetResolver,
  getActionServiceFactory,
} from './definition.ts';
import { lockRegisteredSourceExecutionFence } from '../access/workloads/source-execution-fence.ts';
import type { GateInput } from '../access/enforcement/contract.ts';
import { bindScopedWorkloadAdmission } from '../access/enforcement/workload-admission.ts';
import {
  loadModuleOperationAdmission,
  operationCatalogLoader,
  prepareOperationIntrinsicState,
  validateBoundOperationOwner,
  withModuleOperationExecution,
  withoutModuleOperationExecution,
} from '../modules/module-operation-execution.ts';
import type { VerticalRuntimeRegistration } from '../modules/runtime-registration.ts';
import {
  Array as EffectArray,
  Cause,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Match,
  Predicate,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
} from 'effect';
import type { SqlError } from 'effect/sql/SqlError';
import { ConnectionError, UnknownError, isSqlError } from 'effect/sql/SqlError';

import type {
  AccessActor,
  AccessDeclaration,
  AccessFieldGroup,
  AccessTarget,
} from '../authorization/access-declaration.ts';
import type { AccessAmount, AccessDecision, AccessRecordTarget } from '../access/decision/contract.ts';
import { ActionMandateDispatchBinding } from '../access/approvals/action-mandate-dispatch-binding.ts';
import { lockActionAccessFence } from '../access/approvals/action-mandate-dispatch.ts';
import { resolveGovernedAmount } from '../access/approvals/governed-amount.ts';
import type {
  ActionMandateDispatch,
  ActionProposalParked,
  MandatePrepared,
} from '../access/approvals/action-mandate-dispatch.ts';
import { CapabilityKeySchema, ModuleKeySchema, RecordKeySchema } from '../access/ids.ts';
import type { BoundAccessGate } from '../operations/access-gate.ts';
import { bindLiveAccessGate } from '../operations/access-gate.ts';
import { governByRelease } from '../access/enforcement/released-field-paths.ts';
import type { ReleasedFieldPathsService } from '../access/enforcement/released-field-paths.ts';
import { preserveFailureCause } from '../reads/run-form.ts';
import { authorizeDeclaredFieldWrites } from './field-write-authorization.ts';

import {
  decodeTrustedPrincipalContext,
  readVerifiedGatewayRecovery,
  readVerifiedGatewayPrivacyDispatch,
  readVerifiedGatewayOrganizationGovernanceRead,
  readVerifiedGatewayOrganizationProcessingRead,
  readVerifiedGatewayWorkload,
  isTrustedSupportRecoveryPrincipalContext,
  preserveSystemPrincipalContextTrust,
  readVerifiedGatewayCompositionRevision,
  readVerifiedStorefrontSearchRead,
} from '../auth/system-principal-context-provenance.ts';
import { isDatabaseCommitAcknowledgementAmbiguous } from '../database/driver-failure.ts';
import { findPostgresFailure } from '../database/postgres-failure.ts';
import { CoreDatabase as CoreDatabaseService } from '../db/client.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import {
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '../modules/active-application-composition.ts';
import type { ActiveApplicationCompositionServiceContract } from '../modules/active-application-composition.ts';
import {
  ApplicationCompositionAuthorityError,
  openGovernedTransaction,
} from '../modules/application-composition-authority.ts';
import type { OntosDeploymentIdentitySchema } from '../modules/manifest.ts';
import type { ModuleEntrypointGatewayService } from '../modules/module-entrypoint-gateway.ts';
import { ModuleEntrypointGateway } from '../modules/module-entrypoint-gateway.ts';
import type { TenantModuleEntrypoint } from '../modules/module-entrypoint.ts';
import type { ModuleStateGateService } from '../modules/module-state-gate.ts';
import { ModuleStateGate } from '../modules/module-state-gate.ts';
import type { OperationalScope, OperationalScopeResolverService } from '../operations/context.ts';
import { OperationalScopeResolver } from '../operations/context.ts';
import { ContextAccess, isOwnerPermissionAccessTargetValid } from '../permissions/context-access.ts';
import { ActionAuthorizationPreflight } from './owner-proof-preflight.ts';
import { ActionProposalAcceptedSchema } from './proposal-accepted.ts';
import type { ActionProposalAccepted, ActionProposalSuccess, ActionSuccessContract } from './proposal-accepted.ts';
import type { ActionAuthorizationPreflightService } from './owner-proof-preflight.ts';
import { OwnerAuthorizationOverlay, failClosedOwnerAuthorizationOverlay } from '../access/enforcement/owner-overlay.ts';
import type {
  OwnerAccessFacts,
  OwnerAuthorizationDecision,
  OwnerAuthorizationTarget,
} from '../access/enforcement/owner-overlay.ts';
import type { ActionPermissionService } from '../permissions/service.ts';
import { ActionPermission } from '../permissions/service.ts';
import { createActionCollector } from './collector.ts';
import type {
  ActionOwnAccessQuestion,
  ActionTransportMetadata,
  CommittedActionDomainRejection,
  TrustedPrincipalContext,
} from './context.ts';
import {
  ActionTransportMetadataSchema,
  CommittedActionDomainRejectionSchema,
  commitActionThenReject,
  getCommittedActionDomainError,
} from './context.ts';
import type {
  ActionPostAttemptOutcome,
  ActionOwnerPermissionTarget,
  ActionDeniedAuditEvidenceDeclaration,
  ActionLegalEntityPermission,
  ActionRegistration,
  ActionResourcePermissionTarget,
  ActionTenantPermission,
} from './definition.ts';
import {
  ActionAlreadyCommitted,
  ActionCollectorError,
  ActionCommitIndeterminate,
  ActionHandlerExecutionError,
  ActionIdempotencyKeyRequired,
  ActionInvocationPersistenceError,
  createActionInvocationPersistenceErrorWithCause,
  ActionInvocationNotFound,
  ActionInvocationStateError,
  ActionPayloadValidationError,
  ActionPermissionCheckError,
  ActionPermissionDenied,
  ActionPolicyDenied,
  ActionPolicyEvaluationError,
  ActionRequestHashConflict,
  ActionResultValidationError,
  ActionTransactionError,
  ActionTrustedContextValidationError,
} from './errors.ts';
import type { ActionCoreError } from './errors.ts';
import { createActionTransactionErrorWithCause } from './transaction-error.ts';
import type { DomainEventContractMap } from './events.ts';
import { ModuleStateCheckUnavailableError, ModuleStateDeniedError } from '../modules/module-state-gate-errors.ts';
import {
  OperationAuthenticationRequired,
  OperationContextDenied,
  OperationContextInvalid,
  OperationContextUnavailable,
} from '../operations/errors.ts';
import type { ActionPolicy, ActionPolicyEvaluatorInput } from './policy.ts';
import { PolicyDenied } from './policy.ts';
import type {
  ActionInvocationRecord,
  ActionInvocationScopeExecutor,
  ActionPolicyEvidence,
  ActionRecordedRejection,
  ActionRepositoryService,
  FlushActionSuccessInput,
  LoadActionCommittedReplyInput,
} from './repository.ts';
import { recordFailedActionRequest } from './request-record.ts';
import { requestIdentityOf } from './request-identity.ts';
import {
  ActionRepository,
  computeActionRequestHash,
  computeCanonicalValueHash,
  logActionInvocationPersistenceFailureCause,
  logActionTransactionFailureCause,
  recoverSqlTransactionError,
} from './repository.ts';

const requireIdempotencyKey = (idempotency: string, transport: ActionTransportMetadata) =>
  idempotency === 'required' && transport.idempotencyKey === undefined
    ? Effect.fail(
        new ActionIdempotencyKeyRequired({
          code: 'action_idempotency_key_required',
          reason: 'This Action requires an idempotency key',
        }),
      )
    : Effect.void;

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

/** The gate an owner may ask from inside its own transaction, about this request's own scope and instant only. */
const ownAccessQuestion =
  (
    gate: BoundAccessGate,
    request: Pick<GateInput, 'now' | 'scope'>,
    transaction: CoreTransaction,
  ): ActionOwnAccessQuestion =>
  ({ carrier, legalEntityScope, target }) =>
    gate.decide(
      withOptionalProperty(
        { carrier, legalEntityScope, now: request.now, scope: request.scope },
        target !== undefined,
        'target',
        target,
        {},
      ),
      transaction,
    );

const attachFailureCause = <Failure extends object, FailureCause>(failure: Failure, cause: FailureCause): Failure => {
  Object.defineProperty(failure, 'cause', {
    configurable: false,
    enumerable: false,
    value: cause,
  });
  return failure;
};

// The descriptor's action-owned Schema is authoritative; this final object check only bounds the
// generic runtime seam before opaque audit JSON is persisted.
// oxlint-disable-next-line effect-native/no-json-schema-as-document-contract
const DeniedAuditEvidenceJsonObjectSchema = Schema.Record(Schema.String, Schema.Json);

const invalidEvidence = (reason: string, cause?: unknown) =>
  attachFailureCause(
    new ActionPayloadValidationError({
      code: 'action_payload_invalid',
      reason,
    }),
    cause,
  );

const resolveDeniedAuditEvidence = <Payload>(
  declaration: ActionDeniedAuditEvidenceDeclaration<Payload>,
  payload: Payload,
  scope: OperationalScope,
): Effect.Effect<Readonly<Record<string, Schema.Schema.Type<typeof Schema.Json>>>, ActionPayloadValidationError> =>
  Effect.try({
    catch: (cause) => invalidEvidence('The Action denial evidence could not be resolved safely', cause),
    try: () => declaration.resolve(payload, scope),
  }).pipe(
    Effect.flatMap((resolved) =>
      Schema.decodeEffect(declaration.schema)(resolved).pipe(
        Effect.mapError((cause) =>
          invalidEvidence('The Action denial evidence does not match its declared schema', cause),
        ),
      ),
    ),
    Effect.flatMap((decoded) =>
      Schema.encodeUnknownEffect(Schema.make<Schema.ConstraintEncoder<unknown>>(declaration.schema.ast))(decoded).pipe(
        Effect.mapError((cause) => invalidEvidence('The Action denial evidence cannot be encoded safely', cause)),
      ),
    ),
    Effect.flatMap((encoded) =>
      // oxlint-disable-next-line effect-native/no-json-schema-as-document-contract
      Schema.decodeUnknownEffect(DeniedAuditEvidenceJsonObjectSchema)(encoded).pipe(
        Effect.mapError((cause) => invalidEvidence('The Action denial evidence must be a JSON object', cause)),
      ),
    ),
  );

export const ACTION_RUNTIME_STAGES = [
  'payload_decoded',
  'trusted_context_validated',
  'module_state_gate',
  'invocation_prepared',
  'authentication_boundary',
  'permission_checked',
  'policy_boundary',
  'invocation_running',
  'composition_authority_locked',
  'database_scope_installed',
  'invocation_locked',
  'module_state_rechecked',
  'handler_executed',
  'success_evidence_flushed',
] as const;

export type ActionRuntimeStage = (typeof ACTION_RUNTIME_STAGES)[number];

export interface RunActionInput<
  PayloadSchema extends Schema.ConstraintDecoder<unknown>,
  ResultSchema extends Schema.ConstraintDecoder<unknown>,
  DomainErrorSchema extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
  DomainEvents extends DomainEventContractMap,
  Owner extends string = string,
  Services = Readonly<Record<string, never>>,
  HandlerRequirements = never,
  SuccessContract extends ActionSuccessContract = 'result',
> {
  /** Trusted receiving deployment audience for per-operation admission. */
  readonly audience?: string;
  /**
   * The tag of the failure this caller runs the attempt to get, when an allowed attempt is meant to end with it: an
   * attempt that fails with only that is not logged as a failed request. Nothing else about the attempt changes.
   */
  readonly expectedFailureTag?: DomainErrorSchema['Type']['_tag'] | undefined;
  /**
   * Runs once, just before the request answers, when the answer is the saved reply of an invocation
   * that already committed (its result, or its committed domain rejection) instead of a commit made
   * by this request; only for a request that asks for the saved reply. A transport whose answer is
   * read again at answer time uses it to know that this request did not commit. It is never told to
   * a client: what a transport answers stays its declared contract.
   */
  readonly onReplay?: ((replay: ActionReplay) => Effect.Effect<void>) | undefined;
  readonly payload: unknown;
  readonly principal: unknown;
  readonly registration: ActionRegistration<
    PayloadSchema,
    ResultSchema,
    DomainErrorSchema,
    DomainEvents,
    Owner,
    Services,
    HandlerRequirements
  >;
  /**
   * `'answer'`: a same-key request that meets its committed invocation is answered with the reply that
   * invocation saved (see `decideReplay`). Only a transport asks: its client can lose a reply on the
   * network and retries to get it. An in-process caller cannot lose a reply and leaves it unset, so
   * such a request fails with ActionAlreadyCommitted, the stop signal its own recovery is built on.
   */
  readonly savedReply?: 'answer' | undefined;
  /**
   * O85: the transport's own declared success contract. Only `'result-or-proposal'` states that the
   * endpoint's contract carries the parked-proposal 202, and only there does an explicit `propose`
   * intent answer `ActionProposalAccepted`. A result-only transport refuses that intent, because it
   * has no 202 to answer with; widening every caller would claim a response its contract cannot send.
   */
  readonly successContract?: SuccessContract | undefined;
  readonly transport: unknown;
}

/** The committed invocation whose saved reply answered a same-key request. */
export interface ActionReplay {
  readonly invocationId: string;
}

export interface ResolveActionCommitInput {
  /** Owner-specific resolution must pin its Action, not just a principal's invocation identifier. */
  readonly expectedActionKey?: unknown;
  readonly invocationId: unknown;
  /** A legal-entity-scoped Action must also pin the invocation to the principal's selected Legal Entity. */
  readonly legalEntityScope?: 'required';
  readonly principal: unknown;
}

const ActionInvocationIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('ActionInvocationId'));

const ActionCommitOpenSchema = Schema.TaggedStruct('ActionCommitOpen', {
  invocationId: ActionInvocationIdSchema,
});

export type ActionCommitOpen = typeof ActionCommitOpenSchema.Type;

export interface ActionRuntimeService {
  readonly resolveActionCommit: (
    input: ResolveActionCommitInput,
  ) => Effect.Effect<
    ActionCommitOpen,
    | ActionAlreadyCommitted
    | ActionCommitIndeterminate
    | ActionInvocationNotFound
    | ActionInvocationStateError
    | ActionPayloadValidationError
    | ActionTrustedContextValidationError
  >;
  /**
   * The one Action runner (O80, O85). Its success channel is `Result`, plus the parked-proposal 202 for
   * a transport that declares `'result-or-proposal'`; the declaration is what makes the widening
   * honest, so a result-only transport still refuses a `propose` intent rather than answer an
   * untyped value. There is no second runner: parking and running are the same decision path.
   */
  readonly runAction: <
    PayloadSchema extends Schema.ConstraintDecoder<unknown>,
    ResultSchema extends Schema.ConstraintDecoder<unknown>,
    DomainErrorSchema extends Schema.ConstraintDecoder<{
      readonly _tag: string;
    }>,
    DomainEvents extends DomainEventContractMap,
    Owner extends string,
    Services,
    HandlerRequirements,
    SuccessContract extends ActionSuccessContract = 'result',
  >(
    input: RunActionInput<
      PayloadSchema,
      ResultSchema,
      DomainErrorSchema,
      DomainEvents,
      Owner,
      Services,
      HandlerRequirements,
      SuccessContract
    >,
  ) => Effect.Effect<
    ResultSchema['Type'] | ActionProposalSuccess<SuccessContract>,
    ActionCoreError | DomainErrorSchema['Type'],
    HandlerRequirements
  >;
}

export interface ActionRuntimeOptions {
  /**
   * The access gate bound to this composition's enforcement ports (CUTOVER-PLAN §3.1). Every
   * descriptor that carries a v2 access carrier is decided here and nowhere else, and a composition
   * without it refuses every such descriptor with a retryable 503 instead of an implicit allow (O62).
   * Descriptors still on the legacy kinds keep the legacy checks until the codemod moves them (C05).
   */
  readonly accessDecision?: BoundAccessGate;
  readonly applicationComposition?: ActiveApplicationCompositionServiceContract;
  readonly authorizationPreflight?: ActionAuthorizationPreflightService;
  /** Transitional (O62, O68): the legacy ContextAccess the legacy kinds still consult until C05/C03b. */
  readonly contextAccess?: (typeof ContextAccess)['Service'];
  readonly expectedDeployment?: typeof OntosDeploymentIdentitySchema.Type;
  readonly installScope?: typeof installOperationalScope;
  /** Scripted test seam; production uses the SQL shared row lock on the access fence. */
  readonly lockAccessExecutionFence?: typeof lockActionAccessFence;
  /**
   * The transaction-bound approvals protocol (O75, O80, O85, O90): parks a proposed owner command and
   * executes an approved mandate. Absent means both fail closed rather than take a direct-run grant.
   */
  readonly mandateDispatch?: ActionMandateDispatch;
  readonly moduleEntrypointGateway: ModuleEntrypointGatewayService;
  readonly moduleStateGate: ModuleStateGateService;
  readonly onStage?: (stage: ActionRuntimeStage) => void;
  /**
   * Scripted test seam; production opens every owner transaction through the governed opener fenced on the
   * admitted composition revision.
   */
  readonly openGovernedTransaction?: typeof openGovernedTransaction;
  readonly ownerAuthorizationOverlay?: (typeof OwnerAuthorizationOverlay)['Service'];
  readonly ownerRegistration?: VerticalRuntimeRegistration;
  /**
   * The published field groups a field-write check also follows (T1-2). A composition without it
   * governs the deployed descriptor's paths only.
   */
  readonly releasedFieldPaths?: ReleasedFieldPathsService;
  readonly resolveCompositionRevision?: (
    principal: TrustedPrincipalContext,
  ) => Effect.Effect<string, ActionTransactionError>;
  readonly resolveHandler?: typeof getActionHandler;
  readonly resolveServiceFactory?: typeof getActionServiceFactory;
}

export const logInvocationPersistenceFailure = (
  failure: ActionInvocationPersistenceError,
  annotations: Readonly<Record<string, string>>,
): Effect.Effect<void> => logActionInvocationPersistenceFailureCause(failure, annotations);

const isCommitAcknowledgementFailure = (failure: SqlError): boolean =>
  isDatabaseCommitAcknowledgementAmbiguous(failure) ||
  (failure.pipe(findPostgresFailure, Option.isNone) &&
    (Schema.is(ConnectionError)(failure.reason) || Schema.is(UnknownError)(failure.reason)));

const transactionFailure = () =>
  new ActionTransactionError({
    code: 'action_transaction_failed',
    reason: 'The Action transaction did not complete successfully',
  });

const ActionCoreErrorSchema = Schema.Union([
  ActionAlreadyCommitted,
  ActionCollectorError,
  ActionCommitIndeterminate,
  ActionHandlerExecutionError,
  ActionIdempotencyKeyRequired,
  ActionInvocationNotFound,
  ActionInvocationPersistenceError,
  ActionInvocationStateError,
  ActionPermissionCheckError,
  ActionPermissionDenied,
  ActionPayloadValidationError,
  ActionPolicyDenied,
  ActionPolicyEvaluationError,
  ActionRequestHashConflict,
  ActionResultValidationError,
  ActionTransactionError,
  ActionTrustedContextValidationError,
  ModuleStateCheckUnavailableError,
  ModuleStateDeniedError,
  OperationAuthenticationRequired,
  OperationContextDenied,
  OperationContextInvalid,
  OperationContextUnavailable,
]);

/** Nothing declared: one shared empty list, never a fresh mutable array. */
const NO_ACCESS_FIELD_GROUPS: readonly AccessFieldGroup[] = Object.freeze([]);

const alreadyCommitted = (invocationId: string) =>
  new ActionAlreadyCommitted({
    code: 'action_already_committed',
    invocationId,
    reason: 'This idempotency key already committed successfully',
  });

const permissionDeniedFailure = () =>
  new ActionPermissionDenied({
    code: 'action_permission_denied',
    reason: 'The principal is not permitted to execute this Action',
  });

const requestHashConflict = () =>
  new ActionRequestHashConflict({
    code: 'action_request_hash_conflict',
    reason: 'This idempotency key was already used for a different Action request',
  });

/** O67-Q9: a person who may propose but not run is told to seek an approval, never simply refused. */
const approvalRequiredFailure = (decision: AccessDecision) =>
  new ActionPermissionDenied({
    code: 'action_approval_required',
    reason: 'This Action needs an approved mandate before it can run',
    reasons: decision.reasons.map(({ code }) => code),
  });

/**
 * O80: an explicit propose intent on a command the gate already allows is refused, so the client runs
 * it directly instead of parking a proposal nobody needs.
 */
const proposeNotRequiredFailure = () =>
  new ActionPermissionDenied({
    code: 'action_permission_denied',
    reason: 'This Action does not need an approval; execute it directly',
  });

/** O85: the parked owner command is a successful 202, never a domain result and never Problem Details. */
const toActionProposalAccepted = (parked: ActionProposalParked): ActionProposalAccepted => ({
  _tag: 'ActionProposalAccepted',
  expiresAt: DateTime.fromDateUnsafe(parked.expiresAt),
  proposalId: parked.proposalId,
});

/** The gate's denial, carrying the engine's own reason codes for the decision log and "Proč?". */
const accessDeniedFailure = (decision: AccessDecision) =>
  new ActionPermissionDenied({
    code: 'action_permission_denied',
    reason: 'The principal is not permitted to execute this Action',
    reasons: decision.reasons.map(({ code }) => code),
  });

const permissionUnavailable = () =>
  new ActionPermissionCheckError({
    code: 'action_permission_check_failed',
    reason: 'The authorization service could not determine permission safely',
  });

/**
 * The v2 record target of a record-scoped Action, resolved from the declaration's own target
 * resolver (O9, O27). A malformed target is a Core authoring defect, so it is a retryable
 * unavailability and never an allow (CUTOVER-PLAN §5.3 risk 4).
 */
const AccessRecordTargetSchema = Schema.Struct({ moduleKey: ModuleKeySchema, recordKey: RecordKeySchema });
const decodeAccessRecordTarget = Schema.decodeUnknownOption(AccessRecordTargetSchema);

const resolveActionAccessTarget = <Payload>(
  payload: Payload,
  scope: OperationalScope,
  resolver: ((payload: Payload, scope: OperationalScope) => AccessTarget) | undefined,
): Effect.Effect<Option.Option<AccessRecordTarget>, ActionPermissionCheckError> =>
  Effect.suspend(() => {
    if (resolver === undefined) {
      return Effect.succeed(Option.none<AccessRecordTarget>());
    }
    return Effect.try({
      catch: (cause) =>
        attachFailureCause(
          new ActionPermissionCheckError({
            code: 'action_permission_check_failed',
            reason: 'The declared access target could not be resolved safely',
          }),
          cause,
        ),
      try: () => resolver(payload, scope),
    }).pipe(
      Effect.flatMap((declared) => {
        const decoded = decodeAccessRecordTarget(declared);
        return Option.isNone(decoded)
          ? Effect.fail(
              new ActionPermissionCheckError({
                code: 'action_permission_check_failed',
                reason: 'The declared access target is invalid',
              }),
            )
          : Effect.succeed(Option.some(decoded.value));
      }),
    );
  });

/**
 * The owner-local facts of a governed Action (O70): a flat string map naming the owner records the
 * owner's own business rule is about. They are resolved from the decoded payload before the request
 * reaches the transaction, handed to the owner overlay only, and never reach the decision engine. An
 * empty map is the owner's own statement that the request names no owner record, so it is passed
 * through unchanged rather than collapsed into "no facts"; a defect or a non-string fact is a
 * retryable 503, never an allow.
 */
const OwnerAccessFactsSchema = Schema.Record(Schema.String, Schema.String);
const decodeOwnerAccessFacts = Schema.decodeUnknownOption(OwnerAccessFactsSchema);

const resolveOwnerAccessFacts = <Payload>(
  payload: Payload,
  scope: OperationalScope,
  resolver: ((payload: Payload, scope: OperationalScope) => OwnerAccessFacts) | undefined,
): Effect.Effect<Option.Option<OwnerAccessFacts>, ActionPermissionCheckError> => {
  if (resolver === undefined) {
    return Effect.succeed(Option.none<OwnerAccessFacts>());
  }
  return Effect.try({
    catch: (cause) =>
      attachFailureCause(
        new ActionPermissionCheckError({
          code: 'action_permission_check_failed',
          reason: 'The owner-local facts of this Action could not be resolved safely',
        }),
        cause,
      ),
    try: () => resolver(payload, scope),
  }).pipe(
    Effect.flatMap((declared) => {
      const decoded = decodeOwnerAccessFacts(declared);
      return Option.isNone(decoded)
        ? Effect.fail(
            new ActionPermissionCheckError({
              code: 'action_permission_check_failed',
              reason: 'The owner-local facts of this Action are invalid',
            }),
          )
        : Effect.succeed(Option.some(decoded.value));
    }),
  );
};

/** Nothing for the legacy seam to check: a v2 descriptor names its record target instead (O9, Q2). */
const NO_OWNER_PERMISSION_TARGETS: readonly ActionOwnerPermissionTarget[] = Object.freeze([]);
const NO_OWNER_AUTHORIZATION_TARGETS: readonly OwnerAuthorizationTarget[] = Object.freeze([]);

const ownerAuthorizationFailure = (decision: Exclude<OwnerAuthorizationDecision, 'allowed'>) => {
  if (decision === 'denied') {
    return Effect.fail(
      new ActionPermissionDenied({
        code: 'action_permission_denied',
        reason: 'The owner-local authorization state denies this Action',
      }),
    );
  }
  return Effect.fail(permissionUnavailable());
};

const resolveActionTenantPermission = <Payload>(
  payload: Payload,
  resolver: ((payload: Payload) => ActionTenantPermission | undefined) | undefined,
): Effect.Effect<Option.Option<ActionTenantPermission>, ActionPermissionCheckError> =>
  Effect.try({
    catch: (cause) =>
      attachFailureCause(
        new ActionPermissionCheckError({
          code: 'action_permission_check_failed',
          reason: 'The declared tenant permission could not be resolved safely',
        }),
        cause,
      ),
    try: () => Option.fromNullishOr(resolver?.(payload)),
  });

const ActionResourcePermissionTargetSchema = Schema.Struct({
  permission: Schema.Literals(['read', 'write']),
  resource: Schema.Struct({
    moduleId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
      Schema.brand('ActionTargetModuleId'),
    ),
    resourceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
      Schema.brand('ActionTargetResourceId'),
    ),
    resourceType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
      Schema.brand('ActionTargetResourceType'),
    ),
  }),
});

const resolveActionResourcePermissionTarget = <Payload>(
  payload: Payload,
  scope: OperationalScope,
  resolver: ((payload: Payload, scope: OperationalScope) => ActionResourcePermissionTarget) | undefined,
): Effect.Effect<Option.Option<ActionResourcePermissionTarget>, ActionPermissionCheckError> =>
  Effect.suspend(() => {
    if (resolver === undefined) {
      return Effect.succeed(Option.none<ActionResourcePermissionTarget>());
    }
    return Effect.try({
      catch: (cause) =>
        attachFailureCause(
          new ActionPermissionCheckError({
            code: 'action_permission_check_failed',
            reason: 'The declared Action permission target could not be resolved safely',
          }),
          cause,
        ),
      try: () => resolver(payload, scope),
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ActionResourcePermissionTargetSchema)),
      Effect.mapError((cause) =>
        attachFailureCause(
          new ActionPermissionCheckError({
            code: 'action_permission_check_failed',
            reason: 'The declared Action permission target is invalid',
          }),
          cause,
        ),
      ),
      Effect.map((target) =>
        Option.some(
          Object.freeze({
            permission: target.permission,
            resource: Object.freeze({ ...target.resource }),
          }),
        ),
      ),
    );
  });

const resolveActionOwnerPermissionTargets = <Payload>(
  payload: Payload,
  scope: OperationalScope,
  resolver: ((payload: Payload, scope: OperationalScope) => readonly ActionOwnerPermissionTarget[]) | undefined,
): Effect.Effect<readonly ActionOwnerPermissionTarget[], ActionPermissionCheckError> =>
  Effect.suspend(() => {
    if (resolver === undefined) {
      return Effect.succeed([]);
    }
    return Effect.try({
      catch: (cause) =>
        attachFailureCause(
          new ActionPermissionCheckError({
            code: 'action_permission_check_failed',
            reason: 'The declared owner permission targets could not be resolved safely',
          }),
          cause,
        ),
      try: () => resolver(payload, scope),
    }).pipe(
      Effect.filterOrFail(
        (targets) =>
          EffectArray.isArray(targets) &&
          targets.length > 0 &&
          targets.length <= 8 &&
          targets.every((target) => isOwnerPermissionAccessTargetValid(target, scope)) &&
          new Set(targets.map((target) => target.key)).size === targets.length &&
          targets.every((target) => target.transportObjectId === targets[0]?.transportObjectId),
        () =>
          new ActionPermissionCheckError({
            code: 'action_permission_check_failed',
            reason: 'The declared owner permission targets do not match trusted scope',
          }),
      ),
    );
  });

const terminalInvocation = () =>
  new ActionInvocationStateError({
    code: 'action_invocation_state_invalid',
    reason: 'This Action invocation is terminal and cannot execute again',
  });

// A same-key retry of a rejected invocation reports the recorded rejection, so the outcome does
// not depend on whether the retry arrived before or after the first request committed it.
const recordedRejectionFailure = (rejection: Option.Option<ActionRecordedRejection>) => {
  if (Option.isNone(rejection)) {
    return terminalInvocation();
  }
  return rejection.value.stage === 'authz'
    ? permissionDeniedFailure()
    : new ActionPolicyDenied({
        code: 'action_policy_denied',
        policyReasonCode: rejection.value.policyReasonCode,
        reason: 'A required Action Policy rejected this invocation',
      });
};

const recordedRejectionPersistenceFailure = (cause: unknown) =>
  createActionInvocationPersistenceErrorWithCause(
    {
      code: 'action_invocation_persistence_failed',
      reason: 'Unable to load the recorded Action rejection',
    },
    cause,
  );

const committedReplyPersistenceFailure = (cause: unknown) =>
  createActionInvocationPersistenceErrorWithCause(
    {
      code: 'action_invocation_persistence_failed',
      reason: 'Unable to load the committed Action reply',
    },
    cause,
  );

/** The canonical JSON form of a committed reply: what Core saves and decodes again on a replay. */
const encodeCommittedReplyJson = <Value>(schema: Schema.Constraint, value: Value) =>
  Schema.encodeUnknownResult(Schema.toCodecJson(Schema.make<Schema.ConstraintEncoder<unknown>>(schema.ast)))(value);

/** Whether an attempt ended in ActionAlreadyCommitted: it met a committed invocation of its own request. */
const failsWithAlreadyCommitted = <Success, Failure>(exit: Exit.Exit<Success, Failure>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some((reason) => Cause.isFailReason(reason) && Schema.is(ActionAlreadyCommitted)(reason.error));

/**
 * Whether PostgreSQL jsonb can hold an encoded reply. JSON and the result schema accept every string,
 * but jsonb refuses the NUL character (U+0000) and a lone UTF-16 surrogate in any string or object key,
 * so writing such a reply would fail the commit of an Action that otherwise succeeds.
 */
const jsonbCanHold = (value: Schema.Json): boolean => {
  if (Predicate.isString(value)) {
    return !value.includes('\u0000') && value.isWellFormed();
  }
  if (value === null || Predicate.isNumber(value) || Predicate.isBoolean(value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(jsonbCanHold);
  }
  return Object.entries(value).every(([key, item]) => jsonbCanHold(key) && jsonbCanHold(item));
};

/**
 * How long after its commit a saved reply is still answered to a same-key retry. After it the reply
 * is withheld and the retry answers ActionAlreadyCommitted, as for an invocation without one.
 */
const ACTION_SAVED_REPLY_RECOVERY_WINDOW = Duration.days(7);

/**
 * A same-key request that meets a succeeded invocation with its own request hash. `stageSavedReply`
 * runs only on that branch, after the hash comparison, and prepares the saved reply; the request
 * still fails with ActionAlreadyCommitted here, and `decideReplay` alone decides whether the staged
 * reply becomes the answer.
 */
const verifyInvocation = (
  invocation: ActionInvocationRecord,
  requestHash: string,
  recordedRejection: Effect.Effect<Option.Option<ActionRecordedRejection>, ActionInvocationPersistenceError>,
  stageSavedReply: Effect.Effect<void, ActionInvocationPersistenceError>,
): Effect.Effect<
  void,
  | ActionAlreadyCommitted
  | ActionCommitIndeterminate
  | ActionInvocationPersistenceError
  | ActionInvocationStateError
  | ActionPermissionDenied
  | ActionPolicyDenied
  | ActionRequestHashConflict
> => {
  if (invocation.requestHash !== requestHash) {
    return Effect.fail(requestHashConflict());
  }
  if (invocation.status === 'succeeded') {
    return stageSavedReply.pipe(Effect.andThen(Effect.fail(alreadyCommitted(invocation.actionInvocationId))));
  }
  if (invocation.status === 'indeterminate') {
    return Effect.fail(
      new ActionCommitIndeterminate({
        code: 'action_commit_indeterminate',
        invocationId: invocation.actionInvocationId,
        reason: 'This invocation requires commit resolution before it can execute',
      }),
    );
  }
  if ((invocation.status === 'received' || invocation.status === 'running') && invocation.completedAt === null) {
    return Effect.void;
  }
  if (invocation.status === 'rejected') {
    return recordedRejection.pipe(Effect.flatMap((rejection) => rejection.pipe(recordedRejectionFailure, Effect.fail)));
  }
  return Effect.fail(terminalInvocation());
};

const StoppedCheckpointPayloadSchema = Schema.Struct({
  checkpoint: Schema.Literal('stopped'),
});

export const validatePrincipal = <Input, Registration extends object = object, Payload = undefined>(
  input: Input,
  actionRegistration?: Registration,
  payload?: Payload,
): Effect.Effect<TrustedPrincipalContext, ActionTrustedContextValidationError> =>
  decodeTrustedPrincipalContext(input).pipe(
    Effect.filterOrFail(
      (principal) => readVerifiedGatewayOrganizationProcessingRead(principal) === undefined,
      () =>
        new ActionTrustedContextValidationError({
          code: 'action_trusted_context_invalid',
          reason: 'Organization processing read authority cannot execute an Action',
        }),
    ),
    Effect.filterOrFail(
      (principal) => readVerifiedGatewayOrganizationGovernanceRead(principal) === undefined,
      () =>
        new ActionTrustedContextValidationError({
          code: 'action_trusted_context_invalid',
          reason: 'Organization governance read authority cannot execute an Action',
        }),
    ),
    Effect.filterOrFail(
      (principal) => {
        const dispatch = readVerifiedGatewayPrivacyDispatch(principal);
        if (dispatch === undefined) {
          return true;
        }
        if (!isActionRegistration(actionRegistration)) {
          return false;
        }
        const expected = dispatch.target;
        return (
          expected.access === 'write' &&
          actionRegistration.descriptor.entrypoint.entrypointKey === expected.entrypointKey &&
          actionRegistration.descriptor.schemaVersion === expected.schemaVersion
        );
      },
      () =>
        new ActionTrustedContextValidationError({
          code: 'action_trusted_context_invalid',
          reason: 'Privacy dispatch authority does not match this exact Action',
        }),
    ),
    Effect.filterOrFail(
      (principal) => readVerifiedGatewayRecovery(principal) === undefined,
      () =>
        new ActionTrustedContextValidationError({
          code: 'action_trusted_context_invalid',
          reason: 'Receipt recovery authority cannot execute an Action',
        }),
    ),
    Effect.filterOrFail(
      (principal) => readVerifiedStorefrontSearchRead(principal) === undefined,
      () =>
        new ActionTrustedContextValidationError({
          code: 'action_trusted_context_invalid',
          reason: 'A storefront search read cannot execute an Action',
        }),
    ),
    Effect.filterOrFail(
      (principal) =>
        !isTrustedSupportRecoveryPrincipalContext(principal) ||
        (actionRegistration !== undefined &&
          isTrustedSupportRecoveryPrincipalContext(principal, actionRegistration) &&
          Schema.is(StoppedCheckpointPayloadSchema)(payload)),
      () =>
        new ActionTrustedContextValidationError({
          code: 'action_trusted_context_invalid',
          reason: 'The support recovery context does not authorize this Action',
        }),
    ),
    Effect.mapError((cause) =>
      attachFailureCause(
        new ActionTrustedContextValidationError({
          code: 'action_trusted_context_invalid',
          reason: 'The trusted principal context is incomplete or invalid',
        }),
        cause,
      ),
    ),
  );

export const validateTransport = <Input>(
  input: Input,
): Effect.Effect<ActionTransportMetadata, ActionPayloadValidationError> =>
  Schema.decodeUnknownEffect(ActionTransportMetadataSchema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError((cause) =>
      attachFailureCause(
        new ActionPayloadValidationError({
          code: 'action_payload_invalid',
          reason: 'The Action transport metadata is structurally invalid',
        }),
        cause,
      ),
    ),
  );

const makeHandlerExecutionError = () =>
  new ActionHandlerExecutionError({
    code: 'action_handler_execution_failed',
    reason: 'The Action handler failed unexpectedly',
  });

const policyEvidence = <Payload, Owner extends string>(policy: ActionPolicy<Payload, Owner>): ActionPolicyEvidence =>
  policy.scope === 'global'
    ? { policyKey: policy.policyKey, scope: policy.scope }
    : {
        owningModuleKey: policy.owningModuleKey,
        policyKey: policy.policyKey,
        scope: policy.scope,
      };

/** The canonical encoded form of a decoded payload: the one its request hash is built from. */
export const normalizeActionPayload = <PayloadSchema extends Schema.ConstraintDecoder<unknown>>(
  schema: PayloadSchema,
  payload: PayloadSchema['Type'],
) =>
  Effect.try({
    catch: (cause) =>
      attachFailureCause(
        new ActionPayloadValidationError({
          code: 'action_payload_invalid',
          reason: 'The decoded Action payload cannot be encoded safely',
        }),
        cause,
      ),
    try: () =>
      Result.getOrThrow(
        Schema.encodeUnknownResult(Schema.make<Schema.ConstraintEncoder<unknown>>(schema.ast))(payload),
      ),
  });

export const unnormalizablePayload = <FailureCause>(cause: FailureCause) =>
  attachFailureCause(
    new ActionPayloadValidationError({
      code: 'action_payload_invalid',
      reason: 'The decoded Action payload cannot be normalized safely',
    }),
    cause,
  );

export const invocationNotFound = () =>
  new ActionInvocationNotFound({
    code: 'action_invocation_not_found',
    reason: 'The Action invocation does not exist in this principal scope',
  });

/** What one recorded invocation proves: committed, open and therefore repeatable, or terminally not committed. */
export const commitStateOf = Effect.fnUntraced(function* commitStateOfInvocation(
  invocation: ActionInvocationRecord,
  invocationId: ActionCommitOpen['invocationId'],
) {
  if (invocation.status === 'succeeded') {
    return yield* alreadyCommitted(invocation.actionInvocationId);
  }
  if (
    (invocation.status === 'received' || invocation.status === 'running' || invocation.status === 'indeterminate') &&
    invocation.completedAt === null
  ) {
    return Object.freeze({
      _tag: 'ActionCommitOpen',
      invocationId,
    }) satisfies ActionCommitOpen;
  }
  return yield* new ActionInvocationStateError({
    code: 'action_invocation_state_invalid',
    reason: 'This Action invocation has a terminal non-committed state',
  });
});

export const validateInvocationId = <Input>(
  input: Input,
): Effect.Effect<typeof ActionInvocationIdSchema.Type, ActionPayloadValidationError> =>
  Schema.decodeUnknownEffect(ActionInvocationIdSchema)(input).pipe(
    Effect.mapError((cause) =>
      attachFailureCause(
        new ActionPayloadValidationError({
          code: 'action_payload_invalid',
          reason: 'The Action invocation identifier is invalid',
        }),
        cause,
      ),
    ),
  );

type ActionRuntimeConstruction = readonly [
  database: (typeof CoreDatabaseService)['Service'],
  repository: ActionRepositoryService,
  permission: ActionPermissionService,
  operationalScopeResolver: OperationalScopeResolverService,
  options: ActionRuntimeOptions,
];

const unavailableActionComposition = (cause?: unknown) =>
  createActionTransactionErrorWithCause(
    {
      code: 'action_transaction_failed',
      reason: 'The receiving owner release is not approved by the active Application Composition',
    },
    cause,
  );

/** Core-private resolver shared by the live runtime and its release-race regression tests. */
export const makeActionCompositionRevisionResolver = (
  applicationComposition: ActiveApplicationCompositionServiceContract,
  expectedDeployment: typeof OntosDeploymentIdentitySchema.Type,
) => {
  const receivingDeployment = Object.freeze({ ...expectedDeployment });
  return Effect.fn('ActionRuntime.resolveCompositionRevision')(function* resolveCompositionRevision(
    principal: TrustedPrincipalContext,
  ) {
    const snapshot = yield* loadActiveApplicationComposition(applicationComposition).pipe(
      Effect.mapError(unavailableActionComposition),
    );
    const selectedOwner = snapshot.composition.modules.find(
      (module) =>
        module.deployment.appId === receivingDeployment.appId &&
        module.deployment.buildMarker === receivingDeployment.buildMarker,
    );
    const shellDeployment = snapshot.composition.shell.deployment;
    const isSelectedShell =
      receivingDeployment.appId === shellDeployment.appId &&
      receivingDeployment.buildMarker === shellDeployment.buildMarker;
    const gatewayRevision = readVerifiedGatewayCompositionRevision(principal);
    if (
      (selectedOwner === undefined && !isSelectedShell) ||
      (gatewayRevision !== undefined && gatewayRevision !== snapshot.composition.revision)
    ) {
      return yield* unavailableActionComposition();
    }
    return snapshot.composition.revision;
  });
};

/** Freeze only owned record/array data; native schema values retain their own semantics. */
const freezeActionPostAttemptValue = <Value>(value: Value): Value => {
  if (
    value !== null &&
    Predicate.isObjectKeyword(value) &&
    (Object.getPrototypeOf(value) === Array.prototype ||
      Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    for (const nested of Object.values(value)) {
      freezeActionPostAttemptValue(nested);
    }
    Object.freeze(value);
  }
  return value;
};

interface ActionAttemptOriginal<Payload> {
  readonly invocationId: string;
  readonly payload: Payload;
  readonly principal: TrustedPrincipalContext;
  readonly requestHash: string;
  readonly scope: OperationalScope;
}
/**
 * The decoded reply a succeeded invocation saved, prepared for a same-key retry of that request: its
 * result as a success, or its committed domain rejection as a failure.
 */
interface ActionSavedReply<Success, DomainError> {
  readonly invocationId: string;
  readonly reply: Result.Result<Success, DomainError>;
}
interface ActionAttemptState<Payload, Success, DomainError> {
  /**
   * This request met its invocation already succeeded (at the first lookup, after the invocation lock,
   * or when a Policy denial found it committed). Set before the saved reply is loaded, so a commit
   * Core has seen stays a commit for the post-attempt hook whatever the lookup or the replay decision
   * answers afterwards.
   */
  commitObserved: boolean;
  committedRejection: DomainError | undefined;
  disposition: 'unstarted' | 'uncommitted' | 'indeterminate' | 'committed';
  /** The durable invocation of this request, once Core has created or resolved it. */
  invocationId: string | undefined;
  original: ActionAttemptOriginal<Payload> | undefined;
  /**
   * The replay decision for a staged saved reply: `true` answers it, `false` refuses the replay (its
   * own failure is the answer, never replaced by a post-attempt recovery or hook failure), and
   * `undefined` is no decision, which answers as an invocation without a saved reply.
   */
  replayAllowed: boolean | undefined;
  revision: string | undefined;
  savedReply: ActionSavedReply<Success, DomainError> | undefined;
}

// oxlint-disable-next-line effect-native/no-wide-factory-signature -- Trusted scope and the four resolved optional permission targets are cohesive authorization data for this Action run.
const buildOwnerAuthorizationTargets = (
  scope: OperationalScope,
  tenantPermission: Option.Option<ActionTenantPermission>,
  legalEntityPermission: ActionLegalEntityPermission | undefined,
  ownerPermissionTargets: readonly ActionOwnerPermissionTarget[],
  resourcePermissionTarget: Option.Option<ActionResourcePermissionTarget>,
): readonly OwnerAuthorizationTarget[] => {
  const targets: OwnerAuthorizationTarget[] = [];
  if (Option.isSome(tenantPermission)) {
    targets.push({ kind: 'tenant', permission: tenantPermission.value, tenantId: scope.tenantId });
  }
  if (legalEntityPermission !== undefined && scope.legalEntityId !== undefined) {
    targets.push({
      kind: 'legal_entity',
      legalEntityId: scope.legalEntityId,
      permission: legalEntityPermission,
    });
  }

  for (const target of ownerPermissionTargets) {
    targets.push({
      kind: 'owner_permission',
      target,
    });
  }
  if (Option.isSome(resourcePermissionTarget)) {
    targets.push({
      kind: 'resource',
      permission: resourcePermissionTarget.value.permission,
      resource: resourcePermissionTarget.value.resource,
    });
  }
  return Object.freeze(targets);
};

export const makeActionRuntime = (...construction: ActionRuntimeConstruction): ActionRuntimeService => {
  const [database, repository, permission, operationalScopeResolver, options] = construction;
  const operationAuthority = options.expectedDeployment === undefined ? undefined : options.applicationComposition;
  const {
    accessDecision,
    authorizationPreflight,
    contextAccess,
    mandateDispatch,
    moduleEntrypointGateway,
    moduleStateGate,
    ownerAuthorizationOverlay = failClosedOwnerAuthorizationOverlay,
  } = options;
  const resolveHandler = options.resolveHandler ?? getActionHandler;
  /**
   * What a payload is held to: the carrier's field groups plus what the published release governs under
   * its declaration (T1-2). None when there is no declaration and no group to decide.
   */
  const fieldWriteGovernanceOf = Effect.fn('ActionRuntime.fieldWriteGovernance')(function* fieldWriteGovernanceEffect(
    carrier: {
      readonly accessActor?: AccessActor | undefined;
      readonly accessDeclaration?: AccessDeclaration | undefined;
      readonly accessFieldGroups?: readonly AccessFieldGroup[] | undefined;
    },
    transaction?: CoreTransaction,
  ) {
    const { accessDeclaration: declaration, accessFieldGroups: declared = NO_ACCESS_FIELD_GROUPS } = carrier;
    if (accessDecision === undefined || declaration === undefined) {
      // Definition time refuses a field group without its parent declaration (O58); a registration
      // that lost one is a Core defect, so the Action answers a retryable 503.
      return declared.length === 0 ? Option.none() : yield* permissionUnavailable();
    }
    const groups =
      options.releasedFieldPaths === undefined
        ? declared
        : yield* options.releasedFieldPaths
            .governed(declaration.key, declared, transaction)
            .pipe(Effect.mapError((cause) => preserveFailureCause(permissionUnavailable(), cause)));
    return Option.some({ accessActor: carrier.accessActor, accessDecision, declaration, groups });
  });
  const resolveServiceFactory = options.resolveServiceFactory ?? getActionServiceFactory;
  const installScope = options.installScope ?? installOperationalScope;
  const openOwnerTransaction = options.openGovernedTransaction ?? openGovernedTransaction;
  const lockAccessExecutionFence = options.lockAccessExecutionFence ?? lockActionAccessFence;
  /**
   * Invocation evidence is recorded only after the invocation's trusted database scope is
   * installed, so tenant-bound row-level security admits the request role's own tenant alone.
   */
  const invocationScopeExecutor = (scope: OperationalScope): ActionInvocationScopeExecutor => ({
    transaction: (body) =>
      database.executor.transaction((transaction) =>
        installScope(transaction, scope).pipe(Effect.andThen(() => body(transaction))),
      ),
  });
  /** Holds the source admission lock through the complete lookup/result preparation, then restores its typed outcome. */
  const withRegisteredSourceExecutionFence = <Value, Failure, Requirements>(
    scope: OperationalScope,
    program: Effect.Effect<Value, Failure, Requirements>,
  ): Effect.Effect<Value, Failure | ActionTransactionError, Requirements> => {
    if (readVerifiedGatewayWorkload(scope) === undefined) {
      return program;
    }
    return invocationScopeExecutor(scope)
      .transaction((transaction) =>
        lockRegisteredSourceExecutionFence(transaction, scope).pipe(Effect.andThen(() => Effect.exit(program))),
      )
      .pipe(
        Effect.mapError((cause) =>
          createActionTransactionErrorWithCause(
            {
              code: 'action_transaction_failed',
              reason: 'The original source admission no longer permits owner effects',
            },
            cause,
          ),
        ),
        Effect.flatMap((exit) => exit),
      );
  };
  const loadRecordedRejectionInScope = (scope: OperationalScope, invocationId: string) =>
    invocationScopeExecutor(scope)
      .transaction((transaction) => repository.loadRecordedRejection(transaction, invocationId))
      .pipe(
        recoverSqlTransactionError,
        Effect.catchTags({
          OperationContextUnavailable: (failure) => failure.pipe(recordedRejectionPersistenceFailure, Effect.fail),
          SqlError: (failure) => failure.pipe(recordedRejectionPersistenceFailure, Effect.fail),
        }),
      );
  /**
   * The saved reply of this exact invocation, if it committed inside the recovery window. The window
   * is measured with the clock that stamps the invocation's `completedAt` when it commits (the Effect
   * clock, see `flushSuccess`): a bound read from another clock would compare two different times.
   */
  const loadAnswerableReply = (
    reader: Pick<CoreDatabaseExecutor, 'select'>,
    replyInput: Omit<LoadActionCommittedReplyInput, 'committedSince'>,
  ) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        repository.loadCommittedReply(reader, {
          ...replyInput,
          committedSince: now.pipe(DateTime.subtractDuration(ACTION_SAVED_REPLY_RECOVERY_WINDOW), DateTime.toDateUtc),
        }),
      ),
    );
  const loadCommittedReplyInScope = (
    scope: OperationalScope,
    replyInput: Omit<LoadActionCommittedReplyInput, 'committedSince'>,
  ) =>
    invocationScopeExecutor(scope)
      .transaction((transaction) => loadAnswerableReply(transaction, replyInput))
      .pipe(
        recoverSqlTransactionError,
        Effect.catchTags({
          OperationContextUnavailable: (failure) => failure.pipe(committedReplyPersistenceFailure, Effect.fail),
          SqlError: (failure) => failure.pipe(committedReplyPersistenceFailure, Effect.fail),
        }),
      );
  const resolveCompositionRevision =
    (options.applicationComposition !== undefined && options.expectedDeployment !== undefined
      ? makeActionCompositionRevisionResolver(options.applicationComposition, options.expectedDeployment)
      : options.resolveCompositionRevision) ??
    (() =>
      Effect.fail(
        new ActionTransactionError({
          code: 'action_transaction_failed',
          reason: 'The Action has no approved Application Composition authority',
        }),
      ));
  const notifyStage = (stage: ActionRuntimeStage): void => {
    options.onStage?.(stage);
  };

  const checkTenantActionPermission = (
    principal: TrustedPrincipalContext,
    tenantPermission: Option.Option<ActionTenantPermission>,
  ): Effect.Effect<'allowed' | 'denied', ActionPermissionCheckError> => {
    if (Option.isNone(tenantPermission)) {
      return Effect.succeed('allowed');
    }
    if (contextAccess === undefined) {
      return Effect.fail(permissionUnavailable());
    }
    return contextAccess
      .tenants({
        permission: tenantPermission.value,
        principalId: principal.principalId,
        tenantIds: [principal.tenantId],
      })
      .pipe(
        Effect.flatMap(([decision]) =>
          decision?.key === principal.tenantId && (decision.decision === 'allowed' || decision.decision === 'denied')
            ? Effect.succeed(decision.decision)
            : Effect.fail(permissionUnavailable()),
        ),
      );
  };

  const checkActionLegalEntityPermission = (
    scope: OperationalScope,
    legalEntityPermission: ActionLegalEntityPermission | undefined,
  ): Effect.Effect<'allowed' | 'denied', ActionPermissionCheckError> => {
    if (legalEntityPermission === undefined) {
      return Effect.succeed('allowed');
    }
    if (contextAccess === undefined || scope.legalEntityId === undefined) {
      return Effect.fail(permissionUnavailable());
    }
    return contextAccess
      .legalEntities({
        legalEntityIds: [scope.legalEntityId],
        permission: legalEntityPermission,
        principalId: scope.principalId,
        tenantId: scope.tenantId,
      })
      .pipe(
        Effect.flatMap(([decision]) =>
          decision !== undefined &&
          decision.key === scope.legalEntityId &&
          (decision.decision === 'allowed' || decision.decision === 'denied')
            ? Effect.succeed(decision.decision)
            : Effect.fail(permissionUnavailable()),
        ),
      );
  };

  const checkActionResourcePermission = (
    scope: OperationalScope,
    resourceTarget: Option.Option<ActionResourcePermissionTarget>,
  ): Effect.Effect<'allowed' | 'denied', ActionPermissionCheckError> => {
    if (Option.isNone(resourceTarget)) {
      return Effect.succeed('allowed');
    }
    if (contextAccess === undefined || scope.legalEntityId === undefined) {
      return Effect.fail(permissionUnavailable());
    }
    const target = resourceTarget.value;
    return contextAccess
      .resources({
        legalEntityId: scope.legalEntityId,
        permission: target.permission,
        principalId: scope.principalId,
        resources: [target.resource],
        tenantId: scope.tenantId,
      })
      .pipe(
        Effect.flatMap(([decision]) =>
          decision?.key ===
            `${target.resource.moduleId}:${target.resource.resourceType}:${target.resource.resourceId}` &&
          (decision.decision === 'allowed' || decision.decision === 'denied')
            ? Effect.succeed(decision.decision)
            : Effect.fail(permissionUnavailable()),
        ),
      );
  };

  const checkActionOwnerPermissions = (
    scope: OperationalScope,
    ownerTargets: readonly ActionOwnerPermissionTarget[],
  ): Effect.Effect<'allowed' | 'denied', ActionPermissionCheckError> => {
    if (ownerTargets.length === 0) {
      return Effect.succeed('allowed');
    }
    if (
      contextAccess?.ownerPermissions === undefined ||
      ownerTargets.some((target) => !isOwnerPermissionAccessTargetValid(target, scope))
    ) {
      return Effect.fail(permissionUnavailable());
    }
    const { legalEntityId } = scope;
    const checkInputBase = {
      principal: { principalId: scope.principalId, tenantId: scope.tenantId },
      targets: ownerTargets.map((entry) => ({ target: entry })),
    };
    const checkInputWithStorefront =
      scope.trustedStorefrontId === undefined
        ? checkInputBase
        : { ...checkInputBase, trustedStorefrontId: scope.trustedStorefrontId };
    const checkInput =
      legalEntityId === undefined ? checkInputWithStorefront : { ...checkInputWithStorefront, legalEntityId };
    return contextAccess.ownerPermissions(checkInput).pipe(
      Effect.flatMap((decisions) => {
        if (
          decisions.length !== ownerTargets.length ||
          decisions.some(
            (decision, index) =>
              decision.key !== (ownerTargets[index] === undefined ? undefined : ownerTargets[index]?.key) ||
              decision.decision === 'unavailable',
          )
        ) {
          return Effect.fail(permissionUnavailable());
        }
        return decisions.some(({ decision }) => decision === 'denied')
          ? Effect.succeed('denied' as const)
          : Effect.succeed('allowed' as const);
      }),
    );
  };

  const runActionBoundary = Effect.fn('ActionRuntime.runAction')(function* runActionEffect<
    PayloadSchema extends Schema.ConstraintDecoder<unknown>,
    ResultSchema extends Schema.ConstraintDecoder<unknown>,
    DomainErrorSchema extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
    DomainEvents extends DomainEventContractMap,
    Owner extends string,
    Services,
    HandlerRequirements,
    SuccessContract extends ActionSuccessContract,
  >(
    input: RunActionInput<
      PayloadSchema,
      ResultSchema,
      DomainErrorSchema,
      DomainEvents,
      Owner,
      Services,
      HandlerRequirements,
      SuccessContract
    >,
  ) {
    /** Only a transport whose success union names the 202 may park a proposal (O85). */
    const acceptsParkedProposal = input.successContract === 'result-or-proposal';
    /**
     * The descriptor decides which authority answers (O62, O68): a v2 carrier (the `protected`
     * classification, or a workload marker of any kind) goes through the one access gate, and a
     * descriptor still on a legacy kind keeps the legacy checks until the codemod moves it (C05).
     */
    const usesAccessGate =
      input.registration.descriptor.entrypoint.authorization.kind === 'protected' ||
      input.registration.descriptor.accessWorkload !== undefined ||
      input.registration.descriptor.accessActor !== undefined;
    /**
     * The registered, decoded carrier of this Action: definition time already decoded, validated and
     * froze it, so no request decodes it again (O5, O58, O59).
     */
    const declaredCarrier = input.registration.descriptor;

    const postAttemptHook = getActionPostAttemptHook(input.registration);
    const attempt: ActionAttemptState<PayloadSchema['Type'], ResultSchema['Type'], DomainErrorSchema['Type']> = {
      commitObserved: false,
      committedRejection: undefined,
      disposition: 'unstarted',
      invocationId: undefined,
      original: undefined,
      replayAllowed: undefined,
      revision: undefined,
      savedReply: undefined,
    };
    /**
     * Records that this request met its committed invocation, then decodes the reply the invocation
     * saved and keeps it for this attempt's answer. A missing reply (committed before replies were
     * saved, or one PostgreSQL could not hold) or one the current schemas no longer accept prepares
     * nothing, so the request keeps answering ActionAlreadyCommitted; nothing runs again. A request that
     * does not ask for the saved reply (`savedReply`) stages nothing and answers ActionAlreadyCommitted.
     */
    const stageSavedReply = (
      load: Effect.Effect<
        Option.Option<NonNullable<FlushActionSuccessInput['committedReply']>>,
        ActionInvocationPersistenceError
      >,
      invocationId: string,
    ): Effect.Effect<void, ActionInvocationPersistenceError> =>
      input.savedReply === 'answer'
        ? Effect.sync(() => {
            attempt.commitObserved = true;
          }).pipe(
            Effect.andThen(load),
            Effect.flatMap((saved) => {
              if (Option.isNone(saved)) {
                return Effect.void;
              }
              const { encoded, kind } = saved.value;
              const decoded: Effect.Effect<
                Result.Result<ResultSchema['Type'], DomainErrorSchema['Type']>,
                Schema.SchemaError
              > = kind === 'result'
                ? Schema.decodeUnknownEffect(Schema.toCodecJson(input.registration.descriptor.resultSchema))(
                    encoded,
                  ).pipe(Effect.map((result) => Result.succeed(result)))
                : Schema.decodeUnknownEffect(Schema.toCodecJson(input.registration.descriptor.domainErrorSchema))(
                    encoded,
                  ).pipe(Effect.map((rejection) => Result.fail(rejection)));
              return decoded.pipe(
                Effect.matchEffect({
                  // The schema error quotes the saved values, which can be personal data: log only its kind.
                  onFailure: (failure) => Effect.logWarning('A saved Action reply no longer decodes', failure._tag),
                  onSuccess: (reply) =>
                    Effect.sync(() => {
                      attempt.savedReply = { invocationId, reply };
                    }),
                }),
              );
            }),
          )
        : Effect.void;
    /**
     * The one place a saved reply becomes the answer, for a replay `decideReplay` allowed. What
     * happens exactly once, on the transaction that committed the invocation and never for a replay:
     * the handler, onDecodedSuccess, the write audit, the collected data-access evidence, the domain
     * events and the outbox messages. What does not:
     * - Policy evaluation runs before the invocation lock, so two concurrent requests with the same key
     *   can each evaluate the Policies; only the one that wins the lock writes. A replay found at the
     *   first lookup evaluates none.
     * - onPostAttempt runs once per attempt, so once more for the replay, which it sees as
     *   `AlreadyCommitted` (never `Committed` or `CommittedRejection`): an owner can recover or
     *   reconcile but never settles the same commit twice.
     * - the access gate deciding a replay may record its own decision evidence.
     * The answer is the saved reply whatever the hook answers (Settled or Recovered): the decoded
     * result, or the decoded committed domain rejection as the failure the first request received. A
     * refused replay keeps its own failure, and without a saved reply the request keeps answering
     * ActionAlreadyCommitted.
     */
    const answerSavedReply = <Success, Failure>(
      exit: Exit.Exit<Success, Failure>,
    ): Exit.Exit<Success | ResultSchema['Type'], Failure | DomainErrorSchema['Type']> => {
      const saved = attempt.savedReply;
      if (
        saved === undefined ||
        attempt.replayAllowed !== true ||
        Exit.isSuccess(exit) ||
        exit.cause.reasons.some(Cause.isInterruptReason) ||
        !exit.cause.reasons.some(
          (reason) =>
            Cause.isFailReason(reason) &&
            Schema.is(ActionAlreadyCommitted)(reason.error) &&
            reason.error.invocationId === saved.invocationId,
        )
      ) {
        return exit;
      }
      return Result.match(saved.reply, {
        onFailure: (rejection): Exit.Exit<ResultSchema['Type'], DomainErrorSchema['Type']> => Exit.fail(rejection),
        onSuccess: (result): Exit.Exit<ResultSchema['Type'], DomainErrorSchema['Type']> => Exit.succeed(result),
      });
    };
    const executeAttempt = Effect.fn('ActionRuntime.executeAttempt')(function* executeAttemptEffect() {
      const prepareTrustedInputAndContext = Effect.fn('ActionRuntime.prepareTrustedInputAndContext')(
        function* prepareTrustedInputAndContextEffect() {
          const receivedTransport = yield* validateTransport(input.transport);
          const { mandateId } = receivedTransport;
          // Mandate retries always resolve the SAME invocation, even when transport metadata changes.
          const transport =
            mandateId === undefined
              ? receivedTransport
              : { ...receivedTransport, idempotencyKey: `mandate:${mandateId}` };
          if (transport.intent === 'propose') {
            if (!acceptsParkedProposal) {
              // O85: a parked proposal is a 202 body, so only a transport that declares that success
              // union may ask for one; a result-only transport refuses instead of answering an untyped value.
              return yield* new ActionPermissionDenied({
                code: 'action_permission_denied',
                reason: 'This Action endpoint does not accept proposal requests',
              });
            }
            if (!usesAccessGate) {
              // A proposal is the v2 gate's answer for a protected carrier; a legacy carrier has none.
              return yield* permissionDeniedFailure();
            }
          }
          const initialPayload =
            mandateId === undefined
              ? yield* decodeActionPayload(input.registration.descriptor.payloadSchema, input.payload)
              : undefined;
          const principal = yield* validatePrincipal(input.principal, input.registration, initialPayload);
          const scope = yield* operationalScopeResolver.resolve(
            withOptionalProperty(
              withOptionalProperty(
                {
                  correlationId: transport.correlationId,
                  legalEntityScope: input.registration.descriptor.legalEntityScope,
                  operationKey: input.registration.descriptor.actionKey,
                  principal,
                },
                transport.traceId !== undefined,
                'traceId',
                transport.traceId,
                {},
              ),
              input.audience !== undefined,
              'audience',
              input.audience,
              {},
            ),
          );
          const { legalEntityId: _authenticatedLegalEntityId, ...tenantPrincipal } = principal;
          // Authentication keeps a system Principal tenant-local. Operation evidence records the company
          // Core actually installed, so idempotency, audit and uncertain-commit recovery share that scope.
          const operationPrincipal = preserveSystemPrincipalContextTrust(
            scope,
            Object.freeze(
              withOptionalProperty(
                tenantPrincipal,
                scope.legalEntityId !== undefined,
                'legalEntityId',
                scope.legalEntityId,
                {},
              ),
            ),
          );
          let mandatePrepared: MandatePrepared | undefined;
          if (mandateId !== undefined) {
            if (mandateDispatch === undefined) {
              return yield* permissionUnavailable();
            }
            if (input.payload !== undefined && input.payload !== null) {
              return yield* new ActionPayloadValidationError({
                code: 'action_payload_invalid',
                reason: 'Mandate execution accepts only its stored frozen command, not a request payload',
              });
            }
            const declaration = declaredCarrier.accessDeclaration;
            const capabilityKey = declaration?.key;
            // A stored mandate cannot widen the current registration's modes: identity-bound,
            // ephemeral and run-only admin Actions do not permit approval-based execution (O14/O22/O43).
            if (!usesAccessGate || capabilityKey === undefined || declaration?.modes.includes('approve') !== true) {
              return yield* permissionDeniedFailure();
            }
            mandatePrepared = yield* mandateDispatch.prepare({
              actionKey: declaredCarrier.actionKey,
              administrative: declaredCarrier.accessDeclaration?.kind === 'admin',
              capabilityKey,
              legalEntityScope: input.registration.descriptor.legalEntityScope,
              mandateId,
              requestPayload: input.payload,
              scope,
            });
          }
          const payload =
            mandatePrepared === undefined
              ? (initialPayload ??
                (yield* decodeActionPayload(input.registration.descriptor.payloadSchema, input.payload)))
              : yield* decodeActionPayload(
                  input.registration.descriptor.payloadSchema,
                  mandatePrepared.command.payload,
                );
          notifyStage('payload_decoded');
          notifyStage('trusted_context_validated');
          const deniedAuditEvidenceDeclaration = input.registration.descriptor.deniedAuditEvidence;
          const deniedAuditEvidence =
            deniedAuditEvidenceDeclaration === undefined
              ? undefined
              : yield* resolveDeniedAuditEvidence(deniedAuditEvidenceDeclaration, payload, scope);
          return { deniedAuditEvidence, mandatePrepared, payload, principal: operationPrincipal, scope, transport };
        },
      );

      type ActionTransportTarget = Pick<
        ActionTransportMetadata,
        'targetModuleKey' | 'targetResourceId' | 'targetResourceType'
      >;

      const buildGovernedTransport = (
        transport: ActionTransportMetadata,
        target: ActionTransportTarget,
      ): ActionTransportMetadata =>
        withOptionalProperty(
          withOptionalProperty(
            { correlationId: transport.correlationId, ...target },
            transport.idempotencyKey !== undefined,
            'idempotencyKey',
            transport.idempotencyKey,
            {},
          ),
          transport.traceId !== undefined,
          'traceId',
          transport.traceId,
          {},
        );

      /* oxlint-disable anti-slop/no-known-value-widening -- The normalized governed-target result intentionally preserves the existing owner authorization contract across all branches. */
      const prepareGovernedTarget = (
        transport: ActionTransportMetadata,
        _scope: OperationalScope,
        ownerPermissionTargets: readonly ActionOwnerPermissionTarget[],
        resourcePermissionTarget: Option.Option<ActionResourcePermissionTarget>,
        hasCanonicalScopeTarget: boolean,
      ): Readonly<{
        actionTarget: Pick<ActionTransportMetadata, 'targetModuleKey' | 'targetResourceId' | 'targetResourceType'>;
        governedTransport: ActionTransportMetadata;
      }> => {
        if (ownerPermissionTargets.length > 0) {
          const [singleTarget] = ownerPermissionTargets;
          const actionTarget = {
            targetModuleKey: singleTarget?.transportModuleKey ?? input.registration.descriptor.owningModuleKey,
            targetResourceId: singleTarget?.transportObjectId ?? 'owner-permission-unavailable',
            targetResourceType:
              singleTarget?.transportResourceType ??
              singleTarget?.contract.targetResourceType ??
              'owner-permission-unavailable',
          };
          return { actionTarget, governedTransport: buildGovernedTransport(transport, actionTarget) };
        }
        if (Option.isSome(resourcePermissionTarget)) {
          const target = resourcePermissionTarget.value;
          const actionTarget = {
            targetModuleKey: target.resource.moduleId,
            targetResourceId: target.resource.resourceId,
            targetResourceType: target.resource.resourceType,
          };
          return { actionTarget, governedTransport: buildGovernedTransport(transport, actionTarget) };
        }
        if (hasCanonicalScopeTarget) {
          const actionTarget = {};
          return { actionTarget, governedTransport: buildGovernedTransport(transport, actionTarget) };
        }
        const actionTarget = withOptionalProperty(
          withOptionalProperty(
            withOptionalProperty(
              {},
              transport.targetModuleKey !== undefined,
              'targetModuleKey',
              transport.targetModuleKey,
              {},
            ),
            transport.targetResourceId !== undefined,
            'targetResourceId',
            transport.targetResourceId,
            {},
          ),
          transport.targetResourceType !== undefined,
          'targetResourceType',
          transport.targetResourceType,
          {},
        );
        return { actionTarget, governedTransport: transport };
      };
      /* oxlint-enable anti-slop/no-known-value-widening */

      const prepareAuthorizationContext = Effect.fn('ActionRuntime.prepareAuthorizationContext')(
        function* prepareAuthorizationContextEffect(
          payload: PayloadSchema['Type'],
          principal: TrustedPrincipalContext,
          scope: OperationalScope,
          transport: ActionTransportMetadata,
        ) {
          const { earlyCompositionRevision, intrinsicDependencies } = yield* prepareOperationIntrinsicState(
            input.registration,
            principal,
            options,
          ).pipe(Effect.mapError(unavailableActionComposition));
          const moduleStateSnapshot = yield* moduleEntrypointGateway.prepareSnapshot(
            scope,
            [input.registration.descriptor.entrypoint],
            intrinsicDependencies,
          );
          yield* moduleEntrypointGateway.check(moduleStateSnapshot, input.registration.descriptor.entrypoint);
          notifyStage('module_state_gate');

          yield* requireIdempotencyKey(input.registration.descriptor.idempotency, transport);

          if (usesAccessGate) {
            const { accessDeclaration } = declaredCarrier;
            // The record target and the governed amount are owner callbacks; run them in declaration
            // order so a defect in one is reported before the other observes mutable state.
            const [accessTarget, accessAmount, accessOwnerFacts] = yield* Effect.all(
              [
                resolveActionAccessTarget(payload, scope, getActionAccessTargetResolver(input.registration)),
                resolveGovernedAmount(
                  payload,
                  scope,
                  getActionAccessAmountResolver(input.registration),
                  accessDeclaration,
                ),
                resolveOwnerAccessFacts(payload, scope, getActionOwnerFactsResolver(input.registration)),
              ] as const,
              { concurrency: 1 },
            );
            const actionTarget = Option.isSome(accessTarget)
              ? {
                  targetModuleKey: accessTarget.value.moduleKey,
                  targetResourceId: accessTarget.value.recordKey,
                  targetResourceType: accessDeclaration?.key ?? input.registration.descriptor.actionKey,
                }
              : {};
            return {
              accessAmount,
              accessOwnerFacts,
              accessTarget,
              actionTarget,
              earlyCompositionRevision,
              frozenOwnerAuthorizationTargets: NO_OWNER_AUTHORIZATION_TARGETS,
              governedTransport: buildGovernedTransport(transport, actionTarget),
              intrinsicDependencies,
              legalEntityPermission: undefined,
              ownerPermissionTargets: NO_OWNER_PERMISSION_TARGETS,
              resourcePermissionTarget: Option.none<ActionResourcePermissionTarget>(),
              tenantPermission: Option.none<ActionTenantPermission>(),
            };
          }

          const tenantPermission = isTrustedSupportRecoveryPrincipalContext(principal, input.registration)
            ? Option.none<ActionTenantPermission>()
            : yield* resolveActionTenantPermission(payload, input.registration.descriptor.tenantPermission);
          const { legalEntityPermission } = input.registration.descriptor;
          const [ownerPermissionTargets, resourcePermissionTarget] = yield* Effect.all(
            [
              resolveActionOwnerPermissionTargets(
                payload,
                scope,
                getActionOwnerPermissionTargetResolver(input.registration),
              ),
              resolveActionResourcePermissionTarget(
                payload,
                scope,
                getActionResourcePermissionTargetResolver(input.registration),
              ),
            ],
            { concurrency: 1 },
          );
          const hasCanonicalScopeTarget =
            Option.isSome(tenantPermission) || legalEntityPermission !== undefined || ownerPermissionTargets.length > 0;
          const frozenOwnerAuthorizationTargets = buildOwnerAuthorizationTargets(
            scope,
            tenantPermission,
            legalEntityPermission,
            ownerPermissionTargets,
            resourcePermissionTarget,
          );
          const { actionTarget, governedTransport } = prepareGovernedTarget(
            transport,
            scope,
            ownerPermissionTargets,
            resourcePermissionTarget,
            hasCanonicalScopeTarget,
          );
          return {
            accessAmount: Option.none<AccessAmount>(),
            accessOwnerFacts: Option.none<OwnerAccessFacts>(),
            accessTarget: Option.none<AccessRecordTarget>(),
            actionTarget,
            earlyCompositionRevision,
            frozenOwnerAuthorizationTargets,
            governedTransport,
            intrinsicDependencies,
            legalEntityPermission,
            ownerPermissionTargets,
            resourcePermissionTarget,
            tenantPermission,
          };
        },
      );

      /** The stored 202 of an invocation that already parked a proposal; absence parks a new one. */
      const findParkedProposal = Effect.fn('ActionRuntime.findParkedProposal')(function* findParkedProposalEffect(
        actionInvocationId: string,
        scope: OperationalScope,
      ) {
        if (mandateDispatch === undefined) {
          // Without the transaction-joining adapter nothing can be parked or replayed: fail closed.
          return yield* permissionUnavailable();
        }
        const parked = yield* mandateDispatch.loadParkedProposal({ actionInvocationId, scope });
        return parked.pipe(Option.map(toActionProposalAccepted));
      });

      const requireCurrentPrivacyDispatch = Effect.fn('ActionRuntime.currentPrivacyDispatch')(
        function* requireCurrentPrivacyDispatch(scope: OperationalScope) {
          if (readVerifiedGatewayPrivacyDispatch(scope) === undefined) {
            return yield* Effect.void;
          }
          if (accessDecision === undefined) {
            return yield* permissionUnavailable();
          }
          const now = yield* DateTime.nowAsDate;
          const decision = yield* accessDecision.decide({
            carrier: declaredCarrier,
            legalEntityScope: input.registration.descriptor.legalEntityScope,
            now,
            scope,
          });
          if (decision.outcome === 'UNAVAILABLE') {
            return yield* permissionUnavailable();
          }
          if (decision.outcome !== 'ALLOWED') {
            return yield* accessDeniedFailure(decision);
          }
          return yield* Effect.void;
        },
      );

      const prepareInvocationInFence = Effect.fn('ActionRuntime.prepareInvocation')(function* prepareInvocationEffect(
        payload: PayloadSchema['Type'],
        principal: TrustedPrincipalContext,
        transport: ActionTransportMetadata,
        actionTarget: Pick<ActionTransportMetadata, 'targetModuleKey' | 'targetResourceId' | 'targetResourceType'>,
        governedTransport: ActionTransportMetadata,
        scope: OperationalScope,
      ) {
        const normalizedPayload = yield* normalizeActionPayload(input.registration.descriptor.payloadSchema, payload);
        const privacyDispatch = readVerifiedGatewayPrivacyDispatch(scope);
        if (
          privacyDispatch !== undefined &&
          computeCanonicalValueHash(normalizedPayload) !== privacyDispatch.requestHash
        ) {
          return yield* new ActionPayloadValidationError({
            code: 'action_payload_invalid',
            reason: 'Privacy dispatch authority does not match the exact Action payload',
          });
        }
        // Even a cached ordinary Action response requires this finite source's current authority.
        yield* requireCurrentPrivacyDispatch(scope);
        const requestHash = yield* Effect.try({
          catch: (cause) => unnormalizablePayload(cause),
          try: () =>
            computeActionRequestHash({
              actionKey: input.registration.descriptor.actionKey,
              normalizedPayload: requestIdentityOf(input.registration.descriptor.payloadSchema, normalizedPayload),
              owningModuleKey: input.registration.descriptor.owningModuleKey,
              principal,
              schemaVersion: input.registration.descriptor.schemaVersion,
              target: actionTarget,
            }),
        });
        const invocation = yield* repository
          .createOrResolveInvocation(invocationScopeExecutor(scope), {
            actionKey: input.registration.descriptor.actionKey,
            idempotencyKey: transport.idempotencyKey,
            principal,
            requestHash,
            transport: governedTransport,
          })
          .pipe(
            Effect.tapError((error) =>
              logInvocationPersistenceFailure(error, {
                actionKey: input.registration.descriptor.actionKey,
                correlationId: transport.correlationId,
              }),
            ),
          );
        attempt.invocationId = invocation.actionInvocationId;
        notifyStage('invocation_prepared');
        if (postAttemptHook !== undefined && invocation.requestHash === requestHash) {
          const ownedPayload = freezeActionPostAttemptValue(
            yield* decodeActionPayload(input.registration.descriptor.payloadSchema, normalizedPayload),
          );
          attempt.original = Object.freeze({
            invocationId: invocation.actionInvocationId,
            payload: ownedPayload,
            principal,
            requestHash,
            scope,
          });
        }
        // Receipt replay is still bound to the original request, even when terminal-state validation
        // is skipped for a successfully parked proposal.
        if (invocation.requestHash !== requestHash) {
          return yield* requestHashConflict();
        }
        // O90.4: a retried propose request answers the receipt its first attempt committed; it never
        // parks a second proposal and never reaches the owner handler.
        if (acceptsParkedProposal && transport.intent === 'propose') {
          const parked = yield* findParkedProposal(invocation.actionInvocationId, scope);
          if (Option.isSome(parked)) {
            return { invocation, normalizedPayload, parked, replay: false, requestHash };
          }
        }
        // A staged saved reply is not answered here: the request goes on to `decideReplay`, the one
        // place that decides whether it is answered. Every other outcome of the check fails here.
        const replay = yield* verifyInvocation(
          invocation,
          requestHash,
          loadRecordedRejectionInScope(scope, invocation.actionInvocationId),
          stageSavedReply(
            loadCommittedReplyInScope(scope, {
              actionInvocationId: invocation.actionInvocationId,
              principal,
              requestHash,
            }),
            invocation.actionInvocationId,
          ),
        ).pipe(
          Effect.as(false),
          Effect.catchTag('ActionAlreadyCommitted', (committed) =>
            attempt.savedReply?.invocationId === committed.invocationId ? Effect.succeed(true) : Effect.fail(committed),
          ),
        );
        return { invocation, normalizedPayload, parked: Option.none<ActionProposalAccepted>(), replay, requestHash };
      });

      const prepareInvocation = (...invocationArguments: Parameters<typeof prepareInvocationInFence>) =>
        withRegisteredSourceExecutionFence(invocationArguments[5], prepareInvocationInFence(...invocationArguments));

      const prepareInputAndContext = Effect.fn('ActionRuntime.prepareInputAndContext')(
        function* prepareInputAndContextEffect() {
          const { deniedAuditEvidence, mandatePrepared, payload, principal, scope, transport } =
            yield* prepareTrustedInputAndContext();
          const authorizationContext = yield* prepareAuthorizationContext(payload, principal, scope, transport);
          const { invocation, normalizedPayload, parked, replay, requestHash } = yield* prepareInvocation(
            payload,
            principal,
            transport,
            authorizationContext.actionTarget,
            authorizationContext.governedTransport,
            scope,
          );
          if (Option.isSome(parked)) {
            return { accepted: parked.value, kind: 'parked' } as const;
          }
          return {
            ...authorizationContext,
            deniedAuditEvidence,
            invocation,
            kind: 'run' as const,
            mandatePrepared,
            normalizedPayload,
            payload,
            principal,
            replay,
            requestHash,
            scope,
            transport,
          };
        },
      );
      const preparedInputAndContext = yield* prepareInputAndContext();
      if (preparedInputAndContext.kind === 'parked') {
        return preparedInputAndContext.accepted;
      }
      const {
        accessAmount,
        accessOwnerFacts,
        accessTarget,
        actionTarget,
        deniedAuditEvidence,
        earlyCompositionRevision,
        frozenOwnerAuthorizationTargets,
        governedTransport,
        intrinsicDependencies,
        invocation,
        legalEntityPermission,
        mandatePrepared,
        normalizedPayload,
        ownerPermissionTargets,
        payload,
        principal,
        replay,
        requestHash,
        resourcePermissionTarget,
        scope,
        tenantPermission,
        transport,
      } = preparedInputAndContext;

      /** O80: only an explicit transport intent parks a command; NEEDS_APPROVAL alone never does. */
      const proposeIntent = acceptsParkedProposal && transport.intent === 'propose';
      const supportsProposal = (declaredCarrier.accessDeclaration?.modes ?? []).includes('propose');

      const logPermissionInvocationFailure = Effect.fn('ActionRuntime.logPermissionInvocationFailure')(
        function* logPermissionInvocationFailureEffect(failure: ActionInvocationPersistenceError) {
          yield* logInvocationPersistenceFailure(failure, {
            actionKey: input.registration.descriptor.actionKey,
            correlationId: transport.correlationId,
            invocationId: invocation.actionInvocationId,
          });
        },
      );
      const logPermissionTransactionFailure = Effect.fn('ActionRuntime.logPermissionTransactionFailure')(
        function* logPermissionTransactionFailureEffect(failure: ActionTransactionError) {
          yield* logActionTransactionFailureCause(failure, 'Unexpected permission denial persistence failure', {
            actionKey: input.registration.descriptor.actionKey,
            correlationId: transport.correlationId,
            invocationId: invocation.actionInvocationId,
          });
        },
      );
      const rejectPermission = (failure: ActionPermissionDenied) =>
        repository
          .rejectPermissionDenied(
            invocationScopeExecutor(scope),
            withOptionalProperty(
              {
                actionInvocationId: invocation.actionInvocationId,
                actionKey: input.registration.descriptor.actionKey,
                auditProfile: input.registration.descriptor.auditProfile,
                principal,
                transport: governedTransport,
              },
              deniedAuditEvidence !== undefined,
              'deniedAuditEvidence',
              deniedAuditEvidence,
              {},
            ),
          )
          .pipe(
            Effect.tapErrorTag('ActionInvocationPersistenceError', logPermissionInvocationFailure),
            Effect.tapErrorTag('ActionTransactionError', logPermissionTransactionFailure),
            // The permission was denied against the state before a concurrent same-key attempt committed:
            // this request met that commit and stages its saved reply for `decideReplay`, as a Policy
            // denial does.
            Effect.catchTag('ActionAlreadyCommitted', (committed) =>
              stageSavedReply(
                loadCommittedReplyInScope(scope, {
                  actionInvocationId: committed.invocationId,
                  principal,
                  requestHash,
                }),
                committed.invocationId,
              ).pipe(Effect.andThen(Effect.fail(committed))),
            ),
            Effect.flatMap((earlierRejection) =>
              Effect.fail(Option.isSome(earlierRejection) ? recordedRejectionFailure(earlierRejection) : failure),
            ),
          );

      const prepareAuthorizationPreflight = Effect.fn('ActionRuntime.prepareAuthorizationPreflight')(
        function* prepareAuthorizationPreflightEffect() {
          const decision =
            authorizationPreflight === undefined
              ? ({ outcome: 'not_applicable' } as const)
              : yield* authorizationPreflight
                  .prepare({
                    actionInvocationId: invocation.actionInvocationId,
                    actionKey: input.registration.descriptor.actionKey,
                    correlationId: transport.correlationId,
                    payload,
                    principal,
                    proposeIntent,
                    scope,
                  })
                  .pipe(Effect.tapError((error) => Effect.logError(error.reason)));
          const permit = decision.outcome === 'allowed' ? decision.permit : undefined;
          if (
            permit !== undefined &&
            (permit.actionInvocationId !== invocation.actionInvocationId ||
              permit.actionKey !== input.registration.descriptor.actionKey ||
              permit.principalId !== principal.principalId)
          ) {
            return yield* permissionUnavailable();
          }
          return { denied: decision.outcome === 'denied', permit };
        },
      );

      const hasPermissionDenial = Effect.fn('ActionRuntime.hasPermissionDenial')(function* hasPermissionDenialEffect(
        preflightDenied: boolean,
      ) {
        const permissionDecision = yield* permission
          .checkActionPermission({
            actionKey: input.registration.descriptor.actionKey,
            correlationId: transport.correlationId,
            principalId: principal.principalId,
          })
          .pipe(Effect.tapError((error) => Effect.logError(error.reason)));
        const tenantPermissionDecision = yield* checkTenantActionPermission(principal, tenantPermission);
        const legalEntityPermissionDecision = yield* checkActionLegalEntityPermission(scope, legalEntityPermission);
        const resourcePermissionDecision = yield* checkActionResourcePermission(scope, resourcePermissionTarget);
        const ownerPermissionDecision = yield* checkActionOwnerPermissions(scope, ownerPermissionTargets);
        return (
          preflightDenied ||
          permissionDecision === 'denied' ||
          tenantPermissionDecision === 'denied' ||
          legalEntityPermissionDecision === 'denied' ||
          resourcePermissionDecision === 'denied' ||
          ownerPermissionDecision === 'denied'
        );
      });

      /**
       * The one v2 question: this entrypoint's own carrier, decided by the access gate (§3.1).
       *
       * `transaction` is the owner transaction when this question is asked inside one (O75): the gate
       * then proves its answer from that transaction's snapshot and writes its evidence there, instead
       * of opening a second connection a nested transaction cannot use. Preflight and standalone
       * callers leave it out and keep the request's own scoped read.
       */
      const decideAccessThroughGate = Effect.fn('ActionRuntime.decideAccess')(function* decideAccessEffect(
        now: Date,
        transaction?: CoreTransaction,
      ) {
        if (accessDecision === undefined) {
          // No gate in this composition means no protected descriptor can be admitted (fail closed).
          return yield* permissionUnavailable();
        }
        return yield* accessDecision.decide(
          withOptionalProperty(
            withOptionalProperty(
              {
                carrier: declaredCarrier,
                legalEntityScope: input.registration.descriptor.legalEntityScope,
                now,
                scope,
              },
              Option.isSome(accessTarget),
              'target',
              Option.getOrUndefined(accessTarget),
              {},
            ),
            Option.isSome(accessAmount),
            'amount',
            Option.getOrUndefined(accessAmount),
            {},
          ),
          transaction,
        );
      });

      /**
       * The `field_write` groups of this Action (O58, O74): field access rides the Action's own
       * capability, so each group is decided beside it in this same scope — with the record the Action
       * acts on when its declaration is record-scoped, and scope-wide when it is not. A group refuses
       * only a payload that really writes one of its fields; every other field stays writable.
       */
      const authorizeFieldWrites = Effect.fn('ActionRuntime.authorizeFieldWrites')(function* authorizeFieldWritesEffect(
        now: Date,
      ) {
        const governance = yield* fieldWriteGovernanceOf(declaredCarrier);
        if (Option.isNone(governance)) {
          return yield* Effect.void;
        }
        const authorization = yield* authorizeDeclaredFieldWrites({
          ...governance.value,
          legalEntityScope: input.registration.descriptor.legalEntityScope,
          now,
          payload,
          scope,
          ...withOptionalProperty({}, Option.isSome(accessAmount), 'amount', Option.getOrUndefined(accessAmount), {}),
          ...withOptionalProperty({}, Option.isSome(accessTarget), 'target', Option.getOrUndefined(accessTarget), {}),
        });
        if (authorization.outcome === 'unavailable') {
          // An unreadable field decision is retryable, never a silent allow (O48b).
          return yield* permissionUnavailable();
        }
        const { failure } = authorization;
        return failure === undefined ? yield* Effect.void : yield* rejectPermission(failure);
      });

      const authorizeThroughGate = Effect.fn('ActionRuntime.authorizeThroughGate')(function* authorizeThroughGateEffect(
        preflightDenied: boolean,
      ) {
        if (preflightDenied) {
          return yield* rejectPermission(permissionDeniedFailure());
        }
        const now = yield* DateTime.nowAsDate;
        const decision = yield* decideAccessThroughGate(now);
        notifyStage('permission_checked');
        if (decision.outcome === 'UNAVAILABLE') {
          // A retryable 503 is not a denial: nothing is recorded and the caller may retry (O48b).
          return yield* permissionUnavailable();
        }
        if (decision.outcome === 'NEEDS_APPROVAL') {
          // O80: only an explicit propose intent on a proposal-supporting declaration parks this command;
          // every other approval requirement stays the ordinary refusal.
          if (proposeIntent && supportsProposal) {
            return yield* Effect.void;
          }
          return yield* rejectPermission(approvalRequiredFailure(decision));
        }
        if (decision.outcome === 'DENIED') {
          return yield* rejectPermission(accessDeniedFailure(decision));
        }
        if (proposeIntent) {
          return yield* rejectPermission(proposeNotRequiredFailure());
        }
        return yield* authorizeFieldWrites(now);
      });

      /**
       * The payload-level reduction exemption (O35, O71). Only an Action that declares its own
       * declaration can answer it, and only an exact `true` skips the grant decision; every other
       * payload of the same Action still needs its grant.
       */
      const reducesOwnAuthority =
        usesAccessGate && getActionReducesAuthorityResolver(input.registration)?.(payload) === true;

      /**
       * Whether this request's own scope may still run this Action, asked read-only for a replay: the
       * same gate, field-write and permission questions the first request answered, but nothing is
       * recorded and no preflight, Policy or owner transaction runs. An unreadable answer is the
       * retryable 503, never a silent allow.
       */
      let replayGateDecision: AccessDecision | undefined;
      const replayAccessAllowed = Effect.fn('ActionRuntime.replayAccessAllowed')(function* replayAccessAllowedEffect() {
        if (!usesAccessGate) {
          return !(yield* hasPermissionDenial(false));
        }
        if (reducesOwnAuthority) {
          return true;
        }
        const now = yield* DateTime.nowAsDate;
        const decision = yield* decideAccessThroughGate(now);
        replayGateDecision = decision;
        if (decision.outcome === 'UNAVAILABLE') {
          return yield* permissionUnavailable();
        }
        if (decision.outcome !== 'ALLOWED') {
          return false;
        }
        const governance = yield* fieldWriteGovernanceOf(declaredCarrier);
        if (Option.isNone(governance)) {
          return true;
        }
        const fieldWrites = yield* authorizeDeclaredFieldWrites({
          ...governance.value,
          legalEntityScope: input.registration.descriptor.legalEntityScope,
          now,
          payload,
          scope,
          ...withOptionalProperty({}, Option.isSome(accessAmount), 'amount', Option.getOrUndefined(accessAmount), {}),
          ...withOptionalProperty({}, Option.isSome(accessTarget), 'target', Option.getOrUndefined(accessTarget), {}),
        });
        if (fieldWrites.outcome === 'unavailable') {
          return yield* permissionUnavailable();
        }
        return fieldWrites.failure === undefined;
      });

      /**
       * The owner's current permission decision for a replay, for an overlay that opted in
       * (`authorizeReplay`): asked on a scoped transaction that only reads, with the facts the first
       * request was decided on. An overlay without it is never asked, and an unreadable answer is the
       * retryable failure, never an allow.
       */
      const replayOwnerPermissionAllowed = Effect.fn('ActionRuntime.replayOwnerPermissionAllowed')(
        function* replayOwnerPermissionAllowedEffect() {
          const { authorizeReplay } = ownerAuthorizationOverlay;
          if (authorizeReplay === undefined) {
            return true;
          }
          const operationAt = yield* DateTime.now;
          const decision = yield* database.executor
            .transaction((transaction) =>
              installScope(transaction, scope).pipe(
                Effect.flatMap((installed) => {
                  // The owner rule sees the workload branch this replay's own access decision selected, as a
                  // first call's does; the admission is closed again when the decision has been read.
                  const admission = bindScopedWorkloadAdmission(
                    installed,
                    { carrier: declaredCarrier, scope },
                    replayGateDecision,
                  );
                  return authorizeReplay(
                    admission.transaction,
                    Object.freeze(
                      withOptionalProperty(
                        withOptionalProperty(
                          {
                            capabilityKey:
                              declaredCarrier.accessDeclaration?.key ?? input.registration.descriptor.actionKey,
                            operation: 'action' as const,
                            operationAt,
                            operationKey: input.registration.descriptor.actionKey,
                            owningModuleKey: input.registration.descriptor.owningModuleKey,
                            scope,
                            targets: frozenOwnerAuthorizationTargets,
                          },
                          Option.isSome(accessTarget),
                          'target',
                          Option.getOrUndefined(accessTarget),
                          {},
                        ),
                        Option.isSome(accessOwnerFacts),
                        'ownerFacts',
                        Option.getOrUndefined(accessOwnerFacts),
                        {},
                      ),
                    ),
                  ).pipe(Effect.ensuring(Effect.sync(admission.close)));
                }),
              ),
            )
            .pipe(Effect.mapError((cause) => attachFailureCause(permissionUnavailable(), cause)));
          if (decision === 'unavailable') {
            return yield* permissionUnavailable();
          }
          return decision === 'allowed';
        },
      );

      /**
       * This deployment's admission of the Action and the composition revision it runs under, refused
       * when the revision the request was admitted with is no longer the approved one.
       */
      const admitComposition = Effect.fn('ActionRuntime.admitComposition')(function* admitCompositionEffect() {
        const admission =
          options.applicationComposition !== undefined && options.expectedDeployment !== undefined
            ? yield* loadModuleOperationAdmission(
                options.applicationComposition,
                options.expectedDeployment,
                input.registration,
                principal,
                options.ownerRegistration,
              ).pipe(Effect.mapError(unavailableActionComposition))
            : undefined;
        const revision = admission === undefined ? yield* resolveCompositionRevision(principal) : admission.revision;
        if (earlyCompositionRevision !== undefined && earlyCompositionRevision !== revision) {
          return yield* unavailableActionComposition();
        }
        if (admission?.catalog !== undefined) {
          const { catalog } = admission;
          yield* validateBoundOperationOwner(input.registration, catalog, options.ownerRegistration).pipe(
            Effect.mapError(unavailableActionComposition),
          );
        }
        return revision;
      });

      /**
       * The one place a replay is decided, for both ways a request meets its committed invocation: at
       * the first lookup, and after waiting on the invocation lock while a concurrent first attempt
       * committed it. It runs when the reply is about to be answered, after any wait on the lock.
       *
       * The rule: a saved reply is the original caller's own committed answer, lost on its way back over a
       * transport. It is answered only to a request that asks for it (`savedReply: 'answer'`, which the
       * Action HTTP runner sets; an in-process caller cannot lose a reply and keeps ActionAlreadyCommitted
       * as its stop signal, exactly as before replies were saved), and only when the tenant, Action,
       * principal, idempotency key and request hash are the original request's (the lookup and
       * `loadCommittedReply` bind all of them), the invocation committed inside the recovery
       * window, and Core's current admission and access for this caller are decided here and allow it:
       * module state, deployment admission and composition revision as a first attempt gets them, then
       * the read-only access decision (the gate with its field-write groups, or the older permission
       * checks; an Action that only reduces the caller's own authority skips it as it does when it
       * runs). The owner checks that govern whether the write may happen (the authorization preflight,
       * Policies, the owner authorization rule, mandate claims) are not run for a replay: the write
       * already happened, they often cannot pass again precisely because it did, and running them would
       * turn a lost reply back into manual work.
       *
       * A refused replay is terminal for this request: a denied caller (a module state that denies the
       * entrypoint included) answers the bodyless ActionAlreadyCommitted, an undecidable admission or
       * access answers the retryable failure a first attempt would get, and neither a post-attempt
       * recovery nor a hook failure replaces it.
       */
      const decideReplay = Effect.fn('ActionRuntime.decideReplay')(function* decideReplayEffect(invocationId: string) {
        const committed = alreadyCommitted(invocationId);
        if (attempt.savedReply?.invocationId !== invocationId) {
          return yield* committed;
        }
        const allowed = yield* Effect.exit(
          Effect.gen(function* admitReplay() {
            const { entrypoint } = input.registration.descriptor;
            const moduleStateSnapshot = yield* moduleEntrypointGateway.prepareSnapshot(
              scope,
              [entrypoint],
              intrinsicDependencies,
            );
            yield* moduleEntrypointGateway.check(moduleStateSnapshot, entrypoint);
            attempt.revision = yield* admitComposition();
            if (!(yield* replayAccessAllowed())) {
              return 'refused' as const;
            }
            return (yield* replayOwnerPermissionAllowed()) ? ('allowed' as const) : ('owner_denied' as const);
          }).pipe(
            // A module state that definitely denies the entrypoint refuses the replay; one that cannot be
            // read stays the retryable failure.
            Effect.catchIf(Schema.is(ModuleStateDeniedError), () => Effect.succeed('refused' as const)),
          ),
        );
        attempt.replayAllowed = Exit.isSuccess(allowed) && allowed.value === 'allowed';
        if (Exit.isSuccess(allowed) && allowed.value === 'owner_denied') {
          // The owner's permission was withdrawn after the commit: the answer is the denial a new call gets.
          return yield* new ActionPermissionDenied({
            code: 'action_permission_denied',
            reason: 'The owner-local authorization state denies this Action',
          });
        }
        return yield* Exit.isSuccess(allowed) ? Effect.fail(committed) : Effect.failCause(allowed.cause);
      });

      if (replay) {
        return yield* decideReplay(invocation.actionInvocationId);
      }

      const authorizePermissions = Effect.fn('ActionRuntime.authorizePermissions')(
        function* authorizePermissionsEffect() {
          // The trusted context already represents authentication. Authorization
          // uses only the immutable Action key and trusted principal identity.
          notifyStage('authentication_boundary');
          const { denied: preflightDenied, permit: preflightPermit } = yield* prepareAuthorizationPreflight();
          if (usesAccessGate && reducesOwnAuthority) {
            // A payload that only takes the actor's own authority away is never blocked by a grant
            // (O35, O71): the request still authenticated into a resolved scope, its owner preflight
            // still runs, and the act is still recorded by the invocation, audit evidence and outbox.
            if (preflightDenied) {
              return yield* rejectPermission(permissionDeniedFailure());
            }
            if (proposeIntent) {
              // An authority-reducing command never waits for an approval, so there is nothing to park.
              return yield* rejectPermission(proposeNotRequiredFailure());
            }
            notifyStage('permission_checked');
          } else if (usesAccessGate) {
            yield* authorizeThroughGate(preflightDenied);
          } else {
            const permissionDenied = yield* hasPermissionDenial(preflightDenied);
            notifyStage('permission_checked');
            if (permissionDenied) {
              return yield* rejectPermission(permissionDeniedFailure());
            }
          }
          const revision = yield* admitComposition();
          attempt.revision = revision;
          if (preflightPermit !== undefined) {
            yield* withModuleOperationExecution(
              {
                loadCatalog: operationCatalogLoader(operationAuthority, revision),
                ownerRegistration: options.ownerRegistration,
                phase: 'execution',
                registration: input.registration,
                revision,
                scope,
              },
              preflightPermit.consume,
            );
          }
          return revision;
        },
      );

      const evaluatePolicies = Effect.fn('ActionRuntime.evaluatePolicies')(function* evaluatePoliciesEffect() {
        notifyStage('policy_boundary');

        const policyInput: ActionPolicyEvaluatorInput<typeof payload> = Object.freeze({
          action: Object.freeze({
            actionKey: input.registration.descriptor.actionKey,
            owningModuleKey: input.registration.descriptor.owningModuleKey,
            schemaVersion: input.registration.descriptor.schemaVersion,
          }),
          payload,
          principal: Object.freeze({ ...principal }),
          target: Object.freeze({ ...actionTarget }),
          transport: Object.freeze(
            withOptionalProperty(
              {
                correlationId: transport.correlationId,
              },
              transport.traceId !== undefined,
              'traceId',
              transport.traceId,
              {},
            ),
          ),
        });
        const evaluateActionPolicy = Effect.fn('ActionRuntime.evaluatePolicy')(function* evaluatePolicy(
          policy: ActionPolicy<typeof payload, Owner>,
        ) {
          const policyExit = yield* Effect.exit(Effect.suspend(() => policy.evaluate(policyInput)));
          if (Exit.isSuccess(policyExit)) {
            return policyEvidence(policy);
          }

          const failureReasons = policyExit.cause.reasons.filter(Cause.isFailReason);
          const [failureReason] = failureReasons;
          if (
            failureReasons.length === policyExit.cause.reasons.length &&
            failureReason !== undefined &&
            Schema.is(PolicyDenied)(failureReason.error)
          ) {
            const denial = failureReason.error;
            const earlierRejection = yield* repository
              .finalizePolicyDenial(
                invocationScopeExecutor(scope),
                withOptionalProperty(
                  {
                    actionInvocationId: invocation.actionInvocationId,
                    actionKey: input.registration.descriptor.actionKey,
                    auditProfile: input.registration.descriptor.auditProfile,
                    policy: policyEvidence(policy),
                    principal,
                    reasonCode: denial.reasonCode,
                    transport: governedTransport,
                  },
                  deniedAuditEvidence !== undefined,
                  'deniedAuditEvidence',
                  deniedAuditEvidence,
                  {},
                ),
              )
              .pipe(
                Effect.tapErrorTag('ActionInvocationPersistenceError', (error) =>
                  logInvocationPersistenceFailure(error, {
                    actionKey: input.registration.descriptor.actionKey,
                    correlationId: transport.correlationId,
                    invocationId: invocation.actionInvocationId,
                    policyKey: policy.policyKey,
                  }),
                ),
                // The Policy judged the state before a concurrent same-key attempt committed: this
                // request met that commit and stages its saved reply for `decideReplay`.
                Effect.catchTag('ActionAlreadyCommitted', (committed) =>
                  stageSavedReply(
                    loadCommittedReplyInScope(scope, {
                      actionInvocationId: committed.invocationId,
                      principal,
                      requestHash,
                    }),
                    committed.invocationId,
                  ).pipe(Effect.andThen(Effect.fail(committed))),
                ),
              );
            if (
              Option.isSome(earlierRejection) &&
              !(
                earlierRejection.value.stage === 'policy' &&
                earlierRejection.value.policyReasonCode === denial.reasonCode
              )
            ) {
              return yield* recordedRejectionFailure(earlierRejection);
            }
            return yield* new ActionPolicyDenied({
              code: 'action_policy_denied',
              policyReasonCode: denial.reasonCode,
              reason: denial.reason,
            });
          }

          yield* Effect.logError('Unexpected Action Policy evaluation failure', policyExit.cause);
          return yield* new ActionPolicyEvaluationError({
            code: 'action_policy_evaluation_failed',
            reason: 'A required Action Policy could not be evaluated',
          });
        });
        return yield* Effect.forEach(input.registration.descriptor.policies, evaluateActionPolicy, {
          concurrency: 1,
        });
      });

      const authorizeAndEvaluatePolicies = Effect.fn('ActionRuntime.authorizeAndEvaluatePolicies')(
        function* authorizeAndEvaluatePoliciesEffect() {
          const admittedCompositionRevision = yield* authorizePermissions();
          if (proposeIntent) {
            // A proposal is not an execution: its Policies are evaluated when the mandate runs, and the
            // invocation never enters the running stage.
            return { admittedCompositionRevision, allowedPolicies: [] };
          }
          const allowedPolicies = yield* withModuleOperationExecution(
            {
              loadCatalog: operationCatalogLoader(operationAuthority, admittedCompositionRevision),
              ownerRegistration: options.ownerRegistration,
              phase: 'execution',
              registration: input.registration,
              revision: admittedCompositionRevision,
              scope,
            },
            evaluatePolicies(),
          );
          // Keep the public stage contract stable. The durable status transition happens inside the
          // owner-authorized transaction below, after the transaction-local fence has passed.
          notifyStage('invocation_running');
          return { admittedCompositionRevision, allowedPolicies };
        },
      );
      // A Policy denial that found the invocation committed by a concurrent same-key attempt is decided
      // as a replay once the Policy evaluation has ended.
      const { admittedCompositionRevision, allowedPolicies } = yield* authorizeAndEvaluatePolicies().pipe(
        Effect.catchIf(Schema.is(ActionAlreadyCommitted), (committed) => decideReplay(committed.invocationId)),
      );

      /** The same gate under the shared writer fence: the answer this transaction acts on (R5a-2). */
      const decideAccessInTransaction = Effect.fn('ActionRuntime.decideAccessInTransaction')(
        function* decideAccessInTransactionEffect(transaction: CoreTransaction, now: Date) {
          yield* lockAccessExecutionFence(
            transaction,
            scope,
            input.registration.descriptor.legalEntityScope,
            declaredCarrier.accessDeclaration?.kind === 'admin',
          );
          const current = yield* decideAccessThroughGate(now, transaction);
          if (current.outcome === 'UNAVAILABLE') {
            return yield* permissionUnavailable();
          }
          return current;
        },
      );

      /** The same gate, under the shared writer fence, immediately before the owner handler. */
      const recheckAccessInTransaction = Effect.fn('ActionRuntime.recheckAccessInTransaction')(
        function* recheckAccessInTransactionEffect(transaction: CoreTransaction, now: Date) {
          if (!usesAccessGate || reducesOwnAuthority) {
            return Option.none<AccessDecision>();
          }
          const current = yield* decideAccessInTransaction(transaction, now);
          if (current.outcome !== 'ALLOWED') {
            return yield* current.outcome === 'NEEDS_APPROVAL'
              ? approvalRequiredFailure(current)
              : accessDeniedFailure(current);
          }
          const governance = yield* fieldWriteGovernanceOf(declaredCarrier, transaction);
          if (Option.isNone(governance)) {
            return Option.some(current);
          }
          const { accessDecision: gate } = governance.value;
          const fieldWrites = yield* authorizeDeclaredFieldWrites({
            ...governance.value,
            // The same transaction-bound decision: a governed field written inside the owner transaction
            // is decided from that transaction, exactly like the Action's own capability above (O75).
            accessDecision: { decide: (fieldInput) => gate.decide(fieldInput, transaction) },
            legalEntityScope: input.registration.descriptor.legalEntityScope,
            now,
            payload,
            scope,
            ...withOptionalProperty({}, Option.isSome(accessAmount), 'amount', Option.getOrUndefined(accessAmount), {}),
            ...withOptionalProperty({}, Option.isSome(accessTarget), 'target', Option.getOrUndefined(accessTarget), {}),
          });
          if (fieldWrites.outcome === 'unavailable') {
            return yield* permissionUnavailable();
          }
          if (fieldWrites.failure !== undefined) {
            return yield* fieldWrites.failure;
          }
          return Option.some(current);
        },
      );

      const claimMandateInTransaction = Effect.fn('ActionRuntime.claimMandateInTransaction')(
        function* claimMandateInTransactionEffect(transaction: CoreTransaction, now: Date) {
          if (mandatePrepared === undefined) {
            return yield* Effect.void;
          }
          if (mandateDispatch === undefined) {
            return yield* permissionUnavailable();
          }
          yield* mandateDispatch.claim({
            actionInvocationId: invocation.actionInvocationId,
            now,
            prepared: mandatePrepared,
            scope,
            transaction,
          });
          return yield* Effect.void;
        },
      );

      /**
       * O75/O90: the propose branch of the owner transaction. The proposal, its frozen command and the
       * invocation's terminal `proposed` receipt commit with the gate's own in-transaction answer, so a
       * rollback leaves nothing parked and the same idempotency key may retry.
       */
      const parkProposalInTransaction = Effect.fn('ActionRuntime.parkProposalInTransaction')(
        function* parkProposalInTransactionEffect(transaction: CoreTransaction, actionInvocationId: string, now: Date) {
          const decision = yield* decideAccessInTransaction(transaction, now);
          if (decision.outcome !== 'NEEDS_APPROVAL') {
            return yield* decision.outcome === 'ALLOWED' ? proposeNotRequiredFailure() : accessDeniedFailure(decision);
          }
          if (mandateDispatch === undefined) {
            return yield* permissionUnavailable();
          }
          const declarationKey = declaredCarrier.accessDeclaration?.key;
          if (declarationKey === undefined) {
            return yield* permissionDeniedFailure();
          }
          const parked = yield* mandateDispatch.parkProposal({
            actionInvocationId,
            actionKey: input.registration.descriptor.actionKey,
            capabilityKey: CapabilityKeySchema.make(declarationKey),
            decision,
            now,
            payload: normalizedPayload,
            scope,
            ...withOptionalProperty(
              {},
              Option.isSome(accessTarget),
              'target',
              accessTarget.pipe(
                Option.map((target) => target.recordKey),
                Option.getOrUndefined,
              ),
              {},
            ),
            transaction,
          });
          return toActionProposalAccepted(parked);
        },
      );

      /** The invocation lock, the recorded-state check, and a retried park's stored answer (O90.4). */
      const lockAndVerifyInvocation = Effect.fn('ActionRuntime.lockAndVerifyInvocation')(
        function* lockAndVerifyInvocationEffect(transaction: CoreTransaction) {
          const lockedInvocation = yield* repository.lockInvocation(transaction, invocation.actionInvocationId).pipe(
            Effect.tapError((error) =>
              logInvocationPersistenceFailure(error, {
                actionKey: input.registration.descriptor.actionKey,
                correlationId: transport.correlationId,
                invocationId: invocation.actionInvocationId,
              }),
            ),
          );
          notifyStage('invocation_locked');
          if (lockedInvocation.requestHash !== requestHash) {
            return yield* requestHashConflict();
          }
          if (proposeIntent && lockedInvocation.status === 'proposed' && lockedInvocation.completedAt !== null) {
            // The request that lost the invocation lock answers its predecessor's receipt instead of
            // parking a second proposal or reaching the owner handler.
            const parked = yield* findParkedProposal(lockedInvocation.actionInvocationId, scope);
            if (Option.isNone(parked)) {
              return yield* permissionUnavailable();
            }
            return { lockedInvocation, parked };
          }
          // A request that waited here while a concurrent first attempt committed stages its saved reply;
          // `decideReplay` decides it once this transaction has rolled back.
          yield* verifyInvocation(
            lockedInvocation,
            requestHash,
            repository.loadRecordedRejection(transaction, lockedInvocation.actionInvocationId),
            stageSavedReply(
              loadAnswerableReply(transaction, {
                actionInvocationId: lockedInvocation.actionInvocationId,
                principal,
                requestHash,
              }),
              lockedInvocation.actionInvocationId,
            ),
          );
          return { lockedInvocation, parked: Option.none<ActionProposalAccepted>() };
        },
      );

      /** The tenant-scope module state recheck the owner write depends on (step 3 of the lifecycle). */
      const recheckModuleStateInTransaction = Effect.fn('ActionRuntime.recheckModuleState')(
        function* recheckModuleStateEffect(transaction: CoreTransaction) {
          const actionEntrypoint = input.registration.descriptor.entrypoint;
          if (actionEntrypoint.scope === 'tenant') {
            const tenantEntrypoint = Object.freeze({
              ...actionEntrypoint,
              scope: 'tenant' as const,
            }) satisfies TenantModuleEntrypoint<'action', 'write', Owner>;
            yield* moduleStateGate.recheckWrite(
              transaction,
              scope.tenantId,
              tenantEntrypoint,
              intrinsicDependencies.get(actionEntrypoint.moduleKey),
            );
          }
          notifyStage('module_state_rechecked');
        },
      );

      /** O75: the mandate receipt commits with the owner success evidence, never after it. */
      const commitMandateInTransaction = Effect.fn('ActionRuntime.commitMandate')(function* commitMandateEffect(
        transaction: CoreTransaction,
        now: Date,
      ) {
        if (mandatePrepared === undefined) {
          return yield* Effect.void;
        }
        if (mandateDispatch === undefined) {
          return yield* permissionUnavailable();
        }
        // The CAS/receipt shares the exact transaction with the owner write and succeeded invocation.
        // A failed claim or CAS rolls everything back; a lost commit acknowledgement is resolved by the
        // same deterministic invocation id, not a second dispatch.
        yield* mandateDispatch.commit({
          actionInvocationId: invocation.actionInvocationId,
          now,
          prepared: mandatePrepared,
          scope,
          transaction,
        });
        return yield* Effect.void;
      });

      /**
       * The reply this commit saves for a same-key retry. Only an invocation with an idempotency key can
       * ever be replayed, so an invocation without one saves none.
       */
      const replyToSave = <Value>(
        kind: NonNullable<FlushActionSuccessInput['committedReply']>['kind'],
        schema: Schema.Constraint,
        value: Value,
      ): Effect.Effect<FlushActionSuccessInput['committedReply']> => {
        if (transport.idempotencyKey === undefined) {
          return Effect.succeed(null);
        }
        // Decided before the flush: a reply that has no JSON form, or one jsonb cannot hold, is not saved;
        // the Action commits as it did before replies were saved, and a same-key retry answers
        // ActionAlreadyCommitted.
        const encoded = encodeCommittedReplyJson(schema, value);
        if (Result.isFailure(encoded)) {
          return Effect.logWarning('An Action reply cannot be saved: it has no JSON form', kind).pipe(Effect.as(null));
        }
        return jsonbCanHold(encoded.success)
          ? Effect.succeed({ encoded: encoded.success, kind })
          : Effect.logWarning('An Action reply cannot be saved: PostgreSQL jsonb cannot hold it', kind).pipe(
              Effect.as(null),
            );
      };

      const executeTransactionAndHandleExit = Effect.fn('ActionRuntime.executeTransactionAndHandleExit')(
        function* executeTransactionAndHandleExitEffect() {
          let closeWorkloadAdmission: (() => void) | undefined;
          const transactionBodyCompleted = yield* Ref.make(false);
          const transactionBodyExit = yield* Ref.make<Exit.Exit<unknown, unknown> | null>(null);
          const transactionProgram: (
            drizzleTransaction: CoreTransaction,
          ) => Effect.Effect<
            ResultSchema['Type'] | ActionProposalAccepted | CommittedActionDomainRejection<DomainErrorSchema['Type']>,
            ActionCoreError | DomainErrorSchema['Type'],
            HandlerRequirements
          > = Effect.fn('ActionRuntime.transaction')(function* executeTransaction(drizzleTransaction: CoreTransaction) {
            // Fence, post-lock authority, scope install, then the read-back whose statement time is the
            // trusted post-wait instant of every owner decision in this transaction.
            const opening = yield* openOwnerTransaction(drizzleTransaction, scope, {
              expectedRevision: admittedCompositionRevision,
              kind: 'write',
            }).pipe(
              Effect.mapError((cause) =>
                Schema.is(ApplicationCompositionAuthorityError)(cause)
                  ? createActionTransactionErrorWithCause(
                      {
                        code: 'action_transaction_failed',
                        reason: 'The approved Application Composition no longer admits owner writes',
                      },
                      cause,
                    )
                  : cause,
              ),
            );
            notifyStage('composition_authority_locked');
            let scopedTransaction = opening.executor;
            notifyStage('database_scope_installed');
            yield* lockRegisteredSourceExecutionFence(drizzleTransaction, scope).pipe(
              Effect.mapError((cause) =>
                createActionTransactionErrorWithCause(
                  {
                    code: 'action_transaction_failed',
                    reason: 'The original source admission no longer permits owner effects',
                  },
                  cause,
                ),
              ),
            );
            const { lockedInvocation, parked } = yield* lockAndVerifyInvocation(drizzleTransaction);
            if (Option.isSome(parked)) {
              yield* Ref.set(transactionBodyCompleted, true);
              return parked.value;
            }
            yield* recheckModuleStateInTransaction(drizzleTransaction);
            const { operationAt } = opening;
            const operationDate = DateTime.toDateUtc(operationAt);
            if (proposeIntent) {
              const accepted = yield* parkProposalInTransaction(
                drizzleTransaction,
                lockedInvocation.actionInvocationId,
                operationDate,
              );
              yield* Ref.set(transactionBodyCompleted, true);
              return accepted;
            }
            // R5a-2: access writers cannot take Changing while this shared fence lock is held; a
            // stale preflight ALLOWED never becomes authority for a handler after revocation.
            const mainAccessDecision = yield* recheckAccessInTransaction(drizzleTransaction, operationDate);
            const workloadAdmission = bindScopedWorkloadAdmission(
              scopedTransaction,
              { actionInvocationId: lockedInvocation.actionInvocationId, carrier: declaredCarrier, scope },
              Option.getOrUndefined(mainAccessDecision),
            );
            scopedTransaction = workloadAdmission.transaction;
            closeWorkloadAdmission = workloadAdmission.close;
            yield* claimMandateInTransaction(drizzleTransaction, operationDate);
            const ownerAuthorizationDecision = yield* ownerAuthorizationOverlay.authorize(
              scopedTransaction,
              Object.freeze(
                withOptionalProperty(
                  withOptionalProperty(
                    {
                      capabilityKey: declaredCarrier.accessDeclaration?.key ?? input.registration.descriptor.actionKey,
                      operation: 'action' as const,
                      operationAt,
                      operationKey: input.registration.descriptor.actionKey,
                      owningModuleKey: input.registration.descriptor.owningModuleKey,
                      scope,
                      targets: frozenOwnerAuthorizationTargets,
                    },
                    Option.isSome(accessTarget),
                    'target',
                    Option.getOrUndefined(accessTarget),
                    {},
                  ),
                  Option.isSome(accessOwnerFacts),
                  'ownerFacts',
                  Option.getOrUndefined(accessOwnerFacts),
                  {},
                ),
              ),
            );
            if (ownerAuthorizationDecision !== 'allowed') {
              return yield* ownerAuthorizationFailure(ownerAuthorizationDecision);
            }
            const runningInvocation = yield* repository
              .transitionInvocationToRunning(scopedTransaction, invocation.actionInvocationId)
              .pipe(
                Effect.tapError((error) =>
                  logInvocationPersistenceFailure(error, {
                    actionKey: input.registration.descriptor.actionKey,
                    correlationId: transport.correlationId,
                    invocationId: invocation.actionInvocationId,
                  }),
                ),
              );
            yield* verifyInvocation(
              runningInvocation,
              requestHash,
              repository.loadRecordedRejection(scopedTransaction, runningInvocation.actionInvocationId),
              stageSavedReply(
                loadAnswerableReply(scopedTransaction, {
                  actionInvocationId: runningInvocation.actionInvocationId,
                  principal,
                  requestHash,
                }),
                runningInvocation.actionInvocationId,
              ),
            );
            const serviceFactory = resolveServiceFactory(input.registration);
            const services = yield* serviceFactory(scopedTransaction, scope, admittedCompositionRevision);
            const handler = resolveHandler(input.registration);

            const collector = createActionCollector(
              input.registration.descriptor.domainEvents,
              input.registration.descriptor.owningModuleKey,
              input.registration.descriptor.accessEvidencePolicy,
              input.registration.descriptor.auditEvidenceSchema,
              admittedCompositionRevision,
            );
            const baseContext = {
              actionInvocationId: lockedInvocation.actionInvocationId,
              addDomainEvent: collector.addDomainEvent,
              addOutboxMessage: collector.addOutboxMessage,
              compositionRevision: admittedCompositionRevision,
              recordAuditEvidence: collector.recordAuditEvidence,
              recordDataAccess: collector.recordDataAccess,
              scope,
              services,
            };
            const handlerContext = Object.freeze(
              accessDecision === undefined
                ? baseContext
                : {
                    ...baseContext,
                    decideOwnAccess: ownAccessQuestion(
                      accessDecision,
                      { now: operationDate, scope },
                      drizzleTransaction,
                    ),
                  },
            );

            const handlerExit = yield* Effect.exit(Effect.suspend(() => handler(payload, handlerContext)));

            if (Exit.isFailure(handlerExit)) {
              const failureReasons = handlerExit.cause.reasons.filter(Cause.isFailReason);
              const [failureReason] = failureReasons;
              if (failureReasons.length === handlerExit.cause.reasons.length && failureReason !== undefined) {
                if (Schema.is(ActionCollectorError)(failureReason.error)) {
                  return yield* failureReason.error;
                }
                const decodedDomainError = yield* Effect.option(
                  Schema.decodeUnknownEffect(input.registration.descriptor.domainErrorSchema)(failureReason.error),
                );
                if (Option.isSome(decodedDomainError)) {
                  return yield* Effect.fail(decodedDomainError.value);
                }
              }
              yield* Effect.logError('Unexpected Action execution defect', handlerExit.cause);
              return yield* makeHandlerExecutionError();
            }
            notifyStage('handler_executed');

            const handlerValue = handlerExit.value;
            let transactionValue: ResultSchema['Type'] | CommittedActionDomainRejection<DomainErrorSchema['Type']>;
            let resultHash: string;
            let committedReply: FlushActionSuccessInput['committedReply'];
            if (Schema.is(CommittedActionDomainRejectionSchema)(handlerValue)) {
              // A committed domain rejection is not successful mandate execution: rollback its
              // business transaction instead of consuming the one-use approval on a failed command.
              if (mandatePrepared !== undefined) {
                return yield* transactionFailure();
              }
              const committedDomainError = yield* Schema.encodeUnknownEffect(
                Schema.make<Schema.ConstraintEncoder<unknown>>(input.registration.descriptor.domainErrorSchema.ast),
              )(getCommittedActionDomainError(handlerValue)).pipe(
                Effect.flatMap((encodedDomainError) =>
                  Schema.decodeUnknownEffect(input.registration.descriptor.domainErrorSchema)(encodedDomainError).pipe(
                    Effect.map((domainError) => ({ domainError, encodedDomainError })),
                  ),
                ),
                Effect.tapError((cause) =>
                  Effect.logError('Invalid committed Action domain rejection returned by handler', cause),
                ),
                Effect.mapError((cause) => attachFailureCause(makeHandlerExecutionError(), cause)),
              );
              transactionValue = commitActionThenReject(committedDomainError.domainError);
              resultHash = yield* Effect.try({
                catch: (cause) => attachFailureCause(makeHandlerExecutionError(), cause),
                try: () => computeCanonicalValueHash(committedDomainError.encodedDomainError),
              });
              committedReply = yield* replyToSave(
                'rejection',
                input.registration.descriptor.domainErrorSchema,
                committedDomainError.domainError,
              );
            } else {
              const result = yield* decodeActionResult(input.registration.descriptor.resultSchema, handlerValue);
              transactionValue = result;
              resultHash = yield* Effect.try({
                catch: (cause) =>
                  attachFailureCause(
                    new ActionResultValidationError({
                      code: 'action_result_invalid',
                      reason: 'The decoded Action result cannot be normalized safely',
                    }),
                    cause,
                  ),
                try: () =>
                  Schema.encodeUnknownResult(
                    Schema.make<Schema.ConstraintEncoder<unknown>>(input.registration.descriptor.resultSchema.ast),
                  )(result).pipe(Result.getOrThrow, computeCanonicalValueHash),
              });
              committedReply = yield* replyToSave('result', input.registration.descriptor.resultSchema, result);
              const onDecodedSuccess = getActionDecodedSuccessHook(input.registration);
              if (onDecodedSuccess !== undefined) {
                const hookExit = yield* Effect.exit(
                  Effect.suspend(() =>
                    onDecodedSuccess(
                      Object.freeze({
                        actionInvocationId: lockedInvocation.actionInvocationId,
                        result,
                        scope,
                        services,
                      }),
                    ),
                  ),
                );
                if (Exit.isFailure(hookExit)) {
                  const failureReasons = hookExit.cause.reasons.filter(Cause.isFailReason);
                  const [failureReason] = failureReasons;
                  if (failureReasons.length === hookExit.cause.reasons.length && failureReason !== undefined) {
                    const decodedDomainError = yield* Effect.option(
                      Schema.decodeUnknownEffect(input.registration.descriptor.domainErrorSchema)(failureReason.error),
                    );
                    if (Option.isSome(decodedDomainError)) {
                      return yield* Effect.fail(decodedDomainError.value);
                    }
                    if (Schema.is(ActionCoreErrorSchema)(failureReason.error)) {
                      return yield* failureReason.error.pipe(Cause.fail, Effect.failCause);
                    }
                  }
                  yield* Effect.logError('Unexpected Action decoded-success hook defect', hookExit.cause);
                  return yield* makeHandlerExecutionError();
                }
              }
            }
            yield* repository
              .flushSuccess(drizzleTransaction, {
                actionInvocationId: invocation.actionInvocationId,
                actionKey: input.registration.descriptor.actionKey,
                allowedPolicies,
                auditProfile: input.registration.descriptor.auditProfile,
                committedReply,
                evidence: collector.snapshot(),
                principal,
                resultHash,
                transport: governedTransport,
              })
              .pipe(
                Effect.tapError((error) =>
                  logActionTransactionFailureCause(error, 'Unexpected Action success evidence persistence failure', {
                    actionKey: input.registration.descriptor.actionKey,
                    correlationId: transport.correlationId,
                    invocationId: invocation.actionInvocationId,
                  }),
                ),
              );
            notifyStage('success_evidence_flushed');
            yield* commitMandateInTransaction(drizzleTransaction, operationDate);
            yield* Ref.set(transactionBodyCompleted, true);
            return transactionValue;
          });
          // The driver/body stay interruptible; classify the settled Cause before interruption resumes.
          const transactionOutcomeExit = yield* Effect.exit(
            Effect.uninterruptibleMask(
              Effect.fn('ActionRuntime.classifyTransactionOutcome')(function* classifyTransactionOutcome(
                restore: <Value, Failure, Requirements>(
                  effect: Effect.Effect<Value, Failure, Requirements>,
                ) => Effect.Effect<Value, Failure, Requirements>,
              ) {
                const transactionExit = yield* Effect.exit(
                  restore(
                    database.executor.transaction((transaction) =>
                      withModuleOperationExecution(
                        {
                          loadCatalog: operationCatalogLoader(operationAuthority, admittedCompositionRevision),
                          ownerRegistration: options.ownerRegistration,
                          phase: 'execution',
                          registration: input.registration,
                          revision: admittedCompositionRevision,
                          scope,
                        },
                        transactionProgram(transaction).pipe(
                          Effect.ensuring(Effect.sync(() => closeWorkloadAdmission?.())),
                        ),
                      ).pipe(Effect.onExit((exit) => Ref.set(transactionBodyExit, exit))),
                    ),
                  ),
                );
                if (Exit.isSuccess(transactionExit)) {
                  attempt.disposition = 'committed';
                  return transactionExit.value;
                }

                const bodyExit = yield* Ref.get(transactionBodyExit);
                const bodyCompleted =
                  (yield* Ref.get(transactionBodyCompleted)) && bodyExit !== null && Exit.isSuccess(bodyExit);
                const driverSqlFailure = transactionExit.cause.reasons.some((reason) =>
                  Cause.isFailReason(reason)
                    ? isSqlError(reason.error)
                    : Cause.isDieReason(reason) && isSqlError(reason.defect),
                );
                attempt.disposition =
                  bodyExit !== null && Exit.isFailure(bodyExit) && !driverSqlFailure ? 'uncommitted' : 'indeterminate';
                if (
                  bodyExit !== null &&
                  Exit.isFailure(bodyExit) &&
                  transactionExit.cause.reasons.some((reason) => Cause.isDieReason(reason) && isSqlError(reason.defect))
                ) {
                  yield* Effect.logError('Action body failed before transaction rollback failed', bodyExit.cause);
                }
                return yield* Effect.failCause(
                  Cause.fromReasons(
                    transactionExit.cause.reasons.map((reason) => {
                      if (Cause.isInterruptReason(reason)) {
                        return reason;
                      }
                      const failure = Cause.isFailReason(reason) ? reason.error : reason.defect;
                      if (!isSqlError(failure)) {
                        return reason;
                      }
                      return Cause.makeFailReason(
                        bodyCompleted && isCommitAcknowledgementFailure(failure)
                          ? new ActionCommitIndeterminate({
                              code: 'action_commit_indeterminate',
                              invocationId: invocation.actionInvocationId,
                              reason: 'The database did not confirm whether the Action commit completed',
                            })
                          : transactionFailure(),
                      );
                    }),
                  ),
                );
              }),
            ),
          );
          if (Exit.isFailure(transactionOutcomeExit)) {
            const ownerDenied = transactionOutcomeExit.cause.reasons.some(
              (reason) => Cause.isFailReason(reason) && Schema.is(ActionPermissionDenied)(reason.error),
            );
            if (ownerDenied) {
              return yield* rejectPermission(permissionDeniedFailure());
            }
            return yield* Effect.failCause(transactionOutcomeExit.cause);
          }
          const transactionResult = transactionOutcomeExit.value;
          if (Schema.is(ActionProposalAcceptedSchema)(transactionResult)) {
            // O85: the parked proposal is a successful 202 body, never a domain result.
            return transactionResult;
          }
          if (Schema.is(CommittedActionDomainRejectionSchema)(transactionResult)) {
            attempt.committedRejection = getCommittedActionDomainError<DomainErrorSchema['Type']>(transactionResult);
            return yield* Effect.fail(attempt.committedRejection);
          }
          return transactionResult;
        },
      );
      // A request that waited on the invocation lock while a concurrent first attempt committed meets
      // the committed invocation inside the owner transaction; it is decided after that rolled back.
      return yield* executeTransactionAndHandleExit().pipe(
        Effect.catchIf(Schema.is(ActionAlreadyCommitted), (committed) => decideReplay(committed.invocationId)),
      );
    });
    const classifyAttemptOutcome = Effect.fn('ActionRuntime.classifyPostAttemptOutcome')(
      function* classifyPostAttemptOutcome(
        executionExit: Exit.Exit<
          Effect.Success<ReturnType<typeof executeAttempt>>,
          Effect.Error<ReturnType<typeof executeAttempt>>
        >,
      ) {
        let outcome: ActionPostAttemptOutcome<ResultSchema['Type'], DomainErrorSchema['Type']>;
        if (Exit.isSuccess(executionExit)) {
          const result = freezeActionPostAttemptValue(
            yield* decodeActionResult(input.registration.descriptor.resultSchema, executionExit.value),
          );
          outcome = Object.freeze({ _tag: 'Committed', result });
        } else if (attempt.committedRejection !== undefined) {
          outcome = Object.freeze({ _tag: 'CommittedRejection', rejection: attempt.committedRejection });
        } else if (executionExit.cause.reasons.some(Cause.isInterruptReason)) {
          outcome = Object.freeze({ _tag: 'Interrupted' });
        } else if (
          // A commit this request saw stays a commit, even when reading its saved reply or deciding the
          // replay then failed with a persistence or availability error.
          attempt.commitObserved ||
          failsWithAlreadyCommitted(executionExit)
        ) {
          outcome = Object.freeze({ _tag: 'AlreadyCommitted' });
        } else if (
          attempt.disposition === 'indeterminate' ||
          attempt.disposition === 'committed' ||
          executionExit.cause.reasons.some(
            (reason) => Cause.isFailReason(reason) && Schema.is(ActionCommitIndeterminate)(reason.error),
          )
        ) {
          outcome = Object.freeze({ _tag: 'Indeterminate' });
        } else {
          const [failure] = executionExit.cause.reasons;
          const rejection =
            executionExit.cause.reasons.length === 1 && failure !== undefined && Cause.isFailReason(failure)
              ? yield* Effect.option(
                  Schema.decodeUnknownEffect(input.registration.descriptor.domainErrorSchema)(failure.error),
                )
              : Option.none();
          outcome = Option.isSome(rejection)
            ? Object.freeze({ _tag: 'DefinitelyUncommitted', rejection: rejection.value })
            : Object.freeze({ _tag: 'DefinitelyUncommitted' });
        }

        return outcome;
      },
    );
    const failSettlement = Effect.fn('ActionRuntime.failPostAttemptSettlement')(function* failPostAttemptSettlement(
      cause: Cause.Cause<ActionCoreError | DomainErrorSchema['Type']>,
    ) {
      if (cause.reasons.some(Cause.isInterruptReason)) {
        return yield* Effect.failCause(cause);
      }
      const [failure] = cause.reasons;
      if (cause.reasons.length === 1 && failure !== undefined && Cause.isFailReason(failure)) {
        const domainFailure = yield* Effect.option(
          Schema.decodeUnknownEffect(input.registration.descriptor.domainErrorSchema)(failure.error),
        );
        if (Option.isSome(domainFailure)) {
          return yield* Effect.fail(domainFailure.value);
        }
        if (Schema.is(ActionCoreErrorSchema)(failure.error)) {
          return yield* failure.error;
        }
      }
      yield* Effect.logError('Unexpected Action post-attempt hook failure', cause);
      return yield* makeHandlerExecutionError();
    });
    const confirmOriginalRecovery = Effect.fn('ActionRuntime.confirmOriginalRecovery')(
      function* confirmOriginalRecovery(
        result: ResultSchema['Type'],
        original: ActionAttemptOriginal<PayloadSchema['Type']>,
        recoverable: boolean,
      ) {
        if (!recoverable) {
          return yield* makeHandlerExecutionError();
        }
        const resolved = yield* Effect.option(
          repository.resolveInvocation(invocationScopeExecutor(original.scope), {
            expectedActionKey: input.registration.descriptor.actionKey,
            invocationId: original.invocationId,
            principal: original.principal,
          }),
        );
        if (
          Option.isNone(resolved) ||
          resolved.value.actionInvocationId !== original.invocationId ||
          resolved.value.requestHash !== original.requestHash ||
          resolved.value.status !== 'succeeded'
        ) {
          return yield* new ActionCommitIndeterminate({
            code: 'action_commit_indeterminate',
            invocationId: original.invocationId,
            reason: 'The original Action commit could not be confirmed',
          });
        }
        return result;
      },
    );
    const settleWithOwner = (hook: NonNullable<typeof postAttemptHook>) =>
      Effect.uninterruptibleMask(
        Effect.fn('ActionRuntime.settleActionAttempt')(function* settleActionAttempt(
          restore: <Value, Failure, Requirements>(
            effect: Effect.Effect<Value, Failure, Requirements>,
          ) => Effect.Effect<Value, Failure, Requirements>,
        ) {
          const executionExit = yield* Effect.exit(restore(executeAttempt()));
          const { original } = attempt;
          // A parked proposal ran no owner command, so there is no attempt for the owner to settle (O85).
          if (
            original === undefined ||
            (Exit.isSuccess(executionExit) && Schema.is(ActionProposalAcceptedSchema)(executionExit.value))
          ) {
            return yield* answerSavedReply(executionExit);
          }
          const outcome = yield* classifyAttemptOutcome(executionExit);
          const mode = Match.value(outcome).pipe(
            Match.tags({
              AlreadyCommitted: () => ({ interrupted: false, phase: 'recovery' as const, recoverable: true }),
              Committed: () => ({ interrupted: false, phase: 'settlement' as const, recoverable: false }),
              CommittedRejection: () => ({ interrupted: false, phase: 'settlement' as const, recoverable: false }),
              DefinitelyUncommitted: () => ({ interrupted: false, phase: 'settlement' as const, recoverable: false }),
              Indeterminate: () => ({ interrupted: false, phase: 'recovery' as const, recoverable: true }),
              Interrupted: () => ({ interrupted: true, phase: 'settlement' as const, recoverable: false }),
            }),
            Match.exhaustive,
          );
          const settleAttempt = Effect.gen(function* settleAttemptWithOwner() {
            let { revision } = attempt;
            if (revision === undefined) {
              if (options.applicationComposition !== undefined && options.expectedDeployment !== undefined) {
                const admission = yield* loadModuleOperationAdmission(
                  options.applicationComposition,
                  options.expectedDeployment,
                  input.registration,
                  original.principal,
                ).pipe(Effect.mapError(unavailableActionComposition));
                if (admission.catalog !== undefined) {
                  yield* validateBoundOperationOwner(
                    input.registration,
                    admission.catalog,
                    options.ownerRegistration,
                  ).pipe(Effect.mapError(unavailableActionComposition));
                }
                ({ revision } = admission);
              } else {
                revision = yield* resolveCompositionRevision(original.principal);
              }
            }
            const settleAndConfirm = Effect.gen(function* settleAndConfirmUnderSourceFence() {
              const settlementExit = yield* Effect.exit(
                withModuleOperationExecution(
                  {
                    loadCatalog: operationCatalogLoader(operationAuthority, revision),
                    ownerRegistration: options.ownerRegistration,
                    phase: mode.phase,
                    registration: input.registration,
                    revision,
                    scope: original.scope,
                  },
                  Effect.suspend(() =>
                    hook(
                      Object.freeze({
                        actionInvocationId: original.invocationId,
                        compositionRevision: revision,
                        outcome,
                        payload: original.payload,
                        scope: original.scope,
                      }),
                    ),
                  ),
                ),
              );
              if (mode.interrupted) {
                return yield* executionExit;
              }
              if (Exit.isFailure(settlementExit)) {
                return yield* failSettlement(settlementExit.cause);
              }
              const settlement = yield* decodeActionPostAttemptResult(
                input.registration.descriptor.resultSchema,
                settlementExit.value,
              ).pipe(Effect.mapError((cause) => attachFailureCause(makeHandlerExecutionError(), cause)));
              return yield* Match.value(settlement).pipe(
                Match.tags({
                  Recovered: ({ result }) =>
                    attempt.replayAllowed === true
                      ? answerSavedReply(executionExit)
                      : confirmOriginalRecovery(result, original, mode.recoverable),
                  Settled: () => answerSavedReply(executionExit),
                }),
                Match.exhaustive,
              );
            });
            return yield* mode.interrupted
              ? settleAndConfirm
              : withRegisteredSourceExecutionFence(original.scope, settleAndConfirm);
          });
          const settled = yield* Effect.exit(settleAttempt);
          // A request that met its committed invocation keeps its own answer when the replay was refused
          // or the saved reply could not be read: the hook still sees its AlreadyCommitted attempt once,
          // but neither a recovered value nor a hook failure replaces the refusal or the retryable failure.
          // Only a plain ActionAlreadyCommitted without a saved reply leaves the answer to the owner's recovery.
          const keepsOwnAnswer =
            attempt.replayAllowed === false ||
            (attempt.commitObserved &&
              attempt.replayAllowed === undefined &&
              !failsWithAlreadyCommitted(executionExit));
          return yield* keepsOwnAnswer && !mode.interrupted ? executionExit : settled;
        }),
      );
    /**
     * Whether the request's final answer is its saved reply. Only `answerSavedReply` turns an allowed
     * replay into a success, so a success after an allowed replay is the saved result, and a failure
     * is the saved rejection only when it is that very decoded value.
     */
    const answersSavedReply = <Success, Failure>(exit: Exit.Exit<Success, Failure>) => {
      const saved = attempt.savedReply;
      if (saved === undefined || attempt.replayAllowed !== true) {
        return false;
      }
      return Result.match(saved.reply, {
        onFailure: (rejection) =>
          Exit.isFailure(exit) &&
          exit.cause.reasons.some((reason) => Cause.isFailReason(reason) && reason.error === rejection),
        onSuccess: () => Exit.isSuccess(exit),
      });
    };
    /** Answers the request, telling its caller first when the answer is the saved reply (`onReplay`). */
    const answer = Effect.fn('ActionRuntime.answer')(function* answerRequest<Success, Failure>(
      exit: Exit.Exit<Success, Failure>,
    ) {
      if (input.onReplay !== undefined && attempt.savedReply !== undefined && answersSavedReply(exit)) {
        yield* input.onReplay(Object.freeze({ invocationId: attempt.savedReply.invocationId }));
      }
      return yield* exit;
    });
    const { expectedFailureTag } = input;
    const recordFailure = <Failure>(cause: Cause.Cause<Failure>) =>
      expectedFailureTag !== undefined &&
      cause.reasons.every(
        (reason) => Cause.isFailReason(reason) && Predicate.isTagged(reason.error, expectedFailureTag),
      )
        ? Effect.void
        : recordFailedActionRequest(cause, attempt.invocationId);
    if (postAttemptHook === undefined) {
      return yield* Effect.exit(executeAttempt()).pipe(
        Effect.map(answerSavedReply),
        Effect.flatMap(answer),
        Effect.tapCause(recordFailure),
      );
    }
    return yield* answer(yield* Effect.exit(settleWithOwner(postAttemptHook))).pipe(Effect.tapCause(recordFailure));
  });

  /**
   * The one runner (O85): a parked 202 leaves this entry point only when the transport declared the
   * success contract that carries it, and a `propose` intent is refused otherwise inside the program
   * before anything is written.
   */
  const runAction: ActionRuntimeService['runAction'] = (input) =>
    Effect.suspend(() => {
      const { onReplay, registration, ...request } = input;
      return observeOperation(
        {
          isCoreFailure: Schema.is(ActionCoreErrorSchema),
          isProposal: Schema.is(ActionProposalAcceptedSchema),
          key: registration.descriptor.actionKey,
          kind: 'action',
          module: registration.descriptor.owningModuleKey,
        },
        (markReplay) =>
          withoutModuleOperationExecution(
            runActionBoundary({
              ...request,
              onReplay: (replay) => markReplay.pipe(Effect.andThen(() => onReplay?.(replay) ?? Effect.void)),
              registration,
            }),
          ),
      );
    });

  const resolveActionCommit: ActionRuntimeService['resolveActionCommit'] = Effect.fn(
    'ActionRuntime.resolveActionCommit',
  )(function* resolveActionCommitEffect(input: ResolveActionCommitInput) {
    const recovery = readVerifiedGatewayRecovery(input.principal);
    const principal = yield* recovery === undefined
      ? validatePrincipal(input.principal)
      : decodeTrustedPrincipalContext(input.principal).pipe(
          Effect.mapError((cause) =>
            attachFailureCause(
              new ActionTrustedContextValidationError({
                code: 'action_trusted_context_invalid',
                reason: 'The trusted recovery principal context is invalid',
              }),
              cause,
            ),
          ),
        );
    const invocationId = yield* validateInvocationId(input.invocationId);
    const expectedActionKey =
      input.expectedActionKey === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(Schema.NonEmptyString.check(Schema.isTrimmed()))(
            input.expectedActionKey,
          ).pipe(
            Effect.mapError((cause) =>
              attachFailureCause(
                new ActionPayloadValidationError({
                  code: 'action_payload_invalid',
                  reason: 'The expected Action key is invalid',
                }),
                cause,
              ),
            ),
          );
    if (recovery !== undefined && invocationId !== recovery.originalActionInvocationId) {
      return yield* new ActionInvocationNotFound({
        code: 'action_invocation_not_found',
        reason: 'The Action invocation does not match the exact recovery authority',
      });
    }
    const invocation = yield* repository
      .resolveInvocation(
        invocationScopeExecutor(preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId: '' })),
        {
          expectedActionKey,
          invocationId,
          legalEntityScope: input.legalEntityScope,
          principal,
        },
      )
      .pipe(
        Effect.tapError((error) =>
          Schema.is(ActionInvocationPersistenceError)(error)
            ? logInvocationPersistenceFailure(error, {
                invocationId,
                principalId: principal.principalId,
                tenantId: principal.tenantId,
              })
            : Effect.void,
        ),
        Effect.mapError((error) =>
          Schema.is(ActionInvocationPersistenceError)(error)
            ? new ActionCommitIndeterminate({
                code: 'action_commit_indeterminate',
                invocationId,
                reason: 'The database cannot confirm the Action commit state yet',
              })
            : error,
        ),
      );

    return yield* commitStateOf(invocation, invocationId);
  });

  return Object.freeze({ resolveActionCommit, runAction });
};

export class ActionRuntime extends Context.Service<ActionRuntime, ActionRuntimeService>()(
  '@app/core-runtime/actions/runtime/ActionRuntime',
) {}

export const makeActionRuntimeLive = (
  expectedDeployment: typeof OntosDeploymentIdentitySchema.Type,
  ownerRegistration?: VerticalRuntimeRegistration,
) =>
  Layer.effect(
    ActionRuntime,
    Effect.gen(function* makeActionRuntimeService() {
      const applicationComposition = yield* ActiveApplicationCompositionService;
      const ownerAuthorizationOverlay = yield* Effect.serviceOption(OwnerAuthorizationOverlay);
      const authorizationPreflight = yield* Effect.serviceOption(ActionAuthorizationPreflight);
      const mandateDispatch = yield* Effect.serviceOption(ActionMandateDispatchBinding);
      const [database, repository, permission, moduleEntrypointGateway, moduleStateGate, scopeResolver, contextAccess] =
        yield* Effect.all(
          [
            CoreDatabaseService,
            ActionRepository,
            ActionPermission,
            ModuleEntrypointGateway,
            ModuleStateGate,
            OperationalScopeResolver,
            ContextAccess,
          ] as const,
          { concurrency: 7 },
        );
      const accessDecision = yield* bindLiveAccessGate;
      let runtimeOptions: ActionRuntimeOptions = {
        accessDecision,
        applicationComposition,
        contextAccess,
        expectedDeployment,
        moduleEntrypointGateway,
        moduleStateGate,
        ownerAuthorizationOverlay: Option.isSome(ownerAuthorizationOverlay)
          ? ownerAuthorizationOverlay.value
          : failClosedOwnerAuthorizationOverlay,
        releasedFieldPaths: {
          governed: (parentKey, groups, transaction) =>
            governByRelease(transaction ?? database.executor, parentKey, groups),
        },
        resolveCompositionRevision: makeActionCompositionRevisionResolver(applicationComposition, expectedDeployment),
      };
      if (ownerRegistration !== undefined) {
        runtimeOptions = { ...runtimeOptions, ownerRegistration };
      }
      if (Option.isSome(authorizationPreflight)) {
        runtimeOptions = { ...runtimeOptions, authorizationPreflight: authorizationPreflight.value };
      }
      if (Option.isSome(mandateDispatch)) {
        runtimeOptions = { ...runtimeOptions, mandateDispatch: mandateDispatch.value };
      }
      return makeActionRuntime(database, repository, permission, scopeResolver, runtimeOptions);
    }),
  );

export const runAction = <
  PayloadSchema extends Schema.ConstraintDecoder<unknown>,
  ResultSchema extends Schema.ConstraintDecoder<unknown>,
  DomainErrorSchema extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
  DomainEvents extends DomainEventContractMap,
  Owner extends string,
  Services,
  HandlerRequirements,
  SuccessContract extends ActionSuccessContract = 'result',
>(
  input: RunActionInput<
    PayloadSchema,
    ResultSchema,
    DomainErrorSchema,
    DomainEvents,
    Owner,
    Services,
    HandlerRequirements,
    SuccessContract
  >,
): Effect.Effect<
  ResultSchema['Type'] | ActionProposalSuccess<SuccessContract>,
  ActionCoreError | DomainErrorSchema['Type'],
  ActionRuntime | HandlerRequirements
> => ActionRuntime.pipe(Effect.flatMap((runtime) => runtime.runAction(input)));

export const resolveActionCommit = (
  input: ResolveActionCommitInput,
): Effect.Effect<
  ActionCommitOpen,
  | ActionAlreadyCommitted
  | ActionCommitIndeterminate
  | ActionInvocationNotFound
  | ActionInvocationStateError
  | ActionPayloadValidationError
  | ActionTrustedContextValidationError,
  ActionRuntime
> => ActionRuntime.pipe(Effect.flatMap((runtime) => runtime.resolveActionCommit(input)));
