import { randomUUID } from 'node:crypto';

import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { stageScopeOf } from '@app/core-runtime/install/stage-context-bootstrap';
import { makeLiveOperationFixture, provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, Match, Redacted } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import {
  ShellAuthenticationApi,
  shellAuthenticationApiContract,
} from '../../../apps/shell-super-app/shared/browser-api.ts';
import { PrincipalIdSchema, TenantIdSchema } from '../../../packages/core-runtime/src/access/ids.ts';
import { writeWorkloadBindings } from '../../../packages/core-runtime/src/access/workloads/binding-store.ts';
import { AccessWorkloadBindingIdSchema } from '../../../packages/core-runtime/src/access/workloads/store.ts';
import { changeStorefrontClientEnrollment } from '../../../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { WorkloadKeySchema } from '../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { discoveryProjectionWorker } from '../../../verticals/commerce-search/src/projection/run/registration.ts';
import { prepareDiscoveryRetail } from './commerce-search-discovery-retail-authority.spec.mts';
import {
  bindCustomerFixtureProviderKey,
  seedCustomerFixtureProviderPrincipal,
} from './symmy-c14-customer-native-authority.mts';
import { encodeProductComposition } from './symmy-c14-product-runtime.mts';

const capabilityKeys = [
  'core.identity.managed-api-key.bind',
  'core.identity.self-api-key.bind',
  'core.identity.system-workload-enrollment.change',
  'commerce.storefront-registry.storefront-application.register',
  'commerce.storefront-registry.storefront-application.read-current',
  'commerce.storefront-registry.storefront-client-binding.register',
  'commerce.search.search-configuration-draft.save',
  'commerce.search.search-configuration.validate',
  'commerce.search.search-lexicon-draft.save',
  'commerce.search.storefront-search-configuration.activate',
  'commerce.cart.population-authority.initialize',
  'commerce.catalog.attribute-definition.create',
  'commerce.catalog.configuration-unit.create',
  'commerce.catalog.product-type.create',
  'commerce.catalog.product-type.set',
  'commerce.catalog.product-type-unnecessary.decide',
  'commerce.catalog.product-attribute-applicability.govern',
  'commerce.catalog.product-attribute-values.set',
  'commerce.catalog.product-category.create',
  'commerce.catalog.product-category-assignment.add',
  'commerce.catalog.product.create',
  'commerce.catalog.controlled-attribute-value.create',
  'commerce.catalog.variant.create',
  'commerce.catalog.variant-attribute-override.set',
  'commerce.catalog.variant-allowed-values.govern',
  'commerce.catalog.variant-axes.govern',
  'commerce.catalog.variant-combination.confirm',
  'commerce.catalog.product-localized-facts.set',
  'commerce.catalog.product.update',
  'commerce.catalog.sku.assign',
  'commerce.catalog.sku.rename',
  'commerce.catalog.product-unit.create',
  'commerce.catalog.product-unit-target-divisibility.set',
  'commerce.catalog.package-definition.create',
  'commerce.catalog.package-definition.activate',
  'commerce.catalog.gtin.confirm',
  'commerce.catalog.discovery-authority.govern',
  'commerce.catalog.assortment-product-current.read',
  'commerce.market-catalog.market.create',
  'commerce.market-catalog.storefront-association.create',
  'commerce.market-catalog.market-catalog.read',
  'commerce.content.content.create',
  'commerce.content.variant.create',
  'commerce.content.revision.save',
  'commerce.content.publication.publish',
  'commerce.content.publication.withdraw',
  'commerce.content.selection.change',
  'commerce.assortment.rule.create',
  'commerce.assortment.rule-revision.create',
  'commerce.assortment.applicability-binding.create',
  'commerce.assortment.applicability-binding.customer-subject',
  'commerce.assortment.applicability-binding.policy-detail',
  'commerce.assortment.applicability-binding.replace',
  'commerce.assortment.applicability-binding-replacement.customer-subject',
  'commerce.assortment.applicability-binding-replacement.policy-detail',
];

const searchAudience = 'commerce-search';
const customerContext = 'commerce-customer-context';
// The Shell rechecks the original integration's binding at every nested owner call, separately from the worker.
const requesterBindings = [
  'commerce.search.discovery-projection',
  'commerce.assortment.discovery-build-facts',
  'commerce.customer-context.discovery-build-facts',
] as const;
const requiredWorkerBindings = [discoveryProjectionWorker.workerKey, ...requesterBindings];
const unavailable = (step: string) => new Error(`Discovery fixture: ${step} unavailable`);

/** Each module signs as itself. The integration requests work, but only the enrolled system Principal runs it. */
export const makeDiscoveryAuthority = Effect.fn('Discovery.authority')(function* makeAuthority(
  snapshot: ActiveApplicationCompositionSnapshot,
  providerOrigin: string,
) {
  const database = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  const adminConnectionString = Redacted.make(database.connections.admin.connectionString);
  const admin = yield* PgClient.make({ url: adminConnectionString });
  const {
    composition: { modules, revision: compositionRevision },
  } = snapshot;
  // Use only the disposable tenancy of this fixture. No Action or Read runs through its in-process gate.
  const { legalEntityId, tenantId } = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      adminConnectionString,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision,
      moduleKeys: ['core.identity', ...modules.map(({ moduleId }) => moduleId)],
      runtimeConnectionString: Redacted.make(database.connections.runtime.connectionString),
    }),
    (fixture) => fixture.close().pipe(Effect.orDie),
  );
  const executor = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
  const { bindingReaderId, clientId, commerceExternalIdentityDeployment, portalEnvironment, retail } =
    yield* prepareDiscoveryRetail({
      admin,
      connections: database.connections,
      executor,
      legalEntityId,
      providerOrigin,
      tenantId,
    });
  const shell = yield* makeApiKeyGatewayNativeFixture({
    additionalRelaySources: [
      { sourceAppId: 'commerce-market-catalog' },
      { sourceAppId: 'catalog' },
      { sourceAppId: 'content' },
      { sourceAppId: 'assortment' },
      { sourceAppId: searchAudience },
      { sourceAppId: 'commerce-storefront-api' },
    ],
    commerceExternalIdentityDeployment,
    ownedDatabase: database,
    productionGate: true,
    relaySource: { sourceAppId: customerContext },
    snapshotJson: yield* encodeProductComposition(snapshot),
  });
  const requester = yield* seedCustomerFixtureProviderPrincipal(admin, tenantId, 'integration', shell.providerUserId);
  const principalId = requester.issuerPrincipalId;
  yield* provisionFixtureStaffSearch({ adminConnectionString, principalId, snapshot, tenantId });
  const roleTarget = {
    adminConnectionString,
    legalEntityIds: [legalEntityId],
    spiceDb: yield* loadSpiceDbConfig({ envPath: '/dev/null' }),
    tenantId,
  } as const;
  yield* grantTestTenantRoleAccess({ ...roleTarget, holders: [{ capabilityKeys, principalId }] });
  yield* grantTestTenantRoleAccess({
    ...roleTarget,
    assignmentScope: 'companies',
    holders: [
      {
        capabilityKeys: ['commerce.customer-context.issue-storefront-discovery-proof.read'],
        principalId: retail.principalId,
      },
    ],
  });
  const createdAt = yield* DateTime.nowAsDate;
  const scope = yield* stageScopeOf({ principalId, tenantId });
  const binding = (holder: string, workloadKey: string) => ({
    bindingId: AccessWorkloadBindingIdSchema.make(randomUUID()),
    createdAt,
    incarnation: AccessWorkloadBindingIdSchema.make(randomUUID()),
    principalId: PrincipalIdSchema.make(holder),
    tenantId: TenantIdSchema.make(tenantId),
    workloadKey: WorkloadKeySchema.make(workloadKey),
  });
  yield* writeWorkloadBindings({ executor }, scope, {
    bindings: [
      ...requesterBindings.map((key) => binding(requester.principalId, key)),
      binding(bindingReaderId, 'core.identity-provider'),
    ],
  });
  const apiKey = yield* shell.issueFixtureProviderKey(requester);
  yield* bindCustomerFixtureProviderKey(admin, requester, apiKey.providerKeyId);
  yield* apiKey.acknowledgeBinding;
  if (shell.relaySourceProviderUserId === undefined) {
    return yield* Effect.fail(unavailable('Customer Context issuer'));
  }
  const sources = [
    { providerUserId: shell.relaySourceProviderUserId, sourceAppId: customerContext },
    ...shell.additionalRelaySourceProviderUsers,
  ] as const;
  const credentials = new Map<string, Redacted.Redacted>();
  for (const { providerUserId, sourceAppId } of sources) {
    const principal = yield* seedCustomerFixtureProviderPrincipal(admin, tenantId, 'service', providerUserId);
    const issued = yield* sourceAppId === customerContext
      ? shell.issueFixtureRelaySourceProviderKey(principal)
      : shell.issueFixtureModuleProviderKey({ ...principal, sourceAppId });
    yield* bindCustomerFixtureProviderKey(admin, principal, issued.providerKeyId);
    yield* issued.acknowledgeBinding;
    credentials.set(sourceAppId, issued.secret);
  }

  const enrollment = yield* shell.changeFixtureSystemWorkloadEnrollment({
    idempotencyKey: randomUUID(),
    payload: {
      _tag: 'ENROLL',
      moduleKey: discoveryProjectionWorker.producerModuleKey,
      reason: 'Discover the Czech storefront Catalog',
      workloadKey: discoveryProjectionWorker.workerKey,
    },
  });
  const ready = Match.value(enrollment).pipe(
    Match.tag(
      'ENROLLED',
      ({ held, pending, principalStatus }) =>
        principalStatus === 'active' &&
        pending.length === 0 &&
        requiredWorkerBindings.every((key) => held.some(({ workloadKey }) => workloadKey === key)),
    ),
    Match.orElse(() => false),
  );
  if (!ready) {
    return yield* Effect.fail(unavailable('projection worker workload enrollment'));
  }

  const shellApi = `${shell.baseUrl}${shellAuthenticationApiContract.apiPrefix}`;
  const session = yield* shell.fixtureHumanSession();
  const { identity } = yield* HttpApiClient.make(ShellAuthenticationApi, {
    baseUrl: shellApi,
    transformClient: HttpClient.mapRequest(
      HttpClientRequest.setHeaders({ cookie: Redacted.value(session.cookie), origin: session.origin }),
    ),
  });
  const buyer = yield* identity
    .issueSelfApiKey({
      headers: { 'idempotency-key': randomUUID() },
      payload: { name: 'D24 discovery operator' },
    })
    .pipe(Effect.mapError(() => unavailable('operator key')));
  yield* changeStorefrontClientEnrollment(executor, {
    action: 'register',
    identityProvider: true,
    operator: principalId,
    principalId: clientId,
    reason: 'Czech storefront discovery',
    rebindRevoked: false,
    tenantId,
  });
  const managedKey = (name: string, holder: typeof clientId) =>
    identity
      .issueManagedApiKey({
        headers: { 'idempotency-key': randomUUID() },
        payload: { name, principalId: holder },
      })
      .pipe(Effect.mapError(() => unavailable(`${name} key`)));
  const storefrontKey = yield* managedKey('D26 discovery storefront', clientId);
  const bindingReaderKey = yield* managedKey('D26 CCC binding reader', bindingReaderId);
  const sign = (key: Redacted.Redacted, audience: string, company: boolean) =>
    issueApiKeyGatewayContext(
      company ? { audience, compositionRevision, legalEntityId } : { audience, compositionRevision },
      {
        apiKey: key,
        baseUrl: shellApi,
        requestCorrelation: randomUUID(),
      },
    ).pipe(
      Effect.mapError(() => unavailable(`${audience} authorization`)),
      Effect.map(({ token }) => Redacted.make(`Bearer ${token}`)),
    );
  return {
    admin,
    compositionRevision,
    credentials,
    environment: {
      APP_ENV_PATH: '/dev/null',
      DATABASE_URL: database.connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
      ONTOS_GATEWAY_ISSUER: shell.issuer,
      ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
      ONTOS_SHELL_GATEWAY_BASE_URL: shellApi,
    },
    executor,
    legalEntityId,
    portalEnvironment: {
      ...portalEnvironment,
      COMMERCE_CORE_IDENTITY_API_KEY: Redacted.value(bindingReaderKey.secret),
      COMMERCE_CORE_IDENTITY_BASE_URL: shellApi,
    },
    retail,
    runtime: yield* testCoreDatabase.pipe(
      Effect.provideService(
        PgClient.PgClient,
        yield* PgClient.make({ url: Redacted.make(database.connections.runtime.connectionString) }),
      ),
    ),
    scope,
    // Tenant actions use the operator’s self-key. Only Assortment bindings need the seller’s staff session.
    signBuyer: (audience: string, company: boolean) => {
      if (audience === 'assortment' && company) {
        return shell.issueFixtureSetupGateway({ audience, legalEntityId }).pipe(
          Effect.mapError(() => unavailable(`${audience} staff authorization`)),
          Effect.map(({ token }) => Redacted.make(`Bearer ${token}`)),
        );
      }
      return sign(buyer.secret, audience, company);
    },
    signRequester: sign(apiKey.secret, searchAudience, true),
    staffPrincipalId: principalId,
    storefront: { principalId: clientId, secret: storefrontKey.secret },
    tenantId,
  };
});
