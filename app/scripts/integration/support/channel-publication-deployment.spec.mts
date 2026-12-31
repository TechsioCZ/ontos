import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  ASSORTMENT_REQUEST_IDENTITY,
  makeDatabaseIdentityEnrollmentLive,
  ContextAccessLive,
  GatewayScopeGrantRegistrar,
  LegalEntityContext,
  loadDatabaseConnectionPair,
  lockApplicationCompositionPublication,
  makeLegalEntityContext,
  publishApplicationCompositionAuthority,
  validateActiveApplicationCompositionSnapshot,
  makeOperationalScopeRepository,
  makeOperationalScopeResolver,
  makePrincipalResolver,
  makeReadRuntimeLive,
  makeTenantModuleStateService,
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  OntosModuleDeploymentContractSchema,
  OperationalScopeResolver,
  PrincipalResolver,
  ReadRuntime,
  TenantModuleStateService,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { GatewayAssertionRedemptionInput, TrustedPrincipalContext } from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistryLayer,
} from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionSnapshotSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeTestOperationalScopeAccess } from '@app/core-runtime/testing/access-gate';
import { makeGatewayScopeGrantRegistrar } from '@app/core-runtime/testing/gateway-scope-grant';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import {
  environmentTestAccessTarget,
  grantTestTenantRoleAccess,
  writeTestTenantScopes,
} from '@app/core-runtime/testing/tenant-access';
import { CoreDatabase, matchTestCoreOutbox, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import {
  GatewayContextRequestSchema,
  GatewayDelegatedContextRequestSchema,
  GatewayTrustedPrincipalContextSchema,
} from '@app/shared-contracts';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import {
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Redacted,
  Ref,
  Schedule,
  Schema,
} from 'effect';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { expect, rs } from 'effect-rstest';
import { exportJWK, generateKeyPair } from 'jose';

import { makeAuthDatabase, AuthDatabase } from '../../../apps/shell-super-app/api/auth/db/client.ts';
import { validateAuthorizedLegalEntity } from '../../../apps/shell-super-app/api/auth/legal-entity-selection.ts';
import {
  GatewayDelegationExchangeLedger,
  makeGatewayDelegationExchangeLedger,
} from '../../../apps/shell-super-app/api/auth/gateway-delegation-exchanges.service.ts';
import { issueDelegatedGatewayContextAssertion } from '../../../apps/shell-super-app/api/auth/gateway-delegation-issuer.ts';
import { GatewayDelegationVerificationLive } from '../../../apps/shell-super-app/api/auth/gateway-delegation-verification.ts';
import { parseGatewayIssuerConfig } from '../../../apps/shell-super-app/api/auth/gateway-issuer-config.ts';
import {
  issueGatewayContextAssertion,
  makeGatewayIssuerLayer,
} from '../../../apps/shell-super-app/api/auth/gateway-issuer.ts';
import { GatewayOriginatorEvidenceLive } from '../../../apps/shell-super-app/api/auth/gateway-originator-evidence.service.ts';
import {
  makeInstalledModuleCatalogLoader,
  ShellInstalledModuleCatalog,
} from '../../../apps/shell-super-app/api/modules/installed-module-catalog.ts';
import { ultramodernDeliveryUnit as shellDeliveryUnit } from '../../../apps/shell-super-app/shared/ultramodern-build.ts';
import { bindGatewayPrincipalVerifier } from '../../../packages/gateway-principal-verifier/src/server.ts';
import { AccessWorkloadBindingIdSchema } from '../../../packages/core-runtime/src/access/workloads/store.ts';
import { PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD } from '../../../packages/core-runtime/src/access/workloads/storefront-client-enrollment.ts';
import { WorkloadKeySchema } from '../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { changePublicationIntegrationEnrollment } from '../../../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../../apps/shell-super-app/api/database-identity-enrollment.ts';
import { GatewayNativeEvidenceLive } from '../../../apps/shell-super-app/api/auth/gateway-native-evidence.service.ts';
import { GatewayNativeRoutePolicy } from '../../../apps/shell-super-app/api/auth/gateway-native-route-policy.ts';
import { symmyNativeRoutePolicy } from '../../../apps/shell-super-app/api/symmy/native-evidence-policy.ts';
import { ModuleCredentialEnrolmentSourceLive } from '../../../apps/shell-super-app/api/auth/module-credential-enrolment.service.ts';
import { coreRelations } from '../../../packages/core-runtime/src/db/schema.ts';
import { makeTestDatabaseFromClient } from '../../../packages/core-runtime/tests/support/database.ts';
import { makeChannelPublicationApiRuntime } from '../../../verticals/channel-publication/api/index.ts';
import { CatalogPublicationSourceResponseSchema } from '../../../packages/catalog-selection-contracts/src/apis/catalog-publication-source.ts';
import { catalogPublicationSourceRead } from '../../../verticals/catalog/src/api/catalog-publication-source.read.ts';
import { catalogRegistration } from '../../../verticals/catalog/vertical.registration.ts';
import {
  refreshSchedulerWorkload,
  revisionBuilderWorkload,
  signalIntakeWorkload,
} from '../../../verticals/channel-publication/src/refresh/system-workloads.ts';
import {
  ownerReadsWorkload,
  retentionCheckWorkload,
} from '../../../verticals/channel-publication/src/owners/workload.ts';
import { schemaWorldOver } from '../../../verticals/channel-publication/tests/support/schema-world.fixture.ts';
import {
  marketCatalogCompletenessGenerations,
  marketDefinitionRevisions,
  marketLifecyclePeriods,
  markets,
  storefrontAssociationRevisions,
  storefrontAssociations,
} from '../../../verticals/commerce-market-catalog/src/database/schema.ts';
import { resolveCommerceMarketRead } from '../../../verticals/commerce-market-catalog/src/api/resolve-commerce-market.read.ts';
import { ResolveCommerceMarketResponseSchema } from '../../../packages/commerce-market-catalog-contracts/src/apis/resolve-commerce-market.ts';
import { commerceMarketCatalogRegistration } from '../../../verticals/commerce-market-catalog/vertical.registration.ts';
import { CurrentStorefrontApplicationResponseSchema } from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { currentStorefrontApplicationRead } from '../../../verticals/storefront-registry/src/api/current-storefront-application.read.ts';
import { storefrontRegistryRegistration } from '../../../verticals/storefront-registry/vertical.registration.ts';
import { ContentChangesResponseSchema } from '../../../packages/content-contracts/src/apis/content-changes.ts';
import { PublishedContentResponseSchema } from '../../../packages/content-contracts/src/apis/published-content.ts';
import { PublishedContentSetResponseSchema } from '../../../packages/content-contracts/src/apis/published-content-set.ts';
import { contentChangesRead } from '../../../verticals/content/src/api/content-changes.read.ts';
import { publishedContentRead } from '../../../verticals/content/src/api/published-content.read.ts';
import { publishedContentSetRead } from '../../../verticals/content/src/api/published-content-set.read.ts';
import { StorefrontContextVerifierLive } from '../../../verticals/content/src/integrations/storefront-context-verifier.ts';
import { contentRegistration } from '../../../verticals/content/vertical.registration.ts';
import { PublicationDisclosureResponseSchema } from '../../../packages/assortment-contracts/src/apis/publication-disclosure.ts';
import { PublicMinimumQuantityResponseSchema } from '../../../packages/commerce-customer-context-contracts/src/apis/public-minimum-quantity.ts';
import { publicationDisclosureRead } from '../../../verticals/assortment/src/api/publication-disclosure.read.ts';
import { assortmentRegistration } from '../../../verticals/assortment/vertical.registration.ts';
import { publicMinimumQuantityRead } from '../../../verticals/commerce-customer-context/src/api/public-minimum-quantity.read.ts';
import { commerceCustomerContextRegistration } from '../../../verticals/commerce-customer-context/vertical.registration.ts';
import { CatalogTaxCategoryResponseSchema } from '../../../packages/catalog-selection-contracts/src/apis/catalog-tax-category.ts';
import { PublicOfferPriceResponseSchema } from '../../../packages/pricing-contracts/src/apis/public-offer-price.ts';
import { catalogTaxCategoryRead } from '../../../verticals/catalog/src/api/catalog-tax-category.read.ts';
import { catalogRelations } from '../../../verticals/catalog/src/database/schema.ts';
import {
  declareTaxCategory,
  seedTaxedProduct,
  setTaxCategory,
} from '../../../verticals/catalog/tests/support/tax-category.fixture.ts';
import { publicOfferPriceRead } from '../../../verticals/pricing/src/api/public-offer-price.read.ts';
import {
  seedStorefrontCurrency,
  seedStorefrontPrice,
} from '../../../verticals/pricing/tests/support/storefront-price.fixture.ts';
import { pricingRegistration } from '../../../verticals/pricing/vertical.registration.ts';
import { PublicGrossPriceResponseSchema } from '../../../packages/tax-contracts/src/apis/public-gross-price.ts';
import { publicGrossPriceRead } from '../../../verticals/tax/src/api/public-gross-price.read.ts';
import { seedStandardVat } from '../../../verticals/tax/tests/support/public-gross-price.fixture.ts';
import { taxRegistration } from '../../../verticals/tax/vertical.registration.ts';
import { installOperationalScope } from '../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../packages/core-runtime/src/operations/transaction-time.ts';
import { RetentionClassificationResponseSchema } from '../../../packages/privacy-contracts/src/apis/retention-classification.ts';
import {
  contentScopeOfCategory,
  RECORD_CATEGORIES,
  RECORD_CLASSIFICATION,
} from '../../../verticals/channel-publication/src/lifecycle/evidence.ts';
import { AuthoritativePrivacyRetentionRuleVersionSchema } from '../../../verticals/privacy/shared/domain/privacy-retention-rule.ts';
import { retentionClassificationRead } from '../../../verticals/privacy/src/api/retention-classification.read.ts';
import { privacyRegistration } from '../../../verticals/privacy/vertical.registration.ts';
import { PublicationAvailabilityResponseSchema } from '../../../packages/availability-contracts/src/apis/publication-availability.ts';
import { publicationAvailabilityRead } from '../../../verticals/availability/src/api/publication-availability.read.ts';
import { availabilityRegistration } from '../../../verticals/availability/vertical.registration.ts';
import { produceCatalogSelection } from '../../../verticals/catalog/tests/support/retired-sibling-receiver.fixture.ts';
import { withUnrecordedStaffWrites } from '../../../verticals/catalog/tests/support/recording-staff-writers.ts';
import { guestVisibilityFixture } from '../../../verticals/assortment/tests/support/guest-visibility-fixture.ts';
import { inventoryRegistration } from '../../../verticals/inventory/vertical.registration.ts';
import { seedStorefrontStock } from '../../../verticals/inventory/tests/support/storefront-stock.fixture.ts';
import { inventoryBackendConfigurationCurrentRead } from '../../../verticals/inventory/src/api/inventory-backend-configuration-current.read.ts';
import { InventoryBackendConfigurationCurrentResponseSchema } from '@app/inventory-contracts/inventory-backend-configuration-current';
import { catalogToStockBindingResolutionRead } from '../../../verticals/inventory/src/api/catalog-to-stock-binding-resolution.read.ts';
import { CatalogToStockBindingResolutionResponseSchema } from '../../../verticals/inventory/shared/apis/catalog-to-stock-binding-resolution.ts';
import { currentRelevantStockPositionSetRead } from '../../../verticals/inventory/src/api/current-relevant-stock-position-set.read.ts';
import { CurrentRelevantStockPositionSetResponseSchema } from '../../../verticals/inventory/shared/apis/current-relevant-stock-position-set.ts';
import { currentStockEvidenceForAvailabilityRead } from '../../../verticals/inventory/src/api/current-stock-evidence-for-availability.read.ts';
import { CurrentStockEvidenceForAvailabilityResponseSchema } from '../../../verticals/inventory/shared/apis/current-stock-evidence-for-availability.ts';
import { stockSharingEligibilityResolutionRead } from '../../../verticals/inventory/src/api/stock-sharing-eligibility-resolution.read.ts';
import { StockSharingEligibilityResolutionResponseSchema } from '../../../verticals/inventory/shared/apis/stock-sharing-eligibility-resolution.ts';

import { ReadHandlerNotFound } from '../../../packages/core-runtime/src/reads/errors.ts';

/*
 * The composed deployment of Channel Publication that its proofs run on (#1722, #1745): the released contracts, one
 * seeded Tenant with its owners' data, and the Shell and the owners as one loopback peer.
 *
 * REAL: the contracts derived from the owners' manifests, the Shell's delegated issuance (module credential, registered
 * call, operation requirement, claim and originator evidence, signing), each receiver's assertion verification, Core's
 * access decisions over PostgreSQL and SpiceDB, the Shell's company selection of the integration's API key request, the
 * operator's write of the integration's binding and the owners' Reads. LABELLED TEST SETUP: the Principals and the system
 * Principals' bindings and the owners' data. NOT RUN: the Shell's and the owners' HTTP servers, and Better Auth's API key
 * check.
 */

export const PUBLICATION_APP = 'channel-publication';

export const AVAILABILITY_APP = 'availability';

const INVENTORY_APP = 'inventory';

const AVAILABILITY_MODULE = 'commerce.availability';

const INVENTORY_MODULE = 'commerce.inventory';

const AVAILABILITY_API_KEY = 'e2e-availability-module-api-key';

export const PUBLICATION_API_PREFIX = `/${PUBLICATION_APP}-api`;

export const STARTS_AT = '2026-01-01T00:00:00.000Z';

export const REGISTRY_APP = 'storefront-registry';

export const MARKET_APP = 'commerce-market-catalog';

export const CATALOG_APP = 'catalog';

export const CONTENT_APP = 'content';

export const ASSORTMENT_APP = 'assortment';

export const CUSTOMER_APP = 'commerce-customer-context';

export const PRICING_APP = 'pricing';

export const TAX_APP = 'tax';

export const PRIVACY_APP = 'privacy';

const APP_IDS = [
  PUBLICATION_APP,
  REGISTRY_APP,
  MARKET_APP,
  CATALOG_APP,
  CONTENT_APP,
  ASSORTMENT_APP,
  CUSTOMER_APP,
  AVAILABILITY_APP,
  INVENTORY_APP,
  PRICING_APP,
  TAX_APP,
  PRIVACY_APP,
] as const;

type AppId = (typeof APP_IDS)[number];

const PUBLICATION_MODULE = 'commerce.channel-publication';

const REGISTRY_MODULE = 'commerce.storefront-registry';

const MARKET_MODULE = 'commerce.market-catalog';

const CATALOG_MODULE = 'commerce.catalog';

const CONTENT_MODULE = 'commerce.content';

const ASSORTMENT_MODULE = 'commerce.assortment';

const CUSTOMER_MODULE = 'commerce.customer-context';

const PRICING_MODULE = 'commerce.pricing';

const TAX_MODULE = 'commerce.tax';

const PRIVACY_MODULE = 'privacy.core';

const MODULES = [
  PUBLICATION_MODULE,
  REGISTRY_MODULE,
  MARKET_MODULE,
  CATALOG_MODULE,
  CONTENT_MODULE,
  ASSORTMENT_MODULE,
  CUSTOMER_MODULE,
  AVAILABILITY_MODULE,
  INVENTORY_MODULE,
  PRICING_MODULE,
  TAX_MODULE,
  PRIVACY_MODULE,
] as const;

export const STOREFRONT_APP_ID = 'shop-cz';

// key ids are unique across every Tenant, and the configured database keeps them
const MODULE_API_KEY = 'e2e-channel-publication-module-api-key';

const CONTENT_API_KEY = 'e2e-content-module-api-key';

export const INTEGRATION_API_KEY = 'e2e-channel-publication-integration-api-key';

const ISSUER = 'https://channel-publication-owner-admission.example';

const workspaceRoot = path.resolve(import.meta.dirname, '../../..');

export const platform = NodeServices.layer.pipe(
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT)),
);

export const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const connect = (url: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(url) })).pipe(
    Effect.map((services) => Context.get(services, PgClient.PgClient)),
  );

const roleUrl = (connectionString: string, role: string) => {
  const url = new URL(connectionString);
  url.username = role;
  url.password = role;
  return url.href;
};

const WorkspaceBuildSchema = Schema.Struct({ deliveryUnit: Schema.Struct({ buildMarker: Schema.String }) });

/** Further deployments a proof places in the composition beside the owners of the feeds, such as the storefront edge. */
const FurtherApps = Context.Reference<readonly string[]>('E2E/FurtherApps', { defaultValue: () => [] });

/** The contracts as a release publishes them, derived in child processes. */
const moduleContracts = Effect.gen(function* moduleContracts() {
  const furtherApps = yield* FurtherApps;
  const files = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.forEach(
    [...APP_IDS, ...furtherApps],
    (vertical) =>
      Effect.gen(function* contractOf() {
        const code = yield* spawner.exitCode(
          ChildProcess.make(
            process.execPath,
            ['scripts/generate-ontos-module-contract.mts', '--vertical', vertical, '--target', 'dist'],
            { cwd: workspaceRoot, extendEnv: true, stderr: 'inherit', stdout: 'ignore' },
          ),
        );
        expect([vertical, Number(code)]).toEqual([vertical, 0]);
        const contract = yield* files
          .readFileString(
            path.join(workspaceRoot, 'verticals', vertical, 'dist/public/.well-known/ontos-module-manifest.json'),
          )
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))));
        // This process serves the workspace build of each deployment; a clean checkout would publish a release marker.
        const { deliveryUnit } = yield* files
          .readFileString(path.join(workspaceRoot, 'verticals', vertical, 'shared/ultramodern-build.json'))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceBuildSchema))));
        return { ...contract, deployment: { ...contract.deployment, buildMarker: deliveryUnit.buildMarker } };
      }),
    { concurrency: 1 },
  );
});

/** One pair for the process: the Action API keeps the first public key set it reads. */
const SIGNING_KEYS = generateKeyPair('Ed25519', { extractable: true });

/** The Channel the storefront application of the world sells on and states to anyone: B2C unless a proof says B2B. */
const SellingChannel = Context.Reference<'B2B' | 'B2C'>('E2E/SellingChannel', { defaultValue: () => 'B2C' });

export const world = Effect.gen(function* admissionWorld() {
  const cryptoServices = yield* Layer.build(NodeCrypto.layer);
  const channel = yield* SellingChannel;
  const contracts = yield* moduleContracts;
  const markerOf = (appId: AppId) => {
    const contract = contracts.find((candidate) => candidate.deployment.appId === appId);
    if (contract === undefined) {
      throw new Error(`no contract of ${appId}`);
    }
    return contract.deployment.buildMarker;
  };
  const shellDeployment = { appId: 'shell-super-app', buildMarker: shellDeliveryUnit.buildMarker } as const;
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: contracts,
    publishedShellRuntime: {
      document: json({
        contributionAbi: { id: 'ontos.shell-contributions', version: '1' },
        coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY],
        deployment: shellDeployment,
        schemaVersion: '2',
      }),
      receiverDeployment: shellDeployment,
    },
    validityMs: 3_600_000,
  });
  const { revision } = snapshot.composition;
  // the database this process is configured with: its layers read their connection when they are imported
  const connections = yield* loadDatabaseConnectionPair();
  const adminUrl = connections.admin.connectionString;
  const runtimeUrl = connections.runtime.connectionString;
  const admin = yield* connect(adminUrl);
  const runtime = yield* connect(runtimeUrl);
  const executor = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
  const operator = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
  const issuerClient = yield* connect(roleUrl(runtimeUrl, 'shell_gateway_issuer'));
  const auth = yield* makeAuthDatabase(connections.runtime);
  const drizzle = yield* makeTestDatabaseFromClient(admin, coreRelations);
  const tenantId = randomUUID();
  // This process publishes into the database it is configured with and leaves no release and no owed work behind, so the
  // next run and every other test file start from the same state.
  const forgetRelease = Effect.all(
    [
      admin`delete from core.outbox_deliveries d using core.outbox_messages m
        where d.outbox_message_id = m.outbox_message_id and m.tenant_id = ${tenantId}::uuid and d.status <> 'done'`,
      admin`delete from core.outbox_messages where tenant_id = ${tenantId}::uuid and matched_at is null`,
      admin`delete from core.application_composition_authority`,
    ],
    { concurrency: 1, discard: true },
  ).pipe(Effect.orDie);
  yield* forgetRelease;
  yield* Effect.addFinalizer(() => forgetRelease);
  // published as the Shell publishes an approved release, read under the publication lock
  yield* operator.transaction(
    Effect.fnUntraced(function* publishUnderLock(transaction) {
      yield* lockApplicationCompositionPublication(transaction);
      const observedAt = yield* DateTime.now;
      const validated = yield* validateActiveApplicationCompositionSnapshot({
        composition: snapshot.composition,
        observedAt,
        validUntil: DateTime.add(observedAt, { hours: 1 }),
      });
      yield* publishApplicationCompositionAuthority(transaction, validated);
    }),
  );

  const sellerId = randomUUID();
  const controllerId = randomUUID();
  const marketId = randomUUID();
  const builder = randomUUID();
  const scheduler = randomUUID();
  const signalIntake = randomUUID();
  const integration = randomUUID();
  const integrationBinding = randomUUID();
  const platformOperator = randomUUID();

  // a provider key is unique across the database, so each world has its own
  const availabilityProviderKey = `e2e-availability-module-${tenantId}`;
  const moduleProviderKey = `e2e-channel-publication-module-${tenantId}`;
  const contentProviderKey = `e2e-content-module-${tenantId}`;
  const integrationKeyId = `e2e-channel-publication-integration-${tenantId}`;
  /** The module credential each deployment presents, and the provider key the Shell verified it as. */
  const moduleCredentials = new Map([
    [MODULE_API_KEY, moduleProviderKey],
    [CONTENT_API_KEY, contentProviderKey],
    [AVAILABILITY_API_KEY, availabilityProviderKey],
  ]);

  // LABELLED TEST SETUP: the Tenant, the company and the Principals
  const tenantSlug = `owner-admission-${tenantId}`;
  yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenantId}::uuid, ${tenantSlug}, 'FICTIONAL Tenant', 'active', 'en')`;
  yield* admin`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
    values (${sellerId}::uuid, ${tenantId}::uuid, 'FICTIONAL seller', 'CZ', '1', 'active')`;
  // the company the operator states as the Controller of what sitemaps leave behind, unlike the seller of the feed
  yield* admin`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
    values (${controllerId}::uuid, ${tenantId}::uuid, 'FICTIONAL record controller', 'CZ', '2', 'active')`;
  for (const moduleKey of MODULES) {
    yield* admin`insert into core.tenant_module_states (tenant_id, module_key, state)
      values (${tenantId}::uuid, ${moduleKey}, 'active')`;
  }
  for (const [principalId, workload] of [
    [builder, revisionBuilderWorkload.jobKey],
    [scheduler, refreshSchedulerWorkload.jobKey],
    [signalIntake, signalIntakeWorkload.jobKey],
  ] as const) {
    yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
      values (${principalId}::uuid, ${tenantId}::uuid, 'system', ${workload}, 'active', ${workload})`;
  }
  yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
    values (${integration}::uuid, ${tenantId}::uuid, 'integration', 'FICTIONAL integration', 'active')`;
  yield* admin`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
    values (${integrationBinding}::uuid, ${tenantId}::uuid, ${integration}::uuid, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', ${integrationKeyId}, 'active')`;
  for (const providerKey of moduleCredentials.values()) {
    const modulePrincipal = randomUUID();
    yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
      values (${modulePrincipal}::uuid, ${tenantId}::uuid, 'service', 'FICTIONAL module', 'active')`;
    yield* admin`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
      values (${randomUUID()}::uuid, ${tenantId}::uuid, ${modulePrincipal}::uuid, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', ${providerKey}, 'active')`;
  }

  const builderKeys = contracts
    .filter(({ manifest }) => manifest.module.id === PUBLICATION_MODULE)
    .flatMap(({ manifest }) => manifest.registeredWorkloadCalls ?? [])
    .filter(({ jobKey }) => jobKey === revisionBuilderWorkload.jobKey)
    .map(({ workloadKey }) => workloadKey);
  expect(builderKeys).toContain(ownerReadsWorkload);
  /** The one company a workload binding acts in (D6), written beside the binding as the stage installer writes it. */
  const registerCompany = (bindingId: string, legalEntityId: string) =>
    admin`insert into core.access_workload_company_bindings (company_binding_id, incarnation, tenant_id, workload_binding_id, legal_entity_id, status)
      values (${randomUUID()}::uuid, ${randomUUID()}::uuid, ${tenantId}::uuid, ${bindingId}::uuid, ${legalEntityId}::uuid, 'active')`;
  // a system Principal is bound only by its enrolment, whose rows are written here; the builder asks its owners within
  // the seller, so each of its owner workloads is registered for the seller (D6)
  for (const [principalId, key] of [
    ...[...new Set([revisionBuilderWorkload.jobKey, ...builderKeys])].map(
      (workloadKey) => [builder, workloadKey] as const,
    ),
    [scheduler, refreshSchedulerWorkload.jobKey] as const,
    [signalIntake, signalIntakeWorkload.jobKey] as const,
  ]) {
    const bindingId = randomUUID();
    yield* admin`insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
      values (${bindingId}::uuid, ${tenantId}::uuid, ${principalId}::uuid, ${key}, ${randomUUID()}::uuid, 'active')`;
    if (principalId === builder && builderKeys.includes(key)) {
      yield* registerCompany(bindingId, sellerId);
    }
  }
  // the scopes and Ready fences production bootstrap writes for a Tenant; no role or permission is granted to anyone
  // only an enrolled runtime login installs a tenant scope; the administrative one only seeds rows
  yield* writeTestTenantScopes(executor, {
    legalEntityIds: [sellerId, controllerId],
    principalId: integration,
    tenantId,
  });
  // the supported operator path: the integration's bindings, one per workload. It acts only in the companies registered
  // for them (D6): the seller it admits a feed in and the record Controller it admits a sitemap in, as the stage
  // installer registers them. A binding written again after a revocation is registered again.
  const integrationCompanies = new Map<string, string>([
    [ownerReadsWorkload, sellerId],
    [retentionCheckWorkload, controllerId],
  ]);
  const registerIntegrationCompanies = Effect.gen(function* registerIntegrationCompanies() {
    const found = yield* admin`select b.binding_id::text as "bindingId", b.workload_key as "workloadKey"
      from core.access_workload_bindings b
      where b.tenant_id = ${tenantId}::uuid and b.principal_id = ${integration}::uuid and b.status = 'active'
        and not exists (select 1 from core.access_workload_company_bindings c
          where c.tenant_id = b.tenant_id and c.workload_binding_id = b.binding_id and c.status = 'active')`;
    const unregistered = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ bindingId: AccessWorkloadBindingIdSchema, workloadKey: WorkloadKeySchema })),
    )(found);
    for (const { bindingId, workloadKey } of unregistered) {
      const company = integrationCompanies.get(workloadKey);
      if (company !== undefined) {
        yield* registerCompany(bindingId, company);
      }
    }
  });
  const enrolIntegration = (
    command: { readonly action: 'register'; readonly rebindRevoked: boolean } | { readonly action: 'revoke' },
  ) =>
    changePublicationIntegrationEnrollment(operator, {
      ...command,
      operator: platformOperator,
      principalId: integration,
      reason: 'The integration that admits the refreshes of this Tenant.',
      tenantId,
    }).pipe(
      Effect.tap(() => (command.action === 'register' ? registerIntegrationCompanies : Effect.void)),
      Effect.provide(cryptoServices),
      Effect.orDie,
    );
  const enrolled = yield* enrolIntegration({ action: 'register', rebindRevoked: false });
  expect(enrolled.activeWorkloads.toSorted()).toEqual([
    ownerReadsWorkload,
    PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD,
    retentionCheckWorkload,
  ]);

  // LABELLED TEST SETUP: the owners' data. The application states that its selling Channel is published to anyone.
  const applicationId = yield* runtime.withTransaction(
    Effect.gen(function* registerApplication() {
      yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
      const [row] = yield* runtime.unsafe<{ readonly id: string }>(
        `select payload->>'storefrontApplicationId' as id
           from storefront_registry.register_storefront_application($1::uuid, $2::jsonb)`,
        [
          tenantId,
          json({
            actionInvocationId: randomUUID(),
            allowedChannels: [channel],
            allowedOrigins: [],
            effectiveInterval: { effectiveFrom: STARTS_AT },
            lifecycle: 'ACTIVE',
            principalId: integration,
            publicPublicationChannels: [channel],
            reason: 'Approve the storefront application.',
            recordedAt: STARTS_AT,
            storefrontAppId: STOREFRONT_APP_ID,
          }),
        ],
      );
      return row?.id ?? '';
    }),
  );
  const startsAt = DateTime.toDateUtc(DateTime.makeUnsafe(STARTS_AT));
  const [definitionRevisionId, associationId, invocationId] = [randomUUID(), randomUUID(), randomUUID()];
  const recorded = { actingPrincipalId: integration, actionInvocationId: invocationId, recordedAt: startsAt };
  const created = {
    createdAt: startsAt,
    createdByActionInvocationId: invocationId,
    createdByPrincipalId: integration,
    sellingLegalEntityId: sellerId,
    tenantId,
  };
  const marketKey = { marketId, sellingLegalEntityId: sellerId, tenantId };
  yield* drizzle.transaction((transaction) =>
    Effect.gen(function* seedMarket() {
      yield* transaction.insert(markets).values({
        ...created,
        aggregateRevision: 1,
        businessCode: 'E2E_CZ',
        currentDefinitionRevision: 1,
        currentDefinitionRevisionId: definitionRevisionId,
        marketId,
      });
      yield* transaction.insert(marketDefinitionRevisions).values({
        ...recorded,
        ...marketKey,
        changeReason: 'Create the Market.',
        channels: [channel],
        effectiveFrom: startsAt,
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        marketDefinitionRevisionId: definitionRevisionId,
        purpose: 'Sell in Czechia.',
        revisionNumber: 1,
        supportedLocales: ['cs-CZ'],
      });
      yield* transaction.insert(marketLifecyclePeriods).values({
        ...recorded,
        ...marketKey,
        effectiveFrom: startsAt,
        lifecycle: 'ACTIVE',
        marketLifecyclePeriodId: randomUUID(),
        reason: 'Activate the Market.',
        revisionNumber: 1,
      });
      yield* transaction
        .insert(storefrontAssociations)
        .values({ ...created, currentRevision: 1, storefrontAssociationId: associationId });
      yield* transaction.insert(storefrontAssociationRevisions).values({
        ...recorded,
        ...marketKey,
        channel,
        effectiveFrom: startsAt,
        marketDefinitionRevisionId: definitionRevisionId,
        provenanceKind: 'MANUAL',
        provenanceReference: 'owner-admission',
        reason: 'Associate the Storefront.',
        revisionNumber: 1,
        storefrontAppId: STOREFRONT_APP_ID,
        storefrontAssociationId: associationId,
        storefrontAssociationRevisionId: randomUUID(),
      });
      yield* transaction
        .insert(marketCatalogCompletenessGenerations)
        .values({ generation: 1, lastActionInvocationId: invocationId, tenantId, updatedAt: startsAt });
    }),
  );

  // LABELLED TEST SETUP: an active feed of that application, in that company and Market
  const publication = schemaWorldOver({ admin, adminUrl, name: 'isolated', runtime, runtimeUrl });
  const target = yield* publication.seedTarget('GOOGLE_MERCHANT', tenantId, {
    applicationId,
    channel,
    commercial: { marketId, sellingLegalEntityId: sellerId },
  });

  // LABELLED TEST SETUP: one taxed Product the Catalog states, its Price and the seller's standard rate, each written
  // by its owner's own persistence
  const offered = {
    principalId: integration,
    productId: randomUUID(),
    tenantId,
    typeId: randomUUID(),
    unitId: randomUUID(),
    variantId: randomUUID(),
  };
  const ownerScope = {
    authContextRef: 'job:owner-admission-setup:run:1',
    authMethod: 'system' as const,
    correlationId: 'owner-admission-setup',
    principalId: integration,
    tenantId,
  };
  const sellerScope = { ...ownerScope, legalEntityId: sellerId };
  const catalogAdmin = yield* makeTestDatabaseFromClient(admin, catalogRelations);
  const taxDefinitionId = randomUUID();
  yield* seedTaxedProduct(catalogAdmin, offered);
  yield* declareTaxCategory(catalogAdmin, offered, taxDefinitionId);
  const ownerRuntime = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  yield* ownerRuntime.transaction((transaction) =>
    installOperationalScope(transaction, sellerScope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(
        Effect.flatMap((scoped) =>
          Effect.gen(function* seedOffer() {
            yield* setTaxCategory(scoped, sellerScope, offered, {
              attributeDefinitionId: taxDefinitionId,
              category: 'cz-standard-goods',
            });
            yield* seedStandardVat(scoped, sellerScope);
            yield* seedStorefrontPrice(scoped, sellerScope, {
              amount: '10.005',
              currencyCode: 'CZK',
              effectiveFrom: STARTS_AT,
              marketId,
              productId: offered.productId,
              unitId: offered.unitId,
              variantId: offered.variantId,
            });
          }),
        ),
        Effect.provide(cryptoServices),
      )
      .pipe(withTrustedClock(transaction)),
  );
  yield* ownerRuntime.transaction((transaction) =>
    installOperationalScope(transaction, ownerScope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(
        Effect.flatMap((scoped) =>
          seedStorefrontCurrency(scoped, ownerScope, { currencyCode: 'CZK', effectiveFrom: STARTS_AT }),
        ),
        Effect.provide(cryptoServices),
      )
      .pipe(withTrustedClock(transaction)),
  );

  // LABELLED TEST SETUP: a Variant the Catalog sells, produced by the Catalog's own persistence, and three pieces of it
  // on a shared Position of the Inventory backend selected for this Tenant
  const sellableScope = {
    authContextRef: 'job:owner-admission-stock-setup:run:1',
    authMethod: 'system' as const,
    correlationId: 'owner-admission-stock-setup',
    principalId: integration,
    tenantId,
  };
  const sellableRuntime = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  const producedAt = DateTime.toDateUtc(yield* DateTime.now);
  const sellable = yield* sellableRuntime.transaction((transaction) =>
    installOperationalScope(transaction, sellableScope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(
        Effect.flatMap((scoped) =>
          // the pack of the Variant is one the merchant put together out of five identical pieces
          produceCatalogSelection(scoped, sellableScope, integration, producedAt, undefined, false, {
            pack: { amount: '5', definedBy: 'MERCHANT', identicalItemCount: 5 },
          }),
        ),
        Effect.provide(cryptoServices),
        withUnrecordedStaffWrites,
      )
      .pipe(withTrustedClock(transaction)),
  );
  const unitId = sellable.unitRef.resourceId;
  const [unit] = yield* admin<{ readonly code: string }>`select code from catalog.product_units
    where tenant_id = ${tenantId}::uuid and unit_id = ${unitId}::uuid`;
  const stocked = {
    productId: sellable.selected.productRef.resourceId,
    unit: unit?.code ?? '',
    variantId: sellable.selected.variantRef.resourceId,
  };
  const customerConfigurationId = `owner-admission-${tenantId}`;
  yield* seedStorefrontStock(adminUrl, {
    channel,
    customerConfigurationId,
    legalEntityId: sellerId,
    marketId,
    storefrontAppId: STOREFRONT_APP_ID,
    tenantId,
    unitId,
    variants: [
      {
        exactSelectionMeaningId: `catalog-variant:${stocked.variantId}`,
        positions: [{ onHand: '3', shared: true }],
        productId: stocked.productId,
        variantId: stocked.variantId,
      },
    ],
  });
  /** The seller lets anyone buy, written by Assortment's own persistence when the availability question is put. */
  const publicRules = guestVisibilityFixture(
    {
      admin: drizzle,
      gateway: { admin, issuer: issuerClient },
      runtime: yield* makeTestDatabaseFromClient(
        yield* connect(roleUrl(runtimeUrl, ASSORTMENT_REQUEST_IDENTITY.role)),
        coreRelations,
      ),
    },
    { legalEntityId: sellerId, marketId, storefrontApplicationId: applicationId, tenantId },
  );
  const sellToAnyone = Effect.all(
    [
      publicRules.bind({ channel, effect: 'ALLOW', purpose: 'VISIBILITY' }),
      publicRules.bind({ channel, effect: 'ALLOW', purpose: 'PURCHASE' }),
    ],
    { concurrency: 1, discard: true },
  ).pipe(Effect.provide(cryptoServices), Effect.orDie);
  /** The seller stops anyone buying; the returned effect ends that rule again. */
  const stopSellingToAnyone = publicRules.bind({ channel, effect: 'DENY', purpose: 'PURCHASE' }).pipe(
    Effect.map((binding) => binding.end().pipe(Effect.provide(cryptoServices), Effect.orDie)),
    Effect.provide(cryptoServices),
    Effect.orDie,
  );
  /** The Registry's own routine gives the application another lifecycle; it signals nothing to anyone. */
  const reviseApplication = (lifecycle: 'ACTIVE' | 'SUSPENDED', expectedRevision: number) =>
    runtime
      .withTransaction(
        Effect.gen(function* reviseStorefrontApplication() {
          yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
          return yield* runtime.unsafe<{ readonly payload: { readonly _tag: string } }>(
            'select payload from storefront_registry.revise_storefront_application($1::uuid, $2::jsonb)',
            [
              tenantId,
              json({
                actionInvocationId: randomUUID(),
                allowedChannels: [channel],
                allowedOrigins: [],
                effectiveInterval: { effectiveFrom: STARTS_AT },
                expectedRevision,
                lifecycle,
                principalId: integration,
                publicPublicationChannels: [channel],
                reason: `The application is ${lifecycle}.`,
                recordedAt: STARTS_AT,
                storefrontApplicationRef: {
                  moduleId: 'commerce.storefront-registry',
                  resourceId: applicationId,
                  resourceType: 'commerce.storefront-registry.storefront-application',
                  tenantId,
                },
              }),
            ],
          );
        }),
      )
      .pipe(
        Effect.map(([row]) => row?.payload._tag),
        Effect.orDie,
      );

  const { privateKey, publicKey } = yield* Effect.promise(async () => await SIGNING_KEYS);
  const privateJwk = yield* Effect.promise(async () => await exportJWK(privateKey));
  const publicJwk = yield* Effect.promise(async () => await exportJWK(publicKey));
  const keyEnvironment = {
    ONTOS_GATEWAY_ISSUER: ISSUER,
    ONTOS_GATEWAY_PUBLIC_JWKS: json({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'e2e', use: 'sig' }] }),
  };
  const shellConfiguration = ConfigProvider.fromUnknown({
    ...keyEnvironment,
    ONTOS_GATEWAY_MODULE_BINDINGS: json([
      {
        compositionRevision: revision,
        providerKeyId: moduleProviderKey,
        sourceAppId: PUBLICATION_APP,
        sourceBuildMarker: markerOf(PUBLICATION_APP),
      },
      {
        compositionRevision: revision,
        providerKeyId: contentProviderKey,
        sourceAppId: CONTENT_APP,
        sourceBuildMarker: markerOf(CONTENT_APP),
      },
      {
        compositionRevision: revision,
        providerKeyId: availabilityProviderKey,
        sourceAppId: AVAILABILITY_APP,
        sourceBuildMarker: markerOf(AVAILABILITY_APP),
      },
    ]),
  });
  const signing = yield* parseGatewayIssuerConfig({
    ONTOS_GATEWAY_ISSUER: ISSUER,
    ONTOS_GATEWAY_PRIVATE_JWK: json({ ...privateJwk, alg: 'EdDSA', kid: 'e2e', use: 'sig' }),
  });
  const signer = makeGatewayIssuerLayer({
    currentTimeSeconds: DateTime.now.pipe(Effect.map((now) => Math.floor(DateTime.toEpochMillis(now) / 1000))),
    generateJti: Effect.sync(randomUUID),
    loadAdmission: Effect.succeed({
      audiences: new Map(contracts.map(({ deployment }) => [deployment.appId, deployment.buildMarker])),
      revision,
    }),
    loadConfig: Effect.succeed(signing),
  }).pipe(
    Layer.provide(
      Layer.succeed(
        GatewayScopeGrantRegistrar,
        makeGatewayScopeGrantRegistrar(issuerClient, SHELL_DATABASE_IDENTITY_ENROLLMENT),
      ),
    ),
  );

  const persistence = Layer.succeed(CoreDatabase, { executor });
  const accessDecisions = AccessDecisionLive.pipe(
    Layer.provideMerge(AccessEnforcementPortsLive),
    Layer.provide(TenantIntentLoaderLive),
    Layer.provide(persistence),
  );
  const moduleStateService = TenantModuleStateServiceLive.pipe(Layer.provide(persistence));
  const moduleState = ModuleStateGateLive.pipe(Layer.provide(moduleStateService));
  const compositionContext = Context.make(
    ActiveApplicationCompositionService,
    makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
  );
  const composition = Layer.succeedContext(compositionContext);
  const gate = yield* Layer.build(accessDecisions);
  const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const scopeResolver = yield* makeOperationalScopeResolver(
    makeOperationalScopeRepository({ executor }, SHELL_DATABASE_IDENTITY_ENROLLMENT),
    makeTestOperationalScopeAccess({ decision: 'denied' }),
  );
  const issuance = Layer.mergeAll(
    Layer.succeed(GatewayNativeRoutePolicy, symmyNativeRoutePolicy),
    Layer.succeed(LegalEntityContext, makeLegalEntityContext({ executor })),
    GatewayNativeEvidenceLive.pipe(Layer.provide(persistence)),
    ModuleCredentialEnrolmentSourceLive.pipe(
      Layer.provide(Layer.merge(persistence, Layer.succeed(AuthDatabase, auth))),
    ),
    persistence,
    composition,
    Layer.succeed(AccessDecisionGate, Context.get(gate, AccessDecisionGate)),
    Layer.succeed(AuthDatabase, auth),
    Layer.succeed(
      PrincipalResolver,
      makePrincipalResolver({ executor }, { authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID }),
    ),
    Layer.succeed(TenantModuleStateService, makeTenantModuleStateService({ executor })),
    Layer.succeed(ShellInstalledModuleCatalog, { load: Effect.succeed(installed) }),
    Layer.succeed(GatewayDelegationExchangeLedger, makeGatewayDelegationExchangeLedger(auth.executor)),
    Layer.succeed(OperationalScopeResolver, scopeResolver),
  );

  const receiving = Layer.mergeAll(
    persistence,
    composition,
    moduleState,
    ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleState)),
    OperationalScopeResolverLive.pipe(Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, accessDecisions))),
    ContextAccessLive,
    accessDecisions,
    NodeCrypto.layer,
  );
  const moduleCalls = ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer)));
  const registryReads = yield* Layer.build(
    makeReadRuntimeLive(
      { appId: REGISTRY_APP, buildMarker: markerOf(REGISTRY_APP) },
      storefrontRegistryRegistration,
    ).pipe(Layer.provide(moduleCalls), Layer.provide(receiving)),
  );
  const marketReads = yield* Layer.build(
    makeReadRuntimeLive(
      { appId: MARKET_APP, buildMarker: markerOf(MARKET_APP) },
      commerceMarketCatalogRegistration,
    ).pipe(Layer.provide(moduleCalls), Layer.provide(receiving)),
  );

  const catalogReads = yield* Layer.build(
    makeReadRuntimeLive({ appId: CATALOG_APP, buildMarker: markerOf(CATALOG_APP) }, catalogRegistration).pipe(
      Layer.provide(moduleCalls),
      Layer.provide(receiving),
    ),
  );

  const contentReads = yield* Layer.build(
    Layer.merge(
      makeReadRuntimeLive({ appId: CONTENT_APP, buildMarker: markerOf(CONTENT_APP) }, contentRegistration).pipe(
        Layer.provide(moduleCalls),
        Layer.provide(receiving),
      ),
      StorefrontContextVerifierLive.pipe(Layer.provide(NodeCrypto.layer)),
    ),
  );

  // Assortment serves its requests with its own database login, which alone may run its owner routines
  const assortmentExecutor = yield* testCoreDatabase.pipe(
    Effect.provideService(PgClient.PgClient, yield* connect(roleUrl(runtimeUrl, 'assortment_runtime'))),
  );
  const assortmentReads = yield* Layer.build(
    makeReadRuntimeLive({ appId: ASSORTMENT_APP, buildMarker: markerOf(ASSORTMENT_APP) }, assortmentRegistration).pipe(
      Layer.provide(moduleCalls),
      Layer.provide(Layer.succeed(CoreDatabase, { executor: assortmentExecutor })),
      Layer.provide(receiving),
    ),
  );
  const customerReads = yield* Layer.build(
    makeReadRuntimeLive(
      { appId: CUSTOMER_APP, buildMarker: markerOf(CUSTOMER_APP) },
      commerceCustomerContextRegistration,
    ).pipe(Layer.provide(moduleCalls), Layer.provide(receiving)),
  );

  const pricingReads = yield* Layer.build(
    makeReadRuntimeLive({ appId: PRICING_APP, buildMarker: markerOf(PRICING_APP) }, pricingRegistration).pipe(
      Layer.provide(moduleCalls),
      Layer.provide(receiving),
    ),
  );
  const taxReads = yield* Layer.build(
    makeReadRuntimeLive({ appId: TAX_APP, buildMarker: markerOf(TAX_APP) }, taxRegistration).pipe(
      Layer.provide(moduleCalls),
      Layer.provide(receiving),
    ),
  );

  const privacyReads = yield* Layer.build(
    makeReadRuntimeLive({ appId: PRIVACY_APP, buildMarker: markerOf(PRIVACY_APP) }, privacyRegistration).pipe(
      Layer.provide(moduleCalls),
      Layer.provide(receiving),
    ),
  );

  const availabilityReads = yield* Layer.build(
    makeReadRuntimeLive(
      { appId: AVAILABILITY_APP, buildMarker: markerOf(AVAILABILITY_APP) },
      availabilityRegistration,
    ).pipe(Layer.provide(moduleCalls), Layer.provide(receiving)),
  );
  const inventoryReads = yield* Layer.build(
    makeReadRuntimeLive({ appId: INVENTORY_APP, buildMarker: markerOf(INVENTORY_APP) }, inventoryRegistration).pipe(
      Layer.provide(moduleCalls),
      Layer.provide(receiving),
    ),
  );

  const redeemed = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** The Principal a receiver trusts after it verified and redeemed the Shell's assertion. */
  const received = (appId: AppId, authorization: string) =>
    bindGatewayPrincipalVerifier(appId, { appId, buildMarker: markerOf(appId) })
      .verifyAndRedeem(Redacted.make(authorization), {
        environment: keyEnvironment,
        redemption: {
          consume: ({ audience, jti }: GatewayAssertionRedemptionInput) =>
            Ref.modify(redeemed, (seen) => [
              seen.has(`${audience}:${jti}`),
              new Set([...seen, `${audience}:${jti}`]),
            ]).pipe(
              Effect.flatMap((replayed) => (replayed ? Effect.die('The assertion was used twice') : Effect.void)),
            ),
        },
      })
      .pipe(Effect.provide(compositionContext));

  // what the Shell's API key endpoint asks before it names a company for the key's Principal
  const selection = Context.make(LegalEntityContext, makeLegalEntityContext({ executor })).pipe(
    Context.add(AccessDecisionGate, Context.get(gate, AccessDecisionGate)),
  );

  const seedSitemap = publication.seedTarget('SITEMAP', tenantId, { applicationId });

  /** How the Action API of this world reaches other origins; a proof replaces it to place an owner on its network. */
  const apiFetch = yield* Ref.make(globalThis.fetch);

  return {
    admin,
    adminUrl,
    apiFetch,
    applicationId,
    assortmentReads,
    availabilityReads,
    builder,
    catalogAdmin,
    catalogReads,
    channel,
    contentReads,
    controllerId,
    cryptoServices,
    customerConfigurationId,
    customerReads,
    enrolIntegration,
    integration,
    integrationBinding,
    integrationKeyId,
    inventoryReads,
    issuance,
    keyEnvironment,
    marketId,
    marketReads,
    moduleCredentials,
    offered,
    operator,
    ownerRuntime,
    pricingReads,
    privacyReads,
    received,
    registryReads,
    reviseApplication,
    revision,
    runtime,
    runtimeUrl,
    seedSitemap,
    selection,
    sellable,
    sellerId,
    sellToAnyone,
    shellConfiguration,
    signer,
    snapshot,
    stocked,
    stopSellingToAnyone,
    target,
    taxReads,
    tenantId,
  };
}).pipe(
  // A deployment process reads its environment once: Effect's default provider is one snapshot of the process
  // environment, taken at the first read. The Action API's principal verifier reads its issuer and keys from that
  // default, so it may be taken only after `stubDeploymentEnvironment` states them. The world's own pools read the
  // pool budget as they open, so the world reads the test process's environment through a provider of its own.
  Effect.provideServiceEffect(
    ConfigProvider.ConfigProvider,
    Effect.sync(() => ConfigProvider.fromEnv()),
  ),
);

export type World = Effect.Success<typeof world>;

type OwnerAnswer =
  | typeof CatalogPublicationSourceResponseSchema.Type
  | typeof CatalogTaxCategoryResponseSchema.Type
  | typeof PublicGrossPriceResponseSchema.Type
  | typeof PublicOfferPriceResponseSchema.Type
  | typeof CurrentStorefrontApplicationResponseSchema.Type
  | typeof PublicationDisclosureResponseSchema.Type
  | typeof PublicMinimumQuantityResponseSchema.Type
  | typeof ResolveCommerceMarketResponseSchema.Type
  | typeof RetentionClassificationResponseSchema.Type;

/** What one owner was asked, as its verifier and its Read saw it. */
export interface Asked {
  readonly answer: OwnerAnswer;
  readonly caller: string | undefined;
  readonly legalEntityId: string | undefined;
  readonly owner: AppId;
  readonly principalId: string;
}

const askedBy = (owner: AppId, principal: TrustedPrincipalContext, answer: OwnerAnswer): Asked => ({
  answer,
  caller: readVerifiedGatewayWorkload(principal)?.sourceAppId,
  // the company a builder is delegated in is signed with its workload
  legalEntityId: readVerifiedGatewayWorkload(principal)?.legalEntityId,
  owner,
  principalId: principal.principalId,
});

const transport = (targetModuleKey: string) => ({ correlationId: randomUUID(), targetModuleKey });

export const PERSONAL_CATEGORIES = RECORD_CATEGORIES.filter(
  (category) => RECORD_CLASSIFICATION[category].personalData === 'POSSIBLE_REFERENCE',
);

/**
 * LABELLED TEST SETUP: Retention Rules this test states as approved for the Controller, one per record category that may
 * refer to a person. No rule and no period ships with the software.
 */
export const approveTestRules = Effect.fn('E2E.approveTestRules')(function* approveTestRules(
  w: World,
  controller: string = w.controllerId,
) {
  for (const category of PERSONAL_CATEGORIES) {
    const record = {
      applicability: 'PROSPECTIVE_ONLY',
      authorityRef: 'retention-governance:e2e-test',
      businessStartAt: STARTS_AT,
      businessStartRef: 'event:e2e-test',
      contentScopeRef: contentScopeOfCategory(category),
      controllerRef: 'controller:e2e-test',
      dispositionOutcome: 'RETAIN',
      effectiveFrom: STARTS_AT,
      effectiveTo: null,
      evidenceRefs: ['evidence:e2e-test'],
      policyRef: 'policy:e2e-test',
      policyVersion: 1,
      provenanceRef: 'provenance:e2e-test',
      retentionWindow: { durationDays: 1, kind: 'DURATION' },
      retroactiveApprovalRef: null,
      ruleRef: `e2e-test-rule:${category}`,
      ruleVersion: 1,
      ruleVersionId: `rule-version:e2e-test:${category}`,
    };
    yield* Schema.decodeUnknownEffect(AuthoritativePrivacyRetentionRuleVersionSchema)(record).pipe(Effect.orDie);
    yield* w.admin`insert into privacy.retention_rules (tenant_id, legal_entity_id, action_invocation_id,
        content_scope_ref, effective_from, rule_record, rule_ref, rule_version)
      values (${w.tenantId}::uuid, ${controller}::uuid, ${randomUUID()}::uuid, ${record.contentScopeRef},
        ${record.effectiveFrom}::timestamptz, ${json(record)}::jsonb, ${record.ruleRef}, 1)`;
  }
});

/** One of Content's published Reads, answered as its API encodes it. */
const answerContentRead = (
  reads: (typeof ReadRuntime)['Service'],
  name: string,
  call: Pick<Parameters<(typeof ReadRuntime)['Service']['runRead']>[0], 'input' | 'principal' | 'transport'>,
) =>
  Match.value(name).pipe(
    Match.when('published-content', () =>
      reads
        .runRead({ ...call, registration: publishedContentRead })
        .pipe(Effect.flatMap(Schema.encodeEffect(PublishedContentResponseSchema))),
    ),
    Match.when('published-content-set', () =>
      reads
        .runRead({ ...call, registration: publishedContentSetRead })
        .pipe(Effect.flatMap(Schema.encodeEffect(PublishedContentSetResponseSchema))),
    ),
    Match.orElse(() =>
      reads
        .runRead({ ...call, registration: contentChangesRead })
        .pipe(Effect.flatMap(Schema.encodeEffect(ContentChangesResponseSchema))),
    ),
  );

interface PriceReadCall {
  readonly asked: Ref.Ref<readonly Asked[]>;
  readonly authorization: string;
  readonly input: unknown;
  readonly w: World;
}

/** The three owner Reads behind a public price, each answered by its real registration as its API encodes it. */
const PRICE_READS = new Map<string, (call: PriceReadCall) => Effect.Effect<object>>([
  [
    `/${CATALOG_APP}-api/reads/catalog-tax-category`,
    Effect.fn('E2E.taxCategory')(function* taxCategory({ asked, authorization, input, w }: PriceReadCall) {
      const principal = yield* w.received(CATALOG_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((reads) =>
          reads.runRead({
            input,
            principal,
            registration: catalogTaxCategoryRead,
            transport: transport(CATALOG_MODULE),
          }),
        ),
        Effect.provide(w.catalogReads),
      );
      yield* Ref.update(asked, (all) => [...all, askedBy(CATALOG_APP, principal, answer)]);
      return yield* Schema.encodeEffect(CatalogTaxCategoryResponseSchema)(answer);
    }, Effect.orDie),
  ],
  [
    `/${PRIVACY_APP}-api/reads/retention-classification`,
    Effect.fn('E2E.retentionClassification')(function* classification({
      asked,
      authorization,
      input,
      w,
    }: PriceReadCall) {
      const principal = yield* w.received(PRIVACY_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((reads) =>
          reads.runRead({
            input,
            principal,
            registration: retentionClassificationRead,
            transport: transport(PRIVACY_MODULE),
          }),
        ),
        Effect.provide(w.privacyReads),
        Effect.provide(w.cryptoServices),
      );
      yield* Ref.update(asked, (all) => [...all, askedBy(PRIVACY_APP, principal, answer)]);
      return yield* Schema.encodeEffect(RetentionClassificationResponseSchema)(answer);
    }, Effect.orDie),
  ],
  [
    `/${PRICING_APP}-api/reads/public-offer-price`,
    Effect.fn('E2E.offerPrice')(function* offerPrice({ asked, authorization, input, w }: PriceReadCall) {
      const principal = yield* w.received(PRICING_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((reads) =>
          reads.runRead({ input, principal, registration: publicOfferPriceRead, transport: transport(PRICING_MODULE) }),
        ),
        Effect.provide(w.pricingReads),
      );
      yield* Ref.update(asked, (all) => [...all, askedBy(PRICING_APP, principal, answer)]);
      return yield* Schema.encodeEffect(PublicOfferPriceResponseSchema)(answer);
    }, Effect.orDie),
  ],
  [
    `/${TAX_APP}-api/reads/public-gross-price`,
    Effect.fn('E2E.grossPrice')(function* grossPrice({ asked, authorization, input, w }: PriceReadCall) {
      const principal = yield* w.received(TAX_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((reads) =>
          reads.runRead({ input, principal, registration: publicGrossPriceRead, transport: transport(TAX_MODULE) }),
        ),
        Effect.provide(w.taxReads),
      );
      yield* Ref.update(asked, (all) => [...all, askedBy(TAX_APP, principal, answer)]);
      return yield* Schema.encodeEffect(PublicGrossPriceResponseSchema)(answer);
    }, Effect.orDie),
  ],
]);

interface AvailabilityCall {
  readonly authorization: string;
  readonly host: string;
  readonly input: unknown;
  readonly w: World;
}

/** The availability answer and the five Inventory Reads behind it, each answered by its real registration. */
const AVAILABILITY_READS = new Map<string, (call: AvailabilityCall) => Effect.Effect<object>>([
  [
    `/${AVAILABILITY_APP}-api/reads/publication-availability`,
    Effect.fn('E2E.availability')(function* availabilityAnswer({ authorization, host, input, w }: AvailabilityCall) {
      const principal = yield* w.received(AVAILABILITY_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((reads) =>
          reads.runRead({
            input,
            principal,
            registration: publicationAvailabilityRead,
            transport: transport(AVAILABILITY_MODULE),
          }),
        ),
        Effect.provide(w.availabilityReads),
        // Availability asks the other owners under its own module credential
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS: json([
              { customerConfigurationId: w.customerConfigurationId, tenantId: w.tenantId },
            ]),
            ONTOS_GATEWAY_MODULE_API_KEY: AVAILABILITY_API_KEY,
            ONTOS_SHELL_GATEWAY_BASE_URL: `http://${host}/shell-super-app-api`,
          }),
        ),
      );
      return yield* Schema.encodeEffect(PublicationAvailabilityResponseSchema)(answer);
    }, Effect.orDie),
  ],
  [
    `/${INVENTORY_APP}-api/reads/inventory-backend-configuration-current`,
    Effect.fn('E2E.InventoryBackendConfigurationCurrent')(function* stockRead({
      authorization,
      input,
      w,
    }: AvailabilityCall) {
      const principal = yield* w.received(INVENTORY_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.runRead({
            input,
            principal,
            registration: inventoryBackendConfigurationCurrentRead,
            transport: transport(INVENTORY_MODULE),
          }),
        ),
        Effect.provide(w.inventoryReads),
      );
      return yield* Schema.encodeEffect(InventoryBackendConfigurationCurrentResponseSchema)(answer);
    }, Effect.orDie),
  ],
  [
    `/${INVENTORY_APP}-api/reads/catalog-to-stock-binding-resolution`,
    Effect.fn('E2E.CatalogToStockBindingResolution')(function* stockRead({
      authorization,
      input,
      w,
    }: AvailabilityCall) {
      const principal = yield* w.received(INVENTORY_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.runRead({
            input,
            principal,
            registration: catalogToStockBindingResolutionRead,
            transport: transport(INVENTORY_MODULE),
          }),
        ),
        Effect.provide(w.inventoryReads),
      );
      return yield* Schema.encodeEffect(CatalogToStockBindingResolutionResponseSchema)(answer);
    }, Effect.orDie),
  ],
  [
    `/${INVENTORY_APP}-api/reads/current-relevant-stock-position-set`,
    Effect.fn('E2E.CurrentRelevantStockPositionSet')(function* stockRead({
      authorization,
      input,
      w,
    }: AvailabilityCall) {
      const principal = yield* w.received(INVENTORY_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.runRead({
            input,
            principal,
            registration: currentRelevantStockPositionSetRead,
            transport: transport(INVENTORY_MODULE),
          }),
        ),
        Effect.provide(w.inventoryReads),
      );
      return yield* Schema.encodeEffect(CurrentRelevantStockPositionSetResponseSchema)(answer);
    }, Effect.orDie),
  ],
  [
    `/${INVENTORY_APP}-api/reads/current-stock-evidence-for-availability`,
    Effect.fn('E2E.CurrentStockEvidenceForAvailability')(function* stockRead({
      authorization,
      input,
      w,
    }: AvailabilityCall) {
      const principal = yield* w.received(INVENTORY_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.runRead({
            input,
            principal,
            registration: currentStockEvidenceForAvailabilityRead,
            transport: transport(INVENTORY_MODULE),
          }),
        ),
        Effect.provide(w.inventoryReads),
      );
      return yield* Schema.encodeEffect(CurrentStockEvidenceForAvailabilityResponseSchema)(answer);
    }, Effect.orDie),
  ],
  [
    `/${INVENTORY_APP}-api/reads/stock-sharing-eligibility-resolution`,
    Effect.fn('E2E.StockSharingEligibilityResolution')(function* stockRead({
      authorization,
      input,
      w,
    }: AvailabilityCall) {
      const principal = yield* w.received(INVENTORY_APP, authorization);
      const answer = yield* ReadRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.runRead({
            input,
            principal,
            registration: stockSharingEligibilityResolutionRead,
            transport: transport(INVENTORY_MODULE),
          }),
        ),
        Effect.provide(w.inventoryReads),
      );
      return yield* Schema.encodeEffect(StockSharingEligibilityResolutionResponseSchema)(answer);
    }, Effect.orDie),
  ],
]);

interface PeerRequest {
  readonly authorization: string;
  readonly incoming: HttpServerRequest.HttpServerRequest;
  readonly pathname: string;
  readonly w: World;
}

/** An availability route of the peer, or else no route at all. */
const availabilityOrNoRoute = Effect.fnUntraced(function* availabilityOrNoRoute({
  authorization,
  incoming,
  pathname,
  w,
}: PeerRequest) {
  const read = AVAILABILITY_READS.get(pathname);
  if (read === undefined) {
    yield* Effect.logError('The loopback peer has no such route').pipe(Effect.annotateLogs({ pathname }));
    return HttpServerResponse.empty({ status: 404 });
  }
  const host = incoming.headers['host'] ?? '';
  return yield* read({ authorization, host, input: yield* incoming.json, w }).pipe(
    Effect.flatMap((answer) => HttpServerResponse.json(answer)),
    Effect.catchDefect((defect) =>
      Schema.is(ReadHandlerNotFound)(defect)
        ? HttpServerResponse.json(
            {
              _tag: 'CatalogToStockBindingResolutionNotFoundProblem',
              detail: 'The requested record was not found.',
              status: 404,
              title: 'Not found',
              type: 'about:blank',
            },
            { status: 404 },
          )
        : Effect.die(defect),
    ),
  );
});

/** Routes a test answers beside the peer's own; none leaves the request to the peer. */
type PeerRoutes<E> = (
  request: Omit<PeerRequest, 'w'>,
) => Effect.Effect<Option.Option<HttpServerResponse.HttpServerResponse>, E>;

/** The Shell's answer to a gateway context request, as its contract has it. */
const gatewayContextAnswer = (
  w: World,
  issued: { readonly expiresAt: number; readonly token: string },
  audience: string,
) =>
  HttpServerResponse.json({
    apiBaseUrl: `/${audience}-api`,
    compositionRevision: w.revision,
    expiresAt: issued.expiresAt,
    token: issued.token,
  });

/** The Shell and the owners as one loopback peer, and the source of the approved composition. */
export const servePeers = Effect.fn('E2E.peers')(function* servePeers<E = never>(
  w: World,
  asked: Ref.Ref<readonly Asked[]>,
  routes?: PeerRoutes<E>,
  onDelegationForbidden?: (payload: typeof GatewayDelegatedContextRequestSchema.Type) => Effect.Effect<void>,
) {
  // built at the first request, after the environment names the composition source this peer serves
  let publicationApi: ReturnType<ReturnType<typeof makeChannelPublicationApiRuntime>['createHandler']> | undefined;
  yield* Effect.addFinalizer(() => Effect.promise(async () => await publicationApi?.dispose()).pipe(Effect.orDie));
  const served = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    w.snapshot,
  );
  const signing = yield* Layer.build(w.signer);
  const ownerNamespaces = yield* Layer.build(staffAuthenticationNamespaceRegistryLayer(APP_IDS));
  // Delegation verifies with the issuer’s configuration and includes Shell staff, unlike owner reads.
  const delegation = yield* Layer.build(
    GatewayDelegationVerificationLive.pipe(
      Layer.provideMerge(Layer.succeedContext(signing)),
      Layer.provideMerge(staffAuthenticationNamespaceRegistryLayer(['shell-super-app', ...APP_IDS])),
      Layer.provideMerge(GatewayOriginatorEvidenceLive),
      Layer.provideMerge(w.issuance),
    ),
  ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, w.shellConfiguration), Effect.provide(w.cryptoServices));
  const apiKeyContext = Effect.fnUntraced(function* apiKeyContext(incoming: HttpServerRequest.HttpServerRequest) {
    // LABELLED: Better Auth's key check is not run; the key stands for the integration's recorded binding
    if (incoming.headers['x-api-key'] !== INTEGRATION_API_KEY) {
      return HttpServerResponse.empty({ status: 401 });
    }
    const payload = yield* Schema.decodeUnknownEffect(GatewayContextRequestSchema)(yield* incoming.json);
    const identity = {
      authBindingId: w.integrationBinding,
      authContextRef: `better-auth-api-key:${w.integrationKeyId}`,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key' as const,
      principalId: w.integration,
      tenantId: w.tenantId,
    };
    if (payload.legalEntityId !== undefined) {
      const selected = yield* validateAuthorizedLegalEntity({
        legalEntityId: payload.legalEntityId,
        scope: { ...identity, correlationId: 'e2e-owner-admission' },
      }).pipe(Effect.option, Effect.provide(w.selection));
      if (Option.isNone(selected)) {
        return HttpServerResponse.empty({ status: 403 });
      }
    }
    const principal = yield* Schema.decodeUnknownEffect(GatewayTrustedPrincipalContextSchema)({
      ...identity,
      legalEntityId: payload.legalEntityId,
    });
    const issued = yield* issueGatewayContextAssertion({
      audience: payload.audience,
      compositionRevision: payload.compositionRevision,
      principal,
    }).pipe(Effect.provide(signing));
    return yield* gatewayContextAnswer(w, issued, payload.audience);
  });

  const forwarded = Effect.fnUntraced(function* forwarded(
    incoming: HttpServerRequest.HttpServerRequest,
    pathname: string,
  ) {
    const body = incoming.method === 'GET' ? null : yield* incoming.text;
    publicationApi ??= makeChannelPublicationApiRuntime().createHandler();
    const { handler } = publicationApi;
    const reaching = Context.makeUnsafe<unknown>(new Map([[FetchHttpClient.Fetch.key, yield* Ref.get(w.apiFetch)]]));
    const response = yield* Effect.promise(
      async () =>
        await handler(
          new Request(`http://e2e.test${pathname.slice(PUBLICATION_API_PREFIX.length)}`, {
            body,
            headers: { ...incoming.headers },
            method: incoming.method,
          }),
          reaching,
        ),
    );
    const text = yield* Effect.promise(async () => await response.text());
    if (response.status >= 300) {
      yield* Effect.logError('The admission Action was refused').pipe(
        Effect.annotateLogs({ status: response.status, text }),
      );
    }
    return HttpServerResponse.text(text, {
      contentType: response.headers.get('content-type') ?? 'application/json',
      status: response.status,
    });
  });

  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use((incoming) =>
      Effect.gen(function* respond() {
        const { pathname } = new URL(incoming.url, 'http://e2e.test');
        const authorization = incoming.headers['authorization'] ?? '';
        const own = routes === undefined ? Option.none() : yield* routes({ authorization, incoming, pathname });
        if (Option.isSome(own)) {
          return own.value;
        }
        if (pathname === '/active') {
          return HttpServerResponse.text(served, {
            contentType: 'application/json',
            headers: { 'cache-control': 'no-store' },
          });
        }
        if (pathname === '/shell-super-app-api/auth/api-key/gateway-context') {
          return yield* apiKeyContext(incoming);
        }
        if (pathname === '/shell-super-app-api/auth/delegated/gateway-context') {
          const providerKey = w.moduleCredentials.get(incoming.headers['x-api-key'] ?? '');
          if (providerKey === undefined) {
            return HttpServerResponse.empty({ status: 401 });
          }
          const payload = yield* Schema.decodeUnknownEffect(GatewayDelegatedContextRequestSchema)(yield* incoming.json);
          const issued = yield* issueDelegatedGatewayContextAssertion({
            payload,
            requestCorrelation: 'e2e-owner-admission',
            verifiedProviderKeyId: providerKey,
          }).pipe(
            Effect.provide(delegation),
            Effect.provideService(ConfigProvider.ConfigProvider, w.shellConfiguration),
            Effect.provide(w.cryptoServices),
            Effect.tapErrorTag('GatewayDelegationError', ({ code }) =>
              code === 'forbidden' && onDelegationForbidden !== undefined
                ? onDelegationForbidden(payload)
                : Effect.void,
            ),
          );
          return yield* gatewayContextAnswer(w, issued, payload.audience);
        }
        if (pathname.startsWith(`/${PUBLICATION_APP}-api/`)) {
          return yield* forwarded(incoming, pathname);
        }
        if (pathname === `/${REGISTRY_APP}-api/reads/current-storefront-application`) {
          const principal = yield* w.received(REGISTRY_APP, authorization);
          // the Read runtime decodes the wire input itself
          const input = yield* incoming.json;
          const answer = yield* ReadRuntime.pipe(
            Effect.flatMap((reads) =>
              reads.runRead({
                input,
                principal,
                registration: currentStorefrontApplicationRead,
                transport: transport(REGISTRY_MODULE),
              }),
            ),
            Effect.provide(w.registryReads),
            // as the owner's principal verification provides it: a relayed person's scope is resolved by namespace
            Effect.provide(ownerNamespaces),
          );
          yield* Ref.update(asked, (all) => [...all, askedBy(REGISTRY_APP, principal, answer)]);
          return yield* HttpServerResponse.json(
            yield* Schema.encodeEffect(CurrentStorefrontApplicationResponseSchema)(answer),
          );
        }
        if (pathname === `/${MARKET_APP}-api/reads/resolve-commerce-market`) {
          const principal = yield* w.received(MARKET_APP, authorization);
          // the Read runtime decodes the wire input itself
          const input = yield* incoming.json;
          const answer = yield* ReadRuntime.pipe(
            Effect.flatMap((reads) =>
              reads.runRead({
                input,
                principal,
                registration: resolveCommerceMarketRead,
                transport: transport(MARKET_MODULE),
              }),
            ),
            Effect.provide(w.marketReads),
            // as the owner's principal verification provides it: a relayed person's scope is resolved by namespace
            Effect.provide(ownerNamespaces),
          );
          yield* Ref.update(asked, (all) => [...all, askedBy(MARKET_APP, principal, answer)]);
          return yield* HttpServerResponse.json(
            yield* Schema.encodeEffect(ResolveCommerceMarketResponseSchema)(answer),
          );
        }
        if (pathname === `/${CATALOG_APP}-api/reads/catalog-publication-source`) {
          const principal = yield* w.received(CATALOG_APP, authorization);
          const input = yield* incoming.json;
          const answer = yield* ReadRuntime.pipe(
            Effect.flatMap((reads) =>
              reads.runRead({
                input,
                principal,
                registration: catalogPublicationSourceRead,
                transport: transport(CATALOG_MODULE),
              }),
            ),
            Effect.provide(w.catalogReads),
          );
          yield* Ref.update(asked, (all) => [...all, askedBy(CATALOG_APP, principal, answer)]);
          return yield* HttpServerResponse.json(
            yield* Schema.encodeEffect(CatalogPublicationSourceResponseSchema)(answer),
          );
        }
        const priceRead = PRICE_READS.get(pathname);
        if (priceRead !== undefined) {
          return yield* HttpServerResponse.json(
            yield* priceRead({ asked, authorization, input: yield* incoming.json, w }),
          );
        }
        if (pathname === `/${ASSORTMENT_APP}-api/reads/publication-disclosure`) {
          const principal = yield* w.received(ASSORTMENT_APP, authorization);
          const input = yield* incoming.json;
          const answer = yield* ReadRuntime.pipe(
            Effect.flatMap((reads) =>
              reads.runRead({
                input,
                principal,
                registration: publicationDisclosureRead,
                transport: transport(ASSORTMENT_MODULE),
              }),
            ),
            Effect.provide(w.assortmentReads),
          );
          yield* Ref.update(asked, (all) => [...all, askedBy(ASSORTMENT_APP, principal, answer)]);
          return yield* HttpServerResponse.json(
            yield* Schema.encodeEffect(PublicationDisclosureResponseSchema)(answer),
          );
        }
        if (pathname === `/${CUSTOMER_APP}-api/reads/public-minimum-quantity`) {
          const principal = yield* w.received(CUSTOMER_APP, authorization);
          const input = yield* incoming.json;
          const answer = yield* ReadRuntime.pipe(
            Effect.flatMap((reads) =>
              reads.runRead({
                input,
                principal,
                registration: publicMinimumQuantityRead,
                transport: transport(CUSTOMER_MODULE),
              }),
            ),
            Effect.provide(w.customerReads),
          );
          yield* Ref.update(asked, (all) => [...all, askedBy(CUSTOMER_APP, principal, answer)]);
          return yield* HttpServerResponse.json(
            yield* Schema.encodeEffect(PublicMinimumQuantityResponseSchema)(answer),
          );
        }
        if (pathname.startsWith(`/${CONTENT_APP}-api/reads/`)) {
          const principal = yield* w.received(CONTENT_APP, authorization);
          const call = { input: yield* incoming.json, principal, transport: transport(CONTENT_MODULE) };
          const name = pathname.slice(pathname.lastIndexOf('/') + 1);
          return yield* ReadRuntime.pipe(
            Effect.flatMap((reads) => answerContentRead(reads, name, call)),
            Effect.provide(w.contentReads),
            // Content calls the Storefront Registry under its own module credential
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                ONTOS_GATEWAY_MODULE_API_KEY: CONTENT_API_KEY,
                ONTOS_SHELL_GATEWAY_BASE_URL: `http://${incoming.headers['host'] ?? ''}/shell-super-app-api`,
              }),
            ),
            Effect.flatMap((body) => HttpServerResponse.json(body)),
            // a refusal with a status of its own reaches the caller as the owner's API states it
            Effect.catchTag('ReadPolicyDenied', ({ httpStatus, reason }) =>
              HttpServerResponse.json(
                {
                  _tag: 'ContentChangesPolicyConflictProblem',
                  detail: reason,
                  status: httpStatus,
                  title: 'Conflict',
                  type: 'about:blank',
                },
                { contentType: 'application/problem+json', status: httpStatus },
              ),
            ),
          );
        }
        return yield* availabilityOrNoRoute({ authorization, incoming, pathname, w });
      }).pipe(
        Effect.tapCause((cause) => Effect.logError('The loopback peer failed', incoming.url, cause)),
        Effect.orDie,
      ),
    ),
  );
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The loopback peer must bind one TCP server');
  }
  return `http://127.0.0.1:${server.address.port}`;
});

export const Rows = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));

/** The variables both composed proofs state for the deployment whose peers answer at `origin`. */
export const stubDeploymentEnvironment = Effect.fn('E2E.environment')(function* stubDeploymentEnvironment(
  w: World,
  origin: string,
) {
  yield* Effect.addFinalizer(() => Effect.sync(() => rs.unstubAllEnvs()));
  rs.stubEnv('ONTOS_GATEWAY_ISSUER', ISSUER);
  rs.stubEnv('ONTOS_GATEWAY_PUBLIC_JWKS', w.keyEnvironment.ONTOS_GATEWAY_PUBLIC_JWKS);
  rs.stubEnv('ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL', `${origin}/active`);
  rs.stubEnv('ONTOS_SHELL_GATEWAY_BASE_URL', `${origin}/shell-super-app-api`);
  rs.stubEnv('ONTOS_GATEWAY_MODULE_API_KEY', MODULE_API_KEY);
  rs.stubEnv(
    'ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS',
    json([{ apiKey: INTEGRATION_API_KEY, tenantId: w.tenantId }]),
  );
  rs.stubEnv('ONTOS_CHANNEL_PUBLICATION_SCHEDULER_TENANTS', json([w.tenantId]));
  rs.stubEnv(
    'ONTOS_CHANNEL_PUBLICATION_RECORD_CONTROLLERS',
    json([{ legalEntityId: w.controllerId, tenantId: w.tenantId }]),
  );
});

/** Runs a worker loop beside the Shell's matcher, which turns what was announced into deliveries. */
export const forkDeliveries = Effect.fn('E2E.deliveries')(function* forkDeliveries<A, E, R>(
  w: World,
  loop: Effect.Effect<A, E, R>,
) {
  yield* loop.pipe(
    Effect.tapCause((cause) => Effect.logError('The worker loop failed', cause)),
    Effect.forkScoped,
  );
  yield* matchTestCoreOutbox(w.revision).pipe(
    Effect.repeat(Schedule.spaced('300 millis')),
    Effect.provideService(PgClient.PgClient, w.runtime),
    Effect.forkScoped,
  );
});

/** LABELLED TEST SETUP: a staff member of the Tenant with a current session and one role. */
export const signedInOperator = Effect.fn('E2E.operator')(function* signedInOperator(
  w: World,
  capabilityKeys: readonly string[],
) {
  const principalId = randomUUID();
  const authBindingId = randomUUID();
  const sessionId = randomUUID();
  const { admin, tenantId } = w;
  yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
    values (${principalId}::uuid, ${tenantId}::uuid, 'human', 'FICTIONAL operator', 'active')`;
  yield* admin`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
    values (${authBindingId}::uuid, ${tenantId}::uuid, ${principalId}::uuid, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'user', ${principalId}, 'active')`;
  yield* admin`insert into auth."user" (id, name, email, email_verified, banned)
    values (${principalId}, 'FICTIONAL operator', ${[principalId, 'fictional.example'].join('@')}, true, false)`;
  yield* admin`insert into auth."session" (id, expires_at, token, updated_at, user_id, active_tenant_id)
    values (${sessionId}, now() + interval '1 hour', ${sessionId}, now(), ${principalId}, ${tenantId}::uuid)`;
  yield* grantTestTenantRoleAccess({
    ...(yield* environmentTestAccessTarget),
    holders: [{ capabilityKeys, principalId }],
    legalEntityIds: [w.sellerId],
    tenantId,
  });
  return yield* Schema.decodeUnknownEffect(GatewayTrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: `better-auth-session:${sessionId}`,
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'session',
    principalId,
    tenantId,
  });
});
