import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { PgClient } from '@effect/sql-pg';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import type { OwnerActionApprovals } from '@app/core-runtime/access/approvals/owner-runtime';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { inventoryRegistration } from '../vertical.registration.ts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { stockLocationStaffIndexUnit } from '../src/search/stock-location.staff-index.ts';
import { InventoryStaffFirstBuildLive } from '../src/services/inventory-staff-index.service.ts';
import { StockItemSavepointsLive } from '../src/services/stock-item-savepoints.service.ts';
import type { StockItemSavepoints } from '../src/services/stock-item-savepoints.service.ts';
import { inventoryStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ActionAuthorizationPreflightDatabaseLive,
  makeActionRuntimeLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { ActionRuntime, GatewayAssertionRedemptionService, ReadRuntime } from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import type { EffectBffRuntimeAssembly } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime, HttpRouter } from '@modern-js/bff-effect/effect-edge';
import { Layer as GovernedReadLayer, References, Tracer, Logger } from 'effect';
import { FetchHttpClient } from 'effect/http';

// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  GatewayAssertionRedemptionDatabaseLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { catalogToStockBindingResolutionReadApiLive } from './catalog-to-stock-binding-resolution-read-server.ts';
import { catalogVariantOnHandPageReadApiLive } from './catalog-variant-on-hand-page-read-server.ts';
import { changeStockSharingEligibilityActionApiLive } from './change-stock-sharing-eligibility-action-server.ts';
import { commitmentProtectionVerificationReadApiLive } from './commitment-protection-verification-read-server.ts';
import { compensateInventoryPreCommitActionApiLive } from './compensate-inventory-pre-commit-action-server.ts';
import { correctCatalogToStockBindingActionApiLive } from './correct-catalog-to-stock-binding-action-server.ts';
import { correctExternalStockCorrelationActionApiLive } from './correct-external-stock-correlation-action-server.ts';
import { correctStockPositionActionApiLive } from './correct-stock-position-action-server.ts';
import { createInventoryReservationActionApiLive } from './create-inventory-reservation-action-server.ts';
import { createStockLocationActionApiLive } from './create-stock-location-action-server.ts';
import { currentRelevantStockPositionSetReadApiLive } from './current-relevant-stock-position-set-read-server.ts';
import { currentStockEvidenceForAvailabilityReadApiLive } from './current-stock-evidence-for-availability-read-server.ts';
import { defineSourceProvisioningPolicyActionApiLive } from './define-source-provisioning-policy-action-server.ts';
import { endCatalogToStockBindingActionApiLive } from './end-catalog-to-stock-binding-action-server.ts';
import { endExternalStockCorrelationActionApiLive } from './end-external-stock-correlation-action-server.ts';
import { endStockSharingEligibilityActionApiLive } from './end-stock-sharing-eligibility-action-server.ts';
import { establishCatalogToStockBindingActionApiLive } from './establish-catalog-to-stock-binding-action-server.ts';
import { establishCommitmentProtectionActionApiLive } from './establish-commitment-protection-action-server.ts';
import { establishExternalStockCorrelationActionApiLive } from './establish-external-stock-correlation-action-server.ts';
import { establishStockPositionActionApiLive } from './establish-stock-position-action-server.ts';
import { establishStockSharingEligibilityActionApiLive } from './establish-stock-sharing-eligibility-action-server.ts';
import { grantStaffStockSourceAuthorityActionApiLive } from './grant-staff-stock-source-authority-action-server.ts';
import { importSourceAssertionActionApiLive } from './import-source-assertion-action-server.ts';
import { inventoryBackendConfigurationCurrentReadApiLive } from './inventory-backend-configuration-current-read-server.ts';
import { inventoryEffectOutcomeReadApiLive } from './inventory-effect-outcome-read-server.ts';
import { inventoryReconciliationEvidenceReadApiLive } from './inventory-reconciliation-evidence-read-server.ts';
import { inventoryReservationDetailReadApiLive } from './inventory-reservation-detail-read-server.ts';
import { inventorySourceConflictDetailReadApiLive } from './inventory-source-conflict-detail-read-server.ts';
import { inventorySourceImportReceiptReadApiLive } from './inventory-source-import-receipt-read-server.ts';
import { provisionSourceStockItemActionApiLive } from './provision-source-stock-item-action-server.ts';
import { provisionSourceStockItemsBulkActionApiLive } from './provision-source-stock-items-bulk-action-server.ts';
import { recordOpeningCountActionApiLive } from './record-opening-count-action-server.ts';
import { recoverInventoryEffectActionApiLive } from './recover-inventory-effect-action-server.ts';
import { registerStockItemActionApiLive } from './register-stock-item-action-server.ts';
import { releaseInventoryReservationActionApiLive } from './release-inventory-reservation-action-server.ts';
import { reservationConfirmationVerificationReadApiLive } from './reservation-confirmation-verification-read-server.ts';
import { resolveInventorySourceConflictActionApiLive } from './resolve-inventory-source-conflict-action-server.ts';
import { selectInventoryBackendActionApiLive } from './select-inventory-backend-action-server.ts';
import { sourceStockItemProvisioningReceiptReadApiLive } from './source-stock-item-provisioning-receipt-read-server.ts';
import { sourceStockPositionResolutionReadApiLive } from './source-stock-position-resolution-read-server.ts';
import { stockIssueActionApiLive } from './stock-issue-action-server.ts';
import { stockLocationDetailReadApiLive } from './stock-location-detail-read-server.ts';
import { stockReceiptActionApiLive } from './stock-receipt-action-server.ts';
import { stockSharingEligibilityResolutionReadApiLive } from './stock-sharing-eligibility-resolution-read-server.ts';
import { stockSharingPositionPageReadApiLive } from './stock-sharing-position-page-read-server.ts';
// </generated-governed-http-handler-imports>

import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { defineSourceProvisioningPolicyCommitApiLive } from './define-source-provisioning-policy-commit-server.ts';
import { inventoryApi, inventoryOperationContexts } from '../shared/api.ts';
import { importSourceAssertionOwnerAuthorizationOverlayLive } from '../src/persistence/import-source-assertion-owner-authorization.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const inventoryReadinessLayer = HttpApiBuilder.group(inventoryApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    Effect.succeed({
      checks: {
        api: 'ready' as const,
        moduleFederation: 'ready' as const,
        ssr: 'ready' as const,
        translations: 'ready' as const,
      },
      marker: {
        ...ultramodernApiMarker,
        kind: 'microvertical-delivery-unit' as const,
        schemaVersion: 1 as const,
      },
      status: 'ready' as const,
      versionSkew: 'none' as const,
    }).pipe(
      Effect.withSpan('ultramodern.api.inventory.readiness', {
        attributes: microVerticalOperationAttributes(inventoryOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);

const compositionHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(compositionHttpClientLive));
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
);

const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(corePersistenceLive));
const moduleStateGateLive = ModuleStateGateLive.pipe(Layer.provide(tenantModuleStateServiceLive));
const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(corePersistenceLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(nodeCryptoLayer),
);
const operationalScopeResolverLive = OperationalScopeResolverLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive)),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
const inventoryReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, inventoryRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      ContextAccessLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(nodeCryptoLayer),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, compositionHttpClientLive)))),
);

const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, inventoryRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      activeApplicationCompositionLive,
      corePersistenceLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      importSourceAssertionOwnerAuthorizationOverlayLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(nodeCryptoLayer),
);

const inventoryActionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, inventoryRegistration).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provide(
    Layer.mergeAll(
      activeApplicationCompositionLive,
      corePersistenceLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      importSourceAssertionOwnerAuthorizationOverlayLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(nodeCryptoLayer),
);

/** The savepoints of a bulk Action's ERP items, on the Core pool its Action runtime holds the transaction on. */
const stockItemSavepointsLive = StockItemSavepointsLive.pipe(
  Layer.provide(ActionAuthorizationPreflightDatabaseLive),
  Layer.provide(corePersistenceLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(DatabaseConfigLive),
);
const productionActionRuntimeLive = inventoryActionRuntimeLive.pipe(Layer.provideMerge(stockItemSavepointsLive));

const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(
    GatewayAssertionRedemptionDatabaseLive.pipe(Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient))),
  ),
  Layer.provide(DatabaseConfigLive),
);

/**
 * Inventory's OntOS Search staff writers: its Actions write the Stock Location and Source Conflict entries in their
 * own transactions, and the first builds fill every Inventory unit Core provisioned, each as Inventory's own writer.
 */
const inventoryStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: inventoryStaffSearchDeployment,
  writerModuleKey: stockLocationStaffIndexUnit.writerModuleKey,
});

/** The first builds of the Inventory staff units for every Tenant Core provisioned them in. */
const inventoryStaffFirstBuildLive = InventoryStaffFirstBuildLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, inventoryStaffWritersLive, databaseIdentitiesLive)),
  Layer.provide(DatabaseConfigLive),
);

type InventoryApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof inventoryReadRuntimeLive>>,
  actionRuntime: Layer.Layer<
    ActionRuntime | OwnerActionApprovals | StockItemSavepoints,
    Layer.Error<typeof productionActionRuntimeLive>
  >,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
  /** The first builds of the Inventory staff units; production runs them, a test of the HTTP assembly need not. */
  staffFirstBuild?: Layer.Layer<never, Layer.Error<typeof inventoryStaffFirstBuildLive>>,
];

type InventoryApiGroups = (typeof inventoryApi.groups)[keyof typeof inventoryApi.groups];

export const makeInventoryApiRuntime = (
  ...args: InventoryApiRuntimeArguments
): EffectBffDefinition<typeof inventoryApi> & EffectBffRuntime<typeof inventoryApi> => {
  const [governedReadRuntimeLive, governedActionRuntimeLive, gatewayAssertionRedemption, staffFirstBuild] = args;
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    inventoryReadinessLayer,
    HttpApiBuilder.group(inventoryApi, 'ownerActionApprovals', (handlers) =>
      handlers
        .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
        .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
    ).pipe(
      GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    defineSourceProvisioningPolicyCommitApiLive.pipe(Layer.provide(governedActionRuntimeLive)),
    // <generated-governed-http-handler-layers>
    catalogToStockBindingResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogVariantOnHandPageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    changeStockSharingEligibilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    commitmentProtectionVerificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    compensateInventoryPreCommitActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    correctCatalogToStockBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    correctExternalStockCorrelationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    correctStockPositionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createInventoryReservationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createStockLocationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    currentRelevantStockPositionSetReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    currentStockEvidenceForAvailabilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    defineSourceProvisioningPolicyActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    endCatalogToStockBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    endExternalStockCorrelationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    endStockSharingEligibilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    establishCatalogToStockBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    establishCommitmentProtectionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    establishExternalStockCorrelationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    establishStockPositionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    establishStockSharingEligibilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    grantStaffStockSourceAuthorityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    importSourceAssertionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    inventoryBackendConfigurationCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    inventoryEffectOutcomeReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    inventoryReconciliationEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    inventoryReservationDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    inventorySourceConflictDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    inventorySourceImportReceiptReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    provisionSourceStockItemActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    provisionSourceStockItemsBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordOpeningCountActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recoverInventoryEffectActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    registerStockItemActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    releaseInventoryReservationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reservationConfirmationVerificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    resolveInventorySourceConflictActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    selectInventoryBackendActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    sourceStockItemProvisioningReceiptReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourceStockPositionResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    stockIssueActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    stockLocationDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    stockReceiptActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    stockSharingEligibilityResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    stockSharingPositionPageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(
    Layer.provide(inventoryStaffWritersLive),
    // The first builds of the staff units run for the lifetime of the handler layer; they serve no route.
    Layer.provide(staffFirstBuild ?? Layer.empty),
    Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)),
    Layer.provide(compositionSourceLive),
  );
  type InventoryHandlerRequirements =
    | (typeof apiHandlersLive extends Layer.Layer<infer _Services, infer _Error, infer Requirements>
        ? Requirements
        : never)
    | HttpRouter.HttpRouter;
  const resolvedApiHandlersLive: EffectBffRuntimeAssembly<
    'InventoryApi',
    InventoryApiGroups,
    InventoryHandlerRequirements
  >['handlers'] = apiHandlersLive.pipe(
    Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, nodeCryptoLayer, databaseIdentitiesLive)),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );

  return assembleEffectBffRuntime({
    api: inventoryApi,
    handlers: resolvedApiHandlersLive,
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });
};

const apiRuntime: EffectBffDefinition<typeof inventoryApi> & EffectBffRuntime<typeof inventoryApi> =
  makeInventoryApiRuntime(
    inventoryReadRuntimeLive,
    productionActionRuntimeLive,
    productionGatewayAssertionRedemptionLive,
    inventoryStaffFirstBuildLive,
  );

export default apiRuntime;
