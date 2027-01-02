import {
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  VerifyExternalAuthenticationResultSchema,
} from '@app/commerce-customer-context/portal-auth/contracts';
import {
  COMMERCE_PORTAL_AUTH_VERIFY_OPERATION,
  COMMERCE_PORTAL_AUTH_VERIFY_PATH,
  CommercePortalAuthVerificationRequestSchema,
} from '@app/commerce-customer-context/portal-auth/verification';
import {
  LegalEntityContext,
  makeActiveApplicationCompositionLayer,
  defineTenantModuleEntrypoint,
  OperationContextUnavailable,
  PrincipalBindingInactiveError,
  PrincipalBindingMissingError,
  PrincipalInactiveError,
  PrincipalResolver,
  PrincipalResolverUnavailableError,
  TenantModuleStateReadUnavailableError,
  TenantModuleStateRecordSchema,
  TenantModuleStateService,
} from '@app/core-runtime';
import type { PrincipalResolverService, ResolvedPrincipalIdentity } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { ProviderSubjectIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { OperationalScopeResolver, makeOperationalScopeResolver } from '@app/core-runtime/operations/context';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import { GatewayDelegatedContextRequestSchema } from '@app/shared-contracts';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, Cause, DateTime, Effect, Exit, Layer, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { SignJWT, decodeJwt, exportJWK, generateKeyPair, jwtVerify } from 'jose';

import { commercePortalExternalIdentityDeployment } from '../../../../scripts/demo/commerce-portal-deployment.mts';
import { AuthDatabase } from '../../api/auth/db/client.ts';
import { authDatabaseSchema, authRelations } from '../../api/auth/db/schema.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import {
  ExternalIdentityHttpConfigurationSchema,
  ExternalIdentityHttpConfigurationService,
} from '../../api/auth/external-identity/configuration.ts';
import { externalIdentityWorkloadAuthorizationLive } from '../../api/auth/external-identity/workload-authorization.ts';
import { SessionRefusalObserver } from '../../api/auth/gateway-session-diagnostic.ts';
import { GatewayDelegationError } from '../../api/auth/gateway-delegation-errors.ts';
import { GatewayDelegationExchangeLedger } from '../../api/auth/gateway-delegation-exchanges.service.ts';
import { issueDelegatedGatewayContextAssertion } from '../../api/auth/gateway-delegation-issuer.ts';
import { makeGatewayDelegationVerificationLayer } from '../../api/auth/gateway-delegation-verification.ts';
import { GatewayNativeEvidenceLive } from '../../api/auth/gateway-native-evidence.service.ts';
import { GatewayNativeRoutePolicy } from '../../api/auth/gateway-native-route-policy.ts';
import { symmyOwnerReleaseFetchLive } from '../../api/symmy/owner-release-transport.ts';
import { symmyNativeRoutePolicy } from '../../api/symmy/native-evidence-policy.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import { ShellCryptoLive, makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { GatewayOriginatorEvidence } from '../../api/auth/gateway-originator-evidence.ts';
import {
  StorefrontClientAdmission,
  StorefrontClientUnavailable,
  storefrontClientAdmissionOf,
} from '../../api/auth/storefront-client/admission.ts';
import type { StorefrontClientPorts } from '../../api/auth/storefront-client/admission.ts';
import {
  ShellInstalledModuleCatalog,
  makeInstalledModuleCatalogLoader,
} from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { controlledAuthConnection, controlledPgClient, delegationUnitNow } from '../support/gateway-delegation-test.ts';
import { capturingScopeGrantRegistrar, scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';
import { enrolledModuleCredentials } from '../support/module-credential-enrolment.ts';

/*
 * Delegation for a signed-in shop customer. The issuer, the workload grant check, the provider verification client, the
 * storefront admission and the operational scope resolver are the production ones; only their Current authorities are
 * controlled.
 */

const issuer = 'https://delegation-unit.example.test';
const tenantId = '50000000-0000-4000-8000-000000000001';
const otherTenantId = '50000000-0000-4000-8000-000000000002';
const company = '30000000-0000-4000-8000-000000000001';
const otherCompany = '30000000-0000-4000-8000-000000000002';
const customerPrincipalId = '40000000-0000-4000-8000-000000000001';
const otherCustomerPrincipalId = '40000000-0000-4000-8000-000000000002';
const customerBindingId = '10000000-0000-4000-8000-000000000001';
const storefrontPrincipalId = '60000000-0000-4000-8000-000000000001';
const storefrontBindingId = '10000000-0000-4000-8000-000000000002';
const verifierPrincipalId = '60000000-0000-4000-8000-000000000002';
const verifierBindingId = '10000000-0000-4000-8000-000000000003';
const modulePrincipalId = '60000000-0000-4000-8000-000000000003';
const attesterPrincipalId = '60000000-0000-4000-8000-000000000004';
const storefrontAppId = 'shop-cz';
const providerSubjectId = 'commerce-user-1';
const sessionRef = `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:session-1`;
const otherSessionRef = `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:session-2`;
const customerContext = 'commerce-customer-context';
const order = 'commerce-order';
const cart = 'commerce-cart';
const exchangeId = '90000000-0000-4000-8000-000000000001';
/** The external identity provider Customer Context declares in its contract. */
const commerceProvider = {
  admissionDeadlineMs: 5000,
  authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  provider: 'better-auth',
  verification: { operation: COMMERCE_PORTAL_AUTH_VERIFY_OPERATION, path: COMMERCE_PORTAL_AUTH_VERIFY_PATH },
};

const customer = {
  authBindingId: customerBindingId,
  authContextRef: sessionRef,
  authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  legalEntityId: company,
  principalId: customerPrincipalId,
  tenantId,
  trustedStorefrontId: storefrontAppId,
} as const;

const workloadGrant = (
  operation: 'delegation-revalidate' | 'gateway-context',
  workloadPrincipalId: string,
  targetAudience: string,
  grantTenantId: string = tenantId,
) => ({
  operation,
  receivingAudience: customerContext,
  targetAudience,
  targetAuthenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  tenantId: grantTenantId,
  workloadAuthenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  workloadPrincipalId,
});
type Grant =
  | ReturnType<typeof commercePortalExternalIdentityDeployment>['grants'][number]
  | (ReturnType<typeof workloadGrant> & { readonly sourceAudience?: string })
  | (Omit<ReturnType<typeof workloadGrant>, 'operation' | 'targetAudience'> & { readonly operation: 'read' });

/** An operator's opt-in for one pair names its source; the opt-in of a destination alone never admits a relay. */
const sourcedRevalidation = (destination: string, sourceAudience: string): Grant => ({
  ...workloadGrant('delegation-revalidate', verifierPrincipalId, destination),
  sourceAudience,
});
const orderGrant = workloadGrant('gateway-context', storefrontPrincipalId, order);
const recoveryGrant = sourcedRevalidation(cart, order);
const recovery = { audience: cart, caller: order, grants: [orderGrant, recoveryGrant] } as const;
const pricingRevalidation = (destination: string): Grant => sourcedRevalidation(destination, 'pricing');
const storefrontGrant = workloadGrant('gateway-context', storefrontPrincipalId, 'pricing');
/** Privacy's own opt-in for a customer's own Consent (#332): the storefront reaches Privacy, Privacy asks Customer Context. */
const privacyGrants: readonly Grant[] = [
  workloadGrant('gateway-context', storefrontPrincipalId, 'privacy'),
  { ...workloadGrant('delegation-revalidate', verifierPrincipalId, customerContext), sourceAudience: 'privacy' },
];
/** What a customer who first reached Pricing needs: the storefront's grant there and the three destinations. */
const pricingGrants: readonly Grant[] = [
  storefrontGrant,
  pricingRevalidation(customerContext),
  pricingRevalidation('catalog'),
  pricingRevalidation('commerce-market-catalog'),
];
const operatorGrants = pricingGrants;
/** Customer Context's own opt-in names it as the source, as Pricing's does (ADR-0035, 8 December 2026). */
const customerContextRevalidation: Grant = {
  ...workloadGrant('delegation-revalidate', verifierPrincipalId, 'payment-term-catalog'),
  sourceAudience: customerContext,
};
/**
 * What a customer who first reached Customer Context needs for its payment term preference: the storefront's grant
 * there and the operator's opt-in for Payment Term Catalog.
 */
const customerContextGrants: readonly Grant[] = [
  workloadGrant('gateway-context', storefrontPrincipalId, customerContext),
  customerContextRevalidation,
];
/**
 * What an operator who had granted the pairs of an earlier release still holds: every destination, for every source.
 * The reviewed list in code, not the grants, decides which pair is relayed.
 */
const formerGrants: readonly Grant[] = [
  workloadGrant('gateway-context', storefrontPrincipalId, 'privacy'),
  workloadGrant('gateway-context', storefrontPrincipalId, customerContext),
  workloadGrant('delegation-revalidate', verifierPrincipalId, customerContext),
  workloadGrant('delegation-revalidate', verifierPrincipalId, 'party-registry'),
  workloadGrant('delegation-revalidate', verifierPrincipalId, 'payment-term-catalog'),
];

/**
 * What a Counterparty Access Administrator who first reached Customer Context needs to invite a person: the storefront's
 * grant there and the operator's opt-in for Party Registry, which names Customer Context as its source.
 */
const invitationGrants: readonly Grant[] = [
  workloadGrant('gateway-context', storefrontPrincipalId, customerContext),
  sourcedRevalidation('party-registry', customerContext),
];

const alsoGranting = (destination: string) => [
  ...operatorGrants,
  workloadGrant('delegation-revalidate', verifierPrincipalId, destination),
];

interface CustomerCase {
  readonly audience?: string;
  readonly authorityAbsent?: boolean;
  readonly caller?:
    | typeof order
    | 'assortment'
    | 'availability'
    | 'catalog'
    | 'commerce-customer-context'
    | 'pricing'
    | 'privacy';
  /** What the Commerce owner answers about the session. */
  readonly commerce?: 'mismatch' | 'rejected' | 'transport' | 'unavailable';
  readonly customerBinding?: 'revoked' | 'unavailable';
  readonly grants?: readonly Grant[];
  readonly legalEntityScope?: 'subject' | 'tenant';
  readonly moduleState?: 'suspended' | 'unavailable';
  readonly originator?: boolean;
  /** Principal claims to replace; `null` removes the claim. */
  readonly principal?: Readonly<Record<string, string | null>>;
  /** The audience the deployment's grants are addressed to; every one of them must name it. */
  readonly providerEndpointAudience?: string;
  readonly recoveryDeclared?: boolean;
  readonly recoveryVersion?: string;
  /** The assertion presented as registered-workload evidence instead of a live request. */
  readonly registeredAssertion?: boolean;
  /** The admitted release moved on since the assertion was issued. */
  readonly releaseMoved?: boolean;
  readonly scope?: 'binding-revoked' | 'company-denied' | 'unavailable';
  readonly sourceAct?: boolean;
  readonly storefront?: {
    readonly bindings?: readonly (typeof storefrontBinding)[] | 'unreadable';
    readonly companyInactive?: boolean;
    readonly edgeUnreadable?: boolean;
    readonly principal?: 'inactive';
    readonly unavailable?: boolean;
    readonly workloadRevoked?: boolean;
  };
  readonly verifier?: {
    readonly disabledKey?: boolean;
    readonly keyUnreadable?: boolean;
    readonly moduleCredential?: boolean;
    readonly noKey?: boolean;
    readonly storefrontClient?: boolean;
    readonly unavailable?: boolean;
  };
}

const storefrontBinding = {
  principalId: storefrontPrincipalId,
  sellingLegalEntityIds: [company],
  storefrontAppId,
  storefrontApplicationId: '80000000-0000-4000-8000-000000000001',
  tenantId,
};

const identity = (principalId: string, authBindingId: string): ResolvedPrincipalIdentity => ({
  authBindingId,
  displayName: 'Controlled service',
  principalId,
  principalKind: 'service',
  tenantId,
});

const principalResolver = (input: CustomerCase, subjectReads: string[]): PrincipalResolverService =>
  makePrincipalResolverDouble({
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    resolveBetterAuthApiKey: (keyId) => {
      const moduleKeys = [
        'assortment-module-key',
        'availability-module-key',
        'privacy-module-key',
        'commerce-customer-context-module-key',
        'catalog-module-key',
        'commerce-order-module-key',
        'pricing-module-key',
      ];
      if (moduleKeys.includes(keyId)) {
        return Effect.succeed(identity(modulePrincipalId, '10000000-0000-4000-8000-000000000009'));
      }
      if (input.verifier?.keyUnreadable === true) {
        return Effect.fail(new PrincipalResolverUnavailableError({ reason: 'Controlled resolver outage' }));
      }
      if (keyId === 'storefront-key') {
        return Effect.succeed(identity(storefrontPrincipalId, storefrontBindingId));
      }
      return keyId === 'revalidation-key'
        ? Effect.succeed(identity(verifierPrincipalId, verifierBindingId))
        : Effect.fail(new PrincipalBindingMissingError());
    },
    resolveExternalUserBindingSubject: (binding) => {
      subjectReads.push(binding.authBindingId);
      if (input.customerBinding === 'unavailable') {
        return Effect.fail(new PrincipalResolverUnavailableError({ reason: 'Controlled resolver outage' }));
      }
      if (input.customerBinding === 'revoked') {
        return Effect.fail(new PrincipalBindingInactiveError());
      }
      return binding.authBindingId === customerBindingId &&
        binding.principalId === customerPrincipalId &&
        binding.tenantId === tenantId &&
        binding.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID
        ? Effect.succeed(providerSubjectId)
        : Effect.fail(new PrincipalBindingMissingError());
    },
    resolveServicePrincipalApiKeys: ({ principalId }) => {
      if (principalId === storefrontPrincipalId) {
        return input.storefront?.principal === 'inactive'
          ? Effect.fail(new PrincipalInactiveError())
          : Effect.succeed([{ authBindingId: storefrontBindingId, providerKeyId: 'storefront-key' }]);
      }
      if (input.verifier?.unavailable === true) {
        return Effect.fail(new PrincipalResolverUnavailableError({ reason: 'Controlled resolver outage' }));
      }
      return principalId === verifierPrincipalId && input.verifier?.noKey !== true
        ? Effect.succeed([{ authBindingId: verifierBindingId, providerKeyId: 'revalidation-key' }])
        : Effect.fail(new PrincipalBindingMissingError());
    },
  });

/** What Storefront Registry answers the client Principal about its own binding. */
const registryBinding =
  (input: CustomerCase): StorefrontClientPorts['binding'] =>
  ({ principalId, tenantId: askedTenantId }) => {
    const bindings = input.storefront?.bindings ?? [storefrontBinding];
    return bindings === 'unreadable'
      ? Effect.fail(new StorefrontClientUnavailable({}))
      : Effect.succeed(
          Option.fromNullishOr(
            bindings.find((bound) => bound.principalId === principalId && bound.tenantId === askedTenantId),
          ),
        );
  };

const storefrontAdmission = (input: CustomerCase) =>
  storefrontClientAdmissionOf({
    binding: registryBinding(input),
    companyActive: () => Effect.succeed(input.storefront?.companyInactive !== true),
    credential: () => Effect.die('Delegation never rechecks a storefront secret it was not given'),
    edgeModuleReadable: () => Effect.succeed(input.storefront?.edgeUnreadable !== true),
    workload: ({ principalId }) => {
      if (input.storefront?.unavailable === true) {
        return Effect.fail(new StorefrontClientUnavailable({}));
      }
      const held = principalId === verifierPrincipalId && input.verifier?.storefrontClient === true;
      return Effect.succeed({ active: held, held });
    },
    workloadActive: ({ principalId }) =>
      input.storefront?.unavailable === true
        ? Effect.fail(new StorefrontClientUnavailable({}))
        : Effect.succeed(principalId === storefrontPrincipalId && input.storefront?.workloadRevoked !== true),
  });

/** What the Commerce owner answers: it knows one live session of one subject in one Tenant. */
const ownerAnswer = (input: CustomerCase, body: Schema.Json) => {
  const request = Schema.decodeUnknownSync(CommercePortalAuthVerificationRequestSchema)(body);
  const observedAt = DateTime.makeUnsafe(delegationUnitNow * 1000);
  const live =
    request.tenantId === tenantId &&
    request.sessionRef === sessionRef &&
    request.providerSubjectId === providerSubjectId;
  const answer =
    input.commerce === 'unavailable' || input.commerce === 'rejected' || !live
      ? {
          nonce: request.nonce,
          observedAt,
          outcome: input.commerce === 'unavailable' ? ('UNAVAILABLE' as const) : ('REJECTED' as const),
        }
      : {
          authenticatedAt: observedAt,
          authenticationNamespaceId: request.authenticationNamespaceId,
          authenticationOperation: request.authenticationOperation,
          emailVerified: true,
          nonce: request.nonce,
          observedAt,
          outcome: 'ALLOWED' as const,
          providerSubjectId:
            input.commerce === 'mismatch' ? ProviderSubjectIdSchema.make('commerce-user-2') : request.providerSubjectId,
          sessionRef: request.sessionRef,
          subjectType: request.subjectType,
          tenantId: request.tenantId,
        };
  return Schema.encodeSync(VerifyExternalAuthenticationResultSchema)(answer);
};

const scopeResolver = (input: CustomerCase) =>
  makeOperationalScopeResolver(
    {
      load: (principal) =>
        input.scope === 'unavailable'
          ? Effect.fail(
              new OperationContextUnavailable({
                code: 'operation_context_unavailable',
                reason: 'Controlled unavailable Current context',
              }),
            )
          : Effect.succeed({
              bindingAuthenticationNamespaceId: principal.authenticationNamespaceId ?? null,
              bindingPrincipalId: principal.principalId,
              bindingRevision: 1,
              bindingRevokedAt: null,
              bindingStatus: input.scope === 'binding-revoked' ? 'revoked' : 'active',
              bindingSubjectType: principal.authMethod === 'api_key' ? 'api_key' : 'user',
              bindingTenantId: principal.tenantId,
              legalEntityStatus: 'active',
              legalEntityTenantId: principal.tenantId,
              principalStatus: 'active',
              principalTenantId: principal.tenantId,
              tenantStatus: 'active',
            }),
    },
    {
      decide: () => Effect.die('A customer is never decided as a support administrator'),
      selectableLegalEntities: () =>
        Effect.succeed(input.scope === 'company-denied' ? [] : [Schema.decodeSync(LegalEntityIdSchema)(company)]),
    },
  );

const modules = [
  [order, 'commerce.order'],
  [cart, 'commerce.cart'],
  ['privacy', 'privacy.core'],
  [customerContext, 'commerce.customer-context'],
  ['party-registry', 'party.registry'],
  ['payment-term-catalog', 'payment.term-catalog'],
  ['catalog', 'commerce.catalog'],
  ['commerce-market-catalog', 'commerce.market-catalog'],
  ['pricing', 'commerce.pricing'],
  ['promotion', 'commerce.promotion'],
  ['assortment', 'commerce.assortment'],
  ['availability', 'commerce.availability'],
] as const;

const presentClaims = (claims: Readonly<Record<string, string | null>>) =>
  Object.fromEntries(
    Object.entries(claims).flatMap(([name, value]) => (value === null ? [] : [[name, value] as const])),
  );

/** The subject of a case: the live assertion, or the recorded invocation of asynchronous work. */
const subjectFor = (token: string, input: CustomerCase) => {
  if (input.originator === true) {
    return { _tag: 'Originator', actionInvocationId: '70000000-0000-4000-8000-000000000001', tenantId };
  }
  return input.registeredAssertion === true
    ? { _tag: 'RegisteredAssertion', declarationKey: 'commerce.pricing.display-price', sourceAssertion: token }
    : { _tag: 'Assertion', sourceAssertion: token };
};

const customerContract = (appId: string, moduleId: string, input: CustomerCase) => {
  const base = makeModuleContractFixture({ appId, moduleId });
  if (appId === customerContext) {
    return {
      ...base,
      manifest: {
        ...base.manifest,
        publicSurface: { ...base.manifest.publicSurface, externalIdentityProviders: [commerceProvider] },
      },
    };
  }
  if (appId !== order && appId !== cart) {
    return base;
  }
  const apiKey = appId === order ? 'commerce.order.api.order-commitment-state' : 'commerce.cart.api.direct-submission';
  const operationKey = appId === order ? 'orderCommitmentState.execute' : 'directSubmission.execute';
  const entrypoint = defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: apiKey,
    moduleKey: moduleId,
    role: 'api',
  });
  const requirements = {
    coreCapabilities: [],
    intrinsic: [],
    operations: [
      {
        callers: [{ kind: 'person', legalEntityScope: 'subject' }],
        condition: 'commerce.order.condition.direct-submission-recovery',
        entrypointKey: apiKey,
        evidence: ['commerce.order.evidence.direct-submission'],
        key: 'commerce.order.requirement.direct-submission',
        provider: {
          entrypointKey: 'commerce.cart.api.direct-submission',
          moduleId: 'commerce.cart',
          schemaVersion: '1',
        },
      },
    ],
    schemaVersion: '1',
  };
  return {
    ...base,
    manifest: {
      ...base.manifest,
      ...(appId === order && input.recoveryDeclared !== false && { requirements }),
      publicSurface: {
        ...base.manifest.publicSurface,
        api: [{ key: apiKey, operationKeys: [operationKey] }],
        operationContracts: [
          { apiKey, entrypoint, operationKey, schemaVersion: appId === cart ? (input.recoveryVersion ?? '1') : '1' },
        ],
      },
    },
  };
};

const customerCase = Effect.fn('CustomerDelegationTest.case')(function* customerCase(input: CustomerCase = {}) {
  yield* TestClock.setTime(delegationUnitNow * 1000);
  const snapshot = yield* makeCompositionSnapshot(
    modules.map(([appId, moduleId]) => customerContract(appId, moduleId, input)),
  );
  const { revision } = snapshot.composition;
  const { privateKey, publicKey } = yield* Effect.promise(() =>
    generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
  );
  const privateJwk = yield* Effect.promise(() => exportJWK(privateKey));
  const caller = input.caller ?? 'pricing';
  const principal = presentClaims({ ...customer, ...input.principal });
  const actor = { appId: caller, buildMarker: `${caller}-build`, principalId: modulePrincipalId };
  const sourceClaims = {
    aud: caller,
    compositionRevision: revision,
    exp: delegationUnitNow + 280,
    iat: delegationUnitNow - 20,
    iss: issuer,
    jti: '80000000-0000-4000-8000-000000000001',
    principal,
    sub: principal['principalId'] ?? '',
    targetBuildMarker: `${caller}-build`,
    ver: input.sourceAct === true ? 3 : 2,
  };
  const token = yield* Effect.promise(() =>
    new SignJWT(input.sourceAct === true ? { ...sourceClaims, act: actor } : sourceClaims)
      .setProtectedHeader({ alg: 'EdDSA', kid: 'delegation-unit', typ: 'JWT' })
      .sign(privateKey),
  );
  const payload = yield* Schema.decodeUnknownEffect(GatewayDelegatedContextRequestSchema)({
    audience: input.audience ?? customerContext,
    compositionRevision: revision,
    exchangeId,
    legalEntityScope: input.legalEntityScope ?? 'subject',
    subject: subjectFor(token, input),
  });

  // The one Auth row a customer delegation reads is the revalidation key; Shell holds no session of the customer.
  const staffPath = principal['authenticationNamespaceId'] !== COMMERCE_AUTHENTICATION_NAMESPACE_ID;
  // The storefront client's own key is read as the staff key it is (E29 D2); a customer session reads the revalidation key.
  const storefrontClientKey = staffPath && principal['authMethod'] === 'api_key';
  const controlled = controlledAuthConnection(
    storefrontClientKey || (!staffPath && principal['authMethod'] === 'session')
      ? [[[input.verifier?.disabledKey !== true, null]]]
      : [[]],
  );
  const sql = yield* SqlClient.make({
    acquirer: Effect.succeed(controlled.connection),
    compiler: PgClient.makeCompiler(),
    driver: 'controlled-delegation-unit',
    spanAttributes: [],
  }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));
  const executor = yield* makeWithDefaults({ relations: authRelations }).pipe(
    Effect.provideService(PgClient.PgClient, controlledPgClient(sql)),
  );
  const adapter = yield* makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema);
  const coreDatabase = Layer.effect(
    CoreDatabase,
    testCoreDatabase.pipe(Effect.map((coreExecutor) => ({ executor: coreExecutor }))),
  ).pipe(
    Layer.provide(
      scriptedPgClientLayer(Effect.succeed(testSqlConnection(() => Effect.die('Unexpected Core query')))).pipe(
        Layer.provide(Reactivity.layer),
      ),
    ),
  );

  const configuration = yield* parseGatewayIssuerConfig({
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_PRIVATE_JWK: JSON.stringify({ ...privateJwk, alg: 'EdDSA', kid: 'delegation-unit', use: 'sig' }),
  });
  let signed = 0;
  const registrar = capturingScopeGrantRegistrar();
  const signer = makeGatewayIssuerLayer({
    currentTimeSeconds: Effect.succeed(delegationUnitNow),
    generateJti: Effect.sync(() => {
      signed += 1;
      return `a0000000-0000-4000-8000-${String(signed).padStart(12, '0')}`;
    }),
    loadAdmission: Effect.succeed({
      audiences: new Map(
        [...modules.map(([appId]) => appId), 'shell-super-app'].map((appId) => [appId, `${appId}-build`] as const),
      ),
      revision,
    }),
    loadConfig: Effect.succeed(configuration),
  }).pipe(Layer.provide(scopeGrantRegistrarLayer(registrar.registrar)));
  const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));

  // Each module credential attested by its host for the installed build and release.
  const enrolment = enrolledModuleCredentials([
    ...(
      [
        ['assortment-module-key', 'assortment'],
        ['availability-module-key', 'availability'],
        ['privacy-module-key', 'privacy'],
        ['commerce-customer-context-module-key', customerContext],
        ['catalog-module-key', 'catalog'],
        ['commerce-order-module-key', order],
        ['pricing-module-key', 'pricing'],
      ] as const
    ).map(([providerKeyId, appId]) => ({
      appId,
      providerKeyId,
      release: { buildMarker: `${appId}-build`, compositionRevision: revision },
    })),
    // An enrolled module credential is one whether or not its host attested it.
    ...(input.verifier?.moduleCredential === true ? [{ appId: 'catalog', providerKeyId: 'revalidation-key' }] : []),
  ]);

  const commerceCalls: { readonly authorization: string; readonly body: Schema.Json }[] = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    const outbound = new Request(url, init);
    const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await outbound.text());
    commerceCalls.push({ authorization: outbound.headers.get('authorization') ?? '', body });
    return input.commerce === 'transport'
      ? new Response('unavailable', { status: 502 })
      : Response.json(ownerAnswer(input, body));
  };
  const grants = input.grants ?? operatorGrants;
  const providerEndpointAudience = input.providerEndpointAudience ?? customerContext;
  const rawDeployment = {
    attesterPrincipalId,
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    grants,
    providerEndpointAudience,
  };
  const withoutAuthority = Layer.succeed(
    ExternalIdentityHttpConfigurationService,
    yield* Schema.decodeUnknownEffect(ExternalIdentityHttpConfigurationSchema)({
      grants,
      providerEndpointAudience,
    }),
  );
  const moduleStates = modules.map(([, moduleId]) =>
    Schema.decodeUnknownSync(TenantModuleStateRecordSchema)({
      moduleKey: moduleId,
      state: input.moduleState === 'suspended' ? 'suspended' : 'active',
    }),
  );
  const subjectReads: string[] = [];
  let ledgerClaims = 0;
  const cryptoServices = yield* Layer.build(ShellCryptoLive);
  const resolver = yield* scopeResolver(input).pipe(Effect.provideContext(cryptoServices));

  const catalogServices = Context.make(ShellInstalledModuleCatalog, {
    load: Effect.succeed(
      input.releaseMoved === true
        ? { ...installed, composition: { ...installed.composition, revision: 'f'.repeat(64) } }
        : installed,
    ),
  });
  const result = yield* Effect.exit(
    Effect.gen(function* issueDelegation() {
      const delegationServices = yield* Layer.build(
        Layer.mergeAll(
          symmyOwnerReleaseFetchLive.pipe(
            Layer.provide(makeActiveApplicationCompositionLayer(Effect.succeed(snapshot))),
          ),
          input.authorityAbsent === true
            ? withoutAuthority
            : makeExternalIdentityProviderDeployment(rawDeployment).externalIdentityDeploymentLayer,
          externalIdentityWorkloadAuthorizationLive.pipe(Layer.provideMerge(enrolment)),
          signer,
          coreDatabase,
          Layer.mock(AccessDecisionGate, { decide: () => Effect.die('Unexpected access decision') }),
          makeGatewayDelegationVerificationLayer(Effect.succeed(configuration)),
          Layer.mock(LegalEntityContext, {
            validateSelection: () => Effect.die('Customer delegation never requests route company authority'),
          }),
          GatewayNativeEvidenceLive.pipe(Layer.provide(coreDatabase)),
          Layer.mock(TenantModuleStateService, {
            getTenantModuleStates: () =>
              input.moduleState === 'unavailable'
                ? Effect.fail(
                    new TenantModuleStateReadUnavailableError({
                      code: 'tenant_module_state_read_unavailable',
                      reason: 'Controlled unavailable module state',
                    }),
                  )
                : Effect.succeed(moduleStates),
          }),
        ),
      ).pipe(Effect.provideContext(catalogServices));
      return yield* issueDelegatedGatewayContextAssertion({
        payload,
        requestCorrelation: 'unit-correlation',
        verifiedProviderKeyId: `${caller}-module-key`,
      })
        .pipe(
          Effect.provideContext(delegationServices),
          Effect.provideService(GatewayNativeRoutePolicy, symmyNativeRoutePolicy),
          Effect.provideContext(catalogServices),
          Effect.provideService(AuthDatabase, { adapter, executor }),
          Effect.provideService(PrincipalResolver, principalResolver(input, subjectReads)),
          Effect.provideService(StorefrontClientAdmission, storefrontAdmission(input)),
          Effect.provideService(GatewayOriginatorEvidence, {
            load: () => Effect.succeed({ principal: Schema.decodeUnknownSync(Schema.Any)(principal), workload: false }),
            loadPrivacyDispatchHuman: () => Effect.die('Unexpected Privacy dispatch evidence'),
            messageCompanyRecorded: () => Effect.die('Unexpected message company evidence'),
          }),
          Effect.provideService(OperationalScopeResolver, resolver),
        )
        .pipe(
          Effect.provideService(GatewayDelegationExchangeLedger, {
            reserve: () =>
              Effect.sync(() => {
                ledgerClaims += 1;
              }),
          }),
          Effect.provideContext(cryptoServices),
        );
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch)),
  );
  return {
    authQueries: controlled.queries,
    commerceCalls,
    ledgerClaims,
    publicKey,
    result,
    subjectReads,
  };
});

type Outcome = Effect.Success<ReturnType<typeof customerCase>>;

const failureCode = (outcome: Outcome) => {
  if (Exit.isSuccess(outcome.result)) {
    return 'issued';
  }
  const failure = Cause.squash(outcome.result.cause);
  return Schema.is(GatewayDelegationError)(failure) ? failure.code : Cause.pretty(outcome.result.cause);
};

/** Every refusal named, so one failing row is readable; none may consume an exchange or return a context. */
const expectRefusals = Effect.fn(function* expectRefusals(
  cases: Readonly<Record<string, CustomerCase>>,
  code: GatewayDelegationError['code'],
  options: { readonly commerceAsked: boolean },
) {
  for (const [name, input] of Object.entries(cases)) {
    const outcome = yield* customerCase(input);
    expect({ code: failureCode(outcome), name }).toStrictEqual({ code, name });
    expect({ claims: outcome.ledgerClaims, name }).toStrictEqual({ claims: 0, name });
    expect({ asked: outcome.commerceCalls.length > 0, name }).toStrictEqual({ asked: options.commerceAsked, name });
  }
});

it.effect('distinguishes an unreadable customer binding from a verifier outage without exposing identity', () =>
  Effect.gen(function* diagnoseSession() {
    const stages: string[] = [];
    const observe = (input: CustomerCase) =>
      customerCase(input).pipe(
        Effect.provideService(SessionRefusalObserver, (diagnostic) =>
          Effect.sync(() => {
            stages.push(diagnostic);
          }),
        ),
      );
    expect(failureCode(yield* observe({ customerBinding: 'unavailable' }))).toBe('unavailable');
    expect(failureCode(yield* observe({ verifier: { keyUnreadable: true } }))).toBe('unavailable');
    expect(failureCode(yield* observe({ commerce: 'transport' }))).toBe('unavailable');
    expect(stages).toStrictEqual(['customer_binding', 'verifier', 'verification_transport', 'provider']);
  }),
);

it.effect('relays a signed-in shop customer once, over each allowlisted owner pair, unchanged', () =>
  Effect.gen(function* relaysCustomer() {
    const pairs = [
      recovery,
      { audience: 'payment-term-catalog', caller: customerContext, grants: customerContextGrants },
      { audience: customerContext, caller: 'privacy', grants: privacyGrants },
      { audience: customerContext, caller: 'pricing', grants: pricingGrants },
      { audience: 'catalog', caller: 'pricing', grants: pricingGrants },
      { audience: 'commerce-market-catalog', caller: 'pricing', grants: pricingGrants },
      { audience: 'party-registry', caller: customerContext, grants: invitationGrants },
    ] as const;
    for (const { audience, caller, grants } of pairs) {
      const outcome = yield* customerCase({ audience, caller, grants });
      expect({ audience, caller, code: failureCode(outcome) }).toStrictEqual({ audience, caller, code: 'issued' });
      if (!Exit.isSuccess(outcome.result)) {
        return;
      }
      const { token } = outcome.result.value;
      const verified = yield* Effect.promise(() =>
        jwtVerify(token, outcome.publicKey, {
          audience,
          currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
          issuer,
        }),
      );
      // Same Tenant, Principal, auth binding, session, company and storefront, and the requester's own window.
      expect(verified.payload['ver']).toBe(3);
      expect(verified.payload['principal']).toStrictEqual(customer);
      expect(verified.payload['act']).toStrictEqual({
        appId: caller,
        buildMarker: `${caller}-build`,
        principalId: modulePrincipalId,
      });
      expect(verified.payload.iat).toBe(delegationUnitNow - 20);
      expect(verified.payload.exp).toBe(delegationUnitNow + 280);
      expect(outcome.ledgerClaims).toBe(1);

      // Commerce is asked about the session by reference, for the subject Core records on that binding.
      const [call, ...more] = outcome.commerceCalls;
      expect(more).toStrictEqual([]);
      expect(call?.body).toStrictEqual(
        expect.objectContaining({
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          providerSubjectId,
          sessionRef,
          tenantId,
        }),
      );
      expect(call?.body).not.toHaveProperty('sessionCredential');
      // The Shell asks as the dedicated revalidation Principal, never as the storefront or the calling module.
      const asked = decodeJwt(call?.authorization.replace('Bearer ', '') ?? '');
      expect(asked.aud).toBe(customerContext);
      expect(asked).not.toHaveProperty('act');
      expect(asked['principal']).toStrictEqual({
        authBindingId: verifierBindingId,
        authContextRef: 'better-auth-api-key:revalidation-key',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        principalId: verifierPrincipalId,
        tenantId,
      });
    }
  }),
);

it.effect('refuses the pairs withdrawn from the reviewed list although an operator granted them', () =>
  Effect.gen(function* withdrawnPairs() {
    yield* expectRefusals(
      {
        // Reinstated for a customer's own Consent, but only by an opt-in that names Privacy.
        'Privacy to Customer Context without its own opt-in': {
          audience: customerContext,
          caller: 'privacy',
          grants: formerGrants,
        },
        'Privacy to Party Registry': { audience: 'party-registry', caller: 'privacy', grants: formerGrants },
      },
      'forbidden',
      { commerceAsked: false },
    );
  }),
);

it.effect('requires the exact Order recovery contract and source-specific Cart opt-in before revalidation', () =>
  expectRefusals(
    {
      'ambiguous opt-in': { ...recovery, grants: [orderGrant, recoveryGrant, recoveryGrant] },
      'another destination': {
        ...recovery,
        audience: 'catalog',
        grants: [orderGrant, sourcedRevalidation('catalog', order)],
      },
      'another source': { ...recovery, grants: [orderGrant, pricingRevalidation(cart)] },
      'different Cart version': { ...recovery, recoveryVersion: '2' },
      'missing declaration': { ...recovery, recoveryDeclared: false },
      'missing opt-in': { ...recovery, grants: [orderGrant] },
      'tenant scope': { ...recovery, legalEntityScope: 'tenant' },
    },
    'forbidden',
    { commerceAsked: false },
  ),
);

it.effect('relays Customer Context to Party Registry only, and to no other destination or from no other source', () =>
  Effect.gen(function* invitationPair() {
    // Every destination opted in for Customer Context, and Party Registry for every other source: only the reviewed
    // list refuses these. Payment Term Catalog keeps an opt-in that names no source, which admits no relay whichever
    // pairs the list holds.
    const everyDestination = [
      ...invitationGrants,
      ...['catalog', 'commerce-market-catalog', 'pricing', 'privacy'].map((destination) =>
        sourcedRevalidation(destination, customerContext),
      ),
      workloadGrant('delegation-revalidate', verifierPrincipalId, 'payment-term-catalog'),
      sourcedRevalidation('party-registry', 'catalog'),
      sourcedRevalidation('party-registry', 'privacy'),
    ];
    yield* expectRefusals(
      {
        'an opt-in for Party Registry that names another source': {
          audience: 'party-registry',
          caller: customerContext,
          grants: [invitationGrants[0] ?? storefrontGrant, sourcedRevalidation('party-registry', 'privacy')],
        },
        // An opt-in left over from an earlier release names no source, so it would switch this pair on without a
        // decision of its own.
        'an opt-in for Party Registry that names no source': {
          audience: 'party-registry',
          caller: customerContext,
          grants: formerGrants,
        },
        'Catalog to Party Registry': {
          audience: 'party-registry',
          caller: 'catalog',
          grants: [...everyDestination, workloadGrant('gateway-context', storefrontPrincipalId, 'catalog')],
        },
        'Customer Context to Catalog': { audience: 'catalog', caller: customerContext, grants: everyDestination },
        'Customer Context to Payment Term Catalog': {
          audience: 'payment-term-catalog',
          caller: customerContext,
          grants: everyDestination,
        },
        'Customer Context to Pricing': { audience: 'pricing', caller: customerContext, grants: everyDestination },
        'Customer Context to Privacy': { audience: 'privacy', caller: customerContext, grants: everyDestination },
        'Pricing’s opt-in for Party Registry alone': {
          audience: 'party-registry',
          caller: customerContext,
          grants: [invitationGrants[0] ?? storefrontGrant, pricingRevalidation('party-registry')],
        },
        'Privacy to Party Registry': {
          audience: 'party-registry',
          caller: 'privacy',
          grants: [...everyDestination, workloadGrant('gateway-context', storefrontPrincipalId, 'privacy')],
        },
        'the storefront holds no grant for Customer Context': {
          audience: 'party-registry',
          caller: customerContext,
          grants: invitationGrants.slice(1),
        },
      },
      'forbidden',
      { commerceAsked: false },
    );
    // Asynchronous work of Customer Context never relays a customer, whatever the operator granted.
    yield* expectRefusals(
      {
        'an Originator of Customer Context': {
          audience: 'party-registry',
          caller: customerContext,
          grants: invitationGrants,
          originator: true,
        },
      },
      'forbidden',
      { commerceAsked: false },
    );
  }),
);

it.effect('stays dormant until an operator grants the destination in the customer’s Tenant', () =>
  Effect.gen(function* dormant() {
    yield* expectRefusals(
      {
        'granted for the other destination only': {
          grants: [storefrontGrant, pricingRevalidation('catalog')],
        },
        'granted in another Tenant only': {
          grants: [storefrontGrant, { ...pricingRevalidation(customerContext), tenantId: otherTenantId }],
        },
        'no grant at all': { grants: [storefrontGrant] },
      },
      'forbidden',
      { commerceAsked: false },
    );
    const outcome = yield* customerCase({ grants: [storefrontGrant] });
    expect(outcome.subjectReads).toStrictEqual([]);
  }),
);

/*
 * The grants the STABLE and DEV release writes, not a test's own: signed-in customers could not read their own Consent
 * there, because the deployment named no relay for Privacy.
 */
it.effect('relays Privacy, and no other pair, with the deployment a release writes for AKROS', () =>
  Effect.gen(function* releasedDeployment() {
    const portal = {
      apiKeyName: 'commerce-identity-provider',
      channelPrincipalIds: [storefrontPrincipalId],
      displayName: 'commerce-identity-provider',
      legalEntityId: company,
      principalId: attesterPrincipalId,
      tenantId,
    };
    const { grants, providerEndpointAudience } = commercePortalExternalIdentityDeployment([
      { ...portal, consentRelayPrincipalId: verifierPrincipalId },
    ]);
    const withoutRelay = commercePortalExternalIdentityDeployment([portal]);
    const released = { grants, providerEndpointAudience };
    expect(failureCode(yield* customerCase({ ...released, audience: customerContext, caller: 'privacy' }))).toBe(
      'issued',
    );
    yield* expectRefusals(
      {
        'a tenant whose release names no relay': {
          audience: customerContext,
          caller: 'privacy',
          grants: withoutRelay.grants,
          providerEndpointAudience,
        },
        'Customer Context to Party Registry': {
          ...released,
          audience: 'party-registry',
          caller: customerContext,
        },
        'Pricing to Customer Context': { ...released, audience: customerContext, caller: 'pricing' },
      },
      'forbidden',
      { commerceAsked: false },
    );
  }),
);

/*
 * Privacy relays a customer only to Customer Context, to ask for their own binding before it serves or changes their
 * own Consent (#332, ADR-0035 amendment of 8 December 2026), and only once an operator opts in naming Privacy.
 */
it.effect('relays Privacy to Customer Context only under an opt-in naming Privacy', () =>
  Effect.gen(function* privacyOwnOptIn() {
    expect(
      failureCode(yield* customerCase({ audience: customerContext, caller: 'privacy', grants: privacyGrants })),
    ).toBe('issued');
    yield* expectRefusals(
      {
        'an opt-in naming Pricing': {
          audience: customerContext,
          caller: 'privacy',
          grants: [privacyGrants[0] ?? storefrontGrant, pricingRevalidation(customerContext)],
        },
        'Privacy to Party Registry': {
          audience: 'party-registry',
          caller: 'privacy',
          grants: [
            ...privacyGrants,
            {
              ...workloadGrant('delegation-revalidate', verifierPrincipalId, 'party-registry'),
              sourceAudience: 'privacy',
            },
          ],
        },
      },
      'forbidden',
      { commerceAsked: false },
    );
  }),
);

it.effect('keeps Pricing’s relay off until an opt-in names it, whatever the Tenant granted before', () =>
  Effect.gen(function* pricingOwnOptIn() {
    const storefront = workloadGrant('gateway-context', storefrontPrincipalId, 'pricing');
    // Every destination granted as an operator grants it for the other sources.
    const unnamed = [
      storefront,
      ...[customerContext, 'catalog', 'commerce-market-catalog'].map((destination) =>
        workloadGrant('delegation-revalidate', verifierPrincipalId, destination),
      ),
    ];
    const namedForAnother = [
      storefront,
      { ...workloadGrant('delegation-revalidate', verifierPrincipalId, customerContext), sourceAudience: 'catalog' },
    ];
    yield* expectRefusals(
      {
        'an opt-in naming another source': { audience: customerContext, caller: 'pricing', grants: namedForAnother },
        'opt-ins that name no source': { audience: customerContext, caller: 'pricing', grants: unnamed },
        'the Catalog opt-in names no source': { audience: 'catalog', caller: 'pricing', grants: unnamed },
        'the Market Catalog opt-in names no source': {
          audience: 'commerce-market-catalog',
          caller: 'pricing',
          grants: unnamed,
        },
        // The other way round: switching Pricing on switches nothing else on.
        'Pricing’s opt-in alone admits no relay of Customer Context': {
          audience: 'payment-term-catalog',
          caller: customerContext,
          grants: [customerContextGrants[0] ?? storefront, pricingRevalidation('payment-term-catalog')],
        },
        'Pricing’s opt-in alone admits no relay of Privacy': {
          caller: 'privacy',
          grants: [...formerGrants, pricingRevalidation(customerContext)],
        },
      },
      'forbidden',
      { commerceAsked: false },
    );
    const both = [...pricingGrants, ...unnamed.slice(1)];
    expect(failureCode(yield* customerCase({ audience: customerContext, caller: 'pricing', grants: both }))).toBe(
      'issued',
    );
  }),
);

it.effect('keeps Customer Context’s relay off until an opt-in names it, whatever else the Tenant granted', () =>
  Effect.gen(function* customerContextOwnOptIn() {
    const storefront = workloadGrant('gateway-context', storefrontPrincipalId, customerContext);
    const unnamed = workloadGrant('delegation-revalidate', verifierPrincipalId, 'payment-term-catalog');
    yield* expectRefusals(
      {
        'an opt-in naming Pricing': {
          audience: 'payment-term-catalog',
          caller: customerContext,
          grants: [storefront, pricingRevalidation('payment-term-catalog')],
        },
        'an opt-in that names no source': {
          audience: 'payment-term-catalog',
          caller: customerContext,
          grants: [storefront, unnamed],
        },
        'two opt-ins naming it': {
          audience: 'payment-term-catalog',
          caller: customerContext,
          grants: [...customerContextGrants, customerContextRevalidation],
        },
      },
      'forbidden',
      { commerceAsked: false },
    );
    expect(
      failureCode(
        yield* customerCase({
          audience: 'payment-term-catalog',
          caller: customerContext,
          grants: [...customerContextGrants, unnamed, pricingRevalidation('payment-term-catalog')],
        }),
      ),
    ).toBe('issued');
  }),
);

it.effect('signs verification only as a Principal dedicated to it, never as another workload', () =>
  Effect.gen(function* dedicatedVerifier() {
    yield* expectRefusals(
      {
        'it has no active key binding': { verifier: { noKey: true } },
        'its key is a module deployment credential': { verifier: { moduleCredential: true } },
        'its key is disabled': { verifier: { disabledKey: true } },
        'Pricing reuses the Customer Context binding reader for session revalidation': {
          audience: customerContext,
          caller: 'pricing',
          grants: [
            ...pricingGrants,
            {
              operation: 'read',
              receivingAudience: customerContext,
              targetAuthenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
              tenantId,
              workloadAuthenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
              workloadPrincipalId: verifierPrincipalId,
            },
          ],
        },
        'the granted Principal also holds another external identity operation': {
          grants: [...operatorGrants, workloadGrant('gateway-context', verifierPrincipalId, 'pricing')],
        },
        'the granted Principal ever was a storefront client': { verifier: { storefrontClient: true } },
        'the grant names the storefront client': {
          grants: [
            storefrontGrant,
            { ...pricingRevalidation(customerContext), workloadPrincipalId: storefrontPrincipalId },
          ],
        },
        'two Principals are granted': {
          grants: [
            ...operatorGrants,
            { ...pricingRevalidation(customerContext), workloadPrincipalId: '60000000-0000-4000-8000-000000000009' },
          ],
        },
      },
      'forbidden',
      { commerceAsked: false },
    );
    yield* expectRefusals(
      {
        'its identity is unreadable': { verifier: { unavailable: true } },
        'its key cannot be checked': { verifier: { keyUnreadable: true } },
      },
      'unavailable',
      { commerceAsked: false },
    );
  }),
);

it.effect('relays nothing but a single-hop customer session over an allowlisted pair with its company', () =>
  Effect.gen(function* otherSubjectsAndPairs() {
    const staffRef = 'better-auth-session:0f3b0e9c';
    yield* expectRefusals(
      {
        'a second relay of a delegated assertion': { sourceAct: true },
        'a tenant-only scope': { legalEntityScope: 'tenant' },
        // Each pair is granted by the operator, so only the reviewed allowlist refuses it.
        'a Commerce reference of an unsafe session id': {
          principal: { authContextRef: `${sessionRef}:second` },
        },
        'a destination outside the allowlist': { audience: 'party-registry', grants: alsoGranting('party-registry') },
        'an API-key method in the Commerce namespace': {
          principal: { authContextRef: 'better-auth-api-key:revalidation-key', authMethod: 'api_key' },
        },
        'a source outside the allowlist': {
          caller: 'catalog',
          grants: [...operatorGrants, workloadGrant('gateway-context', storefrontPrincipalId, 'catalog')],
        },
        'a support impersonation of the customer': {
          principal: { authMethod: 'support_impersonation', impersonatedByPrincipalId: modulePrincipalId },
        },
        'Customer Context to a destination of another pair': {
          audience: 'catalog',
          caller: customerContext,
          grants: [...customerContextGrants, workloadGrant('delegation-revalidate', verifierPrincipalId, 'catalog')],
        },
        'Customer Context to itself': {
          audience: customerContext,
          caller: customerContext,
          grants: formerGrants,
        },
        'no company': { principal: { legalEntityId: null, trustedStorefrontId: null } },
        'no trusted storefront': { principal: { trustedStorefrontId: null } },
        'Payment Term Catalog from another module than Customer Context': {
          audience: 'payment-term-catalog',
          caller: 'pricing',
          grants: [...pricingGrants, pricingRevalidation('payment-term-catalog')],
        },
        'Pricing to a destination of another pair': {
          audience: 'party-registry',
          caller: 'pricing',
          grants: [...pricingGrants, pricingRevalidation('party-registry')],
        },
        'the calling module itself': { audience: 'pricing', grants: alsoGranting('pricing') },
        'the Commerce namespace with a staff session reference': { principal: { authContextRef: staffRef } },
        'the Shell as the audience': { audience: 'shell-super-app', grants: alsoGranting('shell-super-app') },
        'the staff namespace with a Commerce session reference': {
          principal: { authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID },
        },
      },
      'forbidden',
      { commerceAsked: false },
    );
  }),
);

it.effect('refuses once any Current fact behind the session no longer holds', () =>
  Effect.gen(function* currentFacts() {
    yield* expectRefusals(
      {
        'a company the storefront does not sell for': { principal: { legalEntityId: otherCompany } },
        'another customer claims the session': { principal: { principalId: otherCustomerPrincipalId } },
        'a revoked storefront takes precedence over an unreadable verifier': {
          storefront: { bindings: [] },
          verifier: { unavailable: true },
        },
        'a storefront the deployment does not bind': { principal: { trustedStorefrontId: 'shop-sk' } },
        'only another workload holds a gateway-context grant for the module': {
          grants: [...pricingGrants.slice(1), workloadGrant('gateway-context', modulePrincipalId, 'pricing')],
        },
        'the company is inactive': { storefront: { companyInactive: true } },
        'the customer binding was revoked': { customerBinding: 'revoked' },
        'the same session in another Tenant': { principal: { tenantId: otherTenantId } },
        'the storefront API module is off': { storefront: { edgeUnreadable: true } },
        'the storefront binding no longer lists the company': {
          storefront: { bindings: [{ ...storefrontBinding, sellingLegalEntityIds: [otherCompany] }] },
        },
        'the storefront binding was removed': { storefront: { bindings: [] } },
        'the storefront lost its gateway-context grant': { grants: pricingGrants.slice(1) },
        'the storefront Principal is inactive': { storefront: { principal: 'inactive' } },
        'the storefront workload binding was revoked': { storefront: { workloadRevoked: true } },
      },
      'forbidden',
      { commerceAsked: false },
    );
    yield* expectRefusals(
      {
        'a module is suspended': { moduleState: 'suspended' },
        'another session of this binding is not live': { principal: { authContextRef: otherSessionRef } },
        'Commerce rejects the session (sign-out, expiry or ban)': { commerce: 'rejected' },
        'Core no longer holds the binding as active': { scope: 'binding-revoked' },
        'the customer lost the company': { scope: 'company-denied' },
      },
      'forbidden',
      { commerceAsked: true },
    );
  }),
);

it.effect('answers 503, never an allow, while an authority cannot be read', () =>
  Effect.gen(function* unreadableAuthorities() {
    yield* expectRefusals(
      {
        'a Registry outage takes precedence over a revoked verifier': {
          storefront: { bindings: 'unreadable' },
          verifier: { noKey: true },
        },
        'no Commerce verification is installed': { authorityAbsent: true },
        'the customer binding': { customerBinding: 'unavailable' },
        'the storefront bindings': { storefront: { bindings: 'unreadable' } },
        'the storefront client facts': { storefront: { unavailable: true } },
      },
      'unavailable',
      { commerceAsked: false },
    );
    yield* expectRefusals(
      {
        'Commerce answered about someone else': { commerce: 'mismatch' },
        'Commerce cannot tell': { commerce: 'unavailable' },
        'the Commerce transport failed': { commerce: 'transport' },
        'the module states': { moduleState: 'unavailable' },
        'the scope': { scope: 'unavailable' },
      },
      'unavailable',
      { commerceAsked: true },
    );
  }),
);

it.effect('never lets asynchronous work act for a customer: Originator sees no Commerce namespace', () =>
  Effect.gen(function* originatorTrap() {
    // The recorded requester is a customer and every grant is in place: only the unregistered namespace refuses.
    yield* expectRefusals({ 'a recorded customer invocation': { originator: true } }, 'forbidden', {
      commerceAsked: false,
    });
    const outcome = yield* customerCase({ originator: true });
    expect(outcome.subjectReads).toStrictEqual([]);
  }),
);

it.effect('keeps staff sessions on the Shell’s own revalidation while customer delegation is granted', () =>
  Effect.gen(function* staffUnchanged() {
    const outcome = yield* customerCase({
      principal: {
        authContextRef: 'better-auth-session:0f3b0e9c',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      },
    });
    expect(failureCode(outcome)).toBe('forbidden');
    expect(outcome.authQueries.some((query) => query.includes('"auth"."session"'))).toBe(true);
    expect(outcome.subjectReads).toStrictEqual([]);
    expect(outcome.commerceCalls).toStrictEqual([]);
  }),
);

it.effect('never admits a customer assertion as registered-workload evidence', () =>
  Effect.gen(function* registeredAssertion() {
    yield* expectRefusals({ 'a registered assertion': { registeredAssertion: true } }, 'forbidden', {
      commerceAsked: false,
    });
  }),
);

/*
 * Module credentials bind only to the release their hosts attested, so once the release moves on the calling module is
 * unbound until its host attests the new one: nobody is asked and nothing is issued, granted or not.
 */
it.effect('asks nothing for a release that moved on, granted or not', () =>
  Effect.gen(function* movedRelease() {
    yield* expectRefusals(
      {
        'a granted customer': { releaseMoved: true },
        'without a grant': { grants: [storefrontGrant], releaseMoved: true },
      },
      'forbidden',
      { commerceAsked: false },
    );
  }),
);

/**
 * The managed storefront client's own assertion (an API key of the staff namespace), as the Storefront API's workload
 * presents it for a signed-in customer's purchase (E29 D2): relayed by an owner to another owner as itself.
 */
const storefrontClient = {
  authBindingId: storefrontBindingId,
  authContextRef: 'better-auth-api-key:storefront-key',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  principalId: storefrontPrincipalId,
} as const;

it.effect('relays the storefront client from an owner to Customer Context as itself, with no pair and no grant', () =>
  Effect.gen(function* storefrontClientRelay() {
    for (const caller of ['assortment', 'availability', 'pricing'] as const) {
      const outcome = yield* customerCase({
        audience: customerContext,
        caller,
        grants: [],
        principal: storefrontClient,
      });
      expect({ caller, code: failureCode(outcome) }).toStrictEqual({ caller, code: 'issued' });
      const { result } = outcome;
      if (!Exit.isSuccess(result)) {
        return;
      }
      const verified = yield* Effect.promise(() =>
        jwtVerify(result.value.token, outcome.publicKey, {
          audience: customerContext,
          currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
          issuer,
        }),
      );
      expect(verified.payload['principal']).toMatchObject({
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        principalId: storefrontPrincipalId,
      });
      expect(verified.payload['act']).toStrictEqual({
        appId: caller,
        buildMarker: `${caller}-build`,
        principalId: modulePrincipalId,
      });
      // No Commerce session is asked about, no opt-in is consulted and no external-session delegation is attempted.
      expect(outcome.commerceCalls).toStrictEqual([]);
      expect(outcome.subjectReads).toStrictEqual([]);
    }
  }),
);

it.effect('refuses a signed-in customer on the pair the storefront client is relayed over without a grant', () =>
  Effect.gen(function* customerOnTheSamePair() {
    yield* expectRefusals(
      {
        'Assortment to Customer Context': { audience: customerContext, caller: 'assortment', grants: operatorGrants },
        'Assortment to Customer Context, with every opt-in': {
          audience: customerContext,
          caller: 'assortment',
          grants: formerGrants,
        },
        'Availability to Customer Context': {
          audience: customerContext,
          caller: 'availability',
          grants: operatorGrants,
        },
      },
      'forbidden',
      { commerceAsked: false },
    );
  }),
);

it.effect('relays the storefront client a second time while a delegated customer assertion is refused', () =>
  Effect.gen(function* secondHop() {
    // Customer Context to the Market owner, on an assertion that was itself a delegation.
    const hop = { audience: 'commerce-market-catalog', caller: customerContext, sourceAct: true } as const;
    const relayed = yield* customerCase({ ...hop, grants: [], principal: storefrontClient });
    expect(failureCode(relayed)).toBe('issued');
    expect(relayed.commerceCalls).toStrictEqual([]);
    yield* expectRefusals(
      { 'a delegated customer assertion relayed again': { ...hop, grants: customerContextGrants } },
      'forbidden',
      { commerceAsked: false },
    );
  }),
);

it.effect('refuses the storefront client the moment its own key is disabled, before any relay', () =>
  Effect.gen(function* disabledKey() {
    const outcome = yield* customerCase({
      audience: customerContext,
      caller: 'assortment',
      grants: [],
      principal: storefrontClient,
      verifier: { disabledKey: true },
    });
    expect(failureCode(outcome)).toBe('forbidden');
    expect(outcome.ledgerClaims).toBe(0);
    expect(outcome.commerceCalls).toStrictEqual([]);
  }),
);
