import { SessionSubjectVerifier } from '@app/core-runtime';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import {
  InstalledModuleCatalogUnavailableError,
  makeInstalledModuleCatalogLayer,
  ShellInstalledModuleCatalog,
} from '../../api/modules/installed-module-catalog.ts';
import { SessionSubjectInstallation } from '../../api/auth/external-identity-runtime.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { AuthenticationAdmissionRequest } from '@app/core-runtime/auth/external-identity-admission';
import {
  AuthenticationNamespaceRegistry,
  TrustedExternalSubjectAdmissionService,
} from '@app/core-runtime/auth/external-identity-admission';
import {
  AuthenticationAdmissionObservationSchema,
  AuthenticationNamespaceIdSchema,
  AuthBindingIdSchema,
  PrincipalIdSchema,
  ProviderSubjectIdSchema,
  TenantIdSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import {
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  VerifyExternalAuthenticationResultSchema,
} from '@app/commerce-customer-context/portal-auth/contracts';
import {
  COMMERCE_PORTAL_AUTH_VERIFY_OPERATION,
  CommercePortalAuthVerificationRequestSchema,
} from '@app/commerce-customer-context/portal-auth/verification';
import { CommercePortalAuthVerificationWorkloadAssertion } from '@app/commerce-customer-context/portal-auth/verification/client';
import type { CommercePortalAuthVerificationClient } from '@app/commerce-customer-context/portal-auth/verification/client';
import { Clock, Context, DateTime, Effect, Layer, Option, Redacted, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import {
  CommerceExternalIdentityConfigurationSchema,
  makeCommerceAuthenticationNamespaceRegistration,
  makeCommerceAuthenticationNamespaceRegistry,
  commerceExternalIdentityDeploymentLayer,
  makeCommerceExternalIdentityWorkloadAssertionLayer,
} from '../../api/auth/commerce-external-identity.ts';
import { makeCommerceAdmissionObservationService } from '../../api/auth/external-identity/commerce-admission-observation.ts';
import {
  ExternalIdentityWorkloadAuthorization,
  externalIdentityWorkloadAuthorizationLive,
  resolveWorkloadFor,
} from '../../api/auth/external-identity/workload-authorization.ts';
import type { ExternalIdentityWorkloadAuthorizationService } from '../../api/auth/external-identity/workload-authorization.ts';
import {
  ExternalIdentityHttpWorkloadContext,
  provideExternalIdentityHttpWorkload,
  SessionSubjectRevision,
} from '../../api/auth/external-identity/request-context.ts';
import type { ExternalIdentityHttpWorkloadContextValue } from '../../api/auth/external-identity/request-context.ts';
import { GatewayIssuer, GatewayIssuerError } from '../../api/auth/gateway-issuer.ts';
import { FetchHttpClient } from 'effect/http';

type CommercePortalAuthVerificationClientPort = CommercePortalAuthVerificationClient['Service'];
type CommercePortalAuthVerificationRequest = Schema.Schema.Type<typeof CommercePortalAuthVerificationRequestSchema>;
type VerifyExternalAuthenticationResult = Schema.Schema.Type<typeof VerifyExternalAuthenticationResultSchema>;

const decode = <S extends Schema.ConstraintDecoder<unknown>, Value>(schema: S, input: Value): S['Type'] =>
  Schema.decodeUnknownSync(schema)(input);

const namespaceId = decode(AuthenticationNamespaceIdSchema, COMMERCE_AUTHENTICATION_NAMESPACE_ID);
const workloadNamespaceId = decode(AuthenticationNamespaceIdSchema, 'ontos.staff.gateway-api-key.v1');
const tenantId = decode(TenantIdSchema, '10000000-0000-4000-8000-000000000001');
const workloadPrincipalId = decode(PrincipalIdSchema, '10000000-0000-4000-8000-000000000002');
const authBindingId = decode(AuthBindingIdSchema, '10000000-0000-4000-8000-000000000003');
const boundPrincipalId = decode(PrincipalIdSchema, '10000000-0000-4000-8000-000000000004');
const attesterPrincipalId = decode(PrincipalIdSchema, '10000000-0000-4000-8000-000000000005');
const providerSubjectId = 'commerce-user-01';
const sessionRef = `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:session-01`;
const providerEndpointAudience = 'commerce-customer-context';
const gatewayAudience = 'party-registry';
const compositionRevision = 'a'.repeat(64);
const now = DateTime.makeUnsafe('2026-09-17T09:00:00.000Z');
const nowMillis = DateTime.toEpochMillis(now);
const fixedClock: Clock.Clock = {
  currentTimeMillis: Effect.succeed(nowMillis),
  currentTimeMillisUnsafe: () => nowMillis,
  currentTimeNanos: Effect.succeed(BigInt(nowMillis) * 1_000_000n),
  currentTimeNanosUnsafe: () => BigInt(nowMillis) * 1_000_000n,
  monotonicTimeNanos: Effect.succeed(BigInt(nowMillis) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(nowMillis) * 1_000_000n,
  sleep: () => Effect.never,
};

const rawConfiguration = {
  attesterPrincipalId,
  authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  grants: [
    {
      operation: 'resolve',
      receivingAudience: providerEndpointAudience,
      targetAuthenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      tenantId,
      workloadAuthenticationNamespaceId: workloadNamespaceId,
      workloadPrincipalId,
    },
    {
      operation: 'gateway-context',
      receivingAudience: providerEndpointAudience,
      targetAudience: gatewayAudience,
      targetAuthenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      tenantId,
      workloadAuthenticationNamespaceId: workloadNamespaceId,
      workloadPrincipalId,
    },
  ],
  providerEndpointAudience,
  providerOrigin: 'https://commerce.example.test',
};
const configuration = decode(CommerceExternalIdentityConfigurationSchema, rawConfiguration);

const workloadPrincipal = decode(TrustedPrincipalContextSchema, {
  authBindingId: '10000000-0000-4000-8000-000000000006',
  authContextRef: 'better-auth-api-key:commerce-workload-01',
  authenticationNamespaceId: workloadNamespaceId,
  authMethod: 'api_key',
  principalId: workloadPrincipalId,
  tenantId,
});

const rawSessionCredential = 'commerce-portal.session_token=shell-relayed-credential';

const makeContext = (overrides: Partial<ExternalIdentityHttpWorkloadContextValue> = {}) => ({
  authenticationRef: sessionRef,
  binding: {
    authBindingId,
    bindingRevision: 7,
    principalId: boundPrincipalId,
  },
  compositionRevision,
  operation: 'gateway-context' as const,
  principal: workloadPrincipal,
  providerSubjectId,
  sessionCredential: Redacted.make(rawSessionCredential),
  targetAudience: gatewayAudience,
  targetAuthenticationNamespaceId: namespaceId,
  ...overrides,
});

/**
 * The audience a verification request actually carries is the one Commerce *receives* it on —
 * `makeProviderRequest` in `external-identity/commerce-admission-observation.ts` always builds it
 * with `providerEndpointAudience`, and the gateway assertion is minted for that same audience.
 * A downstream `targetAudience` never reaches this field.
 */
const makeProviderRequest = (audience = providerEndpointAudience): CommercePortalAuthVerificationRequest =>
  decode(CommercePortalAuthVerificationRequestSchema, {
    audience,
    authenticationNamespaceId: namespaceId,
    nonce: '20000000-0000-4000-8000-000000000001',
    operation: COMMERCE_PORTAL_AUTH_VERIFY_OPERATION,
    operationRef: 'commerce-operation-01',
    providerSubjectId,
    sessionRef,
    subjectType: 'user',
    tenantId,
  });

const makeAllowedResult = (request: CommercePortalAuthVerificationRequest): VerifyExternalAuthenticationResult => {
  const allowed = {
    authenticatedAt: now,
    authenticationNamespaceId: request.authenticationNamespaceId,
    emailVerified: true,
    nonce: request.nonce,
    observedAt: now,
    outcome: 'ALLOWED',
    providerSubjectId: request.providerSubjectId,
    sessionRef: request.sessionRef,
    subjectType: request.subjectType,
    tenantId: request.tenantId,
  } as const;
  // The Commerce owner attests possession only when it was handed a credential to prove.
  return decode(
    VerifyExternalAuthenticationResultSchema,
    request.sessionCredential === undefined ? allowed : { ...allowed, sessionPossessionVerified: true },
  );
};

it.effect('registers Commerce audiences from the explicit provider and gateway grants', () =>
  Effect.sync(() => {
    const registration = makeCommerceAuthenticationNamespaceRegistration(configuration);
    expect(registration.authenticationNamespaceId).toBe(namespaceId);
    expect(registration.allowedAudiences).toEqual([providerEndpointAudience, gatewayAudience]);
    expect(registration.trustedAttesterPrincipalIds).toEqual([attesterPrincipalId]);
    expect(registration.subjectTypes).toEqual(['user']);
  }),
);

it.effect('mints a fresh Commerce audience assertion for every exact workload call', () =>
  Effect.gen(function* freshWorkloadAssertion() {
    const authorizationCalls: { operation: string; targetAudience?: string }[] = [];
    const issueCalls: { audience: string; compositionRevision: string; principal: unknown }[] = [];
    const authorization: ExternalIdentityWorkloadAuthorizationService = {
      authenticate: () => Effect.succeed(workloadPrincipal),
      authorize: () => Effect.succeed(workloadPrincipal),
      authorizePrincipal: (principal, input) => {
        authorizationCalls.push(input);
        return Effect.succeed(principal);
      },
      grantedNamespaces: () => Effect.succeed([]),
    };
    const issuer: GatewayIssuer['Service'] = {
      issue: ({ audience, compositionRevision: revision, principal }) => {
        issueCalls.push({ audience, compositionRevision: revision, principal });
        return Effect.succeed({
          apiBaseUrl:
            '/shell-super-app-api/module-api/commerce-customer-context/test-build/commerce-customer-context-api',
          compositionRevision: revision,
          expiresAt: 300,
          token: `commerce-workload-token-${issueCalls.length}`,
        });
      },
    };
    const request = makeProviderRequest();
    const acquire = Effect.gen(function* acquireAssertion() {
      const assertion = yield* Effect.service(
        // The layer itself has no ambient network dependency; this test exercises the assertion seam directly.
        CommercePortalAuthVerificationWorkloadAssertion,
      );
      const first = yield* assertion.acquire({ request, requestCorrelation: 'correlation-01' });
      const second = yield* assertion.acquire({ request, requestCorrelation: 'correlation-01' });
      return { first, second };
    }).pipe(
      Effect.provide(makeCommerceExternalIdentityWorkloadAssertionLayer(configuration)),
      Effect.provideService(ExternalIdentityWorkloadAuthorization, authorization),
      Effect.provideService(GatewayIssuer, issuer),
      Effect.provideService(ExternalIdentityHttpWorkloadContext, makeContext()),
    );
    const { first, second } = yield* acquire;

    expect(Redacted.value(first)).toBe('Bearer commerce-workload-token-1');
    expect(Redacted.value(second)).toBe('Bearer commerce-workload-token-2');
    expect(authorizationCalls).toEqual([
      {
        operation: 'gateway-context',
        targetAudience: gatewayAudience,
        targetAuthenticationNamespaceId: namespaceId,
      },
      {
        operation: 'gateway-context',
        targetAudience: gatewayAudience,
        targetAuthenticationNamespaceId: namespaceId,
      },
    ]);
    expect(issueCalls).toHaveLength(2);
    expect(issueCalls[0]).toEqual({
      audience: providerEndpointAudience,
      compositionRevision,
      principal: workloadPrincipal,
    });
    expect(issueCalls[1]).toEqual({
      audience: providerEndpointAudience,
      compositionRevision,
      principal: workloadPrincipal,
    });
  }),
);

/**
 * A `gateway-context` call names a downstream audience the grant keeps distinct from the Commerce
 * endpoint's own. The assertion is nevertheless minted for — and the request received on — the
 * Commerce endpoint audience, so that is the only audience this guard may compare. Comparing the
 * downstream target instead closed every gateway-context call as `identity_unavailable`.
 */
it.effect('admits a gateway-context assertion audienced for the Commerce verification endpoint', () =>
  Effect.gen(function* gatewayContextAssertionAudience() {
    const issueCalls: { audience: string; compositionRevision: string; principal: unknown }[] = [];
    const authorization: ExternalIdentityWorkloadAuthorizationService = {
      authenticate: () => Effect.succeed(workloadPrincipal),
      authorize: () => Effect.succeed(workloadPrincipal),
      authorizePrincipal: (principal) => Effect.succeed(principal),
      grantedNamespaces: () => Effect.succeed([]),
    };
    const issuer: GatewayIssuer['Service'] = {
      issue: ({ audience, compositionRevision: revision, principal }) => {
        issueCalls.push({ audience, compositionRevision: revision, principal });
        return Effect.succeed({
          apiBaseUrl:
            '/shell-super-app-api/module-api/commerce-customer-context/test-build/commerce-customer-context-api',
          compositionRevision: revision,
          expiresAt: 300,
          token: `commerce-gateway-token-${issueCalls.length}`,
        });
      },
    };
    const acquireFor = (request: CommercePortalAuthVerificationRequest) =>
      Effect.gen(function* acquireGatewayAssertion() {
        const assertion = yield* Effect.service(CommercePortalAuthVerificationWorkloadAssertion);
        return yield* assertion.acquire({ request, requestCorrelation: 'correlation-gateway' });
      }).pipe(
        Effect.provide(makeCommerceExternalIdentityWorkloadAssertionLayer(configuration)),
        Effect.provideService(ExternalIdentityWorkloadAuthorization, authorization),
        Effect.provideService(GatewayIssuer, issuer),
        // `targetAudience` is the downstream gateway audience the grant declares.
        Effect.provideService(ExternalIdentityHttpWorkloadContext, makeContext()),
      );

    const admitted = yield* acquireFor(makeProviderRequest(providerEndpointAudience));
    expect(Redacted.value(admitted)).toBe('Bearer commerce-gateway-token-1');
    expect(issueCalls).toEqual([
      { audience: providerEndpointAudience, compositionRevision, principal: workloadPrincipal },
    ]);

    // An assertion minted for any other audience is still refused: the guard is a real check.
    const refused = yield* Effect.result(acquireFor(makeProviderRequest(gatewayAudience)));
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure.reason).toBe('The external identity receiving audience changed during admission');
    }
    expect(issueCalls).toHaveLength(1);
  }),
);

it.effect('refuses a Commerce workload assertion when its captured composition revision is no longer approved', () =>
  Effect.gen(function* staleCompositionAssertion() {
    const staleRevision = 'b'.repeat(64);
    const issueRevisions: string[] = [];
    const authorization: ExternalIdentityWorkloadAuthorizationService = {
      authenticate: () => Effect.succeed(workloadPrincipal),
      authorize: () => Effect.succeed(workloadPrincipal),
      authorizePrincipal: (principal) => Effect.succeed(principal),
      grantedNamespaces: () => Effect.succeed([]),
    };
    const issuer: GatewayIssuer['Service'] = {
      issue: (input) => {
        issueRevisions.push(input.compositionRevision);
        return Effect.fail(
          new GatewayIssuerError({
            code: 'gateway_revision_unsupported',
            reason: 'The requested composition revision is no longer approved',
            stage: 'audience',
          }),
        );
      },
    };
    const result = yield* Effect.gen(function* acquireStaleAssertion() {
      const assertion = yield* CommercePortalAuthVerificationWorkloadAssertion;
      return yield* assertion.acquire({ request: makeProviderRequest(), requestCorrelation: 'correlation-stale' });
    }).pipe(
      Effect.provide(makeCommerceExternalIdentityWorkloadAssertionLayer(configuration)),
      Effect.provideService(ExternalIdentityWorkloadAuthorization, authorization),
      Effect.provideService(GatewayIssuer, issuer),
      Effect.provideService(ExternalIdentityHttpWorkloadContext, makeContext({ compositionRevision: staleRevision })),
      Effect.result,
    );

    expect(issueRevisions).toEqual([staleRevision]);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.reason).toBe('The Shell workload is not authorized to call Commerce verification');
    }
  }),
);

it.effect('projects an ALLOWED Commerce response into a binding revision bound to the request context', () =>
  Effect.gen(function* commerceObservation() {
    const calls: CommercePortalAuthVerificationRequest[] = [];
    const client: CommercePortalAuthVerificationClientPort = {
      verify: (request) => {
        calls.push(request);
        return Effect.succeed(makeAllowedResult(request));
      },
    };
    const service = makeCommerceAdmissionObservationService(client, configuration);
    const request: AuthenticationAdmissionRequest = {
      audience: providerEndpointAudience,
      authBindingId,
      authContextRef: sessionRef,
      authenticationNamespaceId: namespaceId,
      nonce: '20000000-0000-4000-8000-000000000002',
      operationRef: 'commerce-operation-02',
      principalId: boundPrincipalId,
      subjectType: 'user',
      tenantId,
    };
    const observation = yield* service.observeAuthentication(request).pipe(
      Effect.provideService(ExternalIdentityHttpWorkloadContext, {
        authenticationRef: sessionRef,
        binding: {
          authBindingId,
          bindingRevision: 7,
          principalId: boundPrincipalId,
        },
        compositionRevision,
        operation: 'resolve',
        principal: workloadPrincipal,
        providerSubjectId,
        targetAuthenticationNamespaceId: namespaceId,
      }),
    );

    expect(calls[0]).toMatchObject({
      audience: providerEndpointAudience,
      authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      providerSubjectId,
      sessionRef,
      tenantId,
    });
    expect(observation).toMatchObject({
      authBindingId,
      authenticationNamespaceId: namespaceId,
      bindingRevision: 7,
      principalId: boundPrincipalId,
      tenantId,
    });
    expect(Schema.is(AuthenticationAdmissionObservationSchema)(observation)).toBe(true);
  }),
);

it.effect('sends the Commerce receiving audience while preserving a downstream gateway audience', () =>
  Effect.gen(function* commerceGatewayObservation() {
    const calls: CommercePortalAuthVerificationRequest[] = [];
    const client: CommercePortalAuthVerificationClientPort = {
      verify: (request) => {
        calls.push(request);
        return Effect.succeed(makeAllowedResult(request));
      },
    };
    const service = makeCommerceAdmissionObservationService(client, configuration);
    const request: AuthenticationAdmissionRequest = {
      audience: gatewayAudience,
      authBindingId,
      authContextRef: sessionRef,
      authenticationNamespaceId: namespaceId,
      nonce: '20000000-0000-4000-8000-000000000003',
      operationRef: 'commerce-operation-03',
      principalId: boundPrincipalId,
      subjectType: 'user',
      tenantId,
    };
    const observation = yield* service
      .observeAuthentication(request)
      .pipe(Effect.provideService(ExternalIdentityHttpWorkloadContext, makeContext()));

    expect(calls[0]).toMatchObject({
      audience: providerEndpointAudience,
      authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      providerSubjectId,
      sessionRef,
      tenantId,
    });
    expect(observation).toMatchObject({ audience: gatewayAudience, bindingRevision: 7 });
    expect(Redacted.value(calls[0]?.sessionCredential ?? Redacted.make(''))).toBe(rawSessionCredential);
    expect(inspect(observation, { depth: 8 })).not.toContain('shell-relayed-credential');
  }),
);

const gatewayAdmissionRequest: AuthenticationAdmissionRequest = {
  audience: gatewayAudience,
  authBindingId,
  authContextRef: sessionRef,
  authenticationNamespaceId: namespaceId,
  nonce: '20000000-0000-4000-8000-000000000005',
  operationRef: 'commerce-operation-05',
  principalId: boundPrincipalId,
  subjectType: 'user',
  tenantId,
};

const observeGatewayContext = (
  answer: (request: CommercePortalAuthVerificationRequest) => VerifyExternalAuthenticationResult,
  context: ExternalIdentityHttpWorkloadContextValue = makeContext(),
  calls: CommercePortalAuthVerificationRequest[] = [],
) =>
  makeCommerceAdmissionObservationService(
    {
      verify: (request) => {
        calls.push(request);
        return Effect.succeed(answer(request));
      },
    },
    configuration,
  )
    .observeAuthentication(gatewayAdmissionRequest)
    .pipe(Effect.provideService(ExternalIdentityHttpWorkloadContext, context), Effect.flip);

it.effect('refuses a gateway context without a session credential before calling Commerce', () =>
  Effect.gen(function* referenceOnlyObservation() {
    const calls: CommercePortalAuthVerificationRequest[] = [];
    const { sessionCredential: _sessionCredential, ...referenceOnly } = makeContext();
    const failure = yield* observeGatewayContext(makeAllowedResult, referenceOnly, calls);

    expect(failure.code).toBe('identity_forbidden');
    expect(calls).toEqual([]);
  }),
);

it.effect('fails closed when Commerce allows a gateway context without attesting possession', () =>
  Effect.gen(function* unattestedObservation() {
    const failure = yield* observeGatewayContext((request) => {
      const { sessionCredential: _sessionCredential, ...referenceOnly } = request;
      return makeAllowedResult(referenceOnly);
    });

    expect(failure.code).toBe('identity_unavailable');
  }),
);

it.effect('keeps a rejected session distinct from an unavailable Commerce verifier', () =>
  Effect.gen(function* distinctProviderOutcomes() {
    const codes: string[] = [];
    for (const outcome of ['REJECTED', 'UNAVAILABLE'] as const) {
      const failure = yield* observeGatewayContext((request) =>
        decode(VerifyExternalAuthenticationResultSchema, { nonce: request.nonce, observedAt: now, outcome }),
      );
      codes.push(failure.code);
      expect(inspect(failure, { depth: 8 })).not.toContain('shell-relayed-credential');
    }

    expect(codes).toEqual(['identity_forbidden', 'identity_unavailable']);
  }),
);

it.effect('routes the production deployment client to the Commerce API prefix', () =>
  Effect.gen(function* productionDeploymentClient() {
    const outboundUrls: string[] = [];
    const outboundAssertions: string[] = [];
    const workloadAuthorization: ExternalIdentityWorkloadAuthorizationService = {
      authenticate: () => Effect.succeed(workloadPrincipal),
      authorize: () => Effect.succeed(workloadPrincipal),
      authorizePrincipal: (principal, input) => {
        expect(input).toEqual({ operation: 'reserve', targetAuthenticationNamespaceId: namespaceId });
        return Effect.succeed(principal);
      },
      grantedNamespaces: () => Effect.succeed([]),
    };
    const issuer: GatewayIssuer['Service'] = {
      issue: ({ audience, compositionRevision: revision, principal }) => {
        expect(audience).toBe(providerEndpointAudience);
        expect(revision).toBe(compositionRevision);
        expect(principal).toBe(workloadPrincipal);
        return Effect.succeed({
          apiBaseUrl:
            '/shell-super-app-api/module-api/commerce-customer-context/test-build/commerce-customer-context-api',
          compositionRevision: revision,
          expiresAt: nowMillis + 30_000,
          token: 'commerce-workload-token',
        });
      },
    };
    const fakeFetch: typeof fetch = async (input, init) => {
      const outboundRequest = new Request(input, init);
      outboundUrls.push(outboundRequest.url);
      outboundAssertions.push(outboundRequest.headers.get('authorization') ?? '');
      const rawBody = await outboundRequest.text();
      const request = Schema.decodeUnknownSync(CommercePortalAuthVerificationRequestSchema)(
        Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(rawBody),
      );
      return Response.json(makeAllowedResult(request), { status: 200 });
    };
    const match = {
      audience: providerEndpointAudience,
      authContextRef: sessionRef,
      authenticationNamespaceId: namespaceId,
      nonce: '20000000-0000-4000-8000-000000000004',
      operationRef: 'commerce-operation-04',
      providerSubjectId: decode(ProviderSubjectIdSchema, providerSubjectId),
      subjectType: 'user' as const,
      tenantId,
    };
    const run = Effect.gen(function* runProductionDeployment() {
      const service = yield* TrustedExternalSubjectAdmissionService;
      return yield* provideExternalIdentityHttpWorkload(
        {
          authenticationRef: sessionRef,
          compositionRevision,
          operation: 'reserve',
          principal: workloadPrincipal,
          providerSubjectId,
          targetAuthenticationNamespaceId: namespaceId,
        },
        service.admit(match),
      );
    }).pipe(
      Effect.provide(commerceExternalIdentityDeploymentLayer(rawConfiguration)),
      Effect.provide(
        Layer.succeed(AuthenticationNamespaceRegistry, makeCommerceAuthenticationNamespaceRegistry(configuration)),
      ),
      Effect.provideService(ExternalIdentityWorkloadAuthorization, workloadAuthorization),
      Effect.provideService(GatewayIssuer, issuer),
      Effect.provideService(Clock.Clock, fixedClock),
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );
    yield* run;

    expect(outboundUrls).toEqual([
      'https://commerce.example.test/commerce-customer-context-api/portal-auth/internal/verify',
    ]);
    expect(outboundAssertions).toEqual(['Bearer commerce-workload-token']);
  }),
);

/*
 * `delegation-revalidate` is the operator's opt-in for Shell's own question about a customer session. No HTTP request
 * may reach it, and it must widen nothing else the deployment grants.
 */
const revalidationConfiguration = decode(CommerceExternalIdentityConfigurationSchema, {
  ...rawConfiguration,
  grants: [
    ...rawConfiguration.grants,
    {
      operation: 'delegation-revalidate',
      receivingAudience: providerEndpointAudience,
      targetAudience: 'privacy-destination',
      targetAuthenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      tenantId,
      workloadAuthenticationNamespaceId: workloadNamespaceId,
      workloadPrincipalId,
    },
  ],
});

it.effect('adds no Shell receiving audience for a delegation revalidation grant', () =>
  Effect.sync(() => {
    expect(makeCommerceAuthenticationNamespaceRegistration(revalidationConfiguration).allowedAudiences).toEqual([
      providerEndpointAudience,
      gatewayAudience,
    ]);
  }),
);

it.effect('admits nobody through the external identity admission under the revalidation operation', () =>
  Effect.gen(function* revalidationIsNoAdmission() {
    const calls: CommercePortalAuthVerificationRequest[] = [];
    const failure = yield* observeGatewayContext(
      makeAllowedResult,
      makeContext({ operation: 'delegation-revalidate' }),
      calls,
    );

    expect(failure.code).toBe('identity_invalid');
    expect(calls).toEqual([]);
  }),
);

const resolverGrant = { ...rawConfiguration.grants[0], resolveWorkload: 'core.identity-resolver' };
const resolverConfiguration = decode(CommerceExternalIdentityConfigurationSchema, {
  ...rawConfiguration,
  grants: [resolverGrant],
});

it.effect('selects only the exact resolver grant, refusing missing, conflicting and mismatched grants', () =>
  Effect.sync(() => {
    expect(resolveWorkloadFor(workloadPrincipal, namespaceId, configuration)).toBe('core.identity-provider');
    expect(resolveWorkloadFor(workloadPrincipal, namespaceId, resolverConfiguration)).toBe('core.identity-resolver');
    expect(resolveWorkloadFor(workloadPrincipal, namespaceId, { ...configuration, grants: [] })).toBeUndefined();
    expect(
      resolveWorkloadFor(workloadPrincipal, namespaceId, {
        ...configuration,
        grants: [...configuration.grants, ...resolverConfiguration.grants],
      }),
    ).toBeUndefined();
    expect(resolveWorkloadFor(workloadPrincipal, workloadNamespaceId, resolverConfiguration)).toBeUndefined();
    expect(
      resolveWorkloadFor({ ...workloadPrincipal, principalId: boundPrincipalId }, namespaceId, resolverConfiguration),
    ).toBeUndefined();
    expect(
      Schema.is(CommerceExternalIdentityConfigurationSchema)({
        ...configuration,
        grants: [{ ...resolverGrant, operation: 'reserve' }],
      }),
    ).toBe(false);
  }),
);

it.effect(
  'revalidates each exact session with the installed client, never accepting a stale or cross-subject answer',
  () =>
    Effect.scoped(
      Effect.gen(function* verifySessionSubject() {
        const snapshot = yield* makeCompositionSnapshot([]);
        const { revision } = snapshot.composition;
        const catalog = yield* ShellInstalledModuleCatalog.pipe(
          Effect.provide(makeInstalledModuleCatalogLayer(Effect.succeed(snapshot))),
        );
        let release: 'current' | 'changed' | 'unavailable' = 'current';
        const requests: CommercePortalAuthVerificationRequest[] = [];
        const fakeFetch: typeof fetch = async (input, init) => {
          const outbound = new Request(input, init);
          expect(outbound.headers.get('authorization')).toBe('Bearer installed-issuer');
          const request = Schema.decodeUnknownSync(Schema.fromJsonString(CommercePortalAuthVerificationRequestSchema))(
            await outbound.text(),
          );
          requests.push(request);
          const answer = makeAllowedResult(request);
          if (requests.length === 3) {
            return Response.json({ ...answer, providerSubjectId: 'another-subject' });
          }
          if (requests.length === 4) {
            return Response.json({ ...answer, observedAt: DateTime.makeUnsafe(nowMillis - 60_000) });
          }
          if (requests.length === 5) {
            release = 'changed';
          }
          if (requests.length === 6) {
            release = 'unavailable';
          }
          return Response.json(answer);
        };
        const installation = yield* SessionSubjectInstallation.pipe(
          Effect.provide(commerceExternalIdentityDeploymentLayer({ ...rawConfiguration, grants: [resolverGrant] })),
        );
        const services = yield* Layer.build(installation.layer).pipe(
          Effect.provide(externalIdentityWorkloadAuthorizationLive),
          Effect.provideService(ShellInstalledModuleCatalog, {
            load: Effect.gen(function* loadCatalog() {
              if (release === 'unavailable') {
                return yield* new InstalledModuleCatalogUnavailableError({
                  code: 'installed_module_catalog_unavailable',
                  reason: 'Catalog reload failed',
                });
              }
              const current = yield* catalog.load;
              return release === 'changed'
                ? { ...current, composition: { ...current.composition, revision: compositionRevision } }
                : current;
            }),
          }),
          Effect.provideService(GatewayIssuer, {
            issue: ({ compositionRevision: issued }) => {
              expect(issued).toBe(revision);
              return Effect.succeed({
                apiBaseUrl: '/commerce',
                compositionRevision: issued,
                expiresAt: nowMillis + 30_000,
                token: 'installed-issuer',
              });
            },
          }),
          Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
        );
        const verifier = Option.getOrThrow(Context.getOption(services, SessionSubjectVerifier));
        const question = {
          principal: workloadPrincipal,
          sessionRef,
          subject: {
            authenticationNamespaceId: namespaceId,
            providerSubjectId: decode(ProviderSubjectIdSchema, providerSubjectId),
            subjectType: 'user' as const,
          },
          tenantId,
        };
        const run = verifier.verify(question).pipe(Effect.provideService(SessionSubjectRevision, revision));
        expect((yield* Effect.flip(verifier.verify(question))).code).toBe('identity_unavailable');
        expect(
          (yield* Effect.flip(verifier.verify(question).pipe(Effect.provideService(SessionSubjectRevision, 'stale'))))
            .code,
        ).toBe('identity_unavailable');
        expect(
          (yield* Effect.flip(
            verifier
              .verify({ ...question, principal: { ...workloadPrincipal, principalId: boundPrincipalId } })
              .pipe(Effect.provideService(SessionSubjectRevision, revision)),
          )).code,
        ).toBe('identity_forbidden');
        expect(requests).toHaveLength(0);
        const first = yield* run;
        expect(first.match).toMatchObject({
          expected: {
            authContextRef: sessionRef,
            operationRef: 'core.identity.resolve-session-subject',
            providerSubjectId,
            tenantId,
          },
          kind: 'subject',
        });
        yield* run;
        expect(requests[0]?.nonce).not.toBe(requests[1]?.nonce);
        expect(requests[0]).toMatchObject({
          operationRef: 'core.identity.resolve-session-subject',
          providerSubjectId,
          sessionRef,
          tenantId,
        });
        expect(requests[0]).not.toHaveProperty('authBindingId');
        expect((yield* Effect.flip(run)).code).toBe('identity_invalid');
        yield* Effect.flip(run);
        expect(requests).toHaveLength(4);
        expect((yield* Effect.flip(run)).code).toBe('identity_unavailable');
        release = 'current';
        expect((yield* Effect.flip(run)).code).toBe('identity_unavailable');
        expect(requests).toHaveLength(6);
      }).pipe(Effect.provideService(Clock.Clock, fixedClock)),
    ),
);
