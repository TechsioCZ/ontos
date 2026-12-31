import {
  PrincipalBindingMissingError,
  PrincipalResolver,
  PrincipalResolverUnavailableError,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { PrincipalResolutionError } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { ApiKeyService } from '../../api/auth/api-key-service.ts';
import {
  ExternalIdentityHttpConfigurationSchema,
  ExternalIdentityHttpConfigurationService,
  ExternalIdentityWorkloadAuthorization,
  externalIdentityWorkloadAuthorizationLive,
} from '../../api/auth/external-identity/index.ts';
import type { ExternalIdentityHttpConfiguration } from '../../api/auth/external-identity/index.ts';
import { admitChannelClient } from '../../api/auth/external-identity/channel-client.ts';
import { GatewayDelegationVerification } from '../../api/auth/gateway-delegation-verification.ts';
import {
  makeInstalledModuleCatalogLoader,
  ShellInstalledModuleCatalog,
} from '../../api/modules/installed-module-catalog.ts';
import { Context, Cause, Effect, Exit, Layer, Option, Predicate, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { ModuleCredentialEnrolmentSource } from '../../api/auth/gateway-delegation-policy.ts';
import { GatewayIssuer } from '../../api/auth/gateway-issuer-service.ts';
import { StorefrontClientAdmission, StorefrontClientUnavailable } from '../../api/auth/storefront-client/admission.ts';
import type { StorefrontClientAdmissionService } from '../../api/auth/storefront-client/admission.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import {
  makeApiKeyServiceDouble,
  makeGatewayIssuerDouble,
  makePrincipalResolverDouble,
} from '../support/identity-service-doubles.ts';
import {
  enrolledModuleCredentials,
  noInternalWorkloadPrincipals,
  refusingInternalWorkloadKeys,
  unreadableModuleCredentialEnrolment,
} from '../support/module-credential-enrolment.ts';
import type { PlatformWorkloadKeyAdmission } from '../../api/auth/platform-workload-key-admission.ts';
import { makeStorefrontClientAdmissionDouble } from '../support/storefront-client-admission-double.ts';

const tenantId = '30000000-0000-4000-8000-000000000001';
const workloadPrincipalId = '40000000-0000-4000-8000-000000000001';
const workloadBindingId = '45000000-0000-4000-8000-000000000001';
const staffNamespace = 'test.staff.better-auth.v1';
const customerNamespace = 'test.customer.external.v1';
const audience = 'shell-super-app';

const configuration = Schema.decodeUnknownSync(ExternalIdentityHttpConfigurationSchema)({
  grants: [
    {
      operation: 'read',
      receivingAudience: audience,
      targetAuthenticationNamespaceId: customerNamespace,
      tenantId,
      workloadAuthenticationNamespaceId: staffNamespace,
      workloadPrincipalId,
    },
  ],
  providerEndpointAudience: audience,
});

const makeAuthorization = Effect.fn('Test.workloadAuthorization')(function* makeAuthorization(
  overrides: {
    readonly configuration?: ExternalIdentityHttpConfiguration;
    readonly enrolment?: Layer.Layer<ModuleCredentialEnrolmentSource>;
    readonly isStorefrontClient?: StorefrontClientAdmissionService['isStorefrontClient'];
    readonly verify?: (rawKey: string) => Effect.Effect<{ providerKeyId: string }>;
    /** The workload key check; by default no principal is a module's internal workload. */
    readonly workloadKeys?: Layer.Layer<PlatformWorkloadKeyAdmission>;
  } = {},
) {
  let resolutions = 0;
  let verificationCalls = 0;
  const apiKeyService = makeApiKeyServiceDouble({
    verify: (rawKey) => {
      verificationCalls += 1;
      return overrides.verify?.(rawKey) ?? Effect.succeed({ providerKeyId: 'better-auth-workload-key' });
    },
  });
  const principalResolver = makePrincipalResolverDouble({
    authenticationNamespaceId: staffNamespace,
    resolveBetterAuthApiKey: () =>
      Effect.sync(() => {
        resolutions += 1;
      }).pipe(
        Effect.as({
          authBindingId: workloadBindingId,
          displayName: 'Fixture workload',
          principalId: workloadPrincipalId,
          principalKind: 'service' as const,
          tenantId,
        }),
      ),
  });
  const services = (yield* Layer.build(
    Layer.mergeAll(
      overrides.workloadKeys ?? noInternalWorkloadPrincipals,
      externalIdentityWorkloadAuthorizationLive.pipe(
        Layer.provide(overrides.enrolment ?? enrolledModuleCredentials([])),
      ),
    ),
  )).pipe(
    Context.add(ApiKeyService, apiKeyService),
    Context.add(ExternalIdentityHttpConfigurationService, overrides.configuration ?? configuration),
    Context.add(PrincipalResolver, principalResolver),
    Context.add(
      StorefrontClientAdmission,
      makeStorefrontClientAdmissionDouble(
        overrides.isStorefrontClient === undefined ? {} : { isStorefrontClient: overrides.isStorefrontClient },
      ),
    ),
  );

  return {
    authorization: Context.get(services, ExternalIdentityWorkloadAuthorization),
    resolutions: () => resolutions,
    services,
    verificationCalls: () => verificationCalls,
  };
});

it.effect('verifies the workload key on every authorization and returns an API-key principal context', () =>
  Effect.gen(function* workloadAuthenticationScenario() {
    const fixture = yield* makeAuthorization();
    const result = yield* fixture.authorization
      .authorize({
        apiKey: Redacted.make('workload-api-key'),
        operation: 'read',
        targetAuthenticationNamespaceId: customerNamespace,
      })
      .pipe(Effect.provideContext(fixture.services));
    const decoded = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)(result);
    expect(decoded).toEqual({
      authBindingId: workloadBindingId,
      authContextRef: 'better-auth-api-key:better-auth-workload-key',
      authenticationNamespaceId: staffNamespace,
      authMethod: 'api_key',
      principalId: workloadPrincipalId,
      tenantId,
    });
    expect(fixture.verificationCalls()).toBe(1);
  }),
);

it.effect('refuses a key of an internal workload principal the platform did not issue', () =>
  Effect.gen(function* refusesUnattestedWorkloadKey() {
    const fixture = yield* makeAuthorization({ workloadKeys: refusingInternalWorkloadKeys });
    const failure = yield* Effect.flip(
      fixture.authorization
        .authorize({
          apiKey: Redacted.make('workload-api-key'),
          operation: 'read',
          targetAuthenticationNamespaceId: customerNamespace,
        })
        .pipe(Effect.provideContext(fixture.services)),
    );
    expect(Predicate.isTagged(failure, 'ExternalIdentityWorkloadForbiddenError')).toBe(true);
  }),
);

/** One workload authorization over the given enrolment, and how many principals it resolved on the way. */
const attemptWorkload = Effect.fn(function* attemptWorkload(enrolment: Layer.Layer<ModuleCredentialEnrolmentSource>) {
  const fixture = yield* makeAuthorization({ enrolment });
  return yield* fixture.authorization
    .authorize({
      apiKey: Redacted.make('module-api-key'),
      operation: 'read',
      targetAuthenticationNamespaceId: customerNamespace,
    })
    .pipe(Effect.provideContext(fixture.services))
    .pipe(
      Effect.flip,
      Effect.map((error) => ({ error, resolutions: fixture.resolutions() })),
    );
});

it.effect('refuses a platform module credential as a workload and answers an unreadable enrolment as unavailable', () =>
  Effect.gen(function* moduleCredentialScenario() {
    // The verified key is the commerce-customer-context module credential: refused before any principal resolves.
    const moduleKey = yield* attemptWorkload(
      enrolledModuleCredentials([{ appId: 'commerce-customer-context', providerKeyId: 'better-auth-workload-key' }]),
    );
    expect(Predicate.isTagged(moduleKey.error, 'ExternalIdentityWorkloadForbiddenError')).toBe(true);
    expect(moduleKey.resolutions).toBe(0);
    const unreadable = yield* attemptWorkload(unreadableModuleCredentialEnrolment);
    expect(Predicate.isTagged(unreadable.error, 'ExternalIdentityWorkloadUnavailableError')).toBe(true);
    expect(unreadable.resolutions).toBe(0);
  }),
);

it.effect('requires an exact configured target namespace and does not re-use a wildcard grant', () =>
  Effect.gen(function* exactNamespaceScenario() {
    const fixture = yield* makeAuthorization();
    const exit = yield* Effect.exit(
      fixture.authorization
        .authorize({
          apiKey: Redacted.make('workload-api-key'),
          operation: 'read',
          targetAuthenticationNamespaceId: 'test.other.external.v1',
        })
        .pipe(Effect.provideContext(fixture.services)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(fixture.verificationCalls()).toBe(1);
  }),
);

it.effect('rejects a grant that omits the target namespace', () =>
  Effect.gen(function* wildcardGrantScenario() {
    const fixture = yield* makeAuthorization({
      configuration: yield* Schema.decodeUnknownEffect(ExternalIdentityHttpConfigurationSchema)({
        grants: [
          {
            operation: 'read',
            receivingAudience: audience,
            tenantId,
            workloadAuthenticationNamespaceId: staffNamespace,
            workloadPrincipalId,
          },
        ],
        providerEndpointAudience: audience,
      }),
    });
    const exit = yield* Effect.exit(
      fixture.authorization
        .authorize({
          apiKey: Redacted.make('workload-api-key'),
          operation: 'read',
          targetAuthenticationNamespaceId: customerNamespace,
        })
        .pipe(Effect.provideContext(fixture.services)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(fixture.verificationCalls()).toBe(1);
  }),
);

it.effect('rejects an absent key before invoking the provider verifier', () =>
  Effect.gen(function* missingKeyScenario() {
    const fixture = yield* makeAuthorization();
    const exit = yield* Effect.exit(
      fixture.authorization
        .authorize({
          apiKey: Redacted.make(''),
          operation: 'read',
          targetAuthenticationNamespaceId: customerNamespace,
        })
        .pipe(Effect.provideContext(fixture.services)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(fixture.verificationCalls()).toBe(0);
  }),
);

it.effect(
  'rejects a customer session principal from a workload-authorized grant with ExternalIdentityWorkloadForbiddenError',
  () =>
    Effect.gen(function* sessionPrincipalForbiddenScenario() {
      const fixture = yield* makeAuthorization();
      // Same principalId/namespace/tenant as the configured workload grant, but authMethod is
      // 'session' rather than 'api_key' — the shape a customer's browser session would carry.
      const sessionPrincipal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
        authBindingId: workloadBindingId,
        authContextRef: 'session:fixture-customer-session',
        authenticationNamespaceId: staffNamespace,
        authMethod: 'session',
        principalId: workloadPrincipalId,
        tenantId,
      });
      const exit = yield* Effect.exit(
        fixture.authorization
          .authorizePrincipal(sessionPrincipal, {
            operation: 'read',
            targetAuthenticationNamespaceId: customerNamespace,
          })
          .pipe(Effect.provideContext(fixture.services)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
      expect(
        Option.isSome(failure) && Predicate.isTagged(failure.value, 'ExternalIdentityWorkloadForbiddenError'),
      ).toBe(true);
    }),
);

it.effect('a valid workload principal is never granted an operation outside its exact configured grant', () =>
  Effect.gen(function* workloadPrincipalNeverUnionedScenario() {
    const fixture = yield* makeAuthorization();
    const workloadPrincipal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: workloadBindingId,
      authContextRef: 'better-auth-api-key:better-auth-workload-key',
      authenticationNamespaceId: staffNamespace,
      authMethod: 'api_key',
      principalId: workloadPrincipalId,
      tenantId,
    });
    const granted = yield* fixture.authorization
      .authorizePrincipal(workloadPrincipal, {
        operation: 'read',
        targetAuthenticationNamespaceId: customerNamespace,
      })
      .pipe(Effect.provideContext(fixture.services));
    expect(granted).toEqual(workloadPrincipal);

    // An ungranted capability (a session-only 'status' operation) must not be unioned in just
    // because the principal was already authorized for something else.
    const ungrantedExit = yield* Effect.exit(
      fixture.authorization
        .authorizePrincipal(workloadPrincipal, {
          operation: 'status',
          targetAuthenticationNamespaceId: customerNamespace,
        })
        .pipe(Effect.provideContext(fixture.services)),
    );
    expect(Exit.isFailure(ungrantedExit)).toBe(true);
    const ungrantedFailure = Exit.isFailure(ungrantedExit) ? Cause.findErrorOption(ungrantedExit.cause) : Option.none();
    expect(
      Option.isSome(ungrantedFailure) &&
        Predicate.isTagged(ungrantedFailure.value, 'ExternalIdentityWorkloadForbiddenError'),
    ).toBe(true);
  }),
);

it.effect('refuses a storefront client key on every external identity operation, and never as an outage', () =>
  Effect.gen(function* storefrontKeyScenario() {
    const cases = [
      ['ExternalIdentityWorkloadForbiddenError', () => Effect.succeed(true)],
      ['ExternalIdentityWorkloadUnavailableError', () => Effect.fail(new StorefrontClientUnavailable({}))],
    ] as const;
    for (const [tag, isStorefrontClient] of cases) {
      const fixture = yield* makeAuthorization({ isStorefrontClient });
      const failure = yield* fixture.authorization
        .authenticate(Redacted.make('workload-api-key'))
        .pipe(Effect.provideContext(fixture.services))
        .pipe(Effect.flip);
      expect(Predicate.isTagged(failure, tag)).toBe(true);
    }
  }),
);

it.effect('answers a principal store outage under the channel client as unavailable, never as forbidden', () =>
  Effect.gen(function* edgeCallerOutageScenario() {
    const edgeAppId = 'commerce-storefront-api';
    const snapshot = yield* makeCompositionSnapshot([
      makeModuleContractFixture({ appId: edgeAppId, moduleId: 'commerce.storefront-api' }),
    ]);
    const { revision } = snapshot.composition;
    // The edge's module credential, attested by its host for the installed build and release.
    const enrolment = enrolledModuleCredentials([
      {
        appId: edgeAppId,
        providerKeyId: 'edge-module-key',
        release: {
          buildMarker: snapshot.composition.modules[0]?.deployment.buildMarker ?? '',
          compositionRevision: revision,
        },
      },
    ]);
    const cases: readonly (readonly [PrincipalResolutionError, string])[] = [
      [new PrincipalResolverUnavailableError({ reason: 'The principal store is unreachable' }), 'unavailable'],
      [new PrincipalBindingMissingError({}), 'forbidden'],
    ];
    for (const [outage, code] of cases) {
      const failure = yield* admitChannelClient({
        apiKey: Redacted.make('edge-module-api-key'),
        channelClient: Redacted.make('a.b.c'),
        compositionRevision: revision,
        legalEntityId: '30000000-0000-4000-8000-000000000002',
      }).pipe(
        Effect.provideService(
          ApiKeyService,
          makeApiKeyServiceDouble({ verify: () => Effect.succeed({ providerKeyId: 'edge-module-key' }) }),
        ),
        Effect.provideService(
          PrincipalResolver,
          makePrincipalResolverDouble({ resolveBetterAuthApiKey: () => Effect.fail(outage) }),
        ),
        Effect.provideService(ShellInstalledModuleCatalog, {
          load: makeInstalledModuleCatalogLoader(Effect.succeed(snapshot)),
        }),
        Effect.provideService(StorefrontClientAdmission, makeStorefrontClientAdmissionDouble()),
        Effect.provideService(GatewayDelegationVerification, { load: Effect.die('The caller is refused before this') }),
        Effect.provideService(GatewayIssuer, makeGatewayIssuerDouble()),
        Effect.provideContext(yield* Layer.build(enrolment)),
        Effect.flip,
      );
      expect(failure.code, outage._tag).toBe(code);
    }
  }),
);
