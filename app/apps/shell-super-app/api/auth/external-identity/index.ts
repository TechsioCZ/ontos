import {
  ExternalIdentityAdmission,
  GrantedProvisioningNamespaces,
  ReadRuntime,
  TrustedPrincipalContextSchema,
  activatePrincipalBindingAction,
  changePrincipalBindingStatusAction,
  readPrincipalBinding,
  bindingSubjectRead,
  resolveExternalSubjectRead,
  resolveSessionSubjectRead,
  reservePrincipalBindingAction,
} from '@app/core-runtime';
import type {
  ActionCoreError,
  ExternalIdentityAdmissionContext,
  ReadCoreError,
  TrustedPrincipalContext,
} from '@app/core-runtime';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import type {
  ExternalIdentityError,
  AuthBindingIdSchema,
  ExternalAuthenticationSubjectSchema,
  ExternalAuthenticationSubject,
  ReadPrincipalBindingPayloadSchema,
  ReadPrincipalBindingResultSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import type { ExternalIdentityFailure } from '@app/core-runtime/auth/external-identity-admission';
import {
  TrustedAuthenticationAdmissionService,
  TrustedExternalSubjectAdmissionService,
  externalIdentityFailure,
} from '@app/core-runtime/auth/external-identity-admission';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import { ExternalIdentityApi, INVITATION_ACCEPTANCE_GATEWAY_AUDIENCE } from '@app/shared-contracts';
import type { GatewayReloadRequiredProblemSchema } from '@app/shared-contracts';
import type {
  ActivatePrincipalBindingRequestSchema,
  ChangePrincipalBindingStatusRequestSchema,
  ExternalGatewayContextRequestSchema,
  ExternalIdentityApiGroup,
  ExternalIdentityConflictProblemSchema,
  ExternalIdentityForbiddenProblemSchema,
  ExternalIdentityIneligibleProblemSchema,
  ExternalIdentityInternalProblemSchema,
  ExternalIdentityInvalidProblemSchema,
  ExternalIdentityNotFoundProblemSchema,
  ExternalIdentityThrottledProblemSchema,
  ExternalIdentityUnauthorizedProblemSchema,
  ExternalIdentityUnavailableProblemSchema,
  ResolveExternalSubjectRequestSchema,
  ReservePrincipalBindingRequestSchema,
} from '@app/shared-contracts/external-identity';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Context, Effect, Match, Option, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { ShellAuthenticationApi } from '../../../shared/api.ts';
import { issueGatewayContextAssertion, issueOperationRestrictedGatewayContextAssertion } from '../gateway-issuer.ts';
import type { GatewayIssuerError } from '../gateway-issuer.ts';
import { ShellInstalledModuleCatalog } from '../../modules/installed-module-catalog.ts';
import type { GatewayDelegationError } from '../gateway-delegation-errors.ts';
import { admitChannelClient } from './channel-client.ts';
import { ultramodernDeliveryUnit } from '../../../shared/ultramodern-build.ts';
import { validateActiveLegalEntity, validateAuthorizedLegalEntity } from '../legal-entity-selection.ts';
import type {
  LegalEntitySelectionForbiddenError,
  LegalEntitySelectionUnavailableError,
} from '../legal-entity-selection.ts';
import { runGovernedActionHttp } from '@app/core-runtime/http/action-runner';
import { ExternalIdentityHttpConfigurationService } from './configuration.ts';
import type { ExternalIdentityWorkloadOperation } from './configuration.ts';
import {
  ExternalIdentityHttpCorrelationId,
  SessionSubjectRevision,
  provideExternalIdentityHttpCorrelation,
  provideExternalIdentityHttpWorkload,
} from './request-context.ts';
import { safeExternalIdentityHttpEffect } from './http-error-seam.ts';
import { ExternalIdentityWorkloadAuthorization, resolveWorkloadFor } from './workload-authorization.ts';
import type {
  ExternalIdentityWorkloadAuthenticationError,
  ExternalIdentityWorkloadAuthorizationInput,
  ExternalIdentityWorkloadForbiddenError,
  ExternalIdentityWorkloadGrantInput,
  ExternalIdentityWorkloadRateLimitedError,
  ExternalIdentityWorkloadUnavailableError,
} from './workload-authorization.ts';

export { externalIdentityWorkloadAuthorizationLive } from './workload-authorization.ts';

type ExternalIdentityFailureCode = ExternalIdentityFailure['code'];
export { ExternalIdentityHttpConfigurationSchema, ExternalIdentityHttpConfigurationService } from './configuration.ts';
export type { ExternalIdentityHttpConfiguration } from './configuration.ts';
export { ExternalIdentityWorkloadAuthorization } from './workload-authorization.ts';

type ExternalIdentityProblem =
  | Schema.Schema.Type<typeof ExternalIdentityConflictProblemSchema>
  | Schema.Schema.Type<typeof ExternalIdentityForbiddenProblemSchema>
  | Schema.Schema.Type<typeof ExternalIdentityIneligibleProblemSchema>
  | Schema.Schema.Type<typeof ExternalIdentityInternalProblemSchema>
  | Schema.Schema.Type<typeof ExternalIdentityInvalidProblemSchema>
  | Schema.Schema.Type<typeof ExternalIdentityNotFoundProblemSchema>
  | Schema.Schema.Type<typeof ExternalIdentityThrottledProblemSchema>
  | Schema.Schema.Type<typeof ExternalIdentityUnauthorizedProblemSchema>
  | Schema.Schema.Type<typeof ExternalIdentityUnavailableProblemSchema>
  | Schema.Schema.Type<typeof GatewayReloadRequiredProblemSchema>;

const problem = <Tag extends string, Status extends number>(
  _tag: Tag,
  status: Status,
  detail: string,
  title: string,
  type: string,
) => ({ _tag, detail, status, title, type });

const CORRELATION_ID_HEADER = 'x-correlation-id';
const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
const missingAuthorization = Option.none<string>().pipe(Option.getOrUndefined, Redacted.make);
const missingTraceId = Option.getOrUndefined(Option.none<string>());
const ExternalIdentityHttpHeadersSchema = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Undefined]));
type ExternalIdentityHttpHeaders = Schema.Schema.Type<typeof ExternalIdentityHttpHeadersSchema>;

const invalidProblem = (detail = 'The external identity request is invalid') =>
  problem(
    'ExternalIdentityInvalidProblem',
    400,
    detail,
    'External identity request is invalid',
    'https://ontos.dev/problems/external-identity-invalid',
  );
const unauthorizedProblem = (detail = 'The external identity workload is not authenticated') =>
  problem(
    'ExternalIdentityUnauthorizedProblem',
    401,
    detail,
    'External identity workload authentication is required',
    'https://ontos.dev/problems/external-identity-unauthorized',
  );
const forbiddenProblem = (detail = 'The workload is not authorized for this external identity operation') =>
  problem(
    'ExternalIdentityForbiddenProblem',
    403,
    detail,
    'External identity operation is forbidden',
    'https://ontos.dev/problems/external-identity-forbidden',
  );
const workloadForbiddenProblem = (detail?: string) => ({ ...forbiddenProblem(detail), refusal: 'workload' as const });
const notFoundProblem = (detail = 'The external identity binding was not found') =>
  problem(
    'ExternalIdentityNotFoundProblem',
    404,
    detail,
    'External identity binding was not found',
    'https://ontos.dev/problems/external-identity-not-found',
  );
const conflictProblem = (detail = 'The external identity binding conflicts with its current state') =>
  problem(
    'ExternalIdentityConflictProblem',
    409,
    detail,
    'External identity binding conflict',
    'https://ontos.dev/problems/external-identity-conflict',
  );
const ineligibleProblem = (detail = 'The external identity operation is ineligible') =>
  problem(
    'ExternalIdentityIneligibleProblem',
    422,
    detail,
    'External identity operation is ineligible',
    'https://ontos.dev/problems/external-identity-ineligible',
  );
const throttledProblem = (detail = 'The external identity operation is temporarily throttled') =>
  problem(
    'ExternalIdentityThrottledProblem',
    429,
    detail,
    'External identity operation is throttled',
    'https://ontos.dev/problems/external-identity-throttled',
  );
const internalProblem = (detail = 'The external identity service failed unexpectedly') =>
  problem(
    'ExternalIdentityInternalProblem',
    500,
    detail,
    'External identity service error',
    'https://ontos.dev/problems/external-identity-internal',
  );
const unavailableProblem = (detail = 'The external identity service is temporarily unavailable') => ({
  ...problem(
    'ExternalIdentityUnavailableProblem',
    503,
    detail,
    'External identity service is unavailable',
    'https://ontos.dev/problems/external-identity-unavailable',
  ),
  retryable: true as const,
});

const safe = safeExternalIdentityHttpEffect(internalProblem);

const mapLegalEntitySelectionProblem = (
  error: LegalEntitySelectionForbiddenError | LegalEntitySelectionUnavailableError,
): ExternalIdentityProblem =>
  Predicate.isTagged(error, 'LegalEntitySelectionForbiddenError') ? forbiddenProblem() : unavailableProblem();

const mapIdentityCode = (code: ExternalIdentityFailureCode): ExternalIdentityProblem =>
  Match.value(code).pipe(
    Match.when('identity_invalid', () => invalidProblem()),
    Match.when('identity_unusable', () => ineligibleProblem()),
    Match.when('identity_forbidden', () => forbiddenProblem()),
    Match.when('identity_not_found', () => notFoundProblem()),
    Match.when('identity_conflict', () => conflictProblem()),
    Match.when('identity_ineligible', () => ineligibleProblem()),
    Match.when('identity_unavailable', () => unavailableProblem()),
    Match.exhaustive,
  );

const mapActionError = (error: ActionCoreError | ExternalIdentityError): ExternalIdentityProblem => {
  if (Predicate.isTagged(error, 'ExternalIdentityError')) {
    return mapIdentityCode(error.code);
  }
  if (
    Predicate.isTagged(error, 'ActionPayloadValidationError') ||
    Predicate.isTagged(error, 'ActionIdempotencyKeyRequired')
  ) {
    return invalidProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ActionPermissionDenied') || Predicate.isTagged(error, 'ModuleStateDeniedError')) {
    return forbiddenProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ActionPolicyDenied')) {
    return ineligibleProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ActionAlreadyCommitted') || Predicate.isTagged(error, 'ActionRequestHashConflict')) {
    return conflictProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ActionInvocationNotFound')) {
    return notFoundProblem(error.reason);
  }
  if (
    Predicate.isTagged(error, 'ActionPermissionCheckError') ||
    Predicate.isTagged(error, 'ActionPolicyEvaluationError') ||
    Predicate.isTagged(error, 'ActionInvocationPersistenceError') ||
    Predicate.isTagged(error, 'ActionCommitIndeterminate') ||
    Predicate.isTagged(error, 'ActionTransactionError') ||
    Predicate.isTagged(error, 'ModuleStateCheckUnavailableError')
  ) {
    return unavailableProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ActionTrustedContextValidationError')) {
    return unauthorizedProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'OperationAuthenticationRequired')) {
    return unauthorizedProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'OperationContextDenied') || Predicate.isTagged(error, 'OperationContextInvalid')) {
    return forbiddenProblem(error.reason);
  }
  return internalProblem();
};

const mapReadError = (error: ReadCoreError | ExternalIdentityError): ExternalIdentityProblem => {
  if (Predicate.isTagged(error, 'ExternalIdentityError')) {
    return mapIdentityCode(error.code);
  }
  if (Predicate.isTagged(error, 'ReadInputValidationError')) {
    return invalidProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'OperationAuthenticationRequired')) {
    return unauthorizedProblem(error.reason);
  }
  if (
    Predicate.isTagged(error, 'ReadPermissionDenied') ||
    Predicate.isTagged(error, 'ModuleStateDeniedError') ||
    Predicate.isTagged(error, 'OperationContextDenied') ||
    Predicate.isTagged(error, 'OperationContextInvalid')
  ) {
    return forbiddenProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ReadHandlerNotFound')) {
    return notFoundProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ReadPolicyDenied')) {
    return error.httpStatus === 409 ? conflictProblem(error.reason) : ineligibleProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ReadHandlerUnavailable') || Predicate.isTagged(error, 'ReadPermissionUnavailable')) {
    return unavailableProblem(error.reason);
  }
  return internalProblem();
};

const mapWorkloadError = (
  error:
    | ExternalIdentityWorkloadAuthenticationError
    | ExternalIdentityWorkloadForbiddenError
    | ExternalIdentityWorkloadRateLimitedError
    | ExternalIdentityWorkloadUnavailableError,
): ExternalIdentityProblem => {
  if (Predicate.isTagged(error, 'ExternalIdentityWorkloadAuthenticationError')) {
    return unauthorizedProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ExternalIdentityWorkloadForbiddenError')) {
    return workloadForbiddenProblem(error.reason);
  }
  if (Predicate.isTagged(error, 'ExternalIdentityWorkloadRateLimitedError')) {
    return throttledProblem();
  }
  return unavailableProblem(error.reason);
};

const mapAdmissionError = (error: ExternalIdentityFailure): ExternalIdentityProblem => mapIdentityCode(error.code);

/** Records why an admission was refused. Reasons are fixed internal strings, never request data or credentials. */
const logAdmissionRefusal = (failure: ExternalIdentityFailure) =>
  Effect.logWarning('External identity admission refused').pipe(
    Effect.annotateLogs({ code: failure.code, reason: failure.reason }),
  );

const refuseAdmission = <Value, Requirements>(admission: Effect.Effect<Value, ExternalIdentityFailure, Requirements>) =>
  admission.pipe(Effect.tapError(logAdmissionRefusal), Effect.mapError(mapAdmissionError));

const requiredHeader = (
  headers: ExternalIdentityHttpHeaders,
  name: string,
): Effect.Effect<string, ExternalIdentityProblem> => {
  const value = headers[name];
  return value === undefined || value.trim().length === 0
    ? Effect.fail(invalidProblem(`The ${name} header is required`))
    : Effect.succeed(value);
};

/**
 * Core qualifies the namespace of a workload by its own registration (`namespace-authority.ts`). A
 * workload authenticated in the staff namespace reaches another namespace only through a deployment
 * grant, so every caller passes exactly the namespaces its grant check has already admitted.
 */
const grantedNamespaces = (authenticationNamespaceIds: readonly string[]) =>
  Context.make(GrantedProvisioningNamespaces, { authenticationNamespaceIds });

const runBindingRead = (
  principal: TrustedPrincipalContext,
  input: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>,
  audience: string,
  grantedNamespaceIds: readonly string[],
) =>
  Effect.all({ correlation: ExternalIdentityHttpCorrelationId, runtime: ReadRuntime }, { concurrency: 1 }).pipe(
    Effect.flatMap(({ correlation, runtime }) =>
      runtime.runRead({
        audience,
        input,
        principal,
        registration: readPrincipalBinding,
        transport: { correlationId: correlation },
      }),
    ),
    Effect.provideContext(grantedNamespaces(grantedNamespaceIds)),
    Effect.mapError(mapReadError),
  );

const runBindingSubjectRead = (
  principal: TrustedPrincipalContext,
  input: Schema.Schema.Type<typeof bindingSubjectRead.descriptor.inputSchema>,
  audience: string,
) =>
  Effect.all({ correlation: ExternalIdentityHttpCorrelationId, runtime: ReadRuntime }, { concurrency: 1 }).pipe(
    Effect.flatMap(({ correlation, runtime }) =>
      runtime.runRead({
        audience,
        input,
        principal,
        registration: bindingSubjectRead,
        transport: { correlationId: correlation },
      }),
    ),
    Effect.mapError(mapReadError),
  );

const runResolveRead = (
  principal: TrustedPrincipalContext,
  subject: ExternalAuthenticationSubject,
  admission: ExternalIdentityAdmissionContext,
  audience: string,
) =>
  Effect.all({ correlation: ExternalIdentityHttpCorrelationId, runtime: ReadRuntime }, { concurrency: 1 }).pipe(
    Effect.flatMap(({ correlation, runtime }) =>
      runtime.runRead({
        audience,
        input: subject,
        principal,
        registration: resolveExternalSubjectRead,
        transport: { correlationId: correlation },
      }),
    ),
    Effect.provideContext(Context.make(ExternalIdentityAdmission, admission)),
    Effect.tapError((refusal) =>
      Predicate.isTagged(refusal, 'ExternalIdentityError')
        ? Effect.void
        : Effect.logWarning('External identity resolve read refused').pipe(Effect.annotateLogs({ tag: refusal._tag })),
    ),
    Effect.mapError(mapReadError),
  );

const subjectFromPayload = (
  payload: Pick<ExternalAuthenticationSubject, 'authenticationNamespaceId' | 'providerSubjectId' | 'subjectType'>,
): ExternalAuthenticationSubject => ({
  authenticationNamespaceId: payload.authenticationNamespaceId,
  providerSubjectId: payload.providerSubjectId,
  subjectType: payload.subjectType,
});

/**
 * A binding-id lookup learns the binding's namespace only from the read itself, so it may see
 * exactly the namespaces the deployment grants this workload for the operation; the caller then
 * checks the grant again against the namespace the binding actually lives in.
 */
const requireBinding = (
  principal: TrustedPrincipalContext,
  authBindingId: Schema.Schema.Type<typeof AuthBindingIdSchema>,
  audience: string,
  operation: ExternalIdentityWorkloadOperation,
) =>
  ExternalIdentityWorkloadAuthorization.pipe(
    Effect.flatMap((authorization) => authorization.grantedNamespaces(principal, operation)),
    Effect.mapError(mapWorkloadError),
    Effect.flatMap((grantedNamespaceIds) =>
      runBindingRead(principal, { authBindingId, lookup: 'binding' }, audience, grantedNamespaceIds),
    ),
    Effect.catchIf(Predicate.isTagged('ExternalIdentityForbiddenProblem'), () => Effect.fail(notFoundProblem())),
    Effect.filterOrFail(
      (result) => result.outcome === 'FOUND',
      () => notFoundProblem(),
    ),
  );

const hideForbiddenBinding = (error: ExternalIdentityProblem): ExternalIdentityProblem =>
  Predicate.isTagged(error, 'ExternalIdentityForbiddenProblem') ? notFoundProblem() : error;

/**
 * A subject read is decided before the subject is queried, so its refusal on the customer-context route is the
 * workload's and tells nothing about the customer.
 */
const asWorkloadRefusal = (error: ExternalIdentityProblem): ExternalIdentityProblem =>
  Predicate.isTagged(error, 'ExternalIdentityForbiddenProblem') ? workloadForbiddenProblem(error.detail) : error;

const requireSubjectBinding = (
  principal: TrustedPrincipalContext,
  subject: Schema.Schema.Type<typeof ExternalAuthenticationSubjectSchema>,
  audience: string,
  readRefusal = hideForbiddenBinding,
) =>
  // Callers have already checked the workload grant for this subject's exact namespace.
  runBindingRead(principal, { ...subject, lookup: 'subject' }, audience, [subject.authenticationNamespaceId]).pipe(
    Effect.mapError(readRefusal),
    Effect.filterOrFail(
      (result) => result.outcome === 'FOUND',
      () => notFoundProblem(),
    ),
  );

const requireBindingSubject = (
  principal: TrustedPrincipalContext,
  binding: Schema.Schema.Type<typeof ReadPrincipalBindingResultSchema> & { readonly outcome: 'FOUND' },
  audience: string,
) =>
  runBindingSubjectRead(
    principal,
    {
      authBindingId: binding.authBindingId,
      authenticationNamespaceId: binding.authenticationNamespaceId,
    },
    audience,
  ).pipe(Effect.catchIf(Predicate.isTagged('ExternalIdentityForbiddenProblem'), () => Effect.fail(notFoundProblem())));

interface SubjectAdmissionInput {
  readonly audience: string;
  readonly authenticationRef: string;
  readonly subject: ExternalAuthenticationSubject;
  readonly tenantId: string;
}

interface AuthenticationAdmissionInput {
  readonly audience: string;
  readonly authenticationRef: string;
  readonly binding: Schema.Schema.Type<typeof ReadPrincipalBindingResultSchema> & { readonly outcome: 'FOUND' };
  readonly subject: ExternalAuthenticationSubject;
  readonly tenantId: string;
}

const nextAdmissionUuid = (crypto: SecureRandom.SecureRandom['Service']) => crypto.uuidV4();

const makeSubjectAdmission = Effect.fn('ExternalIdentityHttp.makeSubjectAdmission')(function* makeSubjectAdmission(
  input: SubjectAdmissionInput,
) {
  const decodedTenantId = yield* Schema.decodeEffect(TenantIdSchema)(input.tenantId).pipe(
    Effect.mapError((error) =>
      externalIdentityFailure('identity_invalid', 'The workload tenant identifier is malformed', error),
    ),
  );
  const crypto = yield* SecureRandom.SecureRandom;
  const match = {
    audience: input.audience,
    authContextRef: input.authenticationRef,
    authenticationNamespaceId: input.subject.authenticationNamespaceId,
    nonce: yield* nextAdmissionUuid(crypto),
    operationRef: yield* nextAdmissionUuid(crypto),
    providerSubjectId: input.subject.providerSubjectId,
    subjectType: input.subject.subjectType,
    tenantId: decodedTenantId,
  };
  const service = yield* TrustedExternalSubjectAdmissionService;
  const admission = yield* service.admit(match);
  return { admission, match: { expected: match, kind: 'subject' as const } };
});

const makeAuthenticationAdmission = Effect.fn('ExternalIdentityHttp.makeAuthenticationAdmission')(
  function* makeAuthenticationAdmission(input: AuthenticationAdmissionInput) {
    const decodedTenantId = yield* Schema.decodeEffect(TenantIdSchema)(input.tenantId).pipe(
      Effect.mapError((error) =>
        externalIdentityFailure('identity_invalid', 'The workload tenant identifier is malformed', error),
      ),
    );
    const crypto = yield* SecureRandom.SecureRandom;
    const expected = {
      audience: input.audience,
      authBindingId: input.binding.authBindingId,
      authContextRef: input.authenticationRef,
      authenticationNamespaceId: input.subject.authenticationNamespaceId,
      bindingRevision: input.binding.bindingRevision,
      nonce: yield* nextAdmissionUuid(crypto),
      operationRef: yield* nextAdmissionUuid(crypto),
      principalId: input.binding.principalId,
      subjectType: input.subject.subjectType,
      tenantId: decodedTenantId,
    };
    const service = yield* TrustedAuthenticationAdmissionService;
    const admission = yield* service.verify(expected);
    return {
      admission,
      match: {
        expected: {
          audience: input.audience,
          authBindingId: expected.authBindingId,
          authContextRef: expected.authContextRef,
          authenticationNamespaceId: expected.authenticationNamespaceId,
          bindingRevision: expected.bindingRevision,
          nonce: expected.nonce,
          operationRef: expected.operationRef,
          principalId: expected.principalId,
          tenantId: expected.tenantId,
        },
        kind: 'authentication' as const,
      },
    };
  },
);

const runReserveAction = (
  principal: TrustedPrincipalContext,
  payload: Schema.Schema.Type<typeof ReservePrincipalBindingRequestSchema>,
  idempotencyKey: string,
  audience: string,
  admission: ExternalIdentityAdmissionContext,
) =>
  ExternalIdentityHttpCorrelationId.pipe(
    Effect.flatMap((correlation) =>
      Effect.provideContext(
        runGovernedActionHttp({
          audience,
          endpointHeaders: { idempotencyKey, traceId: missingTraceId },
          internalProblem,
          invalidCorrelationProblem: invalidProblem,
          mapError: mapActionError,
          payload: payload.reservation,
          principal: { authenticate: () => Effect.succeed(principal) },
          registration: reservePrincipalBindingAction,
          requestHeaders: { authorization: missingAuthorization, [CORRELATION_ID_HEADER]: correlation },
        }),
        Context.add(
          grantedNamespaces([payload.reservation.authenticationNamespaceId]),
          ExternalIdentityAdmission,
          admission,
        ),
      ),
    ),
  );

const runActivateAction = (
  principal: TrustedPrincipalContext,
  payload: Schema.Schema.Type<typeof ActivatePrincipalBindingRequestSchema>,
  idempotencyKey: string,
  audience: string,
  admission: ExternalIdentityAdmissionContext,
  grantedNamespaceId: string,
) =>
  ExternalIdentityHttpCorrelationId.pipe(
    Effect.flatMap((correlation) =>
      Effect.provideContext(
        runGovernedActionHttp({
          audience,
          endpointHeaders: { idempotencyKey, traceId: missingTraceId },
          internalProblem,
          invalidCorrelationProblem: invalidProblem,
          mapError: mapActionError,
          payload: payload.activation,
          principal: { authenticate: () => Effect.succeed(principal) },
          registration: activatePrincipalBindingAction,
          requestHeaders: { authorization: missingAuthorization, [CORRELATION_ID_HEADER]: correlation },
        }),
        Context.add(grantedNamespaces([grantedNamespaceId]), ExternalIdentityAdmission, admission),
      ),
    ),
  );

const statusAction = (
  principal: TrustedPrincipalContext,
  payload: Schema.Schema.Type<typeof ChangePrincipalBindingStatusRequestSchema>,
  idempotencyKey: string,
  audience: string,
  correlation: string,
) =>
  runGovernedActionHttp({
    audience,
    endpointHeaders: { idempotencyKey, traceId: missingTraceId },
    internalProblem,
    invalidCorrelationProblem: invalidProblem,
    mapError: mapActionError,
    payload: payload.change,
    principal: { authenticate: () => Effect.succeed(principal) },
    registration: changePrincipalBindingStatusAction,
    requestHeaders: { authorization: missingAuthorization, [CORRELATION_ID_HEADER]: correlation },
  });

const runStatusAction = (
  principal: TrustedPrincipalContext,
  payload: Schema.Schema.Type<typeof ChangePrincipalBindingStatusRequestSchema>,
  idempotencyKey: string,
  audience: string,
  admission: ExternalIdentityAdmissionContext | undefined,
) =>
  ExternalIdentityHttpCorrelationId.pipe(
    Effect.flatMap((correlation) =>
      admission === undefined
        ? statusAction(principal, payload, idempotencyKey, audience, correlation)
        : Effect.provideContext(
            statusAction(principal, payload, idempotencyKey, audience, correlation),
            Context.make(ExternalIdentityAdmission, admission),
          ),
    ),
  );

const authenticateWorkloadPrincipal = (apiKey: Redacted.Redacted<string | undefined>) =>
  ExternalIdentityWorkloadAuthorization.pipe(
    Effect.flatMap((authorization) => authorization.authenticate(apiKey)),
    Effect.mapError(mapWorkloadError),
  );

const requireWorkload = (input: ExternalIdentityWorkloadAuthorizationInput) =>
  ExternalIdentityWorkloadAuthorization.pipe(
    Effect.flatMap((authorization) => authorization.authorize(input)),
    Effect.mapError(mapWorkloadError),
  );

const requireWorkloadGrant = (principal: TrustedPrincipalContext, input: ExternalIdentityWorkloadGrantInput) =>
  ExternalIdentityWorkloadAuthorization.pipe(
    Effect.flatMap((authorization) => authorization.authorizePrincipal(principal, input)),
    Effect.mapError(mapWorkloadError),
  );

const requireBindingWorkloadGrant = (
  principal: TrustedPrincipalContext,
  operation: ExternalIdentityWorkloadOperation,
  authenticationNamespaceId: string,
) =>
  requireWorkloadGrant(principal, { operation, targetAuthenticationNamespaceId: authenticationNamespaceId }).pipe(
    // A binding-id request must not disclose whether an inaccessible binding exists.
    Effect.catchIf(Predicate.isTagged('ExternalIdentityForbiddenProblem'), () => Effect.fail(notFoundProblem())),
  );

const reloadRequiredProblem = (): Schema.Schema.Type<typeof GatewayReloadRequiredProblemSchema> => ({
  ...problem(
    'GatewayReloadRequiredProblem',
    409,
    'The requested release is no longer admitted. Reload to continue.',
    'Reload required',
    'https://ontos.dev/problems/gateway-reload-required',
  ),
  reloadRequired: true,
});

const mapChannelClientError = (error: GatewayDelegationError): ExternalIdentityProblem =>
  Match.value(error.code).pipe(
    Match.when('authentication_required', () => unauthorizedProblem('The channel client is not authenticated')),
    Match.when('forbidden', () => workloadForbiddenProblem()),
    Match.when('reload_required', () => reloadRequiredProblem()),
    Match.whenOr('module_not_installed', 'unavailable', () => unavailableProblem()),
    Match.exhaustive,
  );

const captureExternalIdentityRelease = Effect.fn('ExternalIdentityHttp.captureRelease')(
  function* captureExternalIdentityReleaseEffect(compositionRevision: string) {
    const authority = yield* ShellInstalledModuleCatalog;
    const catalog = yield* authority.load.pipe(
      Effect.catchTags({
        InstalledModuleCatalogUnavailableError: () => Effect.fail(unavailableProblem()),
      }),
    );
    if (
      catalog.composition.revision !== compositionRevision ||
      catalog.composition.shell.deployment.appId !== ultramodernDeliveryUnit.appId ||
      catalog.composition.shell.deployment.buildMarker !== ultramodernDeliveryUnit.buildMarker
    ) {
      return yield* Effect.fail(reloadRequiredProblem());
    }
    return catalog.composition.revision;
  },
);

const recoverGatewayIssuerError = (error: GatewayIssuerError): ExternalIdentityProblem => {
  if (error.code === 'gateway_revision_unsupported') {
    return reloadRequiredProblem();
  }
  return error.code === 'gateway_audience_invalid'
    ? invalidProblem('The requested gateway audience is not available')
    : unavailableProblem('The gateway assertion issuer is unavailable');
};

interface ExternalIdentityHandlerRequest {
  readonly headers: ExternalIdentityHttpHeaders;
}

interface ReservePrincipalBindingHandlerInput {
  readonly payload: Schema.Schema.Type<typeof ReservePrincipalBindingRequestSchema>;
  readonly request: ExternalIdentityHandlerRequest;
}

interface ActivatePrincipalBindingHandlerInput {
  readonly payload: Schema.Schema.Type<typeof ActivatePrincipalBindingRequestSchema>;
  readonly request: ExternalIdentityHandlerRequest;
}

interface ChangePrincipalBindingStatusHandlerInput {
  readonly payload: Schema.Schema.Type<typeof ChangePrincipalBindingStatusRequestSchema>;
  readonly request: ExternalIdentityHandlerRequest;
}

interface ReadPrincipalBindingHandlerInput {
  readonly payload: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>;
  readonly request: ExternalIdentityHandlerRequest;
}

interface ResolveExternalSubjectHandlerInput {
  readonly payload: Schema.Schema.Type<typeof ResolveExternalSubjectRequestSchema>;
  readonly request: ExternalIdentityHandlerRequest;
}

interface IssueExternalGatewayContextHandlerInput {
  readonly payload: Schema.Schema.Type<typeof ExternalGatewayContextRequestSchema>;
  readonly request: ExternalIdentityHandlerRequest;
}

const reservePrincipalBindingHandler = Effect.fn('ExternalIdentityHttp.reservePrincipalBinding')(
  ({ payload, request }: ReservePrincipalBindingHandlerInput) =>
    safe(
      Effect.gen(function* reservePrincipalBindingHttp() {
        const compositionRevision = yield* captureExternalIdentityRelease(payload.compositionRevision);
        const requestCorrelation = yield* requiredHeader(request.headers, CORRELATION_ID_HEADER);
        const idempotencyKey = yield* requiredHeader(request.headers, IDEMPOTENCY_KEY_HEADER);
        return yield* provideExternalIdentityHttpCorrelation(
          requestCorrelation,
          Effect.gen(function* reservePrincipalBindingHandlerBody() {
            const principal = yield* requireWorkload({
              apiKey: Redacted.make(request.headers['x-api-key']),
              operation: 'reserve',
              targetAuthenticationNamespaceId: payload.reservation.authenticationNamespaceId,
            });
            const configuration = yield* ExternalIdentityHttpConfigurationService;
            const admission = yield* provideExternalIdentityHttpWorkload(
              {
                authenticationRef: payload.authenticationRef,
                compositionRevision,
                operation: 'reserve',
                principal,
                providerSubjectId: payload.reservation.providerSubjectId,
                targetAuthenticationNamespaceId: payload.reservation.authenticationNamespaceId,
              },
              makeSubjectAdmission({
                audience: configuration.providerEndpointAudience,
                authenticationRef: payload.authenticationRef,
                subject: payload.reservation,
                tenantId: principal.tenantId,
              }).pipe(refuseAdmission),
            );
            return yield* runReserveAction(
              principal,
              payload,
              idempotencyKey,
              ultramodernDeliveryUnit.appId,
              admission,
            );
          }),
        );
      }),
    ),
);

const activatePrincipalBindingHandler = Effect.fn('ExternalIdentityHttp.activatePrincipalBinding')(
  ({ payload, request }: ActivatePrincipalBindingHandlerInput) =>
    safe(
      Effect.gen(function* activatePrincipalBindingHttp() {
        const compositionRevision = yield* captureExternalIdentityRelease(payload.compositionRevision);
        const requestCorrelation = yield* requiredHeader(request.headers, CORRELATION_ID_HEADER);
        const idempotencyKey = yield* requiredHeader(request.headers, IDEMPOTENCY_KEY_HEADER);
        return yield* provideExternalIdentityHttpCorrelation(
          requestCorrelation,
          Effect.gen(function* activatePrincipalBindingHandlerBody() {
            const principal = yield* authenticateWorkloadPrincipal(Redacted.make(request.headers['x-api-key']));
            const configuration = yield* ExternalIdentityHttpConfigurationService;
            const binding = yield* requireBinding(
              principal,
              payload.activation.authBindingId,
              ultramodernDeliveryUnit.appId,
              'activate',
            );
            yield* requireBindingWorkloadGrant(principal, 'activate', binding.authenticationNamespaceId);
            const subject = yield* requireBindingSubject(principal, binding, ultramodernDeliveryUnit.appId);
            const admission = yield* provideExternalIdentityHttpWorkload(
              {
                authenticationRef: payload.authenticationRef,
                binding: {
                  authBindingId: binding.authBindingId,
                  bindingRevision: binding.bindingRevision,
                  principalId: binding.principalId,
                },
                compositionRevision,
                operation: 'activate',
                principal,
                providerSubjectId: subject.providerSubjectId,
                targetAuthenticationNamespaceId: binding.authenticationNamespaceId,
              },
              makeSubjectAdmission({
                audience: configuration.providerEndpointAudience,
                authenticationRef: payload.authenticationRef,
                subject,
                tenantId: principal.tenantId,
              }).pipe(refuseAdmission),
            );
            return yield* runActivateAction(
              principal,
              payload,
              idempotencyKey,
              ultramodernDeliveryUnit.appId,
              admission,
              binding.authenticationNamespaceId,
            );
          }),
        );
      }),
    ),
);

const changePrincipalBindingStatusHandler = Effect.fn('ExternalIdentityHttp.changePrincipalBindingStatus')(
  ({ payload, request }: ChangePrincipalBindingStatusHandlerInput) =>
    safe(
      Effect.gen(function* changePrincipalBindingStatusHttp() {
        const compositionRevision = yield* captureExternalIdentityRelease(payload.compositionRevision);
        const requestCorrelation = yield* requiredHeader(request.headers, CORRELATION_ID_HEADER);
        const idempotencyKey = yield* requiredHeader(request.headers, IDEMPOTENCY_KEY_HEADER);
        return yield* provideExternalIdentityHttpCorrelation(
          requestCorrelation,
          Effect.gen(function* changePrincipalBindingStatusHandlerBody() {
            const principal = yield* authenticateWorkloadPrincipal(Redacted.make(request.headers['x-api-key']));
            const configuration = yield* ExternalIdentityHttpConfigurationService;
            const binding = yield* requireBinding(
              principal,
              payload.change.authBindingId,
              ultramodernDeliveryUnit.appId,
              'status',
            );
            yield* requireBindingWorkloadGrant(principal, 'status', binding.authenticationNamespaceId);
            let admission: ExternalIdentityAdmissionContext | undefined;
            if (payload.change.requestedStatus === 'active') {
              const { authenticationRef } = payload;
              if (authenticationRef === undefined) {
                return yield* Effect.fail(invalidProblem('Re-enabling a binding requires an authenticationRef'));
              }
              const subject = yield* requireBindingSubject(principal, binding, ultramodernDeliveryUnit.appId);
              admission = yield* provideExternalIdentityHttpWorkload(
                {
                  authenticationRef,
                  binding: {
                    authBindingId: binding.authBindingId,
                    bindingRevision: binding.bindingRevision,
                    principalId: binding.principalId,
                  },
                  compositionRevision,
                  operation: 'status',
                  principal,
                  providerSubjectId: subject.providerSubjectId,
                  targetAuthenticationNamespaceId: binding.authenticationNamespaceId,
                },
                makeSubjectAdmission({
                  audience: configuration.providerEndpointAudience,
                  authenticationRef,
                  subject,
                  tenantId: principal.tenantId,
                }).pipe(refuseAdmission),
              );
            }
            return yield* runStatusAction(principal, payload, idempotencyKey, ultramodernDeliveryUnit.appId, admission);
          }),
        );
      }),
    ),
);

const readPrincipalBindingHandler = Effect.fn('ExternalIdentityHttp.readPrincipalBinding')(
  ({ payload, request }: ReadPrincipalBindingHandlerInput) =>
    safe(
      Effect.gen(function* readPrincipalBindingHttp() {
        const requestCorrelation = yield* requiredHeader(request.headers, CORRELATION_ID_HEADER);
        return yield* provideExternalIdentityHttpCorrelation(
          requestCorrelation,
          Effect.gen(function* readPrincipalBindingHandlerBody() {
            const apiKey = Redacted.make(request.headers['x-api-key']);
            const principal = yield* authenticateWorkloadPrincipal(apiKey);
            if (payload.lookup === 'binding') {
              const binding = yield* requireBinding(
                principal,
                payload.authBindingId,
                ultramodernDeliveryUnit.appId,
                'read',
              );
              yield* requireBindingWorkloadGrant(principal, 'read', binding.authenticationNamespaceId);
              return binding;
            }
            yield* requireWorkloadGrant(principal, {
              operation: 'read',
              targetAuthenticationNamespaceId: payload.authenticationNamespaceId,
            });
            return yield* runBindingRead(principal, payload, ultramodernDeliveryUnit.appId, [
              payload.authenticationNamespaceId,
            ]);
          }),
        );
      }),
    ),
);

const resolveExternalSubjectHandler = Effect.fn('ExternalIdentityHttp.resolveExternalSubject')(
  ({ payload, request }: ResolveExternalSubjectHandlerInput) =>
    safe(
      Effect.gen(function* resolveExternalSubjectHttp() {
        const compositionRevision = yield* captureExternalIdentityRelease(payload.compositionRevision);
        const requestCorrelation = yield* requiredHeader(request.headers, CORRELATION_ID_HEADER);
        return yield* provideExternalIdentityHttpCorrelation(
          requestCorrelation,
          Effect.gen(function* resolveExternalSubjectHandlerBody() {
            const subject = subjectFromPayload(payload);
            const principal = yield* requireWorkload({
              apiKey: Redacted.make(request.headers['x-api-key']),
              operation: 'resolve',
              targetAuthenticationNamespaceId: payload.authenticationNamespaceId,
            });
            const configuration = yield* ExternalIdentityHttpConfigurationService;
            const workload = resolveWorkloadFor(principal, subject.authenticationNamespaceId, configuration);
            if (workload === undefined) {
              return yield* Effect.fail(forbiddenProblem());
            }
            if (workload === 'core.identity-resolver') {
              const runtime = yield* ReadRuntime;
              return yield* runtime
                .runRead({
                  audience: ultramodernDeliveryUnit.appId,
                  input: { ...subject, sessionRef: payload.authenticationRef },
                  principal,
                  registration: resolveSessionSubjectRead,
                  transport: { correlationId: requestCorrelation },
                })
                .pipe(
                  Effect.provideContext(Context.make(SessionSubjectRevision, compositionRevision)),
                  Effect.mapError(mapReadError),
                );
            }
            const binding = yield* requireSubjectBinding(principal, subject, ultramodernDeliveryUnit.appId);
            const admission = yield* provideExternalIdentityHttpWorkload(
              {
                authenticationRef: payload.authenticationRef,
                binding: {
                  authBindingId: binding.authBindingId,
                  bindingRevision: binding.bindingRevision,
                  principalId: binding.principalId,
                },
                compositionRevision,
                operation: 'resolve',
                principal,
                providerSubjectId: subject.providerSubjectId,
                targetAuthenticationNamespaceId: payload.authenticationNamespaceId,
              },
              makeAuthenticationAdmission({
                audience: configuration.providerEndpointAudience,
                authenticationRef: payload.authenticationRef,
                binding,
                subject,
                tenantId: principal.tenantId,
              }).pipe(refuseAdmission),
            );
            return yield* runResolveRead(principal, subject, admission, ultramodernDeliveryUnit.appId);
          }),
        );
      }),
    ),
);

interface GatewayContextWorkload {
  readonly principal: TrustedPrincipalContext;
  readonly trustedStorefrontId?: string;
}

/**
 * Who asks for a customer context: a granted service workload by its own key, or the storefront client whose access
 * token the Commerce Storefront API presents, which then also fixes the company and the trusted Storefront.
 */
const requireGatewayContextWorkload = Effect.fn('ExternalIdentityHttp.requireGatewayContextWorkload')(
  function* requireGatewayContextWorkload(
    payload: Schema.Schema.Type<typeof ExternalGatewayContextRequestSchema>,
    apiKey: Redacted.Redacted<string | undefined>,
    compositionRevision: string,
  ): Effect.fn.Return<
    GatewayContextWorkload,
    ExternalIdentityProblem,
    Effect.Services<ReturnType<typeof requireWorkload> | ReturnType<typeof admitChannelClient>>
  > {
    const grant = {
      operation: 'gateway-context',
      targetAudience: payload.audience,
      targetAuthenticationNamespaceId: payload.authenticationNamespaceId,
    } as const;
    if (payload.channelClient === undefined) {
      return { principal: yield* requireWorkload({ ...grant, apiKey }) };
    }
    if (payload.legalEntityId === undefined) {
      return yield* Effect.fail(invalidProblem('A channel client request must name its Selling Legal Entity'));
    }
    const channel = yield* admitChannelClient({
      apiKey,
      channelClient: payload.channelClient,
      compositionRevision,
      legalEntityId: payload.legalEntityId,
    }).pipe(Effect.mapError(mapChannelClientError));
    return {
      principal: yield* requireWorkloadGrant(channel.principal, grant),
      trustedStorefrontId: channel.trustedStorefrontId,
    };
  },
);

/**
 * A customer context restricted to one owner operation (ADR-0034 amendment of 8 December 2026): asked only through a
 * storefront channel client, for the operation's own audience, by a Commerce portal session. Anything else naming an
 * operation is invalid; a request naming none keeps every check it had.
 */
const operationRestrictionIsAdmissible = (
  payload: Schema.Schema.Type<typeof ExternalGatewayContextRequestSchema>,
): boolean =>
  payload.operation === undefined ||
  (payload.channelClient !== undefined &&
    payload.legalEntityId !== undefined &&
    payload.audience === INVITATION_ACCEPTANCE_GATEWAY_AUDIENCE &&
    payload.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID &&
    payload.subjectType === 'user');

const issueExternalGatewayContextHandler = Effect.fn('ExternalIdentityHttp.issueExternalGatewayContext')(
  ({ payload, request }: IssueExternalGatewayContextHandlerInput) =>
    safe(
      Effect.gen(function* issueExternalGatewayContextHttp() {
        const compositionRevision = yield* captureExternalIdentityRelease(payload.compositionRevision);
        const requestCorrelation = yield* requiredHeader(request.headers, CORRELATION_ID_HEADER);
        return yield* provideExternalIdentityHttpCorrelation(
          requestCorrelation,
          Effect.gen(function* issueExternalGatewayContextHandlerBody() {
            if (!operationRestrictionIsAdmissible(payload)) {
              return yield* Effect.fail(invalidProblem('This customer context cannot be restricted to that operation'));
            }
            const subject = subjectFromPayload(payload);
            const { principal, trustedStorefrontId } = yield* requireGatewayContextWorkload(
              payload,
              Redacted.make(request.headers['x-api-key']),
              compositionRevision,
            );
            const binding = yield* requireSubjectBinding(
              principal,
              subject,
              ultramodernDeliveryUnit.appId,
              asWorkloadRefusal,
            );
            const admission = yield* provideExternalIdentityHttpWorkload(
              {
                authenticationRef: payload.authenticationRef,
                binding: {
                  authBindingId: binding.authBindingId,
                  bindingRevision: binding.bindingRevision,
                  principalId: binding.principalId,
                },
                compositionRevision,
                operation: 'gateway-context',
                principal,
                providerSubjectId: subject.providerSubjectId,
                sessionCredential: payload.sessionCredential,
                targetAudience: payload.audience,
                targetAuthenticationNamespaceId: payload.authenticationNamespaceId,
              },
              makeAuthenticationAdmission({
                audience: payload.audience,
                authenticationRef: payload.authenticationRef,
                binding,
                subject,
                tenantId: principal.tenantId,
              }).pipe(refuseAdmission),
            );
            const resolved = yield* runResolveRead(principal, subject, admission, ultramodernDeliveryUnit.appId).pipe(
              Effect.mapError(asWorkloadRefusal),
            );
            let legalEntityId: typeof principal.legalEntityId;
            if (payload.legalEntityId !== undefined) {
              // Restricted to the one operation, the company is only checked to be active: the person may hold no
              // portal role there yet. Every other context still needs one.
              const validateCompany =
                payload.operation === undefined ? validateAuthorizedLegalEntity : validateActiveLegalEntity;
              const selected = yield* validateCompany({
                legalEntityId: payload.legalEntityId,
                scope: {
                  authBindingId: resolved.authBindingId,
                  authContextRef: payload.authenticationRef,
                  authenticationNamespaceId: resolved.authenticationNamespaceId,
                  authMethod: 'session',
                  correlationId: requestCorrelation,
                  principalId: resolved.principalId,
                  tenantId: resolved.tenantId,
                },
              }).pipe(Effect.mapError(mapLegalEntitySelectionProblem));
              const { legalEntityId: selectedLegalEntityId } = selected;
              legalEntityId = selectedLegalEntityId;
            }
            const gatewayPrincipalBase: TrustedPrincipalContext = {
              authBindingId: resolved.authBindingId,
              authContextRef: payload.authenticationRef,
              authenticationNamespaceId: resolved.authenticationNamespaceId,
              authMethod: 'session',
              principalId: resolved.principalId,
              tenantId: resolved.tenantId,
            };
            const scopedPrincipal: TrustedPrincipalContext =
              legalEntityId === undefined ? gatewayPrincipalBase : { ...gatewayPrincipalBase, legalEntityId };
            // Only the admitted access token sets the trusted Storefront; the request cannot name one.
            const gatewayPrincipal: TrustedPrincipalContext =
              trustedStorefrontId === undefined ? scopedPrincipal : { ...scopedPrincipal, trustedStorefrontId };
            const validatedGatewayPrincipal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)(
              gatewayPrincipal,
            ).pipe(Effect.orDie);
            const issuance =
              payload.operation === undefined
                ? issueGatewayContextAssertion({
                    audience: payload.audience,
                    compositionRevision,
                    principal: validatedGatewayPrincipal,
                  })
                : issueOperationRestrictedGatewayContextAssertion({
                    audience: payload.audience,
                    compositionRevision,
                    operation: payload.operation,
                    principal: validatedGatewayPrincipal,
                  });
            return yield* issuance.pipe(Effect.mapError(recoverGatewayIssuerError));
          }),
        );
      }),
    ),
);

const buildExternalIdentityHandlers = (handlers: HttpApiBuilder.Handlers.FromGroup<typeof ExternalIdentityApiGroup>) =>
  handlers
    .handle('reservePrincipalBinding', reservePrincipalBindingHandler)
    .handle('activatePrincipalBinding', activatePrincipalBindingHandler)
    .handle('changePrincipalBindingStatus', changePrincipalBindingStatusHandler)
    .handle('readPrincipalBinding', readPrincipalBindingHandler)
    .handle('resolveExternalSubject', resolveExternalSubjectHandler)
    .handle('issueExternalGatewayContext', issueExternalGatewayContextHandler);

const externalIdentityStandaloneApiGroupLive = HttpApiBuilder.group(
  ExternalIdentityApi,
  'externalIdentity',
  buildExternalIdentityHandlers,
);

/** Shell-owned group layer with a concrete handler chain proven by the native
 * strict Effect API boundary analyzer. */
export const externalIdentityGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'externalIdentity', (handlers) =>
  handlers
    .handle('reservePrincipalBinding', reservePrincipalBindingHandler)
    .handle('activatePrincipalBinding', activatePrincipalBindingHandler)
    .handle('changePrincipalBindingStatus', changePrincipalBindingStatusHandler)
    .handle('readPrincipalBinding', readPrincipalBindingHandler)
    .handle('resolveExternalSubject', resolveExternalSubjectHandler)
    .handle('issueExternalGatewayContext', issueExternalGatewayContextHandler),
);
export const externalIdentityStandaloneGroupLive = externalIdentityStandaloneApiGroupLive;
