import { randomUUID } from 'node:crypto';

import {
  CreateProductActionAuthenticationProblemSchema,
  CreateProductActionForbiddenProblemSchema,
  CreateProductPayloadSchema,
} from '@app/catalog/api/create-product-action';
import {
  CreateProductRecoveryInvalidProblemSchema,
  CreateProductRecoveryResponseSchema,
} from '@app/catalog/api/create-product-recovery';
import { PriceSourceResultLookupResponseSchema } from '@app/pricing/apis/price-source-result-lookup';
import { PriceDefinitionSchema } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import { ProductActionInvocationIdSchema } from '@app/catalog/domain/product';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import type { OntosModuleDeploymentContract } from '@app/core-runtime';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { bootstrapInternalC14PricingSourceAuthority } from '@app/pricing/testing/c14-source-authority-bootstrap';
import { bootstrapInternalC14PriceInputFacts } from '@app/pricing/testing/c14-price-input-bootstrap';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { SymmyEffectOutcomeSchema, SymmyItemOutcomeSchema } from '@app/shared-contracts/symmy';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { assert, expect, it } from 'effect-rstest';
import {
  Array as EffectArray,
  Config,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Order,
  Queue,
  Redacted,
  Schema,
} from 'effect';
import { FetchHttpClient, HttpBody, HttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { SymmyProductsResponseSchema } from '../../apps/shell-super-app/api/symmy/products-public-contract.ts';
import {
  bootstrapInternalC14SupportedProductPriceFacts,
  makeInternalC14ProductPriceGrant,
} from './support/symmy-c14-product-price-plan.mts';
import { issueSymmyC14RecoveryAssertion } from './support/symmy-c14-product-recovery.mts';
import {
  internalProductSource,
  makeInternalC14ProductBody,
  makeInternalC14ProductRouteTemplate,
  makeInternalC14ReplayBody,
  productRecordId,
  variantRecordId,
} from './support/symmy-c14-product-plan.mts';
import {
  SymmyC14ProductFixtureUnavailable,
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  nativePortList,
  productComposition,
  startProductOwner,
  startProductWorker,
} from './support/symmy-c14-product-runtime.mts';

const workerKey = 'integration.symmy.execute-symmy-job';
const catalogImport = 'commerce.catalog.symmy-product-import';
const catalogRead = 'commerce.catalog.symmy-product-read';
const catalogModule = 'commerce.catalog';
const catalogApp = 'catalog';
const catalogSelectionRead = 'commerce.catalog.selection-evidence.read';
const catalogRecoveryProvider = {
  entrypointKey: 'commerce.catalog.api.create-product-recovery',
  moduleId: catalogModule,
};
const priceWrite = 'commerce.pricing.source-write';
const priceRead = 'commerce.pricing.source-read';
const marketRead = 'commerce.market-catalog.source-read';
const pricingModule = 'commerce.pricing';
const marketApp = 'commerce-market-catalog';
const fixturePurpose = 'implementation-1096-registered-workload-gateway';
const priceOperation = {
  entrypointKey: 'commerce.pricing.define-price',
  moduleId: pricingModule,
  schemaVersion: '2',
};
const createProductAction = 'commerce.catalog.create-product';
const productEffectKey = 'product-create';
/** A product Catalog already holds starts its plan with the binding of its initial Variant. */
const heldProductEffectKey = 'product-bind';
const gtinEffectKey = 'variant-gtin';
const readyProductIdentifier = 'INTERNAL_C14_READY_SOURCE_PRODUCT';
const readyVariantIdentifier = 'INTERNAL_C14_READY_INITIAL_VARIANT';
const readyProductName = 'INTERNAL_C14 explicitly prepared existing source Product';
const gtinWriteWorkload = 'commerce.catalog.symmy-variant-gtin';
const gtinReadWorkload = 'commerce.catalog.symmy-variant-gtin-read';
const gtinRecoveryWorkload = 'commerce.catalog.symmy-variant-gtin-recovery';
const variantFactsWorkload = 'commerce.catalog.symmy-variant-localized-facts';
const variantFactsRecoveryWorkload = 'commerce.catalog.symmy-variant-localized-facts-recovery';
const variantFactsOperation = {
  entrypointKey: 'commerce.catalog.set-variant-localized-facts',
  moduleId: catalogModule,
  schemaVersion: '1',
};
const catalogRecoveryRequirementFor = Effect.fn('InternalC14Product.catalogRecoveryRequirement')(
  function* catalogRecoveryRequirementFor(
    symmy: OntosModuleDeploymentContract,
    provider: { readonly entrypointKey: string; readonly moduleId: string },
  ) {
    const [catalogRecoveryRequirement] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ key: Schema.String })]),
    )(
      (symmy.manifest.requirements?.operations ?? []).filter(
        (requirement) =>
          requirement.entrypointKey === workerKey &&
          requirement.provider.moduleId === provider.moduleId &&
          requirement.provider.entrypointKey === provider.entrypointKey &&
          requirement.provider.schemaVersion === '1',
      ),
    );
    return catalogRecoveryRequirement.key;
  },
);

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);
const receiptSchema = Schema.Struct({
  jobId: SymmyJobStatusResponseSchema.members[0].fields.jobId,
  status: Schema.Literal('queued'),
});
const publicJobStatusSchema = Schema.Struct({
  items: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...SymmyItemOutcomeSchema.fields,
        outcome: Schema.Literals(['accepted', 'partial', 'not_accepted', 'indeterminate']),
      }),
    ),
  ),
  jobId: receiptSchema.fields.jobId,
  status: Schema.Literals([
    'queued',
    'running',
    'blocked',
    'completed_all',
    'completed_partial',
    'completed_none',
    'indeterminate',
  ]),
});
const compiledShellProblemSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  detail: Schema.String,
  status: Schema.Int,
  type: Schema.String,
});
const productReceiptSchema = Schema.Struct({
  _tag: Schema.Literal('ProductCreated'),
  actionInvocationId: ProductActionInvocationIdSchema,
  initialVariantRef: VariantRefSchema,
  productRef: ProductRefSchema,
});
const ledgerSchema = Schema.Struct({
  effect_key: Schema.String,
  outcome: Schema.OptionFromNullOr(SymmyEffectOutcomeSchema),
  owner_invocation_id: Schema.OptionFromNullOr(Schema.String),
  owner_receipt: Schema.OptionFromNullOr(Schema.Unknown),
  resolved_target: Schema.OptionFromNullOr(Schema.Unknown),
  state: Schema.String,
});
type LedgerRow = typeof ledgerSchema.Type;
const hasSettledGtin = (rows: readonly LedgerRow[]) =>
  rows.some((row) => row.effect_key === gtinEffectKey && row.state === 'settled');
const gtinOutcome = (rows: readonly LedgerRow[]) =>
  Option.getOrUndefined(rows.find((row) => row.effect_key === gtinEffectKey)?.outcome ?? Option.none());
const sourceRecordIdSchema = Schema.String.pipe(Schema.brand('SourceRecordId'));
const readProjectionSchema = Schema.Struct({
  count: Schema.Int,
  limit: Schema.Int,
  offset: Schema.Int,
  products: Schema.Array(
    Schema.Struct({
      id: Schema.String.check(Schema.isPattern(/^~c14r1\.[a-zA-Z0-9_-]{43}$/u)),
      product: SymmyProductsResponseSchema.fields.products.value.fields.product,
      sourceRecordId: sourceRecordIdSchema,
      variantSources: Schema.Array(
        Schema.Struct({
          id: Schema.String.check(Schema.isPattern(/^~c14r1\.[a-zA-Z0-9_-]{43}$/u)),
          sourceRecordId: sourceRecordIdSchema,
          variantId: VariantRefSchema.fields.resourceId,
        }),
      ),
    }),
  ),
});

const nativeObservationAttempts = 600;
const nativeObservationIntervalMs = 50;
const observeOwnerResponse = (
  output: Queue.Queue<string>,
  type: 'committed-response-lost' | 'original-response-recovered',
) =>
  Effect.gen(function* actualOwnerResponseTrace() {
    const decode = Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Struct({
          path: Schema.String,
          status: Schema.Int.check(Schema.isBetween({ maximum: 299, minimum: 200 })),
          type: Schema.Literal(type),
        }),
      ),
    );
    for (;;) {
      const event = decode(yield* Queue.take(output));
      if (Option.isSome(event)) {
        return event.value;
      }
    }
  });

const missingVariantResponse =
  (type: Parameters<typeof observeOwnerResponse>[1]) =>
  ([owner, worker, ledger]: readonly [string, string, unknown]) =>
    Effect.fail(
      new SymmyC14ProductFixtureUnavailable({
        message: `No localized Variant fact ${type} witness; owner: ${owner}; worker: ${worker}; ledger: ${JSON.stringify(ledger)}`,
      }),
    );

const observeUntil = <Value, Failure, Requirements>(
  reason: string,
  observe: Effect.Effect<Value, Failure, Requirements>,
  ready: (value: Value) => boolean,
  maximumAttempts = nativeObservationAttempts,
) =>
  Effect.gen(function* observeNativeState() {
    for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
      const value = yield* observe;
      if (ready(value)) {
        return value;
      }
      yield* Effect.sleep(Duration.millis(nativeObservationIntervalMs));
    }
    return yield* new SymmyC14ProductFixtureUnavailable({ message: reason });
  });

const deliveryCheckpointSchema = Schema.Struct({
  attempts_count: Schema.Int,
  latest_attempt: Schema.String,
  latest_start_ms: Schema.Number,
  next_claim_ms: Schema.Number,
  next_delay_ms: Schema.Int,
  status: Schema.String,
});

const readDeliveryCheckpoint = (admin: PgClient.PgClient, deliveryId: string) =>
  admin`
    select d.status, d.attempts_count,
      extract(epoch from deadline.claim_at)::double precision * 1000 as next_claim_ms,
      greatest(0, ceil(extract(epoch from (deadline.claim_at - clock_timestamp())) * 1000))::integer as next_delay_ms,
      extract(epoch from a.started_at)::double precision * 1000 as latest_start_ms,
      case when a.finished_at is null then 'open'
        when a.error_message = 'Outbox Worker lease expired before completion' then 'lease_expired'
        when a.error_message is not null then coalesce(substring(a.error_message from 'symmy_job_worker_[a-z_]+'), 'failed')
        else 'finished'
      end as latest_attempt
    from core.outbox_deliveries d
    cross join lateral (select coalesce(d.claim_expires_at, d.available_at) as claim_at) deadline
    cross join lateral (
      select started_at, finished_at, error_message from core.outbox_attempts
      where outbox_delivery_id=d.outbox_delivery_id order by started_at desc limit 1
    ) a
    where d.outbox_delivery_id=${deliveryId}
  `.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([deliveryCheckpointSchema]))),
    Effect.map((rows) => rows[0]),
  );

const seedProviderHuman = Effect.fn('SymmyC14Product.seedProviderHuman')(function* seedProviderHuman(
  admin: PgClient.PgClient,
  tenantId: string,
  providerUserId: string,
) {
  const principalId = randomUUID();
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name) values(${principalId},${tenantId},'human','active','INTERNAL_C14 actual provider issuer')`;
  yield* admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values(${randomUUID()},${tenantId},${principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','user',${providerUserId},'active')`;
  return { principalId, tenantId };
});
const seedMachine = Effect.fn('SymmyC14Product.seedMachine')(function* seedMachine(
  admin: PgClient.PgClient,
  tenantId: string,
  kind: 'integration' | 'service',
) {
  const principalId = randomUUID();
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name) values(${principalId},${tenantId},${kind},'active','INTERNAL_C14 enrolled machine target')`;
  return { principalId, tenantId };
});
const bindProviderKey = (
  admin: PgClient.PgClient,
  principal: { readonly principalId: string; readonly tenantId: string },
  providerKeyId: string,
) => admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
  values(${randomUUID()},${principal.tenantId},${principal.principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','api_key',${providerKeyId},'active')`;

const readyBody = (prices: readonly Schema.Json[] = []) => ({
  products: [
    {
      name: readyProductName,
      sku: readyProductIdentifier,
      variants: [{ prices, sku: readyVariantIdentifier }],
    },
  ],
});

it.live(
  'INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect',
  () =>
    Effect.scoped(
      Effect.gen(function* actualProductConformance() {
        const [catalogPort, symmyPort, marketPort, pricingPort] = yield* nativePortList(4);
        assert.isDefined(catalogPort);
        assert.isDefined(symmyPort);
        assert.isDefined(marketPort);
        assert.isDefined(pricingPort);
        const { contracts, snapshot } = yield* productComposition({
          catalog: `http://127.0.0.1:${catalogPort}/`,
          'commerce-market-catalog': `http://127.0.0.1:${marketPort}/`,
          pricing: `http://127.0.0.1:${pricingPort}/`,
          'symmy-integration': `http://127.0.0.1:${symmyPort}/`,
        });
        const pricing = contracts.find(({ deployment }) => deployment.appId === 'pricing');
        assert.isOk(pricing);
        const catalog = contracts.find(({ deployment }) => deployment.appId === catalogApp);
        const symmy = contracts.find(({ deployment }) => deployment.appId === 'symmy-integration');
        const market = contracts.find(({ deployment }) => deployment.appId === marketApp);
        assert.isOk(catalog);
        assert.isOk(symmy);
        assert.isOk(market);
        const catalogRecoveryRequirementKey = yield* catalogRecoveryRequirementFor(symmy, catalogRecoveryProvider);
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: fixturePurpose,
        });
        const admin = yield* PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) });
        const shell = yield* makeApiKeyGatewayNativeFixture({
          additionalRelaySources: [
            { sourceAppId: 'party-registry' },
            { sourceAppId: 'commerce-customer-context' },
            { sourceAppId: 'privacy' },
            { sourceAppId: 'pricing' },
          ],
          ownedDatabase: isolated,
          productionGate: true,
          relaySource: { sourceAppId: 'symmy-integration' },
          snapshotJson: yield* encodeProductComposition(snapshot),
        });
        const tenantId = randomUUID();
        const slug = `internal-c14-${tenantId}`;
        yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale) values(${tenantId},'INTERNAL_C14 actual assembled Product fixture',${slug},'active','en')`;
        const issuerHuman = yield* seedProviderHuman(admin, tenantId, shell.providerUserId);
        const integration = yield* seedMachine(admin, tenantId, 'integration');
        assert.isDefined(shell.relaySourceProviderUserId);
        assert.isTrue(shell.relaySourceProviderUserId !== shell.providerUserId);
        const moduleIssuerHuman = yield* seedProviderHuman(admin, tenantId, shell.relaySourceProviderUserId);
        const modulePrincipal = yield* seedMachine(admin, tenantId, 'service');
        const governanceLegalEntityId = randomUUID();
        yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status) values(${governanceLegalEntityId},${tenantId},'INTERNAL_C14 Privacy governance fixture','CZ','INTERNAL_C14','active')`;
        const systemId = randomUUID();
        yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key) values(${systemId},${tenantId},'system','active','INTERNAL_C14 actual enrolled system',${workerKey})`;
        for (const module of snapshot.composition.modules) {
          yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${module.moduleId},'active')`;
        }
        // The modules are active, so the tenant's staff corpus is provisioned as an activation leaves it.
        yield* provisionFixtureStaffSearch({
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          principalId: systemId,
          snapshot,
          tenantId,
        });
        const spiceEnvironment = yield* Config.all({
          SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
          SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
          SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
        });
        yield* grantTestTenantRoleAccess({
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          holders: [
            {
              capabilityKeys: [
                'commerce.catalog.product-unit.create',
                'commerce.catalog.gtin-current.read',
                'commerce.market-catalog.market.create',
                catalogSelectionRead,
                'commerce.pricing.currency-support.read-current',
                'commerce.pricing.currency-support.set',
              ],
              principalId: issuerHuman.principalId,
            },
          ],
          legalEntityIds: [governanceLegalEntityId],
          spiceDb: yield* liveFixtureSpiceDb(spiceEnvironment),
          tenantId,
        });
        for (const [principalId, workload] of [
          [integration.principalId, 'integration.symmy-admit'],
          [integration.principalId, 'integration.symmy-poll'],
          [integration.principalId, catalogImport],
          [integration.principalId, catalogRead],
          [integration.principalId, variantFactsWorkload],
          [integration.principalId, gtinWriteWorkload],
          [integration.principalId, gtinReadWorkload],
          [systemId, workerKey],
          [systemId, catalogImport],
          [systemId, catalogRead],
          [systemId, variantFactsWorkload],
          [systemId, variantFactsRecoveryWorkload],
          [systemId, gtinWriteWorkload],
          [systemId, gtinReadWorkload],
          [systemId, gtinRecoveryWorkload],
          [systemId, priceWrite],
          [systemId, priceRead],
          [integration.principalId, priceWrite],
          [integration.principalId, priceRead],
          [integration.principalId, marketRead],
          [systemId, marketRead],
        ]) {
          yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status) values(${randomUUID()},${randomUUID()},${tenantId},${principalId},${workload},'active')`;
        }
        const key = yield* shell.issueFixtureProviderKey({
          ...integration,
          issuerPrincipalId: issuerHuman.principalId,
        });
        yield* bindProviderKey(admin, integration, key.providerKeyId);
        yield* key.acknowledgeBinding;
        const moduleKey = yield* shell.issueFixtureRelaySourceProviderKey({
          ...modulePrincipal,
          issuerPrincipalId: moduleIssuerHuman.principalId,
        });
        yield* bindProviderKey(admin, modulePrincipal, moduleKey.providerKeyId);
        yield* moduleKey.acknowledgeBinding;
        const deploymentKeys = [moduleKey.secret];
        const relayKeys = new Map<string, Redacted.Redacted>();
        for (const provider of shell.additionalRelaySourceProviderUsers) {
          const human = yield* seedProviderHuman(admin, tenantId, provider.providerUserId);
          const principal = yield* seedMachine(admin, tenantId, 'service');
          const issued = yield* shell.issueFixtureModuleProviderKey({
            ...principal,
            issuerPrincipalId: human.principalId,
            sourceAppId: provider.sourceAppId,
          });
          yield* bindProviderKey(admin, principal, issued.providerKeyId);
          yield* issued.acknowledgeBinding;
          deploymentKeys.push(issued.secret);
          relayKeys.set(provider.sourceAppId, issued.secret);
        }
        const pricingModuleKey = relayKeys.get('pricing');
        assert.isOk(pricingModuleKey);
        const client = yield* HttpClient.HttpClient;
        for (const deploymentKey of deploymentKeys) {
          const refused = yield* client.post(`${shell.baseUrl}/shell-super-app-api/auth/api-key/gateway-context`, {
            body: yield* HttpBody.json({ audience: catalogApp, compositionRevision: snapshot.composition.revision }),
            headers: { 'x-api-key': Redacted.value(deploymentKey) },
          });
          expect(refused.status).toBe(403);
        }
        const sourceRouteId = randomUUID();
        const routeId = randomUUID();
        const proposedUnitId = randomUUID();
        const proposedMarketId = randomUUID();
        const unitRef = {
          moduleId: catalogModule,
          resourceId: proposedUnitId,
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        };
        const configuredPlan = makeInternalC14ProductRouteTemplate({
          marketId: proposedMarketId,
          sourceRouteId,
          unitRef,
        });
        const lifecyclePolicy = { policyId: 'INTERNAL_C14_PRODUCT_RETENTION', revision: 'v1' };
        const json = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
        const configuredJson = yield* Schema.decodeUnknownEffect(Schema.Json)(configuredPlan);
        yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,principal_id,legal_entity_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision,lifecycle_policy)
    values(${routeId},${tenantId},${integration.principalId},${governanceLegalEntityId},true,array['INTERNAL_C14'],${json(configuredJson)}::jsonb,${internalProductSource.mappingVersion},'productsBatch',${internalProductSource.routeRevision},${json(lifecyclePolicy)}::jsonb)`;
        const readPlan = {
          items: [
            {
              effects: [
                {
                  effectKey: 'catalog-source-read',
                  operation: {
                    entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
                    moduleId: catalogModule,
                    schemaVersion: '1',
                  },
                },
              ],
              itemKey: 'source-product-read',
              source: {
                entityKind: 'PRODUCT',
                issuerId: internalProductSource.issuerId,
                sourceNamespace: internalProductSource.namespace,
                sourceRecordId: productRecordId(internalProductSource.productIdentifier),
              },
            },
          ],
          sourceRouteId,
        };
        yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,principal_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision)
    values(${randomUUID()},${tenantId},${integration.principalId},true,array['INTERNAL_C14'],${json(readPlan)}::jsonb,${internalProductSource.mappingVersion},'adminProducts',${internalProductSource.routeRevision})`;
        const policies = json([
          {
            ...lifecyclePolicy,
            governanceLegalEntityId,
            retentionMs: Duration.toMillis(Duration.minutes(1)),
            routeId,
            targetLegalEntityId: null,
            tenantId,
          },
          {
            ...lifecyclePolicy,
            governanceLegalEntityId,
            retentionMs: Duration.toMillis(Duration.minutes(1)),
            routeId,
            targetLegalEntityId: governanceLegalEntityId,
            tenantId,
          },
        ]);
        const environment = {
          APP_ENV_PATH: '/dev/null',
          DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
          DATABASE_URL: isolated.connections.runtime.connectionString,
          ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
          ONTOS_C14_TRACE_PROBLEMS: 'true',
          ONTOS_GATEWAY_ISSUER: shell.issuer,
          ONTOS_GATEWAY_MODULE_API_KEY: Redacted.value(moduleKey.secret),
          ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
          ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
          ONTOS_SYMMY_JOB_RETENTION_POLICIES: policies,
        };
        const fs = yield* FileSystem.FileSystem;
        const faultDirectory = yield* fs.makeTempDirectoryScoped({ prefix: 'INTERNAL_C14_PRODUCT_' });
        const faultMarker = `${faultDirectory}/drop-owner-response`;
        yield* fs.writeFileString(faultMarker, 'INTERNAL_C14 transport fault after native owner commit');
        const catalogArtifacts = yield* buildProductOwner(catalog);
        const symmyArtifacts = yield* buildProductOwner(symmy);
        const marketArtifacts = yield* buildProductOwner(market);
        const pricingArtifacts = yield* buildProductOwner(pricing);
        const catalogReceiver = yield* startProductOwner({
          artifacts: catalogArtifacts,
          contract: catalog,
          environment: { ...environment, ONTOS_C14_RESPONSE_LOSS_MARKER: faultMarker },
          port: catalogPort,
          prefix: '/catalog-api',
        });
        const symmyReceiver = yield* startProductOwner({
          artifacts: symmyArtifacts,
          contract: symmy,
          environment,
          port: symmyPort,
          prefix: '/symmy-integration-api',
        });
        const marketReceiver = yield* startProductOwner({
          artifacts: marketArtifacts,
          contract: market,
          environment,
          port: marketPort,
          prefix: '/commerce-market-catalog-api',
        });
        yield* startProductOwner({
          artifacts: pricingArtifacts,
          contract: pricing,
          environment: { ...environment, ONTOS_GATEWAY_MODULE_API_KEY: Redacted.value(pricingModuleKey) },
          port: pricingPort,
          prefix: '/pricing-api',
        });
        const setupActorKey = yield* shell.issueFixtureSetupActorKey();
        yield* bindProviderKey(admin, issuerHuman, setupActorKey.providerKeyId);
        yield* setupActorKey.acknowledgeBinding;
        const unitSetup = yield* shell.issueFixtureSetupGateway({ audience: catalogApp });
        const marketSetup = yield* shell.issueFixtureSetupGateway({
          audience: marketApp,
          legalEntityId: governanceLegalEntityId,
        });
        const setupFacts = yield* bootstrapInternalC14PriceInputFacts({
          market: {
            authorization: Redacted.make(`Bearer ${marketSetup.token}`),
            options: {
              baseUrl: `http://127.0.0.1:${marketPort}/commerce-market-catalog-api`,
              compositionRevision: snapshot.composition.revision,
              idempotencyKey: 'INTERNAL_C14_NATIVE_MARKET_SETUP',
            },
            payload: {
              channels: ['B2C'],
              effectivePeriod: { startsAt: yield* DateTime.now },
              jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
              lifecycle: 'ACTIVE',
              marketCode: 'INTERNAL_C14_MARKET',
              marketId: proposedMarketId,
              purpose: 'INTERNAL_C14 independent Pricing failure context',
              reason: 'INTERNAL_C14 explicit native fixture Market',
              sellingLegalEntityRef: {
                moduleId: 'core.identity',
                resourceId: governanceLegalEntityId,
                resourceType: 'core.identity.legal-entity',
                tenantId,
              },
              supportedLocales: ['en'],
            },
            requestCorrelation: randomUUID(),
          },
          unit: {
            authorization: Redacted.make(`Bearer ${unitSetup.token}`),
            options: {
              baseUrl: `http://127.0.0.1:${catalogPort}/catalog-api`,
              compositionRevision: snapshot.composition.revision,
              idempotencyKey: 'INTERNAL_C14_NATIVE_UNIT_SETUP',
            },
            payload: {
              code: 'INTERNAL_C14_UNIT',
              evidenceRefs: ['INTERNAL_C14_EXPLICIT_NATIVE_UNIT_SETUP'],
              label: 'Internal fixture whole unit',
              reason: 'INTERNAL_C14 explicit native Unit for independent Pricing failure',
              rule: { rounding: 'HALF_UP', step: '1' },
              unitRef: {
                moduleId: catalogModule,
                resourceId: proposedUnitId,
                resourceType: 'commerce.catalog.product-unit',
                tenantId,
              },
            },
            requestCorrelation: randomUUID(),
          },
        }).pipe(
          Effect.catchTag('InternalC14PriceInputBootstrapUnavailable', (failure) =>
            Effect.all([catalogReceiver.diagnostic, marketReceiver.diagnostic]).pipe(
              Effect.flatMap((diagnostics) =>
                Effect.fail(
                  new SymmyC14ProductFixtureUnavailable({
                    message: `${failure.reason}; actual owner diagnostics: ${diagnostics.join('\n')}`,
                  }),
                ),
              ),
            ),
          ),
        );
        expect(setupFacts.unit.unit.resourceId).toBe(proposedUnitId);
        expect(setupFacts.market.marketRef.resourceId).toBe(proposedMarketId);
        const headers = { 'x-api-key': Redacted.value(key.secret) };
        const payload = makeInternalC14ProductBody();
        const submit = (idempotencyKey = 'INTERNAL_C14_PRODUCT_JOB', body: Schema.Json = payload) =>
          Effect.gen(function* submitProduct() {
            const response = yield* client.post(`${shell.baseUrl}/api/symmy/v1/products/batch`, {
              body: yield* HttpBody.json(body),
              headers: { ...headers, 'idempotency-key': idempotencyKey },
            });
            if (response.status !== 202) {
              const problem = yield* response.json.pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(
                    Schema.Struct({
                      _tag: Schema.optionalKey(Schema.String),
                      code: Schema.optionalKey(Schema.String),
                      detail: Schema.optionalKey(Schema.String),
                      status: Schema.Int,
                    }),
                  ),
                ),
              );
              const encoded = yield* Schema.encodeEffect(
                Schema.fromJsonString(
                  Schema.Struct({
                    _tag: Schema.optionalKey(Schema.String),
                    code: Schema.optionalKey(Schema.String),
                    detail: Schema.optionalKey(Schema.String),
                    status: Schema.Int,
                  }),
                ),
              )(problem);
              return yield* new SymmyC14ProductFixtureUnavailable({
                message: `Actual admission refused (${idempotencyKey}): ${encoded}; Symmy: ${yield* symmyReceiver.diagnostic}`,
              });
            }
            return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
          });
        // The owners the Shell reads before it admits a product batch. A key the route already admitted reads none.
        const ownerReads = Effect.all([catalogReceiver.transcript, marketReceiver.transcript]).pipe(
          Effect.map((transcripts) => transcripts.join('').split('"type":"owner-read"').length - 1),
        );
        const accepted = yield* submit();
        const admissionReads = yield* observeUntil(
          'The first admission was not seen reading an owner',
          ownerReads,
          (count) => count > 0,
        );
        expect(yield* submit()).toEqual(accepted);
        // A receiver reports a read before it answers it; the pause lets a late line of that report arrive.
        yield* Effect.sleep(Duration.seconds(2));
        expect(yield* ownerReads).toBe(admissionReads);
        yield* Effect.scoped(
          Effect.gen(function* pollThroughCompiledShell() {
            const assembledPoll = yield* client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${accepted.jobId}`, {
              headers,
            });
            expect(assembledPoll.status).toBe(200);
            const enrolled = yield* assembledPoll.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(publicJobStatusSchema)),
            );
            expect(enrolled.jobId).toBe(accepted.jobId);
            expect(enrolled.status).toBe('queued');
            const compiled = yield* shell.startCompiledShell();
            expect(compiled.apiPrefix).toBe('/shell-super-app-api');
            const compiledPoll = yield* client.get(`${compiled.origin}/api/symmy/v1/jobs/${accepted.jobId}`, {
              headers,
            });
            if (compiledPoll.status !== 200) {
              const problem = yield* compiledPoll.json.pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(compiledShellProblemSchema)),
              );
              return yield* new SymmyC14ProductFixtureUnavailable({
                message: `Compiled Shell poll failed: ${JSON.stringify(problem)}; trace: ${(yield* compiled.diagnostics).join(', ')}`,
              });
            }
            expect(
              yield* compiledPoll.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(publicJobStatusSchema))),
            ).toEqual(enrolled);
            return yield* Effect.logInfo('Compiled Shell returned the enrolled Symmy job', { status: enrolled.status });
          }),
        ).pipe(Effect.when(Config.Boolean('ONTOS_C14_COMPILED_SHELL_SMOKE').pipe(Config.withDefault(false))));
        const workerArtifact = yield* buildProductWorker(symmy);
        const firstWorker = yield* startProductWorker(workerArtifact, {
          ...environment,
          ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_PRODUCT_FIRST_PROCESS',
        });
        const ledgerFor = (jobId: string) =>
          admin`select effect_key,outcome,owner_invocation_id,owner_receipt,resolved_effect #> '{ref,originalTarget}' as resolved_target,state from symmy_integration.job_effects where job_id=${jobId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ledgerSchema))),
          );
        yield* observeUntil(
          'The real Catalog committed response was not recorded as uncertain',
          ledgerFor(accepted.jobId),
          (rows) => rows.some((row) => row.effect_key === productEffectKey && row.state === 'indeterminate'),
        ).pipe(
          Effect.catchTag('SymmyC14ProductFixtureUnavailable', (failure) =>
            firstWorker.diagnostic.pipe(
              Effect.flatMap((diagnostic) =>
                Effect.fail(
                  new SymmyC14ProductFixtureUnavailable({ message: `${failure.message}; worker: ${diagnostic}` }),
                ),
              ),
            ),
          ),
        );
        const committedLoss = yield* observeOwnerResponse(catalogReceiver.output, 'committed-response-lost').pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(30),
            orElse: () =>
              Effect.all([catalogReceiver.diagnostic, firstWorker.diagnostic]).pipe(
                Effect.flatMap((diagnostics) =>
                  Effect.fail(
                    new SymmyC14ProductFixtureUnavailable({
                      message: `No actual owner commit/lost-response witness; ${diagnostics.join('\n')}`,
                    }),
                  ),
                ),
              ),
          }),
        );
        expect(committedLoss.path).toBe('/catalog-api/catalog/actions/create-product');
        yield* firstWorker.child.kill();
        yield* firstWorker.child.exitCode;
        const [countAfterLoss] = yield* admin<{
          products: number;
          variants: number;
        }>`select (select count(*)::integer from catalog.products where tenant_id=${tenantId}) as products,(select count(*)::integer from catalog.product_variants where tenant_id=${tenantId}) as variants`;
        expect(countAfterLoss).toEqual({ products: 1, variants: 1 });
        const deliveryFor = (jobId: string) =>
          admin`
          select d.outbox_delivery_id as delivery_id from core.outbox_deliveries d
          join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
          join core.domain_events e on e.domain_event_id=m.domain_event_id and e.tenant_id=m.tenant_id
          join symmy_integration.import_jobs j on j.admission_invocation_id=e.action_invocation_id and j.tenant_id=e.tenant_id
          where j.tenant_id=${tenantId} and j.job_id=${jobId} and d.worker_key=${workerKey}
            and d.consumer_module_key='integration.symmy' and m.producer_module_key='integration.symmy'
        `.pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Tuple([Schema.Struct({ delivery_id: Schema.String.check(Schema.isUUID()) })]),
              ),
            ),
            Effect.map((rows) => rows[0].delivery_id),
          );
        const originalDeliveryId = yield* deliveryFor(accepted.jobId);
        const beforeRestart = yield* readDeliveryCheckpoint(admin, originalDeliveryId);
        expect(['pending', 'processing']).toContain(beforeRestart.status);
        expect(beforeRestart.next_delay_ms).toBeLessThanOrEqual(30_000);
        yield* fs.remove(faultMarker);
        const restarted = yield* startProductWorker(workerArtifact, {
          ...environment,
          ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_PRODUCT_RESTARTED_PROCESS',
        });
        const completed = yield* observeUntil(
          'The restarted actual worker did not settle the Product dependency graph',
          ledgerFor(accepted.jobId),
          (rows) => rows.length === 4 && rows.every((row) => row.state === 'settled'),
          nativeObservationAttempts + Math.ceil(beforeRestart.next_delay_ms / nativeObservationIntervalMs),
        ).pipe(
          Effect.catchTag('SymmyC14ProductFixtureUnavailable', (failure) =>
            Effect.all([
              restarted.diagnostic,
              readDeliveryCheckpoint(admin, originalDeliveryId),
              ledgerFor(accepted.jobId).pipe(
                Effect.map((rows) => rows.map(({ effect_key, state }) => ({ effect_key, state }))),
              ),
            ]).pipe(
              Effect.flatMap(([diagnostic, delivery, effects]) =>
                Effect.fail(
                  new SymmyC14ProductFixtureUnavailable({
                    message: `${failure.message}; worker: ${diagnostic}; delivery: ${JSON.stringify(delivery)}; effects: ${JSON.stringify(effects)}`,
                  }),
                ),
              ),
            ),
          ),
        );
        const afterRestart = yield* readDeliveryCheckpoint(admin, originalDeliveryId);
        expect(afterRestart.attempts_count).toBeGreaterThan(beforeRestart.attempts_count);
        expect(afterRestart.latest_start_ms).toBeGreaterThanOrEqual(beforeRestart.next_claim_ms);
        const productEffect = completed.find(({ effect_key }) => effect_key === productEffectKey);
        const variantEffect = completed.find(({ effect_key }) => effect_key === 'variant-create');
        const factsEffect = completed.find(({ effect_key }) => effect_key === 'variant-facts-0');
        const priceEffect = completed.find(({ effect_key }) => effect_key === 'price-define');
        assert.isOk(productEffect);
        assert.isOk(variantEffect);
        assert.isOk(factsEffect);
        assert.isOk(priceEffect);
        assert.isTrue(Option.isSome(productEffect.owner_receipt));
        const originalReceipt = yield* Schema.decodeUnknownEffect(productReceiptSchema)(
          Option.getOrThrow(productEffect.owner_receipt),
        );
        expect(Option.getOrThrow(variantEffect.resolved_target)).toEqual(originalReceipt.productRef);
        expect(Option.getOrThrow(factsEffect.outcome)).toMatchObject({ status: 'accepted_change' });
        // This category-free Product recovery case is not a Pricing success claim. Pricing decides the linked
        // Product/Variant, which lacks Category evidence and a source authority grant for that exact identity.
        expect(Option.getOrThrow(priceEffect.outcome).status).not.toMatch(/^accepted/u);
        expect(completed.some(({ effect_key }) => effect_key.startsWith('category-assign-'))).toBe(false);
        const [pricePlanned] = yield* admin<{
          selection: unknown;
        }>`select resolved_effect #> '{intent,payload,identityKey,catalogSelection}' as selection from symmy_integration.job_effects where job_id=${accepted.jobId} and effect_key='price-define'`;
        expect(pricePlanned?.selection).toEqual({
          productRef: originalReceipt.productRef,
          variantRef: originalReceipt.initialVariantRef,
        });
        const [countAfterRecovery] = yield* admin<{
          products: number;
          variants: number;
        }>`select (select count(*)::integer from catalog.products where tenant_id=${tenantId}) as products,(select count(*)::integer from catalog.product_variants where tenant_id=${tenantId}) as variants`;
        expect(countAfterRecovery).toEqual({ products: 1, variants: 2 });
        const statusResponse = yield* client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${accepted.jobId}`, { headers });
        expect(statusResponse.status).toBe(200);
        const status = yield* statusResponse.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(publicJobStatusSchema)),
        );
        expect(status.status).toBe('completed_partial');
        const unsupported = (status.items ?? [])
          .flatMap((item) => item.effects)
          .filter((effect) => effect.status === 'unsupported');
        expect(unsupported).toHaveLength(2);
        expect(unsupported.map(({ branchKind }) => branchKind)).toEqual(
          expect.arrayContaining(['VariantUpdateHint', 'DescriptiveHint']),
        );
        const [forbiddenCalls] = yield* admin<{
          count: number;
        }>`select count(*)::integer as count from core.action_invocations where tenant_id=${tenantId} and (action_key like 'tax.%' or action_key like 'commerce.tax.%' or action_key like 'commerce.assortment.%')`;
        expect(forbiddenCalls?.count).toBe(0);
        const exported = yield* client.get(`${shell.baseUrl}/api/symmy/v1/admin/products`, { headers });
        expect(exported.status).toBe(200);
        const readback = yield* exported.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(readProjectionSchema)));
        expect(readback.products).toHaveLength(1);
        const product = readback.products.find(
          (item) => item.sourceRecordId === productRecordId(internalProductSource.productIdentifier),
        );
        assert.isOk(product);
        expect(product.id).not.toBe(productRecordId(internalProductSource.productIdentifier));
        expect(product.product.productId).toBe(originalReceipt.productRef.resourceId);
        expect(product.product.variants).toHaveLength(2);
        expect(product.product.variants.every(({ productId }) => productId === product.product.productId)).toBe(true);
        expect(
          EffectArray.sort(
            product.variantSources.map(({ sourceRecordId }) => sourceRecordId),
            Order.String,
          ),
        ).toEqual(
          EffectArray.sort(
            [
              variantRecordId(internalProductSource.initialVariantIdentifier),
              variantRecordId(internalProductSource.additionalVariantIdentifier),
            ],
            Order.String,
          ),
        );
        const variantFactJobId = yield* Effect.gen(function* proveExistingVariantFacts() {
          const variantSource = product.variantSources.find(
            ({ sourceRecordId }) =>
              sourceRecordId === variantRecordId(internalProductSource.additionalVariantIdentifier),
          );
          assert.isOk(variantSource);
          const sourceVariant = product.product.variants.find(({ variantId }) => variantId === variantSource.variantId);
          assert.isOk(sourceVariant);
          const name = 'INTERNAL_C14 qualified existing Variant name';
          const variantFactInvocations = admin`select action_invocation_id as "invocationId",status from core.action_invocations
    where tenant_id=${tenantId} and action_key=${variantFactsOperation.entrypointKey}`;
          yield* catalogReceiver.child.kill();
          yield* catalogReceiver.child.exitCode;
          yield* fs.writeFileString(faultMarker, 'INTERNAL_C14 transport fault after localized Variant fact commit');
          const variantFactsReceiver = yield* startProductOwner({
            artifacts: catalogArtifacts,
            contract: catalog,
            environment: {
              ...environment,
              ONTOS_C14_RESPONSE_LOSS_MARKER: faultMarker,
              ONTOS_C14_RESPONSE_LOSS_OPERATION: 'catalog-set-variant-localized-facts',
            },
            port: catalogPort,
            prefix: '/catalog-api',
          });
          const variantWrite = yield* submit(
            'INTERNAL_C14_EXISTING_VARIANT_LOCALIZED_FACTS',
            makeInternalC14ReplayBody([
              {
                localized: [{ locale: 'cs', name }],
                sku: internalProductSource.additionalVariantIdentifier,
              },
            ]),
          );
          const observeVariantResponse = (type: Parameters<typeof observeOwnerResponse>[1]) =>
            observeOwnerResponse(variantFactsReceiver.output, type).pipe(
              Effect.timeoutOrElse({
                duration: Duration.seconds(30),
                orElse: () =>
                  Effect.all([
                    variantFactsReceiver.diagnostic,
                    restarted.diagnostic,
                    ledgerFor(variantWrite.jobId),
                  ]).pipe(Effect.flatMap(missingVariantResponse(type))),
              }),
            );
          const variantLostResponse = yield* observeVariantResponse('committed-response-lost');
          expect(variantLostResponse.path).toBe('/catalog-api/catalog/actions/set-variant-localized-facts');
          yield* fs.remove(faultMarker);
          const variantRecoveredResponse = yield* observeVariantResponse('original-response-recovered');
          expect(variantRecoveredResponse.path).toBe('/catalog-api/reads/set-variant-localized-facts-recovery');
          const variantEffects = yield* observeUntil(
            'The original localized Variant fact did not recover after its response was lost',
            ledgerFor(variantWrite.jobId),
            (rows) => rows.length === 2 && rows.every((row) => row.state === 'settled'),
          );
          const variantFactEffect = variantEffects.find(({ effect_key }) => effect_key === 'variant-facts-0');
          assert.isDefined(variantFactEffect);
          expect(Option.getOrThrow(variantFactEffect.outcome)).toMatchObject({ status: 'accepted_change' });
          expect(yield* variantFactInvocations).toContainEqual({
            invocationId: Option.getOrThrow(variantFactEffect.owner_invocation_id),
            status: 'succeeded',
          });
          expect(
            yield* admin`select variant_id as "variantId",locale,current_revision as revision,name
    from catalog.variant_localized_facts where tenant_id=${tenantId}`,
          ).toContainEqual({ locale: 'cs', name, revision: 1, variantId: sourceVariant.variantId });
          return variantWrite.jobId;
        });
        expect(yield* submit()).toEqual(accepted);
        // Both cards are sent: a card a product row no longer lists is retired.
        const semanticReplay = yield* submit(
          'INTERNAL_C14_NEW_CORE_SAME_PRODUCT',
          makeInternalC14ReplayBody([{ sku: internalProductSource.additionalVariantIdentifier }]),
        );
        const replayEffects = yield* observeUntil(
          'A second native Core invocation did not settle the same qualified Product source',
          ledgerFor(semanticReplay.jobId),
          (rows) => rows.length === 1 && rows.every((row) => row.state === 'settled'),
        );
        const replayEffect = replayEffects.find((row) => row.effect_key === heldProductEffectKey);
        assert.isOk(replayEffect);
        const originalInvocationId = Option.getOrThrow(productEffect.owner_invocation_id);
        const replayInvocationId = Option.getOrThrow(replayEffect.owner_invocation_id);
        expect(replayInvocationId).not.toBe(originalInvocationId);
        // A separate completed source-create is explicitly prepared BEFORE the same-product replay/Price job.
        // This case never claims that a newly created DRAFT/WIP Product becomes ready automatically.
        const readyPreparationJob = yield* submit('INTERNAL_C14_READY_PRODUCT_PREPARATION', readyBody());
        const [readyCreationEffect] = yield* observeUntil(
          'The actual preparation source Product did not settle',
          ledgerFor(readyPreparationJob.jobId),
          (rows) => rows.length === 1 && rows.every((row) => row.state === 'settled'),
        ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.toType(ledgerSchema)]))));
        const readyCreated = yield* Schema.decodeUnknownEffect(productReceiptSchema)(
          Option.getOrThrow(readyCreationEffect.owner_receipt),
        );
        const readySourceResponse = yield* client.get(`${shell.baseUrl}/api/symmy/v1/admin/products`, { headers });
        expect(readySourceResponse.status).toBe(200);
        const readySourceReadback = yield* readySourceResponse.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(readProjectionSchema)),
        );
        const [readySourceProduct] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([readProjectionSchema.fields.products.value]),
        )(
          readySourceReadback.products.filter(
            (item) => item.sourceRecordId === productRecordId(readyProductIdentifier),
          ),
        );
        expect(readySourceProduct.product.lifecycle).toBe('DRAFT');
        expect(readySourceProduct.product.variants).toHaveLength(1);
        expect(readySourceProduct.product.variants.map((variant) => variant.lifecycle)).toEqual(['WORK_IN_PROGRESS']);
        // Paging, q and fields over the two source Products now present, in ascending source record order.
        const sourceKeys = EffectArray.sort(
          [productRecordId(internalProductSource.productIdentifier), productRecordId(readyProductIdentifier)],
          Order.String,
        );
        const readPage = (query: string) =>
          client.get(`${shell.baseUrl}/api/symmy/v1/admin/products${query}`, { headers }).pipe(
            Effect.flatMap((response) => response.json),
            Effect.flatMap(Schema.decodeUnknownEffect(readProjectionSchema)),
          );
        expect(readySourceReadback).toMatchObject({ count: 2, limit: 50, offset: 0 });
        expect(readySourceReadback.products.map((item) => item.sourceRecordId)).toEqual(sourceKeys);
        const secondPage = yield* readPage('?limit=1&offset=1');
        expect(secondPage).toMatchObject({ count: 2, limit: 1, offset: 1 });
        expect(secondPage.products.map((item) => item.sourceRecordId)).toEqual([sourceKeys[1]]);
        const pastTheEnd = yield* readPage('?offset=2');
        expect(pastTheEnd).toMatchObject({ count: 2, offset: 2, products: [] });
        const byName = yield* readPage('?q=NATIVE%20product');
        expect(byName.count).toBe(1);
        expect(byName.products.map((item) => item.sourceRecordId)).toEqual([
          productRecordId(internalProductSource.productIdentifier),
        ]);
        const byOtherName = yield* readPage('?q=%20Prepared%20');
        expect(byOtherName.count).toBe(1);
        expect(byOtherName.products.map((item) => item.sourceRecordId)).toEqual([
          productRecordId(readyProductIdentifier),
        ]);
        const pagedMatches = yield* readPage('?q=product&limit=1&offset=1');
        expect(pagedMatches).toMatchObject({ count: 2, offset: 1 });
        expect(pagedMatches.products.map((item) => item.sourceRecordId)).toEqual([sourceKeys[1]]);
        // `%` is an ordinary character: no source Product has one, so it is no wildcard.
        expect(yield* readPage('?q=%25')).toMatchObject({ count: 0, products: [] });
        const idAndSourceOnly = yield* client
          .get(`${shell.baseUrl}/api/symmy/v1/admin/products?fields=sourceRecordId`, { headers })
          .pipe(
            Effect.flatMap((response) => response.json),
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Struct({
                  count: Schema.Int,
                  limit: Schema.Int,
                  offset: Schema.Int,
                  products: Schema.Array(Schema.Struct({ id: Schema.String, sourceRecordId: sourceRecordIdSchema })),
                }),
                { onExcessProperty: 'error' },
              ),
            ),
          );
        expect(idAndSourceOnly.products.map((item) => item.sourceRecordId)).toEqual(sourceKeys);
        const rejected = yield* client.get(
          `${shell.baseUrl}/api/symmy/v1/admin/products?afterRecordId=${sourceKeys[0]}`,
          {
            headers,
          },
        );
        expect(rejected.status).toBe(400);
        const readiness = yield* bootstrapInternalC14SupportedProductPriceFacts({
          catalogReadiness: {
            expectedProductRevision: 1,
            expectedUnitRule: setupFacts.unit.ruleRevision,
            expectedVariantRevision: 1,
            fixtureFacts: {
              categoryName: 'INTERNAL_C14 supported Price category',
              divisible: false,
              locale: 'en',
              localizedName: 'INTERNAL_C14 explicitly ready existing source Product',
              structuredAttributesRequired: false,
              variantAxesRequired: false,
            },
            operatorPrincipalId: issuerHuman.principalId,
            operatorProviderUserId: shell.providerUserId,
            originalCreateInvocationId: readyCreated.actionInvocationId,
            ownedDatabase: isolated,
            productRef: readyCreated.productRef,
            purpose: fixturePurpose,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
            tenantId,
            variantRef: readyCreated.initialVariantRef,
          },
          catalogUrl: `http://127.0.0.1:${catalogPort}/catalog-api`,
          compositionRevision: snapshot.composition.revision,
          pricingUrl: `http://127.0.0.1:${pricingPort}/pricing-api`,
          shell,
          tenantId,
        });
        expect(readiness.selection).toEqual({
          productRef: readyCreated.productRef,
          variantRef: readyCreated.initialVariantRef,
        });
        // The target was made ACTIVE through Catalog's native readiness operations above. A replay of its
        // enrolled source identity must attach the GTIN to that actual receipt, not a newly planned UUID.
        const gtinCode = '4006381333931';
        const gtinEffectiveAt = '2026-01-01T00:00:00Z';
        const gtinProduct = {
          name: readyProductName,
          sku: readyProductIdentifier,
          variants: [
            {
              gtin: { code: gtinCode, effectiveAt: gtinEffectiveAt },
              sku: readyVariantIdentifier,
            },
          ],
        };
        const gtinBody = { products: [gtinProduct] };
        const gtinProbeJobIds: string[] = [];
        const gtinJob = yield* submit('INTERNAL_C14_VARIANT_GTIN', gtinBody);
        gtinProbeJobIds.push(gtinJob.jobId);
        const gtinLedger = yield* observeUntil(
          'The GTIN owner effect did not settle',
          ledgerFor(gtinJob.jobId),
          hasSettledGtin,
        );
        expect(gtinOutcome(gtinLedger)).toMatchObject({ status: 'accepted_change' });
        const gtinReader = yield* shell.issueFixtureSetupGateway({
          audience: catalogApp,
          legalEntityId: governanceLegalEntityId,
        });
        const gtinRead = yield* client.post(`http://127.0.0.1:${catalogPort}/catalog-api/reads/gtin-current`, {
          body: yield* HttpBody.json({ code: gtinCode }),
          headers: {
            authorization: `Bearer ${gtinReader.token}`,
            'x-correlation-id': randomUUID(),
            'x-ontos-composition-revision': snapshot.composition.revision,
          },
        });
        expect(gtinRead.status).toBe(200);
        const actualGtinCurrent = yield* gtinRead.json;
        expect(actualGtinCurrent).toMatchObject({
          code: gtinCode,
          revision: 1,
          state: 'CONFIRMED',
          target: { kind: 'VARIANT', tenantId, variantId: readiness.selection.variantRef.resourceId },
          targetEligible: true,
        });
        const replayGtin = yield* submit('INTERNAL_C14_VARIANT_GTIN_REPLAY', gtinBody);
        gtinProbeJobIds.push(replayGtin.jobId);
        const replayLedger = yield* observeUntil(
          'The GTIN replay did not settle',
          ledgerFor(replayGtin.jobId),
          hasSettledGtin,
        );
        expect(gtinOutcome(replayLedger)).toMatchObject({ status: 'accepted_no_change' });
        expect(yield* submit('INTERNAL_C14_VARIANT_GTIN', gtinBody)).toEqual(gtinJob);
        const otherVariant = {
          gtin: { code: gtinCode, effectiveAt: gtinEffectiveAt },
          sku: internalProductSource.initialVariantIdentifier,
        };
        // Both cards are sent: a card a product row no longer lists is retired.
        const additionalCard = { sku: internalProductSource.additionalVariantIdentifier };
        const otherTarget = {
          name: 'INTERNAL_C14 native Product',
          sku: internalProductSource.productIdentifier,
          variants: [otherVariant, additionalCard],
        };
        const otherTargetBody = { products: [otherTarget] };
        const conflictJob = yield* submit('INTERNAL_C14_VARIANT_GTIN_CONFLICT', otherTargetBody);
        gtinProbeJobIds.push(conflictJob.jobId);
        const conflictLedger = yield* observeUntil(
          'The GTIN conflict did not settle',
          ledgerFor(conflictJob.jobId),
          hasSettledGtin,
        );
        expect(gtinOutcome(conflictLedger)).toMatchObject({ status: 'conflict' });
        const draftBody = {
          products: [
            {
              ...otherTarget,
              variants: [{ ...otherVariant, gtin: { code: '96385074', effectiveAt: gtinEffectiveAt } }, additionalCard],
            },
          ],
        };
        const draftJob = yield* submit('INTERNAL_C14_VARIANT_GTIN_DRAFT', draftBody);
        gtinProbeJobIds.push(draftJob.jobId);
        const draftLedger = yield* observeUntil(
          'The draft GTIN did not settle',
          ledgerFor(draftJob.jobId),
          hasSettledGtin,
        );
        expect(gtinOutcome(draftLedger)).toMatchObject({ status: 'unresolved' });
        const draftGtinReader = yield* shell.issueFixtureSetupGateway({
          audience: catalogApp,
          legalEntityId: governanceLegalEntityId,
        });
        const draftRead = yield* client.post(`http://127.0.0.1:${catalogPort}/catalog-api/reads/gtin-current`, {
          body: yield* HttpBody.json({ code: '96385074' }),
          headers: {
            authorization: `Bearer ${draftGtinReader.token}`,
            'x-correlation-id': randomUUID(),
            'x-ontos-composition-revision': snapshot.composition.revision,
          },
        });
        expect(draftRead.status).toBe(404);
        const [draftState] = yield* admin<{ product_state: string; variant_state: string }>`
          select p.lifecycle_state as product_state, v.lifecycle_state as variant_state
          from catalog.products p join catalog.product_variants v on v.tenant_id=p.tenant_id and v.product_id=p.product_id
          where p.tenant_id=${tenantId} and p.product_id=${originalReceipt.productRef.resourceId}
            and v.variant_id=${originalReceipt.initialVariantRef.resourceId}`;
        expect(draftState).toEqual({ product_state: 'DRAFT', variant_state: 'WORK_IN_PROGRESS' });
        const nativeGtinCalls = () =>
          admin<{ count: number }>`select count(*)::integer as count from core.action_invocations
          where tenant_id=${tenantId} and action_key='commerce.catalog.confirm-gtin'`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ count: Schema.Int })]))),
            Effect.map((rows) => rows[0].count),
          );
        for (const [caseName, code] of [
          ['BAD_CHECKSUM', '4006381333932'],
          ['SEVEN_DIGITS', '1234567'],
          ['NUL', '\u0000'],
          ['LONE_SURROGATE', '\uD800'],
        ]) {
          assert.isDefined(caseName);
          assert.isDefined(code);
          const callsBefore = yield* nativeGtinCalls();
          const invalidJob = yield* submit(`INTERNAL_C14_VARIANT_GTIN_${caseName}`, {
            products: [
              {
                ...gtinProduct,
                variants: [
                  {
                    gtin: { code, effectiveAt: gtinEffectiveAt },
                    sku: readyVariantIdentifier,
                  },
                ],
              },
            ],
          });
          gtinProbeJobIds.push(invalidJob.jobId);
          const invalidLedger = yield* observeUntil(
            `The ${caseName} GTIN did not settle`,
            ledgerFor(invalidJob.jobId),
            hasSettledGtin,
          );
          expect(gtinOutcome(invalidLedger)).toMatchObject({ status: 'invalid' });
          const [invalidEffect] = yield* admin<{
            candidate_json: string;
            no_auth_context: boolean;
            no_executor: boolean;
            no_invocation: boolean;
            no_receipt: boolean;
            no_request_hash: boolean;
            no_resolution: boolean;
          }>`
            select owner_invocation_id is null as no_invocation, owner_receipt is null as no_receipt,
              owner_executor_principal_id is null as no_executor, owner_request_hash is null as no_request_hash,
              owner_auth_context_ref is null as no_auth_context,
              resolved_effect is null as no_resolution, effect#>>'{intent,request,payload,candidateJson}' as candidate_json
            from symmy_integration.job_effects where tenant_id=${tenantId} and job_id=${invalidJob.jobId} and effect_key=${gtinEffectKey}`;
          expect(invalidEffect).toEqual({
            candidate_json: JSON.stringify(code),
            no_auth_context: true,
            no_executor: true,
            no_invocation: true,
            no_receipt: true,
            no_request_hash: true,
            no_resolution: true,
          });
          const callsAfter = yield* nativeGtinCalls();
          expect(callsAfter).toBe(callsBefore);
          // Compare safe JSON text: binding a raw NUL as a PostgreSQL text parameter would itself be invalid.
          const [physical] = yield* admin<{
            count: number;
          }>`select count(*)::integer as count from catalog.commercial_gtin_assignments
            where tenant_id=${tenantId} and to_jsonb(gtin)::text=${JSON.stringify(code)}`;
          expect(physical?.count).toBe(0);
          const invalidStatus = yield* observeUntil(
            `The ${caseName} invalid GTIN public job status did not reach a terminal result`,
            Effect.gen(function* readInvalidPublicStatus() {
              const response = yield* client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${invalidJob.jobId}`, { headers });
              expect(response.status).toBe(200);
              return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(publicJobStatusSchema)));
            }),
            (publicStatus) => publicStatus.status === 'completed_partial' || publicStatus.status === 'completed_none',
          );
          expect(['completed_partial', 'completed_none']).toContain(invalidStatus.status);
          expect(invalidStatus.items?.flatMap((item) => item.effects)).toEqual(
            expect.arrayContaining([expect.objectContaining({ owner: catalogModule, status: 'invalid' })]),
          );
          if (caseName === 'BAD_CHECKSUM') {
            const absentGtinReader = yield* shell.issueFixtureSetupGateway({
              audience: catalogApp,
              legalEntityId: governanceLegalEntityId,
            });
            const invalidRead = yield* client.post(`http://127.0.0.1:${catalogPort}/catalog-api/reads/gtin-current`, {
              body: yield* HttpBody.json({ code }),
              headers: {
                authorization: `Bearer ${absentGtinReader.token}`,
                'x-correlation-id': randomUUID(),
                'x-ontos-composition-revision': snapshot.composition.revision,
              },
            });
            expect(invalidRead.status).toBe(404);
          }
          yield* Effect.logInfo('Native public GTIN candidate settled invalid without owner dispatch', {
            caseName,
            effect: invalidEffect,
            gtinOutcome: gtinOutcome(invalidLedger),
            nativeCallsAfter: callsAfter,
            nativeCallsBefore: callsBefore,
            physicalAssignments: physical?.count,
            publicJobStatus: invalidStatus.status,
          });
        }
        yield* Effect.logInfo('Native GTIN Current and independent replay retain the exact ACTIVE Variant', {
          current: actualGtinCurrent,
          draftTarget: gtinOutcome(draftLedger),
          httpStatus: gtinRead.status,
          otherTarget: gtinOutcome(conflictLedger),
          replay: gtinOutcome(replayLedger),
        });
        const priceAt = DateTime.formatIso(yield* DateTime.now);
        const priceGrant = yield* makeInternalC14ProductPriceGrant({
          effectiveFrom: priceAt,
          exactIdentityKey: {
            catalogSelection: readiness.selection,
            commercialScope: {
              channelId: 'B2C',
              marketId: setupFacts.market.marketRef.resourceId,
              sellingLegalEntityId: governanceLegalEntityId,
            },
            currencyCode: 'CZK',
            priceGroupSelector: { kind: 'NO_GROUP' },
            unitBasis: { quantity: '1', unitRef: setupFacts.unit.unit },
          },
          marketId: setupFacts.market.marketRef.resourceId,
          unitRef,
          verifiedAt: priceAt,
        });
        expect(
          yield* bootstrapInternalC14PricingSourceAuthority({
            grant: priceGrant,
            legalEntityId: governanceLegalEntityId,
            operatorPrincipalId: issuerHuman.principalId,
            operatorProviderUserId: shell.providerUserId,
            ownedDatabase: isolated,
            purpose: fixturePurpose,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
            tenantId,
          }),
        ).toEqual({ outcome: 'STORED' });
        // The grant is already verified at real NOW above. Only the original business date is future.
        const [future] = yield* admin<{ define_calls: number; due_at: string; due_ms: number }>`
          with deadline as (select date_trunc('milliseconds',clock_timestamp()) + interval '15 seconds' as due)
          select to_char(due at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as due_at,
            (extract(epoch from due) * 1000)::double precision as due_ms,
            (select count(*)::integer from core.action_invocations where tenant_id=${tenantId}
              and legal_entity_id=${governanceLegalEntityId} and action_key=${priceOperation.entrypointKey}) as define_calls
          from deadline`;
        assert.isDefined(future);
        const supportedPayload = readyBody([{ amount: '25', currencyCode: 'CZK', effectiveFrom: future.due_at }]);
        const supportedJob = yield* submit('INTERNAL_C14_READY_SOURCE_AND_PRICE', supportedPayload);
        const futureObservationSchema = Schema.Struct({
          attempt_error: Schema.OptionFromNullOr(Schema.String),
          attempt_finished: Schema.Boolean,
          available_ms: Schema.OptionFromNullOr(Schema.Number),
          db_now_ms: Schema.Number,
          define_calls: Schema.Int,
          delivery_id: Schema.OptionFromNullOr(Schema.String),
          delivery_status: Schema.OptionFromNullOr(Schema.String),
          no_pins: Schema.Boolean,
          prices: Schema.Int,
          state: Schema.String,
        });
        const observeFuturePrice = admin`
          select (extract(epoch from clock_timestamp()) * 1000)::double precision as db_now_ms,
            d.outbox_delivery_id as delivery_id,d.status as delivery_status,
            (extract(epoch from d.available_at) * 1000)::double precision as available_ms,
            a.error_message as attempt_error,a.finished_at is not null as attempt_finished,e.state,
            e.owner_invocation_id is null and e.owner_receipt is null and e.resolved_effect is null
              and e.owner_executor_principal_id is null and e.owner_request_hash is null
              and e.owner_auth_context_ref is null as no_pins,
            (select count(*)::integer from pricing.prices where tenant_id=${tenantId} and legal_entity_id=${governanceLegalEntityId}) as prices,
            (select count(*)::integer from core.action_invocations where tenant_id=${tenantId}
              and legal_entity_id=${governanceLegalEntityId} and action_key=${priceOperation.entrypointKey}) as define_calls
          from symmy_integration.job_effects e
          join symmy_integration.import_jobs j on j.tenant_id=e.tenant_id and j.job_id=e.job_id
          left join lateral (
            select delivery.* from core.outbox_deliveries delivery
            join core.outbox_messages m on m.outbox_message_id=delivery.outbox_message_id
            join core.domain_events event on event.domain_event_id=m.domain_event_id and event.tenant_id=m.tenant_id
            where event.tenant_id=j.tenant_id and event.action_invocation_id=j.admission_invocation_id
              and delivery.worker_key=${workerKey} and delivery.consumer_module_key='integration.symmy'
              and m.producer_module_key='integration.symmy'
          ) d on true
          left join lateral (select error_message,finished_at from core.outbox_attempts
            where outbox_delivery_id=d.outbox_delivery_id order by started_at desc limit 1) a on true
          where e.tenant_id=${tenantId} and e.job_id=${supportedJob.jobId} and e.effect_key='price-define'
        `.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([futureObservationSchema]))),
          Effect.map((rows) => rows[0]),
        );
        const beforeDue = observeFuturePrice.pipe(
          Effect.flatMap((observation) => {
            if (observation.db_now_ms >= future.due_ms) {
              return Effect.fail(
                new SymmyC14ProductFixtureUnavailable({
                  message: `Missed real pre-due observation window (deadline unchanged): ${JSON.stringify({ dueAt: future.due_at, observation })}`,
                }),
              );
            }
            // Within the observed pre-due window, an owner call or a pin is a product regression.
            expect(observation.define_calls).toBe(future.define_calls);
            expect(observation.prices).toBe(0);
            expect(observation.state).toBe('planned');
            expect(observation.no_pins).toBe(true);
            return Effect.succeed(observation);
          }),
        );
        const durableWake = yield* observeUntil(
          'No canonical durable future-price deferral witness',
          beforeDue,
          (value) =>
            Option.contains('pending')(value.delivery_status) &&
            Option.contains(future.due_ms)(value.available_ms) &&
            value.attempt_finished &&
            Option.contains('Outbox Worker deferred until its durable due time')(value.attempt_error),
        );
        const futureDeliveryId = yield* Schema.decodeUnknownEffect(Schema.String.check(Schema.isUUID()))(
          Option.getOrUndefined(durableWake.delivery_id),
        );
        const futureCheckpoint = yield* readDeliveryCheckpoint(admin, futureDeliveryId);
        expect(Math.round(futureCheckpoint.next_claim_ms)).toBe(future.due_ms);
        yield* restarted.child.kill();
        yield* restarted.child.exitCode;
        // Prove the exited worker left this delivery untouched for its replacement, even if due has passed.
        const stoppedWorkerCheckpoint = yield* observeFuturePrice;
        expect(stoppedWorkerCheckpoint.delivery_id).toEqual(Option.some(futureDeliveryId));
        expect(stoppedWorkerCheckpoint.delivery_status).toEqual(Option.some('pending'));
        expect(stoppedWorkerCheckpoint.available_ms).toEqual(Option.some(future.due_ms));
        expect(stoppedWorkerCheckpoint.state).toBe('planned');
        expect(stoppedWorkerCheckpoint.no_pins).toBe(true);
        expect(stoppedWorkerCheckpoint.prices).toBe(0);
        expect(stoppedWorkerCheckpoint.define_calls).toBe(future.define_calls);
        yield* Effect.logInfo('Actual future INITIAL Price deferred before owner dispatch and worker handoff', {
          dueAt: future.due_at,
          durableWake,
          futureCheckpoint,
          stoppedWorkerCheckpoint,
        });
        const dueWorker = yield* startProductWorker(workerArtifact, {
          ...environment,
          ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_PRODUCT_FUTURE_DUE_PROCESS',
        });
        // Startup may legitimately cross the original due time. The real pre-due no-dispatch witness
        // was captured above; after restart retain the same durable delivery/date even if already settled.
        const afterProcessRestart = yield* observeFuturePrice;
        expect(afterProcessRestart.delivery_id).toEqual(Option.some(futureDeliveryId));
        expect(afterProcessRestart.available_ms).toEqual(Option.some(future.due_ms));
        const supportedEffects = yield* observeUntil(
          'The restarted actual worker did not settle the original future Price after its due time',
          ledgerFor(supportedJob.jobId),
          (rows) => rows.length === 2 && rows.every((row) => row.state === 'settled'),
        ).pipe(
          Effect.catchTag('SymmyC14ProductFixtureUnavailable', (failure) =>
            Effect.all([dueWorker.diagnostic, observeFuturePrice]).pipe(
              Effect.flatMap(([diagnostic, observation]) =>
                Effect.fail(
                  new SymmyC14ProductFixtureUnavailable({
                    message: `${failure.message}; original due=${future.due_at}; worker=${diagnostic}; actual=${JSON.stringify(observation)}`,
                  }),
                ),
              ),
            ),
          ),
        );
        const completedWake = yield* readDeliveryCheckpoint(admin, futureDeliveryId);
        expect(completedWake.latest_start_ms).toBeGreaterThanOrEqual(future.due_ms);
        const afterDue = yield* observeFuturePrice;
        expect(afterDue.db_now_ms).toBeGreaterThanOrEqual(future.due_ms);
        expect(afterDue.define_calls).toBe(future.define_calls + 1);
        expect(afterDue.prices).toBe(1);
        yield* Effect.logInfo('Actual restarted worker settled the unchanged future Price', {
          afterDue,
          completedWake,
          dueAt: future.due_at,
        });
        const [supportedCatalogEffect] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.toType(ledgerSchema)]))(
          supportedEffects.filter((effect) => effect.effect_key === heldProductEffectKey),
        );
        const [supportedPriceEffect] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.toType(ledgerSchema)]))(
          supportedEffects.filter((effect) => effect.effect_key === 'price-define'),
        );
        const supportedCatalogReceipt = yield* Schema.decodeUnknownEffect(productReceiptSchema)(
          Option.getOrThrow(supportedCatalogEffect.owner_receipt),
        );
        expect(supportedCatalogReceipt.productRef).toEqual(readyCreated.productRef);
        expect(supportedCatalogReceipt.initialVariantRef).toEqual(readyCreated.initialVariantRef);
        const supportedStatusResponse = yield* client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${supportedJob.jobId}`, {
          headers,
        });
        expect(supportedStatusResponse.status).toBe(200);
        const supportedStatus = yield* supportedStatusResponse.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(publicJobStatusSchema)),
        );
        expect(supportedStatus.status).toBe('completed_all');
        // One product in the request is one item, with the effects of its binding and of its price.
        expect(supportedStatus.items).toHaveLength(1);
        expect(supportedStatus.items?.[0]?.outcome).toBe('accepted');
        expect(supportedStatus.items?.flatMap((item) => item.effects)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ owner: catalogModule, status: 'accepted_no_change' }),
            expect.objectContaining({ owner: pricingModule, status: 'accepted_change' }),
          ]),
        );
        expect(yield* submit('INTERNAL_C14_READY_SOURCE_AND_PRICE', supportedPayload)).toEqual(supportedJob);
        const [supportedCounts] = yield* admin<{
          prices: number;
          products: number;
          variants: number;
        }>`select (select count(*)::integer from catalog.products where tenant_id=${tenantId} and product_id=${readyCreated.productRef.resourceId}) as products,(select count(*)::integer from catalog.product_variants where tenant_id=${tenantId} and product_id=${readyCreated.productRef.resourceId}) as variants,(select count(*)::integer from pricing.prices where tenant_id=${tenantId} and legal_entity_id=${governanceLegalEntityId}) as prices`;
        expect(supportedCounts).toEqual({ prices: 1, products: 1, variants: 1 });
        const [supportedPriceRow] = yield* admin<{
          priceId: string;
        }>`select price_id as "priceId" from pricing.prices where tenant_id=${tenantId} and legal_entity_id=${governanceLegalEntityId}`;
        const supportedPriceId = supportedPriceRow?.priceId;
        yield* dueWorker.child.kill();
        yield* dueWorker.child.exitCode;
        const [calls] = yield* admin<{
          creates: number;
          updates: number;
          variants: number;
        }>`select count(*) filter(where action_key=${createProductAction} and status='succeeded')::integer as creates,count(*) filter(where action_key='commerce.catalog.create-variant' and status='succeeded')::integer as variants,count(*) filter(where action_key='commerce.catalog.update-product' and status='succeeded')::integer as updates from core.action_invocations
          where tenant_id=${tenantId} and action_invocation_id in (
            select owner_invocation_id from symmy_integration.job_effects where tenant_id=${tenantId}
              and job_id in (${accepted.jobId},${variantFactJobId},${semanticReplay.jobId},${readyPreparationJob.jobId},${supportedJob.jobId})
          )`;
        // Only the two new products are created; a re-sent one is bound.
        expect(calls).toEqual({ creates: 2, updates: 0, variants: 1 });
        expect(gtinProbeJobIds).toHaveLength(8);
        expect(new Set(gtinProbeJobIds).size).toBe(gtinProbeJobIds.length);
        const probeCalls = yield* admin`
          with probes as (select value::uuid as job_id from jsonb_array_elements_text(${JSON.stringify(gtinProbeJobIds)}::jsonb))
          select probes.job_id::text as job_id,
            count(invocation.action_invocation_id) filter (where invocation.action_key=${createProductAction} and invocation.status='succeeded')::integer as creates
          from probes left join symmy_integration.job_effects effect on effect.tenant_id=${tenantId}
            and effect.job_id=probes.job_id and effect.effect_key=${productEffectKey}
          left join core.action_invocations invocation on invocation.tenant_id=effect.tenant_id and invocation.action_invocation_id=effect.owner_invocation_id
          group by probes.job_id order by probes.job_id
        `.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ creates: Schema.Int, job_id: Schema.String }))),
          ),
        );
        expect(probeCalls).toEqual(gtinProbeJobIds.toSorted().map((jobId) => ({ creates: 0, job_id: jobId })));
        const [globalAudit] = yield* admin<{
          creates: number;
          prices: number;
          products: number;
          updates: number;
          variants: number;
        }>`
          select (select count(*)::integer from core.action_invocations where tenant_id=${tenantId}
            and action_key=${createProductAction} and status='succeeded') as creates,
            (select count(*)::integer from catalog.products where tenant_id=${tenantId}) as products,
            (select count(*)::integer from pricing.prices where tenant_id=${tenantId} and legal_entity_id=${governanceLegalEntityId}) as prices,
            (select count(*)::integer from core.action_invocations where tenant_id=${tenantId}
              and action_key='commerce.catalog.update-product' and status='succeeded') as updates,
            (select count(*)::integer from core.action_invocations where tenant_id=${tenantId}
              and action_key='commerce.catalog.create-variant' and status='succeeded') as variants`;
        expect(globalAudit).toEqual({
          creates: 2,
          prices: 1,
          products: 2,
          updates: 0,
          variants: 1,
        });
        yield* Effect.logInfo('Native Product invocation audit retains original and GTIN probe accounting', {
          global: globalAudit,
          original: calls,
          probes: probeCalls,
        });
        const tupleSchema = Schema.Struct({
          action_invocation_id: Schema.String.check(Schema.isUUID()),
          idempotency_key: Schema.String,
          principal_id: Schema.String,
          request_hash: Schema.String,
        });
        const invocationTuple = (invocationId: string) =>
          admin`
          select action_invocation_id,idempotency_key,principal_id,request_hash from core.action_invocations
          where tenant_id=${tenantId} and action_invocation_id=${invocationId} and status='succeeded'
        `.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([tupleSchema]))),
            Effect.map((rows) => rows[0]),
          );
        const originalTuple = yield* invocationTuple(originalInvocationId);
        // A product sent again is bound, not created again, so the other create of this proof is the one of the
        // separately prepared product.
        const otherCreateInvocationId = Option.getOrThrow(readyCreationEffect.owner_invocation_id);
        const otherCreateTuple = yield* invocationTuple(otherCreateInvocationId);
        const otherCreateDeliveryId = yield* deliveryFor(readyPreparationJob.jobId);
        const supportedPriceInvocationId = Option.getOrThrow(supportedPriceEffect.owner_invocation_id);
        const supportedPriceTuple = yield* invocationTuple(supportedPriceInvocationId);
        const supportedDeliveryId = yield* deliveryFor(supportedJob.jobId);
        expect(supportedDeliveryId).toBe(futureDeliveryId);
        const supportedPriceRequirement = yield* catalogRecoveryRequirementFor(symmy, {
          entrypointKey: 'commerce.pricing.api.price-source-result-lookup',
          moduleId: pricingModule,
        });
        const supportedPriceAssertion = yield* issueSymmyC14RecoveryAssertion({
          audience: 'pricing',
          compositionRevision: snapshot.composition.revision,
          declarationKey: 'commerce.pricing.price-source-result-lookup.read',
          legalEntityScope: 'subject',
          moduleKey: moduleKey.secret,
          operationRequirementKey: supportedPriceRequirement,
          originalActionKey: priceOperation.entrypointKey,
          originalIdempotencyKey: supportedPriceTuple.idempotency_key,
          originalPrincipalId: supportedPriceTuple.principal_id,
          originalRequestHash: supportedPriceTuple.request_hash,
          readPayload: { actionInvocationId: supportedPriceInvocationId },
          shellGatewayBaseUrl: `${shell.baseUrl}/shell-super-app-api`,
          source: {
            _tag: 'HistoricalDelivery',
            deliveryId: supportedDeliveryId,
            legalEntityId: governanceLegalEntityId,
            tenantId,
            workerKey,
          },
        });
        const supportedReceiptResponse = yield* client.post(
          `${new URL(supportedPriceAssertion.apiBaseUrl, shell.baseUrl)}/reads/price-source-result-lookup`,
          {
            body: yield* HttpBody.json({ actionInvocationId: supportedPriceInvocationId }),
            headers: {
              authorization: `Bearer ${supportedPriceAssertion.token}`,
              'x-correlation-id': randomUUID(),
              'x-ontos-composition-revision': snapshot.composition.revision,
            },
          },
        );
        expect(supportedReceiptResponse.status).toBe(200);
        const supportedReceipt = yield* supportedReceiptResponse.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(PriceSourceResultLookupResponseSchema)),
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({
                outcome: Schema.Literal('PRICE_ACTION_RESULT_FOUND'),
                result: Schema.Struct({ definition: PriceDefinitionSchema, outcome: Schema.Literal('CREATED') }),
              }),
            ),
          ),
        );
        expect(supportedReceipt.result.definition.priceRef.resourceId).toBe(supportedPriceId);
        expect(supportedReceipt.result.definition.identityKey.catalogSelection).toEqual(readiness.selection);
        expect(supportedReceipt.result.definition.identityKey.unitBasis.unitRef).toEqual(setupFacts.unit.unit);
        expect(supportedReceipt.result.definition.revision.effectiveFrom).toBe(future.due_at);
        expect(Number(supportedReceipt.result.definition.revision.monetaryAmount.amount)).toBe(25);
        expect(supportedReceipt.result.definition.revision.monetaryAmount.currencyCode).toBe('CZK');
        const [retainedSource] = yield* admin<{ admitted: unknown; resolved: unknown }>`
          select effect#>'{intent,request,payload,sourceAssertion}' as admitted,
            resolved_effect#>'{intent,payload,sourceAssertion}' as resolved
          from symmy_integration.job_effects where tenant_id=${tenantId} and job_id=${supportedJob.jobId} and effect_key='price-define'`;
        assert.isDefined(retainedSource);
        const admittedSource = yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)(
          retainedSource.admitted,
        );
        expect(yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)(retainedSource.resolved)).toEqual(
          admittedSource,
        );
        expect(admittedSource.lineage).toEqual({ kind: 'INITIAL' });
        expect(admittedSource.timing.sourceEffectiveAt).toBe(future.due_at);
        expect(admittedSource.timing.ownerBusinessEffectiveAt).toBe(future.due_at);
        const [currentPrice] = yield* admin`
          select r.amount::text as amount,r.currency_code as currency,
            (extract(epoch from entry.effective_from) * 1000)::double precision as effective_ms,
            (extract(epoch from r.recorded_at) * 1000)::double precision as recorded_ms,
            (extract(epoch from invocation.started_at) * 1000)::double precision as invocation_started_ms,
            (extract(epoch from clock_timestamp()) * 1000)::double precision as observed_ms,
            source.action_invocation_id as source_invocation,
            jsonb_build_object('sourceAssertionId',source.source_assertion_id,
              'lineage',jsonb_build_object('kind',source.lineage_kind),
              'mapping',jsonb_build_object('mappingContractRef',source.mapping_contract_ref,'mappingContractVersion',source.mapping_contract_version),
              'originalAssertion',source.original_assertion,
              'sourceAuthority',jsonb_build_object('sourceAuthorityRef',source.source_authority_ref,'sourceAuthorityVersion',source.source_authority_version),
              'sourceRecord',jsonb_build_object('sourceChangeCorrelation',source.source_change_correlation,
                'sourceRecordRef',source.source_record_ref,'sourceRecordVersion',source.source_record_version,
                'sourceSystem',jsonb_build_object('ownerModuleId',source.source_owner_module_id,'sourceSystemRef',source.source_system_ref)),
              'timing',jsonb_build_object(
                'importedAt',to_char(source.imported_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'sourceEffectiveAt',to_char(source.source_effective_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'ownerBusinessEffectiveAt',to_char(source.owner_business_effective_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) as source_input
          from pricing.price_schedule_heads head
          join pricing.price_schedule_entries entry on entry.tenant_id=head.tenant_id and entry.legal_entity_id=head.legal_entity_id
            and entry.price_id=head.price_id and entry.price_schedule_revision_id=head.price_schedule_revision_id
          join pricing.price_revisions r on r.tenant_id=entry.tenant_id and r.legal_entity_id=entry.legal_entity_id
            and r.price_id=entry.price_id and r.price_revision_id=entry.price_revision_id
          join pricing.price_source_assertions source on source.tenant_id=r.tenant_id and source.legal_entity_id=r.legal_entity_id
            and source.price_id=r.price_id and source.price_revision_id=r.price_revision_id
          join core.action_invocations invocation on invocation.tenant_id=r.tenant_id and invocation.action_invocation_id=r.action_invocation_id
          where head.tenant_id=${tenantId} and head.legal_entity_id=${governanceLegalEntityId} and head.price_id=${supportedPriceId}
            and entry.effective_from<=clock_timestamp() and (entry.effective_to is null or clock_timestamp()<entry.effective_to)
        `.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Tuple([
                Schema.Struct({
                  amount: Schema.String,
                  currency: Schema.String,
                  effective_ms: Schema.Number,
                  invocation_started_ms: Schema.Number,
                  observed_ms: Schema.Number,
                  recorded_ms: Schema.Number,
                  source_input: PriceSourceAssertionInputSchema,
                  source_invocation: Schema.String,
                }),
              ]),
            ),
          ),
        );
        expect(Number(currentPrice.amount)).toBe(25);
        expect(currentPrice.currency).toBe('CZK');
        expect(currentPrice.effective_ms).toBe(future.due_ms);
        expect(currentPrice.invocation_started_ms).toBeGreaterThanOrEqual(future.due_ms);
        expect(currentPrice.recorded_ms).toBeGreaterThanOrEqual(future.due_ms);
        expect(currentPrice.observed_ms).toBeGreaterThanOrEqual(future.due_ms);
        expect(currentPrice.source_invocation).toBe(supportedPriceInvocationId);
        expect(currentPrice.source_input).toEqual(admittedSource);
        yield* Effect.logInfo('Native future Price current schedule, source and immutable original receipt agree', {
          amount: currentPrice.amount,
          currency: currentPrice.currency,
          dueAt: future.due_at,
          immutableReceipt: supportedReceipt.result.definition.revision,
          invocationStartedMs: currentPrice.invocation_started_ms,
          observedMs: currentPrice.observed_ms,
        });
        const recoveryReaderId = randomUUID();
        // The recovery reader succeeds the job's enrollment: a Tenant holds one live principal per job.
        yield* admin`update core.principals set status='archived' where tenant_id=${tenantId} and principal_id=${systemId}`;
        yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key) values(${recoveryReaderId},${tenantId},'system','active','INTERNAL_C14 separate current recovery reader',${workerKey})`;
        yield* admin`update core.access_workload_bindings set status='revoked',revoked_at=now() where tenant_id=${tenantId} and ((principal_id=${systemId} and workload_key in (${catalogImport},${catalogRead})) or (principal_id=${integration.principalId} and workload_key=${catalogImport}))`;
        yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status) values(${randomUUID()},${randomUUID()},${tenantId},${recoveryReaderId},${catalogRead},'active')`;
        const issueRecovery = (tuple: typeof originalTuple, deliveryId: string, invocationId: string) =>
          issueSymmyC14RecoveryAssertion({
            audience: catalogApp,
            compositionRevision: snapshot.composition.revision,
            declarationKey: 'commerce.catalog.create-product-recovery.read',
            moduleKey: moduleKey.secret,
            operationRequirementKey: catalogRecoveryRequirementKey,
            originalActionKey: createProductAction,
            originalIdempotencyKey: tuple.idempotency_key,
            originalPrincipalId: tuple.principal_id,
            originalRequestHash: tuple.request_hash,
            readPayload: { invocationId },
            shellGatewayBaseUrl: `${shell.baseUrl}/shell-super-app-api`,
            source: { _tag: 'HistoricalDelivery', deliveryId, tenantId, workerKey },
          });
        const readRecovery = (assertion: Effect.Success<ReturnType<typeof issueRecovery>>, invocationId: string) =>
          Effect.gen(function* readNativeRecovery() {
            return yield* client.post(`${new URL(assertion.apiBaseUrl, shell.baseUrl)}/reads/create-product-recovery`, {
              body: yield* HttpBody.json({ invocationId }),
              headers: {
                authorization: `Bearer ${assertion.token}`,
                'x-correlation-id': randomUUID(),
                'x-ontos-composition-revision': snapshot.composition.revision,
              },
            });
          });
        const honestWrongInvocation = yield* issueRecovery(originalTuple, originalDeliveryId, otherCreateInvocationId);
        expect((yield* readRecovery(honestWrongInvocation, otherCreateInvocationId)).status).toBe(404);
        const honestReplay = yield* issueRecovery(originalTuple, originalDeliveryId, originalInvocationId);
        expect(honestReplay.machineContext?.principalId).toBe(recoveryReaderId);
        const recoveredReplay = yield* readRecovery(honestReplay, originalInvocationId);
        expect(recoveredReplay.status).toBe(200);
        const immutableReplay = yield* recoveredReplay.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(CreateProductRecoveryResponseSchema)),
        );
        expect(immutableReplay.businessOriginalCreateInvocationId).toBe(originalInvocationId);
        expect(immutableReplay.product.productRef).toEqual(originalReceipt.productRef);
        expect(immutableReplay.product.variants).toHaveLength(1);
        expect(immutableReplay.product.revision).toBe(1);
        expect(immutableReplay.variantId).toBe(originalReceipt.initialVariantRef.resourceId);
        const recoveryWriteKey = 'INTERNAL_C14_RECOVERY_CANNOT_CREATE';
        const originalPayload = yield* admin`
          select effect #> '{intent,payload}' as payload from symmy_integration.job_effects
          where tenant_id=${tenantId} and job_id=${accepted.jobId} and effect_key=${productEffectKey}
        `.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ payload: CreateProductPayloadSchema })])),
          ),
          Effect.map((rows) => rows[0].payload),
        );
        const freshReadOnlyAssertion = yield* issueRecovery(originalTuple, originalDeliveryId, originalInvocationId);
        const refusedWrite = yield* client.post(
          `${new URL(freshReadOnlyAssertion.apiBaseUrl, shell.baseUrl)}/catalog/actions/create-product`,
          {
            body: yield* HttpBody.json(Schema.encodeSync(CreateProductPayloadSchema)(originalPayload)),
            headers: {
              authorization: `Bearer ${freshReadOnlyAssertion.token}`,
              'idempotency-key': recoveryWriteKey,
              'x-correlation-id': randomUUID(),
              'x-ontos-composition-revision': snapshot.composition.revision,
            },
          },
        );
        const refusal = yield* refusedWrite.json.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Union([CreateProductActionAuthenticationProblemSchema, CreateProductActionForbiddenProblemSchema]),
            ),
          ),
        );
        expect(refusedWrite.status).toBe(refusal.status);
        const [refusedInvocation] = yield* admin<{
          count: number;
        }>`select count(*)::integer as count from core.action_invocations where tenant_id=${tenantId} and idempotency_key=${recoveryWriteKey}`;
        expect(refusedInvocation?.count).toBe(0);
        const honestWrongHash = yield* issueRecovery(otherCreateTuple, otherCreateDeliveryId, originalInvocationId);
        const refusedHash = yield* readRecovery(honestWrongHash, otherCreateInvocationId);
        expect(refusedHash.status).toBe(400);
        yield* refusedHash.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(CreateProductRecoveryInvalidProblemSchema)),
        );
        const [finalCounts] = yield* admin<{
          products: number;
          variants: number;
        }>`select (select count(*)::integer from catalog.products where tenant_id=${tenantId} and product_id=${originalReceipt.productRef.resourceId}) as products,(select count(*)::integer from catalog.product_variants where tenant_id=${tenantId} and product_id=${originalReceipt.productRef.resourceId}) as variants`;
        expect(finalCounts).toEqual({ products: 1, variants: 2 });
      }),
    ).pipe(Effect.provide(services)),
  360_000,
);
