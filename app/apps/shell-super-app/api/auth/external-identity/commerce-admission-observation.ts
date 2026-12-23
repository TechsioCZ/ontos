import { SessionSubjectVerifier } from '@app/core-runtime';
import type { SessionSubjectVerification } from '@app/core-runtime';
import { ShellInstalledModuleCatalog } from '../../modules/installed-module-catalog.ts';
import { GatewayIssuer } from '../gateway-issuer.ts';
import { ExternalIdentityWorkloadAuthorization, resolveWorkloadFor } from './workload-authorization.ts';
import { ExternalIdentityHttpConfigurationService } from './configuration.ts';
import {
  AuthenticationNamespaceRegistry,
  externalIdentityFailure,
  makeAuthenticationNamespaceRegistry,
  TrustedAdmissionObservation,
  makeTrustedExternalSubjectAdmissionService,
} from '@app/core-runtime/auth/external-identity-admission';
import type {
  AuthenticationAdmissionRequest,
  ExternalIdentityFailure,
  ExternalSubjectAdmissionMatch,
  TrustedAdmissionObservationService,
} from '@app/core-runtime/auth/external-identity-admission';
import {
  AuthenticationAdmissionObservationSchema,
  AuthenticationNamespaceRegistrationSchema,
  ExternalSubjectAdmissionObservationSchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import type {
  AuthenticationAdmissionObservation,
  ExternalSubjectAdmissionObservation,
} from '@app/core-runtime/auth/external-identity-contracts';
import {
  COMMERCE_ADMISSION_DEADLINE_MS,
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
} from '@app/commerce-customer-context/portal-auth/contracts';
import {
  COMMERCE_PORTAL_AUTH_VERIFY_OPERATION,
  CommercePortalAuthVerificationRequestSchema,
} from '@app/commerce-customer-context/portal-auth/verification';
import { CommercePortalAuthVerificationClient } from '@app/commerce-customer-context/portal-auth/verification/client';
import { Clock, Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import type { CommerceExternalIdentityConfiguration } from '../commerce-external-identity.ts';
import { DelegatedSessionUnreadable } from './delegated-session-unreadable.ts';
import { DelegatedExternalSessionAuthority } from './delegated-session.ts';
import type { DelegatedSessionQuestion } from './delegated-session.ts';
import {
  SessionSubjectRevision,
  ExternalIdentityHttpWorkloadContext,
  provideExternalIdentityHttpWorkload,
} from './request-context.ts';
import type { ExternalIdentityHttpWorkloadContextValue } from './request-context.ts';

type CommercePortalAuthVerificationClientPort = CommercePortalAuthVerificationClient['Service'];
type CommercePortalAuthVerificationRequest = Schema.Schema.Type<typeof CommercePortalAuthVerificationRequestSchema>;
type VerifyExternalAuthenticationResult = Effect.Success<
  ReturnType<CommercePortalAuthVerificationClient['Service']['verify']>
>;

const invalid = (reason: string, cause?: unknown): ExternalIdentityFailure =>
  externalIdentityFailure('identity_invalid', reason, cause);

const unavailable = (reason: string, cause?: unknown): ExternalIdentityFailure =>
  externalIdentityFailure('identity_unavailable', reason, cause);

const providerUnavailable = (cause: unknown): ExternalIdentityFailure =>
  unavailable('Commerce provider verification transport failed', cause);

const mapProviderResult = (cause: unknown): ExternalIdentityFailure =>
  invalid('Commerce provider verification response is invalid', cause);

const getRequestContext = (): Effect.Effect<ExternalIdentityHttpWorkloadContextValue, ExternalIdentityFailure> =>
  Effect.serviceOption(ExternalIdentityHttpWorkloadContext).pipe(
    Effect.flatMap((context) =>
      Effect.fromOption(context, () => unavailable('The external identity request context is unavailable')),
    ),
  );

const isWorkloadPrincipal = (context: ExternalIdentityHttpWorkloadContextValue): boolean =>
  context.principal.authMethod === 'api_key' && context.principal.impersonatedByPrincipalId === undefined;

const validateSharedContext = (
  context: ExternalIdentityHttpWorkloadContextValue,
  input: {
    readonly audience: string;
    readonly authContextRef: string;
    readonly authenticationNamespaceId: string;
    readonly subjectType: string;
    readonly tenantId: string;
  },
  configuration: CommerceExternalIdentityConfiguration,
): Effect.Effect<void, ExternalIdentityFailure> => {
  if (!isWorkloadPrincipal(context)) {
    return Effect.fail(invalid('The external identity workload principal is not a direct API-key principal'));
  }
  if (context.principal.tenantId !== input.tenantId) {
    return Effect.fail(invalid('The external identity workload tenant changed during admission'));
  }
  if (context.authenticationRef !== input.authContextRef) {
    return Effect.fail(invalid('The external identity authentication reference changed during admission'));
  }
  if (context.providerSubjectId.length === 0) {
    return Effect.fail(invalid('The external identity provider subject is unavailable'));
  }
  if (
    input.authenticationNamespaceId !== configuration.authenticationNamespaceId ||
    input.authenticationNamespaceId !== COMMERCE_AUTHENTICATION_NAMESPACE_ID ||
    input.subjectType !== 'user'
  ) {
    return Effect.fail(invalid('The external identity subject is not a Commerce user'));
  }
  if (context.targetAuthenticationNamespaceId !== input.authenticationNamespaceId) {
    return Effect.fail(invalid('The external identity target namespace changed during admission'));
  }
  if (context.targetAudience !== undefined && context.targetAudience !== input.audience) {
    return Effect.fail(invalid('The external identity target audience changed during admission'));
  }
  if (context.targetAudience === undefined && input.audience !== configuration.providerEndpointAudience) {
    return Effect.fail(invalid('The external identity provider audience changed during admission'));
  }
  return Effect.void;
};

const validateSubjectContext = (
  context: ExternalIdentityHttpWorkloadContextValue,
  input: ExternalSubjectAdmissionMatch,
  configuration: CommerceExternalIdentityConfiguration,
): Effect.Effect<void, ExternalIdentityFailure> =>
  validateSharedContext(context, input, configuration).pipe(
    Effect.flatMap(() =>
      context.operation === 'reserve' || context.operation === 'activate' || context.operation === 'status'
        ? Effect.void
        : Effect.fail(invalid('The external identity operation cannot admit a subject')),
    ),
    Effect.flatMap(() =>
      context.providerSubjectId === input.providerSubjectId
        ? Effect.void
        : Effect.fail(invalid('The external identity provider subject changed during admission')),
    ),
    Effect.flatMap(() => {
      const hasBinding = context.binding !== undefined;
      if (context.operation === 'reserve' && !hasBinding) {
        return Effect.void;
      }
      if ((context.operation === 'activate' || context.operation === 'status') && hasBinding) {
        return Effect.void;
      }
      return Effect.fail(invalid('The external identity binding projection is inconsistent'));
    }),
  );

const validateAuthenticationContext = (
  context: ExternalIdentityHttpWorkloadContextValue,
  input: AuthenticationAdmissionRequest,
  configuration: CommerceExternalIdentityConfiguration,
): Effect.Effect<void, ExternalIdentityFailure> =>
  validateSharedContext(context, input, configuration).pipe(
    Effect.flatMap(() =>
      context.operation === 'resolve' || context.operation === 'gateway-context'
        ? Effect.void
        : Effect.fail(invalid('The external identity operation cannot admit authentication')),
    ),
    Effect.flatMap(() => {
      const { binding } = context;
      if (binding === undefined) {
        return Effect.fail(invalid('The external identity binding projection is unavailable'));
      }
      if (binding.authBindingId !== input.authBindingId || binding.principalId !== input.principalId) {
        return Effect.fail(invalid('The external identity binding changed during admission'));
      }
      if (!Number.isSafeInteger(binding.bindingRevision) || binding.bindingRevision < 1) {
        return Effect.fail(invalid('The external identity binding revision is malformed'));
      }
      // A gateway context acts as the customer, so a session reference alone never admits one.
      if (context.operation === 'gateway-context' && context.sessionCredential === undefined) {
        return Effect.fail(
          externalIdentityFailure('identity_forbidden', 'A customer gateway context requires the session credential'),
        );
      }
      return Effect.void;
    }),
  );

const makeProviderRequest = (input: {
  readonly admission: AuthenticationAdmissionRequest | ExternalSubjectAdmissionMatch;
  readonly configuration: CommerceExternalIdentityConfiguration;
  readonly context: ExternalIdentityHttpWorkloadContextValue;
}): Effect.Effect<CommercePortalAuthVerificationRequest, ExternalIdentityFailure> => {
  const { sessionCredential } = input.context;
  const request = {
    // The request is received by Commerce; the Core audience remains bound in the admission below.
    audience: input.configuration.providerEndpointAudience,
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    nonce: input.admission.nonce,
    operation: COMMERCE_PORTAL_AUTH_VERIFY_OPERATION,
    operationRef: input.admission.operationRef,
    providerSubjectId: input.context.providerSubjectId,
    sessionRef: input.context.authenticationRef,
    subjectType: 'user',
    tenantId: input.admission.tenantId,
  } as const;
  return Schema.decodeEffect(CommercePortalAuthVerificationRequestSchema)(
    sessionCredential === undefined ? request : { ...request, sessionCredential },
  ).pipe(Effect.mapError((cause) => invalid('The Commerce provider request is malformed', cause)));
};

const matchesProviderResult = (
  result: Extract<VerifyExternalAuthenticationResult, { readonly outcome: 'ALLOWED' }>,
  request: CommercePortalAuthVerificationRequest,
): boolean =>
  result.authenticationNamespaceId === request.authenticationNamespaceId &&
  result.providerSubjectId === request.providerSubjectId &&
  result.sessionRef === request.sessionRef &&
  result.subjectType === request.subjectType &&
  result.tenantId === request.tenantId &&
  result.nonce === request.nonce &&
  result.enrollmentAttemptId === request.enrollmentAttemptId;

const observedExpiry = (
  result: VerifyExternalAuthenticationResult,
  deadlineMillis: number,
): Effect.Effect<DateTime.Utc, ExternalIdentityFailure> => {
  const observedAt = DateTime.toEpochMillis(result.observedAt);
  return Number.isFinite(observedAt)
    ? Effect.succeed(DateTime.makeUnsafe(observedAt + deadlineMillis))
    : Effect.fail(invalid('Commerce provider observation time is invalid'));
};

const observeSubjectResult = (
  result: VerifyExternalAuthenticationResult,
  request: CommercePortalAuthVerificationRequest,
  input: ExternalSubjectAdmissionMatch,
): Effect.Effect<ExternalSubjectAdmissionObservation, ExternalIdentityFailure> => {
  if (result.outcome === 'UNAVAILABLE') {
    return Effect.fail(unavailable('Commerce provider verification is unavailable'));
  }
  if (result.outcome === 'REJECTED') {
    return Effect.fail(externalIdentityFailure('identity_forbidden', 'Commerce provider verification was rejected'));
  }
  if (!matchesProviderResult(result, request)) {
    return Effect.fail(invalid('Commerce provider verification did not match the operation'));
  }
  return observedExpiry(result, COMMERCE_ADMISSION_DEADLINE_MS).pipe(
    Effect.flatMap((expiresAt) =>
      Schema.decodeEffect(ExternalSubjectAdmissionObservationSchema)({
        audience: input.audience,
        authContextRef: input.authContextRef,
        authenticationNamespaceId: input.authenticationNamespaceId,
        expiresAt,
        nonce: input.nonce,
        observedAt: result.observedAt,
        operationRef: input.operationRef,
        providerSubjectId: input.providerSubjectId,
        subjectType: input.subjectType,
        tenantId: input.tenantId,
      }),
    ),
    Effect.mapError((cause) => mapProviderResult(cause)),
  );
};

const observeAuthenticationResult = (
  result: VerifyExternalAuthenticationResult,
  request: CommercePortalAuthVerificationRequest,
  input: AuthenticationAdmissionRequest,
  context: ExternalIdentityHttpWorkloadContextValue,
): Effect.Effect<AuthenticationAdmissionObservation, ExternalIdentityFailure> => {
  if (result.outcome === 'UNAVAILABLE') {
    return Effect.fail(unavailable('Commerce provider verification is unavailable'));
  }
  if (result.outcome === 'REJECTED') {
    return Effect.fail(externalIdentityFailure('identity_forbidden', 'Commerce provider verification was rejected'));
  }
  if (!matchesProviderResult(result, request)) {
    return Effect.fail(invalid('Commerce provider verification did not match the operation'));
  }
  // An owner that ignored the relayed credential allowed only the reference: that proves nothing.
  if (request.sessionCredential !== undefined && result.sessionPossessionVerified !== true) {
    return Effect.fail(unavailable('Commerce provider did not verify session possession'));
  }
  const { binding } = context;
  if (binding === undefined) {
    return Effect.fail(invalid('The external identity binding projection is unavailable'));
  }
  return observedExpiry(result, COMMERCE_ADMISSION_DEADLINE_MS).pipe(
    Effect.flatMap((expiresAt) =>
      Schema.decodeEffect(AuthenticationAdmissionObservationSchema)({
        audience: input.audience,
        authBindingId: input.authBindingId,
        authContextRef: input.authContextRef,
        authenticationNamespaceId: input.authenticationNamespaceId,
        bindingRevision: binding.bindingRevision,
        expiresAt,
        nonce: input.nonce,
        observedAt: result.observedAt,
        operationRef: input.operationRef,
        principalId: input.principalId,
        tenantId: input.tenantId,
      }),
    ),
    Effect.mapError((cause) => mapProviderResult(cause)),
  );
};

const verifyProvider = (
  client: CommercePortalAuthVerificationClientPort,
  request: CommercePortalAuthVerificationRequest,
): Effect.Effect<VerifyExternalAuthenticationResult, ExternalIdentityFailure> =>
  client.verify(request, { requestCorrelation: request.operationRef }).pipe(Effect.mapError(providerUnavailable));

const sessionSubjectOperation = 'core.identity.resolve-session-subject';

const sessionSubjectObservation = (
  client: CommercePortalAuthVerificationClientPort,
  configuration: CommerceExternalIdentityConfiguration,
  context: ExternalIdentityHttpWorkloadContextValue,
): TrustedAdmissionObservationService => ({
  observeAuthentication: () => Effect.fail(invalid('Session resolution cannot attest a binding')),
  observeExternalSubject: Effect.fn('CommerceSessionSubject.observe')(function* observe(input) {
    yield* validateSharedContext(context, input, configuration);
    if (
      context.operation !== 'resolve' ||
      context.binding !== undefined ||
      context.sessionCredential !== undefined ||
      context.targetAudience !== undefined ||
      context.providerSubjectId !== input.providerSubjectId ||
      input.operationRef !== sessionSubjectOperation
    ) {
      return yield* invalid('The session subject does not match the resolution request');
    }
    const request = yield* makeProviderRequest({ admission: input, configuration, context });
    const result = yield* verifyProvider(client, request);
    return yield* observeSubjectResult(result, request, input);
  }),
});

export const commerceSessionSubjectLive = (
  configuration: CommerceExternalIdentityConfiguration,
  registry: AuthenticationNamespaceRegistry['Service'],
) =>
  Layer.effect(
    SessionSubjectVerifier,
    Effect.gen(function* installSessionSubjectVerifier() {
      const client = yield* CommercePortalAuthVerificationClient;
      const authorization = yield* ExternalIdentityWorkloadAuthorization;
      const issuer = yield* GatewayIssuer;
      const catalog = yield* ShellInstalledModuleCatalog;
      const crypto = yield* SecureRandom.SecureRandom;
      const clock = yield* Clock.Clock;
      const fetch = yield* FetchHttpClient.Fetch;
      const trusted = Context.make(AuthenticationNamespaceRegistry, registry).pipe(
        Context.add(Clock.Clock, clock),
        Context.add(FetchHttpClient.Fetch, fetch),
        Context.add(GatewayIssuer, issuer),
        Context.add(ExternalIdentityWorkloadAuthorization, authorization),
        Context.add(ExternalIdentityHttpConfigurationService, {
          grants: configuration.grants,
          providerEndpointAudience: configuration.providerEndpointAudience,
        }),
        Context.add(SecureRandom.SecureRandom, crypto),
      );
      const service = makeTrustedExternalSubjectAdmissionService({
        attesterPrincipalId: configuration.attesterPrincipalId,
        maxAdmissionWindowMillis: COMMERCE_ADMISSION_DEADLINE_MS,
      });
      const admit = Effect.fn('CommerceSessionSubject.admit')(function* admit(
        { principal, sessionRef, subject, tenantId }: SessionSubjectVerification,
        compositionRevision: string,
      ) {
        if (
          principal.tenantId !== tenantId ||
          subject.authenticationNamespaceId !== configuration.authenticationNamespaceId ||
          subject.subjectType !== 'user' ||
          resolveWorkloadFor(principal, subject.authenticationNamespaceId, configuration) !== 'core.identity-resolver'
        ) {
          return yield* externalIdentityFailure(
            'identity_forbidden',
            'Session resolution is not granted for this subject',
          );
        }
        yield* authorization
          .authorizePrincipal(principal, {
            operation: 'resolve',
            targetAuthenticationNamespaceId: subject.authenticationNamespaceId,
          })
          .pipe(
            Effect.mapError((cause) =>
              externalIdentityFailure('identity_forbidden', 'Session resolution is not authorized', cause),
            ),
          );
        const checkRevision = catalog.load.pipe(
          Effect.mapError((cause) => unavailable('Cannot approve the session resolution release', cause)),
          Effect.flatMap((current) =>
            current.composition.revision === compositionRevision
              ? Effect.void
              : Effect.fail(unavailable('The session resolution release changed')),
          ),
        );
        yield* checkRevision;
        const context: ExternalIdentityHttpWorkloadContextValue = {
          authenticationRef: sessionRef,
          compositionRevision,
          operation: 'resolve',
          principal,
          providerSubjectId: subject.providerSubjectId,
          targetAuthenticationNamespaceId: subject.authenticationNamespaceId,
        };
        const expected = {
          ...subject,
          audience: configuration.providerEndpointAudience,
          authContextRef: sessionRef,
          nonce: yield* crypto.uuidV4(),
          operationRef: sessionSubjectOperation,
          tenantId: yield* Schema.decodeEffect(TenantIdSchema)(tenantId).pipe(
            Effect.mapError((cause) => invalid('Invalid resolver tenant', cause)),
          ),
        };
        const admission = yield* provideExternalIdentityHttpWorkload(context, service.admit(expected)).pipe(
          Effect.provideContext(
            Context.make(TrustedAdmissionObservation, sessionSubjectObservation(client, configuration, context)),
          ),
          Effect.timeoutOrElse({
            duration: COMMERCE_ADMISSION_DEADLINE_MS,
            orElse: () => Effect.fail(unavailable('Session resolution timed out')),
          }),
        );
        yield* checkRevision;
        return { admission, match: { expected, kind: 'subject' as const } };
      });
      return {
        registry,
        verify: Effect.fn('CommerceSessionSubject.verify')(function* verify(input: SessionSubjectVerification) {
          const revision = yield* Effect.serviceOption(SessionSubjectRevision);
          if (Option.isNone(revision)) {
            return yield* unavailable('The session resolution release is missing');
          }
          return yield* admit(input, revision.value).pipe(
            Effect.updateContext<never, ExternalIdentityHttpConfigurationService>(() => trusted),
          );
        }),
      };
    }),
  );

export const makeCommerceAdmissionObservationService = (
  client: CommercePortalAuthVerificationClientPort,
  configuration: CommerceExternalIdentityConfiguration,
): TrustedAdmissionObservationService => ({
  observeAuthentication: Effect.fn('CommerceAdmissionObservation.observeAuthentication')(
    function* observeAuthentication(input) {
      const context = yield* getRequestContext();
      yield* validateAuthenticationContext(context, input, configuration);
      const providerRequest = yield* makeProviderRequest({ admission: input, configuration, context });
      const result = yield* verifyProvider(client, providerRequest);
      return yield* observeAuthenticationResult(result, providerRequest, input, context);
    },
  ),
  observeExternalSubject: Effect.fn('CommerceAdmissionObservation.observeExternalSubject')(
    function* observeSubject(input) {
      const context = yield* getRequestContext();
      yield* validateSubjectContext(context, input, configuration);
      const providerRequest = yield* makeProviderRequest({ admission: input, configuration, context });
      const result = yield* verifyProvider(client, providerRequest);
      return yield* observeSubjectResult(result, providerRequest, input);
    },
  ),
});

export const commerceAdmissionObservationLive = (configuration: CommerceExternalIdentityConfiguration) =>
  Layer.effect(
    TrustedAdmissionObservation,
    Effect.gen(function* makeCommerceAdmissionObservationEffect() {
      const client = yield* CommercePortalAuthVerificationClient;
      return makeCommerceAdmissionObservationService(client, configuration);
    }),
  );

/*
 * The same owner, asked about a session outside the person's own request, before Shell delegates it (see
 * `delegated-session.ts`). It admits nothing here: no admission observation is made from it.
 */

const sessionUnreadable = (cause?: unknown) =>
  cause === undefined
    ? new DelegatedSessionUnreadable({ reason: 'Commerce session verification is unavailable' })
    : new DelegatedSessionUnreadable({ cause, reason: 'Commerce session verification is unavailable' });

/**
 * Shell receivers of this subject: the calling module only, and without operation admission, because this
 * registration exists only after the session was just verified for this request.
 */
const revalidatedSubjectContext = (configuration: CommerceExternalIdentityConfiguration, receivingAudience: string) =>
  Schema.decodeEffect(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences: [receivingAudience],
    authenticationNamespaceId: configuration.authenticationNamespaceId,
    provider: 'better-auth',
    requiresOperationAdmission: false,
    reservationPrincipalKind: 'human',
    subjectTypes: ['user'],
    trustedAttesterPrincipalIds: [PrincipalIdSchema.make(configuration.attesterPrincipalId)],
  }).pipe(
    Effect.map((registration) =>
      Context.make(AuthenticationNamespaceRegistry, makeAuthenticationNamespaceRegistry([registration])),
    ),
    Effect.mapError(sessionUnreadable),
  );

const makeRevalidate = Effect.fn('CommerceDelegatedSession.make')(function* makeRevalidate(
  configuration: CommerceExternalIdentityConfiguration,
) {
  const client = yield* CommercePortalAuthVerificationClient;
  const crypto = yield* SecureRandom.SecureRandom;
  return Effect.fn('CommerceDelegatedSession.revalidate')(function* revalidate(question: DelegatedSessionQuestion) {
    const [nonce, operationRef] = yield* Effect.all([crypto.uuidV4(), Effect.suspend(() => crypto.uuidV4())], {
      concurrency: 1,
    }).pipe(Effect.mapError(sessionUnreadable));
    // No session credential: this proves nothing about who is asking, only whether the named session is live.
    const request = yield* Schema.decodeEffect(CommercePortalAuthVerificationRequestSchema)({
      audience: configuration.providerEndpointAudience,
      authenticationNamespaceId: configuration.authenticationNamespaceId,
      nonce,
      operation: COMMERCE_PORTAL_AUTH_VERIFY_OPERATION,
      operationRef,
      providerSubjectId: question.providerSubjectId,
      sessionRef: question.sessionRef,
      subjectType: 'user',
      tenantId: question.tenantId,
    }).pipe(Effect.mapError(sessionUnreadable));
    // The workload context lives for this one provider call; its grant is rechecked before anything is signed.
    const result = yield* provideExternalIdentityHttpWorkload(
      {
        authenticationRef: question.sessionRef,
        compositionRevision: question.compositionRevision,
        operation: 'delegation-revalidate',
        principal: question.verifier,
        providerSubjectId: question.providerSubjectId,
        targetAudience: question.destinationAudience,
        targetAuthenticationNamespaceId: configuration.authenticationNamespaceId,
      },
      client.verify(request, { requestCorrelation: operationRef }),
    ).pipe(
      Effect.mapError(sessionUnreadable),
      Effect.timeoutOrElse({
        duration: COMMERCE_ADMISSION_DEADLINE_MS,
        orElse: () => Effect.fail(sessionUnreadable()),
      }),
    );
    if (result.outcome === 'REJECTED') {
      return Option.none();
    }
    if (result.outcome === 'UNAVAILABLE' || !matchesProviderResult(result, request)) {
      return yield* sessionUnreadable();
    }
    return Option.some(yield* revalidatedSubjectContext(configuration, question.receivingAudience));
  });
});

export const commerceDelegatedSessionAuthorityLive = (configuration: CommerceExternalIdentityConfiguration) =>
  Layer.effect(
    DelegatedExternalSessionAuthority,
    makeRevalidate(configuration).pipe(Effect.map((revalidate) => ({ revalidate }))),
  );
