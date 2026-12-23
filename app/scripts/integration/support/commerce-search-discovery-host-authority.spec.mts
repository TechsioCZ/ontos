import { seedPrivateShopper } from './commerce-search-discovery-private-price.mts';
import { randomUUID } from 'node:crypto';

import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { stageScopeOf } from '@app/core-runtime/install/stage-context-bootstrap';
import { makeLiveOperationFixture, provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { STOREFRONT_CLIENT_WORKLOAD_KEY, issueGatewayContext } from '@app/shared-contracts';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import {
  makeApiKeyGatewayNativeFixture,
  ShellNativeModuleAppIdSchema,
} from '@app/shell-super-app/testing/api-key-gateway-native';
import { PgClient } from '@effect/sql-pg';
import { Config, DateTime, Effect, Match, Option, Redacted, Schema } from 'effect';
import { Cookies, HttpClient, HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import {
  ChangeSystemWorkloadEnrollmentPayloadSchema,
  LegalEntityIdSchema,
  ShellAuthenticationApi,
  shellAuthenticationApiContract,
} from '../../../apps/shell-super-app/shared/browser-api.ts';
import type { SystemWorkloadEnrollmentResponseSchema } from '../../../apps/shell-super-app/shared/browser-api.ts';
import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../database/identity-enrollment.ts';
import { PrincipalIdSchema, TenantIdSchema } from '../../../packages/core-runtime/src/access/ids.ts';
import { writeWorkloadBindings } from '../../../packages/core-runtime/src/access/workloads/binding-store.ts';
import { writeWorkloadCompanyBindings } from '../../../packages/core-runtime/src/access/workloads/company-bindings.ts';
import { AccessWorkloadCompanyBindingIdSchema } from '../../../packages/core-runtime/src/access/workloads/company-store.ts';
import { AccessWorkloadBindingIdSchema } from '../../../packages/core-runtime/src/access/workloads/store.ts';
import { changeStorefrontClientEnrollment } from '../../../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { WorkloadKeySchema } from '../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { coreRelations } from '../../../packages/core-runtime/src/db/schema.ts';
import { makeTestDatabaseFromClient } from '../../../packages/core-runtime/tests/support/database.ts';
import type { GuestVisibilityDatabases } from '../../../verticals/assortment/tests/support/guest-visibility-fixture.ts';
import { discoveryProjectionWorker } from '../../../verticals/commerce-search/src/projection/run/registration.ts';
import {
  prepareDiscoveryRetail,
  seedDiscoveryClient,
  seedDiscoveryPortalPerson,
} from './commerce-search-discovery-retail-authority.spec.mts';
import {
  bindCustomerFixtureProviderKey,
  seedCustomerFixtureProviderPrincipal,
} from './symmy-c14-customer-native-authority.mts';
import { encodeProductComposition } from './symmy-c14-product-runtime.mts';

const sharedStaffCapabilities = [
  'core.identity.managed-api-key.bind',
  'core.identity.self-api-key.bind',
  'core.identity.system-workload-enrollment.change',
  'commerce.storefront-registry.storefront-application.register',
  'commerce.storefront-registry.storefront-application.read-current',
  'commerce.storefront-registry.storefront-client-binding.register',
  'commerce.cart.population-authority.initialize',
  'commerce.catalog.product-category.create',
  'commerce.catalog.product.create',
  'commerce.catalog.variant-axes.govern',
  'commerce.catalog.variant-combination.confirm',
  'commerce.catalog.product-localized-facts.set',
  'commerce.catalog.product.update',
  'commerce.catalog.sku.assign',
  'commerce.catalog.discovery-authority.govern',
  'commerce.catalog.assortment-product-current.read',
  'commerce.market-catalog.market.create',
  'commerce.market-catalog.storefront-association.create',
  'commerce.market-catalog.market-catalog.read',
  'commerce.assortment.rule.create',
  'commerce.assortment.applicability-binding.create',
  'commerce.assortment.applicability-binding.customer-subject',
  'commerce.assortment.applicability-binding.policy-detail',
  'commerce.content.content.create',
  'commerce.content.variant.create',
  'commerce.content.revision.save',
  'commerce.content.publication.publish',
  'commerce.content.selection.change',
  'commerce.search.storefront-search-configuration-draft.save',
  'commerce.search.tenant-search-configuration-draft.save',
  'commerce.search.storefront-search-configuration.validate',
  'commerce.search.tenant-search-configuration.validate',
  'commerce.search.storefront-search-configuration.activate',
  // Every seller models its own measured Variant Axis: Units, an attribute, a typed Product and its Variants.
  'commerce.catalog.configuration-unit.create',
  'commerce.catalog.attribute-definition.create',
  'commerce.catalog.product-type.create',
  'commerce.catalog.product-type.set',
  'commerce.catalog.product-attribute-applicability.govern',
  'commerce.catalog.variant.create',
  'commerce.catalog.variant-attribute-override.set',
  'commerce.catalog.variant-allowed-values.govern',
];
const grantedCapabilityKeys = [
  ...sharedStaffCapabilities,
  'commerce.search.storefront-search-lexicon-draft.save',
  'commerce.search.tenant-search-lexicon-draft.save',
  'commerce.search.storefront-search-merchandising-draft.save',
  'commerce.search.tenant-search-merchandising-draft.save',
  'commerce.search.tenant-search-configuration.activate',
  'commerce.search.search-configuration-revisions.read',
  'commerce.search.search-configuration-current.read',
  'commerce.customer-context.counterparty-purchasing-profile.create',
  'commerce.customer-context.counterparty-access-administrator.bootstrap',
  'party.registry.party.create',
  'party.registry.counterparty.create',
  'party.registry.counterparty-role.add',
  'party.registry.counterparty-current.read',
  'commerce.catalog.product-type-unnecessary.decide',
  'commerce.catalog.product-attribute-values.set',
  'commerce.catalog.product-category-assignment.add',
  'commerce.catalog.product-category.move',
  'commerce.catalog.product-category.rename',
  'commerce.catalog.controlled-attribute-value.create',
  'commerce.catalog.sku.rename',
  'commerce.catalog.product-unit.create',
  'commerce.catalog.product-unit-target-divisibility.set',
  'commerce.catalog.package-definition.create',
  'commerce.catalog.package-definition.activate',
  'commerce.catalog.gtin.confirm',
  'commerce.assortment.rule-revision.create',
  'commerce.content.publication.withdraw',
  'commerce.assortment.applicability-binding.replace',
  'commerce.assortment.applicability-binding-replacement.customer-subject',
  'commerce.assortment.applicability-binding-replacement.policy-detail',
];

const searchAudience = 'commerce-search';
/** What a company's access administrator and its buyers use on the storefront: access changes and the search proof. */
const companyPortalCapabilities = [
  'counterparty-commerce-access.grant',
  'counterparty-commerce-access.list',
  'counterparty-commerce-access.revoke',
  'customer-profile.read',
  'issue-storefront-discovery-proof.read',
  'portal-counterparty-subjects.read',
].map((capability) => `commerce.customer-context.${capability}`);
const customerContext = 'commerce-customer-context';
// The Shell rechecks the original integration's binding at every nested owner call, separately from the worker.
const requesterBindings = [
  'commerce.search.discovery-projection',
  'commerce.assortment.discovery-build-facts',
  'commerce.customer-context.discovery-build-facts',
] as const;
/**
 * Demo's enrolment binds only the worker's own key (MERGING.md V52): it answers the enrolled worker Principal, and
 * the fixture binds the requester workloads to that Principal separately.
 */
const enrolledWorker = (enrollment: typeof SystemWorkloadEnrollmentResponseSchema.Type) =>
  Match.value(enrollment).pipe(
    Match.tag('ENROLLED', ({ principalId, workloadKey }) =>
      workloadKey === discoveryProjectionWorker.workerKey ? Option.some(principalId) : Option.none(),
    ),
    Match.orElse(() => Option.none()),
  );
const unavailable = (step: string) => new Error(`Discovery fixture: ${step} unavailable`);

/** This lane's own login of one platform identity, pointed at the fixture's clone as the owner processes connect. */
const cloneLogin = Effect.fnUntraced(function* cloneLogin(
  urlKey: 'ASSORTMENT_DATABASE_URL' | 'SHELL_GATEWAY_ISSUER_DATABASE_URL',
  cloneConnectionString: string,
) {
  const url = yield* Config.schema(Schema.URLFromString, urlKey);
  const clone = new URL(cloneConnectionString);
  url.hostname = clone.hostname;
  url.port = clone.port;
  url.pathname = clone.pathname;
  return yield* PgClient.make({ url: Redacted.make(url.href) });
});

/** Each module signs as itself. The integration requests work, but only the enrolled system Principal runs it. */
export const makeDiscoveryAuthority = Effect.fn('Discovery.authority')(function* makeAuthority(
  snapshot: ActiveApplicationCompositionSnapshot,
  providerOrigin: string,
  /** Further owners started in this host, each with its own relay credential. */
  extraOwners: readonly ('party-registry' | 'pricing' | 'availability' | 'inventory' | 'price-group-catalog')[] = [],
  /** Install Search's address consumer identity and the Registry administration capabilities a link proof needs. */
  options: { readonly links?: boolean } = {},
) {
  const metrics = extraOwners.includes('pricing');
  const capabilityKeys =
    options.links === true
      ? [
          ...grantedCapabilityKeys,
          'commerce.storefront-registry.storefront-host.claim',
          'commerce.storefront-registry.storefront-language.change',
          'commerce.storefront-registry.storefront-application.revise',
          'commerce.storefront-registry.storefront-address.change',
          'commerce.storefront-registry.storefront-reader.manage',
        ]
      : grantedCapabilityKeys;
  const operatorCapabilities = metrics
    ? [
        ...capabilityKeys,
        'commerce.catalog.selection-evidence.read',
        'commerce.pricing.currency-support.read-current',
        'commerce.pricing.currency-support.set',
        'commerce.pricing.price.define',
        'commerce.pricing.price.revise',
      ]
    : capabilityKeys;
  // The schema-only clone includes every migrated owner and its runtime grants, but no journal rows.
  const database = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    // Enroll what the deployed bootstrap enrolls: the Shell registers Party Registry gateway scope grants here.
    databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  const adminConnectionString = Redacted.make(database.connections.admin.connectionString);
  // Demo writes role rows and the staff search corpus through the clone's runtime login, as every demo caller does.
  const runtimeConnectionString = Redacted.make(database.connections.runtime.connectionString);
  const admin = yield* PgClient.make({ url: adminConnectionString });
  const {
    composition: { modules, revision: compositionRevision },
  } = snapshot;
  // Use only the disposable tenancy of this fixture. No Action or Read runs through its in-process gate.
  const tenancy = Effect.acquireRelease(
    makeLiveOperationFixture({
      additionalLegalEntity: 'same-tenant',
      adminConnectionString,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision,
      moduleKeys: ['core.identity', ...modules.map(({ moduleId }) => moduleId)],
      runtimeConnectionString: Redacted.make(database.connections.runtime.connectionString),
    }),
    (fixture) => fixture.close().pipe(Effect.orDie),
  );
  const first = yield* tenancy;

  const executor = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
  // Scoped access writes install a Tenant scope, which on demo only an enrolled runtime login may do.
  const runtimeExecutor = yield* testCoreDatabase.pipe(
    Effect.provideService(PgClient.PgClient, yield* PgClient.make({ url: runtimeConnectionString })),
  );
  // The fixture's binding scope is installed under the same enrollment as the clone.
  const bindingDatabase = { enrollment: APP_DATABASE_IDENTITY_ENROLLMENT, executor: runtimeExecutor };
  /**
   * Demo admits a workload as a module call's subject only in the company registered for its active binding (D6, O73),
   * so the fixture registers the selling company of each binding it relies on, as DEV's register-stage-workloads does.
   */
  const registerCompany = Effect.fn('Discovery.registerCompany')(function* registerCompany(
    scope: Parameters<typeof writeWorkloadCompanyBindings>[1],
    legalEntityId: string,
    bindings: readonly {
      readonly bindingId: typeof AccessWorkloadBindingIdSchema.Type;
      readonly tenantId: typeof TenantIdSchema.Type;
    }[],
  ) {
    const createdAt = yield* DateTime.nowAsDate;
    yield* writeWorkloadCompanyBindings(bindingDatabase, scope, {
      bindings: bindings.map(({ bindingId, tenantId }) => ({
        companyBindingId: AccessWorkloadCompanyBindingIdSchema.make(randomUUID()),
        createdAt,
        incarnation: AccessWorkloadCompanyBindingIdSchema.make(randomUUID()),
        legalEntityId: LegalEntityIdSchema.make(legalEntityId),
        tenantId,
        workloadBindingId: bindingId,
      })),
    });
  });
  /** A Storefront Client acts for its selling company once that company is registered for its active binding. */
  const registerClientCompany = Effect.fn('Discovery.registerClientCompany')(function* registerClientCompany(
    scope: Parameters<typeof writeWorkloadCompanyBindings>[1],
    client: { readonly legalEntityId: string; readonly principalId: string; readonly tenantId: string },
  ) {
    const rows = yield* admin`select binding_id as "bindingId", tenant_id as "tenantId"
      from core.access_workload_bindings
      where tenant_id = ${client.tenantId} and principal_id = ${client.principalId}
        and workload_key = ${STOREFRONT_CLIENT_WORKLOAD_KEY} and status = 'active'`;
    const [clientBinding, ...others] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ bindingId: AccessWorkloadBindingIdSchema, tenantId: TenantIdSchema })),
    )(rows);
    if (clientBinding === undefined || others.length > 0) {
      return yield* Effect.fail(unavailable('storefront client workload binding'));
    }
    return yield* registerCompany(scope, client.legalEntityId, [clientBinding]);
  });
  const {
    bindingReaderId,
    clientId: retailClientId,
    commerceExternalIdentityDeployment,
    portalEnvironment,
    retail,
    revalidatorId,
  } = yield* prepareDiscoveryRetail({
    admin,
    connections: database.connections,
    executor,
    legalEntityId: first.legalEntityId,
    metrics,
    providerOrigin,
    tenantId: first.tenantId,
  });
  const relayOwners = yield* Schema.decodeUnknownEffect(Schema.Array(ShellNativeModuleAppIdSchema))(
    extraOwners.filter((owner) => owner !== 'inventory'),
  );
  const moduleSources = [
    { sourceAppId: 'commerce-market-catalog' },
    { sourceAppId: 'catalog' },
    { sourceAppId: 'content' },
    { sourceAppId: 'assortment' },
    { sourceAppId: searchAudience },
    { sourceAppId: 'commerce-storefront-api' },
    ...relayOwners.map((sourceAppId) => ({ sourceAppId })),
  ] as const;
  const shell = yield* makeApiKeyGatewayNativeFixture({
    additionalRelaySources: moduleSources,
    commerceExternalIdentityDeployment,
    ownedDatabase: database,
    productionGate: true,
    relaySource: { sourceAppId: customerContext },
    snapshotJson: yield* encodeProductComposition(snapshot),
  });
  const shellApi = `${shell.baseUrl}${shellAuthenticationApiContract.apiPrefix}`;
  const sessionClient = (session: { readonly cookie: Redacted.Redacted; readonly origin: string }) =>
    HttpApiClient.make(ShellAuthenticationApi, {
      baseUrl: shellApi,
      transformClient: HttpClient.mapRequest(
        HttpClientRequest.setHeaders({ cookie: Redacted.value(session.cookie), origin: session.origin }),
      ),
    });
  // Every calling owner's own module key, provisioned by the platform for its module principal.
  const moduleCredentials = Effect.gen(function* moduleCredentials() {
    const credentials = new Map<string, Redacted.Redacted>([
      [customerContext, (yield* shell.provisionRelaySource()).secret],
    ]);
    for (const { sourceAppId } of moduleSources) {
      credentials.set(sourceAppId, (yield* shell.provisionModuleSource(sourceAppId)).secret);
    }
    return credentials;
  });
  const issueRequesterFor = (apiKey: Redacted.Redacted) => (legalEntityId: string, requestCorrelation: string) =>
    issueApiKeyGatewayContext(
      { audience: searchAudience, compositionRevision, legalEntityId },
      { apiKey, baseUrl: shellApi, requestCorrelation },
    );
  const provision = Effect.fn('Discovery.provision')(function* provision(
    { legalEntityId, secondaryLegalEntity, tenantId }: typeof first,
    clientId: typeof retailClientId,
    providerUserId: string,
    primary: boolean,
  ) {
    const requester = yield* seedCustomerFixtureProviderPrincipal(admin, tenantId, 'integration', providerUserId);
    const principalId = requester.issuerPrincipalId;
    yield* provisionFixtureStaffSearch({ principalId, runtimeConnectionString, snapshot, tenantId });
    const roleTarget = {
      adminConnectionString,
      legalEntityIds: [legalEntityId],
      spiceDb: yield* loadSpiceDbConfig({ envPath: '/dev/null' }),
      tenantId,
      writerConnectionString: runtimeConnectionString,
    } as const;
    yield* grantTestTenantRoleAccess({
      ...roleTarget,
      holders: [{ capabilityKeys: primary ? operatorCapabilities : sharedStaffCapabilities, principalId }],
    });
    if (primary) {
      yield* grantTestTenantRoleAccess({
        ...roleTarget,
        assignmentScope: 'companies',
        holders: [
          {
            capabilityKeys: [
              'commerce.search.preview.authorize',
              'commerce.search.search-projection-status.read',
              'commerce.customer-context.assortment-retail-profile-current.read',
            ],
            principalId,
          },
          {
            capabilityKeys: [
              'commerce.customer-context.issue-storefront-discovery-proof.read',
              ...(metrics
                ? [
                    'commerce.customer-context.customer-purchasing-context.read',
                    'commerce.pricing.alternatives.read',
                    'commerce.customer-context.customer-price-group.resolve',
                  ]
                : []),
            ],
            principalId: retail.principalId,
          },
        ],
      });
    }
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
    const requesterRows = requesterBindings.map((key) => binding(requester.principalId, key));
    yield* writeWorkloadBindings(bindingDatabase, scope, {
      bindings: [...requesterRows, ...(primary ? [binding(bindingReaderId, 'core.identity-provider')] : [])],
    });
    // The reader binding passed before without a company; only the requester's bindings act for the seller.
    yield* registerCompany(scope, legalEntityId, requesterRows);
    const bootstrap = Effect.gen(function* bootstrap() {
      const apiKey = yield* shell.issueFixtureProviderKey(requester);
      yield* bindCustomerFixtureProviderKey(admin, requester, apiKey.providerKeyId);
      yield* apiKey.acknowledgeBinding;
      return { credentials: yield* moduleCredentials, secret: apiKey.secret };
    });
    const initial = primary ? yield* bootstrap : undefined;
    const actor = { principalId, tenantId };
    const session = yield* primary ? shell.fixtureHumanSession() : shell.secondFixtureHumanSession(actor);
    const { identity } = yield* sessionClient(session);
    const enrollment = yield* identity.changeSystemWorkloadEnrollment({
      headers: { 'idempotency-key': randomUUID() },
      payload: yield* Schema.decodeEffect(ChangeSystemWorkloadEnrollmentPayloadSchema)({
        _tag: 'ENROLL',
        moduleKey: discoveryProjectionWorker.producerModuleKey,
        reason: 'Discover the Czech storefront Catalog',
        workloadKey: discoveryProjectionWorker.workerKey,
      }),
    });
    const worker = enrolledWorker(enrollment);
    if (Option.isNone(worker)) {
      return yield* Effect.fail(unavailable('projection worker workload enrollment'));
    }
    const workerRows = requesterBindings.map((key) => binding(worker.value, key));
    yield* writeWorkloadBindings(bindingDatabase, scope, { bindings: workerRows });
    yield* registerCompany(scope, legalEntityId, workerRows);

    const buyer = yield* identity
      .issueSelfApiKey({
        headers: { 'idempotency-key': randomUUID() },
        payload: { name: 'D24 discovery operator' },
      })
      .pipe(Effect.mapError(() => unavailable('operator key')));
    yield* changeStorefrontClientEnrollment(executor, {
      action: 'register',
      identityProvider: primary,
      operator: principalId,
      principalId: clientId,
      reason: 'Czech storefront discovery',
      rebindRevoked: false,
      tenantId,
    });
    yield* registerClientCompany(scope, { legalEntityId, principalId: clientId, tenantId });
    const managedKey = (name: string, holder: typeof clientId) =>
      identity
        .issueManagedApiKey({
          headers: { 'idempotency-key': randomUUID() },
          payload: { name, principalId: holder, scope: 'tenant-managed' },
        })
        .pipe(
          Effect.mapError(() => unavailable(`${name} key`)),
          Effect.flatMap((issued) =>
            'secret' in issued ? Effect.succeed(issued) : Effect.fail(unavailable(`${name} key secret`)),
          ),
        );
    // A workload binding names exactly one company. Only the rebuild isolation proof needs an independent
    // integration and managed key for the other company of this Tenant.
    const secondarySeller = yield* Effect.cached(
      Effect.gen(function* secondarySeller() {
        if (secondaryLegalEntity === undefined) {
          return yield* Effect.fail(unavailable('secondary seller'));
        }
        const seller = secondaryLegalEntity.legalEntityId;
        const requesterId = PrincipalIdSchema.make(randomUUID());
        yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
          values (${requesterId}, ${tenantId}, 'integration', 'D26 secondary seller requester', 'active')`;
        const bindings = [binding(requesterId, 'commerce.search.discovery-projection')];
        yield* writeWorkloadBindings(bindingDatabase, scope, { bindings });
        yield* registerCompany(scope, seller, bindings);
        const key = yield* managedKey('D26 secondary seller requester', requesterId);
        return { issueRequesterFor: issueRequesterFor(key.secret), legalEntityId: seller, requesterId };
      }),
    );
    const storefrontKey = yield* managedKey('D26 discovery storefront', clientId);
    const requesterSecret =
      initial === undefined
        ? (yield* managedKey('D26 discovery requester', PrincipalIdSchema.make(requester.principalId))).secret
        : initial.secret;
    const sellerCookie = yield* Effect.cached(
      Effect.gen(function* selectSeller() {
        const seller = yield* shell.secondFixtureHumanSession(actor);
        const { legalEntities } = yield* sessionClient(seller);
        const [selected, response] = yield* legalEntities.switchLegalEntity({
          payload: { legalEntityId: LegalEntityIdSchema.make(legalEntityId) },
          responseMode: 'decoded-and-response',
        });
        if (selected.selectedLegalEntityId !== legalEntityId) {
          return yield* Effect.fail(unavailable('seller selection'));
        }
        const original = Cookies.fromSetCookie(Redacted.value(seller.cookie).split('; '));
        return Redacted.make(Cookies.toCookieHeader(Cookies.merge(original, response.cookies)));
      }),
    );
    const httpClient = yield* HttpClient.HttpClient;
    const sellerGateway = (audience: 'assortment') =>
      primary
        ? shell.issueFixtureSetupGateway({ audience, legalEntityId })
        : sellerCookie.pipe(
            Effect.flatMap((cookie) =>
              issueGatewayContext(
                { audience, compositionRevision, legalEntityId },
                { baseUrl: shellApi, cookie: Redacted.value(cookie) },
              ),
            ),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          );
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
      authority: {
        // B must first demonstrate denial. Grant only the two company operations needed for partial recovery.
        grantRecoveryAccess: grantTestTenantRoleAccess({
          ...roleTarget,
          assignmentScope: 'companies',
          holders: [
            {
              capabilityKeys: [
                'commerce.market-catalog.market.suspend',
                'commerce.search.search-projection-status.read',
              ],
              principalId,
            },
          ],
        }),
        legalEntityId,
        scope,
        secondarySeller,
        // Tenant actions use the operator’s self-key. Only Assortment bindings need the seller’s staff session.
        requesterId: requester.principalId,
        signBuyer: (audience: string, company: boolean) => {
          if (audience === 'assortment' && company) {
            return sellerGateway(audience).pipe(
              Effect.mapError(() => unavailable(`${audience} staff authorization`)),
              Effect.map(({ token }) => Redacted.make(`Bearer ${token}`)),
            );
          }
          return sign(buyer.secret, audience, company);
        },
        signRequester: sign(requesterSecret, searchAudience, true),
        staffPrincipalId: principalId,
        storefront: { principalId: clientId, secret: storefrontKey.secret },
        tenantId,
      },
      initial,
      managedKey,
    };
  });
  const { authority, initial, managedKey } = yield* provision(first, retailClientId, shell.providerUserId, true);
  if (initial === undefined) {
    return yield* Effect.fail(unavailable('module credentials'));
  }
  const { credentials } = initial;
  const bindingReaderKey = yield* managedKey('D26 CCC binding reader', bindingReaderId);
  if (revalidatorId !== undefined) {
    yield* managedKey('D26 customer session revalidator', revalidatorId);
  }
  // A dedicated service Principal with its own managed key and address-reader workload, as Search uses on a deployment.
  const searchAddressReader =
    options.links === true
      ? yield* Effect.gen(function* addressReader() {
          const principalId = randomUUID();
          yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
            values (${principalId}, ${first.tenantId}, 'service', 'D26 Search address reader', 'active')`;
          yield* admin`insert into core.access_workload_bindings
              (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
            values (${randomUUID()}, ${randomUUID()}, ${first.tenantId}, ${principalId},
              'commerce.storefront-registry.address-reader', 'active')`;
          const key = yield* managedKey('D26 Search address reader', PrincipalIdSchema.make(principalId));
          return {
            apiKey: Redacted.value(key.secret),
            principalId,
            tenantId: first.tenantId,
          };
        })
      : undefined;
  // Business buyers: one access administrator of the companies and one buyer each for A, B and C, all signed out.
  const companyPeople = yield* Effect.cached(
    Effect.gen(function* companyPeople() {
      const company = { legalEntityId: first.legalEntityId, tenantId: first.tenantId };
      const people = {
        administrator: yield* seedDiscoveryPortalPerson(admin, company),
        buyerA: yield* seedDiscoveryPortalPerson(admin, company),
        buyerB: yield* seedDiscoveryPortalPerson(admin, company),
        buyerC: yield* seedDiscoveryPortalPerson(admin, company),
      };
      yield* grantTestTenantRoleAccess({
        adminConnectionString,
        assignmentScope: 'companies',
        holders: [
          { capabilityKeys: companyPortalCapabilities, principalId: people.administrator.principalId },
          ...[people.buyerA, people.buyerB, people.buyerC].map(({ principalId }) => ({
            capabilityKeys: companyPortalCapabilities,
            principalId,
          })),
        ],
        legalEntityIds: [first.legalEntityId],
        spiceDb: yield* loadSpiceDbConfig({ envPath: '/dev/null' }),
        tenantId: first.tenantId,
        writerConnectionString: runtimeConnectionString,
      });
      return people;
    }),
  );
  // A second, Guest-only storefront of the first seller needs its own enrolled client and key.
  const extraStorefront = yield* Effect.cached(
    Effect.gen(function* extraStorefront() {
      const clientId = yield* seedDiscoveryClient(admin, first.tenantId);
      yield* changeStorefrontClientEnrollment(executor, {
        action: 'register',
        identityProvider: false,
        operator: authority.staffPrincipalId,
        principalId: clientId,
        reason: 'Second Czech storefront discovery',
        rebindRevoked: false,
        tenantId: first.tenantId,
      });
      yield* registerClientCompany(authority.scope, {
        legalEntityId: first.legalEntityId,
        principalId: clientId,
        tenantId: first.tenantId,
      });
      const key = yield* managedKey('D26 discovery second storefront', clientId);
      return { principalId: clientId, secret: key.secret };
    }),
  );
  // Guest token issuance needs only client and binding lookup, not a portal deployment grant.
  const second = yield* Effect.cached(
    Effect.gen(function* secondAuthority() {
      const guest = yield* tenancy;
      const client = yield* seedDiscoveryClient(admin, guest.tenantId);
      const operator = yield* shell.createSecondFixtureOperator();
      return (yield* provision(guest, client, operator, false)).authority;
    }),
  );
  // Assortment's Guest routines run only as its request login, under a gateway scope grant the Shell issuer registers.
  const assortment: GuestVisibilityDatabases = {
    admin: yield* makeTestDatabaseFromClient(admin, coreRelations),
    gateway: {
      admin,
      issuer: yield* cloneLogin('SHELL_GATEWAY_ISSUER_DATABASE_URL', database.connections.runtime.connectionString),
    },
    runtime: yield* makeTestDatabaseFromClient(
      yield* cloneLogin('ASSORTMENT_DATABASE_URL', database.connections.runtime.connectionString),
      coreRelations,
    ),
  };
  return {
    admin,
    assortment,
    companyPeople,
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
    extraStorefront,
    seedPrivateShopper: seedPrivateShopper(
      admin,
      { adminConnectionString, writerConnectionString: runtimeConnectionString },
      {
        legalEntityId: first.legalEntityId,
        tenantId: first.tenantId,
      },
    ),
    /** What the Shell gateway recorded: why it refused a request names its cause only here. */
    gatewayDiagnostics: () =>
      Effect.all(
        {
          delegation: shell.delegationDiagnostics(),
          issuer: shell.issuerDiagnostics(),
          release: shell.releaseDiagnostics(),
        },
        { concurrency: 1 },
      ).pipe(
        // Keep the bounded refusal codes visible even with the CI logger's shallow object inspection.
        Effect.map(({ delegation, issuer, release }) =>
          JSON.stringify({
            delegation: delegation.outcomes.filter(({ status }) => status >= 400),
            issuer: issuer.filter(({ outcome }) => outcome !== 'success'),
            release,
            sessions: delegation.sessions,
            total: delegation.total,
          }),
        ),
      ),
    ...authority,
    issueRequesterFor: issueRequesterFor(initial.secret),
    // Core binds preview correlation from the governed Read header, not the Shell session assertion.
    // Commerce acts for each Tenant with that Tenant's own keys; only the identity-provider Tenant has a portal realm.
    portalEnvironment: {
      ...portalEnvironment,
      COMMERCE_CORE_IDENTITY_BASE_URL: shellApi,
      COMMERCE_TENANT_CREDENTIALS: JSON.stringify({
        [first.tenantId]: {
          coreIdentityApiKey: Redacted.value(bindingReaderKey.secret),
          gatewayApiKey: Redacted.value(bindingReaderKey.secret),
        },
      }),
    },
    retail,
    runtime: runtimeExecutor,
    searchAddressReader,
    second,
    signPreviewStaff: () =>
      shell.issueFixtureSetupGateway({ audience: searchAudience, legalEntityId: first.legalEntityId }).pipe(
        Effect.mapError(() => unavailable('Search preview staff authorization')),
        Effect.map(({ token }) => Redacted.make(`Bearer ${token}`)),
      ),
  };
});
