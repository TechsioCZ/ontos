import { r2ImageHostLayer } from '@app/core-runtime/media/image-storage';
import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { merchandiseBackendRegistration } from '../vertical.runtime-declaration.ts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  makeActionRuntimeLive,
  ContextAccessLive as GovernedContextAccessLive,
  CorePersistenceLive as GovernedCorePersistenceLive,
  DatabaseConfigLive as GovernedDatabaseConfigLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive as GovernedTenantModuleStateServiceLive,
  CoreDatabasePool as GovernedCoreDatabasePool,
  DATABASE_POOLS as GOVERNED_DATABASE_POOLS,
} from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive as GovernedModuleEntrypointGatewayLive,
  ModuleStateGateLive as GovernedModuleStateGateLive,
  OperationalScopeResolverLive as GovernedOperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { ActiveApplicationCompositionConfigLive as GovernedApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ultramodernDeliveryUnit, ultramodernApiMarker } from '../shared/ultramodern-build.ts';
import { ActiveApplicationCompositionSourceLive as GovernedApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient as GovernedFetchHttpClient } from 'effect/http';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { merchandiseApi, merchandiseOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { MerchandiseStaffFirstBuildLive } from '../src/services/merchandise-staff-index.service.ts';
import { merchandiseStaffSearchDeployment } from '../src/staff-search.registrations.ts';

// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { agentReviewReadApiLive } from './agent-review-read-server.ts';
import { applyCommandActionApiLive } from './apply-command-action-server.ts';
import { bootstrapPlaygroundCatalogActionApiLive } from './bootstrap-playground-catalog-action-server.ts';
import { changeOrderStatusActionApiLive } from './change-order-status-action-server.ts';
import { changeProductImagesActionApiLive } from './change-product-images-action-server.ts';
import { cleanupDemoActionApiLive } from './cleanup-demo-action-server.ts';
import { demoCatalogRevisionReadApiLive } from './demo-catalog-revision-read-server.ts';
import { demoOrderExportReadApiLive } from './demo-order-export-read-server.ts';
import { homepageSectionsPreviewReadApiLive } from './homepage-sections-preview-read-server.ts';
import { homepageSectionsReadApiLive } from './homepage-sections-read-server.ts';
import { homepageSectionVariantsReadApiLive } from './homepage-section-variants-read-server.ts';
import { importSourceCatalogActionApiLive } from './import-source-catalog-action-server.ts';
import { manageCatalogActionApiLive } from './manage-catalog-action-server.ts';
import { manageHomepageSectionsActionApiLive } from './manage-homepage-sections-action-server.ts';
import { manageMarketsActionApiLive } from './manage-markets-action-server.ts';
import { mediaReadApiLive } from './media-read-server.ts';
import { orderDetailReadApiLive } from './order-detail-read-server.ts';
import { placeStorefrontOrderActionApiLive } from './place-storefront-order-action-server.ts';
import { productDetailReadApiLive } from './product-detail-read-server.ts';
import { proposeOrderChangesActionApiLive } from './propose-order-changes-action-server.ts';
import { recordOrderErpImportActionApiLive } from './record-order-erp-import-action-server.ts';
import { recordsReadApiLive } from './records-read-server.ts';
import { recordStockMovementActionApiLive } from './record-stock-movement-action-server.ts';
import { resolvedHomepageSectionsReadApiLive } from './resolved-homepage-sections-read-server.ts';
import { reviewOrderChangesActionApiLive } from './review-order-changes-action-server.ts';
import { variantSalesRankingReadApiLive } from './variant-sales-ranking-read-server.ts';
// </generated-governed-http-handler-imports>

/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const governedCorePersistenceLive = GovernedCorePersistenceLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.succeed(GovernedCoreDatabasePool, GOVERNED_DATABASE_POOLS.ownerRequest)),
);

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

const governedCompositionHttpClientLive = GovernedFetchHttpClient.layer.pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.succeed(GovernedFetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
  ),
);
const governedApplicationCompositionSourceLive = GovernedApplicationCompositionSourceLive.pipe(
  GovernedReadLayer.provide(governedCompositionHttpClientLive),
);
const governedActiveApplicationCompositionLive = GovernedApplicationCompositionConfigLive.pipe(
  GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
);

const governedTenantModuleStateServiceLive = GovernedTenantModuleStateServiceLive.pipe(
  GovernedReadLayer.provide(governedCorePersistenceLive),
);
const governedModuleStateGateLive = GovernedModuleStateGateLive.pipe(
  GovernedReadLayer.provide(governedTenantModuleStateServiceLive),
);
const governedAccessEnforcementLive = AccessDecisionLive.pipe(
  GovernedReadLayer.provideMerge(AccessEnforcementPortsLive),
  GovernedReadLayer.provide(TenantIntentLoaderLive),
  GovernedReadLayer.provide(governedCorePersistenceLive),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
  GovernedReadLayer.provide(nodeCryptoLayer),
);
const governedReadRuntimeDependenciesLive = GovernedReadLayer.mergeAll(
  governedCorePersistenceLive,
  GovernedContextAccessLive,
  GovernedModuleEntrypointGatewayLive.pipe(GovernedReadLayer.provide(governedModuleStateGateLive)),
  GovernedOperationalScopeResolverLive.pipe(
    GovernedReadLayer.provide(
      GovernedReadLayer.mergeAll(governedCorePersistenceLive, GovernedContextAccessLive, governedAccessEnforcementLive),
    ),
  ),
  governedAccessEnforcementLive,
);
const governedReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, merchandiseBackendRegistration).pipe(
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
  GovernedReadLayer.provide(governedActiveApplicationCompositionLive),
  GovernedReadLayer.provide(
    ModuleCallRouteLive.pipe(
      GovernedReadLayer.provide(GovernedReadLayer.mergeAll(nodeCryptoLayer, governedCompositionHttpClientLive)),
    ),
  ),
);

const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(
  ultramodernDeliveryUnit,
  merchandiseBackendRegistration,
).pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedReadRuntimeDependenciesLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      governedModuleStateGateLive,
      governedActiveApplicationCompositionLive,
    ),
  ),
);

const governedActionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, merchandiseBackendRegistration).pipe(
  GovernedReadLayer.provideMerge(ownerActionApprovalsLive),
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedReadRuntimeDependenciesLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      governedModuleStateGateLive,
      governedActiveApplicationCompositionLive,
    ),
  ),
);

/**
 * Merchandise's OntOS Search staff writers: every command writes the entries of the orders and products it changed in
 * its own transaction, and the first builds fill the units Core provisioned, each as Merchandise's own writer only.
 */
const merchandiseStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: merchandiseStaffSearchDeployment,
  writerModuleKey: 'demo.merchandise',
});

/** The first builds of the Order and Product staff units for every Tenant Core provisioned them in. */
const merchandiseStaffFirstBuildLive = MerchandiseStaffFirstBuildLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.mergeAll(governedCorePersistenceLive, merchandiseStaffWritersLive)),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  HttpApiBuilder.group(merchandiseApi, 'ownerActionApprovals', (handlers) =>
    handlers
      .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
      .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
  ).pipe(
    GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
    GovernedReadLayer.provide(governedActionRuntimeLive),
  ),
  // <generated-governed-http-handler-layers>
  agentReviewReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  applyCommandActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  bootstrapPlaygroundCatalogActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  changeOrderStatusActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  changeProductImagesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  cleanupDemoActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  demoCatalogRevisionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  demoOrderExportReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  homepageSectionsPreviewReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  homepageSectionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  homepageSectionVariantsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  importSourceCatalogActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageCatalogActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageHomepageSectionsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageMarketsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  mediaReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  orderDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  placeStorefrontOrderActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  productDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  proposeOrderChangesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  recordOrderErpImportActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  recordsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  recordStockMovementActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  resolvedHomepageSectionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  reviewOrderChangesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  variantSalesRankingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      GovernedActionPrincipalVerifierLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
      GovernedGatewayAssertionRedemptionLive.pipe(GovernedReadLayer.provide(GatewayAssertionRedemptionDatabaseLive)),
    ),
  ),
  // </generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  GovernedReadLayer.provide(merchandiseStaffWritersLive),
  GovernedReadLayer.provide(merchandiseStaffFirstBuildLive),
);

const operationAttributes = (operationContext: OperationContext) => ({
  'modernjs.operation.id': operationContext.operationId,
  'modernjs.operation.method': operationContext.method,
  'modernjs.operation.route': operationContext.routePath,
  'modernjs.operation.source': operationContext.source,
});

const merchandiseReadinessLayer = HttpApiBuilder.group(merchandiseApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    Effect.succeed({
      checks: {
        api: 'ready' as const,
        moduleFederation: 'ready' as const,
        ssr: 'ready' as const,
        translations: 'ready' as const,
      },
      marker: ultramodernApiMarker,
      status: 'ready' as const,
      versionSkew: 'none' as const,
    }).pipe(
      Effect.withSpan('ultramodern.api.merchandise.readiness', {
        attributes: operationAttributes(merchandiseOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const apiHandlersLive = merchandiseReadinessLayer;
const localObservabilityLive = GovernedReadLayer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  GovernedReadLayer.effect(Tracer.Tracer, Tracer.Tracer),
  GovernedReadLayer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  GovernedReadLayer.provideMerge(localObservabilityLive),
);
const governedResolvedApiHandlersLive = GovernedReadLayer.mergeAll(apiHandlersLive, governedReadApiHandlersLive).pipe(
  GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
  GovernedReadLayer.provide(
    r2ImageHostLayer('merchandise').pipe(GovernedReadLayer.provide(governedCompositionHttpClientLive)),
  ),
  GovernedReadLayer.provide(databaseIdentitiesLive),
  GovernedReadLayer.provide(nodeCryptoLayer),
  GovernedReadLayer.provide(runtimeObservabilityLive),
  GovernedReadLayer.orDie,
);

export const makeMerchandiseApiRuntime = () =>
  assembleEffectBffRuntime({
    api: merchandiseApi,
    handlers: governedResolvedApiHandlersLive,
    transport: requestTelemetryMiddleware.pipe(GovernedReadLayer.provideMerge(runtimeObservabilityLive)),
  });
const apiRuntime = makeMerchandiseApiRuntime();

export default apiRuntime;
