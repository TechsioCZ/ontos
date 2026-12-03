import { OperationalScopeResolver } from './direct-read-admission.ts';
import type {
  DirectReadAdmission,
  DirectWorkloadReadAdmission,
  DirectWorkloadReadRequest,
  OperationalScopeResolverService,
} from './direct-read-admission.ts';
import { withOptional } from '../access/decision/optional.ts';
import type { GateCarrier } from '../access/enforcement/contract.ts';
import { readSelectedWorkloadDecision } from '../access/enforcement/selected-workload-decision-seal.ts';
import { getVerticalRuntimeReads } from '../modules/runtime-registration.ts';
import { ReadPermissionDenied, ReadPermissionUnavailable } from '../reads/errors.ts';
import { and, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Layer, Option, Predicate } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { TrustedPrincipalContext } from '../actions/principal-context.ts';
import { recoverSqlTransactionError } from '../actions/repository.ts';
import {
  AuthBindingIdSchema,
  AuthenticationNamespaceIdSchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '../auth/external-identity-contracts.ts';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '../auth/staff-authentication-namespace.ts';
import { assertAuthenticationAdmission, AuthenticationNamespaceRegistry } from '../auth/external-identity/verifier.ts';
import {
  isTrustedSupportRecoveryPrincipalContext,
  isTrustedSystemPrincipalContext,
  isVerifiedGatewayPrincipalContext,
  preserveSystemPrincipalContextTrust,
  readVerifiedGatewayScopeAssertion,
  readVerifiedGatewayActor,
  readVerifiedGatewayPrivacyDispatch,
  readVerifiedGatewayOrganizationGovernanceRead,
  readVerifiedGatewayRecovery,
  readVerifiedGatewayOrganizationProcessingRead,
  readVerifiedGatewayWorkload,
  readVerifiedGatewayRouteScope,
} from '../auth/system-principal-context-provenance.ts';
import { CoreDatabase } from '../db/client.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import { legalEntities, principalAuthBindings, principals, tenants } from '../db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import { decodeProtectedAccessDeclaration } from '../authorization/access-declaration.ts';
import { recordSupportImpersonationAction } from '../modules/actions/record-support-impersonation.action.ts';
import type { BoundAccessGate } from './access-gate.ts';
import { bindLiveAccessGate } from './access-gate.ts';
import type { OperationContextError } from './errors.ts';
import {
  OperationAuthenticationRequired,
  OperationContextDenied,
  OperationContextInvalid,
  OperationContextUnavailable,
} from './errors.ts';
import type { OperationalScopeRepository, PersistedScopeRecord } from './repository-context.ts';
import { OperationalScopeRepositoryContext } from './repository-context.ts';
import { ExternalOperationAuthentication } from './external-authentication.ts';
import type { ExternalOperationAuthenticationRequest } from './external-authentication.ts';
import type { LegalEntityScope } from './legal-entity-scope.ts';
import { isReadRegistration } from '../reads/definition.ts';

export type { OperationalScopeRepository } from './repository-context.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

export interface OperationalScopeRequest {
  /** Receiver audience used to bind an external admission to this call. */
  readonly audience?: string;
  readonly correlationId: string;
  readonly traceId?: string;
}

export interface OperationalScope extends Readonly<TrustedPrincipalContext>, Readonly<OperationalScopeRequest> {}

/**
 * The two authority questions a scope resolution asks (O28): is this administrator still allowed to
 * impersonate, and may this person select the selected company. Both are the one access gate's
 * questions, bound to this composition's enforcement ports so a scope resolution carries no service
 * requirement of its own (CUTOVER-PLAN §3.1).
 */
export type OperationalScopeAccess = Pick<BoundAccessGate, 'decide' | 'selectableLegalEntities'>;

export interface ResolveOperationalScopeInput extends Readonly<OperationalScopeRequest> {
  readonly legalEntityScope: LegalEntityScope;
  readonly principal: TrustedPrincipalContext;
}

const isDirectStorefrontRequester = (principal: TrustedPrincipalContext): boolean =>
  readVerifiedGatewayActor(principal) === undefined &&
  readVerifiedGatewayWorkload(principal) === undefined &&
  readVerifiedGatewayRouteScope(principal) === undefined &&
  readVerifiedGatewayPrivacyDispatch(principal) === undefined &&
  readVerifiedGatewayOrganizationGovernanceRead(principal) === undefined &&
  readVerifiedGatewayOrganizationProcessingRead(principal) === undefined &&
  readVerifiedGatewayRecovery(principal) === undefined &&
  principal.authMethod === 'oauth_client' &&
  principal.authenticationNamespaceId === STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID &&
  principal.authBindingId !== undefined &&
  principal.legalEntityId !== undefined &&
  principal.trustedStorefrontId !== undefined &&
  principal.trustedStorefrontChannel === 'B2C';

const isDirectWorkloadRead = ({ owner, registration, request }: DirectWorkloadReadRequest): boolean => {
  if (!isReadRegistration(registration) || !getVerticalRuntimeReads(owner).includes(registration)) {
    return false;
  }
  const { descriptor } = registration;
  const { audience, principal } = request;
  return (
    descriptor.entrypoint.authorization.kind === 'protected' &&
    descriptor.accessWorkload !== undefined &&
    descriptor.accessKind === 'detail' &&
    !('accessTarget' in descriptor) &&
    !('accessOwnerFacts' in descriptor) &&
    descriptor.legalEntityScope === 'required' &&
    request.legalEntityScope === 'required' &&
    audience !== undefined &&
    readVerifiedGatewayScopeAssertion(principal)?.audience === audience &&
    isDirectStorefrontRequester(principal)
  );
};

type OperationalScopeResolverCandidate = Pick<OperationalScopeResolverService, 'resolve'>;

// A plain scope resolver only has `resolve`. Atomic admission is private to the composed resolver.
class ComposedOperationalScopeResolver implements OperationalScopeResolverService {
  readonly resolve: OperationalScopeResolverService['resolve'];
  readonly #admit: DirectReadAdmission;

  constructor(resolve: OperationalScopeResolverService['resolve'], admit: DirectReadAdmission) {
    this.resolve = resolve;
    this.#admit = admit;
    Object.freeze(this);
  }

  static readonly admit = (
    resolver: OperationalScopeResolverCandidate,
    input: DirectWorkloadReadRequest,
    transaction?: CoreTransaction,
  ) =>
    Predicate.isObject(resolver) && #admit in resolver
      ? resolver.#admit(input, transaction)
      : Effect.succeed(Option.none<DirectWorkloadReadAdmission>());
}

export const admitDirectWorkloadRead = ComposedOperationalScopeResolver.admit;

export type { OperationalScopeResolverService } from './direct-read-admission.ts';
export { OperationalScopeResolver } from './direct-read-admission.ts';

const operationContextUnavailable = (cause?: unknown) => {
  const failure = new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'The operation context could not be revalidated',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', {
      configurable: true,
      value: cause,
    });
  }
  return failure;
};

/**
 * A verified gateway principal resolves through a request role whose Core identity rows are
 * tenant-bound by row-level security. Its lookup runs after the database derives the scope from the
 * redeemed assertion, so it can read only the assertion's own tenant.
 */
const selectPersistedScope = <Row, E>(
  database: { readonly executor: Pick<CoreDatabaseExecutor, 'select' | 'transaction'> },
  principal: TrustedPrincipalContext,
  select: (executor: Pick<CoreTransaction, 'select'>) => Effect.Effect<readonly Row[], E>,
) =>
  Effect.suspend(() =>
    readVerifiedGatewayScopeAssertion(principal) === undefined
      ? select(database.executor)
      : database.executor.transaction((transaction) =>
          installOperationalScope(
            transaction,
            preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId: '' }),
          ).pipe(Effect.andThen(() => select(transaction))),
        ),
  );

export const makeOperationalScopeRepository = (database: {
  readonly executor: Pick<CoreDatabaseExecutor, 'select' | 'transaction'>;
}): OperationalScopeRepository => ({
  load: (principal) =>
    selectPersistedScope(database, principal, (executor) => {
      const impersonators = alias(principals, 'impersonators');
      return executor
        .select({
          bindingAuthenticationNamespaceId: principalAuthBindings.authenticationNamespaceId,
          bindingPrincipalId: principalAuthBindings.principalId,
          bindingRevision: principalAuthBindings.bindingRevision,
          bindingRevokedAt: principalAuthBindings.revokedAt,
          bindingStatus: principalAuthBindings.status,
          bindingSubjectType: principalAuthBindings.subjectType,
          bindingTenantId: principalAuthBindings.tenantId,
          impersonatorStatus: impersonators.status,
          impersonatorTenantId: impersonators.tenantId,
          legalEntityStatus: legalEntities.status,
          legalEntityTenantId: legalEntities.tenantId,
          principalKind: principals.kind,
          principalStatus: principals.status,
          principalTenantId: principals.tenantId,
          tenantStatus: tenants.status,
        })
        .from(tenants)
        .innerJoin(
          principals,
          and(eq(principals.tenantId, tenants.tenantId), eq(principals.principalId, principal.principalId)),
        )
        .leftJoin(
          impersonators,
          principal.impersonatedByPrincipalId === undefined
            ? eq(impersonators.principalId, '00000000-0000-0000-0000-000000000000')
            : and(
                eq(impersonators.tenantId, principal.tenantId),
                eq(impersonators.principalId, principal.impersonatedByPrincipalId),
              ),
        )
        .leftJoin(
          principalAuthBindings,
          principal.authBindingId === undefined
            ? eq(principalAuthBindings.principalAuthBindingId, '00000000-0000-0000-0000-000000000000')
            : and(
                eq(principalAuthBindings.tenantId, principal.tenantId),
                eq(principalAuthBindings.principalAuthBindingId, principal.authBindingId),
              ),
        )
        .leftJoin(
          legalEntities,
          principal.legalEntityId === undefined
            ? eq(legalEntities.legalEntityId, '00000000-0000-0000-0000-000000000000')
            : and(
                eq(legalEntities.tenantId, principal.tenantId),
                eq(legalEntities.legalEntityId, principal.legalEntityId),
              ),
        )
        .where(eq(tenants.tenantId, principal.tenantId))
        .limit(1);
    }).pipe(
      recoverSqlTransactionError,
      Effect.mapError(operationContextUnavailable),
      Effect.map(
        ([record]) =>
          record ?? {
            bindingAuthenticationNamespaceId: null,
            bindingPrincipalId: null,
            bindingRevision: null,
            bindingRevokedAt: null,
            bindingStatus: null,
            bindingSubjectType: null,
            bindingTenantId: null,
            impersonatorStatus: null,
            impersonatorTenantId: null,
            legalEntityStatus: null,
            legalEntityTenantId: null,
            principalStatus: null,
            principalTenantId: null,
            tenantStatus: null,
          },
      ),
    ),
});

const validateRequestedScope = (
  request: OperationalScopeRequest,
  legalEntityScope: LegalEntityScope,
  principal: TrustedPrincipalContext,
): OperationContextError | undefined => {
  if (request.correlationId.length === 0) {
    return new OperationContextInvalid({
      code: 'operation_context_invalid',
      reason: 'The operation context is incomplete',
    });
  }
  if (legalEntityScope === 'required' && principal.legalEntityId === undefined) {
    return new OperationContextDenied({
      code: 'operation_context_denied',
      reason: 'An active legal entity is required for this operation',
    });
  }
  if (legalEntityScope === 'forbidden' && principal.legalEntityId !== undefined) {
    return new OperationContextInvalid({
      code: 'operation_context_invalid',
      reason: 'This operation does not accept legal-entity context',
    });
  }
  if (principal.authMethod === 'system' && !isTrustedSystemPrincipalContext(principal)) {
    return new OperationAuthenticationRequired({
      code: 'operation_authentication_required',
      reason: 'The system principal context is not trusted',
    });
  }
  if (principal.authMethod === 'oauth_client' && !isVerifiedGatewayPrincipalContext(principal)) {
    return new OperationAuthenticationRequired({
      code: 'operation_authentication_required',
      reason: 'The OAuth client scope must originate at the Core gateway',
    });
  }
  if (principal.authMethod !== 'system' && principal.authBindingId === undefined) {
    return new OperationAuthenticationRequired({
      code: 'operation_authentication_required',
      reason: 'The authenticated principal binding is unavailable',
    });
  }
  return undefined;
};

const hasInvalidPersistedBinding = (
  principal: TrustedPrincipalContext,
  persisted: PersistedScopeRecord,
  supportRecovery: boolean,
): boolean => {
  const namespaceMismatch =
    principal.authenticationNamespaceId === undefined
      ? persisted.bindingAuthenticationNamespaceId !== null
      : persisted.bindingAuthenticationNamespaceId !== principal.authenticationNamespaceId;
  return (
    persisted.bindingTenantId !== principal.tenantId ||
    persisted.bindingPrincipalId !== principal.principalId ||
    namespaceMismatch ||
    (!supportRecovery && (persisted.bindingStatus !== 'active' || persisted.bindingRevokedAt !== null))
  );
};

const subjectTypeForPrincipal = (
  principal: TrustedPrincipalContext,
): 'user' | 'api_key' | 'oauth_client' | undefined => {
  if (principal.authMethod === 'oauth_client') {
    return 'oauth_client';
  }
  if (principal.authMethod === 'api_key') {
    return 'api_key';
  }
  if (principal.authMethod === 'session' || principal.authMethod === 'support_impersonation') {
    return 'user';
  }
  return undefined;
};

const validatePersistedPrincipal = (
  principal: TrustedPrincipalContext,
  persisted: PersistedScopeRecord,
  supportRecovery: boolean,
): OperationContextError | undefined => {
  if (
    persisted.principalTenantId !== principal.tenantId ||
    persisted.tenantStatus === null ||
    (!supportRecovery && (persisted.tenantStatus !== 'active' || persisted.principalStatus !== 'active'))
  ) {
    return new OperationContextDenied({
      code: 'operation_context_denied',
      reason: 'The tenant or principal is not active in this operation scope',
    });
  }
  if (principal.authBindingId !== undefined && hasInvalidPersistedBinding(principal, persisted, supportRecovery)) {
    return new OperationAuthenticationRequired({
      code: 'operation_authentication_required',
      reason: 'The authenticated principal binding is no longer valid',
    });
  }
  if (
    principal.authMethod === 'oauth_client' &&
    (persisted.principalKind !== 'service' || persisted.bindingSubjectType !== 'oauth_client')
  ) {
    return new OperationAuthenticationRequired({
      code: 'operation_authentication_required',
      reason: 'The OAuth client must bind an active tenant service principal',
    });
  }
  const expectedSubjectType = subjectTypeForPrincipal(principal);
  if (
    expectedSubjectType !== undefined &&
    persisted.bindingSubjectType !== null &&
    persisted.bindingSubjectType !== undefined &&
    persisted.bindingSubjectType !== expectedSubjectType
  ) {
    return new OperationAuthenticationRequired({
      code: 'operation_authentication_required',
      reason: 'The authenticated principal subject type is not valid',
    });
  }
  return undefined;
};

/**
 * The support administrator's own authority, asked as the impersonation capability's declaration asks
 * it: the capability is the `record-support-impersonation` Action's own declaration (single source of
 * truth), and the question runs in the tenant context as an `admin` capability does (O28, O35).
 */
/** Decoded once, at load: the Action's own carrier is the single source of truth for the capability. */
const SUPPORT_IMPERSONATION_DECLARATION = decodeProtectedAccessDeclaration(
  recordSupportImpersonationAction.descriptor.accessDeclaration,
  recordSupportImpersonationAction.descriptor.entrypoint,
);

/** The administrator as an actor: the effective principal of the request is the impersonated person. */
const impersonatorScopeOf = (
  principal: TrustedPrincipalContext,
  request: OperationalScopeRequest,
  impersonatorPrincipalId: string,
): OperationalScope => {
  const { impersonatedByPrincipalId: _impersonatedByPrincipalId, legalEntityId: _legalEntityId, ...rest } = principal;
  return Object.freeze({
    ...rest,
    authMethod: 'session' as const,
    correlationId: request.correlationId,
    principalId: impersonatorPrincipalId,
  });
};

const validateSupportImpersonation = Effect.fn('OperationalScopeResolver.validateSupportImpersonation')(
  function* validateSupportImpersonationEffect(
    access: OperationalScopeAccess,
    principal: TrustedPrincipalContext,
    persisted: PersistedScopeRecord,
    request: OperationalScopeRequest,
  ) {
    if (principal.authMethod !== 'support_impersonation') {
      return yield* Effect.void;
    }
    const impersonatorPrincipalId = principal.impersonatedByPrincipalId;
    if (
      impersonatorPrincipalId === undefined ||
      persisted.impersonatorStatus !== 'active' ||
      persisted.impersonatorTenantId !== principal.tenantId
    ) {
      return yield* new OperationContextDenied({
        code: 'operation_context_denied',
        reason: 'The support administrator is no longer active in this tenant',
      });
    }

    const now = yield* DateTime.nowAsDate;
    const decision = yield* access.decide({
      carrier: { accessDeclaration: SUPPORT_IMPERSONATION_DECLARATION },
      legalEntityScope: 'optional',
      now,
      scope: impersonatorScopeOf(principal, request, impersonatorPrincipalId),
    });
    if (decision.outcome === 'UNAVAILABLE') {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Support authorization is temporarily unavailable',
      });
    }
    if (decision.outcome !== 'ALLOWED') {
      // A supported impersonation never waits for an approval: it either holds now or is refused (O35).
      return yield* new OperationContextDenied({
        code: 'operation_context_denied',
        reason: 'Support impersonation permission was revoked',
      });
    }
    return yield* Effect.void;
  },
);

const validateLegalEntity = Effect.fn('OperationalScopeResolver.validateLegalEntity')(
  function* validateLegalEntityEffect(
    access: OperationalScopeAccess,
    principal: TrustedPrincipalContext,
    persisted: PersistedScopeRecord,
    request: ResolveOperationalScopeInput,
    admission: 'direct-workload-read' | 'ordinary',
  ) {
    const { legalEntityId } = principal;
    if (legalEntityId === undefined) {
      return yield* Effect.void;
    }
    if (persisted.legalEntityStatus !== 'active' || persisted.legalEntityTenantId !== principal.tenantId) {
      return yield* new OperationContextDenied({
        code: 'operation_context_denied',
        reason: 'The selected legal entity is unavailable in this tenant',
      });
    }

    if (admission === 'direct-workload-read') {
      return yield* Effect.void;
    }

    // Registered workload scope was bound by Shell to this original admission; its exact owner capability
    // and current binding incarnation are checked by the owner gate, never a person's company selector.
    if (readVerifiedGatewayWorkload(principal)?.legalEntityId === legalEntityId) {
      return yield* Effect.void;
    }
    const routeScope = readVerifiedGatewayRouteScope(principal);
    if (
      routeScope?.legalEntityId === legalEntityId &&
      routeScope.tenantId === principal.tenantId &&
      routeScope.principalId === principal.principalId
    ) {
      // The exact signed route operations remain mandatory at the receiving gate. A direct
      // integration credential still cannot select a company through the human selector.
      return yield* Effect.void;
    }
    const now = yield* DateTime.nowAsDate;
    // Selectable = access + administer in one scope (O28); the engine answers for the whole company
    // list, so a company this person may not select is refused exactly like a revoked one. The scope
    // keeps the principal's provenance: a gateway-grant identity reads Core only through the scope
    // its redeemed assertion establishes.
    const selectable = yield* Effect.option(
      access.selectableLegalEntities({
        now,
        scope: preserveSystemPrincipalContextTrust(
          principal,
          Object.freeze({ ...principal, correlationId: request.correlationId }),
        ),
      }),
    );
    if (Option.isNone(selectable)) {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Legal-entity authorization is temporarily unavailable',
      });
    }
    if (!selectable.value.some((candidate) => candidate === legalEntityId)) {
      return yield* new OperationContextDenied({
        code: 'operation_context_denied',
        reason: 'The principal cannot access the selected legal entity',
      });
    }
    return yield* Effect.void;
  },
);

export const makeOperationalScopeResolver = Effect.fnUntraced(function* makeOperationalScopeResolver(
  repository: Pick<OperationalScopeRepository, 'load'>,
  access: OperationalScopeAccess,
): Effect.fn.Return<OperationalScopeResolverService, never, SecureRandom.SecureRandom> {
  const crypto = yield* SecureRandom.SecureRandom;
  const prepareExternalAdmission = Effect.fn('OperationalScopeResolver.prepareExternalAdmission')(
    function* prepareExternalAdmissionEffect(input: ResolveOperationalScopeInput) {
      const { principal } = input;
      const namespaceId = principal.authenticationNamespaceId;
      if (namespaceId === undefined) {
        return Option.none();
      }
      // Core's principal-context id fields are plain strings on the decoded side
      // (decodedStringBrand); brand at the seam before crossing into the external-identity contract.
      const authenticationNamespaceId = AuthenticationNamespaceIdSchema.make(namespaceId);
      const { authBindingId: plainAuthBindingId, authContextRef } = principal;
      if (plainAuthBindingId === undefined) {
        return yield* new OperationAuthenticationRequired({
          code: 'operation_authentication_required',
          reason: 'The authenticated principal binding is unavailable',
        });
      }
      const authBindingId = AuthBindingIdSchema.make(plainAuthBindingId);
      if (authContextRef === undefined) {
        return yield* new OperationAuthenticationRequired({
          code: 'operation_authentication_required',
          reason: 'The authenticated principal context reference is unavailable',
        });
      }

      const registryOption = yield* Effect.serviceOption(AuthenticationNamespaceRegistry);
      if (Option.isNone(registryOption)) {
        return yield* operationContextUnavailable();
      }
      const registrationOption = yield* registryOption.value
        .lookup(authenticationNamespaceId)
        .pipe(Effect.mapError(operationContextUnavailable));
      if (Option.isNone(registrationOption)) {
        return yield* new OperationAuthenticationRequired({
          code: 'operation_authentication_required',
          reason: 'The authentication namespace is not registered',
        });
      }
      const registration = registrationOption.value;
      if (input.audience !== undefined && !registration.allowedAudiences.includes(input.audience)) {
        return yield* new OperationAuthenticationRequired({
          code: 'operation_authentication_required',
          reason: 'The receiving audience is not registered for this namespace',
        });
      }
      const subjectType = subjectTypeForPrincipal(principal);
      if (subjectType === undefined || !registration.subjectTypes.includes(subjectType)) {
        return yield* new OperationAuthenticationRequired({
          code: 'operation_authentication_required',
          reason: 'The authentication subject type is not registered for this namespace',
        });
      }
      if (!registration.requiresOperationAdmission) {
        return Option.none();
      }
      if (input.audience === undefined || input.audience.length === 0) {
        return yield* new OperationAuthenticationRequired({
          code: 'operation_authentication_required',
          reason: 'The receiving audience is required for external admission',
        });
      }
      const authenticationOption = yield* Effect.serviceOption(ExternalOperationAuthentication);
      if (Option.isNone(authenticationOption)) {
        return yield* operationContextUnavailable();
      }
      const [operationRef, nonce] = yield* Effect.all([crypto.uuidV4(), Effect.suspend(() => crypto.uuidV4())], {
        concurrency: 1,
      });
      const request: ExternalOperationAuthenticationRequest = {
        audience: input.audience,
        authBindingId,
        authContextRef,
        authenticationNamespaceId,
        nonce,
        operationRef,
        principal,
        principalId: PrincipalIdSchema.make(principal.principalId),
        subjectType,
        tenantId: TenantIdSchema.make(principal.tenantId),
      };
      const admission = yield* authenticationOption.value.verify(request);
      return Option.some({
        admission,
        audience: input.audience,
        authBindingId,
        authContextRef,
        authenticationNamespaceId,
        nonce,
        operationRef,
      });
    },
  );

  const resolveOperationalScope = Effect.fn('OperationalScopeResolver.resolve')(function* resolveOperationalScopeEffect(
    input: ResolveOperationalScopeInput,
    admission: 'direct-workload-read' | 'ordinary',
  ) {
    const workload = readVerifiedGatewayWorkload(input.principal);
    const principal =
      workload?.legalEntityId === undefined
        ? input.principal
        : preserveSystemPrincipalContextTrust(input.principal, {
            ...input.principal,
            legalEntityId: workload.legalEntityId,
          });
    const requestFailure = validateRequestedScope(input, input.legalEntityScope, principal);
    if (requestFailure !== undefined) {
      return yield* requestFailure;
    }

    const externalAdmission = yield* prepareExternalAdmission(input);

    // P must complete before C so provider HTTP never shares the Core load's transaction.
    // oxlint-disable-next-line effect-native/no-sequential-independent-yields -- Admission ordering is the security contract.
    const persisted = yield* repository.load(principal);
    const supportRecovery = isTrustedSupportRecoveryPrincipalContext(principal);
    const persistedFailure = validatePersistedPrincipal(principal, persisted, supportRecovery);
    if (persistedFailure !== undefined) {
      return yield* persistedFailure;
    }

    if (Option.isSome(externalAdmission)) {
      if (persisted.bindingRevision === null || persisted.bindingRevision === undefined) {
        return yield* operationContextUnavailable();
      }
      yield* assertAuthenticationAdmission(externalAdmission.value.admission, {
        audience: externalAdmission.value.audience,
        authBindingId: externalAdmission.value.authBindingId,
        authContextRef: externalAdmission.value.authContextRef,
        authenticationNamespaceId: externalAdmission.value.authenticationNamespaceId,
        bindingRevision: persisted.bindingRevision,
        nonce: externalAdmission.value.nonce,
        operationRef: externalAdmission.value.operationRef,
        principalId: PrincipalIdSchema.make(principal.principalId),
        tenantId: TenantIdSchema.make(principal.tenantId),
      }).pipe(
        Effect.mapError((cause) => {
          const failure = new OperationAuthenticationRequired({
            code: 'operation_authentication_required',
            reason: 'The authentication admission does not match current Core identity',
          });
          return Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
        }),
      );
    }

    yield* validateSupportImpersonation(access, principal, persisted, input);
    yield* validateLegalEntity(access, principal, persisted, input, admission);
    return preserveSystemPrincipalContextTrust(
      principal,
      Object.freeze(
        withOptionalProperty(
          {
            ...principal,
            correlationId: input.correlationId,
          },
          input.traceId !== undefined,
          'traceId',
          input.traceId,
          {},
        ),
      ),
    );
  });

  const admit = Effect.fn('OperationalScopeResolver.admitDirectWorkloadRead')(function* admit(
    input: DirectWorkloadReadRequest,
    transaction: CoreTransaction | undefined,
  ) {
    if (!isDirectWorkloadRead(input)) {
      return Option.none<DirectWorkloadReadAdmission>();
    }
    const scope = yield* resolveOperationalScope(input.request, 'direct-workload-read');
    const { descriptor } = input.registration;
    const carrier: GateCarrier = Object.freeze(
      withOptional(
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
      ),
    );
    const decidedAt = yield* DateTime.nowAsDate;
    const decision = yield* access.decide(
      { carrier, legalEntityScope: 'required', now: decidedAt, scope },
      transaction,
    );
    if (decision.outcome === 'UNAVAILABLE') {
      return yield* new ReadPermissionUnavailable({
        code: 'read_permission_unavailable',
        reason: 'Read authorization is temporarily unavailable',
      });
    }
    const sealed = readSelectedWorkloadDecision(decision);
    if (decision.outcome !== 'ALLOWED' || sealed?.scope !== scope || sealed.carrier !== carrier) {
      return yield* new ReadPermissionDenied({
        code: 'read_permission_denied',
        reason: 'The principal is not permitted to perform this read',
      });
    }
    return Option.some<DirectWorkloadReadAdmission>({ carrier, decidedAt, decision, scope });
  });
  return new ComposedOperationalScopeResolver((input) => resolveOperationalScope(input, 'ordinary'), admit);
});

export const OperationalScopeRepositoryLive = Layer.effect(
  OperationalScopeRepositoryContext,
  CoreDatabase.pipe(Effect.map(makeOperationalScopeRepository)),
);

export const OperationalScopeResolverFromRepositoryLive = Layer.effect(
  OperationalScopeResolver,
  Effect.gen(function* createOperationalScopeResolverService() {
    const repository = yield* OperationalScopeRepositoryContext;
    const access = yield* bindLiveAccessGate;
    return yield* makeOperationalScopeResolver(repository, access);
  }),
);

export const OperationalScopeResolverLive = Layer.effect(
  OperationalScopeResolver,
  Effect.gen(function* createLiveOperationalScopeResolverService() {
    const database = yield* CoreDatabase;
    const access = yield* bindLiveAccessGate;
    return yield* makeOperationalScopeResolver(makeOperationalScopeRepository(database), access);
  }),
);
