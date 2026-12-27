import { observeOperation } from '../actions/operation-telemetry.ts';
import { resolveSessionSubjectRead, SessionSubjectVerifier } from '../auth/external-identity/session-subject.ts';
import type { SessionSubjectVerifierService } from '../auth/external-identity/session-subject.ts';
import type { TrustedPrincipalContext } from '../actions/principal-context.ts';
import {
  readVerifiedGatewayPrivacyDispatch,
  readVerifiedGatewayOrganizationGovernanceRead,
  readVerifiedGatewayWorkload,
  decodeTrustedPrincipalContext,
  readVerifiedGatewayRecovery,
  isTrustedSupportRecoveryPrincipalContext,
  readVerifiedGatewayCompositionRevision,
  readVerifiedStorefrontSearchRead,
} from '../auth/system-principal-context-provenance.ts';
import type { VerifiedStorefrontSearchRead } from '../auth/system-principal-context-provenance.ts';
import { admitReadsWithin, withAdmissionReads } from '../access/enforcement/admission-reads.ts';
import { bindScopedWorkloadAdmission } from '../access/enforcement/workload-admission.ts';
import {
  loadModuleOperationAdmission,
  captureShellSystemReadRegistrations,
  isBoundShellSystemRead,
  operationCatalogLoader,
  prepareOperationIntrinsicState,
  validateBoundOperationOwner,
  withModuleOperationExecution,
  withoutModuleOperationExecution,
} from '../modules/module-operation-execution.ts';
import { ActiveApplicationCompositionService } from '../modules/active-application-composition.ts';
import type { ShellSystemReadRegistrations } from '../modules/module-operation-execution.ts';
import type { ActiveApplicationCompositionServiceContract } from '../modules/active-application-composition.ts';
import { getVerticalRuntimeReads } from '../modules/runtime-registration.ts';
import type { VerticalRuntimeRegistration } from '../modules/runtime-registration.ts';
import { KernelCallsLive } from '../execution/call.ts';
import { ExecutionRuleViolation } from '../execution/contract.ts';
import type { CallRoute, CoreRunRead, OwnerTransactionOpening } from '../execution/contract.ts';
import { CoreCallRoute } from '../execution/core-call-route.ts';
import { coreCallRouteFor } from '../execution/core-route.ts';
import { ModuleCallRoute } from '../execution/module-call-route.ts';
import { CallRequirementsLive } from '../execution/requirements.ts';
import { KernelSessionsLive } from '../execution/runner.ts';
import { KernelTransactionsLive } from '../execution/transaction.ts';
import { ModuleOperationRouteSchema, RequestExecutionSchema } from '../sdk/index.ts';
import type { RequestExecution } from '../sdk/index.ts';
import type { AccessAnswers, AccessQuestions } from '../sdk/read.ts';
import { withDocumentReader } from './document-reader.ts';
import { answerAccessQuestions } from './access-questions.ts';
import { ReadRunEvidenceLive } from './run-evidence-live.ts';
import { executeRunFormRead, preserveFailureCause, sanitizeReadHandlerFailure } from './run-form.ts';
import type { OntosDeploymentIdentitySchema } from '../modules/manifest.ts';
import { ConnectionError, SqlError, isSqlError } from 'effect/sql/SqlError';
/* oxlint-disable sonarjs/no-duplicate-string, anti-slop/no-unknown-parameters, effect-native/no-throw-in-effect-callback, effect-native/no-native-error-construction -- Opaque owner resolver defects are captured immediately by Effect.try and sanitized to a typed Core failure; expires: 2027-03-31. */
// @effect-diagnostics asyncFunction:off -- Existing compatibility boundary; expires: 2026-12-31.
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
} from 'effect';
import type { AccessDeclaration, AccessFieldGroup, AccessTarget } from '../authorization/access-declaration.ts';
import type { AccessDecision, AccessRecordTarget, ParentReadRequirement } from '../access/decision/contract.ts';
import type { GateInput, ListGateInput } from '../access/enforcement/contract.ts';
import type { ListManyInput } from '../access/enforcement/list-many.ts';
import type { ListAccessResolution } from '../access/decision/engine.ts';
import { capabilityPolicyOf } from '../access/enforcement/capability.ts';
import { withOptional } from '../access/decision/optional.ts';
import type { ListAccessPredicate } from '../access/decision/list-access.ts';
import { ModuleKeySchema, RecordKeySchema } from '../access/ids.ts';
import type { BoundAccessGate } from '../operations/access-gate.ts';
import { bindLiveAccessGate } from '../operations/access-gate.ts';
import {
  governByRelease,
  individualFieldPaths,
  isPendingFieldGroup,
  pendingFieldDecision,
} from '../access/enforcement/released-field-paths.ts';
import type { ReleasedFieldPathsService } from '../access/enforcement/released-field-paths.ts';
import type { ActionPolicyTarget } from '../actions/policy.ts';
import { transportIdentifier } from '../actions/string-schemas.ts';
import { computeCanonicalValueHash } from '../actions/repository.ts';
import { CoreDatabase } from '../db/client.ts';
import { isInScopeAdmission, outsideScopeAdmission } from '../db/scoped-transaction.ts';
import type { CoreDbExecutor, CoreTransaction } from '../db/types.ts';
import {
  ApplicationCompositionAuthorityError,
  enterGovernedTransaction,
  openGovernedTransaction,
} from '../modules/application-composition-authority.ts';
import type { GovernedTransactionEntry } from '../modules/application-composition-authority.ts';
import type { ModuleEntrypointGatewayService } from '../modules/module-entrypoint-gateway.ts';
import { ModuleEntrypointGateway } from '../modules/module-entrypoint-gateway.ts';
import type {
  OperationalScope,
  OperationalScopeResolverService,
  ScopeResolutionTransaction,
} from '../operations/context.ts';
import { OperationalScopeResolver } from '../operations/context.ts';
import {
  ContextAccess,
  isOwnerPermissionAccessTargetValid,
  toContextPermissionAccessKey,
} from '../permissions/context-access.ts';
import { LEGAL_ENTITY_PERMISSION_KEYS } from '../permissions/context-permissions.ts';
import { OwnerAuthorizationOverlay, failClosedOwnerAuthorizationOverlay } from '../access/enforcement/owner-overlay.ts';
import type {
  OwnerAccessFacts,
  OwnerAuthorizationDecision,
  OwnerAuthorizationInput,
  OwnerAuthorizationTarget,
} from '../access/enforcement/owner-overlay.ts';
import { validateReadEvidenceMetadata } from './context.ts';
import type {
  AtomicResolvedReadPermissionTarget,
  ReadConditionalPermissionDeclaration,
  ReadRegistration,
  ReadResourcePermissionTarget,
  ResolvedReadConditionalPermissionRequirement,
  ResolvedReadPermissionTarget,
  ShellSystemReadAccess,
} from './definition.ts';
import {
  getReadAccessQuestions,
  getReadAccessTargetResolver,
  getReadCalls,
  getReadOwnerFactsResolver,
  getReadConditionalPermissionPlan,
  getReadRun,
  governedReadRegistration,
  isReadRegistration,
  getReadDomainErrorSchema,
  getReadHandler,
  getReadPermissionTargetResolver,
  getReadPolicyImplementations,
  getReadResourcePermissionTargetResolver,
  getReadResultPermissionTargetResolver,
  getReadServiceFactory,
  projectReadResultFields,
} from './definition.ts';
import type { ReadCoreError } from './errors.ts';
import {
  isReadCoreError,
  ReadEvidencePersistenceError,
  ReadHandlerExecutionError,
  ReadHandlerUnavailable,
  ReadInputValidationError,
  ReadPermissionDenied,
  ReadPermissionUnavailable,
  ReadPolicyDenied,
  ReadPolicyEvaluationError,
  ReadResultValidationError,
} from './errors.ts';
import { persistReadEvidence, persistScopedReadEvidence } from './repository.ts';

const withOptionalProperty = <
  const Base extends object,
  const Key extends PropertyKey,
  const Value,
  const Trailing extends object,
>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

// Bounded here as well as at the HTTP adapters: Shell routes call ReadRuntime directly with the raw
// request header, so the transport schema is the only layer every caller passes through.
const CorrelationIdSchema = transportIdentifier.pipe(Schema.brand('ReadCorrelationId'));
const TargetModuleKeySchema = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('ReadTargetModuleKey'));
const TargetResourceIdSchema = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('ReadTargetResourceId'));
const TargetResourceTypeSchema = Schema.String.check(Schema.isMinLength(1)).pipe(
  Schema.brand('ReadTargetResourceType'),
);
const TraceIdSchema = transportIdentifier.pipe(Schema.brand('ReadTraceId'));

const ReadTransportSchema = Schema.Struct({
  correlationId: CorrelationIdSchema,
  targetModuleKey: Schema.optionalKey(TargetModuleKeySchema),
  targetResourceId: Schema.optionalKey(TargetResourceIdSchema),
  targetResourceType: Schema.optionalKey(TargetResourceTypeSchema),
  traceId: Schema.optionalKey(TraceIdSchema),
});

export const READ_RUNTIME_STAGES = [
  'input_decoded',
  'scope_validated',
  'module_state_checked',
  'permission_checked',
  'policies_checked',
  'scope_installed',
  'handler_executed',
  'result_decoded',
  'evidence_persisted',
] as const;
export type ReadRuntimeStage = (typeof READ_RUNTIME_STAGES)[number];

export interface ReadRuntimeOptions {
  /**
   * The access gate bound to this composition's enforcement ports (CUTOVER-PLAN §3.1). Every read
   * that carries a v2 access carrier is decided here and nowhere else, and a composition without it
   * refuses every such read with a retryable 503 instead of an implicit allow (O62). Reads still on a
   * legacy kind keep the legacy checks until the codemod moves them (C05).
   */
  readonly accessDecision?: BoundAccessGate;
  readonly applicationComposition?: ActiveApplicationCompositionServiceContract;
  readonly expectedDeployment?: typeof OntosDeploymentIdentitySchema.Type;
  /**
   * The governed HTTP route to verticals a host provides (`ModuleCallRoute`). A `{ run }` read's call
   * to a vertical goes through it; a host whose reads declare such a call and has none refuses to
   * start (`makeReadRuntimeLive`).
   */
  readonly moduleCallRoute?: CallRoute;
  readonly onStage?: (stage: ReadRuntimeStage) => void;
  readonly ownerAuthorizationOverlay?: (typeof OwnerAuthorizationOverlay)['Service'];
  readonly ownerRegistration?: VerticalRuntimeRegistration;
  /**
   * The published field groups the redaction also follows (T1-2). A composition without it governs the
   * deployed descriptor's paths only.
   */
  readonly releasedFieldPaths?: ReleasedFieldPathsService;
  readonly sessionSubjectVerifier?: SessionSubjectVerifierService | undefined;
  readonly shellSystemReads?: ShellSystemReadRegistrations;
}

const stableTargetKey = (value: string): boolean => value.length > 0 && value.length <= 300;
const targetLegalEntityIdIsValid = Schema.is(Schema.String.check(Schema.isUUID()));
const PermissionDecisionSchema = Schema.Literals(['allowed', 'denied', 'unavailable']);
type PermissionDecision = typeof PermissionDecisionSchema.Type;

const legalEntityTargetIsValid = (
  target: Extract<AtomicResolvedReadPermissionTarget, { readonly kind: 'legal_entity' }>,
): boolean =>
  (target.legalEntityId === undefined || targetLegalEntityIdIsValid(target.legalEntityId)) &&
  (target.permission === undefined ||
    LEGAL_ENTITY_PERMISSION_KEYS.some((permission) => permission === target.permission));

const atomicTargetIsValid = (target: AtomicResolvedReadPermissionTarget, scope?: OperationalScope): boolean => {
  if (target.kind === 'owner_permission') {
    return scope === undefined ? false : isOwnerPermissionAccessTargetValid(target.ownerPermission, scope);
  }

  if (target.kind === 'tenant') {
    return true;
  }
  if (target.kind === 'legal_entity') {
    return legalEntityTargetIsValid(target);
  }
  if (target.kind === 'module') {
    return stableTargetKey(target.moduleId);
  }
  return (
    stableTargetKey(target.resource.moduleId) &&
    stableTargetKey(target.resource.resourceId) &&
    stableTargetKey(target.resource.resourceType)
  );
};

const usesForbiddenAlternativeTenantPermission = (target: AtomicResolvedReadPermissionTarget): boolean =>
  target.kind === 'tenant' && (target.permission === 'access' || target.permission === 'impersonate');

const canonicalPermissionTarget = (target: ResolvedReadPermissionTarget): AtomicResolvedReadPermissionTarget =>
  target.kind === 'any_of' ? target.targets[0] : target;

const targetIsValid = (
  declared: 'owner_permission' | 'legal_entity' | 'module' | 'resource' | 'tenant',
  target: ResolvedReadPermissionTarget,
  scope: OperationalScope,
): boolean => {
  const canonical = canonicalPermissionTarget(target);
  if (canonical.kind !== declared || !atomicTargetIsValid(canonical, scope)) {
    return false;
  }
  if (target.kind !== 'any_of') {
    return true;
  }
  return (
    target.targets.length >= 2 &&
    target.targets.length <= 5 &&
    target.targets.every(
      (candidate) => atomicTargetIsValid(candidate, scope) && !usesForbiddenAlternativeTenantPermission(candidate),
    )
  );
};

interface ResolvedConditionalPermissionPlan {
  readonly additionalTargets: readonly AtomicResolvedReadPermissionTarget[];
  readonly permissionTarget: AtomicResolvedReadPermissionTarget;
}

const toAtomicConditionalPermissionTarget = (
  requirement: ResolvedReadConditionalPermissionRequirement,
): AtomicResolvedReadPermissionTarget =>
  requirement.kind === 'resource_read' ? { kind: 'resource', resource: requirement.resource } : requirement;

const toOwnerAuthorizationTarget = (
  target: AtomicResolvedReadPermissionTarget,
  scope: OperationalScope,
): OwnerAuthorizationTarget =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      legal_entity: (legalEntityTarget) =>
        withOptionalProperty(
          {
            kind: 'legal_entity' as const,
            legalEntityId: legalEntityTarget.legalEntityId ?? scope.legalEntityId ?? '',
          },
          legalEntityTarget.permission !== undefined,
          'permission',
          legalEntityTarget.permission,
          {},
        ),
      module: (moduleTarget) =>
        withOptionalProperty(
          {
            kind: 'module' as const,
            moduleId: moduleTarget.moduleId,
          },
          scope.legalEntityId !== undefined,
          'legalEntityId',
          scope.legalEntityId,
          {},
        ),
      owner_permission: (ownerTarget) => ({
        kind: 'owner_permission' as const,
        target: ownerTarget.ownerPermission,
      }),
      resource: (resourceTarget) => ({
        kind: 'resource' as const,
        permission: 'read' as const,
        resource: resourceTarget.resource,
      }),
      tenant: (tenantTarget) => ({
        kind: 'tenant' as const,
        permission: tenantTarget.permission,
        tenantId: scope.tenantId,
      }),
    }),
  );

const resolveConditionalPermissionPlan = <Input>(
  declaration: ReadConditionalPermissionDeclaration<Input>,
  input: Input,
  scope: OperationalScope,
): Effect.Effect<ResolvedConditionalPermissionPlan, ReadHandlerExecutionError> =>
  Effect.try({
    catch: (resolverDefect) =>
      preserveFailureCause(
        new ReadHandlerExecutionError({
          code: 'read_handler_execution_failed',
          reason: 'The conditional Read permission branch could not be resolved',
        }),
        resolverDefect,
      ),
    try: () => {
      const plan = getReadConditionalPermissionPlan(declaration);
      const selected = plan.select(input);
      const branch = plan.branches[selected.kind];
      if (branch === undefined || !declaration.branchTags.includes(selected.kind)) {
        throw new Error('Unknown conditional Read permission branch');
      }
      const requirements = branch.resolve(input, selected, scope);
      if (
        requirements.length !== branch.requiredKinds.length ||
        requirements.length === 0 ||
        requirements.some((requirement, index) => {
          const declaredKind = branch.requiredKinds[index];
          if (declaredKind !== requirement.kind) {
            return true;
          }
          if (requirement.kind === 'resource_read') {
            return (
              requirement.permission !== 'read' ||
              !atomicTargetIsValid({ kind: 'resource', resource: requirement.resource }, scope)
            );
          }
          if (
            requirement.kind === 'owner_permission' &&
            (plan.ownerContract === undefined || requirement.ownerPermission.contract !== plan.ownerContract)
          ) {
            return true;
          }
          return !atomicTargetIsValid(requirement, scope);
        })
      ) {
        throw new Error('Conditional Read permission branch requirements do not match');
      }
      const [canonical, ...additional] = requirements;
      if (canonical === undefined || canonical.kind === 'resource_read') {
        throw new Error('Conditional Read permission branch requires one canonical target');
      }
      return Object.freeze({
        additionalTargets: Object.freeze(additional.map(toAtomicConditionalPermissionTarget)),
        permissionTarget: toAtomicConditionalPermissionTarget(canonical),
      });
    },
  });

/**
 * The policy/evidence metadata of one legacy permission target, named by the owner contract the
 * policy input and the evidence row share. Every branch is checked against that contract instead of
 * widening into a union of object literals whose absent keys would carry an explicit `undefined`.
 */
const targetMetadata = (target: ResolvedReadPermissionTarget, _scope: OperationalScope): ActionPolicyTarget => {
  const canonical = canonicalPermissionTarget(target);

  if (canonical.kind === 'legal_entity') {
    return canonical.legalEntityId === undefined
      ? {}
      : { targetResourceId: canonical.legalEntityId, targetResourceType: 'core.identity.legal-entity' };
  }
  if (canonical.kind === 'owner_permission') {
    return {
      targetModuleKey: canonical.ownerPermission.transportModuleKey,
      targetResourceId: canonical.ownerPermission.transportObjectId,
      targetResourceType:
        canonical.ownerPermission.transportResourceType ?? canonical.ownerPermission.contract.targetResourceType,
    };
  }
  if (canonical.kind === 'tenant') {
    return {};
  }
  if (canonical.kind === 'module') {
    return { targetModuleKey: canonical.moduleId };
  }
  return {
    targetModuleKey: canonical.resource.moduleId,
    targetResourceId: canonical.resource.resourceId,
    targetResourceType: canonical.resource.resourceType,
  };
};

const decisionFor = (
  decisions: readonly {
    readonly decision: PermissionDecision;
    readonly key: string;
  }[],
  expectedKey: string,
): PermissionDecision => {
  const [decision, ...unexpected] = decisions;
  return unexpected.length === 0 && decision?.key === expectedKey ? decision.decision : 'unavailable';
};

const checkOwnerPermissionTarget = <AccessValue extends (typeof ContextAccess)['Service']>(
  contextAccess: AccessValue,
  scope: OperationalScope,
  target: Extract<AtomicResolvedReadPermissionTarget, { readonly kind: 'owner_permission' }>,
): Effect.Effect<PermissionDecision> => {
  if (
    contextAccess.ownerPermissions === undefined ||
    !isOwnerPermissionAccessTargetValid(target.ownerPermission, scope)
  ) {
    return Effect.succeed('unavailable');
  }
  const principal = { principalId: scope.principalId, tenantId: scope.tenantId };
  const requestBase = { principal, targets: [{ target: target.ownerPermission }] };
  const requestWithEntity =
    scope.legalEntityId === undefined ? requestBase : { ...requestBase, legalEntityId: scope.legalEntityId };
  const request =
    scope.trustedStorefrontId === undefined
      ? requestWithEntity
      : { ...requestWithEntity, trustedStorefrontId: scope.trustedStorefrontId };
  return contextAccess
    .ownerPermissions(request)
    .pipe(Effect.map((decisions) => decisionFor(decisions, target.ownerPermission.key)));
};

const checkAtomicPermissionTarget = <AccessValue extends (typeof ContextAccess)['Service']>(
  contextAccess: AccessValue,
  scope: OperationalScope,
  target: AtomicResolvedReadPermissionTarget,
  allowMissingLegalEntity: boolean,
): Effect.Effect<PermissionDecision> => {
  if (target.kind === 'owner_permission') {
    return checkOwnerPermissionTarget(contextAccess, scope, target);
  }

  if (target.kind === 'tenant') {
    return contextAccess
      .tenants({
        permission: target.permission,
        principalId: scope.principalId,
        tenantIds: [scope.tenantId],
      })
      .pipe(Effect.map((decisions) => decisionFor(decisions, scope.tenantId)));
  }
  if (scope.legalEntityId === undefined && !(target.kind === 'legal_entity' && target.legalEntityId !== undefined)) {
    return Effect.succeed(allowMissingLegalEntity ? 'allowed' : 'unavailable');
  }
  const legalEntityId =
    target.kind === 'legal_entity' ? (target.legalEntityId ?? scope.legalEntityId ?? '') : (scope.legalEntityId ?? '');
  if (target.kind === 'legal_entity') {
    const decision =
      target.permission === undefined
        ? contextAccess.legalEntities({
            legalEntityIds: [legalEntityId],
            principalId: scope.principalId,
            tenantId: scope.tenantId,
          })
        : contextAccess.legalEntities({
            legalEntityIds: [legalEntityId],
            permission: target.permission,
            principalId: scope.principalId,
            tenantId: scope.tenantId,
          });
    return decision.pipe(Effect.map((decisions) => decisionFor(decisions, legalEntityId)));
  }
  if (target.kind === 'module') {
    return contextAccess
      .modules({
        legalEntityId,
        moduleIds: [target.moduleId],
        principalId: scope.principalId,
        tenantId: scope.tenantId,
      })
      .pipe(Effect.map((decisions) => decisionFor(decisions, target.moduleId)));
  }
  const expectedKey = `${target.resource.moduleId}:${target.resource.resourceType}:${target.resource.resourceId}`;
  return contextAccess
    .resources({
      legalEntityId,
      permission: 'read',
      principalId: scope.principalId,
      resources: [target.resource],
      tenantId: scope.tenantId,
    })
    .pipe(Effect.map((decisions) => decisionFor(decisions, expectedKey)));
};

const checkPermissionTarget = <AccessValue extends (typeof ContextAccess)['Service']>(
  contextAccess: AccessValue,
  scope: OperationalScope,
  target: ResolvedReadPermissionTarget,
  allowMissingLegalEntity: boolean,
): Effect.Effect<PermissionDecision> => {
  const targets = target.kind === 'any_of' ? target.targets : [target];
  const mayAuthorizeWithoutLegalEntity = allowMissingLegalEntity && target.kind !== 'any_of';
  return Effect.all(
    targets.map((candidate) =>
      checkAtomicPermissionTarget(contextAccess, scope, candidate, mayAuthorizeWithoutLegalEntity),
    ),
    { concurrency: 5 },
  ).pipe(
    Effect.map((decisions) => {
      if (decisions.includes('allowed')) {
        return 'allowed';
      }
      return decisions.includes('unavailable') ? 'unavailable' : 'denied';
    }),
  );
};

const checkEntrypointContextPermission = <AccessValue extends (typeof ContextAccess)['Service']>(
  contextAccess: AccessValue,
  scope: OperationalScope,
  descriptor: Pick<
    ReadRegistration<
      Schema.ConstraintDecoder<unknown>,
      Schema.ConstraintDecoder<unknown>,
      string,
      unknown,
      unknown
    >['descriptor'],
    'entrypoint' | 'legalEntityScope' | 'permissionTarget'
  >,
  permissionTarget: AtomicResolvedReadPermissionTarget,
  primaryDecision: PermissionDecision,
): Effect.Effect<PermissionDecision> => {
  const { entrypoint } = descriptor;
  const { authorization } = entrypoint;
  if (authorization.kind !== 'context_permission') {
    return Effect.succeed('allowed');
  }
  if (
    (authorization.permission === 'module.access' &&
      permissionTarget.kind === 'module' &&
      permissionTarget.moduleId === entrypoint.moduleKey) ||
    (permissionTarget.kind === 'owner_permission' &&
      permissionTarget.ownerPermission.definition.key === authorization.permission)
  ) {
    return Effect.succeed(primaryDecision);
  }
  // Optional tenant-owned Reads keep their module gate at tenant scope. A real
  // context permission is required; absent Legal Entity never implies a grant.
  const tenantModulePermission =
    entrypoint.scope === 'tenant' &&
    descriptor.legalEntityScope === 'optional' &&
    descriptor.permissionTarget === 'tenant' &&
    permissionTarget.kind === 'tenant' &&
    scope.legalEntityId === undefined;
  if (authorization.permission === 'module.access' && !tenantModulePermission) {
    return checkAtomicPermissionTarget(
      contextAccess,
      scope,
      { kind: 'module', moduleId: entrypoint.moduleKey },
      entrypoint.scope === 'system',
    );
  }
  if (contextAccess.contextPermissions === undefined) {
    return Effect.succeed('unavailable');
  }
  const target = {
    moduleId: entrypoint.moduleKey,
    permission: authorization.permission,
  };
  const request =
    scope.legalEntityId === undefined
      ? {
          principalId: scope.principalId,
          targets: [target],
          tenantId: scope.tenantId,
        }
      : {
          legalEntityId: scope.legalEntityId,
          principalId: scope.principalId,
          targets: [target],
          tenantId: scope.tenantId,
        };
  return contextAccess
    .contextPermissions(request)
    .pipe(Effect.map((decisions) => decisionFor(decisions, toContextPermissionAccessKey(target))));
};

const mapReadTransactionSqlFailure = (failure: SqlError): ReadHandlerExecutionError | ReadHandlerUnavailable =>
  preserveFailureCause(
    Schema.is(ConnectionError)(failure.reason)
      ? new ReadHandlerUnavailable({
          code: 'read_handler_unavailable',
          reason: 'The governed read database connection is temporarily unavailable',
        })
      : new ReadHandlerExecutionError({
          code: 'read_handler_execution_failed',
          reason: 'The governed read transaction failed',
        }),
    failure,
  );

/**
 * Effect promotes a transaction body's typed failure to a defect when SQL settlement also defects.
 * Recover the settlement SqlError only when every other defect is one of this body's own captured
 * failures, so an outage keeps its connection classification. Other defects and interruption stay.
 */
const makeReadSettlementRecovery = () => {
  const bodyFailures = new Set<unknown>();
  return {
    capture: <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      body.pipe(
        Effect.tapCause((cause) =>
          Effect.sync(() => {
            for (const reason of cause.reasons) {
              if (Cause.isFailReason(reason)) {
                bodyFailures.add(reason.error);
              }
            }
          }),
        ),
      ),
    recover: <A, E, R>(transaction: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R> =>
      transaction.pipe(
        Effect.catchCause((cause): Effect.Effect<never, E | SqlError> => {
          let settlement: SqlError | undefined;
          for (const reason of cause.reasons) {
            if (Cause.isInterruptReason(reason)) {
              return Effect.failCause(cause);
            }
            if (Cause.isDieReason(reason)) {
              if (isSqlError(reason.defect)) {
                settlement = reason.defect;
              } else if (!bodyFailures.has(reason.defect)) {
                return Effect.failCause(cause);
              }
            }
          }
          return settlement === undefined ? Effect.failCause(cause) : Effect.fail(settlement);
        }),
      ),
  };
};

type ReadEvidenceCaptureMode = ReadRegistration<
  Schema.ConstraintDecoder<unknown>,
  Schema.ConstraintDecoder<unknown>,
  string,
  unknown,
  unknown
>['descriptor']['evidencePolicy']['captureMode'];

const computeRequiredReadQueryHash = (decodedInput: unknown): Effect.Effect<string, ReadInputValidationError> =>
  Effect.try({
    catch: (normalizationDefect) =>
      preserveFailureCause(
        new ReadInputValidationError({
          code: 'read_input_invalid',
          reason: 'The read input cannot be normalized safely',
        }),
        normalizationDefect,
      ),
    try: () => computeCanonicalValueHash(decodedInput),
  });

interface OrganizationProcessingReadValidationInput {
  readonly decodedInput: unknown;
  readonly entrypointKey: string;
  readonly principal: TrustedPrincipalContext;
  readonly requestPurpose: string | undefined;
  readonly schemaVersion: string;
}
const requireOrganizationProcessingReadInput = Effect.fn('ReadRuntime.requireOrganizationProcessingRead')(
  function* requireOrganizationProcessingReadInput(
    input: OrganizationProcessingReadValidationInput,
  ): Effect.fn.Return<void, ReadInputValidationError> {
    const workload = readVerifiedGatewayWorkload(input.principal);
    const processing = workload?.organizationProcessingRead;
    if (processing === undefined) {
      if (workload !== undefined && input.requestPurpose !== undefined) {
        return yield* new ReadInputValidationError({
          code: 'read_input_invalid',
          reason: 'The declared workload Read requires finite request authority',
        });
      }
      return yield* Effect.void;
    }
    const hash = yield* computeRequiredReadQueryHash(input.decodedInput);
    if (
      input.requestPurpose === undefined ||
      !Schema.is(Schema.Struct({ purpose: Schema.Literal(input.requestPurpose) }))(input.decodedInput) ||
      workload?.entrypointKey !== input.entrypointKey ||
      workload.schemaVersion !== input.schemaVersion ||
      hash !== processing.requestHash
    ) {
      return yield* new ReadInputValidationError({
        code: 'read_input_invalid',
        reason: 'Finite workload authority does not match the declared purpose and exact Read request',
      });
    }
    return yield* Effect.void;
  },
);

/* oxlint-disable effect-native/no-nullable-service-outcome -- This private helper uses undefined as the intentional no-hash sentinel when the read evidence capture mode does not request hashing. */
const computeReadQueryHash = (
  captureMode: ReadEvidenceCaptureMode,
  decodedInput: unknown,
): Effect.Effect<string | undefined, ReadInputValidationError> =>
  captureMode === 'hash_only' ? computeRequiredReadQueryHash(decodedInput) : Effect.undefined;
/* oxlint-enable effect-native/no-nullable-service-outcome */

const resolveReadPermissionTarget = Effect.fn('Runtime.resolveReadPermissionTarget')(
  function* resolveReadPermissionTargetEffect<
    InputSchema extends Schema.ConstraintDecoder<unknown>,
    ResultSchema extends Schema.ConstraintDecoder<unknown>,
    Owner extends string,
    Services,
    HandlerError,
    Requirements,
    DomainErrorSchema extends Schema.ConstraintDecoder<{
      readonly _tag: string;
    }>,
  >(
    registration: ReadRegistration<
      InputSchema,
      ResultSchema,
      Owner,
      Services,
      HandlerError,
      Requirements,
      DomainErrorSchema
    >,
    decodedInput: InputSchema['Type'],
    scope: OperationalScope,
  ) {
    const permissionResolver = getReadPermissionTargetResolver(registration);
    const declaredPermissionTarget = registration.descriptor.permissionTarget;
    if (declaredPermissionTarget === undefined) {
      return yield* new ReadHandlerExecutionError({
        code: 'read_handler_execution_failed',
        reason: 'The legacy Read permission target is unavailable',
      });
    }
    let permissionTarget: ResolvedReadPermissionTarget;
    let conditionalAdditionalTargets: readonly AtomicResolvedReadPermissionTarget[] = [];
    if (declaredPermissionTarget === 'conditional') {
      if (permissionResolver === undefined || Predicate.isFunction(permissionResolver)) {
        return yield* new ReadHandlerExecutionError({
          code: 'read_handler_execution_failed',
          reason: 'The conditional Read permission declaration is unavailable',
        });
      }
      const conditional = yield* resolveConditionalPermissionPlan(permissionResolver, decodedInput, scope);
      ({ additionalTargets: conditionalAdditionalTargets, permissionTarget } = conditional);
    } else {
      if (!Predicate.isFunction(permissionResolver)) {
        return yield* new ReadHandlerExecutionError({
          code: 'read_handler_execution_failed',
          reason: 'The declared read permission target resolver is unavailable',
        });
      }
      permissionTarget = yield* Effect.try({
        catch: (resolverDefect) =>
          Schema.is(ReadPermissionUnavailable)(resolverDefect)
            ? resolverDefect
            : preserveFailureCause(
                new ReadHandlerExecutionError({
                  code: 'read_handler_execution_failed',
                  reason: 'The declared read permission target could not be resolved',
                }),
                resolverDefect,
              ),
        try: () => permissionResolver(decodedInput, scope),
      });
      if (
        !targetIsValid(declaredPermissionTarget, permissionTarget, scope) ||
        (getReadResultPermissionTargetResolver(registration) !== undefined && permissionTarget.kind === 'any_of')
      ) {
        if (permissionTarget.kind === 'owner_permission') {
          return yield* new ReadPermissionUnavailable({
            code: 'read_permission_unavailable',
            reason: 'The owner permission target cannot be verified in the trusted scope',
          });
        }
        return yield* new ReadHandlerExecutionError({
          code: 'read_handler_execution_failed',
          reason: 'The declared read permission target is invalid',
        });
      }
    }
    return { conditionalAdditionalTargets, permissionTarget };
  },
);

const resolveReadResourcePermissionTarget = <Input>(
  input: Input,
  scope: OperationalScope,
  resolver: ((input: Input, scope: OperationalScope) => ReadResourcePermissionTarget) | undefined,
): Effect.Effect<Option.Option<ReadResourcePermissionTarget>, ReadHandlerExecutionError> => {
  if (resolver === undefined) {
    return Effect.succeed(Option.none<ReadResourcePermissionTarget>());
  }
  return Effect.try({
    catch: (resolverDefect) =>
      preserveFailureCause(
        new ReadHandlerExecutionError({
          code: 'read_handler_execution_failed',
          reason: 'The declared Read Resource permission target could not be resolved',
        }),
        resolverDefect,
      ),
    try: () => resolver(input, scope),
  }).pipe(
    Effect.filterOrFail(
      (target) =>
        target.permission === 'read' &&
        stableTargetKey(target.resource.moduleId) &&
        stableTargetKey(target.resource.resourceId) &&
        stableTargetKey(target.resource.resourceType),
      () =>
        new ReadHandlerExecutionError({
          code: 'read_handler_execution_failed',
          reason: 'The declared Read Resource permission target is invalid',
        }),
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
};

const checkTenantResultPermission = Effect.fnUntraced(function* checkTenantResultPermission<
  AccessValue extends (typeof ContextAccess)['Service'],
>(
  contextAccess: AccessValue,
  scope: OperationalScope,
  permissionTarget: Extract<ResolvedReadPermissionTarget, { kind: 'tenant' }>,
) {
  const decisions = yield* contextAccess.tenants({
    permission: permissionTarget.permission,
    principalId: scope.principalId,
    tenantIds: [scope.tenantId],
  });
  const decision = decisionFor(decisions, scope.tenantId);
  if (decision === 'unavailable') {
    return yield* new ReadPermissionUnavailable({
      code: 'read_permission_unavailable',
      reason: 'Read result authorization is temporarily unavailable',
    });
  }
  if (decision === 'denied') {
    return yield* new ReadPermissionDenied({
      code: 'read_permission_denied',
      reason: 'The read result contains a forbidden resource',
    });
  }
  return yield* Effect.void;
});

const checkResultPermissions = Effect.fn('ReadRuntime.checkResultPermissions')(function* checkResultPermissionsEffect<
  Result,
  AccessValue extends (typeof ContextAccess)['Service'],
>(
  contextAccess: AccessValue,
  result: Result,
  scope: OperationalScope,
  permissionTarget: ResolvedReadPermissionTarget,
  resolver: (
    result: Result,
    scope: OperationalScope,
  ) => readonly {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
  }[],
) {
  const resultTargets = yield* Effect.try({
    catch: (resolverDefect) =>
      preserveFailureCause(
        new ReadHandlerExecutionError({
          code: 'read_handler_execution_failed',
          reason: 'The read result permission targets are invalid',
        }),
        resolverDefect,
      ),
    try: () => resolver(result, scope),
  });
  if (
    resultTargets.some(
      (target) =>
        !stableTargetKey(target.moduleId) ||
        !stableTargetKey(target.resourceId) ||
        !stableTargetKey(target.resourceType),
    )
  ) {
    return yield* new ReadHandlerExecutionError({
      code: 'read_handler_execution_failed',
      reason: 'The read result permission targets are invalid',
    });
  }
  if (resultTargets.length === 0) {
    return yield* Effect.void;
  }
  if (permissionTarget.kind === 'tenant') {
    return yield* checkTenantResultPermission(contextAccess, scope, permissionTarget);
  }
  if (permissionTarget.kind === 'owner_permission') {
    return yield* new ReadHandlerExecutionError({
      code: 'read_handler_execution_failed',
      reason: 'Policy-permission reads must not use generic result resource filtering',
    });
  }
  if (scope.legalEntityId === undefined) {
    return yield* new ReadHandlerExecutionError({
      code: 'read_handler_execution_failed',
      reason: 'The read result permission targets are invalid',
    });
  }
  const decisions = yield* contextAccess.resources({
    legalEntityId: scope.legalEntityId,
    principalId: scope.principalId,
    resources: resultTargets,
    tenantId: scope.tenantId,
  });
  const malformed =
    decisions.length !== resultTargets.length ||
    decisions.some(({ key }, index) => {
      const target = resultTargets[index];
      return target === undefined || key !== `${target.moduleId}:${target.resourceType}:${target.resourceId}`;
    });
  if (malformed || decisions.some(({ decision }) => decision === 'unavailable')) {
    return yield* new ReadPermissionUnavailable({
      code: 'read_permission_unavailable',
      reason: 'Read result authorization is temporarily unavailable',
    });
  }
  if (decisions.some(({ decision }) => decision === 'denied')) {
    return yield* new ReadPermissionDenied({
      code: 'read_permission_denied',
      reason: 'The read result contains a forbidden resource',
    });
  }
  return yield* Effect.void;
});

/**
 * The record target of a record-scoped read, resolved from the declaration's own resolver (O9, O27).
 * A malformed target is a Core authoring defect, so it is a retryable unavailability, never an allow.
 */
const ReadAccessRecordTargetSchema = Schema.Struct({ moduleKey: ModuleKeySchema, recordKey: RecordKeySchema });
const decodeReadAccessRecordTarget = Schema.decodeUnknownOption(ReadAccessRecordTargetSchema);

const resolveReadAccessTarget = <Input>(
  input: Input,
  scope: OperationalScope,
  resolver: ((input: Input, scope: OperationalScope) => AccessTarget) | undefined,
): Effect.Effect<Option.Option<AccessRecordTarget>, ReadPermissionUnavailable> => {
  if (resolver === undefined) {
    return Effect.succeed(Option.none<AccessRecordTarget>());
  }
  return Effect.try({
    catch: (cause) =>
      preserveFailureCause(
        new ReadPermissionUnavailable({
          code: 'read_permission_unavailable',
          reason: 'The declared read access target could not be resolved safely',
        }),
        cause,
      ),
    try: () => resolver(input, scope),
  }).pipe(
    Effect.flatMap((declared) => {
      const decoded = decodeReadAccessRecordTarget(declared);
      return Option.isNone(decoded)
        ? Effect.fail(
            new ReadPermissionUnavailable({
              code: 'read_permission_unavailable',
              reason: 'The declared read access target is invalid',
            }),
          )
        : Effect.succeed(Option.some(decoded.value));
    }),
  );
};

/** The evidence/policy metadata of a v2 record target; a scope-wide read names no record (Q2). */
const accessTargetMetadata = (
  declaration: AccessDeclaration | undefined,
  target: Option.Option<AccessRecordTarget>,
): Readonly<Record<string, string>> =>
  Option.isNone(target)
    ? {}
    : {
        targetModuleKey: target.value.moduleKey,
        targetResourceId: target.value.recordKey,
        targetResourceType: declaration?.key ?? target.value.moduleKey,
      };

/** Reads that answer one row per query: their rows are filtered by the gate's list predicate (O25). */
const ROW_SCOPED_READ_ACCESS_KINDS: ReadonlySet<string> = new Set(['list', 'report', 'search']);

/**
 * The owner-local facts of a governed read (O70): a flat string map naming the owner records the
 * owner's own business rule is about. They are resolved from the decoded input before the decision,
 * handed to the owner overlay only, and never reach the decision engine. An empty map is no facts,
 * and a defect or a non-string fact is a retryable 503, never an allow.
 */
const OwnerAccessFactsSchema = Schema.Record(Schema.String, Schema.String);
const decodeOwnerAccessFacts = Schema.decodeUnknownOption(OwnerAccessFactsSchema);

const resolveReadOwnerFacts = <Input>(
  input: Input,
  scope: OperationalScope,
  resolver: ((input: Input, scope: OperationalScope) => OwnerAccessFacts) | undefined,
): Effect.Effect<Option.Option<OwnerAccessFacts>, ReadPermissionUnavailable> => {
  if (resolver === undefined) {
    return Effect.succeed(Option.none<OwnerAccessFacts>());
  }
  return Effect.try({
    catch: (cause) =>
      preserveFailureCause(
        new ReadPermissionUnavailable({
          code: 'read_permission_unavailable',
          reason: 'The owner-local facts of this read could not be resolved safely',
        }),
        cause,
      ),
    try: () => resolver(input, scope),
  }).pipe(
    Effect.flatMap((declared) => {
      const decoded = decodeOwnerAccessFacts(declared);
      return Option.isNone(decoded)
        ? Effect.fail(
            new ReadPermissionUnavailable({
              code: 'read_permission_unavailable',
              reason: 'The owner-local facts of this read are invalid',
            }),
          )
        : Effect.succeed(Option.some(decoded.value));
    }),
  );
};

const NO_OWNER_AUTHORIZATION_TARGETS: readonly OwnerAuthorizationTarget[] = Object.freeze([]);
const NO_PERMISSION_DECISIONS: readonly PermissionDecision[] = Object.freeze([]);
const NO_ACCESS_FIELD_GROUPS: readonly AccessFieldGroup[] = Object.freeze([]);
/** No declared result path is projected out; one shared empty list, never a fresh mutable array. */
const NO_FIELD_PATHS: readonly (readonly string[])[] = Object.freeze([]);

/**
 * What the access gate answered for one read (CUTOVER-PLAN §3.1): the decision, the row predicate a
 * list hands to its owner (O25) and the declared result paths this caller may not see (O17).
 */
interface ReadGateAuthorization {
  /** The `now` an allowed decision was taken at; its access questions are asked at the same instant. */
  readonly decidedAt?: Date;
  readonly decision: PermissionDecision;
  /** The declared result paths this caller may not see; empty when every field group is granted. */
  readonly deniedFieldPaths: readonly (readonly string[])[];
  /** Present exactly for a row-scoped read; the owner applies it inside its own query (D16, O25). */
  readonly listAccess?: ListAccessPredicate;
  readonly mainAccessDecision?: AccessDecision;
}

/** What the admission of a `{ run }` read established, handed to the run-form executor once admission ended. */
interface AdmittedRunForm {
  readonly accessAnswers: AccessAnswers<AccessQuestions> | undefined;
  readonly admittedCompositionRevision: string | undefined;
  readonly executionRevision: string;
  readonly gateAuthorization: ReadGateAuthorization;
  readonly ownerDecidedAtAdmission: OwnerAuthorizationDecision | undefined;
  readonly ownerQuestion: Omit<OwnerAuthorizationInput, 'operationAt'>;
  readonly permissionTargetMetadata: ActionPolicyTarget;
  readonly scope: OperationalScope;
}

/**
 * The reads a storefront search read assertion admits (owner decision of 11 December 2026): a read the storefront
 * edge calls for an anonymous visitor of its Storefront Client, whose admission depends on nothing but the assertion.
 * Every other read, and every Action, refuses the assertion.
 */
const STOREFRONT_EDGE_APP_ID = 'commerce-storefront-api';
const STOREFRONT_CLIENT_WORKLOAD = 'commerce.storefront-client';
/** How many reused admissions one process keeps before it drops the expired ones. */
const STOREFRONT_SEARCH_READ_ADMISSION_SWEEP_SIZE = 1024;

/** What the admission of a read ends in; only a `{ run }` read's carries what it admitted. */
interface AdmissionOutcome {
  readonly _tag: string;
  readonly admitted?: AdmittedRunForm;
}

/**
 * The admissions of storefront search read assertions in this process: one per assertion and read, used until the
 * assertion expires. The assertion names its Tenant, company and Storefront Client, so an admission never serves
 * another of them. One assertion is admitted once at a time: the reads that arrive with it while it is being
 * admitted wait for that admission and reuse it (and are admitted themselves only when it was not kept). A refused,
 * undecided or failed admission is never kept.
 */
const makeStorefrontSearchReadAdmissions = () => {
  const held = new Map<string, { readonly admitted: AdmittedRunForm; readonly expiresAtMillis: number }>();
  const admitting = new Map<string, Deferred.Deferred<Option.Option<AdmittedRunForm>>>();
  const keep = (key: string, read: VerifiedStorefrontSearchRead, admitted: AdmittedRunForm, nowMillis: number) => {
    if (held.size >= STOREFRONT_SEARCH_READ_ADMISSION_SWEEP_SIZE) {
      for (const [candidate, entry] of held) {
        if (entry.expiresAtMillis <= nowMillis) {
          held.delete(candidate);
        }
      }
    }
    held.set(key, { admitted, expiresAtMillis: Duration.toMillis(Duration.seconds(read.expiresAtEpochSeconds)) });
  };
  const keptAt = (key: string, nowMillis: number): Option.Option<AdmittedRunForm> => {
    const entry = held.get(key);
    return entry === undefined || entry.expiresAtMillis <= nowMillis ? Option.none() : Option.some(entry.admitted);
  };
  /** The allowed admission an outcome carries, the only kind kept. */
  const allowedOf = <Outcome extends AdmissionOutcome>(exit: Exit.Exit<Outcome, unknown>) =>
    Exit.isSuccess(exit) && exit.value.admitted?.ownerDecidedAtAdmission === 'allowed'
      ? Option.some(exit.value.admitted)
      : Option.none<AdmittedRunForm>();
  return {
    key: (read: VerifiedStorefrontSearchRead, readKey: string) => `${read.jti}\u0000${readKey}`,
    /** Admits `key` through `admit`, unless an admission of it is kept or under way in this process. */
    admit: Effect.fnUntraced(function* admitOnce<Outcome extends AdmissionOutcome, Failure, Requirements>(
      key: string,
      read: VerifiedStorefrontSearchRead,
      nowMillis: number,
      admit: Effect.Effect<Outcome, Failure, Requirements>,
    ) {
      const kept = keptAt(key, nowMillis);
      const pending = admitting.get(key);
      const reused = Option.isSome(kept) || pending === undefined ? kept : yield* Deferred.await(pending);
      if (Option.isSome(reused)) {
        return { _tag: 'Held' as const, admitted: reused.value };
      }
      const answered = Deferred.makeUnsafe<Option.Option<AdmittedRunForm>>();
      admitting.set(key, answered);
      return yield* admit.pipe(
        Effect.onExit((exit) => {
          const allowed = allowedOf(exit);
          admitting.delete(key);
          if (Option.isSome(allowed)) {
            keep(key, read, allowed.value, nowMillis);
          }
          return Deferred.succeed(answered, allowed);
        }),
      );
    }),
  };
};

/** A composition without the gate, and an unavailable gate, answer the same retryable 503 (O62). */
const UNAVAILABLE_GATE_AUTHORIZATION: ReadGateAuthorization = Object.freeze({
  decision: 'unavailable',
  deniedFieldPaths: NO_FIELD_PATHS,
});

/** A read still on a legacy kind is not decided here, so it receives no predicate and no projection. */
const LEGACY_GATE_AUTHORIZATION: ReadGateAuthorization = Object.freeze({
  decision: 'allowed',
  deniedFieldPaths: NO_FIELD_PATHS,
});

/**
 * The parent read of one declared field group (D14, O58, O74). A record-scoped read names the one
 * record it returns; a scope-wide read names none, because its own capability is the parent read,
 * decided scope-wide in this same scope.
 */
const parentReadOf = (
  readTarget: Option.Option<AccessRecordTarget>,
  parent: AccessDeclaration,
): ParentReadRequirement | undefined => {
  const capability = capabilityPolicyOf(parent);
  if (Option.isSome(readTarget)) {
    return { capability, target: readTarget.value };
  }
  return parent.selectors.length === 0 ? { capability } : undefined;
};

/** The legacy targets and metadata of a read still on a legacy kind; removed with those kinds (C03b). */
interface LegacyReadAuthorization {
  readonly conditionalAdditionalTargets: readonly AtomicResolvedReadPermissionTarget[];
  readonly ownerAuthorizationTargets: readonly OwnerAuthorizationTarget[];
  readonly permissionTarget: ResolvedReadPermissionTarget;
  readonly permissionTargetMetadata: ActionPolicyTarget;
  readonly resourcePermissionTarget: Option.Option<ReadResourcePermissionTarget>;
}

const unavailableReadComposition = (cause?: unknown) =>
  preserveFailureCause(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The receiving owner release is not approved by the active Application Composition',
    }),
    cause,
  );

/**
 * The access gate of one registered Shell system read, bound to the read's transaction, its trusted
 * scope and its opener's trusted `operationAt`. Every question is asked in that scope and at that one
 * instant, whatever scope or `now` the caller put on it, and the joined intent reads it triggers
 * (memberships, assignments, delegations, connections) are evaluated at the same instant. The instant
 * is captured as epoch milliseconds, so each question and each `now` read gets its own fresh `Date`:
 * a caller that mutates one cannot move another. A gate without batch support binds no Shell access.
 */
export const bindShellSystemReadAccess = (
  gate: BoundAccessGate,
  transaction: CoreTransaction,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
): ShellSystemReadAccess | undefined => {
  const { decideMany, listMany } = gate;
  if (decideMany === undefined || listMany === undefined) {
    return undefined;
  }
  const trustedMillis = DateTime.toEpochMillis(operationAt);
  const trustedInstant = DateTime.makeUnsafe(trustedMillis);
  const trustedNow = () => DateTime.toDateUtc(trustedInstant);
  const bound = <Question extends { readonly now: Date; readonly scope: OperationalScope }>(question: Question) => ({
    ...question,
    now: trustedNow(),
    scope,
  });
  return Object.freeze({
    decide: (question: GateInput) => gate.decide(bound(question), transaction, trustedInstant),
    decideMany: (questions: readonly GateInput[]) => decideMany(questions.map(bound), transaction, trustedInstant),
    list: (question: ListGateInput) => gate.list(bound(question), transaction, trustedInstant),
    listMany: (questions: readonly ListManyInput[]) => listMany(questions.map(bound), transaction, trustedInstant),
    get now() {
      return trustedNow();
    },
  });
};

/**
 * The access gate of one registered Shell system read written `{ run }`, bound to one owner transaction
 * of its execution (decision 14): `bindShellSystemReadAccess` over that transaction, its scope and its
 * opener's trusted `operationAt`, and every question asked once that transaction's body ended dies
 * `transaction_ended`, so the gate never outlives the transaction it reads through.
 */
export const bindRunFormShellSystemReadAccess = (
  gate: BoundAccessGate,
  opening: OwnerTransactionOpening,
  scope: OperationalScope,
): ShellSystemReadAccess | undefined => {
  const access = bindShellSystemReadAccess(gate, opening.transaction, scope, opening.operationAt);
  return access === undefined
    ? undefined
    : Object.freeze({
        decide: (question: GateInput) => opening.whileOpen(access.decide(question)),
        decideMany: (questions: readonly GateInput[]) => opening.whileOpen(access.decideMany(questions)),
        list: (question: ListGateInput) => opening.whileOpen(access.list(question)),
        listMany: (questions: readonly ListManyInput[]) => opening.whileOpen(access.listMany(questions)),
        get now() {
          return access.now;
        },
      });
};

/**
 * Opens the body transaction of a classic read through the governed opener. A read with an inbound
 * revision was entered at its inbound admission (`enterGovernedTransaction`: fence and post-lock
 * authority), so its body completes that same opening with the single-use `entry`: the scope install
 * through the role the fence reported and the read-back with the trusted post-wait time, two
 * statements and no second role, isolation or fence statement. A native read with an admitted revision
 * takes the fence itself (four statements); a read without one opens unfenced (three statements).
 * Either way the owner rule is decided at the returned post-wait `operationAt`.
 */
const openReadTransaction = (
  transaction: CoreTransaction,
  scope: OperationalScope,
  entry: GovernedTransactionEntry | undefined,
  admittedRevision: string | undefined,
) =>
  entry === undefined
    ? openGovernedTransaction(
        transaction,
        scope,
        admittedRevision === undefined ? undefined : { expectedRevision: admittedRevision, kind: 'read' },
      ).pipe(
        Effect.mapError((failure) =>
          Schema.is(ApplicationCompositionAuthorityError)(failure) ? unavailableReadComposition(failure) : failure,
        ),
      )
    : entry.open(scope);

const isModuleRoute = Schema.is(ModuleOperationRouteSchema);

/** No access question was declared: the `{ run }` context still carries an (empty) answer record. */
const NO_ACCESS_ANSWERS: AccessAnswers<AccessQuestions> = Object.freeze({});

/**
 * The verified provenance of the request principal a read executes for (`RequestExecutionSchema`):
 * a recovery, then a verified workload, then a Core system principal, otherwise a person.
 */
const requestExecutionOf = (principal: TrustedPrincipalContext): RequestExecution => {
  if (readVerifiedGatewayRecovery(principal) !== undefined) {
    return RequestExecutionSchema.make({ via: 'recovery' });
  }
  if (readVerifiedGatewayWorkload(principal) !== undefined) {
    return RequestExecutionSchema.make({ via: 'workload' });
  }
  return RequestExecutionSchema.make({ via: principal.authMethod === 'system' ? 'system' : 'person' });
};

/**
 * A vertical host whose reads declare a call to another vertical needs the governed HTTP route to it.
 * Without one, every such call could only answer unavailable, so the host refuses to start instead.
 */
export const requireHostedModuleCallRoute = (
  hosted: VerticalRuntimeRegistration | undefined,
  route: Option.Option<CallRoute>,
): Effect.Effect<void> => {
  if (hosted === undefined || Option.isSome(route)) {
    return Effect.void;
  }
  const callingReads = getVerticalRuntimeReads(hosted).filter((read) =>
    Object.values(getReadCalls(read)).some((declared) => isModuleRoute(declared.operation.route)),
  );
  return callingReads.length === 0
    ? Effect.void
    : Effect.die(
        new ExecutionRuleViolation({
          detail: `Module ${hosted.moduleId} hosts reads that call other modules (${callingReads
            .map((read) => read.descriptor.readKey)
            .join(', ')}) and provides no ModuleCallRoute`,
          rule: 'module_call_without_route',
        }),
      );
};

const coreReadInput = (request: Parameters<CoreRunRead>[0]) =>
  withOptional(
    {
      input: request.input,
      principal: request.principal,
      registration: governedReadRegistration(request.registration),
      transport: request.transport,
    },
    'audience',
    request.audience,
  );

export interface ReadRequest<Registration> {
  /** Trusted receiving deployment audience for per-operation admission. */
  readonly audience?: string;
  readonly input: unknown;
  readonly principal: unknown;
  readonly registration: Registration;
  readonly transport: unknown;
}

// The trace and admission must refer to one registration, even when supplied through a getter.
const observedRead =
  <Registration extends object, A, E extends { readonly _tag: string }, R>(
    runReadBoundary: (input: ReadRequest<Registration>) => Effect.Effect<A, E, R>,
  ) =>
  (request: ReadRequest<Registration>): Effect.Effect<A, E | ReadHandlerUnavailable, R> =>
    Effect.suspend(() => {
      const { registration } = request;
      const descriptor = isReadRegistration(registration) ? registration.descriptor : undefined;
      return observeOperation<A, E | ReadHandlerUnavailable, R>(
        {
          isCoreFailure: isReadCoreError,
          key: descriptor?.readKey ?? 'unregistered',
          kind: 'read',
          module: descriptor?.owningModuleKey ?? 'unregistered',
        },
        () =>
          descriptor === undefined
            ? Effect.fail(
                new ReadHandlerUnavailable({
                  code: 'read_handler_unavailable',
                  reason: 'The Read registration is unavailable',
                }),
              )
            : runReadBoundary(
                withOptional(
                  {
                    input: request.input,
                    principal: request.principal,
                    registration,
                    transport: request.transport,
                  },
                  'audience',
                  request.audience,
                ),
              ),
      );
    });

const readRuntimeFromDependencies = <
  DatabaseValue extends (typeof CoreDatabase)['Service'],
  GatewayValue extends ModuleEntrypointGatewayService,
  ScopeValue extends OperationalScopeResolverService,
  AccessValue extends (typeof ContextAccess)['Service'],
>(
  database: DatabaseValue,
  gateway: GatewayValue,
  scopeResolver: ScopeValue,
  contextAccess: AccessValue,
  // oxlint-disable-next-line effect-native/no-dependency-parameters -- Runtime construction keeps the optional owner seam injectable for Core unit and integration harnesses.
  options: ReadRuntimeOptions = {},
) => {
  const { sessionSubjectVerifier } = options;
  const shellSystemReads = captureShellSystemReadRegistrations(options.shellSystemReads);
  const withReadExecution: typeof withModuleOperationExecution = (input, effect) =>
    isBoundShellSystemRead(input.registration, shellSystemReads)
      ? withoutModuleOperationExecution(effect)
      : withModuleOperationExecution(input, effect);
  const operationAuthority = options.expectedDeployment === undefined ? undefined : options.applicationComposition;
  const stage = (value: ReadRuntimeStage): void => options.onStage?.(value);
  const ownerAuthorizationOverlay = options.ownerAuthorizationOverlay ?? failClosedOwnerAuthorizationOverlay;
  const { accessDecision } = options;
  const storefrontSearchReadAdmissions = makeStorefrontSearchReadAdmissions();

  /**
   * The execution kernel a `{ run }` read executes on, built over this runtime's own dependencies: each
   * engine layer is built with exactly the services it requires, and the read gets their context.
   */
  const buildKernel = Effect.fn('ReadRuntime.buildKernel')(function* buildReadKernel(
    read: (input: ReturnType<typeof coreReadInput>) => ReturnType<CoreRunRead>,
  ) {
    const owned = Context.make(CoreDatabase, database).pipe(
      Context.add(
        CoreCallRoute,
        coreCallRouteFor((request) => read(coreReadInput(request))),
      ),
      Context.add(OwnerAuthorizationOverlay, ownerAuthorizationOverlay),
    );
    const routed =
      options.moduleCallRoute === undefined ? owned : Context.add(owned, ModuleCallRoute, options.moduleCallRoute);
    const engines = yield* Layer.build(
      Layer.mergeAll(KernelTransactionsLive, CallRequirementsLive, ReadRunEvidenceLive),
    ).pipe(Effect.provideContext(routed));
    const calls = yield* Layer.build(KernelCallsLive).pipe(Effect.provideContext(Context.merge(routed, engines)));
    const sessions = yield* Layer.build(KernelSessionsLive).pipe(Effect.provideContext(Context.merge(engines, calls)));
    return routed.pipe(Context.merge(engines), Context.merge(sessions));
  });

  const runReadBoundary = Effect.fnUntraced(function* runReadEffect<
    InputSchema extends Schema.ConstraintDecoder<unknown>,
    ResultSchema extends Schema.ConstraintDecoder<unknown>,
    Owner extends string,
    Services,
    HandlerError,
    Requirements,
    DomainErrorSchema extends Schema.ConstraintDecoder<{
      readonly _tag: string;
    }>,
  >(
    input: ReadRequest<
      ReadRegistration<InputSchema, ResultSchema, Owner, Services, HandlerError, Requirements, DomainErrorSchema>
    >,
  ): Effect.fn.Return<ResultSchema['Type'], ReadCoreError | DomainErrorSchema['Type'], Requirements> {
    const decodedInput = yield* Schema.decodeUnknownEffect(input.registration.descriptor.inputSchema, {
      onExcessProperty: 'error',
    })(input.input).pipe(
      Effect.mapError((parseIssue) =>
        preserveFailureCause(
          new ReadInputValidationError({
            code: 'read_input_invalid',
            reason: 'The read input does not match its declared schema',
          }),
          parseIssue,
        ),
      ),
    );
    const queryHash = yield* computeReadQueryHash(
      input.registration.descriptor.evidencePolicy.captureMode,
      decodedInput,
    );
    // oxlint-disable-next-line effect-native/no-sequential-independent-yields -- Preserve deterministic validation failure ordering: query normalization must fail before trusted-principal decoding.
    const principal = yield* decodeTrustedPrincipalContext(input.principal).pipe(
      Effect.filterOrFail(
        (context) => !isTrustedSupportRecoveryPrincipalContext(context),
        () =>
          new ReadInputValidationError({
            code: 'read_input_invalid',
            reason: 'Support recovery context is not valid for Reads',
          }),
      ),
      Effect.mapError((principalFailure) =>
        preserveFailureCause(
          new ReadInputValidationError({
            code: 'read_input_invalid',
            reason: 'The trusted read identity is invalid',
          }),
          principalFailure,
        ),
      ),
    );
    yield* requireOrganizationProcessingReadInput({
      decodedInput,
      entrypointKey: input.registration.descriptor.entrypoint.entrypointKey,
      principal,
      requestPurpose: input.registration.descriptor.accessWorkload?.requestPurpose,
      schemaVersion: input.registration.descriptor.schemaVersion,
    });
    const organizationRead = readVerifiedGatewayOrganizationGovernanceRead(principal);
    if (organizationRead !== undefined) {
      const expected = organizationRead.target;
      const hash = yield* computeRequiredReadQueryHash(decodedInput);
      if (
        expected.entrypointKey !== input.registration.descriptor.entrypoint.entrypointKey ||
        expected.schemaVersion !== input.registration.descriptor.schemaVersion ||
        hash !== organizationRead.requestHash
      ) {
        return yield* new ReadInputValidationError({
          code: 'read_input_invalid',
          reason: 'Organization governance authority does not match the exact Read request',
        });
      }
    }
    const privacyDispatch = readVerifiedGatewayPrivacyDispatch(principal);
    if (privacyDispatch !== undefined) {
      const expected = privacyDispatch.target;
      const hash = yield* computeRequiredReadQueryHash(decodedInput);
      if (
        expected.access !== 'read' ||
        expected.entrypointKey !== input.registration.descriptor.entrypoint.entrypointKey ||
        expected.schemaVersion !== input.registration.descriptor.schemaVersion ||
        hash !== privacyDispatch.requestHash
      ) {
        return yield* new ReadInputValidationError({
          code: 'read_input_invalid',
          reason: 'Privacy dispatch authority does not match the exact Read request',
        });
      }
    }
    const recovery = readVerifiedGatewayRecovery(principal);
    if (recovery !== undefined) {
      const recoveryRequestHash = yield* computeRequiredReadQueryHash(decodedInput);
      if (recoveryRequestHash !== recovery.requestHash) {
        return yield* new ReadInputValidationError({
          code: 'read_input_invalid',
          reason: 'Receipt recovery authority does not match the exact Read request',
        });
      }
    }
    const compositionRevision = readVerifiedGatewayCompositionRevision(principal);
    const transport = yield* Schema.decodeUnknownEffect(ReadTransportSchema)(input.transport).pipe(
      Effect.mapError((parseIssue) =>
        preserveFailureCause(
          new ReadInputValidationError({
            code: 'read_input_invalid',
            reason: 'The read transport metadata is invalid',
          }),
          parseIssue,
        ),
      ),
    );
    stage('input_decoded');
    const { descriptor } = input.registration;
    const storefrontSearchRead = readVerifiedStorefrontSearchRead(principal);
    /** A storefront search read admits only a read the storefront edge makes for its Storefront Client. */
    const refusesStorefrontSearchRead = (): boolean =>
      storefrontSearchRead !== undefined &&
      (descriptor.entrypoint.access !== 'read' ||
        descriptor.accessActor?.callers.includes(STOREFRONT_EDGE_APP_ID) !== true ||
        descriptor.accessActor.subjectWorkloads?.includes(STOREFRONT_CLIENT_WORKLOAD) !== true);
    if (refusesStorefrontSearchRead()) {
      return yield* new ReadPermissionDenied({
        code: 'read_permission_denied',
        reason: 'A storefront search read admits only a read the storefront edge makes for its client',
      });
    }
    const usesAccessGate = descriptor.entrypoint.authorization.kind === 'protected';
    /**
     * The registered, decoded carriers of this read: definition time already decoded, validated and
     * froze them, so no request decodes them again (O5, O58, O59, O72). A protected read without any
     * carrier is answered by the gate's own `deny.declaration_missing`, never by an implicit allow
     * (O62).
     */
    // An absent carrier stays absent, so the gate sees exactly what the descriptor declares (O59, D5).
    const accessCarrier: GateInput['carrier'] = withOptional(
      withOptional(
        withOptional(
          { entrypoint: descriptor.entrypoint, schemaVersion: descriptor.schemaVersion },
          'accessDeclaration',
          descriptor.accessDeclaration,
        ),
        'accessWorkload',
        descriptor.accessWorkload,
      ),
      'accessActor',
      descriptor.accessActor,
    );
    /**
     * A field group is always decided on rights (D6, O17). An `identity` read admits its relayed subject
     * before any grant is read, so its groups keep the read's callers but decide the subject's own grants
     * for the field capability. A workload subject holds no field grant, so the groups name no workload
     * subject and its governed fields are projected out, whichever mode admitted it to the read.
     */
    const fieldGroupActor =
      descriptor.accessActor === undefined
        ? undefined
        : Object.freeze({
            callers: descriptor.accessActor.callers,
            reason: descriptor.accessActor.reason,
            subject: 'rights' as const,
          });

    /** The legacy resolution of a read still on a legacy kind; removed with those kinds (C03b). */
    const prepareLegacyReadAuthorization = Effect.fn('ReadRuntime.prepareLegacyReadAuthorization')(
      function* prepareLegacyReadAuthorizationEffect(
        legacyInput: InputSchema['Type'],
        scope: OperationalScope,
      ): Effect.fn.Return<LegacyReadAuthorization, ReadCoreError> {
        const { conditionalAdditionalTargets, permissionTarget } = yield* resolveReadPermissionTarget(
          input.registration,
          legacyInput,
          scope,
        );
        // oxlint-disable-next-line effect-native/no-sequential-independent-yields -- Preserve primary-before-resource resolver execution because owner callbacks may throw or observe mutable state.
        const resourcePermissionTarget = yield* resolveReadResourcePermissionTarget(
          legacyInput,
          scope,
          getReadResourcePermissionTargetResolver(input.registration),
        );
        const ownerAuthorizationTargets: readonly OwnerAuthorizationTarget[] = Object.freeze([
          ...(permissionTarget.kind === 'any_of' ? permissionTarget.targets : [permissionTarget]).map((target) =>
            toOwnerAuthorizationTarget(target, scope),
          ),
          ...conditionalAdditionalTargets.map((target) => toOwnerAuthorizationTarget(target, scope)),
          ...(Option.isNone(resourcePermissionTarget)
            ? []
            : [
                {
                  kind: 'resource' as const,
                  permission: 'read' as const,
                  resource: resourcePermissionTarget.value.resource,
                },
              ]),
        ]);
        return Object.freeze({
          conditionalAdditionalTargets,
          ownerAuthorizationTargets,
          permissionTarget,
          permissionTargetMetadata: targetMetadata(permissionTarget, scope),
          resourcePermissionTarget,
        });
      },
    );

    /**
     * The declared result paths this caller may not read (O17). Field access rides the parent read it
     * belongs to (D14, O58, O74): a record-scoped read decides each group with the record it returns
     * and that record's own parent read; a scope-wide read has no record, so its groups ride the
     * read's own capability decided scope-wide in this same scope; and a row-scoped read applies that
     * same scope-wide shape with its row filter bounding the rows they apply to (O25).
     */
    const decideReadFieldPaths = Effect.fn('ReadRuntime.decideReadFieldPaths')(function* decideReadFieldPathsEffect(
      decidedAt: Date,
      readScope: OperationalScope,
      readTarget: Option.Option<AccessRecordTarget>,
      ownedTransaction: CoreTransaction | undefined,
    ): Effect.fn.Return<readonly (readonly string[])[], ReadPermissionUnavailable> {
      const declaredGroups = descriptor.accessFieldGroups ?? NO_ACCESS_FIELD_GROUPS;
      const parent = descriptor.accessDeclaration;
      if (accessDecision === undefined || parent === undefined) {
        if (declaredGroups.length === 0) {
          return NO_FIELD_PATHS;
        }
        // Definition time refuses a field group without its parent declaration (O58); a registration
        // that lost one is a Core defect, so the read answers a retryable 503, never a projection.
        return yield* new ReadPermissionUnavailable({
          code: 'read_permission_unavailable',
          reason: 'The declared read field groups could not be decided',
        });
      }
      // The published release also governs what it named before this deploy (T1-2): a path the code
      // dropped or moved, or a whole group it deleted, stays projected out until a release without it is published.
      const governed =
        options.releasedFieldPaths === undefined
          ? declaredGroups
          : yield* options.releasedFieldPaths.governed(parent.key, declaredGroups, ownedTransaction).pipe(
              Effect.mapError((cause) =>
                preserveFailureCause(
                  new ReadPermissionUnavailable({
                    code: 'read_permission_unavailable',
                    reason: 'The published read field groups could not be read',
                  }),
                  cause,
                ),
              ),
            );
      const groups = individualFieldPaths(governed);
      if (groups.length === 0) {
        return NO_FIELD_PATHS;
      }
      const rowScoped = ROW_SCOPED_READ_ACCESS_KINDS.has(descriptor.accessKind);
      const parentRead = parentReadOf(readTarget, parent);
      const answers = yield* Effect.forEach(
        groups,
        (group) => {
          if (isPendingFieldGroup(group)) {
            return Effect.succeed(pendingFieldDecision);
          }
          // A group rides its read's caller contract: a relayed or workload caller the read admits is
          // decided on the group, not refused for a carrier that names no actor (D6).
          const carrier = withOptional({ ...accessCarrier, accessDeclaration: group }, 'accessActor', fieldGroupActor);
          return rowScoped
            ? accessDecision
                .list(
                  { carrier, legalEntityScope: descriptor.legalEntityScope, now: decidedAt, scope: readScope },
                  ownedTransaction,
                )
                .pipe(Effect.map((listing) => listing.decision))
            : accessDecision.decide(
                withOptionalProperty(
                  withOptionalProperty(
                    {
                      carrier,
                      legalEntityScope: descriptor.legalEntityScope,
                      now: decidedAt,
                      scope: readScope,
                    },
                    parentRead !== undefined,
                    'parentRead',
                    parentRead,
                    {},
                  ),
                  Option.isSome(readTarget),
                  'target',
                  Option.getOrUndefined(readTarget),
                  {},
                ),
                ownedTransaction,
              );
        },
        { concurrency: 1 },
      );
      const unavailable = answers.some((answer) => answer.outcome === 'UNAVAILABLE');
      if (unavailable) {
        // An unreadable field decision is retryable, never a silent projection (O48b).
        return yield* new ReadPermissionUnavailable({
          code: 'read_permission_unavailable',
          reason: 'Read field authorization is temporarily unavailable',
        });
      }
      return groups.flatMap((group, index) =>
        answers[index]?.outcome === 'ALLOWED' ? [] : group.fields.map((field) => field.split('.')),
      );
    });

    /**
     * The one v2 authorization question this read asks (CUTOVER-PLAN §3.1): a single-record read is
     * decided with its record target, a list, report or search read is decided as a list whose
     * predicate the owner applies inside its own query (O25), and the field groups this caller lacks
     * are projected out of the result (D14, O58, O17).
     */
    const authorizeThroughGate = Effect.fn('ReadRuntime.authorizeThroughGate')(function* authorizeThroughGateEffect(
      readScope: OperationalScope,
      readTarget: Option.Option<AccessRecordTarget>,
      // A governed read decides inside the transaction it already holds (O75): a decision that opened
      // its own REPEATABLE READ transaction there would nest into it after the composition lock ran.
      ownedTransaction: CoreTransaction | undefined,
    ): Effect.fn.Return<ReadGateAuthorization, ReadPermissionUnavailable> {
      if (accessDecision === undefined) {
        return UNAVAILABLE_GATE_AUTHORIZATION;
      }
      const now = yield* DateTime.nowAsDate;
      const question = withOptionalProperty(
        {
          carrier: accessCarrier,
          legalEntityScope: descriptor.legalEntityScope,
          now,
          scope: readScope,
        },
        Option.isSome(readTarget),
        'target',
        Option.getOrUndefined(readTarget),
        {},
      );
      const rowScoped = ROW_SCOPED_READ_ACCESS_KINDS.has(descriptor.accessKind);
      const listing: ListAccessResolution | undefined = rowScoped
        ? yield* accessDecision.list(question, ownedTransaction)
        : undefined;
      const decision: AccessDecision =
        listing === undefined ? yield* accessDecision.decide(question, ownedTransaction) : listing.decision;
      // A read is never proposable, so only an ALLOWED decision may read (O45).
      if (decision.outcome !== 'ALLOWED') {
        return decision.outcome === 'UNAVAILABLE'
          ? UNAVAILABLE_GATE_AUTHORIZATION
          : { decision: 'denied', deniedFieldPaths: NO_FIELD_PATHS };
      }
      const listAccess = listing?.predicate;
      if (rowScoped && listAccess === undefined) {
        // A list answer without a predicate describes no matching row, so it never widens into an
        // unfiltered read of the scope (B1, D16, O25).
        return { decision: 'denied', deniedFieldPaths: NO_FIELD_PATHS };
      }
      const deniedFieldPaths = yield* decideReadFieldPaths(now, readScope, readTarget, ownedTransaction);
      return withOptionalProperty(
        { decidedAt: now, decision: 'allowed' as const, deniedFieldPaths, mainAccessDecision: decision },
        listAccess !== undefined,
        'listAccess',
        listAccess,
        {},
      );
    });

    /** Transitional: the legacy checks of a read still on a legacy kind; removed with those kinds (C03b). */
    const checkLegacyReadAuthorization = Effect.fn('ReadRuntime.checkLegacyReadAuthorization')(
      function* checkLegacyReadAuthorizationEffect(legacy: LegacyReadAuthorization, readScope: OperationalScope) {
        const permissionDecision = yield* checkPermissionTarget(
          contextAccess,
          readScope,
          legacy.permissionTarget,
          input.registration.descriptor.legalEntityScope === 'forbidden',
        );
        const resourcePermissionDecision: PermissionDecision = Option.isSome(legacy.resourcePermissionTarget)
          ? yield* checkAtomicPermissionTarget(
              contextAccess,
              readScope,
              { kind: 'resource', resource: legacy.resourcePermissionTarget.value.resource },
              false,
            )
          : 'allowed';
        const conditionalAdditionalDecisions = yield* Effect.forEach(
          legacy.conditionalAdditionalTargets,
          (target) => checkAtomicPermissionTarget(contextAccess, readScope, target, false),
          { concurrency: 3 },
        );
        const entrypointPermissionDecision = yield* checkEntrypointContextPermission(
          contextAccess,
          readScope,
          input.registration.descriptor,
          canonicalPermissionTarget(legacy.permissionTarget),
          permissionDecision,
        );
        return [
          permissionDecision,
          resourcePermissionDecision,
          ...conditionalAdditionalDecisions,
          entrypointPermissionDecision,
        ];
      },
    );

    /** The receiving owner release must be the one the active Application Composition admits. */
    const admitReadComposition = Effect.fn('ReadRuntime.admitReadComposition')(function* admitReadCompositionEffect(
      earlyCompositionRevision: string | undefined,
    ) {
      const admission =
        options.applicationComposition !== undefined && options.expectedDeployment !== undefined
          ? yield* loadModuleOperationAdmission(
              options.applicationComposition,
              options.expectedDeployment,
              input.registration,
              principal,
              options.ownerRegistration,
              shellSystemReads,
            ).pipe(Effect.mapError(unavailableReadComposition))
          : undefined;
      const admittedCompositionRevision = admission?.revision ?? compositionRevision;
      if (earlyCompositionRevision !== undefined && earlyCompositionRevision !== admittedCompositionRevision) {
        return yield* unavailableReadComposition();
      }
      if (admission?.catalog !== undefined) {
        yield* validateBoundOperationOwner(input.registration, admission.catalog, options.ownerRegistration).pipe(
          Effect.mapError(unavailableReadComposition),
        );
      }
      return admittedCompositionRevision;
    });

    /**
     * Core's answers to the descriptor's extra access questions, asked only after the read's own decision
     * was ALLOWED: at the same instant, in the same scope, through the transaction the own decision used
     * (the governed owned transaction, O75), so no second pooled connection opens. None declared: none.
     */
    const answerReadAccessQuestions = Effect.fn('ReadRuntime.answerReadAccessQuestions')(
      function* answerReadAccessQuestionsEffect(
        gateAuthorization: ReadGateAuthorization,
        readScope: OperationalScope,
        ownedTransaction: CoreTransaction | undefined,
      ): Effect.fn.Return<AccessAnswers<AccessQuestions> | undefined, ReadPermissionUnavailable> {
        const accessQuestions = getReadAccessQuestions(input.registration);
        if (accessQuestions.length === 0) {
          return undefined;
        }
        const { decidedAt, mainAccessDecision } = gateAuthorization;
        if (decidedAt === undefined || mainAccessDecision === undefined) {
          // Definition time admits questions only on a protected read, which the gate decided allowed.
          return yield* new ReadPermissionUnavailable({
            code: 'read_permission_unavailable',
            reason: 'The access questions of this Read could not be asked',
          });
        }
        return yield* answerAccessQuestions(
          withOptional(
            {
              gate: accessDecision,
              now: decidedAt,
              own: withOptional({ decision: mainAccessDecision }, 'listAccess', gateAuthorization.listAccess),
              questions: accessQuestions,
              scope: readScope,
            },
            'transaction',
            ownedTransaction,
          ),
        );
      },
    );

    /** The owner rule's question, completed with the `operationAt` of each transaction that asks it. */
    const ownerQuestionOf = (
      readScope: OperationalScope,
      ownerAuthorizationTargets: readonly OwnerAuthorizationTarget[],
      accessTarget: Option.Option<AccessRecordTarget>,
      accessOwnerFacts: Option.Option<OwnerAccessFacts>,
    ) =>
      withOptionalProperty(
        withOptionalProperty(
          {
            capabilityKey: descriptor.accessDeclaration?.key ?? descriptor.readKey,
            operation: 'read' as const,
            operationKey: input.registration.descriptor.readKey,
            owningModuleKey: input.registration.descriptor.owningModuleKey,
            scope: readScope,
            targets: ownerAuthorizationTargets,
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
      );

    /**
     * The `{ run }` form, after admission: no transaction is held here. The kernel decides the owner rule
     * before the module's code and fences the admitted revision in every transaction it opens, and the
     * run-form executor writes the read's evidence in its own fenced transaction.
     */
    const executeRunForm = (admitted: AdmittedRunForm) =>
      Effect.scoped(
        buildKernel(observedRead(runReadBoundary)).pipe(
          Effect.flatMap((kernel) =>
            executeRunFormRead(
              input.registration,
              withOptional(
                withOptional(
                  withOptional(
                    withOptional(
                      {
                        access: admitted.accessAnswers ?? NO_ACCESS_ANSWERS,
                        decodedInput,
                        deniedFieldPaths: admitted.gateAuthorization.deniedFieldPaths,
                        facts: {
                          compositionRevision: admitted.admittedCompositionRevision,
                          identity: requestExecutionOf(principal),
                          operationKey: descriptor.readKey,
                          owningModuleKey: descriptor.owningModuleKey,
                        },
                        lease: (effect) =>
                          withReadExecution(
                            {
                              loadCatalog: operationCatalogLoader(operationAuthority, admitted.executionRevision),
                              ownerRegistration: options.ownerRegistration,
                              phase: 'execution',
                              registration: input.registration,
                              revision: admitted.executionRevision,
                              scope: admitted.scope,
                            },
                            effect,
                          ),
                        ownerQuestion: admitted.ownerQuestion,
                        permissionTargetMetadata: admitted.permissionTargetMetadata,
                        queryHash,
                        scope: admitted.scope,
                        usesAccessGate,
                        workloadAdmission: withOptional(
                          { carrier: accessCarrier },
                          'decision',
                          admitted.gateAuthorization.mainAccessDecision,
                        ),
                      },
                      'listAccess',
                      admitted.gateAuthorization.listAccess,
                    ),
                    'audience',
                    input.audience,
                  ),
                  'ownerDecidedAtAdmission',
                  admitted.ownerDecidedAtAdmission,
                ),
                'shellAccess',
                isBoundShellSystemRead(input.registration, shellSystemReads) && accessDecision !== undefined
                  ? (opening: OwnerTransactionOpening, ownerScope: OperationalScope) =>
                      bindRunFormShellSystemReadAccess(accessDecision, opening, ownerScope)
                  : undefined,
              ),
            ).pipe(Effect.provideContext(kernel)),
          ),
        ),
      );

    /** The owner rule of a `{ run }` read, decided in its governed admission transaction (`ownerDecidedAtAdmission`). */
    const decideOwnerAtAdmission = Effect.fn('ReadRuntime.decideOwnerAtAdmission')(function* decideOwnerAtAdmission(
      governedEntry: GovernedTransactionEntry,
      scope: OperationalScope,
      ownerQuestion: ReturnType<typeof ownerQuestionOf>,
      mainAccessDecision: ReadGateAuthorization['mainAccessDecision'],
    ) {
      const opening = yield* governedEntry.open(scope);
      const sealed = bindScopedWorkloadAdmission(
        opening.executor,
        { carrier: accessCarrier, scope },
        mainAccessDecision,
      );
      return yield* ownerAuthorizationOverlay
        .authorize(sealed.transaction, Object.freeze({ ...ownerQuestion, operationAt: opening.operationAt }))
        .pipe(Effect.ensuring(Effect.sync(sealed.close)));
    });

    const executeTrustedRead = Effect.fn('ReadRuntime.executeTrustedRead')(function* executeTrustedReadEffect(
      executor: CoreDbExecutor,
      ownedTransaction?: CoreTransaction,
      governedEntry?: GovernedTransactionEntry,
      joined?: ScopeResolutionTransaction,
    ) {
      const scope = yield* scopeResolver.resolve(
        withOptional(
          withOptionalProperty(
            withOptionalProperty(
              {
                correlationId: transport.correlationId,
                legalEntityScope: input.registration.descriptor.legalEntityScope,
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
          'joined',
          joined,
        ),
      );
      stage('scope_validated');
      // The descriptor decides which authority answers (O62, O68): a v2 carrier is decided by the one
      // access gate, and a descriptor still on a legacy kind keeps the legacy checks until C05 moves it.
      const accessTarget = usesAccessGate
        ? yield* resolveReadAccessTarget(decodedInput, scope, getReadAccessTargetResolver(input.registration))
        : Option.none<AccessRecordTarget>();
      const accessOwnerFacts = usesAccessGate
        ? yield* resolveReadOwnerFacts(decodedInput, scope, getReadOwnerFactsResolver(input.registration))
        : Option.none<OwnerAccessFacts>();
      const legacyAuthorization = usesAccessGate
        ? Option.none<LegacyReadAuthorization>()
        : Option.some(yield* prepareLegacyReadAuthorization(decodedInput, scope));
      const permissionTarget = Option.isSome(legacyAuthorization)
        ? legacyAuthorization.value.permissionTarget
        : undefined;
      const ownerAuthorizationTargets: readonly OwnerAuthorizationTarget[] = Option.isSome(legacyAuthorization)
        ? legacyAuthorization.value.ownerAuthorizationTargets
        : NO_OWNER_AUTHORIZATION_TARGETS;
      const permissionTargetMetadata = Option.isSome(legacyAuthorization)
        ? legacyAuthorization.value.permissionTargetMetadata
        : accessTargetMetadata(descriptor.accessDeclaration, accessTarget);
      const { earlyCompositionRevision, intrinsicDependencies } = yield* prepareOperationIntrinsicState(
        input.registration,
        principal,
        { ...options, shellSystemReads },
      ).pipe(Effect.mapError(unavailableReadComposition));
      const snapshot = yield* gateway.prepareSnapshot(
        scope,
        [input.registration.descriptor.entrypoint],
        intrinsicDependencies,
      );
      yield* gateway.check(snapshot, input.registration.descriptor.entrypoint);
      stage('module_state_checked');

      const gateAuthorization: ReadGateAuthorization = usesAccessGate
        ? yield* authorizeThroughGate(scope, accessTarget, ownedTransaction)
        : LEGACY_GATE_AUTHORIZATION;
      const gatePermissionDecision: PermissionDecision = gateAuthorization.decision;
      const legacyPermissionDecisions: readonly PermissionDecision[] = Option.isSome(legacyAuthorization)
        ? yield* checkLegacyReadAuthorization(legacyAuthorization.value, scope)
        : NO_PERMISSION_DECISIONS;
      const authorizationDecisions: readonly PermissionDecision[] = [
        gatePermissionDecision,
        ...legacyPermissionDecisions,
      ];
      stage('permission_checked');
      if (authorizationDecisions.includes('denied')) {
        yield* persistScopedReadEvidence(
          executor,
          withOptionalProperty(
            {
              accessKind: input.registration.descriptor.accessKind,
              captureMode: input.registration.descriptor.evidencePolicy.captureMode,
              outcome: 'denied',
              outcomeCode: usesAccessGate ? 'access_denied' : 'spicedb_permission_denied',
              outcomeStage: 'authz',
              policyKey: input.registration.descriptor.evidencePolicy.policyKey,
            },
            queryHash !== undefined,
            'queryHash',
            queryHash,
            {
              readKey: input.registration.descriptor.readKey,
              resultCount: 0,
              scope,
              servingModuleKey: input.registration.descriptor.owningModuleKey,
              ...permissionTargetMetadata,
            },
          ),
        );
        return yield* new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'The principal is not permitted to perform this read',
        });
      }
      if (authorizationDecisions.some((decision) => decision !== 'allowed')) {
        return yield* new ReadPermissionUnavailable({
          code: 'read_permission_unavailable',
          reason: 'Read authorization is temporarily unavailable',
        });
      }
      const admittedCompositionRevision = yield* admitReadComposition(earlyCompositionRevision);
      const executionRevision = admittedCompositionRevision ?? '';
      const policies = getReadPolicyImplementations(input.registration);
      const evaluatePolicies = withReadExecution(
        {
          loadCatalog: operationCatalogLoader(operationAuthority, executionRevision),
          ownerRegistration: options.ownerRegistration,
          phase: 'execution',
          registration: input.registration,
          revision: executionRevision,
          scope,
        },
        Effect.forEach(
          input.registration.descriptor.policies.entries(),
          ([index, policyDescriptor]): Effect.Effect<void, ReadCoreError> => {
            const policy = policies[index];
            if (policy === undefined) {
              return Effect.fail(
                new ReadPolicyEvaluationError({
                  code: 'read_policy_evaluation_failed',
                  reason: 'A required read Policy is unavailable',
                }),
              );
            }
            return policy
              .evaluate({
                action: {
                  actionKey: descriptor.readKey,
                  owningModuleKey: descriptor.owningModuleKey,
                  schemaVersion: descriptor.schemaVersion,
                },
                payload: decodedInput,
                principal: scope,
                target: permissionTargetMetadata,
                transport: withOptionalProperty(
                  { correlationId: transport.correlationId },
                  transport.traceId !== undefined,
                  'traceId',
                  transport.traceId,
                  {},
                ),
              })
              .pipe(
                Effect.catchTag('PolicyDenied', (failure) =>
                  persistScopedReadEvidence(
                    executor,
                    withOptionalProperty(
                      {
                        accessKind: descriptor.accessKind,
                        captureMode: descriptor.evidencePolicy.captureMode,
                        outcome: 'denied',
                        outcomeCode: failure.reasonCode,
                        outcomeStage: 'policy',
                        policyKey: descriptor.evidencePolicy.policyKey,
                      },
                      queryHash !== undefined,
                      'queryHash',
                      queryHash,
                      {
                        readKey: descriptor.readKey,
                        resultCount: 0,
                        scope,
                        servingModuleKey: descriptor.owningModuleKey,
                        ...permissionTargetMetadata,
                      },
                    ),
                  ).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new ReadPolicyDenied({
                          code: 'read_policy_denied',
                          httpStatus: policyDescriptor.denialStatus,
                          policyReasonCode: failure.reasonCode,
                          reason: failure.reason,
                        }),
                      ),
                    ),
                  ),
                ),
              );
          },
          { concurrency: 1, discard: true },
        ),
      );
      // A Policy is owner code: it never runs inside Core's own admission of the scope.
      yield* descriptor.policies.length === 0 ? evaluatePolicies : outsideScopeAdmission(evaluatePolicies);
      stage('policies_checked');
      // Only now, with the read's own decision ALLOWED (and its policies passed), Core asks the
      // descriptor's extra access questions.
      const accessAnswers = yield* answerReadAccessQuestions(gateAuthorization, scope, ownedTransaction);
      const ownerQuestion = ownerQuestionOf(scope, ownerAuthorizationTargets, accessTarget, accessOwnerFacts);
      if (getReadRun(input.registration) !== undefined) {
        // In a governed admission transaction the owner rule is decided here (PF-SETTLE), before any module code:
        // the scope install, workload seal and trusted time this transaction completes are what the session's
        // opening check would open again in a transaction of its own only to roll it back. Every transaction the
        // read opens later still decides the rule again.
        const ownerDecidedAtAdmission =
          governedEntry === undefined
            ? undefined
            : yield* decideOwnerAtAdmission(governedEntry, scope, ownerQuestion, gateAuthorization.mainAccessDecision);
        // Admitted: the caller runs it after the admission transaction ended (see below).
        return {
          _tag: 'AdmittedRun' as const,
          admitted: {
            accessAnswers,
            admittedCompositionRevision,
            executionRevision,
            gateAuthorization,
            ownerDecidedAtAdmission,
            ownerQuestion,
            permissionTargetMetadata,
            scope,
          },
        };
      }

      const trustedSettlement = makeReadSettlementRecovery();
      let closeWorkloadAdmission: (() => void) | undefined;
      const transactionResult = executor
        .transaction(
          Effect.fn('ReadRuntime.readTransactionBody')(function* readTransactionBody(transaction: CoreTransaction) {
            const opening = yield* openReadTransaction(transaction, scope, governedEntry, admittedCompositionRevision);
            let scoped = opening.executor;
            stage('scope_installed');
            const workloadAdmission = bindScopedWorkloadAdmission(
              scoped,
              { carrier: accessCarrier, scope },
              gateAuthorization.mainAccessDecision,
            );
            scoped = workloadAdmission.transaction;
            closeWorkloadAdmission = workloadAdmission.close;
            const ownerAuthorizationDecision = yield* ownerAuthorizationOverlay.authorize(
              scoped,
              Object.freeze({ ...ownerQuestion, operationAt: opening.operationAt }),
            );
            if (ownerAuthorizationDecision === 'denied') {
              return yield* new ReadPermissionDenied({
                code: 'read_permission_denied',
                reason: 'The owner-local authorization state denies this Read',
              });
            }
            if (ownerAuthorizationDecision === 'unavailable') {
              return yield* new ReadPermissionUnavailable({
                code: 'read_permission_unavailable',
                reason: 'Owner-local Read authorization is temporarily unavailable',
              });
            }
            const shellAccess =
              isBoundShellSystemRead(input.registration, shellSystemReads) && accessDecision !== undefined
                ? bindShellSystemReadAccess(accessDecision, transaction, scope, opening.operationAt)
                : undefined;
            const services = yield* getReadServiceFactory(input.registration)(
              scoped,
              scope,
              admittedCompositionRevision,
              gateAuthorization.listAccess,
              shellAccess,
              Object.is(input.registration, resolveSessionSubjectRead) && sessionSubjectVerifier !== undefined
                ? { principal, verifier: sessionSubjectVerifier }
                : undefined,
            );
            const handlerResult = yield* Effect.suspend(() =>
              getReadHandler(input.registration)(
                decodedInput,
                Object.freeze(
                  withOptionalProperty(
                    withOptionalProperty(
                      withOptional(
                        {
                          readKey: descriptor.readKey,
                          scope,
                          services,
                        },
                        // Core's answers to the descriptor's access questions, asked in this transaction.
                        'access',
                        accessAnswers,
                      ),
                      gateAuthorization.listAccess !== undefined,
                      'listAccess',
                      gateAuthorization.listAccess,
                      {},
                    ),
                    // The gate's own field answer, never a request payload fact (O17, O25): present
                    // exactly for the reads it decided, so an owner can tell granted from unasked.
                    usesAccessGate,
                    'deniedFieldPaths',
                    gateAuthorization.deniedFieldPaths,
                    {},
                  ),
                ),
              ),
            ).pipe(
              withDocumentReader(input.registration, accessDecision, transaction, scope, opening.operationAt),
              Effect.mapError((failure) =>
                sanitizeReadHandlerFailure(getReadDomainErrorSchema(input.registration), failure),
              ),
            );
            stage('handler_executed');
            const result = yield* Schema.decodeUnknownEffect(
              Schema.toType(input.registration.descriptor.resultSchema),
              {
                onExcessProperty: 'error',
              },
            )(handlerResult.result).pipe(
              Effect.mapError((parseIssue) =>
                preserveFailureCause(
                  new ReadResultValidationError({
                    code: 'read_result_invalid',
                    reason: 'The read result does not match its declared schema',
                  }),
                  parseIssue,
                ),
              ),
            );
            stage('result_decoded');
            const resultPermissionResolver = getReadResultPermissionTargetResolver(input.registration);
            if (resultPermissionResolver !== undefined && permissionTarget !== undefined) {
              // Legacy result filtering; a v2 row-scoped read applies the gate's list predicate in its
              // own query instead (O25), so this path belongs to the legacy kinds only (C03b).
              yield* checkResultPermissions(contextAccess, result, scope, permissionTarget, resultPermissionResolver);
            }
            const evidence = yield* validateReadEvidenceMetadata(
              input.registration.descriptor.evidencePolicy.captureMode,
              handlerResult.evidence,
            );
            yield* persistReadEvidence(
              transaction,
              withOptionalProperty(
                withOptionalProperty(
                  withOptionalProperty(
                    {
                      accessKind: input.registration.descriptor.accessKind,
                      captureMode: input.registration.descriptor.evidencePolicy.captureMode,
                      outcome: 'allowed',
                      outcomeCode: 'read_allowed',
                      outcomeStage: 'evidence',
                      policyKey: input.registration.descriptor.evidencePolicy.policyKey,
                    },
                    queryHash !== undefined,
                    'queryHash',
                    queryHash,
                    {
                      readKey: input.registration.descriptor.readKey,
                      resultCount: evidence.resultCount,
                    },
                  ),
                  evidence.resultFingerprintHash !== undefined,
                  'resultFingerprintHash',
                  evidence.resultFingerprintHash,
                  {},
                ),
                evidence.resultFingerprintSchema !== undefined,
                'resultFingerprintSchema',
                evidence.resultFingerprintSchema,
                {
                  scope,
                  servingModuleKey: input.registration.descriptor.owningModuleKey,
                  ...permissionTargetMetadata,
                },
              ),
            );
            stage('evidence_persisted');
            // The complete payload was decoded, validated and hashed by its owner above; the caller
            // receives the projection of the field groups it may read (O17).
            const projected = projectReadResultFields(
              result,
              gateAuthorization.deniedFieldPaths,
              input.registration.descriptor.resultSchema,
            );
            if (Option.isNone(projected)) {
              return yield* new ReadPermissionUnavailable({
                code: 'read_permission_unavailable',
                reason: 'The read result could not be projected onto the field groups this caller may read',
              });
            }
            return projected.value;
          }, trustedSettlement.capture),
        )
        .pipe(
          Effect.ensuring(Effect.sync(() => closeWorkloadAdmission?.())),
          trustedSettlement.recover,
          Effect.tapError((failure) =>
            Schema.is(SqlError)(failure)
              ? Effect.logError('Unexpected governed read transaction failure', failure)
              : Effect.void,
          ),
          Effect.mapError((transactionFailure) =>
            Schema.is(SqlError)(transactionFailure)
              ? mapReadTransactionSqlFailure(transactionFailure)
              : transactionFailure,
          ),
        );
      const transactionExit = yield* Effect.exit(
        withReadExecution(
          {
            loadCatalog: operationCatalogLoader(operationAuthority, executionRevision),
            ownerRegistration: options.ownerRegistration,
            phase: 'execution',
            registration: input.registration,
            revision: executionRevision,
            scope,
          },
          transactionResult,
        ),
      );
      if (Exit.isSuccess(transactionExit)) {
        return { _tag: 'Released' as const, released: transactionExit.value };
      }
      const { cause } = transactionExit;
      if (
        !cause.reasons.some((reason) => Cause.isFailReason(reason) && Schema.is(ReadPermissionDenied)(reason.error))
      ) {
        return yield* Effect.failCause(cause);
      }
      const evidenceExit = yield* Effect.exit(
        persistScopedReadEvidence(
          executor,
          withOptionalProperty(
            {
              accessKind: input.registration.descriptor.accessKind,
              captureMode: input.registration.descriptor.evidencePolicy.captureMode,
              outcome: 'denied',
              outcomeCode: 'read_permission_denied',
              outcomeStage: 'authz',
              policyKey: input.registration.descriptor.evidencePolicy.policyKey,
            },
            queryHash !== undefined,
            'queryHash',
            queryHash,
            {
              readKey: input.registration.descriptor.readKey,
              resultCount: 0,
              scope,
              servingModuleKey: input.registration.descriptor.owningModuleKey,
              ...permissionTargetMetadata,
            },
          ),
        ),
      );
      return yield* Effect.failCause(Exit.isFailure(evidenceExit) ? Cause.combine(evidenceExit.cause, cause) : cause);
    });
    /** The admission, or the whole read, in one governed transaction fenced on the inbound revision. */
    const governedRead = Effect.fn('ReadRuntime.governedRead')(function* governedReadEffect(governedRevision: string) {
      const governedSettlement = makeReadSettlementRecovery();
      const governedExit = yield* database.executor
        .transaction(
          Effect.fn('ReadRuntime.governedReadTransaction')(function* governedReadTransaction(
            transaction: CoreTransaction,
          ) {
            // The inbound admission enters the governed transaction (fence and post-lock authority) once; the
            // classic body completes that same opening with the entry after it resolved its scope, and a
            // `{ run }` admission leaves it unopened. The decision row was written into this transaction, so
            // an owner's typed answer commits it and the caller still receives that same failure below.
            // Defects and interrupts roll back, and so do an owner outage and a failed evidence write, either
            // of which may leave the transaction unusable.
            // A scope resolution read that failed in this transaction itself left it unusable before anything was
            // written, so it rolls back too and the caller still receives that failure.
            let usable = true;
            const executionExit = yield* enterGovernedTransaction(
              transaction,
              { expectedRevision: governedRevision, kind: 'read' },
              (entry) =>
                isInScopeAdmission(transaction).pipe(
                  Effect.flatMap((admitted) => (admitted ? admitReadsWithin(transaction) : Effect.void)),
                  Effect.andThen(
                    executeTrustedRead(transaction, transaction, entry, {
                      onUnusable: () => {
                        usable = false;
                      },
                      transaction,
                    }),
                  ),
                  Effect.exit,
                ),
              database.executor.$client.transactionService,
            ).pipe(
              Effect.mapError((cause) =>
                Schema.is(ApplicationCompositionAuthorityError)(cause)
                  ? preserveFailureCause(
                      new ReadHandlerUnavailable({
                        code: 'read_handler_unavailable',
                        reason: 'The approved Application Composition no longer admits this Read',
                      }),
                      cause,
                    )
                  : cause,
              ),
            );
            if (
              Exit.isFailure(executionExit) &&
              (!usable ||
                !executionExit.cause.reasons.every(
                  (reason) =>
                    Cause.isFailReason(reason) &&
                    !Schema.is(ReadEvidencePersistenceError)(reason.error) &&
                    !Schema.is(ReadHandlerUnavailable)(reason.error),
                ))
            ) {
              return yield* Effect.failCause(executionExit.cause);
            }
            return executionExit;
          }, governedSettlement.capture),
        )
        .pipe(
          governedSettlement.recover,
          Effect.catchCause((cause) =>
            Effect.failCause(
              cause.pipe(
                Cause.map((transactionFailure) =>
                  Schema.is(SqlError)(transactionFailure)
                    ? mapReadTransactionSqlFailure(transactionFailure)
                    : transactionFailure,
                ),
              ),
            ),
          ),
        );
      if (Exit.isSuccess(governedExit)) {
        return governedExit.value;
      }
      return yield* Effect.failCause(governedExit.cause);
    });
    // A governed `{ run }` read is admitted (gate, policies, access questions and any admission denial
    // evidence) in the same fenced governed transaction as any other governed read, and that transaction
    // ends before `run` starts: no transaction or composition lock is held across its module code, whose
    // kernel transactions, evidence write and module route each check the admitted revision again.
    // The admission asks each Core identity question once (`withAdmissionReads`); module code runs after it, outside.
    /**
     * A storefront search read admitted earlier in this process runs on that admission while the assertion lives
     * (owner decision of 11 December 2026). Only a `{ run }` read whose admission depends on nothing but the
     * assertion reuses one: no input-derived target, owner facts, policy or access question.
     */
    const reusableAdmission = (): string | undefined =>
      storefrontSearchRead === undefined ||
      getReadRun(input.registration) === undefined ||
      !usesAccessGate ||
      descriptor.policies.length > 0 ||
      getReadAccessTargetResolver(input.registration) !== undefined ||
      getReadOwnerFactsResolver(input.registration) !== undefined ||
      getReadAccessQuestions(input.registration).length > 0
        ? undefined
        : storefrontSearchReadAdmissions.key(storefrontSearchRead, descriptor.readKey);
    const admissionKey = reusableAdmission();
    const admission = withAdmissionReads(
      compositionRevision === undefined ? executeTrustedRead(database.executor) : governedRead(compositionRevision),
    );
    const outcome = yield* admissionKey === undefined || storefrontSearchRead === undefined
      ? admission
      : storefrontSearchReadAdmissions.admit(
          admissionKey,
          storefrontSearchRead,
          yield* Clock.currentTimeMillis,
          admission,
        );
    return yield* Match.valueTags(outcome, {
      AdmittedRun: ({ admitted }) => executeRunForm(admitted),
      Held: ({ admitted }) => executeRunForm(admitted),
      Released: ({ released }) => Effect.succeed(released),
    });
  }, withoutModuleOperationExecution);

  return Object.freeze({ runRead: observedRead(runReadBoundary) });
};

export { readRuntimeFromDependencies as makeReadRuntime };

export type ReadRuntimeService = ReturnType<typeof readRuntimeFromDependencies>;

export class ReadRuntime extends Context.Service<ReadRuntime, ReadRuntimeService>()(
  '@app/core-runtime/reads/runtime/ReadRuntime',
) {}

const readRuntimeDependencies = Effect.gen(function* readRuntimeDependencies() {
  const sessionSubjectVerifier = Option.getOrUndefined(yield* Effect.serviceOption(SessionSubjectVerifier));
  const ownerAuthorizationOverlay = yield* Effect.serviceOption(OwnerAuthorizationOverlay);
  const database = yield* CoreDatabase;
  const gateway = yield* ModuleEntrypointGateway;
  const scopeResolver = yield* OperationalScopeResolver;
  const contextAccess = yield* ContextAccess;
  const accessDecision = yield* bindLiveAccessGate;
  const moduleCallRoute = yield* Effect.serviceOption(ModuleCallRoute);
  return {
    accessDecision,
    contextAccess,
    database,
    gateway,
    moduleCallRoute,
    ownerAuthorizationOverlay: Option.isSome(ownerAuthorizationOverlay)
      ? ownerAuthorizationOverlay.value
      : failClosedOwnerAuthorizationOverlay,
    releasedFieldPaths: {
      governed: (parentKey: string, groups: readonly AccessFieldGroup[], transaction?: CoreDbExecutor) =>
        governByRelease(transaction ?? database.executor, parentKey, groups),
    } satisfies ReleasedFieldPathsService,
    scopeResolver,
    sessionSubjectVerifier,
  };
});

/** Core system reads use their own gates without an owner deployment's Composition admission. */
export const ReadRuntimeLive = Layer.effect(
  ReadRuntime,
  readRuntimeDependencies.pipe(
    Effect.map(
      ({
        accessDecision,
        contextAccess,
        database,
        gateway,
        moduleCallRoute,
        ownerAuthorizationOverlay,
        releasedFieldPaths,
        scopeResolver,
        sessionSubjectVerifier,
      }) =>
        readRuntimeFromDependencies(
          database,
          gateway,
          scopeResolver,
          contextAccess,
          withOptional(
            { accessDecision, ownerAuthorizationOverlay, releasedFieldPaths, sessionSubjectVerifier },
            'moduleCallRoute',
            Option.getOrUndefined(moduleCallRoute),
          ),
        ),
    ),
  ),
);

/** Bind the actual receiving artifact and existing authority without reading the source at startup. */
export const makeReadRuntimeLive = (
  expectedDeployment: typeof OntosDeploymentIdentitySchema.Type,
  hosting?: VerticalRuntimeRegistration | { readonly shellSystemReads: ShellSystemReadRegistrations },
) =>
  Layer.effect(
    ReadRuntime,
    Effect.gen(function* makeOwnedReadRuntimeService() {
      const ownerRegistration = hosting !== undefined && 'shellSystemReads' in hosting ? undefined : hosting;
      // First, before anything else is acquired: a host whose reads call another vertical starts only
      // with the governed route to it.
      yield* requireHostedModuleCallRoute(ownerRegistration, yield* Effect.serviceOption(ModuleCallRoute));
      const applicationComposition = yield* ActiveApplicationCompositionService;
      const {
        accessDecision,
        contextAccess,
        database,
        gateway,
        moduleCallRoute,
        ownerAuthorizationOverlay,
        releasedFieldPaths,
        scopeResolver,
        sessionSubjectVerifier,
      } = yield* readRuntimeDependencies;
      const shellSystemReads =
        hosting !== undefined && 'shellSystemReads' in hosting ? hosting.shellSystemReads : undefined;
      const baseOptions: ReadRuntimeOptions = withOptional(
        {
          accessDecision,
          applicationComposition,
          expectedDeployment,
          ownerAuthorizationOverlay,
          releasedFieldPaths,
          sessionSubjectVerifier,
        },
        'moduleCallRoute',
        Option.getOrUndefined(moduleCallRoute),
      );
      const options: ReadRuntimeOptions =
        ownerRegistration === undefined ? baseOptions : { ...baseOptions, ownerRegistration };
      return readRuntimeFromDependencies(
        database,
        gateway,
        scopeResolver,
        contextAccess,
        shellSystemReads === undefined ? options : { ...options, shellSystemReads },
      );
    }),
  );
