import { SymmyRouteSettingsSchema } from '@app/symmy-integration/actions/manage-symmy-routes';
import { symmyManagedRouteConfiguration } from '../../../verticals/symmy-integration/src/ops/symmy-route-templates.ts';
import { randomUUID } from 'node:crypto';

import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import {
  SymmyRouteExecutionConfigurationSchema,
  SymmyJobLifecyclePolicyRefSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { PgClient } from '@effect/sql-pg';
import { Config, Duration, Effect, Redacted, Schema } from 'effect';
import { assert } from 'effect-rstest';

import { installInternalC14PriceDispatchBarrier } from './symmy-c14-pricing-routes-barrier.mts';
import { recordSymmyPriceReadSource, recordSymmyRetentionPolicies } from './symmy-route-data-fixture.mts';

import {
  bindCustomerFixtureProviderKey,
  seedCustomerFixtureProviderPrincipal,
} from './symmy-c14-customer-native-authority.mts';
import { bindFixtureWorkloads, symmyRouteIdentityWorkloads } from './symmy-c14-route-identities.mts';
import { nativePortList } from './native-fixture-ports.mts';
import {
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  productComposition,
  startProductOwner,
  startProductWorker,
} from './symmy-c14-product-runtime.mts';
import {
  internalPricingRouteSource,
  internalPricingNativeSourceSystem,
  internalPricingPriceSource,
} from './symmy-c14-pricing-routes-plan.mts';

const workerKey = 'integration.symmy.execute-symmy-job';
const marketApp = 'commerce-market-catalog';
const groupModuleId = 'pricing.price-group-catalog';
const groupAssociationsRead = 'pricing.price-group-catalog.api.price-group-source-associations';
const groupCreateAction = 'pricing.price-group-catalog.create-price-group';
const pricingModule = 'commerce.pricing';
const definePriceOperation = 'commerce.pricing.define-price';
const revisePriceOperation = 'commerce.pricing.revise-price';
// Current-read controls must cross the real start boundary, so each caller waits this long once per
// scheduled Group. In queue run 44367482839, job 135026610683, one create answered `conflict` instead of
// `accepted_change` while a second heavy task shared the runner; the largest request then took 5.3s. Whether
// that create reached the owner after its own start is not proven, so the lead stays at the 15s that every
// other run met, and a refusal now fails with the owner's native reason instead of a bare status.
export const internalC14CurrentGroupLeadTime = { seconds: 15 } as const;
/** One authority-only enrollment: an owner operation the route may use, never an intent. */
const enrolled = (
  entityKind: 'PRICE' | 'PRICE_GROUP',
  itemKey: string,
  sourceRecordId: string,
  operations: Readonly<Record<string, { entrypointKey: string; moduleId: string; schemaVersion: string }>>,
) => ({
  effects: Object.entries(operations).map(([effectKey, operation]) => ({ effectKey, operation })),
  itemKey,
  source: {
    entityKind,
    issuerId: internalPricingRouteSource.issuerId,
    sourceNamespace: internalPricingRouteSource.namespace,
    sourceRecordId,
  },
});
const encodeRoute = Schema.encodeEffect(Schema.fromJsonString(SymmyRouteExecutionConfigurationSchema));
const encodePolicy = Schema.encodeEffect(Schema.fromJsonString(SymmyJobLifecyclePolicyRefSchema));

/** Starts genuine owner HTTP runtimes with platform-provisioned module keys; no owner business rows are seeded. */
export const makeInternalC14PricingRouteFixture = Effect.fn('InternalC14PricingRoutes.fixture')(
  function* makeFixture(options?: { readonly includeProducts: boolean }) {
    const includeProducts = options?.includeProducts ?? false;
    const [symmyPort, groupPort, catalogPort, pricingPort, pricingTransportPort, marketPort] = yield* nativePortList(6);
    assert.isDefined(symmyPort);
    assert.isDefined(groupPort);
    assert.isDefined(catalogPort);
    assert.isDefined(pricingPort);
    assert.isDefined(pricingTransportPort);
    assert.isDefined(marketPort);
    const priceBarrier = yield* installInternalC14PriceDispatchBarrier({
      port: pricingTransportPort,
      targetOrigin: `http://127.0.0.1:${pricingPort}`,
    });
    const { contracts, snapshot } = yield* productComposition({
      catalog: `http://127.0.0.1:${catalogPort}/`,
      [marketApp]: `http://127.0.0.1:${marketPort}/`,
      'price-group-catalog': `http://127.0.0.1:${groupPort}/`,
      pricing: `http://127.0.0.1:${pricingTransportPort}/`,
      'symmy-integration': `http://127.0.0.1:${symmyPort}/`,
    });
    const symmy = contracts.find(({ deployment }) => deployment.appId === 'symmy-integration');
    const group = contracts.find(({ deployment }) => deployment.appId === 'price-group-catalog');
    const catalog = contracts.find(({ deployment }) => deployment.appId === 'catalog');
    const pricing = contracts.find(({ deployment }) => deployment.appId === 'pricing');
    const market = contracts.find(({ deployment }) => deployment.appId === marketApp);
    assert.isOk(catalog);
    assert.isOk(pricing);
    assert.isOk(market);
    assert.isOk(symmy);
    assert.isOk(group);
    const [
      isolated,
      [groupArtifacts, symmyArtifacts, workerArtifact, catalogArtifacts, pricingArtifacts, marketArtifacts],
    ] = yield* Effect.all(
      [
        makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'implementation-1096-registered-workload-gateway',
        }),
        Effect.all(
          [
            buildProductOwner(group),
            buildProductOwner(symmy),
            buildProductWorker(symmy),
            buildProductOwner(catalog),
            buildProductOwner(pricing),
            buildProductOwner(market),
          ],
          { concurrency: 3 },
        ),
      ],
      { concurrency: 2 },
    );
    const admin = yield* PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) });
    const tenantId = randomUUID();
    const legalEntityId = randomUUID();
    const routeId = randomUUID();
    const readRouteId = randomUUID();
    const selectedRouteId = randomUUID();
    const sourceRouteId = randomUUID();
    const shell = yield* makeApiKeyGatewayNativeFixture({
      additionalRelaySources: [{ sourceAppId: 'pricing' }, { sourceAppId: 'catalog' }, { sourceAppId: marketApp }],
      ownedDatabase: isolated,
      productionGate: true,
      relaySource: { sourceAppId: 'symmy-integration' },
      // A price-list read composes several owner reads, each behind its own gateway assertion.
      requestDeadlineSeconds: 60,
      snapshotJson: yield* encodeProductComposition(snapshot),
    });
    const tenantSlug = `internal-c14-pricing-${tenantId}`;
    yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
      values(${tenantId},'INTERNAL_C14 Pricing route conformance',${tenantSlug},'active','en')`;
    yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
      values(${legalEntityId},${tenantId},'INTERNAL_C14 Pricing explicit fixture entity','CZ','INTERNAL_C14','active')`;
    const integration = yield* seedCustomerFixtureProviderPrincipal(
      admin,
      tenantId,
      'integration',
      shell.providerUserId,
    );
    const systemId = randomUUID();
    yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
      values(${systemId},${tenantId},'system','active','INTERNAL_C14 actual Pricing route worker',${workerKey})`;
    yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state)
      select ${tenantId}, module_key, 'active'
      from unnest(${snapshot.composition.modules.map((module) => module.moduleId)}::text[]) as active(module_key)`;
    // The modules are active, so the tenant's staff corpus is provisioned as an activation leaves it.
    yield* provisionFixtureStaffSearch({
      principalId: systemId,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
      snapshot,
      tenantId,
    });
    const key = yield* shell.issueFixtureProviderKey({
      ...integration,
      issuerPrincipalId: integration.issuerPrincipalId,
    });
    yield* bindCustomerFixtureProviderKey(admin, integration, key.providerKeyId);
    yield* key.acknowledgeBinding;
    const setupActorKey = yield* shell.issueFixtureSetupActorKey();
    const setupActor = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        principalId: TrustedPrincipalContextSchema.fields.principalId,
        tenantId: TrustedPrincipalContextSchema.fields.tenantId,
      }),
    )({ principalId: integration.issuerPrincipalId, tenantId });
    yield* bindCustomerFixtureProviderKey(admin, setupActor, setupActorKey.providerKeyId);
    yield* setupActorKey.acknowledgeBinding;
    // Each calling owner's own module key, provisioned by the platform for its module principal.
    const moduleKey = yield* shell.provisionRelaySource();
    assert.isTrue(moduleKey.principalId !== integration.issuerPrincipalId);
    assert.isTrue(moduleKey.providerKeyId !== key.providerKeyId);
    const pricingKey = yield* shell.provisionModuleSource('pricing');
    const catalogKey = yield* shell.provisionModuleSource('catalog');
    const marketKey = yield* shell.provisionModuleSource(marketApp);
    const spiceEnvironment = yield* Config.all({
      SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
      SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
      SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
    });
    const actorAccess = grantTestTenantRoleAccess({
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      holders: [
        {
          capabilityKeys: [
            'commerce.catalog.product-unit.create',
            'commerce.catalog.product.create',
            'commerce.catalog.selection-evidence.read',
            'commerce.pricing.currency-support.read-current',
            'commerce.market-catalog.market.create',
            'commerce.pricing.currency-support.set',
          ],
          principalId: integration.issuerPrincipalId,
        },
      ],
      legalEntityIds: [legalEntityId],
      spiceDb: yield* liveFixtureSpiceDb(spiceEnvironment),
      tenantId,
      writerConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    });
    // A public price list code is 1 to 80 characters of letters, digits, dot, underscore and hyphen.
    const firstRecordId = 'CZ-wholesale_A.1';
    const secondRecordId = `CZ-wholesale_${'B'.repeat(60)}`;
    const lifecyclePolicy = yield* Schema.decodeUnknownEffect(SymmyJobLifecyclePolicyRefSchema)({
      policyId: 'INTERNAL_C14_PRICING_RETENTION',
      revision: '1',
    });
    const readPlan = {
      items: [
        {
          effects: [
            {
              effectKey: 'price-source-read',
              operation: {
                entrypointKey: 'commerce.pricing.api.price-group-source-prices',
                moduleId: pricingModule,
                schemaVersion: '1',
              },
            },
            {
              effectKey: 'price-schedule-read',
              operation: {
                entrypointKey: 'commerce.pricing.api.price-schedule',
                moduleId: pricingModule,
                schemaVersion: '1',
              },
            },
            {
              effectKey: 'group-source-read',
              operation: {
                entrypointKey: groupAssociationsRead,
                moduleId: groupModuleId,
                schemaVersion: '1',
              },
            },
            {
              effectKey: 'group-definition-read',
              operation: {
                entrypointKey: 'pricing.price-group-catalog.api.price-group-definition',
                moduleId: groupModuleId,
                schemaVersion: '1',
              },
            },
          ],
          itemKey: 'group-read',
          source: {
            entityKind: 'PRICE_GROUP',
            issuerId: internalPricingRouteSource.issuerId,
            sourceNamespace: internalPricingRouteSource.namespace,
            sourceRecordId: firstRecordId,
          },
        },
      ],
      sourceRouteId,
    };
    const configuredReadPlan = yield* Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)(readPlan);
    yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,legal_entity_id,principal_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision)
      values(${readRouteId},${tenantId},${legalEntityId},${integration.principalId},true,array['INTERNAL_C14'],${yield* encodeRoute(configuredReadPlan)}::jsonb,${internalPricingRouteSource.mappingVersion},'priceLists',${internalPricingRouteSource.routeRevision})`;
    // The priceLists read route pages its prices from the fixture's source system: route data, as an enable writes it.
    yield* recordSymmyPriceReadSource(admin, { ...internalPricingNativeSourceSystem, routeId: readRouteId, tenantId });
    const environment = {
      APP_ENV_PATH: '/dev/null',
      DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
      DATABASE_URL: isolated.connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
      ONTOS_C14_TRACE_PROBLEMS: 'true',
      ONTOS_GATEWAY_ISSUER: shell.issuer,
      ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
      ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
    };
    // Receiver readiness binds the local HTTP listener; no peer operation runs until a request arrives.
    // Every calling owner's module key is already provisioned above and goes on its own private channel.
    // Acquire in the parent scope so every receiver closes before Shell and the database.
    // The setup actor's role projects through the runtime and SpiceDB, independently of
    // opening the listeners. Join its reconcile before the worker or any request starts.
    const { groupOwner, pricingOwner, symmyOwner } = yield* Effect.all(
      {
        actorAccess,
        catalogOwner: startProductOwner({
          artifacts: catalogArtifacts,
          contract: catalog,
          environment,
          moduleKey: catalogKey.secret,
          port: catalogPort,
          prefix: '/catalog-api',
        }),
        groupOwner: startProductOwner({
          artifacts: groupArtifacts,
          contract: group,
          environment,
          port: groupPort,
          prefix: '/price-group-catalog-api',
        }),
        marketOwner: startProductOwner({
          artifacts: marketArtifacts,
          contract: market,
          environment,
          moduleKey: marketKey.secret,
          port: marketPort,
          prefix: '/commerce-market-catalog-api',
        }),
        pricingOwner: startProductOwner({
          artifacts: pricingArtifacts,
          contract: pricing,
          environment,
          moduleKey: pricingKey.secret,
          port: pricingPort,
          prefix: '/pricing-api',
        }),
        symmyOwner: startProductOwner({
          artifacts: symmyArtifacts,
          contract: symmy,
          environment,
          moduleKey: moduleKey.secret,
          port: symmyPort,
          prefix: '/symmy-integration-api',
        }),
      },
      { concurrency: 3 },
    );
    // The route enrolls operations and grant refs, never a list or a price: the admission builds the plan.
    const configuredPlan = yield* Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)({
      items: [
        enrolled('PRICE_GROUP', 'price-list-enrollment', 'INTERNAL_C14_PRICE_LIST_ENROLLMENT', {
          'group-create': { entrypointKey: groupCreateAction, moduleId: groupModuleId, schemaVersion: '1' },
        }),
        enrolled('PRICE', 'price-enrollment', 'INTERNAL_C14_PRICE_ALLOWLIST', {
          'price-define-authority': {
            entrypointKey: definePriceOperation,
            moduleId: pricingModule,
            schemaVersion: '2',
          },
        }),
      ],
      priceSource: internalPricingPriceSource,
      pricingSourceSystem: internalPricingNativeSourceSystem,
      sourceRouteId,
    });
    yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,legal_entity_id,principal_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision,lifecycle_policy)
      values(${routeId},${tenantId},${legalEntityId},${integration.principalId},true,array['INTERNAL_C14'],${yield* encodeRoute(configuredPlan)}::jsonb,${internalPricingRouteSource.mappingVersion},'priceListsBatchUpsert',${internalPricingRouteSource.routeRevision},${yield* encodePolicy(lifecyclePolicy)}::jsonb)`;
    // The prices route enrolls the owner operations it may write with, the read that authorizes a request and the
    // grant refs of a price assertion. It names no price list: the body does, and the route accepts only lists its
    // own source created. Its REVISE reads use the scope of the price list read route above.
    const pricesPlan = yield* Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)({
      items: [
        enrolled('PRICE', 'price-enrollment', 'INTERNAL_C14_PRICE_ALLOWLIST', {
          'group-source-associations-read': {
            entrypointKey: groupAssociationsRead,
            moduleId: groupModuleId,
            schemaVersion: '1',
          },
          'price-define-authority': {
            entrypointKey: definePriceOperation,
            moduleId: pricingModule,
            schemaVersion: '2',
          },
          'price-revise-authority': {
            entrypointKey: revisePriceOperation,
            moduleId: pricingModule,
            schemaVersion: '2',
          },
        }),
      ],
      priceSource: internalPricingPriceSource,
      pricingSourceSystem: internalPricingNativeSourceSystem,
      sourceRouteId,
    });
    yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,legal_entity_id,principal_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision,lifecycle_policy)
      values(${selectedRouteId},${tenantId},${legalEntityId},${integration.principalId},true,array['INTERNAL_C14'],${yield* encodeRoute(pricesPlan)}::jsonb,${internalPricingRouteSource.mappingVersion},'priceListPricesBatch',${internalPricingRouteSource.routeRevision},${yield* encodePolicy(lifecyclePolicy)}::jsonb)`;
    yield* recordSymmyRetentionPolicies(admin, [
      {
        ...lifecyclePolicy,
        governanceLegalEntityId: legalEntityId,
        retentionMs: Duration.toMillis(Duration.minutes(1)),
        routeId,
        targetLegalEntityId: legalEntityId,
        tenantId,
      },
      {
        ...lifecyclePolicy,
        governanceLegalEntityId: legalEntityId,
        retentionMs: Duration.toMillis(Duration.minutes(1)),
        routeId: selectedRouteId,
        targetLegalEntityId: legalEntityId,
        tenantId,
      },
    ]);

    const routeSettings = yield* Schema.decodeUnknownEffect(SymmyRouteSettingsSchema)({
      retentionDays: 30,
      source: { issuerId: 'symmy-akros', sourceNamespace: 'akros-erp' },
    });
    const routeConfiguration = yield* Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)(
      symmyManagedRouteConfiguration(
        { legalEntityId, principalId: integration.principalId, tenantId },
        'productsBatch',
        routeSettings,
      ),
    );
    if (includeProducts) {
      const productRouteId = randomUUID();
      const productPolicy = { policyId: 'AKROS_PRODUCT_BENCH_RETENTION', revision: 'v1' };
      const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
      yield* admin`insert into symmy_integration.job_routes
        (route_id,tenant_id,principal_id,legal_entity_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision,lifecycle_policy)
      values(${productRouteId},${tenantId},${integration.principalId},${legalEntityId},true,array['INTERNAL_C14'],
        ${yield* encodeRoute(routeConfiguration)}::jsonb,'v1','productsBatch','v1',
        ${yield* json(productPolicy)}::jsonb)`;
      yield* recordSymmyRetentionPolicies(admin, [
        {
          ...productPolicy,
          governanceLegalEntityId: legalEntityId,
          retentionMs: Duration.toMillis(Duration.days(30)),
          routeId: productRouteId,
          targetLegalEntityId: legalEntityId,
          tenantId,
        },
      ]);
    }
    const identities = yield* symmyRouteIdentityWorkloads(contracts, [
      { configuration: configuredReadPlan, routeKey: 'priceLists' },
      { configuration: configuredPlan, routeKey: 'priceListsBatchUpsert' },
      { configuration: pricesPlan, routeKey: 'priceListPricesBatch' },
      ...(includeProducts ? [{ configuration: routeConfiguration, routeKey: 'productsBatch' as const }] : []),
    ]);
    yield* bindFixtureWorkloads(admin, {
      legalEntityId,
      principalId: integration.principalId,
      tenantId,
      workloads: identities.integration,
    });
    yield* bindFixtureWorkloads(admin, {
      legalEntityId,
      principalId: systemId,
      tenantId,
      workloads: identities.executor,
    });
    // The worker dispatches to these HTTP receivers; acquire it last so it also stops first.
    const worker = yield* startProductWorker(
      workerArtifact,
      { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_PRICING_ROUTES' },
      moduleKey.secret,
    );
    return {
      admin,
      catalogPort,
      environment,
      firstRecordId,
      groupOwner,
      integration,
      isolated,
      key,
      legalEntityId,
      lifecyclePolicy,
      marketPort,
      moduleKey,
      priceBarrier,
      pricingOwner,
      pricingPort,
      readRouteId,
      routeId,
      secondRecordId,
      selectedRouteId,
      shell,
      snapshot,
      sourceRouteId,
      symmyContract: symmy,
      symmyOwner,
      systemId,
      tenantId,
      worker,
      workerArtifact,
    };
  },
);
