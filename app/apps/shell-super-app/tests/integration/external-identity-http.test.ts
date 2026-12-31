import {
  ActionCommitIndeterminate,
  ActionRuntime,
  LegalEntityContext,
  PrincipalResolver,
  ReadPermissionDenied,
  ReadRuntime,
  TrustedPrincipalContextSchema,
  makeOperationalScopeResolver,
} from '@app/core-runtime';
import type { ActionRuntimeService, ReadRuntimeService } from '@app/core-runtime';
import {
  AuthenticationNamespaceRegistrationSchema,
  ChangePrincipalBindingStatusResultSchema,
  ExternalIdentityError,
  ExternalAuthenticationSubjectSchema,
  ExternalSubjectAdmissionObservationSchema,
  ReadPrincipalBindingPayloadSchema,
  ReadPrincipalBindingResultSchema,
  ResolveExternalSubjectResultSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import {
  AuthenticationNamespaceRegistry,
  TrustedAdmissionObservation,
  TrustedExternalSubjectAdmissionService,
  externalIdentityFailure,
  makeAuthenticationNamespaceRegistry,
  makeTrustedExternalSubjectAdmissionService,
} from '@app/core-runtime/auth/external-identity-admission';
import type { TrustedAdmissionObservationService } from '@app/core-runtime/auth/external-identity-admission';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistration,
} from '@app/core-runtime/auth/staff-authentication-namespace';
import { HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { Clock, Context, DateTime, Effect, Layer, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { expect, it } from 'effect-rstest';
import { inspect } from 'node:util';
import { ExternalIdentityHttpWorkloadContext } from '../../api/auth/external-identity/request-context.ts';

import { enrolledModuleCredentials, noInternalWorkloadPrincipals } from '../support/module-credential-enrolment.ts';

import { GatewayIssuer } from '../../api/auth/gateway-issuer.ts';
import { makeInstalledModuleCatalogLayer } from '../../api/modules/installed-module-catalog.ts';
import { ApiKeyService } from '../../api/auth/api-key-service.ts';
import { ExternalIdentityApi, STOREFRONT_ACCESS_TOKEN_USE } from '@app/shared-contracts';
import { ExternalIdentityUnavailableProblemSchema } from '@app/shared-contracts/external-identity';
import {
  ExternalIdentityHttpConfigurationSchema,
  ExternalIdentityHttpConfigurationService,
  externalIdentityWorkloadAuthorizationLive,
  externalIdentityStandaloneGroupLive,
} from '../../api/auth/external-identity/index.ts';
import { makeShellTestAccessGate } from '../support/access-decision-double.ts';
import { makeApiKeyServiceDouble, makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';
import { makeStorefrontClientAdmissionDouble } from '../support/storefront-client-admission-double.ts';
import {
  StorefrontClientAdmission,
  StorefrontClientRefused,
  StorefrontClientUnavailable,
} from '../../api/auth/storefront-client/admission.ts';
import type { StorefrontClientAdmissionService } from '../../api/auth/storefront-client/admission.ts';
import { GatewayDelegationVerification } from '../../api/auth/gateway-delegation-verification.ts';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { actionCoreFailure, actionSuccess, makeActionRuntimeDouble } from '../support/action-runtime-double.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';

const tenantId = '30000000-0000-4000-8000-000000000001';
const workloadPrincipalId = '40000000-0000-4000-8000-000000000001';
const workloadBindingId = '45000000-0000-4000-8000-000000000001';
const customerBindingId = '70000000-0000-4000-8000-000000000001';
const customerPrincipalId = '70000000-0000-4000-8000-000000000002';
const customerProviderSubjectId = 'fixture-customer-subject';
const customerBindingRevision = 4;
const staffNamespace = STAFF_AUTHENTICATION_NAMESPACE_ID;
const customerNamespace = 'test.customer.external.v1';
const audience = 'shell-super-app';
const gatewayAudience = 'commerce-customer-context';
const attesterPrincipalId = '50000000-0000-4000-8000-000000000001';
const admissionNow = DateTime.makeUnsafe('2026-09-17T00:00:00.000Z');
const correlationIdSchema = Schema.String.pipe(Schema.brand('CorrelationId'));
const emptyRequestContext = Context.makeUnsafe<unknown>(new Map());

const decode = <S extends Schema.ConstraintDecoder<unknown>, Value>(schema: S, input: Value): S['Type'] =>
  Schema.decodeUnknownSync(schema)(input);

const bindingReadResult = decode(ReadPrincipalBindingResultSchema, {
  authBindingId: customerBindingId,
  authenticationNamespaceId: customerNamespace,
  bindingRevision: customerBindingRevision,
  bindingStatus: 'active',
  originalInvocationId: null,
  outcome: 'FOUND',
  principalId: customerPrincipalId,
  principalStatus: 'active',
  tenantStatus: 'active',
});
const bindingReadWireResult = {
  ...bindingReadResult,
  originalInvocationId: null,
};

const resolveResult = decode(ResolveExternalSubjectResultSchema, {
  authBindingId: customerBindingId,
  authenticationNamespaceId: customerNamespace,
  bindingRevision: customerBindingRevision,
  bindingStatus: 'active',
  outcome: 'RESOLVED',
  principalId: customerPrincipalId,
  tenantId,
});

const revokedResult = decode(ChangePrincipalBindingStatusResultSchema, {
  authBindingId: customerBindingId,
  bindingRevision: 5,
  bindingStatus: 'revoked',
  previousStatus: 'active',
  principalId: customerPrincipalId,
  transitionRef: '80000000-0000-4000-8000-000000000001',
});

const configuration = decode(ExternalIdentityHttpConfigurationSchema, {
  grants: [
    {
      operation: 'read',
      receivingAudience: audience,
      targetAuthenticationNamespaceId: customerNamespace,
      tenantId,
      workloadAuthenticationNamespaceId: staffNamespace,
      workloadPrincipalId,
    },
    {
      operation: 'status',
      receivingAudience: audience,
      targetAuthenticationNamespaceId: customerNamespace,
      tenantId,
      workloadAuthenticationNamespaceId: staffNamespace,
      workloadPrincipalId,
    },
    {
      operation: 'resolve',
      receivingAudience: audience,
      targetAuthenticationNamespaceId: customerNamespace,
      tenantId,
      workloadAuthenticationNamespaceId: staffNamespace,
      workloadPrincipalId,
    },
    {
      operation: 'gateway-context',
      receivingAudience: audience,
      targetAudience: gatewayAudience,
      targetAuthenticationNamespaceId: customerNamespace,
      tenantId,
      workloadAuthenticationNamespaceId: staffNamespace,
      workloadPrincipalId,
    },
  ],
  providerEndpointAudience: audience,
});

const testCrypto = SecureRandom.make((size) => new Uint8Array(size));

const authenticationNamespaceRegistry = makeAuthenticationNamespaceRegistry([
  decode(AuthenticationNamespaceRegistrationSchema, {
    allowedAudiences: [audience, gatewayAudience],
    authenticationNamespaceId: customerNamespace,
    provider: 'fixture-provider',
    requiresOperationAdmission: true,
    reservationPrincipalKind: 'human',
    subjectTypes: ['user'],
    trustedAttesterPrincipalIds: [attesterPrincipalId],
  }),
]);

/** The second of the issuer's database: what it answers as now, and when the access token of a channel client was signed. */
const issuerSeconds = 1_700_000_000;

const makeAdmissionClock = (initial: DateTime.Utc): Clock.Clock => {
  const currentMillis = DateTime.toEpochMillis(initial);
  return {
    currentTimeMillis: Effect.succeed(currentMillis),
    currentTimeMillisUnsafe: () => currentMillis,
    currentTimeNanos: Effect.succeed(BigInt(currentMillis) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(currentMillis) * 1_000_000n,
    monotonicTimeNanos: Effect.succeed(BigInt(currentMillis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(currentMillis) * 1_000_000n,
    sleep: () => Effect.void,
  };
};

interface ObservedAdmission {
  readonly admissionInput: string;
  readonly sessionCredential: Redacted.Redacted | undefined;
}

interface AdmissionProbe {
  readonly failure?: 'identity_forbidden' | 'identity_unavailable';
  readonly observed: ObservedAdmission[];
}

/** What Core answers about the subject's binding: the governed binding Read, then the Read that decides it. */
interface SubjectRefusal {
  readonly binding: Effect.Effect<typeof ReadPrincipalBindingResultSchema.Type, ExternalIdentityError>;
  readonly resolve: ExternalIdentityError['code'];
}

const makeSubjectAdmissionService = (observedAudiences: string[], probe: AdmissionProbe) => {
  const timeline = makeAdmissionClock(admissionNow);
  const observer: TrustedAdmissionObservationService = {
    observeAuthentication: () => Effect.die('The subject observer does not authenticate sessions'),
    observeExternalSubject: (input) =>
      Effect.gen(function* observeFixtureSubject() {
        const context = yield* Effect.serviceOption(ExternalIdentityHttpWorkloadContext);
        observedAudiences.push(input.audience);
        probe.observed.push({
          admissionInput: inspect(input, { depth: 8 }),
          sessionCredential: Option.getOrUndefined(context)?.sessionCredential,
        });
        if (probe.failure !== undefined) {
          return yield* Effect.fail(externalIdentityFailure(probe.failure, 'The fixture provider refused'));
        }
        return decode(ExternalSubjectAdmissionObservationSchema, {
          ...input,
          expiresAt: DateTime.add(admissionNow, { milliseconds: 4000 }),
          observedAt: admissionNow,
        });
      }),
  };
  const service = makeTrustedExternalSubjectAdmissionService({ attesterPrincipalId, maxAdmissionWindowMillis: 5000 });
  return {
    admit: (input: Parameters<typeof service.admit>[0]) =>
      service
        .admit(input)
        .pipe(
          Effect.provideService(AuthenticationNamespaceRegistry, authenticationNamespaceRegistry),
          Effect.provideService(TrustedAdmissionObservation, observer),
          Effect.provideService(Clock.Clock, timeline),
        ),
  };
};

const makeReadRuntime = (
  readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[],
  resolvedSubjects: Schema.Schema.Type<typeof ExternalAuthenticationSubjectSchema>[],
  refusal: SubjectRefusal | undefined,
): ReadRuntimeService => ({
  runRead: (input) => {
    if (input.registration.descriptor.readKey === 'core.identity.read-principal-binding') {
      const decodedInput = Schema.decodeUnknownSync(ReadPrincipalBindingPayloadSchema)(input.input);
      readPayloads.push(decodedInput);
      return refusal === undefined ? Effect.succeed(bindingReadResult) : refusal.binding;
    }
    if (input.registration.descriptor.readKey === 'core.identity.resolve-external-subject') {
      const decodedSubject = Schema.decodeUnknownSync(ExternalAuthenticationSubjectSchema)(input.input);
      resolvedSubjects.push(decodedSubject);
      return refusal === undefined
        ? Effect.succeed(resolveResult)
        : Effect.fail(new ExternalIdentityError({ code: refusal.resolve }));
    }
    if (input.registration.descriptor.readKey === 'core.identity.read-binding-subject') {
      return Effect.succeed(
        decode(ExternalAuthenticationSubjectSchema, {
          authenticationNamespaceId: customerNamespace,
          providerSubjectId: customerProviderSubjectId,
          subjectType: 'user',
        }),
      );
    }
    return Effect.die('The HTTP fixture received an unexpected read registration');
  },
});

/** The storefront edge of a case: its released contract, module credential and the access token verifier. */
interface ChannelEdge {
  readonly admission: Partial<StorefrontClientAdmissionService>;
  /** The reads the workload itself is not permitted to make. */
  readonly deniedReads?: readonly string[] | undefined;
  readonly keys: ReturnType<typeof createLocalJWKSet>;
}
const edgeAppId = 'commerce-storefront-api';
const workloadRefusal = '"refusal":"workload"';
const edgeModuleKey = 'edge-module-api-key';
const edgeProviderKeyId = 'better-auth-edge-key';
const gatewayIssuerUrl = 'https://shell.fixture.test';
const legalEntityId = '35000000-0000-4000-8000-000000000001';
const trustedStorefrontId = 'storefront-a';

const makeServer = (
  outcomes: Parameters<typeof makeActionRuntimeDouble>[0],
  readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[],
  resolvedSubjects: Schema.Schema.Type<typeof ExternalAuthenticationSubjectSchema>[] = [],
  deploymentConfiguration = configuration,
  probe?: AdmissionProbe,
  channel?: ChannelEdge,
  refusal?: SubjectRefusal,
) =>
  Effect.gen(function* makeHttpServer() {
    const snapshot = yield* makeCompositionSnapshot(
      channel === undefined
        ? []
        : [makeModuleContractFixture({ appId: edgeAppId, moduleId: 'commerce.storefront-api' })],
    );
    const compositionRevision = snapshot.composition.revision;
    const edgeBuildMarker = snapshot.composition.modules[0]?.deployment.buildMarker ?? '';
    let verificationCalls = 0;
    let authorityCalls = 0;
    const actionRuntime = makeActionRuntimeDouble(outcomes);
    const apiKeyService = makeApiKeyServiceDouble({
      verify: (rawKey) => {
        verificationCalls += 1;
        if (rawKey === edgeModuleKey) {
          return Effect.succeed({ providerKeyId: edgeProviderKeyId });
        }
        return rawKey === 'workload-api-key'
          ? Effect.succeed({ providerKeyId: 'better-auth-workload-key' })
          : Effect.die('Unexpected API key in the HTTP fixture');
      },
    });
    const principalResolver = makePrincipalResolverDouble({
      authenticationNamespaceId: staffNamespace,
      resolveBetterAuthApiKey: (providerKeyId) =>
        providerKeyId === 'better-auth-workload-key' || providerKeyId === edgeProviderKeyId
          ? Effect.succeed({
              authBindingId: workloadBindingId,
              displayName: 'Fixture workload',
              principalId: workloadPrincipalId,
              principalKind: 'service',
              tenantId,
            })
          : Effect.die('Unexpected provider key in the HTTP fixture'),
    });
    const readRuntime = makeReadRuntime(readPayloads, resolvedSubjects, refusal);
    // Real Core scope admission, with repository facts controlled only by this unit fixture.
    // STAFF is registered for the actual Shell receiver; the provider remains a different audience.
    const receivingRegistry = makeAuthenticationNamespaceRegistry([
      yield* staffAuthenticationNamespaceRegistration([audience]),
    ]);
    const scopeResolver = yield* makeOperationalScopeResolver(
      {
        load: () =>
          Effect.succeed({
            bindingAuthenticationNamespaceId: staffNamespace,
            bindingPrincipalId: workloadPrincipalId,
            bindingRevision: 1,
            bindingRevokedAt: null,
            bindingStatus: 'active',
            bindingSubjectType: 'api_key',
            bindingTenantId: tenantId,
            legalEntityStatus: null,
            legalEntityTenantId: null,
            principalStatus: 'active',
            principalTenantId: tenantId,
            tenantStatus: 'active',
          }),
      },
      {
        decide: () => Effect.die('No support impersonation belongs in this workload fixture'),
        selectableLegalEntities: () => Effect.die('No selected Legal Entity belongs in this tenant-only fixture'),
      },
    ).pipe(Effect.provideService(SecureRandom.SecureRandom, testCrypto));
    const admitWorkload = (input: Parameters<typeof scopeResolver.resolve>[0]) =>
      scopeResolver.resolve(input).pipe(Effect.provideService(AuthenticationNamespaceRegistry, receivingRegistry));
    const invocationContextSchema = Schema.Struct({
      audience: Schema.optionalKey(Schema.String),
      principal: TrustedPrincipalContextSchema,
      transport: Schema.Struct({ correlationId: correlationIdSchema }),
    });
    const scopedReadRuntime: ReadRuntimeService = {
      runRead: (input) =>
        Effect.gen(function* scopedReceivingRead() {
          const { transport, ...scope } = yield* Schema.decodeUnknownEffect(invocationContextSchema)(input).pipe(
            Effect.orDie,
          );
          yield* admitWorkload({
            ...scope,
            correlationId: transport.correlationId,
            legalEntityScope: input.registration.descriptor.legalEntityScope,
          });
          if (channel?.deniedReads?.includes(input.registration.descriptor.readKey) === true) {
            return yield* new ReadPermissionDenied({
              code: 'read_permission_denied',
              reason: 'Denied to the workload',
            });
          }
          return yield* readRuntime.runRead(input);
        }),
    };
    const scopedActionRuntime: ActionRuntimeService = {
      ...actionRuntime.runtime,
      runAction: (input) =>
        Effect.gen(function* scopedReceivingAction() {
          const { transport, ...scope } = yield* Schema.decodeUnknownEffect(invocationContextSchema)(input).pipe(
            Effect.orDie,
          );
          yield* admitWorkload({
            ...scope,
            correlationId: transport.correlationId,
            legalEntityScope: input.registration.descriptor.legalEntityScope,
          });
          return yield* actionRuntime.runtime.runAction(input);
        }),
    };
    const providerAudiences: string[] = [];
    const admissionService = makeSubjectAdmissionService(providerAudiences, probe ?? { observed: [] });
    const issuedPrincipals: string[] = [];
    const gatewayIssuer: GatewayIssuer['Service'] = {
      issue: (input) => {
        expect(input.compositionRevision).toBe(compositionRevision);
        issuedPrincipals.push(inspect(input, { depth: 8 }));
        return Effect.succeed({
          apiBaseUrl:
            '/shell-super-app-api/module-api/commerce-customer-context/test-build/commerce-customer-context-api',
          compositionRevision,
          expiresAt: issuerSeconds + 300,
          token: 'fixture-gateway-token',
        });
      },
      issueDocument: () => Effect.die('Unexpected document issuance in the provider fixture'),
      issueSymmy: () => Effect.die('Unexpected Symmy issuance in this fixture'),
      now: () => Effect.succeed(issuerSeconds),
    };
    const dependencies = Layer.mergeAll(
      Layer.succeed(ActionRuntime, scopedActionRuntime),
      Layer.succeed(ApiKeyService, apiKeyService),
      Layer.succeed(ExternalIdentityHttpConfigurationService, deploymentConfiguration),
      Layer.succeed(GatewayIssuer, gatewayIssuer),
      Layer.succeed(PrincipalResolver, principalResolver),
      Layer.succeed(ReadRuntime, scopedReadRuntime),
      Layer.succeed(SecureRandom.SecureRandom, testCrypto),
      Layer.succeed(TrustedExternalSubjectAdmissionService, admissionService),
      Layer.succeed(StorefrontClientAdmission, makeStorefrontClientAdmissionDouble(channel?.admission)),
      Layer.succeed(GatewayDelegationVerification, {
        load:
          channel === undefined
            ? Effect.die('No channel client belongs in this fixture')
            : Effect.succeed({ issuer: gatewayIssuerUrl, keys: channel.keys }),
      }),
      Layer.succeed(LegalEntityContext, {
        listActiveForTenant: () => Effect.die('The HTTP fixture selects one company'),
        validateSelection: (_tenant, selected) => Effect.succeed({ legalEntityId: selected, legalName: 'Seller' }),
      }),
      Layer.succeed(AccessDecisionGate, makeShellTestAccessGate({ selectableLegalEntityIds: [legalEntityId] })),
      enrolledModuleCredentials(
        channel === undefined
          ? []
          : [
              {
                appId: edgeAppId,
                providerKeyId: edgeProviderKeyId,
                release: { buildMarker: edgeBuildMarker, compositionRevision },
              },
            ],
      ),
      makeInstalledModuleCatalogLayer(
        Effect.sync(() => {
          authorityCalls += 1;
          return snapshot;
        }),
      ),
    );
    return {
      actionRuntime,
      admitWorkload,
      authorityCalls: () => authorityCalls,
      compositionRevision,
      edgeBuildMarker,
      issuedPrincipals,
      providerAudiences,
      server: HttpRouter.toWebHandler(
        HttpApiBuilder.layer(ExternalIdentityApi).pipe(
          Layer.provide(externalIdentityStandaloneGroupLive),
          Layer.provide(externalIdentityWorkloadAuthorizationLive),
          Layer.provide(noInternalWorkloadPrincipals),
          Layer.provide(dependencies),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
      verificationCalls: () => verificationCalls,
    };
  });

const statusRequest = (compositionRevision: string) =>
  new Request('https://fixture.ontos.test/auth/identity/external/binding/status', {
    body: JSON.stringify({
      change: {
        authBindingId: customerBindingId,
        expectedRevision: 4,
        reason: 'Remove fixture binding',
        requestedStatus: 'revoked',
      },
      compositionRevision,
    }),
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'fixture-status-idempotency',
      'x-api-key': 'workload-api-key',
      'x-correlation-id': 'fixture-status-correlation',
    },
    method: 'POST',
  });

const readRequest = () =>
  new Request('https://fixture.ontos.test/auth/identity/external/bindings/read', {
    body: JSON.stringify({ authBindingId: customerBindingId, lookup: 'binding' }),
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'workload-api-key',
      'x-correlation-id': 'fixture-read-correlation',
    },
    method: 'POST',
  });

const resolveRequest = (compositionRevision: string) =>
  new Request('https://fixture.ontos.test/auth/identity/external/resolve', {
    body: JSON.stringify({
      authenticationNamespaceId: customerNamespace,
      authenticationRef: 'fixture-customer-authentication',
      compositionRevision,
      providerSubjectId: customerProviderSubjectId,
      subjectType: 'user',
    }),
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'workload-api-key',
      'x-correlation-id': 'fixture-resolve-correlation',
    },
    method: 'POST',
  });

const acquireServer = (fixture: Effect.Success<ReturnType<typeof makeServer>>) =>
  Effect.acquireRelease(Effect.succeed(fixture.server), (runtimeServer) =>
    Effect.promise(() => runtimeServer.dispose()),
  );

const rawSessionCredential = 'commerce-portal.session_token=fixture-client-held-credential';

// `JSON.stringify` drops an undefined member, so a null credential leaves a reference-only request.
const gatewayRequest = (compositionRevision: string, sessionCredential: string | null = rawSessionCredential) =>
  new Request('https://fixture.ontos.test/auth/identity/external/gateway-context', {
    body: JSON.stringify({
      audience: gatewayAudience,
      authenticationNamespaceId: customerNamespace,
      authenticationRef: 'fixture-customer-authentication',
      compositionRevision,
      providerSubjectId: customerProviderSubjectId,
      sessionCredential: sessionCredential ?? undefined,
      subjectType: 'user',
    }),
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'workload-api-key',
      'x-correlation-id': 'fixture-gateway-correlation',
    },
    method: 'POST',
  });

it.live('runs binding-id HTTP reads and provider-independent revoke through the governed seams', () =>
  Effect.gen(function* externalIdentityHttpScenario() {
    const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
    const fixture = yield* makeServer([actionSuccess(revokedResult)], readPayloads);
    const server = yield* acquireServer(fixture);

    const readResponse = yield* Effect.promise(() => server.handler(readRequest(), emptyRequestContext));
    const readBody = yield* Effect.promise(() => readResponse.json());
    expect({ body: readBody, payloads: readPayloads, status: readResponse.status }).toEqual({
      body: bindingReadWireResult,
      payloads: [{ authBindingId: customerBindingId, lookup: 'binding' }],
      status: 200,
    });
    expect(readPayloads[0]).toEqual({ authBindingId: customerBindingId, lookup: 'binding' });

    const statusResponse = yield* Effect.promise(() =>
      server.handler(statusRequest(fixture.compositionRevision), emptyRequestContext),
    );
    const statusBody = yield* Effect.promise(() => statusResponse.json());
    expect({
      body: statusBody,
      invocations: fixture.actionRuntime.invocationCount(),
      status: statusResponse.status,
    }).toEqual({
      body: revokedResult,
      invocations: 1,
      status: 200,
    });
    expect(fixture.actionRuntime.invocationCount()).toBe(1);
  }),
);

it.live('projects resolve and gateway subjects before the Core read decoder', () =>
  Effect.gen(function* externalIdentitySubjectProjectionScenario() {
    const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
    const resolvedSubjects: Schema.Schema.Type<typeof ExternalAuthenticationSubjectSchema>[] = [];
    const fixture = yield* makeServer([], readPayloads, resolvedSubjects);
    const server = yield* acquireServer(fixture);

    const resolveResponse = yield* Effect.promise(() =>
      server.handler(resolveRequest(fixture.compositionRevision), emptyRequestContext),
    );
    const resolveBody = yield* Effect.promise(() => resolveResponse.json());
    expect({ body: resolveBody, status: resolveResponse.status }).toEqual({
      body: resolveResult,
      status: 200,
    });

    const gatewayResponse = yield* Effect.promise(() =>
      server.handler(gatewayRequest(fixture.compositionRevision), emptyRequestContext),
    );
    const gatewayBody = yield* Effect.promise(() => gatewayResponse.json());
    expect({ body: gatewayBody, status: gatewayResponse.status }).toEqual({
      body: {
        apiBaseUrl:
          '/shell-super-app-api/module-api/commerce-customer-context/test-build/commerce-customer-context-api',
        compositionRevision: fixture.compositionRevision,
        expiresAt: issuerSeconds + 300,
        token: 'fixture-gateway-token',
      },
      status: 200,
    });
    expect(resolvedSubjects).toEqual([
      {
        authenticationNamespaceId: customerNamespace,
        providerSubjectId: customerProviderSubjectId,
        subjectType: 'user',
      },
      {
        authenticationNamespaceId: customerNamespace,
        providerSubjectId: customerProviderSubjectId,
        subjectType: 'user',
      },
    ]);
    // One governed Read each: an admitted subject needs no binding Read before the provider answers.
    expect(readPayloads).toEqual([]);
    expect(fixture.authorityCalls()).toBe(2);
  }),
);

it.live('refuses a missing, foreign, revoked or ineligible binding as before, with its binding Read on record', () =>
  Effect.gen(function* refusedBindings() {
    const missing = {
      binding: Effect.succeed(decode(ReadPrincipalBindingResultSchema, { outcome: 'NOT_FOUND' })),
      resolve: 'identity_not_found',
    } as const;
    const revoked = {
      binding: Effect.succeed(
        decode(ReadPrincipalBindingResultSchema, { ...bindingReadWireResult, bindingStatus: 'revoked' }),
      ),
      resolve: 'identity_unusable',
    } as const;
    const ineligible = {
      binding: Effect.fail(new ExternalIdentityError({ code: 'identity_ineligible' })),
      resolve: 'identity_ineligible',
    } as const;
    for (const { failure, refusal, status } of [
      // Another tenant's or namespace's binding is indistinguishable from none.
      { failure: null, refusal: missing, status: 404 },
      { failure: null, refusal: revoked, status: 422 },
      { failure: null, refusal: ineligible, status: 422 },
      // A subject without a binding is unknown whatever the provider says about its session.
      { failure: 'identity_forbidden', refusal: missing, status: 404 },
      { failure: 'identity_forbidden', refusal: revoked, status: 403 },
    ] as const) {
      for (const requestOf of [resolveRequest, gatewayRequest]) {
        const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
        const resolvedSubjects: Schema.Schema.Type<typeof ExternalAuthenticationSubjectSchema>[] = [];
        const probe: AdmissionProbe = failure === null ? { observed: [] } : { failure, observed: [] };
        const fixture = yield* makeServer([], readPayloads, resolvedSubjects, configuration, probe, undefined, refusal);
        const server = yield* acquireServer(fixture);
        const response = yield* Effect.promise(() =>
          server.handler(requestOf(fixture.compositionRevision), emptyRequestContext),
        );
        const body = yield* Effect.promise(() => response.text());

        expect(response.status, body).toBe(status);
        expect(body).not.toContain(workloadRefusal);
        expect(body).not.toContain(customerPrincipalId);
        expect(probe.observed).toHaveLength(1);
        expect(resolvedSubjects).toHaveLength(failure === null ? 1 : 0);
        expect(readPayloads).toHaveLength(1);
        expect(fixture.issuedPrincipals).toEqual([]);
      }
    }
  }),
);

it.live('refuses a reference-only gateway context before any workload, binding or provider read', () =>
  Effect.gen(function* referenceOnlyGatewayContext() {
    const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
    const probe: AdmissionProbe = { observed: [] };
    const fixture = yield* makeServer([], readPayloads, [], configuration, probe);
    const server = yield* acquireServer(fixture);

    const response = yield* Effect.promise(() =>
      server.handler(gatewayRequest(fixture.compositionRevision, null), emptyRequestContext),
    );

    expect(response.status).toBe(400);
    expect(fixture.verificationCalls()).toBe(0);
    expect(readPayloads).toEqual([]);
    expect(probe.observed).toEqual([]);
    expect(fixture.issuedPrincipals).toEqual([]);
  }),
);

it.live('hands the session credential to provider admission only, redacted', () =>
  Effect.gen(function* credentialReachesProviderOnly() {
    const probe: AdmissionProbe = { observed: [] };
    const fixture = yield* makeServer([], [], [], configuration, probe);
    const server = yield* acquireServer(fixture);

    const response = yield* Effect.promise(() =>
      server.handler(gatewayRequest(fixture.compositionRevision), emptyRequestContext),
    );
    const body = yield* Effect.promise(() => response.text());

    expect(response.status).toBe(200);
    expect(probe.observed).toHaveLength(1);
    const [observed] = probe.observed;
    expect(observed?.sessionCredential === undefined ? '' : Redacted.value(observed.sessionCredential)).toBe(
      rawSessionCredential,
    );
    expect(inspect(observed?.sessionCredential)).not.toContain(rawSessionCredential);
    expect(fixture.issuedPrincipals).toHaveLength(1);
    for (const surface of [body, observed?.admissionInput, ...fixture.issuedPrincipals]) {
      expect(surface).not.toContain('fixture-client-held-credential');
    }
  }),
);

it.live('keeps a refused session and an unavailable verifier distinct, and issues nothing for either', () =>
  Effect.gen(function* distinctGatewayRefusals() {
    for (const [failure, status] of [
      ['identity_forbidden', 403],
      ['identity_unavailable', 503],
    ] as const) {
      const fixture = yield* makeServer([], [], [], configuration, { failure, observed: [] });
      const server = yield* acquireServer(fixture);
      const response = yield* Effect.promise(() =>
        server.handler(gatewayRequest(fixture.compositionRevision), emptyRequestContext),
      );
      const body = yield* Effect.promise(() => response.text());

      expect(response.status).toBe(status);
      // A session the provider rejected is the customer's refusal, never the workload's.
      expect(body).not.toContain(workloadRefusal);
      expect(body).not.toContain('fixture-client-held-credential');
      expect(fixture.issuedPrincipals).toEqual([]);
    }
  }),
);

it.live(
  'rejects stale revisions on all five owner-provider endpoints before workload verification or owner reads',
  () =>
    Effect.gen(function* staleExternalIdentityRelease() {
      const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
      const resolvedSubjects: Schema.Schema.Type<typeof ExternalAuthenticationSubjectSchema>[] = [];
      const fixture = yield* makeServer([], readPayloads, resolvedSubjects);
      const server = yield* acquireServer(fixture);
      const staleRevision = 'f'.repeat(64);
      expect(staleRevision).not.toBe(fixture.compositionRevision);
      const requests = [
        statusRequest(staleRevision),
        resolveRequest(staleRevision),
        gatewayRequest(staleRevision),
        new Request('https://fixture.ontos.test/auth/identity/external/bindings/reserve', {
          body: JSON.stringify({
            authenticationRef: 'fixture-customer-authentication',
            compositionRevision: staleRevision,
            reservation: {
              authenticationNamespaceId: customerNamespace,
              providerSubjectId: customerProviderSubjectId,
              subjectType: 'user',
            },
          }),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': 'fixture-reserve-idempotency',
            'x-api-key': 'workload-api-key',
            'x-correlation-id': 'fixture-reserve-correlation',
          },
          method: 'POST',
        }),
        new Request('https://fixture.ontos.test/auth/identity/external/bindings/activate', {
          body: JSON.stringify({
            activation: { authBindingId: customerBindingId, expectedRevision: customerBindingRevision },
            authenticationRef: 'fixture-customer-authentication',
            compositionRevision: staleRevision,
          }),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': 'fixture-activate-idempotency',
            'x-api-key': 'workload-api-key',
            'x-correlation-id': 'fixture-activate-correlation',
          },
          method: 'POST',
        }),
      ];
      for (const request of requests) {
        const response = yield* Effect.promise(() => server.handler(request, emptyRequestContext));
        const body = yield* Effect.promise(() => response.json());
        expect({ body, status: response.status }).toEqual({
          body: expect.objectContaining({ _tag: 'GatewayReloadRequiredProblem', reloadRequired: true }),
          status: 409,
        });
      }
      expect(fixture.authorityCalls()).toBe(requests.length);
      expect(fixture.verificationCalls()).toBe(0);
      expect(fixture.actionRuntime.invocationCount()).toBe(0);
      expect(readPayloads).toEqual([]);
      expect(resolvedSubjects).toEqual([]);
    }),
);

it.live('rejects browser/session credentials and malformed input before a Core action', () =>
  Effect.gen(function* externalIdentityBoundaryScenario() {
    const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
    const fixture = yield* makeServer([actionSuccess(revokedResult)], readPayloads);
    const server = yield* acquireServer(fixture);

    const browserResponse = yield* Effect.promise(() =>
      server.handler(
        new Request('https://fixture.ontos.test/auth/identity/external/bindings/read', {
          body: JSON.stringify({
            authBindingId: customerBindingId,
            lookup: 'binding',
          }),
          headers: {
            authorization: 'Bearer browser-session-token',
            'content-type': 'application/json',
            cookie: 'session=browser-session',
            'x-correlation-id': 'fixture-browser-correlation',
          },
          method: 'POST',
        }),
        emptyRequestContext,
      ),
    );
    expect(browserResponse.status).toBe(401);

    const malformedResponse = yield* Effect.promise(() =>
      server.handler(
        new Request('https://fixture.ontos.test/auth/identity/external/bindings/read', {
          body: JSON.stringify({
            authBindingId: 'malformed',
            lookup: 'binding',
          }),
          headers: {
            'content-type': 'application/json',
            'x-api-key': 'workload-api-key',
            'x-correlation-id': 'fixture-malformed-correlation',
          },
          method: 'POST',
        }),
        emptyRequestContext,
      ),
    );
    expect(malformedResponse.status).toBe(400);
    expect(fixture.actionRuntime.invocationCount()).toBe(0);
    expect(readPayloads).toHaveLength(0);
  }),
);

it.live('returns a typed unavailable result and permits retry after an indeterminate action commit', () =>
  Effect.gen(function* externalIdentityRecoveryScenario() {
    const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
    const fixture = yield* makeServer(
      [
        actionCoreFailure(
          new ActionCommitIndeterminate({
            code: 'action_commit_indeterminate',
            invocationId: '90000000-0000-4000-8000-000000000001',
            reason: 'The fixture commit outcome is unknown',
          }),
        ),
        actionSuccess(revokedResult),
      ],
      readPayloads,
    );
    const server = yield* acquireServer(fixture);

    const first = yield* Effect.promise(() =>
      server.handler(statusRequest(fixture.compositionRevision), emptyRequestContext),
    );
    const firstBody = yield* Effect.promise(() => first.json());
    expect({ body: firstBody, invocations: fixture.actionRuntime.invocationCount(), status: first.status }).toEqual({
      body: expect.toSatisfy((value) => Schema.is(ExternalIdentityUnavailableProblemSchema)(value)),
      invocations: 1,
      status: 503,
    });

    const second = yield* Effect.promise(() =>
      server.handler(statusRequest(fixture.compositionRevision), emptyRequestContext),
    );
    const secondBody = yield* Effect.promise(() => second.json());
    expect({ body: secondBody, status: second.status }).toEqual({ body: revokedResult, status: 200 });
    expect(fixture.actionRuntime.invocationCount()).toBe(2);
  }),
);

it.live('attributes the governed action invocation to the api_key workload Principal, never the customer subject', () =>
  Effect.gen(function* externalIdentityWorkloadAttributionScenario() {
    const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
    const fixture = yield* makeServer([actionSuccess(revokedResult)], readPayloads);
    const server = yield* acquireServer(fixture);

    const statusResponse = yield* Effect.promise(() =>
      server.handler(statusRequest(fixture.compositionRevision), emptyRequestContext),
    );
    expect(statusResponse.status).toBe(200);
    expect(fixture.actionRuntime.principals).toHaveLength(1);
    const [recordedPrincipal] = fixture.actionRuntime.principals;
    expect(recordedPrincipal).toEqual({
      authBindingId: workloadBindingId,
      authContextRef: 'better-auth-api-key:better-auth-workload-key',
      authenticationNamespaceId: staffNamespace,
      authMethod: 'api_key',
      principalId: workloadPrincipalId,
      tenantId,
    });
    // Never the customer subject the statusRequest binding targets.
    expect(recordedPrincipal).not.toMatchObject({ principalId: customerPrincipalId });
    expect(recordedPrincipal).not.toMatchObject({ authenticationNamespaceId: customerNamespace });
    // No impersonation key present: this is the workload's own identity, not a delegated/impersonated one.
    expect(
      Predicate.hasProperty(recordedPrincipal, 'impersonatedByPrincipalId') &&
        recordedPrincipal.impersonatedByPrincipalId !== undefined,
    ).toBe(false);
  }),
);

it.live('keeps the Shell workload receiving audience separate from the Commerce provider audience', () =>
  Effect.gen(function* separateWorkloadReceivingAudience() {
    const commerceConfiguration = decode(ExternalIdentityHttpConfigurationSchema, {
      grants: [
        ...configuration.grants.map((grant) => ({ ...grant, receivingAudience: gatewayAudience })),
        ...['reserve', 'activate'].map((operation) => ({
          operation,
          receivingAudience: gatewayAudience,
          targetAuthenticationNamespaceId: customerNamespace,
          tenantId,
          workloadAuthenticationNamespaceId: staffNamespace,
          workloadPrincipalId,
        })),
      ],
      providerEndpointAudience: gatewayAudience,
    });
    const readPayloads: Schema.Schema.Type<typeof ReadPrincipalBindingPayloadSchema>[] = [];
    const fixture = yield* makeServer(
      [
        actionSuccess({
          authBindingId: customerBindingId,
          bindingRevision: 1,
          bindingStatus: 'pending',
          outcome: 'RESERVED',
          principalId: customerPrincipalId,
        }),
        actionSuccess({
          authBindingId: customerBindingId,
          bindingRevision: 4,
          bindingStatus: 'active',
          outcome: 'ACTIVATED',
          principalId: customerPrincipalId,
        }),
        actionSuccess(revokedResult),
      ],
      readPayloads,
      [],
      commerceConfiguration,
    );
    const server = yield* acquireServer(fixture);
    const read = yield* Effect.promise(() => server.handler(readRequest(), emptyRequestContext));
    expect(read.status).toBe(200);
    const reserve = yield* Effect.promise(() =>
      server.handler(
        new Request('https://fixture.ontos.test/auth/identity/external/bindings/reserve', {
          body: JSON.stringify({
            authenticationRef: 'fixture-provider-evidence',
            compositionRevision: fixture.compositionRevision,
            reservation: {
              authenticationNamespaceId: customerNamespace,
              providerSubjectId: customerProviderSubjectId,
              subjectType: 'user',
            },
          }),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': 'separate-reserve',
            'x-api-key': 'workload-api-key',
            'x-correlation-id': 'separate-reserve',
          },
          method: 'POST',
        }),
        emptyRequestContext,
      ),
    );
    expect(reserve.status).toBe(200);
    const activate = yield* Effect.promise(() =>
      server.handler(
        new Request('https://fixture.ontos.test/auth/identity/external/bindings/activate', {
          body: JSON.stringify({
            activation: { authBindingId: customerBindingId, expectedRevision: 4 },
            authenticationRef: 'fixture-provider-evidence',
            compositionRevision: fixture.compositionRevision,
          }),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': 'separate-activate',
            'x-api-key': 'workload-api-key',
            'x-correlation-id': 'separate-activate',
          },
          method: 'POST',
        }),
        emptyRequestContext,
      ),
    );
    expect(activate.status).toBe(200);
    const status = yield* Effect.promise(() =>
      server.handler(statusRequest(fixture.compositionRevision), emptyRequestContext),
    );
    expect(status.status).toBe(200);
    const resolved = yield* Effect.promise(() =>
      server.handler(resolveRequest(fixture.compositionRevision), emptyRequestContext),
    );
    expect(resolved.status).toBe(200);
    expect(readPayloads).toHaveLength(3);
    expect(fixture.actionRuntime.invocationCount()).toBe(3);
    expect(fixture.providerAudiences).toEqual([gatewayAudience, gatewayAudience, gatewayAudience]);
    const workload = decode(TrustedPrincipalContextSchema, {
      authBindingId: workloadBindingId,
      authContextRef: 'better-auth-api-key:better-auth-workload-key',
      authenticationNamespaceId: staffNamespace,
      authMethod: 'api_key',
      principalId: workloadPrincipalId,
      tenantId,
    });
    for (const refused of [
      { audience: gatewayAudience, principal: workload },
      { audience, principal: { ...workload, authenticationNamespaceId: customerNamespace } },
    ]) {
      const result = yield* fixture
        .admitWorkload({ ...refused, correlationId: 'negative-receiving-context', legalEntityScope: 'forbidden' })
        .pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({ code: 'operation_authentication_required' });
      }
    }
  }),
);

const dropNulls = (body: Readonly<Record<string, string | null>>) =>
  Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null));

const channelClientCase = Effect.fn('ExternalIdentityHttpTest.channelClient')(function* channelClientCase(
  admission: ChannelEdge['admission'],
  deniedReads?: readonly string[],
) {
  const { privateKey, publicKey } = yield* Effect.promise(
    async () => await generateKeyPair('EdDSA', { crv: 'Ed25519' }),
  );
  const jwk = yield* Effect.promise(async () => await exportJWK(publicKey));
  const keys = createLocalJWKSet({ keys: [{ ...jwk, alg: 'EdDSA', kid: 'channel', use: 'sig' }] });
  const fixture = yield* makeServer(
    [],
    [],
    [],
    decode(ExternalIdentityHttpConfigurationSchema, {
      grants: [
        {
          operation: 'gateway-context',
          receivingAudience: audience,
          targetAudience: gatewayAudience,
          targetAuthenticationNamespaceId: customerNamespace,
          tenantId,
          workloadAuthenticationNamespaceId: staffNamespace,
          workloadPrincipalId,
        },
      ],
      providerEndpointAudience: audience,
    }),
    undefined,
    { admission, deniedReads, keys },
  );
  const accessToken = yield* Effect.promise(
    async () =>
      await new SignJWT({
        compositionRevision: fixture.compositionRevision,
        principal: {
          authBindingId: workloadBindingId,
          authContextRef: 'better-auth-api-key:better-auth-storefront-key',
          authenticationNamespaceId: staffNamespace,
          authMethod: 'api_key',
          legalEntityId,
          principalId: workloadPrincipalId,
          tenantId,
          trustedStorefrontId,
          trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
        },
        targetBuildMarker: fixture.edgeBuildMarker,
        tokenUse: STOREFRONT_ACCESS_TOKEN_USE,
        ver: 2,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: 'channel', typ: 'JWT' })
        .setIssuer(gatewayIssuerUrl)
        .setAudience(edgeAppId)
        .setSubject(workloadPrincipalId)
        .setIssuedAt(issuerSeconds)
        .setExpirationTime(issuerSeconds + 300)
        .setJti('65000000-0000-4000-8000-000000000001')
        .sign(privateKey),
  );
  const server = yield* acquireServer(fixture);
  const request = (body: Readonly<Record<string, string | null>>, apiKey = edgeModuleKey) =>
    Effect.promise(async () => {
      const response = await server.handler(
        new Request('https://fixture.ontos.test/auth/identity/external/gateway-context', {
          // A `null` member is one the caller leaves out.
          body: JSON.stringify(
            dropNulls({
              audience: gatewayAudience,
              authenticationNamespaceId: customerNamespace,
              authenticationRef: 'fixture-customer-authentication',
              channelClient: accessToken,
              compositionRevision: fixture.compositionRevision,
              legalEntityId,
              providerSubjectId: customerProviderSubjectId,
              sessionCredential: rawSessionCredential,
              subjectType: 'user',
              ...body,
            }),
          ),
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'x-correlation-id': 'fixture-channel-correlation',
          },
          method: 'POST',
        }),
        emptyRequestContext,
      );
      return { status: response.status, text: await response.text() };
    });
  return { fixture, request };
});

it.live(
  'copies the access token company and trusted Storefront onto the customer assertion, and nothing the caller says',
  () =>
    Effect.gen(function* channelClientIssuance() {
      const { fixture, request } = yield* channelClientCase({ requireCurrentAccessToken: () => Effect.void });
      // A request cannot name the trusted Storefront.
      const answer = yield* request({ trustedStorefrontId: 'storefront-b' });
      expect(answer.status, answer.text).toBe(200);
      expect(fixture.issuedPrincipals).toHaveLength(1);
      expect(fixture.issuedPrincipals[0]).toContain(`trustedStorefrontId: '${trustedStorefrontId}'`);
      expect(fixture.issuedPrincipals[0]).toContain(`legalEntityId: '${legalEntityId}'`);
      expect(fixture.issuedPrincipals[0]).toContain(`principalId: '${customerPrincipalId}'`);
      expect(fixture.issuedPrincipals[0]).not.toContain('storefront-b');

      for (const [status, body] of [
        [400, { legalEntityId: null }],
        [403, { legalEntityId: '35000000-0000-4000-8000-000000000002' }],
        [401, { channelClient: 'a.b.c' }],
      ] as const) {
        const refused = yield* request(body);
        expect(refused.status, refused.text).toBe(status);
      }
      // A wrong module credential or an ungranted audience says nothing about the customer, and is marked so.
      for (const refused of [
        yield* request({}, 'workload-api-key'),
        yield* request({ audience: 'ungranted-audience' }),
        yield* request({ legalEntityId: '35000000-0000-4000-8000-000000000002' }),
      ]) {
        expect(refused.status, refused.text).toBe(403);
        expect(refused.text).toContain(workloadRefusal);
      }
      expect(fixture.issuedPrincipals).toHaveLength(1);

      // A storefront client's own key is never the edge module credential, however it was enrolled.
      const miswired = yield* channelClientCase({
        isStorefrontClient: () => Effect.succeed(true),
        requireCurrentAccessToken: () => Effect.void,
      });
      expect((yield* miswired.request({})).status).toBe(403);
      expect(miswired.fixture.issuedPrincipals).toHaveLength(0);
    }),
);

it.live('marks a workload that may not read the customer as its own refusal, never as an unknown customer', () =>
  Effect.gen(function* channelWorkloadReadDenied() {
    // One workload carrier admits both Reads, so a denied workload is denied both.
    const { fixture, request } = yield* channelClientCase({ requireCurrentAccessToken: () => Effect.void }, [
      'core.identity.read-principal-binding',
      'core.identity.resolve-external-subject',
    ]);
    const answer = yield* request({});
    expect(answer.status, answer.text).toBe(403);
    expect(answer.text).toContain(workloadRefusal);
    expect(fixture.issuedPrincipals).toHaveLength(0);
  }),
);

it.live('issues nothing when the channel client is no longer Current or cannot be verified', () =>
  Effect.gen(function* channelClientRefused() {
    for (const [status, failure] of [
      [401, new StorefrontClientRefused({ reason: 'credential' })],
      [403, new StorefrontClientRefused({ reason: 'workload' })],
      [503, new StorefrontClientUnavailable({})],
    ] as const) {
      const { fixture, request } = yield* channelClientCase({
        requireCurrentAccessToken: () => Effect.fail(failure),
      });
      const answer = yield* request({});
      expect(answer.status, answer.text).toBe(status);
      expect(answer.text.includes(workloadRefusal)).toBe(status === 403);
      expect(fixture.issuedPrincipals).toHaveLength(0);
      expect(answer.text).not.toContain(rawSessionCredential);
    }
  }),
);
