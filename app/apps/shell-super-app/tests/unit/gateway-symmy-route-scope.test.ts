import { GatewayNativeRoutePolicy } from '../../api/auth/gateway-native-route-policy.ts';
import { symmyNativeRoutePolicy } from '../../api/symmy/native-evidence-policy.ts';
import { GatewayNativeEvidenceLive } from '../../api/auth/gateway-native-evidence.service.ts';
import {
  AccessWorkloadSchema,
  AccessDeclarationSchema,
  buildApplicationCompositionCatalog,
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
  defineTenantModuleEntrypoint,
  LegalEntityContext,
  OperationalScopeResolver,
  PrincipalResolver,
} from '@app/core-runtime';
import { AccessDecisionGate, makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import {
  preserveSystemPrincipalContextTrust,
  readVerifiedGatewayRouteScope,
  readVerifiedGatewayScopeAssertion,
  RegisteredGatewayRouteScopeSchema,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { inertAccessEnforcementPorts } from '@app/core-runtime/testing/access-gate';
import { internalWorkloadPrincipalId } from '@app/core-runtime/auth/module-credentials';
import { NodeCrypto } from '@effect/platform-node';
import { bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { SYMMY_FIXTURE_ROUTES, SYMMY_ROUTES } from '@app/shared-contracts/symmy';
import { Context, ConfigProvider, DateTime, Effect, Layer, Redacted, Result, Schema, Tracer } from 'effect';
import { FetchHttpClient, HttpServerRequest } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { createLocalJWKSet, decodeJwt, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import {
  decodeSupportedGatewayContextClaims,
  NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  GatewayActorClaimSchema,
} from '@app/shared-contracts';

import { ApiKeyService } from '../../api/auth/api-key-service.ts';
import {
  issueGatewayContextAssertion,
  issueRouteScopedGatewayContextAssertion,
  issueNativeReadRouteScopedGatewayContextAssertion,
  issueNativeRouteReadGatewayContextAssertion,
  issueMembershipAdmissionAssertion,
  makeGatewayIssuerLayer,
  issueSymmyRouteScopeAssertion,
} from '../../api/auth/gateway-issuer.ts';
import {
  acquireSymmyRouteScopeProof,
  decideSymmyOwnerRouteAdmission,
  projectSymmyRouteScopePrincipal,
  readSymmyRouteScope,
  readAdmittedSymmyNativeRead,
  requireSymmyRouteWorkload,
} from '../../api/auth/gateway-symmy-route-scope.ts';
import { StorefrontClientAdmission } from '../../api/auth/storefront-client/admission.ts';
import { admitSymmyIngress } from '../../api/index.ts';
import { makeShellTestAccessGate } from '../support/access-decision-double.ts';
import { enrolledModuleCredentials, noInternalWorkloadPrincipals } from '../support/module-credential-enrolment.ts';
import { capturingScopeGrantRegistrar, scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { makeStorefrontClientAdmissionDouble } from '../support/storefront-client-admission-double.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { AuthDatabase } from '../../api/auth/db/client.ts';
import { authDatabaseSchema, authRelations } from '../../api/auth/db/schema.ts';
import { admitAssertionSubject, readVerifiedGatewayAssertion } from '../../api/auth/gateway-assertion-evidence.ts';
import { GatewayDelegationVerification } from '../../api/auth/gateway-delegation-verification.ts';
import { GatewayModuleBindingSchema } from '../../api/auth/gateway-delegation-policy.ts';
import { admitNativeRouteRead, readAdmittedNativeRouteRead } from '../../api/auth/gateway-native-route-read.ts';
import { makeApiKeyServiceDouble, makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';
import type { ShellInstalledCatalog } from '../../api/modules/installed-module-catalog.ts';
import {
  ShellInstalledModuleCatalog,
  InstalledModuleCatalogUnavailableError,
} from '../../api/modules/installed-module-catalog.ts';

it('requires the exact selected stock route and preserves scoped and native prerequisite admission', () => {
  const stock = { routeKey: 'inventoryStockBatch' } satisfies NonNullable<
    Parameters<typeof decideSymmyOwnerRouteAdmission>[0]
  >;
  const products = { routeKey: 'productsBatch' } satisfies NonNullable<
    Parameters<typeof decideSymmyOwnerRouteAdmission>[0]
  >;
  expect(decideSymmyOwnerRouteAdmission(undefined, { audience: 'inventory' })).toEqual({ kind: 'refused' });
  expect(decideSymmyOwnerRouteAdmission(products, { audience: 'inventory' })).toEqual({ kind: 'refused' });
  expect(decideSymmyOwnerRouteAdmission(stock, { audience: 'inventory' })).toEqual({
    kind: 'route-proof',
    routeRequest: stock,
  });
  expect(decideSymmyOwnerRouteAdmission(undefined, { audience: 'party-registry' })).toEqual({ kind: 'unscoped' });
  expect(
    decideSymmyOwnerRouteAdmission(undefined, { audience: 'party-registry', legalEntityId: 'selected-company' }),
  ).toEqual({ kind: 'refused' });
  expect(
    decideSymmyOwnerRouteAdmission(products, { audience: 'party-registry', legalEntityId: 'selected-company' }),
  ).toEqual({ kind: 'route-proof', routeRequest: products });
  expect(decideSymmyOwnerRouteAdmission(products, { audience: 'price-group-catalog' })).toEqual({
    kind: 'route-proof',
    routeRequest: products,
  });
  expect(decideSymmyOwnerRouteAdmission(undefined, { audience: 'price-group-catalog' })).toEqual({
    kind: 'unscoped',
  });
});

const compositionRevision = 'a'.repeat(64);
const principal = {
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-api-key:native-route-key',
  authenticationNamespaceId: 'test.integration.better-auth.v1',
  authMethod: 'api_key' as const,
  principalId: '40000000-0000-4000-8000-000000000001',
  tenantId: '50000000-0000-4000-8000-000000000001',
};
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const nativePrincipalId = '90000000-0000-4000-8000-000000000001';
const nativeBindingIncarnation = '90000000-0000-4000-8000-000000000002';
const originalReadIncarnation = '90000000-0000-4000-8000-000000000003';
const response = {
  allowedOwnerOperations: [
    { entrypointKey: 'party.registry.api.source-profile-export', moduleId: 'party.registry', schemaVersion: '1' },
  ],
  issuerId: 'route-test',
  legalEntityId,
  mappingVersion: 'mapping-1',
  routeId: '70000000-0000-4000-8000-000000000001',
  routeRevision: 'route-1',
  sourceMappingVersion: 'source-mapping-1',
  sourceNamespace: 'native-route-test',
  sourceRouteId: '80000000-0000-4000-8000-000000000001',
  sourceRouteRevision: 'source-1',
  tenantId: principal.tenantId,
};
const request = {
  compositionRevision,
  principal,
  requestCorrelation: 'route-proof-transport-test',
  routeRequest: { routeKey: 'adminCustomers' as const },
};

/** A Symmy release that publishes its admission Actions, its route-context Read and an unrelated Read. */
const symmyModuleId = 'integration.symmy';
const fixtureContract = makeModuleContractFixture({
  appId: 'symmy-integration',
  buildMarker: 'native-route-build',
  moduleId: symmyModuleId,
});
const admissionKeys = [
  'integration.symmy.admit-symmy-job',
  'integration.symmy.admit-symmy-sync',
  'integration.symmy.record-symmy-copies',
];
const readKeys = [
  'integration.symmy.api.symmy-sync-admission',
  'integration.symmy.api.symmy-route-context',
  'integration.symmy.api.unrelated-read',
  'integration.symmy.api.symmy-copy-recovery',
  'integration.symmy.api.symmy-variant-sales-terms',
];
const symmyContract = {
  ...fixtureContract,
  manifest: {
    ...fixtureContract.manifest,
    publicSurface: {
      ...fixtureContract.manifest.publicSurface,
      actions: admissionKeys.map((actionKey) => ({
        accessWorkload: { reason: 'Exact integration admission', workloads: ['integration.symmy-admit'] },
        actionKey,
        auditProfile: 'standard',
        entrypoint: defineTenantModuleEntrypoint({
          access: 'write',
          authorization: { kind: 'protected' },
          entrypointKey: actionKey,
          moduleKey: symmyModuleId,
          role: 'action',
        }),
        idempotency: 'required',
        legalEntityScope: 'optional',
        owningModuleId: symmyModuleId,
        schemaVersion: '1',
      })),
      api: [
        {
          key: 'integration.symmy.api.route-reads',
          operationKeys: readKeys.map((_, index) => `read${index}.execute`),
        },
      ],
      operationContracts: readKeys.map((entrypointKey, index) => ({
        apiKey: 'integration.symmy.api.route-reads',
        entrypoint: defineTenantModuleEntrypoint({
          access: 'read',
          authorization: { kind: 'protected' },
          entrypointKey,
          moduleKey: symmyModuleId,
          role: 'api',
        }),
        operationKey: `read${index}.execute`,
        schemaVersion: entrypointKey === 'integration.symmy.api.symmy-copy-recovery' ? '2' : '1',
      })),
    },
  },
};

const assertionAuth = Layer.effect(
  AuthDatabase,
  Effect.gen(function* currentKeyDatabase() {
    const executor = yield* makeWithDefaults({ relations: authRelations });
    return { adapter: yield* makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema), executor };
  }),
).pipe(
  Layer.provide(
    scriptedPgClientLayer(
      Effect.succeed(
        testSqlConnection((sql) => Effect.succeed(sql.includes('apikey') ? [{ enabled: true, expiresAt: null }] : [])),
      ),
    ).pipe(Layer.provide(Reactivity.layer)),
  ),
);
const assertionPrincipalResolver = Layer.succeed(
  PrincipalResolver,
  makePrincipalResolverDouble({
    resolveBetterAuthApiKey: () =>
      Effect.succeed({
        authBindingId: principal.authBindingId,
        displayName: 'Synthetic integration',
        principalId: principal.principalId,
        principalKind: 'integration',
        tenantId: principal.tenantId,
      }),
  }),
);

const permitsOnwardRead = (audience: string, suffix: string) =>
  audience === 'party-registry' || suffix === 'organization';

const onwardRequirementTerms = (audience: string) =>
  audience === 'party-registry'
    ? {
        condition: 'party.registry.condition.client-source-processing',
        evidence: ['party.registry.evidence.current-qualified-source'],
      }
    : {
        condition: 'privacy.core.condition.native-organization-business-facts',
        evidence: ['privacy.core.evidence.current-organization-business-facts'],
      };

const readVersion = (key: string) => (key === 'privacy.core.api.source-processing-eligibility' ? '2' : '1');
const publicRead = (key: string, owner: string) => ({
  apiKey: `${owner}.api.source`,
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: key,
    moduleKey: owner,
    role: 'api',
  }),
  operationKey: 'source.execute',
  schemaVersion: readVersion(key),
});

/** The Symmy workloads the native eligibility read accepts: a write admits, a business read admits or polls. */
const workloadPurpose = (parameters: readonly unknown[]) => {
  const admits = parameters.includes('integration.symmy-admit');
  const polls = parameters.includes('integration.symmy-poll');
  if (parameters.includes('integration.symmy-customer-export')) {
    return 'export';
  }
  if (admits) {
    return polls ? 'read' : 'admit';
  }
  return polls ? 'poll' : undefined;
};

const selectedOriginalWorkload = (parameters: readonly unknown[], workloads: readonly string[] | undefined) => {
  const given = new Set(parameters);
  return workloads === undefined || workloads.some((key) => given.has(key));
};

const nativeExportTargets = [
  [
    'party',
    'party-registry',
    'party.registry',
    'party.registry.api.customer-profile-export',
    'party.registry.customer-export',
  ],
] as const;
const nativeSourceTargets = [
  [
    'party',
    'party-registry',
    'party.registry',
    'party.registry.api.source-person-admission',
    'party.registry.source-read',
  ],
  [
    'counterparty',
    'party-registry',
    'party.registry',
    'party.registry.api.source-counterparty-admission',
    'party.registry.source-read',
  ],
  [
    'counterparty-person',
    'party-registry',
    'party.registry',
    'party.registry.api.source-person-admission',
    'party.registry.source-read',
  ],
  [
    'privacy',
    'privacy',
    'privacy.core',
    'privacy.core.api.source-processing-eligibility',
    'privacy.core.source-processing-check',
  ],
  [
    'organization',
    'privacy',
    'privacy.core',
    'privacy.core.api.organization-business-applicability',
    'privacy.core.organization-business-check',
  ],
] as const;
const nativePageOrigins = {
  export: {
    originalReadWorkload: 'integration.symmy-customer-export',
    partyScope: 'required',
    routeKey: 'adminCustomerExport',
    sourceWorkloadKey: 'commerce.customer-context.customer-export',
    targets: nativeExportTargets,
  },
  source: {
    originalReadWorkload: 'integration.symmy-poll',
    partyScope: 'optional',
    routeKey: 'adminCustomers',
    sourceWorkloadKey: 'commerce.customer-context.source-read',
    targets: nativeSourceTargets,
  },
} as const;
const nativePageOnwardRequirement = (isExport: boolean, audience: string, entrypointKey: string) => {
  if (isExport) {
    return 'party.registry.requirement.customer-profile-export-privacy';
  }
  if (audience === 'party-registry') {
    return `party.registry.requirement.${entrypointKey.slice('party.registry.'.length)}-source-privacy`;
  }
  return 'privacy.core.requirement.organization-business-source-facts';
};

const NativeTestReceiverSchema = Schema.Literals(['system', 'service', 'missing', 'ambiguous']);
type NativeTestReceiver = typeof NativeTestReceiverSchema.Type;
const nativeTestReceiverPrincipal = (receiver: NativeTestReceiver, workloadKey: string) =>
  receiver === 'service'
    ? internalWorkloadPrincipalId({ legalEntityId, tenantId: principal.tenantId, workloadKey })
    : nativePrincipalId;

const fixture = Effect.fn('RouteScopeTest.fixture')(function* fixture(options: {
  readonly activeBinding?: boolean;
  readonly admittedWorkloads?: readonly string[];
  readonly allowedOwnerOperations?: typeof response.allowedOwnerOperations;
  /** The namespace of the eligible key binding: the Shell's own resolver binds API keys in the staff namespace. */
  readonly authenticationNamespaceId?: string;
  readonly catalog?: ShellInstalledCatalog;
  /** The owner answers a route enrolled for no company. */
  readonly companyless?: boolean;
  readonly onwardSourceActive?: boolean;
  readonly originalReadActive?: boolean;
  readonly originalReadWorkload?:
    | 'integration.symmy-admit'
    | 'integration.symmy-poll'
    | 'integration.symmy-customer-export';
  readonly receiver?: NativeTestReceiver;
  readonly replayIdempotencyDigest?: string;
  readonly resolvedCode?: string;
  readonly responseTenant?: string;
}) {
  const { privateKey, publicKey } = yield* Effect.promise(() =>
    generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
  );
  const jwk = yield* Effect.promise(() => exportJWK(privateKey));
  const calls: {
    readonly authorization: string | null;
    readonly body: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly url: string;
  }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const incoming = new Request(input, init);
    calls.push({
      authorization: incoming.headers.get('authorization'),
      body: await incoming.text(),
      headers: Object.fromEntries(incoming.headers),
      url: incoming.url,
    });
    const { legalEntityId: _company, ...companylessRoute } = response;
    const ownerResponse = {
      ...(options.companyless === true ? companylessRoute : response),
      allowedOwnerOperations: options.allowedOwnerOperations ?? response.allowedOwnerOperations,
      resolvedCode: options.resolvedCode,
      tenantId: options.responseTenant ?? response.tenantId,
    };
    if (options.replayIdempotencyDigest !== undefined) {
      Object.assign(ownerResponse, {
        allowedOwnerOperations: [],
        replayIdempotencyDigest: options.replayIdempotencyDigest,
      });
    }
    return Response.json(ownerResponse);
  };
  const nativeState = {
    activeBinding: options.activeBinding ?? true,
    onwardSourceActive: options.onwardSourceActive ?? true,
    originalReadActive: options.originalReadActive ?? true,
    receiver: options.receiver ?? 'system',
  };
  const purposes: unknown[] = [];
  const nativeQueries: { parameters: readonly unknown[]; statement: string }[] = [];
  const connection = testSqlConnection((statement, parameters) => {
    if (statement.includes('join core.access_workload_bindings current_source')) {
      nativeQueries.push({ parameters, statement });
      if (!nativeState.originalReadActive || !nativeState.onwardSourceActive || nativeState.receiver === 'missing') {
        return Effect.succeed([]);
      }
      // The SQL checks the source first and the requested receiver last; select the receiving key.
      const workloadKey = parameters
        .filter(Schema.is(Schema.String))
        .findLast((value) =>
          [
            'party.registry.source-read',
            'party.registry.customer-export',
            'commerce.customer-context.customer-export',
            'privacy.core.source-processing-check',
            'privacy.core.organization-business-check',
            'integration.symmy.source-organization-facts.read',
          ].includes(value),
        );
      if (workloadKey === undefined) {
        return Effect.succeed([]);
      }
      return Effect.succeed(
        Array.from({ length: nativeState.receiver === 'ambiguous' ? 2 : 1 }, () => ({
          bindingIncarnation: nativeBindingIncarnation,
          principalId: nativeTestReceiverPrincipal(nativeState.receiver, workloadKey),
        })),
      );
    }
    if (statement.includes('as "originalWorkloadKey"')) {
      nativeQueries.push({ parameters, statement });
      const workloadKey = parameters
        .filter(Schema.is(Schema.String))
        .find((parameter) =>
          [
            'party.registry.source-read',
            'commerce.customer-context.source-read',
            'commerce.customer-context.source-profile-proof',
            'commerce.customer-context.customer-export',
            'party.registry.customer-export',
            'pricing.price-group-catalog.source-read',
            'commerce.pricing.source-read',
            'commerce.catalog.symmy-product-read',
            'commerce.inventory.source-read',
            'privacy.core.source-processing-check',
          ].includes(parameter),
        );
      if (workloadKey === undefined || nativeState.receiver === 'missing' || !nativeState.originalReadActive) {
        return Effect.succeed([]);
      }
      const principalId = nativeTestReceiverPrincipal(nativeState.receiver, workloadKey);
      return Effect.succeed(
        Array.from({ length: nativeState.receiver === 'ambiguous' ? 2 : 1 }, () => ({
          bindingIncarnation: nativeBindingIncarnation,
          originalWorkloadBindingIncarnation: originalReadIncarnation,
          originalWorkloadKey: options.originalReadWorkload ?? 'integration.symmy-admit',
          principalId,
        })),
      );
    }
    const eligibility = statement.includes('from core.principals p');
    if (eligibility) {
      purposes.push(workloadPurpose(parameters));
    }
    return Effect.succeed(
      eligibility &&
        nativeState.activeBinding &&
        selectedOriginalWorkload(parameters, options.admittedWorkloads) &&
        parameters.includes(principal.authBindingId) &&
        parameters.includes('native-route-key') &&
        parameters.includes(options.authenticationNamespaceId ?? principal.authenticationNamespaceId)
        ? [{ principal_id: principal.principalId }]
        : [],
    );
  });
  const database = Layer.effect(CoreDatabase, testCoreDatabase.pipe(Effect.map((executor) => ({ executor })))).pipe(
    Layer.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
  );
  const grants = capturingScopeGrantRegistrar();
  const issuer = makeGatewayIssuerLayer({
    currentTimeSeconds: Effect.succeed(1_700_000_000),
    generateJti: Effect.succeed('60000000-0000-4000-8000-000000000001'),
    loadAdmission: Effect.succeed({
      audiences: new Map([
        ['commerce-customer-context', 'native-route-build'],
        ['symmy-integration', 'native-route-build'],
        ['inventory', 'native-route-build'],
        ['merchandise', 'native-route-build'],
        ['party-registry', 'native-route-build'],
        ['price-group-catalog', 'native-route-build'],
        ['pricing', 'native-route-build'],
        ['catalog', 'native-route-build'],
        ['privacy', 'native-route-build'],
      ]),
      revision: options.catalog?.composition.revision ?? compositionRevision,
    }),
    loadConfig: Effect.succeed({
      issuer: 'https://shell.test',
      privateJwk: {
        alg: 'EdDSA',
        crv: 'Ed25519',
        d: jwk.d ?? '',
        kid: 'route-test',
        kty: 'OKP',
        use: 'sig',
        x: jwk.x ?? '',
      },
    }),
  }).pipe(Layer.provide(scopeGrantRegistrarLayer(grants.registrar)));
  const company = Layer.succeed(LegalEntityContext, {
    listActiveForTenant: () => Effect.succeed([{ legalEntityId, legalName: 'Route company' }]),
    validateSelection: (tenant, companyId) => {
      expect(tenant).toBe(principal.tenantId);
      expect(companyId).toBe(legalEntityId);
      return Effect.succeed({ legalEntityId, legalName: 'Route company' });
    },
  });
  const catalog = Layer.succeed(ShellInstalledModuleCatalog, {
    load:
      options.catalog === undefined
        ? Effect.fail(new InstalledModuleCatalogUnavailableError({ reason: 'Projection must reject before catalog' }))
        : Effect.succeed(options.catalog),
  });
  return {
    calls,
    context: (yield* Layer.build(
      Layer.mergeAll(
        GatewayNativeEvidenceLive.pipe(Layer.provide(database)),
        issuer,
        company,
        catalog,
        NodeCrypto.layer,
        enrolledModuleCredentials([]),
      ),
    )).pipe(
      Context.add(GatewayNativeRoutePolicy, symmyNativeRoutePolicy),
      Context.add(FetchHttpClient.Fetch, fakeFetch),
    ),
    grantInputs: grants.inputs,
    nativeQueries,
    nativeState,
    publicKey,
    purposes,
  };
});

it.effect(
  'hands the signed uncommitted intake route to exact native Privacy with its actual Symmy actor and source lifetime',
  () =>
    Effect.gen(function* nativeIntakeHandoff() {
      const intakeAction = 'integration.symmy.admit-symmy-job';
      const requirementKey = 'integration.symmy.requirement.customer-intake-privacy';
      const privacyRead = 'privacy.core.api.source-processing-eligibility';
      const setRequirementKey = 'integration.symmy.requirement.customer-intake-privacy-set';
      const privacySetRead = 'privacy.core.api.source-processing-eligibility-set';
      const symmy = makeModuleContractFixture({
        appId: 'symmy-integration',
        buildMarker: 'native-route-build',
        moduleId: 'integration.symmy',
      });
      const privacy = makeModuleContractFixture({
        appId: 'privacy',
        buildMarker: 'native-route-build',
        moduleId: 'privacy.core',
      });
      const admission = 'privacy.core.admit-source-processing-subjects';
      const profile = 'commerce.customer-context.api.source-profile-subject';
      const profileRequirement = 'privacy.core.requirement.admit-profile-subject';
      const commerce = makeModuleContractFixture({
        appId: 'commerce-customer-context',
        buildMarker: 'native-route-build',
        moduleId: 'commerce.customer-context',
      });
      const snapshot = yield* makeCompositionSnapshot([
        {
          ...symmy,
          manifest: {
            ...symmy.manifest,
            publicSurface: {
              ...symmy.manifest.publicSurface,
              actions: [
                {
                  accessWorkload: { reason: 'Current intake admission', workloads: ['integration.symmy-admit'] },
                  actionKey: intakeAction,
                  auditProfile: 'standard',
                  entrypoint: defineTenantModuleEntrypoint({
                    access: 'write',
                    authorization: { kind: 'protected' },
                    entrypointKey: intakeAction,
                    moduleKey: 'integration.symmy',
                    role: 'action',
                  }),
                  idempotency: 'required',
                  legalEntityScope: 'optional',
                  owningModuleId: 'integration.symmy',
                  schemaVersion: '1',
                },
              ],
            },
            requirements: {
              coreCapabilities: [],
              intrinsic: [],
              operations: [
                {
                  condition: 'integration.symmy.condition.personal-customer-source-intake',
                  entrypointKey: intakeAction,
                  evidence: ['integration.symmy.evidence.qualified-customer-source'],
                  key: requirementKey,
                  provider: { entrypointKey: privacyRead, moduleId: 'privacy.core', schemaVersion: '2' },
                },
                {
                  condition: 'integration.symmy.condition.personal-customer-source-intake',
                  entrypointKey: intakeAction,
                  evidence: ['integration.symmy.evidence.qualified-customer-source'],
                  key: setRequirementKey,
                  provider: { entrypointKey: privacySetRead, moduleId: 'privacy.core', schemaVersion: '1' },
                },
                {
                  condition: 'integration.symmy.condition.personal-customer-source-intake',
                  entrypointKey: intakeAction,
                  evidence: ['integration.symmy.evidence.qualified-customer-source'],
                  key: 'integration.symmy.requirement.customer-intake-subject-admission',
                  provider: { entrypointKey: admission, moduleId: 'privacy.core', schemaVersion: '1' },
                },
              ],
              schemaVersion: '1',
            },
          },
        },
        {
          ...privacy,
          manifest: {
            ...privacy.manifest,
            publicSurface: {
              ...privacy.manifest.publicSurface,
              actions: [
                {
                  accessWorkload: {
                    reason: 'Source integration',
                    workloads: ['privacy.core.source-processing-intake'],
                  },
                  actionKey: admission,
                  auditProfile: 'standard',
                  entrypoint: defineTenantModuleEntrypoint({
                    access: 'write',
                    authorization: { kind: 'protected' },
                    entrypointKey: admission,
                    moduleKey: 'privacy.core',
                    role: 'action',
                  }),
                  idempotency: 'required',
                  legalEntityScope: 'required',
                  owningModuleId: 'privacy.core',
                  schemaVersion: '1',
                },
              ],
              api: [
                {
                  key: 'privacy.core.api.processing',
                  operationKeys: ['eligibility.execute', 'eligibilitySet.execute'],
                },
              ],
              operationContracts: [
                {
                  apiKey: 'privacy.core.api.processing',
                  entrypoint: defineTenantModuleEntrypoint({
                    access: 'read',
                    authorization: { kind: 'protected' },
                    entrypointKey: privacyRead,
                    moduleKey: 'privacy.core',
                    role: 'api',
                  }),
                  operationKey: 'eligibility.execute',
                  schemaVersion: '2',
                },
                {
                  apiKey: 'privacy.core.api.processing',
                  entrypoint: defineTenantModuleEntrypoint({
                    access: 'read',
                    authorization: { kind: 'protected' },
                    entrypointKey: privacySetRead,
                    moduleKey: 'privacy.core',
                    role: 'api',
                  }),
                  operationKey: 'eligibilitySet.execute',
                  schemaVersion: '1',
                },
              ],
            },
            requirements: {
              coreCapabilities: [],
              intrinsic: [],
              operations: [
                {
                  condition: 'privacy.core.condition.current-person',
                  entrypointKey: admission,
                  evidence: ['privacy.core.evidence.current-person'],
                  key: profileRequirement,
                  provider: { entrypointKey: profile, moduleId: 'commerce.customer-context', schemaVersion: '1' },
                },
              ],
              schemaVersion: '1',
            },
          },
        },
        {
          ...commerce,
          manifest: {
            ...commerce.manifest,
            publicSurface: {
              ...commerce.manifest.publicSurface,
              api: [{ key: 'commerce.customer-context.api.source', operationKeys: ['profile.execute'] }],
              operationContracts: [
                {
                  apiKey: 'commerce.customer-context.api.source',
                  entrypoint: defineTenantModuleEntrypoint({
                    access: 'read',
                    authorization: { kind: 'protected' },
                    entrypointKey: profile,
                    moduleKey: 'commerce.customer-context',
                    role: 'api',
                  }),
                  operationKey: 'profile.execute',
                  schemaVersion: '1',
                },
              ],
            },
          },
        },
      ]);
      const release = Context.make(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      );
      const installed = {
        ...(yield* buildApplicationCompositionCatalog(snapshot.composition)),
        composition: snapshot.composition,
      };
      const withSetProviders = (
        providers: readonly {
          readonly entrypointKey: string;
          readonly moduleId: string;
          readonly schemaVersion: string;
        }[],
      ) => ({
        ...installed,
        contracts: installed.contracts.map((contract) => {
          const { requirements } = contract.manifest;
          if (contract.deployment.appId !== 'symmy-integration' || requirements === undefined) {
            return contract;
          }
          const operations = [];
          for (const requirement of requirements.operations) {
            if (requirement.key === setRequirementKey) {
              for (const provider of providers) {
                operations.push({ ...requirement, provider });
              }
            } else {
              operations.push(requirement);
            }
          }
          return {
            ...contract,
            manifest: {
              ...contract.manifest,
              requirements: {
                ...requirements,
                operations,
              },
            },
          };
        }),
      });
      const binding = yield* Schema.decodeUnknownEffect(GatewayModuleBindingSchema)({
        compositionRevision: snapshot.composition.revision,
        providerKeyId: 'symmy-module-key',
        sourceAppId: 'symmy-integration',
        sourceBuildMarker: 'native-route-build',
      });
      const actor = yield* Schema.decodeUnknownEffect(GatewayActorClaimSchema)({
        appId: 'symmy-integration',
        buildMarker: 'native-route-build',
        principalId: '60000000-0000-4000-8000-000000000004',
      });
      const membershipWrite = {
        entrypointKey: 'commerce.customer-context.apply-customer-group-membership-source',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      };
      const contactWrite = {
        entrypointKey: 'party.registry.add-contact-point',
        moduleId: 'party.registry',
        schemaVersion: '1',
      };
      for (const [receiver, routeKey, operation, permitsProfile] of [
        ['system', 'customersBatch', contactWrite, false],
        ['service', 'customersBatch', contactWrite, false],
        // A selected-group path can also carry a contact or assignment plan with no Membership authority.
        ['system', 'customerGroupCustomersBatch', contactWrite, false],
        ['service', 'customerGroupCustomersBatch', { ...membershipWrite, schemaVersion: '2' }, false],
        ['system', 'customerGroupCustomersBatch', membershipWrite, true],
        ['service', 'customerGroupCustomersBatch', membershipWrite, true],
      ] as const) {
        const enrolled = [operation];
        const current = yield* fixture({ allowedOwnerOperations: enrolled, catalog: installed, receiver });
        const publicJwk = yield* Effect.promise(() => exportJWK(current.publicKey));
        const verification = Layer.succeed(GatewayDelegationVerification, {
          load: Effect.succeed({
            issuer: 'https://shell.test',
            keys: createLocalJWKSet({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }] }),
          }),
        });
        yield* Effect.gen(function* exactNativeIntake() {
          const routeRequest =
            routeKey === 'customerGroupCustomersBatch' ? { code: 'erp-group-42', routeKey } : { routeKey };
          const routeProof = yield* acquireSymmyRouteScopeProof({
            ...request,
            compositionRevision: snapshot.composition.revision,
            routeRequest,
          });
          const original = yield* issueSymmyRouteScopeAssertion(routeProof, {
            audience: 'symmy-integration',
            legalEntityId,
            principal,
          });
          const verifiedSource = yield* admitAssertionSubject({
            assertion: Redacted.make(original.token),
            binding,
            currentDate: new Date(1_700_000_001_000),
            now: 1_700_000_001,
            requestedCompositionRevision: snapshot.composition.revision,
          });
          const input = {
            actor,
            audience: 'privacy',
            binding,
            installed,
            operationRequirementKey: requirementKey,
            requestCorrelation: 'actual-native-intake',
            requestHash: 'b'.repeat(64),
            source: verifiedSource.verifiedAssertion,
          };
          const source = readVerifiedGatewayAssertion(input.source);
          if (source?.routeScope === undefined) {
            throw new Error('Expected signed intake route');
          }
          const { routeCode, ...unselected } = source.routeScope;
          expect(routeCode).toBe(routeRequest.code);
          const invalidRoute = routeCode === undefined ? { ...unselected, routeCode: 'erp-group-42' } : unselected;
          expect(
            yield* symmyNativeRoutePolicy.admitIntake(input, source, invalidRoute).pipe(Effect.flip),
          ).toMatchObject({
            code: 'forbidden',
          });
          const witness = yield* admitNativeRouteRead(input);
          expect(current.calls.map(({ body }) => JSON.parse(body))).toEqual([routeRequest, routeRequest]);
          expect(Object.isFrozen(readAdmittedNativeRouteRead(witness)?.routeScope)).toBe(true);
          const issued = yield* issueNativeRouteReadGatewayContextAssertion(witness);
          const jwt = yield* Effect.promise(() =>
            jwtVerify(issued.token, current.publicKey, {
              algorithms: ['EdDSA'],
              audience: 'privacy',
              currentDate: new Date(1_700_000_001_000),
              issuer: 'https://shell.test',
            }),
          );
          const claims = yield* decodeSupportedGatewayContextClaims(jwt.payload);
          expect(claims.ver).toBe(DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION);
          expect(jwt.payload['act']).toEqual(actor);
          expect(jwt.payload.iat).toBe(decodeJwt(original.token).iat);
          expect(jwt.payload.exp).toBe(decodeJwt(original.token).exp);
          expect('workload' in claims).toBe(false);
          expect(jwt.payload['routeScope']).toMatchObject({
            legalEntityId,
            nativeReadReceiver: {
              originalPrincipalId: principal.principalId,
              requestHash: 'b'.repeat(64),
              workloadKey: 'privacy.core.source-processing-check',
            },
            operations: [{ entrypointKey: privacyRead, schemaVersion: '2' }],
            routeKey,
          });
          const redeemed = yield* bindGatewayPrincipalVerifier('privacy', privacy.deployment)
            .verifyAndRedeem(Redacted.make(`Bearer ${issued.token}`), {
              environment: {
                ONTOS_GATEWAY_ISSUER: 'https://shell.test',
                ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
                  keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }],
                }),
              },
              redemption: { consume: () => Effect.void },
            })
            .pipe(Effect.provideContext(release));
          expect(readVerifiedGatewayRouteScope(redeemed)?.nativeReadReceiver?.originalWorkloadKey).toBe(
            'integration.symmy-admit',
          );
          expect(yield* issueNativeRouteReadGatewayContextAssertion(witness).pipe(Effect.flip)).toMatchObject({
            stage: 'principal',
          });
          for (const invalid of [
            { ...input, operationRequirementKey: 'integration.symmy.requirement.unregistered' },
            { ...input, audience: 'party-registry' },
            {
              ...input,
              actor: yield* Schema.decodeUnknownEffect(GatewayActorClaimSchema)({ ...actor, appId: 'party-registry' }),
            },
            { ...input, binding: { ...binding, sourceBuildMarker: 'stale-source-build' } },
          ]) {
            expect(yield* admitNativeRouteRead(invalid).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
          }
          const setInput = { ...input, operationRequirementKey: setRequirementKey };
          if (routeKey === 'customersBatch') {
            const setAnswer = yield* issueNativeRouteReadGatewayContextAssertion(yield* admitNativeRouteRead(setInput));
            const redeemedSet = yield* bindGatewayPrincipalVerifier('privacy', privacy.deployment)
              .verifyAndRedeem(Redacted.make(`Bearer ${setAnswer.token}`), {
                environment: {
                  ONTOS_GATEWAY_ISSUER: 'https://shell.test',
                  ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
                    keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }],
                  }),
                },
                redemption: { consume: () => Effect.void },
              })
              .pipe(Effect.provideContext(release));
            const setRoute = readVerifiedGatewayRouteScope(redeemedSet);
            expect(setRoute).toMatchObject({
              legalEntityId,
              nativeReadReceiver: {
                originalPrincipalId: principal.principalId,
                originalWorkloadKey: 'integration.symmy-admit',
                requestHash: setInput.requestHash,
                workloadKey: 'privacy.core.source-processing-check',
              },
              routeKey,
            });
            expect(setRoute?.operations).toEqual([{ entrypointKey: privacySetRead, schemaVersion: '1' }]);
            const setProvider = { entrypointKey: privacySetRead, moduleId: 'privacy.core', schemaVersion: '1' };
            // The rebuilt catalog admits the exact provider, so each refusal below is caused by its one change.
            expect(
              yield* symmyNativeRoutePolicy.admitIntake(
                { ...setInput, installed: withSetProviders([setProvider]) },
                source,
                source.routeScope,
              ),
            ).toMatchObject({ entrypointKey: privacySetRead, schemaVersion: '1' });
            for (const providers of [
              [],
              [setProvider, setProvider],
              [{ ...setProvider, schemaVersion: '2' }],
              [{ ...setProvider, entrypointKey: privacyRead, schemaVersion: '2' }],
              [{ ...setProvider, moduleId: 'party.registry' }],
            ]) {
              expect(
                yield* symmyNativeRoutePolicy
                  .admitIntake({ ...setInput, installed: withSetProviders(providers) }, source, source.routeScope)
                  .pipe(Effect.flip),
              ).toMatchObject({ code: 'forbidden' });
            }
            expect(
              yield* symmyNativeRoutePolicy.admitIntake(setInput, source, invalidRoute).pipe(Effect.flip),
              'a set never accepts a group selector',
            ).toMatchObject({ code: 'forbidden' });
            for (const invalid of [
              { ...setInput, audience: 'party-registry' },
              { ...setInput, binding: { ...binding, sourceBuildMarker: 'stale-source-build' } },
            ]) {
              expect(yield* admitNativeRouteRead(invalid).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
            }
          } else {
            expect(yield* admitNativeRouteRead(setInput).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
          }
          if (permitsProfile) {
            const delegated = yield* issueMembershipAdmissionAssertion(actor, input.source);
            const delegatedClaims = yield* decodeSupportedGatewayContextClaims(decodeJwt(delegated.token));
            if (delegatedClaims.ver !== 3 || delegatedClaims.membershipAdmission === undefined) {
              throw new Error('Expected the signed Membership prerequisite');
            }
            const route = delegatedClaims.membershipAdmission;
            const { membershipWriteEnrolled, ...unenrolled } = route;
            expect(membershipWriteEnrolled).toBe(true);
            expect(
              yield* issueGatewayContextAssertion({
                actor,
                audience: 'privacy',
                compositionRevision: snapshot.composition.revision,
                membershipAdmission: route,
                principal: delegatedClaims.principal,
              }).pipe(Effect.flip),
            ).toMatchObject({ stage: 'principal' });
            for (const altered of [
              { ...delegatedClaims, membershipAdmission: unenrolled },
              { ...delegatedClaims, aud: 'party-registry' },
              { ...delegatedClaims, act: { ...actor, appId: 'commerce-customer-context' } },
              { ...delegatedClaims, membershipAdmission: { ...route, legalEntityId: actor.principalId } },
              { ...delegatedClaims, membershipAdmission: { ...route, routeKey: 'customersBatch' } },
              {
                ...delegatedClaims,
                membershipAdmission: { ...route, operations: [{ entrypointKey: privacyRead, schemaVersion: '2' }] },
              },
            ]) {
              expect(yield* Effect.isFailure(decodeSupportedGatewayContextClaims(altered))).toBe(true);
            }
            const admitted = yield* bindGatewayPrincipalVerifier('privacy', privacy.deployment)
              .verifyAndRedeem(Redacted.make(`Bearer ${delegated.token}`), {
                environment: {
                  ONTOS_GATEWAY_ISSUER: 'https://shell.test',
                  ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
                    keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }],
                  }),
                },
                redemption: { consume: () => Effect.void },
              })
              .pipe(Effect.provideContext(release));
            expect(admitted).toMatchObject({ ...principal, legalEntityId });
            expect(readVerifiedGatewayRouteScope(admitted)).toBeUndefined();
            expect(readVerifiedGatewayScopeAssertion(admitted)?.prerequisiteRoute).toMatchObject({
              operations: [{ entrypointKey: admission, schemaVersion: '1' }],
              routeCode,
              routeKey,
            });
            const privacyBinding = yield* Schema.decodeUnknownEffect(GatewayModuleBindingSchema)({
              ...binding,
              providerKeyId: 'privacy-module-key',
              registeredWorkloads: [
                {
                  audience: 'commerce-customer-context',
                  declarationKey: 'commerce.customer-context.source-profile-subject.read',
                  entrypointKey: profile,
                  jobKey: 'integration.symmy.execute-symmy-job',
                  legalEntityScope: 'required',
                  schemaVersion: '1',
                  sourceWorkloadKey: 'privacy.core.source-processing-check',
                  workloadKey: 'commerce.customer-context.source-profile-proof',
                },
              ],
              sourceAppId: 'privacy',
            });
            const proofInput = {
              assertion: Redacted.make(delegated.token),
              binding: privacyBinding,
              currentDate: new Date(1_700_000_001_000),
              now: 1_700_000_001,
              requestedCompositionRevision: snapshot.composition.revision,
            };
            expect(yield* admitAssertionSubject(proofInput).pipe(Effect.flip)).toMatchObject({
              reason: 'subject_assertion_finite',
            });
            const privacySource = yield* admitAssertionSubject({ ...proofInput, nativeRouteRead: true });
            const profileInput = {
              ...input,
              actor: yield* Schema.decodeUnknownEffect(GatewayActorClaimSchema)({
                ...actor,
                appId: 'privacy',
                principalId: '60000000-0000-4000-8000-000000000005',
              }),
              audience: 'commerce-customer-context',
              binding: privacyBinding,
              operationRequirementKey: profileRequirement,
              requestHash: 'c'.repeat(64),
              source: privacySource.verifiedAssertion,
            };
            const answer = yield* issueNativeRouteReadGatewayContextAssertion(
              yield* admitNativeRouteRead(profileInput),
            );
            const proof = yield* decodeSupportedGatewayContextClaims(decodeJwt(answer.token));
            expect(proof).toMatchObject({
              act: profileInput.actor,
              aud: profileInput.audience,
              exp: claims.exp,
              iat: claims.iat,
              principal: {
                authMethod: 'system',
                principalId: nativeTestReceiverPrincipal(receiver, 'commerce.customer-context.source-profile-proof'),
              },
              routeScope: {
                nativeReadReceiver: {
                  originalPrincipalId: principal.principalId,
                  requestHash: profileInput.requestHash,
                  workloadKey: 'commerce.customer-context.source-profile-proof',
                },
                operations: [{ entrypointKey: profile, schemaVersion: '1' }],
                routeCode,
                routeKey,
              },
              ver: DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
            });
            for (const refused of [
              {
                ...profileInput,
                operationRequirementKey: 'privacy.core.requirement.source-processing-profile-subject',
              },
              { ...profileInput, source: input.source },
              { ...profileInput, binding: { ...privacyBinding, registeredWorkloads: [] } },
              { ...profileInput, audience: 'party-registry' },
              { ...profileInput, actor },
            ]) {
              expect(yield* admitNativeRouteRead(refused).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
            }
            // The selected path is unchanged, but losing the exact enrollment must still block the nested Read.
            enrolled[0] = contactWrite;
            expect(yield* admitNativeRouteRead(profileInput).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
            enrolled[0] = operation;
            current.nativeState.originalReadActive = false;
            expect(yield* admitNativeRouteRead(profileInput).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
          } else {
            const rejected = yield* issueMembershipAdmissionAssertion(actor, input.source).pipe(
              Effect.as(false),
              Effect.catch((error) => Effect.succeed(error.stage === 'principal')),
            );
            expect(
              rejected,
              'only a route enrolled for the actual Membership write may delegate the profile proof',
            ).toBe(true);
          }
          const copied = Object.assign(Object.create(Object.getPrototypeOf(witness)), witness);
          expect(readAdmittedNativeRouteRead(copied)).toBeUndefined();
          expect(yield* issueNativeRouteReadGatewayContextAssertion(copied).pipe(Effect.flip)).toMatchObject({
            stage: 'principal',
          });
        }).pipe(
          Effect.provideContext(current.context),
          Effect.provideContext(
            yield* Layer.build(Layer.mergeAll(assertionAuth, assertionPrincipalResolver, verification)),
          ),
        );
      }
    }),
);

it.effect('requires the dedicated export key and issues only the exact company page receiver', () =>
  Effect.gen(function* customerExportRoute() {
    const moduleId = 'commerce.customer-context';
    const page = 'commerce.customer-context.api.customer-profile-export-page';
    const detail = 'commerce.customer-context.api.customer-profile-read';
    const sourceRead = 'commerce.customer-context.api.customer-profile-source-page';
    const base = makeModuleContractFixture({
      appId: 'commerce-customer-context',
      buildMarker: 'native-route-build',
      moduleId,
    });
    const snapshot = yield* makeCompositionSnapshot([
      {
        ...base,
        manifest: {
          ...base.manifest,
          publicSurface: {
            ...base.manifest.publicSurface,
            api: [
              { key: `${moduleId}.api.source`, operationKeys: ['read0.execute', 'read1.execute', 'read2.execute'] },
            ],
            operationContracts: [page, detail, sourceRead].map((key, index) => ({
              ...publicRead(key, moduleId),
              operationKey: `read${index}.execute`,
            })),
          },
        },
      },
    ]);
    const catalog = {
      ...(yield* buildApplicationCompositionCatalog(snapshot.composition)),
      composition: snapshot.composition,
    };
    const exportRequest = {
      ...request,
      compositionRevision: snapshot.composition.revision,
      routeRequest: { routeKey: 'adminCustomerExport' as const },
    };
    for (const original of ['integration.symmy-admit', 'integration.symmy-poll', 'integration.symmy-customer-export']) {
      const current = yield* fixture({
        admittedWorkloads: [original],
        allowedOwnerOperations: [{ entrypointKey: page, moduleId, schemaVersion: '1' }],
        catalog,
        originalReadWorkload: 'integration.symmy-customer-export',
      });
      yield* Effect.gen(function* verifyOriginal() {
        if (original !== 'integration.symmy-customer-export') {
          expect(yield* acquireSymmyRouteScopeProof(exportRequest).pipe(Effect.flip)).toMatchObject({
            code: 'forbidden',
          });
          expect(current.calls).toHaveLength(0);
          return;
        }
        const proof = yield* acquireSymmyRouteScopeProof(exportRequest);
        const signed = yield* issueSymmyRouteScopeAssertion(proof, {
          audience: 'commerce-customer-context',
          legalEntityId,
          principal,
        });
        expect(decodeJwt(signed.token)['routeScope']).toMatchObject({
          legalEntityId,
          nativeReadReceiver: {
            originalPrincipalId: principal.principalId,
            originalWorkloadKey: original,
            workloadKey: 'commerce.customer-context.customer-export',
          },
          operations: [{ entrypointKey: page, schemaVersion: '1' }],
          routeKey: 'adminCustomerExport',
        });
        expect(current.purposes.every((purpose) => purpose === 'export')).toBe(true);
        expect(yield* requireSymmyRouteWorkload(principal, 'adminCustomers').pipe(Effect.flip)).toMatchObject({
          code: 'forbidden',
        });
        expect(
          yield* issueSymmyRouteScopeAssertion(proof, { audience: 'party-registry', legalEntityId, principal }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
      }).pipe(Effect.provideContext(current.context));
    }
    for (const operations of [
      [{ entrypointKey: detail, moduleId, schemaVersion: '1' }],
      [{ entrypointKey: page, moduleId, schemaVersion: '2' }],
      [
        { entrypointKey: page, moduleId, schemaVersion: '1' },
        { entrypointKey: sourceRead, moduleId, schemaVersion: '1' },
      ],
    ]) {
      const current = yield* fixture({
        admittedWorkloads: ['integration.symmy-customer-export'],
        allowedOwnerOperations: operations,
        catalog,
        originalReadWorkload: 'integration.symmy-customer-export',
      });
      yield* Effect.gen(function* rejectWrongReceiver() {
        const proof = yield* acquireSymmyRouteScopeProof(exportRequest);
        expect(
          yield* projectSymmyRouteScopePrincipal(proof, {
            audience: 'commerce-customer-context',
            legalEntityId,
            principal,
          }).pipe(Effect.flip),
        ).toMatchObject({ code: 'forbidden' });
      }).pipe(Effect.provideContext(current.context));
    }
  }),
);

it.effect(
  'follows only installed finite native Read edges across V9 and V10 with current bindings and fresh body hashes',
  () =>
    Effect.gen(function* customerPageHandoff() {
      for (const sourceKind of [
        'customer-profile-source-page',
        'customer-profile-source',
        'customer-profile-export-page',
      ] as const) {
        const isExport = sourceKind === 'customer-profile-export-page';
        const origin = isExport ? nativePageOrigins.export : nativePageOrigins.source;
        const { originalReadWorkload, routeKey, sourceWorkloadKey } = origin;
        const sourcePage = `commerce.customer-context.api.${sourceKind}`;
        const sourceModule = 'commerce.customer-context';
        for (const [suffix, audience, moduleId, entrypointKey, workloadKey] of origin.targets) {
          const requirementKey = isExport
            ? 'commerce.customer-context.requirement.customer-profile-export-party'
            : `commerce.customer-context.requirement.${sourceKind}-${suffix}`;
          const sourceBase = makeModuleContractFixture({
            appId: 'commerce-customer-context',
            buildMarker: 'native-route-build',
            moduleId: sourceModule,
          });
          const targetBase = makeModuleContractFixture({
            appId: audience,
            buildMarker: 'native-route-build',
            moduleId,
          });
          const hasOnwardRead = permitsOnwardRead(audience, suffix);
          const onwardAudience = audience === 'party-registry' ? 'privacy' : 'symmy-integration';
          const onwardModule = audience === 'party-registry' ? 'privacy.core' : 'integration.symmy';
          const onwardWorkload =
            audience === 'party-registry'
              ? 'privacy.core.source-processing-check'
              : 'integration.symmy.source-organization-facts.read';
          const onwardRequirement = nativePageOnwardRequirement(isExport, audience, entrypointKey);
          const onwardRead =
            audience === 'party-registry'
              ? 'privacy.core.api.source-processing-eligibility'
              : 'integration.symmy.api.symmy-source-organization-facts';
          const onwardVersion = readVersion(onwardRead);
          const onwardRules = [
            {
              audience: onwardAudience,
              declarationKey:
                onwardAudience === 'privacy'
                  ? 'privacy.core.source-processing-eligibility.read'
                  : 'integration.symmy.symmy-source-organization-facts.read',
              entrypointKey: onwardRead,
              jobKey: 'integration.symmy.execute-symmy-job',
              legalEntityScope: 'required',
              schemaVersion: onwardVersion,
              sourceWorkloadKey: workloadKey,
              workloadKey: onwardWorkload,
            },
          ];
          const targetVersion = readVersion(entrypointKey);
          const sourceRule = {
            audience,
            declarationKey: `${moduleId}.${entrypointKey.slice(moduleId.length + '.api.'.length)}.read`,
            entrypointKey,
            jobKey: 'integration.symmy.execute-symmy-job',
            legalEntityScope: audience === 'party-registry' ? origin.partyScope : 'required',
            schemaVersion: targetVersion,
            sourceWorkloadKey,
            workloadKey,
          };
          const onwardBase = makeModuleContractFixture({
            appId: onwardAudience,
            buildMarker: 'native-route-build',
            moduleId: onwardModule,
          });
          const targetRequirements = {
            requirements: {
              coreCapabilities: [],
              intrinsic: [],
              operations: [
                {
                  ...onwardRequirementTerms(audience),
                  entrypointKey,
                  key: onwardRequirement,
                  provider: { entrypointKey: onwardRead, moduleId: onwardModule, schemaVersion: onwardVersion },
                },
              ],
              schemaVersion: '1' as const,
            },
          };
          const snapshot = yield* makeCompositionSnapshot([
            {
              ...sourceBase,
              manifest: {
                ...sourceBase.manifest,
                publicSurface: {
                  ...sourceBase.manifest.publicSurface,
                  api: [{ key: `${sourceModule}.api.source`, operationKeys: ['source.execute'] }],
                  operationContracts: [publicRead(sourcePage, sourceModule)],
                },
                requirements: {
                  coreCapabilities: [],
                  intrinsic: [],
                  operations: [
                    {
                      condition: 'commerce.customer-context.condition.current-source-profile',
                      entrypointKey: sourcePage,
                      evidence: ['commerce.customer-context.evidence.exact-source-profile-authority'],
                      key: requirementKey,
                      provider: { entrypointKey, moduleId, schemaVersion: targetVersion },
                    },
                  ],
                  schemaVersion: '1',
                },
              },
            },
            {
              ...targetBase,
              manifest: {
                ...(hasOnwardRead ? { ...targetBase.manifest, ...targetRequirements } : targetBase.manifest),
                publicSurface: {
                  ...targetBase.manifest.publicSurface,
                  api: [{ key: `${moduleId}.api.source`, operationKeys: ['source.execute'] }],
                  operationContracts: [publicRead(entrypointKey, moduleId)],
                },
              },
            },
            ...(hasOnwardRead
              ? [
                  {
                    ...onwardBase,
                    manifest: {
                      ...onwardBase.manifest,
                      publicSurface: {
                        ...onwardBase.manifest.publicSurface,
                        api: [{ key: `${onwardModule}.api.source`, operationKeys: ['source.execute'] }],
                        operationContracts: [publicRead(onwardRead, onwardModule)],
                      },
                    },
                  },
                ]
              : []),
          ]);
          const release = Context.make(
            ActiveApplicationCompositionService,
            makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
          );
          const installed = {
            ...(yield* buildApplicationCompositionCatalog(snapshot.composition)),
            composition: snapshot.composition,
          };
          const binding = yield* Schema.decodeUnknownEffect(GatewayModuleBindingSchema)({
            compositionRevision: snapshot.composition.revision,
            providerKeyId: 'commerce-module-key',
            registeredWorkloads: [sourceRule, { ...sourceRule, allowRecoverySource: true }],
            sourceAppId: 'commerce-customer-context',
            sourceBuildMarker: 'native-route-build',
          });
          const actor = yield* Schema.decodeUnknownEffect(GatewayActorClaimSchema)({
            appId: 'commerce-customer-context',
            buildMarker: 'native-route-build',
            principalId: '60000000-0000-4000-8000-000000000004',
          });
          for (const receiver of ['system', 'service'] as const) {
            const current = yield* fixture({
              allowedOwnerOperations: [{ entrypointKey: sourcePage, moduleId: sourceModule, schemaVersion: '1' }],
              catalog: installed,
              originalReadWorkload,
              receiver,
            });
            const publicJwk = yield* Effect.promise(() => exportJWK(current.publicKey));
            const verification = Layer.succeed(GatewayDelegationVerification, {
              load: Effect.succeed({
                issuer: 'https://shell.test',
                keys: createLocalJWKSet({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }] }),
              }),
            });
            yield* Effect.gen(function* actualNativePageSource() {
              const proof = yield* acquireSymmyRouteScopeProof({
                ...request,
                compositionRevision: snapshot.composition.revision,
                routeRequest: { routeKey },
              });
              const original = yield* issueSymmyRouteScopeAssertion(proof, {
                audience: 'commerce-customer-context',
                legalEntityId,
                principal,
              });
              const subjectInput = {
                assertion: Redacted.make(original.token),
                binding,
                currentDate: new Date(1_700_000_001_000),
                now: 1_700_000_001,
                requestedCompositionRevision: snapshot.composition.revision,
              };
              expect(yield* admitAssertionSubject(subjectInput).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
              const source = yield* admitAssertionSubject({ ...subjectInput, nativeRouteRead: true });
              const input = {
                actor,
                audience,
                binding,
                installed,
                operationRequirementKey: requirementKey,
                requestCorrelation: 'actual-native-page',
                requestHash: 'b'.repeat(64),
                source: source.verifiedAssertion,
              };
              const witness = yield* admitNativeRouteRead(input);
              const evidence = readAdmittedNativeRouteRead(witness);
              expect(evidence?.moduleAccess).toEqual([
                { access: 'read', moduleKey: sourceModule },
                { access: 'read', moduleKey: moduleId },
              ]);
              const issued = yield* issueNativeRouteReadGatewayContextAssertion(witness);
              const claims = yield* decodeSupportedGatewayContextClaims(
                (yield* Effect.promise(() =>
                  jwtVerify(issued.token, current.publicKey, {
                    audience,
                    currentDate: new Date(1_700_000_001_000),
                    issuer: 'https://shell.test',
                  }),
                )).payload,
              );
              expect(claims.ver).toBe(DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION);
              expect(decodeJwt(issued.token)['act']).toEqual(actor);
              expect(claims.iat).toBe(decodeJwt(original.token).iat);
              expect(claims.exp).toBe(decodeJwt(original.token).exp);
              const redeemed = yield* bindGatewayPrincipalVerifier(audience, targetBase.deployment)
                .verifyAndRedeem(Redacted.make(`Bearer ${issued.token}`), {
                  environment: {
                    ONTOS_GATEWAY_ISSUER: 'https://shell.test',
                    ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
                      keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }],
                    }),
                  },
                  redemption: { consume: () => Effect.void },
                })
                .pipe(Effect.provideContext(release));
              expect(readVerifiedGatewayRouteScope(redeemed)).toMatchObject({
                legalEntityId,
                nativeReadReceiver: {
                  originalPrincipalId: principal.principalId,
                  originalWorkloadBindingIncarnation: originalReadIncarnation,
                  originalWorkloadKey: originalReadWorkload,
                  requestHash: 'b'.repeat(64),
                  workloadKey,
                },
                operations: [{ entrypointKey, schemaVersion: targetVersion }],
                routeKey,
              });
              if (hasOnwardRead) {
                const partyBinding = yield* Schema.decodeUnknownEffect(GatewayModuleBindingSchema)({
                  ...binding,
                  providerKeyId: 'party-module-key',
                  registeredWorkloads: onwardRules,
                  sourceAppId: audience,
                });
                const onwardSourceInput = {
                  assertion: Redacted.make(issued.token),
                  binding: partyBinding,
                  currentDate: new Date(1_700_000_001_000),
                  now: 1_700_000_001,
                  requestedCompositionRevision: snapshot.composition.revision,
                };
                expect(yield* admitAssertionSubject(onwardSourceInput).pipe(Effect.flip)).toMatchObject({
                  code: 'forbidden',
                });
                const onwardSource = yield* admitAssertionSubject({ ...onwardSourceInput, nativeRouteRead: true });
                const onwardInput = {
                  ...input,
                  actor: yield* Schema.decodeUnknownEffect(GatewayActorClaimSchema)({
                    ...actor,
                    appId: audience,
                    principalId: '60000000-0000-4000-8000-000000000005',
                  }),
                  audience: onwardAudience,
                  binding: partyBinding,
                  operationRequirementKey: onwardRequirement,
                  requestHash: 'c'.repeat(64),
                  source: onwardSource.verifiedAssertion,
                };
                const onwardWitness = yield* admitNativeRouteRead(onwardInput);
                const onwardEvidence = readAdmittedNativeRouteRead(onwardWitness);
                if (onwardAudience === 'symmy-integration' && onwardEvidence !== undefined) {
                  // Copying the valid evidence cannot unlock the reserved audience without its private one-use witness.
                  expect(
                    yield* issueGatewayContextAssertion({
                      actor: onwardEvidence.actor,
                      audience: onwardAudience,
                      compositionRevision: onwardEvidence.compositionRevision,
                      principal: onwardEvidence.principal,
                      routeScope: onwardEvidence.routeScope,
                      sourceValidity: onwardEvidence.sourceValidity,
                    }).pipe(Effect.flip),
                  ).toMatchObject({ code: 'gateway_audience_invalid', stage: 'audience' });
                }
                const onward = yield* issueNativeRouteReadGatewayContextAssertion(onwardWitness);
                const onwardClaims = yield* decodeSupportedGatewayContextClaims(
                  (yield* Effect.promise(() =>
                    jwtVerify(onward.token, current.publicKey, {
                      audience: onwardAudience,
                      currentDate: new Date(1_700_000_001_000),
                      issuer: 'https://shell.test',
                    }),
                  )).payload,
                );
                expect(onwardClaims.ver).toBe(DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION);
                expect(onwardClaims.iat).toBe(claims.iat);
                expect(onwardClaims.exp).toBe(claims.exp);
                const onwardRedeemed = yield* bindGatewayPrincipalVerifier(onwardAudience, onwardBase.deployment)
                  .verifyAndRedeem(Redacted.make(`Bearer ${onward.token}`), {
                    environment: {
                      ONTOS_GATEWAY_ISSUER: 'https://shell.test',
                      ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
                        keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }],
                      }),
                    },
                    redemption: { consume: () => Effect.void },
                  })
                  .pipe(Effect.provideContext(release));
                expect(readVerifiedGatewayRouteScope(onwardRedeemed)).toMatchObject({
                  nativeReadReceiver: {
                    originalPrincipalId: principal.principalId,
                    originalWorkloadBindingIncarnation: originalReadIncarnation,
                    requestHash: 'c'.repeat(64),
                    workloadKey: onwardWorkload,
                  },
                  operations: [{ entrypointKey: onwardRead, schemaVersion: onwardVersion }],
                });
                // A valid native signature never substitutes for a current installed requirement/receiver edge.
                expect(
                  yield* admitNativeRouteRead({
                    ...onwardInput,
                    binding: { ...partyBinding, registeredWorkloads: [] },
                  }).pipe(Effect.flip),
                ).toMatchObject({ code: 'forbidden' });
              }
              const queriesBeforeRecoveryRefusal = current.nativeQueries.length;
              for (const recoveryBinding of [
                {
                  ...binding,
                  registeredWorkloads: (binding.registeredWorkloads ?? []).filter(
                    (rule) => rule.allowRecoverySource === true,
                  ),
                },
                {
                  ...binding,
                  registeredWorkloads: (binding.registeredWorkloads ?? []).map((rule) => ({
                    ...rule,
                    allowHistoricalDeliveryRecovery: true,
                  })),
                },
              ]) {
                expect(
                  yield* admitNativeRouteRead({ ...input, binding: recoveryBinding }).pipe(Effect.flip),
                ).toMatchObject({ code: 'forbidden', reason: 'conditional_requirement_refused' });
              }
              expect(current.nativeQueries).toHaveLength(queriesBeforeRecoveryRefusal);
              for (const invalid of [
                { ...input, operationRequirementKey: `${requirementKey}-unregistered` },
                { ...input, audience: 'inventory' },
                { ...input, requestHash: 'not-a-request-hash' },
                { ...input, binding: { ...binding, registeredWorkloads: [] } },
                { ...input, binding: { ...binding, sourceBuildMarker: 'stale-build' } },
                {
                  ...input,
                  actor: yield* Schema.decodeUnknownEffect(GatewayActorClaimSchema)({
                    ...actor,
                    appId: 'symmy-integration',
                  }),
                },
              ]) {
                expect(yield* admitNativeRouteRead(invalid).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
              }
              for (const unavailable of [
                { originalReadActive: false },
                { onwardSourceActive: false },
                { receiver: 'missing' as const },
                { receiver: 'ambiguous' as const },
              ]) {
                const priorState = { ...current.nativeState };
                Object.assign(current.nativeState, unavailable);
                const priorReads = current.nativeQueries.length;
                expect(yield* admitNativeRouteRead(input).pipe(Effect.flip)).toMatchObject({
                  code: 'forbidden',
                  reason: 'workload_binding_not_active',
                });
                expect(current.nativeQueries.length).toBeGreaterThan(priorReads);
                expect(current.nativeQueries.at(-1)?.parameters).toContain(nativeBindingIncarnation);
                Object.assign(current.nativeState, priorState);
              }
            }).pipe(
              Effect.provideContext(current.context),
              Effect.provideContext(
                yield* Layer.build(Layer.mergeAll(assertionAuth, assertionPrincipalResolver, verification)),
              ),
            );
            const query = current.nativeQueries.find(({ parameters }) => parameters.includes(nativeBindingIncarnation));
            expect(query?.parameters).toContain(nativeBindingIncarnation);
            expect(query?.parameters).toContain(originalReadIncarnation);
            expect(query?.parameters).toContain(workloadKey);
          }
        }
      }
    }),
);

it.effect(
  'issues and redeems V9 only after current canonical source-read selection, never from copied issuer input',
  () =>
    Effect.gen(function* nativeSourceReads() {
      const priceSchedule = 'commerce.pricing.api.price-schedule';
      const cases = [
        [
          'party-registry',
          'party.registry',
          'party.registry.api.source-profile-export',
          'party.registry.source-read',
          'adminCustomers',
          'read',
        ],
        [
          'commerce-customer-context',
          'commerce.customer-context',
          'commerce.customer-context.api.customer-profile-source-page',
          'commerce.customer-context.source-read',
          'adminCustomers',
          'read',
        ],
        [
          'price-group-catalog',
          'pricing.price-group-catalog',
          'pricing.price-group-catalog.api.price-group-source-associations',
          'pricing.price-group-catalog.source-read',
          'priceLists',
          'read',
        ],
        [
          'pricing',
          'commerce.pricing',
          'commerce.pricing.api.price-group-source-prices',
          'commerce.pricing.source-read',
          'priceLists',
          'read',
          '1',
        ],
        [
          'pricing',
          'commerce.pricing',
          'commerce.pricing.api.price-group-source-prices',
          'commerce.pricing.source-read',
          'priceLists',
          'read',
          '2',
        ],
        [
          'pricing',
          'commerce.pricing',
          'commerce.pricing.api.price-group-source-prices',
          'commerce.pricing.source-read',
          'priceLists',
          'read',
        ],
        [
          'catalog',
          'commerce.catalog',
          'commerce.catalog.api.catalog-source-product-page',
          'commerce.catalog.symmy-product-read',
          'adminProducts',
          'read',
        ],
        [
          'price-group-catalog',
          'pricing.price-group-catalog',
          'pricing.price-group-catalog.api.price-group-source-associations',
          'pricing.price-group-catalog.source-read',
          'priceListPricesBatch',
          'admit',
        ],
        [
          'price-group-catalog',
          'pricing.price-group-catalog',
          'pricing.price-group-catalog.api.price-group-source-associations',
          'pricing.price-group-catalog.source-read',
          'productsBatch',
          'admit',
        ],
      ] as const;
      for (const [
        audience,
        moduleId,
        entrypointKey,
        workloadKey,
        routeKey,
        sourcePurpose,
        scheduleEnrollment,
      ] of cases) {
        const base = makeModuleContractFixture({ appId: audience, buildMarker: 'native-route-build', moduleId });
        const unrelatedKey = `${moduleId}.api.unrelated`;
        const publishedReads = [
          { key: entrypointKey, operationKey: 'source.execute' },
          { key: unrelatedKey, operationKey: 'unrelated.execute' },
        ];
        if (audience === 'pricing') {
          publishedReads.push({ key: priceSchedule, operationKey: 'schedule.execute' });
        }
        const expectedOperations = (scheduleEnrollment === '1' ? [entrypointKey, priceSchedule] : [entrypointKey]).map(
          (key) => ({ entrypointKey: key, schemaVersion: '1' }),
        );
        const enrolledOperations = [entrypointKey, unrelatedKey].map((key) => ({
          entrypointKey: key,
          moduleId,
          schemaVersion: '1',
        }));
        if (scheduleEnrollment !== undefined) {
          enrolledOperations.push({ entrypointKey: priceSchedule, moduleId, schemaVersion: scheduleEnrollment });
        }
        const snapshot = yield* makeCompositionSnapshot([
          {
            ...base,
            manifest: {
              ...base.manifest,
              publicSurface: {
                ...base.manifest.publicSurface,
                api: [
                  {
                    key: `${moduleId}.api.source`,
                    operationKeys: publishedReads.map(({ operationKey }) => operationKey),
                  },
                ],
                operationContracts: publishedReads.map(({ key, operationKey }) => ({
                  apiKey: `${moduleId}.api.source`,
                  entrypoint: defineTenantModuleEntrypoint({
                    access: 'read',
                    authorization: { kind: 'protected' },
                    entrypointKey: key,
                    moduleKey: moduleId,
                    role: 'api',
                  }),
                  operationKey,
                  schemaVersion: '1',
                })),
              },
            },
          },
        ]);
        const release = Context.make(
          ActiveApplicationCompositionService,
          makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
        );
        const catalog = {
          ...(yield* buildApplicationCompositionCatalog(snapshot.composition)),
          composition: snapshot.composition,
        };
        const tenantOnly = audience === 'price-group-catalog' || audience === 'catalog';
        const sourceRequest = {
          ...request,
          compositionRevision: snapshot.composition.revision,
          routeRequest: { routeKey },
        };
        const originalReadWorkload = sourcePurpose === 'admit' ? 'integration.symmy-admit' : 'integration.symmy-poll';
        for (const receiver of ['system', 'service'] as const) {
          const current = yield* fixture({
            allowedOwnerOperations: enrolledOperations,
            catalog,
            originalReadWorkload,
            receiver,
          });
          yield* Effect.gen(function* issueNativeRead() {
            const proof = yield* acquireSymmyRouteScopeProof(sourceRequest);
            const signed = yield* issueSymmyRouteScopeAssertion(
              proof,
              tenantOnly ? { audience, principal } : { audience, legalEntityId, principal },
            );
            const verified = yield* Effect.promise(() =>
              jwtVerify(signed.token, current.publicKey, {
                algorithms: ['EdDSA'],
                audience,
                currentDate: new Date(1_700_000_001_000),
                issuer: 'https://shell.test',
              }),
            );
            const claims = yield* decodeSupportedGatewayContextClaims(verified.payload);
            expect(claims.ver).toBe(NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION);
            if (claims.ver !== NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION) {
              yield* Effect.die('Expected native Read V9');
              return;
            }
            const expectedPrincipal =
              receiver === 'system'
                ? nativePrincipalId
                : internalWorkloadPrincipalId({ legalEntityId, tenantId: principal.tenantId, workloadKey });
            expect(claims.principal).toMatchObject({
              authMethod: 'system',
              principalId: expectedPrincipal,
              tenantId: principal.tenantId,
            });
            expect(claims.principal.legalEntityId).toBeUndefined();
            expect(claims.principal.authenticationNamespaceId).toBeUndefined();
            expect(claims.principal.authContextRef).toMatch(/^job:integration\.symmy\.route-read:run:[0-9a-f-]{36}$/u);
            expect(claims.routeScope).toMatchObject({
              nativeReadReceiver: {
                bindingIncarnation: nativeBindingIncarnation,
                enrollmentLegalEntityId: legalEntityId,
                originalPrincipalId: principal.principalId,
                originalWorkloadBindingIncarnation: originalReadIncarnation,
                originalWorkloadKey: originalReadWorkload,
                workloadKey,
              },
              operations: expectedOperations,
              routeKey: sourceRequest.routeRequest.routeKey,
            });
            expect(claims.routeScope.legalEntityId).toBe(tenantOnly ? undefined : legalEntityId);
            expect('workload' in claims).toBe(false);
            const publicJwk = yield* Effect.promise(() => exportJWK(current.publicKey));
            const redeemed = yield* bindGatewayPrincipalVerifier(audience, base.deployment)
              .verifyAndRedeem(Redacted.make(`Bearer ${signed.token}`), {
                environment: {
                  ONTOS_GATEWAY_ISSUER: 'https://shell.test',
                  ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
                    keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }],
                  }),
                },
                redemption: { consume: () => Effect.void },
              })
              .pipe(Effect.provideContext(release));
            const redeemedScope = readVerifiedGatewayRouteScope(redeemed);
            expect(redeemedScope?.nativeReadReceiver?.workloadKey).toBe(workloadKey);
            expect(redeemedScope?.operations).toEqual(expectedOperations);
            const raw = {
              audience,
              compositionRevision: snapshot.composition.revision,
              principal: claims.principal,
              routeScope: claims.routeScope,
            };
            expect(yield* issueGatewayContextAssertion(raw).pipe(Effect.flip)).toMatchObject({ stage: 'principal' });
            expect(yield* issueRouteScopedGatewayContextAssertion(raw).pipe(Effect.flip)).toMatchObject({
              stage: 'principal',
            });
            const copied = Object.assign(Object.create(null), raw);
            expect(readAdmittedSymmyNativeRead(copied)).toBeUndefined();
            expect(yield* issueNativeReadRouteScopedGatewayContextAssertion(copied).pipe(Effect.flip)).toMatchObject({
              stage: 'principal',
            });
          }).pipe(Effect.provideContext(current.context));
          expect(current.grantInputs.at(-1)?.legalEntityId).toBe(tenantOnly ? undefined : legalEntityId);
          expect(JSON.parse(current.calls[0]?.body ?? '{}')).toEqual(sourceRequest.routeRequest);
          const [query] = current.nativeQueries;
          expect(query?.parameters).toContain(workloadKey);
          expect(query?.parameters).toContain(legalEntityId);
        }
        for (const options of [
          { receiver: 'missing' as const },
          { receiver: 'ambiguous' as const },
          { originalReadActive: false },
        ]) {
          const current = yield* fixture({
            catalog,
            ...options,
            allowedOwnerOperations: enrolledOperations,
            originalReadWorkload,
          });
          const failure = yield* Effect.gen(function* rejectedNativeRead() {
            const proof = yield* acquireSymmyRouteScopeProof(sourceRequest);
            return yield* issueSymmyRouteScopeAssertion(
              proof,
              tenantOnly ? { audience, principal } : { audience, legalEntityId, principal },
            );
          }).pipe(Effect.flip, Effect.provideContext(current.context));
          expect(failure).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
        }
      }
    }),
);

it.effect('signs only the exact enrolled company catalog import and revision operations on productsBatch', () =>
  Effect.gen(function* demoCatalogAdmission() {
    const moduleId = 'demo.merchandise';
    const importKey = 'demo.merchandise.import-source-catalog';
    const revisionKey = 'demo.merchandise.api.demo-catalog-revision';
    const otherKey = 'demo.merchandise.unrelated-write';
    const base = makeModuleContractFixture({ appId: 'merchandise', buildMarker: 'native-route-build', moduleId });
    const publish = (revisionAccess: 'read' | 'historical_read' = 'read', importVersion = '1') =>
      Effect.gen(function* publishCatalog() {
        const snapshot = yield* makeCompositionSnapshot([
          {
            ...base,
            manifest: {
              ...base.manifest,
              publicSurface: {
                ...base.manifest.publicSurface,
                actions: [importKey, otherKey].map((actionKey) => ({
                  accessWorkload: {
                    reason: 'Enrolled catalog import',
                    workloads: ['demo.merchandise.symmy-catalog-import'],
                  },
                  actionKey,
                  auditProfile: 'standard' as const,
                  entrypoint: defineTenantModuleEntrypoint({
                    access: 'write',
                    authorization: { kind: 'protected' },
                    entrypointKey: actionKey,
                    moduleKey: moduleId,
                    role: 'action',
                  }),
                  idempotency: 'required' as const,
                  legalEntityScope: 'required' as const,
                  owningModuleId: moduleId,
                  schemaVersion: actionKey === importKey ? importVersion : '1',
                })),
                api: [{ key: 'demo.merchandise.api.revision', operationKeys: ['revision.execute'] }],
                operationContracts: [
                  {
                    apiKey: 'demo.merchandise.api.revision',
                    entrypoint: defineTenantModuleEntrypoint({
                      access: revisionAccess,
                      authorization: { kind: 'protected' },
                      entrypointKey: revisionKey,
                      moduleKey: moduleId,
                      role: 'api',
                    }),
                    operationKey: 'revision.execute',
                    schemaVersion: '1',
                  },
                ],
              },
            },
          },
        ]);
        return {
          ...(yield* buildApplicationCompositionCatalog(snapshot.composition)),
          composition: snapshot.composition,
        };
      });
    const issue = (input: {
      readonly catalog: ShellInstalledCatalog;
      readonly company?: string;
      readonly companyless?: boolean;
      readonly operations: typeof response.allowedOwnerOperations;
      readonly routeKey?: 'productsBatch' | 'customersBatch';
    }) =>
      Effect.gen(function* signCatalogRoute() {
        const current = yield* fixture({
          allowedOwnerOperations: input.operations,
          catalog: input.catalog,
          companyless: input.companyless === true,
        });
        const signed = yield* Effect.gen(function* exactCatalogProof() {
          const proof = yield* acquireSymmyRouteScopeProof({
            ...request,
            compositionRevision: input.catalog.composition.revision,
            routeRequest: { routeKey: input.routeKey ?? 'productsBatch' },
          });
          const target = { audience: 'merchandise', principal };
          return yield* issueSymmyRouteScopeAssertion(
            proof,
            input.companyless === true ? target : { ...target, legalEntityId: input.company ?? legalEntityId },
          );
        }).pipe(Effect.provideContext(current.context));
        return yield* Effect.promise(() =>
          jwtVerify(signed.token, current.publicKey, {
            algorithms: ['EdDSA'],
            audience: 'merchandise',
            currentDate: new Date(1_700_000_001_000),
            issuer: 'https://shell.test',
          }),
        );
      });
    const enrolled = (key: string, schemaVersion = '1') => ({ entrypointKey: key, moduleId, schemaVersion });
    const catalog = yield* publish();
    const operations = [enrolled(importKey), enrolled(revisionKey), enrolled(otherKey), enrolled(revisionKey)];
    const signed = yield* issue({ catalog, operations });
    expect(signed.payload['routeScope']).toMatchObject({
      legalEntityId,
      operations: [
        { entrypointKey: importKey, schemaVersion: '1' },
        { entrypointKey: revisionKey, schemaVersion: '1' },
      ],
      principalId: principal.principalId,
      routeKey: 'productsBatch',
      tenantId: principal.tenantId,
    });
    const revisionOnly = yield* issue({ catalog, operations: [enrolled(revisionKey)] });
    expect(revisionOnly.payload['routeScope']).toMatchObject({
      operations: [{ entrypointKey: revisionKey, schemaVersion: '1' }],
    });
    const importOnly = yield* issue({ catalog, operations: [enrolled(importKey)] });
    expect(importOnly.payload['routeScope']).toMatchObject({
      operations: [{ entrypointKey: importKey, schemaVersion: '1' }],
    });
    for (const input of [
      { catalog, operations, routeKey: 'customersBatch' as const },
      { catalog, operations: [enrolled(otherKey)] },
      { catalog, operations: [{ ...enrolled(importKey), moduleId: 'unrelated.owner' }] },
      { catalog, operations: [enrolled(importKey, '2'), enrolled(revisionKey, '2')] },
      { catalog, companyless: true, operations },
      { catalog, company: '90000000-0000-4000-8000-000000000001', operations },
      { catalog: yield* publish('historical_read'), operations: [enrolled(revisionKey)] },
      { catalog: yield* publish('read', '2'), operations: [enrolled(importKey)] },
    ]) {
      expect(yield* issue(input).pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
    }
  }),
);

it.effect('refuses missing membership selectors and conflicting physical group codes', () =>
  Effect.gen(function* membershipBinding() {
    const current = yield* fixture({ resolvedCode: 'different-group' });
    const routeKey = 'customerGroupCustomersBatch' as const;
    for (const routeRequest of [{ routeKey }, { code: 'erp-group-42', routeKey }]) {
      const failure = yield* acquireSymmyRouteScopeProof({ ...request, routeRequest }).pipe(
        Effect.provideContext(current.context),
        Effect.flip,
      );
      expect(failure).toMatchObject({ code: 'forbidden' });
    }
    expect(current.calls).toHaveLength(1);
  }),
);

it.effect('obtains route scope from the protected generated owner Read and refuses reflective or copied proofs', () =>
  Effect.gen(function* actualRouteRead() {
    const current = yield* fixture({});
    yield* Effect.gen(function* inspectRouteProof() {
      const proof = yield* acquireSymmyRouteScopeProof(request);
      const route = yield* readSymmyRouteScope(proof);
      expect(route.legalEntityId).toBe(legalEntityId);
      Object.defineProperty(route, 'legalEntityId', { value: '90000000-0000-4000-8000-000000000001' });
      expect((yield* readSymmyRouteScope(proof)).legalEntityId).toBe(legalEntityId);
      const reflected = Reflect.construct(proof.constructor, [{}, { routeJson: JSON.stringify(response) }]);
      const reflectedFailure = yield* Effect.flip(readSymmyRouteScope(reflected));
      expect(reflectedFailure).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
      const copied = Object.assign(Object.create(Object.getPrototypeOf(proof)), proof);
      const copiedFailure = yield* Effect.flip(readSymmyRouteScope(copied));
      expect(copiedFailure).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
      const wrongCompany = yield* Effect.flip(
        projectSymmyRouteScopePrincipal(proof, {
          audience: 'party-registry',
          legalEntityId: '90000000-0000-4000-8000-000000000001',
          principal,
        }),
      );
      expect(wrongCompany).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
    }).pipe(Effect.provideContext(current.context));
    expect(current.calls).toHaveLength(1);
    expect(current.calls[0]?.url).toBe(
      'https://symmy-owner-relay.invalid/module-api/symmy-integration/native-route-build/symmy-integration-api/reads/symmy-route-context',
    );
    expect(JSON.parse(current.calls[0]?.body ?? '{}')).toEqual({ routeKey: 'adminCustomers' });
    // The Shell passes only its sanitized correlation id; the route read forwards exactly that value.
    expect(current.calls[0]?.headers['x-correlation-id']).toBe(request.requestCorrelation);
    const authorization = current.calls[0]?.authorization ?? '';
    expect(decodeJwt(authorization.slice('Bearer '.length)).aud).toBe('symmy-integration');
  }),
);

it.effect('rejects a different tenant returned by the owner and a revoked authentication binding', () =>
  Effect.gen(function* tenantAndBindingControls() {
    const wrongTenant = yield* fixture({ responseTenant: '90000000-0000-4000-8000-000000000001' });
    const tenantFailure = yield* acquireSymmyRouteScopeProof(request).pipe(
      Effect.flip,
      Effect.provideContext(wrongTenant.context),
    );
    expect(tenantFailure).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
    const revoked = yield* fixture({ activeBinding: false });
    const bindingFailure = yield* acquireSymmyRouteScopeProof(request).pipe(
      Effect.flip,
      Effect.provideContext(revoked.context),
    );
    expect(bindingFailure).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
    expect(revoked.calls).toHaveLength(0);
  }),
);

it.effect(
  'derives what each route asks of its caller from the route inventory, for admission and route scope alike',
  () =>
    Effect.gen(function* inventoryPurposes() {
      const routes = [
        ...Object.keys({ ...SYMMY_ROUTES, ...SYMMY_FIXTURE_ROUTES }),
        'demoCatalogLookup',
        'demoCatalogUpdates',
        'demoCatalogProducts',
        'demoCatalogRevision',
        'demoCategories',
        'demoMedia',
        'demoOrder',
        'demoOrderErpImport',
        'demoOrderErpState',
        'demoOrderErpDocument',
        'demoOrders',
      ];
      const current = yield* fixture({});
      const unknown = yield* Effect.gen(function* checkRouteWorkloads() {
        for (const route of routes) {
          yield* requireSymmyRouteWorkload(principal, route);
        }
        return yield* Effect.flip(requireSymmyRouteWorkload(principal, 'unknownRoute'));
      }).pipe(Effect.provideContext(current.context));
      expect(unknown.code).toBe('forbidden');
      // A write admits, a business read admits or polls, and only the job read polls; an unknown route never reaches SQL.
      expect(Object.fromEntries(routes.map((route, index) => [route, current.purposes[index]]))).toEqual({
        adminCustomerExport: 'export',
        adminCustomers: 'read',
        adminProducts: 'read',
        adminRegions: 'read',
        assortmentRulesFixtureBatch: 'admit',
        customerGroupCustomersBatch: 'admit',
        customerGroupsBatch: 'admit',
        customersBatch: 'admit',
        inventoryStockBatch: 'admit',
        job: 'poll',
        priceListPricesBatch: 'admit',
        priceLists: 'read',
        priceListsBatchUpsert: 'admit',
        productsBatch: 'admit',
        sellerVatDeclarationsFixtureBatch: 'admit',
        // Demo endpoints act under the route their scoped owner assertion names: catalog writes and the revision
        // read under productsBatch (admit only), the order exports under adminProducts (admit or poll), and the
        // order import report, a write, under productsBatch.
        demoCatalogLookup: 'admit',
        demoCatalogProducts: 'admit',
        demoCatalogRevision: 'admit',
        demoCatalogUpdates: 'admit',
        demoCategories: 'admit',
        demoMedia: 'admit',
        demoOrder: 'read',
        demoOrderErpDocument: 'admit',
        demoOrderErpImport: 'admit',
        demoOrderErpState: 'admit',
        demoOrders: 'read',
      });
      expect(current.purposes).toHaveLength(routes.length);
      expect(current.calls).toHaveLength(0);
      // The route proof takes the same purpose for its route; the caller cannot name one.
      const proofs = yield* fixture({});
      yield* Effect.gen(function* acquireRouteProofs() {
        for (const routeKey of ['adminCustomers', 'productsBatch'] as const) {
          yield* acquireSymmyRouteScopeProof({ ...request, routeRequest: { routeKey } });
        }
      }).pipe(Effect.provideContext(proofs.context));
      expect(proofs.purposes).toEqual(['read', 'admit']);
      const revoked = yield* fixture({ activeBinding: false });
      const failure = yield* requireSymmyRouteWorkload(principal, 'job').pipe(
        Effect.flip,
        Effect.provideContext(revoked.context),
      );
      expect(failure.code).toBe('forbidden');
    }),
);

it.effect('forwards the safe correlation id of an admitted request to the owner, never the caller key it repeats', () =>
  Effect.gen(function* admittedCorrelation() {
    const snapshot = yield* makeCompositionSnapshot([symmyContract]);
    const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition);
    const current = yield* fixture({
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      catalog: { ...catalog, composition: snapshot.composition },
    });
    const apiKey = 'synthetic-symmy-caller-key';
    const traceId = 'f'.repeat(32);
    const edgeId = 'edge-request-id';
    // The caller names no company, so its operational scope is its own principal and the access gate is never asked;
    // this one denies everything. The caller is no module credential.
    const identity = (yield* Layer.build(
      Layer.mergeAll(enrolledModuleCredentials([]), noInternalWorkloadPrincipals),
    )).pipe(
      Context.add(AccessDecisionGate, makeShellTestAccessGate()),
      Context.add(StorefrontClientAdmission, makeStorefrontClientAdmissionDouble()),
      Context.add(OperationalScopeResolver, {
        resolve: (input) => Effect.succeed({ ...input.principal, correlationId: input.correlationId }),
      }),
      Context.add(
        ApiKeyService,
        makeApiKeyServiceDouble({ verify: () => Effect.succeed({ providerKeyId: 'native-route-key' }) }),
      ),
      Context.add(
        PrincipalResolver,
        makePrincipalResolverDouble({
          resolveBetterAuthApiKey: () =>
            Effect.succeed({
              authBindingId: principal.authBindingId,
              displayName: 'Symmy caller',
              principalId: principal.principalId,
              principalKind: 'integration',
              tenantId: principal.tenantId,
            }),
        }),
      ),
    );

    const forward = (callerHeaders: Record<string, string>) => {
      const ingressRequest = HttpServerRequest.fromWeb(
        new Request(`https://shell.test${SYMMY_ROUTES.adminCustomers.path}`, {
          headers: { ...callerHeaders, 'x-api-key': apiKey },
        }),
      );
      return Effect.gen(function* admitAndScopeRoute() {
        const admission = yield* admitSymmyIngress(apiKey, ingressRequest, 'adminCustomers');
        yield* admission.acquireRouteAssertion({ routeKey: 'adminCustomers' });
      }).pipe(
        Effect.withParentSpan(Tracer.externalSpan({ spanId: '1'.repeat(16), traceId })),
        Effect.provideContext(identity),
        Effect.provideContext(current.context),
        Effect.provideService(HttpServerRequest.HttpServerRequest, ingressRequest),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ONTOS_GATEWAY_MODULE_BINDINGS: '[]' }),
        ),
      );
    };
    yield* forward({ 'cf-ray': edgeId, 'x-correlation-id': 'caller-request-id' });
    yield* forward({ 'cf-ray': edgeId, 'x-correlation-id': `caller-${apiKey}` });
    yield* forward({ 'x-correlation-id': `caller-${apiKey}` });
    expect(current.calls.map(({ headers }) => headers['x-correlation-id'])).toEqual([
      'caller-request-id',
      edgeId,
      traceId,
    ]);
    expect(JSON.stringify(current.calls)).not.toContain(apiKey);
  }),
);

it.effect('refuses route metadata that names an owner operation absent from the published read contract', () =>
  Effect.gen(function* publishedReadControl() {
    const snapshot = yield* makeCompositionSnapshot([
      makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' }),
    ]);
    const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition);
    const current = yield* fixture({ catalog: { ...catalog, composition: snapshot.composition } });
    const failure = yield* Effect.gen(function* exactPublishedRead() {
      const proof = yield* acquireSymmyRouteScopeProof({
        ...request,
        compositionRevision: snapshot.composition.revision,
      });
      return yield* Effect.flip(
        projectSymmyRouteScopePrincipal(proof, {
          audience: 'party-registry',
          legalEntityId,
          principal,
        }),
      );
    }).pipe(Effect.provideContext(current.context));
    expect(failure).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
    expect(current.calls).toHaveLength(1);
  }),
);

it.effect('signs only exact admission Actions and the approved v1 sync lookup for an admit-purpose route', () =>
  Effect.gen(function* signedSyncAdmissionRoute() {
    const snapshot = yield* makeCompositionSnapshot([symmyContract]);
    const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition);
    const current = yield* fixture({ catalog: { ...catalog, composition: snapshot.composition } });
    const assertion = yield* Effect.gen(function* issueExactAdmissionLookup() {
      const proof = yield* acquireSymmyRouteScopeProof({
        ...request,
        compositionRevision: snapshot.composition.revision,
        routeRequest: { routeKey: 'customersBatch' },
      });
      return yield* issueSymmyRouteScopeAssertion(proof, { audience: 'symmy-integration', legalEntityId, principal });
    }).pipe(Effect.provideContext(current.context));
    const verified = yield* Effect.promise(() =>
      jwtVerify(assertion.token, current.publicKey, {
        algorithms: ['EdDSA'],
        audience: 'symmy-integration',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
        issuer: 'https://shell.test',
      }),
    );
    expect(verified.payload['routeScope']).toEqual({
      legalEntityId,
      mappingVersion: response.mappingVersion,
      operations: [
        { entrypointKey: 'integration.symmy.admit-symmy-job', schemaVersion: '1' },
        { entrypointKey: 'integration.symmy.admit-symmy-sync', schemaVersion: '1' },
        { entrypointKey: 'integration.symmy.api.symmy-sync-admission', schemaVersion: '1' },
      ],
      principalId: principal.principalId,
      routeId: response.routeId,
      routeKey: 'customersBatch',
      routeRevision: response.routeRevision,
      sourceMappingVersion: response.sourceMappingVersion,
      sourceRouteId: response.sourceRouteId,
      sourceRouteRevision: response.sourceRouteRevision,
      tenantId: principal.tenantId,
    });
    const products = yield* acquireSymmyRouteScopeProof({
      ...request,
      compositionRevision: snapshot.composition.revision,
      routeRequest: { routeKey: 'productsBatch' },
    }).pipe(Effect.provideContext(current.context));
    const receiver = { audience: 'symmy-integration', legalEntityId, principal };
    for (const other of [
      { ...receiver, legalEntityId: crypto.randomUUID() },
      { ...receiver, principal: { ...principal, principalId: crypto.randomUUID() } },
    ]) {
      const denied = yield* issueSymmyRouteScopeAssertion(products, other).pipe(
        Effect.flip,
        Effect.provideContext(current.context),
      );
      expect(denied.code).toBe('forbidden');
    }
    const signed = yield* issueSymmyRouteScopeAssertion(products, receiver).pipe(
      Effect.provideContext(current.context),
    );
    const publicJwk = yield* Effect.promise(() => exportJWK(current.publicKey));
    const redeemed = yield* bindGatewayPrincipalVerifier(receiver.audience, symmyContract.deployment)
      .verifyAndRedeem(Redacted.make(`Bearer ${signed.token}`), {
        environment: {
          ONTOS_GATEWAY_ISSUER: 'https://shell.test',
          ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
            keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }],
          }),
        },
        redemption: { consume: () => Effect.void },
      })
      .pipe(
        Effect.provideService(
          ActiveApplicationCompositionService,
          makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
        ),
      );
    const recovery = { entrypointKey: 'integration.symmy.api.symmy-copy-recovery', schemaVersion: '2' };
    const record = { entrypointKey: 'integration.symmy.record-symmy-copies', schemaVersion: '1' };
    const salesTerms = { entrypointKey: 'integration.symmy.api.symmy-variant-sales-terms', schemaVersion: '1' };
    const readsSalesTerms: string[] = [];
    expect(readVerifiedGatewayRouteScope(redeemed)).toMatchObject({
      operations: expect.arrayContaining([recovery, record]),
      routeKey: 'productsBatch',
    });
    for (const routeKey of [
      'adminCustomers',
      'adminProducts',
      'adminRegions',
      'priceLists',
      'customerGroupsBatch',
      'inventoryStockBatch',
      'customerGroupCustomersBatch',
      'customersBatch',
      'priceListPricesBatch',
      'priceListsBatchUpsert',
      'assortmentRulesFixtureBatch',
      'sellerVatDeclarationsFixtureBatch',
      'adminCustomerExport',
    ] as const) {
      const other = yield* Effect.gen(function* otherRoute() {
        const proof = yield* acquireSymmyRouteScopeProof({
          ...request,
          compositionRevision: snapshot.composition.revision,
          routeRequest: { routeKey },
        });
        return yield* issueSymmyRouteScopeAssertion(proof, receiver);
      }).pipe(Effect.result, Effect.provideContext(current.context));
      if (Result.isSuccess(other)) {
        for (const operation of [recovery, record]) {
          expect(decodeJwt(other.success.token)['routeScope']).not.toMatchObject({
            operations: expect.arrayContaining([operation]),
          });
        }
        const { operations } = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)(
          decodeJwt(other.success.token)['routeScope'],
        );
        if (operations.some(({ entrypointKey }) => entrypointKey === salesTerms.entrypointKey)) {
          readsSalesTerms.push(routeKey);
          expect(operations).toContainEqual(salesTerms);
        }
      } else {
        expect(other.failure.code).toBe('forbidden');
      }
    }
    // The copy into the shop reads the ERP's sales terms under this route: refused, no product or stock is ever settled.
    expect(readsSalesTerms).toEqual(['adminProducts']);
    const replayIdempotencyDigest = 'c'.repeat(64);
    const retained = yield* fixture({
      catalog: { ...catalog, composition: snapshot.composition },
      replayIdempotencyDigest,
    });
    const cases = [
      {
        operations: [{ entrypointKey: 'integration.symmy.admit-symmy-job', schemaVersion: '1' }],
        routeKey: 'productsBatch',
      },
      {
        operations: [
          { entrypointKey: 'integration.symmy.admit-symmy-sync', schemaVersion: '1' },
          { entrypointKey: 'integration.symmy.api.symmy-sync-admission', schemaVersion: '1' },
        ],
        routeKey: 'inventoryStockBatch',
      },
      {
        operations: [{ entrypointKey: 'integration.symmy.admit-symmy-job', schemaVersion: '1' }],
        routeKey: 'customersBatch',
      },
    ] as const;
    for (const { operations, routeKey } of cases) {
      const replay = yield* Effect.gen(function* issueRetainedAdmissionLookup() {
        const proof = yield* acquireSymmyRouteScopeProof({
          ...request,
          compositionRevision: snapshot.composition.revision,
          routeRequest: { replayIdempotencyKey: 'retained-receipt-key', routeKey },
        });
        return yield* issueSymmyRouteScopeAssertion(proof, { audience: 'symmy-integration', legalEntityId, principal });
      }).pipe(Effect.provideContext(retained.context));
      const retainedToken = yield* Effect.promise(() =>
        jwtVerify(replay.token, retained.publicKey, {
          algorithms: ['EdDSA'],
          audience: 'symmy-integration',
          currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
          issuer: 'https://shell.test',
        }),
      );
      expect(retainedToken.payload['routeScope']).toMatchObject({ operations, replayIdempotencyDigest, routeKey });
    }
  }),
);

it.effect('signs on the customer groups admission route only its enrolled Commerce definition read', () =>
  Effect.gen(function* admissionDefinitionRead() {
    const moduleId = 'commerce.customer-context';
    const definitionRead = 'commerce.customer-context.api.customer-group-definition-source';
    const otherRead = 'commerce.customer-context.api.customer-profile-source-page';
    const groupCreate = 'commerce.customer-context.create-customer-group';
    const commerce = makeModuleContractFixture({ appId: 'commerce-customer-context', moduleId });
    // The catalog publishes the group create as a write and the definition read with the access under test.
    const publish = (definitionAccess: 'historical_read' | 'read', extraReads: readonly string[] = []) =>
      Effect.gen(function* publishedCommerce() {
        const snapshot = yield* makeCompositionSnapshot([
          {
            ...commerce,
            manifest: {
              ...commerce.manifest,
              publicSurface: {
                ...commerce.manifest.publicSurface,
                actions: [
                  {
                    accessWorkload: {
                      reason: 'Exact source group write',
                      workloads: ['commerce.customer-context.source-write'],
                    },
                    actionKey: groupCreate,
                    auditProfile: 'standard',
                    entrypoint: defineTenantModuleEntrypoint({
                      access: 'write',
                      authorization: { kind: 'protected' },
                      entrypointKey: groupCreate,
                      moduleKey: moduleId,
                      role: 'action',
                    }),
                    idempotency: 'required',
                    legalEntityScope: 'required',
                    owningModuleId: moduleId,
                    schemaVersion: '1',
                  },
                ],
                api: [
                  {
                    key: 'commerce.customer-context.api.reads',
                    operationKeys: [definitionRead, otherRead, ...extraReads].map((_, index) => `read${index}.execute`),
                  },
                ],
                operationContracts: [
                  { access: definitionAccess, entrypointKey: definitionRead },
                  { access: 'read' as const, entrypointKey: otherRead },
                  ...extraReads.map((entrypointKey) => ({ access: 'read' as const, entrypointKey })),
                ].map(({ access, entrypointKey }, index) => ({
                  apiKey: 'commerce.customer-context.api.reads',
                  entrypoint: defineTenantModuleEntrypoint({
                    access,
                    authorization: { kind: 'protected' },
                    entrypointKey,
                    moduleKey: moduleId,
                    role: 'api',
                  }),
                  operationKey: `read${index}.execute`,
                  schemaVersion: '1',
                })),
              },
            },
          },
        ]);
        const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition);
        return { ...catalog, composition: snapshot.composition };
      });
    const enrolled = (entrypointKeys: readonly string[]) =>
      entrypointKeys.map((entrypointKey) => ({ entrypointKey, moduleId, schemaVersion: '1' }));
    const issue = (input: {
      readonly catalog: ShellInstalledCatalog;
      readonly company?: string;
      readonly companyless?: boolean;
      readonly entrypointKeys: readonly string[];
      readonly routeKey: 'customerGroupCustomersBatch' | 'customerGroupsBatch' | 'customersBatch';
    }) =>
      Effect.gen(function* issueCommerceRead() {
        const current = yield* fixture({
          allowedOwnerOperations: enrolled(input.entrypointKeys),
          catalog: input.catalog,
          companyless: input.companyless === true,
        });
        const assertion = yield* Effect.gen(function* admissionRoute() {
          const proof = yield* acquireSymmyRouteScopeProof({
            ...request,
            compositionRevision: input.catalog.composition.revision,
            routeRequest:
              input.routeKey === 'customerGroupCustomersBatch'
                ? { code: 'erp-group-42', routeKey: input.routeKey }
                : { routeKey: input.routeKey },
          });
          const target = { audience: 'commerce-customer-context', principal };
          return yield* issueSymmyRouteScopeAssertion(
            proof,
            input.companyless === true ? target : { ...target, legalEntityId: input.company ?? legalEntityId },
          );
        }).pipe(Effect.provideContext(current.context));
        return yield* Effect.promise(() =>
          jwtVerify(assertion.token, current.publicKey, {
            algorithms: ['EdDSA'],
            audience: 'commerce-customer-context',
            currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
            issuer: 'https://shell.test',
          }),
        );
      });
    const catalog = yield* publish('read');
    const groupRoute = [groupCreate, 'commerce.customer-context.update-customer-group', definitionRead, otherRead];
    // Two enrollment items name the definition read; the assertion names it once.
    const signed = yield* issue({
      catalog,
      entrypointKeys: [...groupRoute, definitionRead],
      routeKey: 'customerGroupsBatch',
    });
    expect(signed.payload['routeScope']).toMatchObject({
      legalEntityId,
      operations: [{ entrypointKey: definitionRead, schemaVersion: '1' }],
      principalId: nativePrincipalId,
      routeKey: 'customerGroupsBatch',
      tenantId: principal.tenantId,
    });
    // Another admission route; the group route without the definition read, though it enrolls a published write;
    // another company on the group route; a group route enrolled for no company, whose assertion would carry no route
    // scope; and a definition read published only for historical reads.
    for (const refusedInput of [
      { catalog, entrypointKeys: groupRoute, routeKey: 'customersBatch' },
      {
        catalog,
        entrypointKeys: groupRoute.filter((entrypointKey) => entrypointKey !== definitionRead),
        routeKey: 'customerGroupsBatch',
      },
      {
        catalog,
        company: '90000000-0000-4000-8000-000000000001',
        entrypointKeys: groupRoute,
        routeKey: 'customerGroupsBatch',
      },
      { catalog, companyless: true, entrypointKeys: groupRoute, routeKey: 'customerGroupsBatch' },
      { catalog: yield* publish('historical_read'), entrypointKeys: groupRoute, routeKey: 'customerGroupsBatch' },
    ] as const) {
      const refused = yield* Effect.flip(issue(refusedInput));
      expect(refused).toMatchObject({ code: 'forbidden', reason: 'symmy_route_not_admitted' });
    }
    // An ERP membership route reads each customer's current profile before it admits, and nothing else of Commerce.
    const profileRead = 'commerce.customer-context.api.customer-profile-source';
    const membershipWrite = 'commerce.customer-context.apply-customer-group-membership-source';
    const withProfile = yield* publish('read', [profileRead]);
    const membership = yield* issue({
      catalog: withProfile,
      entrypointKeys: [membershipWrite, definitionRead, profileRead],
      routeKey: 'customerGroupCustomersBatch',
    });
    expect(membership.payload['routeScope']).toMatchObject({
      legalEntityId,
      operations: [{ entrypointKey: profileRead, schemaVersion: '1' }],
      routeCode: 'erp-group-42',
      routeKey: 'customerGroupCustomersBatch',
    });
    // A membership route whose callers order their own memberships enrolls no profile read and is signed none.
    const internal = yield* Effect.flip(
      issue({
        catalog: withProfile,
        entrypointKeys: [membershipWrite, definitionRead],
        routeKey: 'customerGroupCustomersBatch',
      }),
    );
    expect(internal).toMatchObject({ code: 'forbidden' });
  }),
);

it.effect(
  'restricts the redeemed tenant-only Inventory assertion to the enrolled position read and version, even from a company route',
  () =>
    Effect.gen(function* inventoryReadProjection() {
      const moduleId = 'commerce.inventory';
      const entrypointKey = 'commerce.inventory.api.source-stock-position-resolution';
      const otherRead = 'commerce.inventory.api.inventory-source-import-receipt';
      const base = makeModuleContractFixture({ appId: 'inventory', buildMarker: 'native-route-build', moduleId });
      const snapshot = yield* makeCompositionSnapshot([
        {
          ...base,
          manifest: {
            ...base.manifest,
            publicSurface: {
              ...base.manifest.publicSurface,
              api: [{ key: 'commerce.inventory.api.reads', operationKeys: ['read0.execute', 'read1.execute'] }],
              operationContracts: [entrypointKey, otherRead].map((key, index) => ({
                apiKey: 'commerce.inventory.api.reads',
                entrypoint: defineTenantModuleEntrypoint({
                  access: 'read',
                  authorization: { kind: 'protected' },
                  entrypointKey: key,
                  moduleKey: moduleId,
                  role: 'api',
                }),
                operationKey: `read${index}.execute`,
                schemaVersion: '1',
              })),
            },
          },
        },
      ]);
      const release = Context.make(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      );
      const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition);
      const installed = { ...catalog, composition: snapshot.composition };
      const ports = inertAccessEnforcementPorts();
      const workload = 'commerce.inventory.source-read';
      const accessWorkload = yield* Schema.decodeUnknownEffect(AccessWorkloadSchema)({
        reason: 'Inventory source reads',
        workloads: [workload],
      });
      const accessDeclaration = yield* Schema.decodeUnknownEffect(AccessDeclarationSchema)({
        key: 'commerce.inventory.source-position.read',
        kind: 'read',
        modes: ['run'],
        placement: { group: 'source', level: 'basic' },
        risk: 'routine',
        selectors: [],
      });
      const gate = makeAccessDecisionService({
        authorityFor: ports.intent.authorityFor,
        check: ports.check,
        decisionLog: ports.decisionLog,
        legalEntities: ports.candidates,
        principalKinds: { readKind: () => Effect.succeedSome('system') },
        workloadBindings: {
          readWorkloadAuthority: () =>
            Effect.succeed({ activeCompanyIds: new Set(), workloadKeys: new Set([workload]) }),
        },
      });
      yield* Effect.forEach(
        [true, false],
        (companyless) =>
          Effect.gen(function* tenantAndCompany() {
            const current = yield* fixture({
              allowedOwnerOperations: [{ entrypointKey, moduleId, schemaVersion: '1' }],
              catalog: installed,
              companyless,
            });
            const assertion = yield* Effect.gen(function* issueRead() {
              const proof = yield* acquireSymmyRouteScopeProof({
                ...request,
                compositionRevision: snapshot.composition.revision,
                routeRequest: { routeKey: 'inventoryStockBatch' },
              });
              const target = { audience: 'inventory', principal };
              const denied = yield* issueSymmyRouteScopeAssertion(proof, { ...target, legalEntityId }).pipe(
                Effect.flip,
              );
              expect(denied).toMatchObject({ code: 'forbidden' });
              return yield* issueSymmyRouteScopeAssertion(proof, target);
            }).pipe(Effect.provideContext(current.context));
            const publicJwk = yield* Effect.promise(() => exportJWK(current.publicKey));
            const redeemed = yield* bindGatewayPrincipalVerifier('inventory', base.deployment)
              .verifyAndRedeem(Redacted.make(`Bearer ${assertion.token}`), {
                environment: {
                  ONTOS_GATEWAY_ISSUER: 'https://shell.test',
                  ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
                    keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'route-test', use: 'sig' }],
                  }),
                },
                redemption: { consume: () => Effect.void },
              })
              .pipe(Effect.provideContext(release));
            const scope = preserveSystemPrincipalContextTrust(redeemed, {
              ...redeemed,
              correlationId: request.requestCorrelation,
            });
            expect(scope.legalEntityId).toBeUndefined();
            const decide = (key: string, schemaVersion: string) =>
              gate.decide({
                carrier: {
                  accessDeclaration,
                  accessWorkload,
                  entrypoint: { entrypointKey: key },
                  schemaVersion,
                },
                legalEntityScope: 'forbidden',
                now: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
                scope,
              });
            expect((yield* decide(entrypointKey, '1')).outcome).toBe('ALLOWED');
            expect((yield* decide(otherRead, '1')).outcome).toBe('DENIED');
            expect((yield* decide(entrypointKey, '2')).outcome).toBe('DENIED');
            expect(readVerifiedGatewayRouteScope(redeemed)?.operations).toEqual([
              { entrypointKey, schemaVersion: '1' },
            ]);
          }),
        { concurrency: 1 },
      );
      yield* Effect.forEach(
        ['customersBatch', 'inventoryStockBatch'] as const,
        (routeKey) =>
          Effect.gen(function* deniedRead() {
            const current = yield* fixture({
              allowedOwnerOperations: [
                {
                  entrypointKey: 'commerce.inventory.api.inventory-source-import-receipt',
                  moduleId,
                  schemaVersion: '1',
                },
              ],
              catalog: installed,
              companyless: true,
            });
            const failure = yield* Effect.gen(function* readWithoutEnrollment() {
              const proof = yield* acquireSymmyRouteScopeProof({
                ...request,
                compositionRevision: snapshot.composition.revision,
                routeRequest: { routeKey },
              });
              return yield* projectSymmyRouteScopePrincipal(proof, { audience: 'inventory', principal });
            }).pipe(Effect.provideContext(current.context), Effect.flip);
            expect(failure).toMatchObject({ code: 'forbidden' });
          }),
        { concurrency: 1 },
      );
    }),
);
