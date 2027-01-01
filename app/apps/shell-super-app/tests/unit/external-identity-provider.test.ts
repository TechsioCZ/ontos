// @rstest-environment node
import { SessionSubjectVerifier } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { ExternalSubjectAdmissionMatch } from '@app/core-runtime/auth/external-identity-admission';
import {
  AuthenticationNamespaceRegistry,
  TrustedAdmissionObservation,
  TrustedExternalSubjectAdmissionService,
} from '@app/core-runtime/auth/external-identity-admission';
import {
  AuthenticationNamespaceIdSchema,
  ExternalSubjectAdmissionObservationSchema,
  PrincipalIdSchema,
  ProviderSubjectIdSchema,
  TenantIdSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import {
  ExternalIdentityVerificationRequestSchema,
  ExternalIdentityVerificationResultSchema,
  OntosExternalIdentityProviderSchema,
} from '@app/core-runtime/auth/external-identity-provider';
import type {
  ExternalIdentityVerificationRequest,
  ExternalIdentityVerificationResult,
  OntosExternalIdentityProviderInput,
} from '@app/core-runtime/auth/external-identity-provider';
import { Clock, Context, DateTime, Effect, Layer, Option, Redacted, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpServerRequest } from 'effect/http';
import { inspect } from 'node:util';

import { makeModuleContractFixture } from '../../../../packages/core-runtime/src/testing/module-contract.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import {
  ExternalIdentityProviderConfigurationSchema,
  ExternalIdentityProviderConfigurationService,
  externalIdentityProviderRegistrationOf,
} from '../../api/auth/external-identity-provider.ts';
import { ExternalIdentityProviderNamespaceRegistryLive } from '../../api/auth/external-identity/provider-admission.ts';
import { InstalledExternalIdentityProviderResolverLive } from '../../api/auth/external-identity/provider-resolver.ts';
import type { InstalledExternalIdentityProvider } from '../../api/auth/external-identity-provider.ts';
import {
  ProviderAdmissionObservationLive,
  ProviderDelegatedSessionAuthorityLive,
} from '../../api/auth/external-identity/provider-admission-observation.ts';
import { DelegatedExternalSessionAuthority } from '../../api/auth/external-identity/delegated-session.ts';
import {
  acquireExternalIdentityWorkloadAssertion,
  ExternalIdentityVerificationClient,
} from '../../api/auth/external-identity/provider-verification-client.ts';
import type { ExternalIdentityVerificationClientService } from '../../api/auth/external-identity/provider-verification-client.ts';
import { SessionSubjectInstallation } from '../../api/auth/external-identity-runtime.ts';
import { enrolledModuleCredentials } from '../support/module-credential-enrolment.ts';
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
import { GatewayIssuer, GatewayIssuerError, ShellCryptoLive } from '../../api/auth/gateway-issuer.ts';
import {
  InstalledModuleCatalogUnavailableError,
  makeInstalledModuleCatalogLoader,
  ShellInstalledModuleCatalog,
} from '../../api/modules/installed-module-catalog.ts';
import type { ShellInstalledModuleCatalogService } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot, sealComposition } from '../fixtures/application-composition.ts';
import { expectPerson, personRequest } from '../support/person-request.ts';

const PROVIDER_NAMESPACE = 'ontos.example.portal.v1';
const PROVIDER_APP_ID = 'example-portal';
const PROVIDER_RELEASE_ORIGIN = 'https://ontos-provider-release.example.workers.dev/';
const declaration = {
  admissionDeadlineMs: 5000,
  authenticationNamespaceId: PROVIDER_NAMESPACE,
  provider: 'example-provider',
  verification: { operation: 'example-portal.verify.v1', path: '/portal/internal/verify' },
} as const satisfies OntosExternalIdentityProviderInput;

/** A composition with one module whose contract declares `providers`. */
const catalogDeclaring = (
  providers: readonly OntosExternalIdentityProviderInput[],
): ShellInstalledModuleCatalogService => {
  const contract = makeModuleContractFixture({ appId: PROVIDER_APP_ID, moduleId: 'example.portal' });
  return {
    load: makeInstalledModuleCatalogLoader(
      makeCompositionSnapshot([
        {
          ...contract,
          manifest: {
            ...contract.manifest,
            publicSurface: { ...contract.manifest.publicSurface, externalIdentityProviders: providers },
          },
        },
      ]).pipe(
        Effect.map((snapshot) => ({
          ...snapshot,
          composition: sealComposition({
            ...snapshot.composition,
            modules: snapshot.composition.modules.map((module) => ({
              ...module,
              backend: { baseUrl: PROVIDER_RELEASE_ORIGIN, transport: 'node-http' as const },
            })),
          }),
        })),
      ),
    ),
  };
};
const catalog = catalogDeclaring([declaration]);
const installed: InstalledExternalIdentityProvider = {
  appId: PROVIDER_APP_ID,
  backendBaseUrl: PROVIDER_RELEASE_ORIGIN,
  declaration: Schema.decodeUnknownSync(OntosExternalIdentityProviderSchema)(declaration),
};

const decode = <S extends Schema.ConstraintDecoder<unknown>, Value>(schema: S, input: Value): S['Type'] =>
  Schema.decodeUnknownSync(schema)(input);

const namespaceId = decode(AuthenticationNamespaceIdSchema, PROVIDER_NAMESPACE);
const workloadNamespaceId = decode(AuthenticationNamespaceIdSchema, 'ontos.staff.gateway-api-key.v1');
const tenantId = decode(TenantIdSchema, '10000000-0000-4000-8000-000000000001');
const workloadPrincipalId = decode(PrincipalIdSchema, '10000000-0000-4000-8000-000000000002');
const boundPrincipalId = decode(PrincipalIdSchema, '10000000-0000-4000-8000-000000000004');
const attesterPrincipalId = decode(PrincipalIdSchema, '10000000-0000-4000-8000-000000000005');
const providerSubjectId = 'portal-user-01';
const sessionRef = `portal-session:${PROVIDER_NAMESPACE}:session-01`;
const providerEndpointAudience = PROVIDER_APP_ID;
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
  authenticationNamespaceId: PROVIDER_NAMESPACE,
  grants: [
    {
      operation: 'resolve',
      receivingAudience: providerEndpointAudience,
      targetAuthenticationNamespaceId: PROVIDER_NAMESPACE,
      tenantId,
      workloadAuthenticationNamespaceId: workloadNamespaceId,
      workloadPrincipalId,
    },
    {
      operation: 'gateway-context',
      receivingAudience: providerEndpointAudience,
      targetAudience: gatewayAudience,
      targetAuthenticationNamespaceId: PROVIDER_NAMESPACE,
      tenantId,
      workloadAuthenticationNamespaceId: workloadNamespaceId,
      workloadPrincipalId,
    },
  ],
  providerEndpointAudience,
};
const configuration = decode(ExternalIdentityProviderConfigurationSchema, rawConfiguration);

/** Configuration plus the provider resolver over `catalogService`. */
const providerBase = (catalogService: ShellInstalledModuleCatalogService) => {
  const configurationLive = Layer.succeed(ExternalIdentityProviderConfigurationService, configuration);
  return Layer.merge(
    configurationLive,
    InstalledExternalIdentityProviderResolverLive.pipe(
      Layer.provide(Layer.merge(configurationLive, Layer.succeed(ShellInstalledModuleCatalog, catalogService))),
    ),
  );
};

const lookupWith = Effect.fn(function* lookupWith(
  catalogService: ShellInstalledModuleCatalogService,
  id: Schema.Schema.Type<typeof AuthenticationNamespaceIdSchema>,
) {
  const context = yield* Layer.build(
    ExternalIdentityProviderNamespaceRegistryLive.pipe(Layer.provide(providerBase(catalogService))),
  );
  return yield* Context.get(context, AuthenticationNamespaceRegistry).lookup(id);
});

const workloadPrincipal = decode(TrustedPrincipalContextSchema, {
  authBindingId: '10000000-0000-4000-8000-000000000006',
  authContextRef: 'api-key:provider-workload-01',
  authenticationNamespaceId: workloadNamespaceId,
  authMethod: 'api_key',
  principalId: workloadPrincipalId,
  tenantId,
});

const rawSessionCredential = 'example-portal.session_token=shell-relayed-credential';

const makeContext = (overrides: Partial<ExternalIdentityHttpWorkloadContextValue> = {}) => ({
  authenticationRef: sessionRef,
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
 * The audience a verification request actually carries is the one the provider *receives* it on —
 * `makeProviderRequest` in `external-identity/provider-admission-observation.ts` always builds it
 * with `providerEndpointAudience`, and the gateway assertion is minted for that same audience.
 * A downstream `targetAudience` never reaches this field.
 */
const makeProviderRequest = (audience = providerEndpointAudience): ExternalIdentityVerificationRequest =>
  decode(ExternalIdentityVerificationRequestSchema, {
    audience,
    authenticationNamespaceId: namespaceId,
    authenticationOperation: 'gateway-context',
    nonce: '20000000-0000-4000-8000-000000000001',
    operation: declaration.verification.operation,
    operationRef: 'provider-operation-01',
    providerSubjectId,
    sessionRef,
    subjectType: 'user',
    tenantId,
  });

const makeAllowedResult = (request: ExternalIdentityVerificationRequest): ExternalIdentityVerificationResult => {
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
  // The provider attests possession only when it was handed a credential to prove.
  return decode(
    ExternalIdentityVerificationResultSchema,
    request.sessionCredential === undefined ? allowed : { ...allowed, sessionPossessionVerified: true },
  );
};

it.effect('registers provider audiences from the explicit endpoint and gateway grants', () =>
  Effect.sync(() => {
    const registration = externalIdentityProviderRegistrationOf(configuration, installed.declaration);
    expect(registration.provider).toBe(declaration.provider);
    expect(registration.authenticationNamespaceId).toBe(namespaceId);
    expect(registration.allowedAudiences).toEqual([providerEndpointAudience, gatewayAudience]);
    expect(registration.trustedAttesterPrincipalIds).toEqual([attesterPrincipalId]);
    expect(registration.subjectTypes).toEqual(['user']);
  }),
);

it.effect('mints a fresh provider audience assertion for every exact workload call', () =>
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
          apiBaseUrl: '/shell-super-app-api/module-api/example-portal/test-build/example-portal-api',
          compositionRevision: revision,
          expiresAt: 300,
          token: `provider-workload-token-${issueCalls.length}`,
        });
      },
      issueDocument: () => Effect.die('Unexpected document issuance in the provider fixture'),
      issueSymmy: () => Effect.die('Unexpected Symmy issuance in the provider fixture'),
      now: () => Effect.succeed(1_700_000_000),
    };
    const request = makeProviderRequest();
    const acquire = Effect.gen(function* acquireAssertion() {
      const first = yield* acquireExternalIdentityWorkloadAssertion(configuration, request, 'example-portal');
      const second = yield* acquireExternalIdentityWorkloadAssertion(configuration, request, 'example-portal');
      return { first, second };
    }).pipe(
      Effect.provideService(ExternalIdentityWorkloadAuthorization, authorization),
      Effect.provideService(GatewayIssuer, issuer),
      Effect.provideService(ExternalIdentityHttpWorkloadContext, makeContext()),
    );
    const { first, second } = yield* acquire;

    expect(Redacted.value(first)).toBe('Bearer provider-workload-token-1');
    expect(Redacted.value(second)).toBe('Bearer provider-workload-token-2');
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
      audience: 'example-portal',
      compositionRevision,
      principal: workloadPrincipal,
    });
    expect(issueCalls[1]).toEqual({
      audience: 'example-portal',
      compositionRevision,
      principal: workloadPrincipal,
    });
  }),
);

/**
 * A `gateway-context` call names a downstream audience the grant keeps distinct from the provider
 * endpoint's own. The assertion is nevertheless minted for — and the request received on — the
 * provider endpoint audience, so that is the only audience this guard may compare. Comparing the
 * downstream target instead closed every gateway-context call as `identity_unavailable`.
 */
it.effect('admits a gateway-context assertion audienced for the provider verification endpoint', () =>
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
          apiBaseUrl: '/shell-super-app-api/module-api/example-portal/test-build/example-portal-api',
          compositionRevision: revision,
          expiresAt: 300,
          token: `provider-gateway-token-${issueCalls.length}`,
        });
      },
      issueDocument: () => Effect.die('Unexpected document issuance in the provider fixture'),
      issueSymmy: () => Effect.die('Unexpected Symmy issuance in the provider fixture'),
      now: () => Effect.succeed(1_700_000_000),
    };
    const acquireFor = (request: ExternalIdentityVerificationRequest) =>
      acquireExternalIdentityWorkloadAssertion(configuration, request, 'example-portal').pipe(
        Effect.provideService(ExternalIdentityWorkloadAuthorization, authorization),
        Effect.provideService(GatewayIssuer, issuer),
        // `targetAudience` is the downstream gateway audience the grant declares.
        Effect.provideService(ExternalIdentityHttpWorkloadContext, makeContext()),
      );

    const admitted = yield* acquireFor(makeProviderRequest(providerEndpointAudience));
    expect(Redacted.value(admitted)).toBe('Bearer provider-gateway-token-1');
    expect(issueCalls).toEqual([{ audience: 'example-portal', compositionRevision, principal: workloadPrincipal }]);

    // An assertion minted for any other audience is still refused: the guard is a real check.
    const refused = yield* Effect.result(acquireFor(makeProviderRequest(gatewayAudience)));
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure.code).toBe('identity_unavailable');
    }
    expect(issueCalls).toHaveLength(1);

    const substitutedOperation = yield* Effect.result(
      acquireFor({ ...makeProviderRequest(), authenticationOperation: 'reserve' }),
    );
    expect(Result.isFailure(substitutedOperation)).toBe(true);
    if (Result.isFailure(substitutedOperation)) {
      expect(substitutedOperation.failure.code).toBe('identity_unavailable');
    }
    expect(issueCalls).toHaveLength(1);
  }),
);

it.effect('refuses a provider workload assertion when its captured composition revision is no longer approved', () =>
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
      issueDocument: () => Effect.die('Unexpected document issuance in the provider fixture'),
      issueSymmy: () => Effect.die('Unexpected Symmy issuance in the provider fixture'),
      now: () => Effect.succeed(1_700_000_000),
    };
    const result = yield* acquireExternalIdentityWorkloadAssertion(
      configuration,
      makeProviderRequest(),
      'example-portal',
    ).pipe(
      Effect.provideService(ExternalIdentityWorkloadAuthorization, authorization),
      Effect.provideService(GatewayIssuer, issuer),
      Effect.provideService(ExternalIdentityHttpWorkloadContext, makeContext({ compositionRevision: staleRevision })),
      Effect.result,
    );

    expect(issueRevisions).toEqual([staleRevision]);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.code).toBe('identity_unavailable');
      expect(result.failure.cause).toMatchObject({ code: 'gateway_revision_unsupported', stage: 'audience' });
    }
  }),
);

it.effect('projects an ALLOWED provider response into the exact admitted subject, without any binding', () =>
  Effect.gen(function* providerObservation() {
    const calls: ExternalIdentityVerificationRequest[] = [];
    const client: ExternalIdentityVerificationClientService = {
      verify: (_installed, request) => {
        calls.push(request);
        return Effect.succeed(makeAllowedResult(request));
      },
    };
    const context = yield* Layer.build(
      ProviderAdmissionObservationLive.pipe(
        Layer.provide(Layer.merge(providerBase(catalog), Layer.succeed(ExternalIdentityVerificationClient, client))),
      ),
    );
    const service = Context.get(context, TrustedAdmissionObservation);
    const request: ExternalSubjectAdmissionMatch = {
      audience: providerEndpointAudience,
      authContextRef: sessionRef,
      authenticationNamespaceId: namespaceId,
      nonce: '20000000-0000-4000-8000-000000000002',
      operationRef: 'provider-operation-02',
      providerSubjectId: decode(ProviderSubjectIdSchema, providerSubjectId),
      subjectType: 'user',
      tenantId,
    };
    const observation = yield* service.observeExternalSubject(request).pipe(
      Effect.provideService(ExternalIdentityHttpWorkloadContext, {
        authenticationRef: sessionRef,
        compositionRevision,
        operation: 'resolve',
        principal: workloadPrincipal,
        providerSubjectId,
        targetAuthenticationNamespaceId: namespaceId,
      }),
    );

    expect(calls[0]).toMatchObject({
      audience: providerEndpointAudience,
      authenticationNamespaceId: PROVIDER_NAMESPACE,
      providerSubjectId,
      sessionRef,
      tenantId,
    });
    expect(observation).toMatchObject({
      authenticationNamespaceId: namespaceId,
      providerSubjectId,
      subjectType: 'user',
      tenantId,
    });
    expect(Schema.is(ExternalSubjectAdmissionObservationSchema)(observation)).toBe(true);
  }),
);

it.effect('sends the provider receiving audience while preserving a downstream gateway audience', () =>
  Effect.gen(function* providerGatewayObservation() {
    const calls: ExternalIdentityVerificationRequest[] = [];
    const client: ExternalIdentityVerificationClientService = {
      verify: (_installed, request) => {
        calls.push(request);
        return Effect.succeed(makeAllowedResult(request));
      },
    };
    const context = yield* Layer.build(
      ProviderAdmissionObservationLive.pipe(
        Layer.provide(Layer.merge(providerBase(catalog), Layer.succeed(ExternalIdentityVerificationClient, client))),
      ),
    );
    const service = Context.get(context, TrustedAdmissionObservation);
    const request: ExternalSubjectAdmissionMatch = {
      audience: gatewayAudience,
      authContextRef: sessionRef,
      authenticationNamespaceId: namespaceId,
      nonce: '20000000-0000-4000-8000-000000000003',
      operationRef: 'provider-operation-03',
      providerSubjectId: decode(ProviderSubjectIdSchema, providerSubjectId),
      subjectType: 'user',
      tenantId,
    };
    const observation = yield* service
      .observeExternalSubject(request)
      .pipe(Effect.provideService(ExternalIdentityHttpWorkloadContext, makeContext()));

    expect(calls[0]).toMatchObject({
      audience: providerEndpointAudience,
      authenticationNamespaceId: PROVIDER_NAMESPACE,
      providerSubjectId,
      sessionRef,
      tenantId,
    });
    expect(observation).toMatchObject({ audience: gatewayAudience, providerSubjectId });
    expect(Redacted.value(calls[0]?.sessionCredential ?? Redacted.make(''))).toBe(rawSessionCredential);
    expect(inspect(observation, { depth: 8 })).not.toContain('shell-relayed-credential');
  }),
);

const gatewayAdmissionRequest: ExternalSubjectAdmissionMatch = {
  audience: gatewayAudience,
  authContextRef: sessionRef,
  authenticationNamespaceId: namespaceId,
  nonce: '20000000-0000-4000-8000-000000000005',
  operationRef: 'provider-operation-05',
  providerSubjectId: decode(ProviderSubjectIdSchema, providerSubjectId),
  subjectType: 'user',
  tenantId,
};

const observeGatewayContext = Effect.fn(function* observeGatewayContext(
  answer: (request: ExternalIdentityVerificationRequest) => ExternalIdentityVerificationResult,
  context: ExternalIdentityHttpWorkloadContextValue = makeContext(),
  calls: ExternalIdentityVerificationRequest[] = [],
) {
  const client: ExternalIdentityVerificationClientService = {
    verify: (_installed, request) => {
      calls.push(request);
      return Effect.succeed(answer(request));
    },
  };
  const built = yield* Layer.build(
    ProviderAdmissionObservationLive.pipe(
      Layer.provide(Layer.merge(providerBase(catalog), Layer.succeed(ExternalIdentityVerificationClient, client))),
    ),
  );
  return yield* Context.get(built, TrustedAdmissionObservation)
    .observeExternalSubject(gatewayAdmissionRequest)
    .pipe(Effect.provideService(ExternalIdentityHttpWorkloadContext, context), Effect.flip);
});

it.effect('refuses a gateway context without a session credential before calling the provider', () =>
  Effect.gen(function* referenceOnlyObservation() {
    const calls: ExternalIdentityVerificationRequest[] = [];
    const { sessionCredential: _sessionCredential, ...referenceOnly } = makeContext();
    const failure = yield* observeGatewayContext(makeAllowedResult, referenceOnly, calls);

    expect(failure.code).toBe('identity_forbidden');
    expect(calls).toEqual([]);
  }),
);

it.effect('refuses a binding named before the provider answered for the subject', () =>
  Effect.gen(function* prematureBinding() {
    const calls: ExternalIdentityVerificationRequest[] = [];
    const failure = yield* observeGatewayContext(
      makeAllowedResult,
      makeContext({
        binding: {
          authBindingId: '10000000-0000-4000-8000-000000000003',
          bindingRevision: 7,
          principalId: boundPrincipalId,
        },
      }),
      calls,
    );

    expect(failure.code).toBe('identity_invalid');
    expect(calls).toEqual([]);
  }),
);

it.effect('fails closed when the provider allows a gateway context without attesting possession', () =>
  Effect.gen(function* unattestedObservation() {
    const failure = yield* observeGatewayContext((request) => {
      const { sessionCredential: _sessionCredential, ...referenceOnly } = request;
      return makeAllowedResult(referenceOnly);
    });

    expect(failure.code).toBe('identity_unavailable');
  }),
);

it.effect('keeps a rejected session distinct from an unavailable provider verifier', () =>
  Effect.gen(function* distinctProviderOutcomes() {
    const codes: string[] = [];
    for (const outcome of ['REJECTED', 'UNAVAILABLE'] as const) {
      const failure = yield* observeGatewayContext((request) =>
        decode(ExternalIdentityVerificationResultSchema, { nonce: request.nonce, observedAt: now, outcome }),
      );
      codes.push(failure.code);
      expect(inspect(failure, { depth: 8 })).not.toContain('shell-relayed-credential');
    }

    expect(codes).toEqual(['identity_forbidden', 'identity_unavailable']);
  }),
);

it.effect('routes the production deployment client to the verification path the provider module declares', () =>
  Effect.gen(function* productionDeploymentClient() {
    const outboundUrls: string[] = [];
    const outboundAssertions: string[] = [];
    const outboundHeaders: Headers[] = [];
    const outboundOperations: string[] = [];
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
          apiBaseUrl: '/shell-super-app-api/module-api/example-portal/test-build/example-portal-api',
          compositionRevision: revision,
          expiresAt: nowMillis + 30_000,
          token: 'provider-workload-token',
        });
      },
      issueDocument: () => Effect.die('Unexpected document issuance in the provider fixture'),
      issueSymmy: () => Effect.die('Unexpected Symmy issuance in the provider fixture'),
      now: () => Effect.succeed(1_700_000_000),
    };
    const fakeFetch: typeof fetch = (input, init) => {
      const outboundRequest = new Request(input, init);
      outboundUrls.push(outboundRequest.url);
      outboundHeaders.push(outboundRequest.headers);
      outboundAssertions.push(outboundRequest.headers.get('authorization') ?? '');
      // The native Effect JSON encoder sends UTF-8 bytes to the Fetch adapter.
      const rawBody = new TextDecoder().decode(Schema.decodeUnknownSync(Schema.Uint8Array)(init?.body));
      const request = Schema.decodeUnknownSync(ExternalIdentityVerificationRequestSchema)(
        Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(rawBody),
      );
      outboundOperations.push(request.operation);
      return Promise.resolve(Response.json(makeAllowedResult(request), { status: 200 }));
    };
    const match = {
      audience: providerEndpointAudience,
      authContextRef: sessionRef,
      authenticationNamespaceId: namespaceId,
      nonce: '20000000-0000-4000-8000-000000000004',
      operationRef: 'provider-operation-04',
      providerSubjectId: decode(ProviderSubjectIdSchema, providerSubjectId),
      subjectType: 'user' as const,
      tenantId,
    };
    const context = yield* Layer.build(
      Layer.merge(
        makeExternalIdentityProviderDeployment(rawConfiguration).externalIdentityDeploymentLayer,
        ExternalIdentityProviderNamespaceRegistryLive.pipe(Layer.provide(providerBase(catalog))),
      ).pipe(Layer.provide(Layer.succeed(ShellInstalledModuleCatalog, catalog))),
    );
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
      Effect.provideContext(context),
      Effect.provideService(ExternalIdentityWorkloadAuthorization, workloadAuthorization),
      Effect.provideService(GatewayIssuer, issuer),
      Effect.provideService(Clock.Clock, fixedClock),
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(personRequest())),
    );
    yield* run;

    expect(outboundUrls).toEqual([`${PROVIDER_RELEASE_ORIGIN}example-portal-api/portal/internal/verify`]);
    expect(outboundOperations).toEqual([declaration.verification.operation]);
    expect(outboundAssertions).toEqual(['Bearer provider-workload-token']);
    expectPerson(outboundHeaders[0]);
  }),
);

it.effect('registers the configured namespace only while an installed module declares it', () =>
  Effect.gen(function* registryFollowsComposition() {
    const declared = yield* lookupWith(catalog, namespaceId);
    expect(Option.getOrUndefined(declared)?.provider).toBe(declaration.provider);
    const undeclared = yield* lookupWith(catalogDeclaring([]), namespaceId);
    expect(Option.isNone(undeclared)).toBe(true);
    const otherNamespace = yield* lookupWith(catalog, workloadNamespaceId);
    expect(Option.isNone(otherNamespace)).toBe(true);
  }),
);

/*
 * `delegation-revalidate` is the operator's opt-in for Shell's own question about a customer session. No HTTP request
 * may reach it, and it must widen nothing else the deployment grants.
 */
const revalidationConfiguration = decode(ExternalIdentityProviderConfigurationSchema, {
  ...rawConfiguration,
  grants: [
    ...rawConfiguration.grants,
    {
      operation: 'delegation-revalidate',
      receivingAudience: providerEndpointAudience,
      targetAudience: 'privacy-destination',
      targetAuthenticationNamespaceId: PROVIDER_NAMESPACE,
      tenantId,
      workloadAuthenticationNamespaceId: workloadNamespaceId,
      workloadPrincipalId,
    },
  ],
});

it.effect('adds no Shell receiving audience for a delegation revalidation grant', () =>
  Effect.sync(() => {
    expect(
      externalIdentityProviderRegistrationOf(revalidationConfiguration, installed.declaration).allowedAudiences,
    ).toEqual([providerEndpointAudience, gatewayAudience]);
  }),
);

it.effect('admits nobody through the external identity admission under the revalidation operation', () =>
  Effect.gen(function* revalidationIsNoAdmission() {
    const calls: ExternalIdentityVerificationRequest[] = [];
    const failure = yield* observeGatewayContext(
      makeAllowedResult,
      makeContext({ operation: 'delegation-revalidate' }),
      calls,
    );

    expect(failure.code).toBe('identity_invalid');
    expect(calls).toEqual([]);
  }),
);

it.effect(
  'revalidates a delegated session by reference under its own operation, admitting the calling module only',
  () =>
    Effect.gen(function* delegatedSessionRevalidation() {
      const calls: {
        context: Option.Option<ExternalIdentityHttpWorkloadContextValue>;
        request: ExternalIdentityVerificationRequest;
      }[] = [];
      const client: ExternalIdentityVerificationClientService = {
        verify: (_installed, request) =>
          Effect.serviceOption(ExternalIdentityHttpWorkloadContext).pipe(
            Effect.map((context) => {
              calls.push({ context, request });
              // The first question finds the session live, the second finds it ended.
              return calls.length === 1
                ? makeAllowedResult(request)
                : decode(ExternalIdentityVerificationResultSchema, {
                    nonce: request.nonce,
                    observedAt: now,
                    outcome: 'REJECTED',
                  });
            }),
          ),
      };
      const built = yield* Layer.build(
        ProviderDelegatedSessionAuthorityLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              providerBase(catalog),
              Layer.succeed(ExternalIdentityVerificationClient, client),
              ShellCryptoLive,
            ),
          ),
        ),
      );
      const authority = Context.get(built, DelegatedExternalSessionAuthority);
      const question = {
        compositionRevision,
        destinationAudience: 'privacy-destination',
        providerSubjectId,
        receivingAudience: 'pricing',
        sessionRef,
        tenantId,
        verifier: workloadPrincipal,
      };
      const live = yield* authority.revalidate(question);
      const refused = yield* authority.revalidate(question);

      expect(calls[0]?.request).toMatchObject({
        audience: providerEndpointAudience,
        authenticationOperation: 'delegation-revalidate',
        operation: declaration.verification.operation,
        providerSubjectId,
        sessionRef,
        tenantId,
      });
      expect(calls[0]?.request.sessionCredential).toBeUndefined();
      expect(Option.getOrUndefined(calls[0]?.context ?? Option.none())).toMatchObject({
        operation: 'delegation-revalidate',
        targetAudience: 'privacy-destination',
        targetAuthenticationNamespaceId: namespaceId,
      });
      const registration = yield* Context.get(Option.getOrThrow(live), AuthenticationNamespaceRegistry).lookup(
        namespaceId,
      );
      expect(Option.getOrUndefined(registration)?.allowedAudiences).toEqual(['pricing']);
      expect(Option.getOrUndefined(registration)?.requiresOperationAdmission).toBe(false);
      expect(Option.isNone(refused)).toBe(true);
    }),
);

const resolverGrant = { ...rawConfiguration.grants[0], resolveWorkload: 'core.identity-resolver' };
const resolverConfiguration = decode(ExternalIdentityProviderConfigurationSchema, {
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
      Schema.is(ExternalIdentityProviderConfigurationSchema)({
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
        const current = yield* catalog.load;
        const { revision } = current.composition;
        let release: 'current' | 'changed' | 'unavailable' = 'current';
        const requests: ExternalIdentityVerificationRequest[] = [];
        const fakeFetch: typeof fetch = (input, init) => {
          const outbound = new Request(input, init);
          expect(outbound.headers.get('authorization')).toBe('Bearer installed-issuer');
          const request = Schema.decodeUnknownSync(Schema.fromJsonString(ExternalIdentityVerificationRequestSchema))(
            new TextDecoder().decode(Schema.decodeUnknownSync(Schema.Uint8Array)(init?.body)),
          );
          requests.push(request);
          const answer = makeAllowedResult(request);
          if (requests.length === 3) {
            return Promise.resolve(Response.json({ ...answer, providerSubjectId: 'another-subject' }));
          }
          if (requests.length === 4) {
            return Promise.resolve(Response.json({ ...answer, observedAt: DateTime.makeUnsafe(nowMillis - 60_000) }));
          }
          if (requests.length === 5) {
            release = 'changed';
          }
          if (requests.length === 6) {
            release = 'unavailable';
          }
          return Promise.resolve(Response.json(answer));
        };
        const activeCatalog: ShellInstalledModuleCatalogService = {
          load: Effect.gen(function* loadCatalog() {
            if (release === 'unavailable') {
              return yield* new InstalledModuleCatalogUnavailableError({ reason: 'Catalog reload failed' });
            }
            return release === 'changed'
              ? { ...current, composition: { ...current.composition, revision: compositionRevision } }
              : current;
          }),
        };
        const deployment = makeExternalIdentityProviderDeployment(resolverConfiguration);
        const deploymentContext = yield* Layer.build(deployment.externalIdentityDeploymentLayer).pipe(
          Effect.provideService(ShellInstalledModuleCatalog, activeCatalog),
        );
        const installation = Context.get(deploymentContext, SessionSubjectInstallation);
        const services = yield* Layer.build(
          installation.layer.pipe(
            Layer.provide(externalIdentityWorkloadAuthorizationLive.pipe(Layer.provide(enrolledModuleCredentials([])))),
          ),
        ).pipe(
          Effect.provideService(ShellInstalledModuleCatalog, activeCatalog),
          Effect.provideService(GatewayIssuer, {
            issue: ({ audience, compositionRevision: issued, principal }) => {
              expect(audience).toBe(PROVIDER_APP_ID);
              expect(issued).toBe(revision);
              expect(principal).toBe(workloadPrincipal);
              return Effect.succeed({
                apiBaseUrl: '/example-portal-api',
                compositionRevision: issued,
                expiresAt: nowMillis + 30_000,
                token: 'installed-issuer',
              });
            },
            issueDocument: () => Effect.die('Unexpected document issuance in the provider fixture'),
            issueSymmy: () => Effect.die('Unexpected Symmy issuance in the provider fixture'),
            now: () => Effect.succeed(1_700_000_000),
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
          authenticationOperation: 'resolve',
          operation: declaration.verification.operation,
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
