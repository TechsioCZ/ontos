import { r2ImageHostLayer } from '@app/core-runtime/media/image-storage';
import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { catalogDocumentDisclosureReadApiLive } from './catalog-document-disclosure-read-server.ts';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import type { OwnerActionApprovals } from '@app/core-runtime/access/approvals/owner-runtime';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { productStaffIndexUnit } from '../src/search/product.staff-index.ts';
import { CatalogStaffFirstBuildLive } from '../src/services/catalog-staff-index.service.ts';
import { CatalogRecordStaffFirstBuildLive } from '../src/services/catalog-record-staff-index.service.ts';
import { CatalogSellableStaffFirstBuildLive } from '../src/services/catalog-sellable-staff-index.service.ts';
import { CatalogItemSavepointsLive } from '../src/services/catalog-item-savepoints.service.ts';
import type { CatalogItemSavepoints } from '../src/services/catalog-item-savepoints.service.ts';
import { catalogStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import { catalogBackendRegistration } from '../vertical.runtime-declaration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ActionAuthorizationPreflightDatabaseLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
  makeActionRuntimeLive,
} from '@app/core-runtime';
import type { ActionRuntime, GatewayAssertionRedemptionService, ReadRuntime } from '@app/core-runtime';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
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
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import type { EffectBffRuntimeAssembly } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, HttpRouter, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { PgClient } from '@effect/sql-pg';
import { Layer as GovernedReadLayer, References, Schema, Tracer, Logger } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { FetchHttpClient } from 'effect/http';
import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { catalogImportAcceptanceServiceFactoryLive } from '../src/persistence/catalog-import-acceptance-service.ts';
import { catalogLocalOverrideServiceFactoryLive } from '../src/persistence/catalog-local-override-service.ts';
import { catalogSourceActionPersistenceFactoryLive } from '../src/persistence/catalog-source-action-persistence.ts';
import { catalogExternalCorrelationResolverLive } from '../src/persistence/external-correlation-resolver.ts';
import { cartOpenSelectionPopulationLive } from './cart-open-selection-population.ts';
// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { activateLocalOverrideActionApiLive } from './activate-local-override-action-server.ts';
import { activateLocalOverrideRecoveryReadApiLive } from './activate-local-override-recovery-read-server.ts';
import { activatePackageDefinitionActionApiLive } from './activate-package-definition-action-server.ts';
import { activatePackageDefinitionRecoveryReadApiLive } from './activate-package-definition-recovery-read-server.ts';
import { activatePackageOptionActionApiLive } from './activate-package-option-action-server.ts';
import { activatePackageOptionRecoveryReadApiLive } from './activate-package-option-recovery-read-server.ts';
import { addProductCategoryAssignmentActionApiLive } from './add-product-category-assignment-action-server.ts';
import { addProductCategoryAssignmentRecoveryReadApiLive } from './add-product-category-assignment-recovery-read-server.ts';
import { assertSizeEquivalenceActionApiLive } from './assert-size-equivalence-action-server.ts';
import { assertSizeEquivalenceRecoveryReadApiLive } from './assert-size-equivalence-recovery-read-server.ts';
import { assignCatalogMediaActionApiLive } from './assign-catalog-media-action-server.ts';
import { assignCatalogMediaRecoveryReadApiLive } from './assign-catalog-media-recovery-read-server.ts';
import { assignSkuActionApiLive } from './assign-sku-action-server.ts';
import { assignSkusBulkActionApiLive } from './assign-skus-bulk-action-server.ts';
import { assignSkuRecoveryReadApiLive } from './assign-sku-recovery-read-server.ts';
import { assortmentProductClassificationBatchV1ReadApiLive } from './assortment-product-classification-batch-v1-read-server.ts';
import { assortmentProductClassificationV1ReadApiLive } from './assortment-product-classification-v1-read-server.ts';
import { assortmentProductCurrentReadApiLive } from './assortment-product-current-read-server.ts';
import { assortmentSelectionAssessmentV1ReadApiLive } from './assortment-selection-assessment-v1-read-server.ts';
import { assortmentSetCompositionV1ReadApiLive } from './assortment-set-composition-v1-read-server.ts';
import { attributeDefinitionDetailReadApiLive } from './attribute-definition-detail-read-server.ts';
import { bindInitialVariantSourceActionApiLive } from './bind-initial-variant-source-action-server.ts';
import { bindInitialVariantSourceRecoveryReadApiLive } from './bind-initial-variant-source-recovery-read-server.ts';
import { brandCurrentReadApiLive } from './brand-current-read-server.ts';
import { brandHistoryReadApiLive } from './brand-history-read-server.ts';
import { catalogCategorySourceReadApiLive } from './catalog-category-source-read-server.ts';
import { catalogDocumentCurrentReadApiLive } from './catalog-document-current-read-server.ts';
import { catalogMediaContentReadApiLive } from './catalog-media-content-read-server.ts';
import { catalogMediaCurrentReadApiLive } from './catalog-media-current-read-server.ts';
import { catalogProductInventoryReadApiLive } from './catalog-product-inventory-read-server.ts';
import { catalogPublicationSourceReadApiLive } from './catalog-publication-source-read-server.ts';
import { catalogRetailSearchPricingReadApiLive } from './catalog-retail-search-pricing-read-server.ts';
import { catalogSearchCurrentnessReadApiLive } from './catalog-search-currentness-read-server.ts';
import { catalogSearchPricingReadApiLive } from './catalog-search-pricing-read-server.ts';
import { catalogSearchSelectionsReadApiLive } from './catalog-search-selections-read-server.ts';
import { catalogSearchSourceReadApiLive } from './catalog-search-source-read-server.ts';
import { catalogSourceProductPageReadApiLive } from './catalog-source-product-page-read-server.ts';
import { catalogSourceProductsReadApiLive } from './catalog-source-products-read-server.ts';
import { catalogSourceResolutionReadApiLive } from './catalog-source-resolution-read-server.ts';
import { catalogTaxCategoryReadApiLive } from './catalog-tax-category-read-server.ts';
import { changeLocalOverrideActionApiLive } from './change-local-override-action-server.ts';
import { changeLocalOverrideRecoveryReadApiLive } from './change-local-override-recovery-read-server.ts';
import { changeProductManufacturerActionApiLive } from './change-product-manufacturer-action-server.ts';
import { changeProductManufacturerRecoveryReadApiLive } from './change-product-manufacturer-recovery-read-server.ts';
import { changeProductRelationshipActionApiLive } from './change-product-relationship-action-server.ts';
import { changeProductRelationshipRecoveryReadApiLive } from './change-product-relationship-recovery-read-server.ts';
import { changeVariantActionApiLive } from './change-variant-action-server.ts';
import { changeVariantRecoveryReadApiLive } from './change-variant-recovery-read-server.ts';
import { colorCurrentReadApiLive } from './color-current-read-server.ts';
import { colorHistoryReadApiLive } from './color-history-read-server.ts';
import { confirmGtinActionApiLive } from './confirm-gtin-action-server.ts';
import { confirmGtinRecoveryReadApiLive } from './confirm-gtin-recovery-read-server.ts';
import { confirmVariantCombinationActionApiLive } from './confirm-variant-combination-action-server.ts';
import { confirmVariantCombinationRecoveryReadApiLive } from './confirm-variant-combination-recovery-read-server.ts';
import { controlledAttributeValueDetailReadApiLive } from './controlled-attribute-value-detail-read-server.ts';
import { correctGtinActionApiLive } from './correct-gtin-action-server.ts';
import { correctGtinRecoveryReadApiLive } from './correct-gtin-recovery-read-server.ts';
import { correctProductActionApiLive } from './correct-product-action-server.ts';
import { correctProductRecoveryReadApiLive } from './correct-product-recovery-read-server.ts';
import { correctSkuActionApiLive } from './correct-sku-action-server.ts';
import { correctSkuRecoveryReadApiLive } from './correct-sku-recovery-read-server.ts';
import { counterpartyClassificationFenceReadApiLive } from './counterparty-classification-fence-read-server.ts';
import { createAttributeDefinitionActionApiLive } from './create-attribute-definition-action-server.ts';
import { createAttributeDefinitionRecoveryReadApiLive } from './create-attribute-definition-recovery-read-server.ts';
import { createBrandActionApiLive } from './create-brand-action-server.ts';
import { createBrandRecoveryReadApiLive } from './create-brand-recovery-read-server.ts';
import { createConfigurationUnitActionApiLive } from './create-configuration-unit-action-server.ts';
import { createConfigurationUnitRecoveryReadApiLive } from './create-configuration-unit-recovery-read-server.ts';
import { createControlledAttributeValueActionApiLive } from './create-controlled-attribute-value-action-server.ts';
import { createControlledAttributeValueRecoveryReadApiLive } from './create-controlled-attribute-value-recovery-read-server.ts';
import { createPackageDefinitionActionApiLive } from './create-package-definition-action-server.ts';
import { createPackageDefinitionRecoveryReadApiLive } from './create-package-definition-recovery-read-server.ts';
import { createProductActionApiLive } from './create-product-action-server.ts';
import { createProductsBulkActionApiLive } from './create-products-bulk-action-server.ts';
import { createProductCategoryActionApiLive } from './create-product-category-action-server.ts';
import { createProductCategoryRecoveryReadApiLive } from './create-product-category-recovery-read-server.ts';
import { createProductRecoveryReadApiLive } from './create-product-recovery-read-server.ts';
import { createProductRelationshipActionApiLive } from './create-product-relationship-action-server.ts';
import { createProductRelationshipRecoveryReadApiLive } from './create-product-relationship-recovery-read-server.ts';
import { createProductTypeActionApiLive } from './create-product-type-action-server.ts';
import { createProductTypeRecoveryReadApiLive } from './create-product-type-recovery-read-server.ts';
import { createProductUnitActionApiLive } from './create-product-unit-action-server.ts';
import { createProductUnitRecoveryReadApiLive } from './create-product-unit-recovery-read-server.ts';
import { createSetCompositionActionApiLive } from './create-set-composition-action-server.ts';
import { createSetCompositionRecoveryReadApiLive } from './create-set-composition-recovery-read-server.ts';
import { createVariantActionApiLive } from './create-variant-action-server.ts';
import { createVariantRecoveryReadApiLive } from './create-variant-recovery-read-server.ts';
import { customerProductDetailReadApiLive } from './customer-product-detail-read-server.ts';
import { customerProductPageReadApiLive } from './customer-product-page-read-server.ts';
import { decideProductTypeUnnecessaryActionApiLive } from './decide-product-type-unnecessary-action-server.ts';
import { decideProductTypeUnnecessaryRecoveryReadApiLive } from './decide-product-type-unnecessary-recovery-read-server.ts';
import { discoveryClassificationsReadApiLive } from './discovery-classifications-read-server.ts';
import { effectiveAttributeValuesCurrentReadApiLive } from './effective-attribute-values-current-read-server.ts';
import { externalTargetResolutionReadApiLive } from './external-target-resolution-read-server.ts';
import { governDiscoveryAuthorityActionApiLive } from './govern-discovery-authority-action-server.ts';
import { governDiscoveryAuthorityRecoveryReadApiLive } from './govern-discovery-authority-recovery-read-server.ts';
import { governProductAttributeApplicabilityActionApiLive } from './govern-product-attribute-applicability-action-server.ts';
import { governProductAttributeApplicabilityRecoveryReadApiLive } from './govern-product-attribute-applicability-recovery-read-server.ts';
import { governVariantAllowedValuesActionApiLive } from './govern-variant-allowed-values-action-server.ts';
import { governVariantAllowedValuesRecoveryReadApiLive } from './govern-variant-allowed-values-recovery-read-server.ts';
import { governVariantAxesActionApiLive } from './govern-variant-axes-action-server.ts';
import { governVariantAxesRecoveryReadApiLive } from './govern-variant-axes-recovery-read-server.ts';
import { gtinCurrentReadApiLive } from './gtin-current-read-server.ts';
import { gtinHistoryReadApiLive } from './gtin-history-read-server.ts';
import { guestProductClassificationReadApiLive } from './guest-product-classification-read-server.ts';
import { historicalSelectionEquivalenceReadApiLive } from './historical-selection-equivalence-read-server.ts';
import { importSourceAssertionActionApiLive } from './import-source-assertion-action-server.ts';
import { importSourceAssertionRecoveryReadApiLive } from './import-source-assertion-recovery-read-server.ts';
import { listingGroupsReadApiLive } from './listing-groups-read-server.ts';
import { listingGroupStateReadApiLive } from './listing-group-state-read-server.ts';
import { listProductCategoriesReadApiLive } from './list-product-categories-read-server.ts';
import { listProductsReadApiLive } from './list-products-read-server.ts';
import { listRecordedVariantsReadApiLive } from './list-recorded-variants-read-server.ts';
import { manageListingGroupActionApiLive } from './manage-listing-group-action-server.ts';
import { manageListingGroupRecoveryReadApiLive } from './manage-listing-group-recovery-read-server.ts';
import { manufacturerRelationCurrentReadApiLive } from './manufacturer-relation-current-read-server.ts';
import { manufacturerRelationHistoryReadApiLive } from './manufacturer-relation-history-read-server.ts';
import { markGtinUnresolvedActionApiLive } from './mark-gtin-unresolved-action-server.ts';
import { markGtinUnresolvedRecoveryReadApiLive } from './mark-gtin-unresolved-recovery-read-server.ts';
import { moveProductCategoryActionApiLive } from './move-product-category-action-server.ts';
import { moveProductCategoryRecoveryReadApiLive } from './move-product-category-recovery-read-server.ts';
import { packageDefinitionDetailReadApiLive } from './package-definition-detail-read-server.ts';
import { packageDefinitionHistoryReadApiLive } from './package-definition-history-read-server.ts';
import { packageOptionHistoryReadApiLive } from './package-option-history-read-server.ts';
import { pricingPurposeEquivalenceReadApiLive } from './pricing-purpose-equivalence-read-server.ts';
import { productBrandCurrentReadApiLive } from './product-brand-current-read-server.ts';
import { productBrandHistoryReadApiLive } from './product-brand-history-read-server.ts';
import { productCategoryClassificationReadApiLive } from './product-category-classification-read-server.ts';
import { productCategoryHistoryReadApiLive } from './product-category-history-read-server.ts';
import { productDetailReadApiLive } from './product-detail-read-server.ts';
import { productHistoryReadApiLive } from './product-history-read-server.ts';
import { productImportStateReadApiLive } from './product-import-state-read-server.ts';
import { productPageReadApiLive } from './product-page-read-server.ts';
import { productRelationshipCurrentReadApiLive } from './product-relationship-current-read-server.ts';
import { productRelationshipHistoryReadApiLive } from './product-relationship-history-read-server.ts';
import { productSizeCurrentReadApiLive } from './product-size-current-read-server.ts';
import { productTypeDetailReadApiLive } from './product-type-detail-read-server.ts';
import { productUnitDetailReadApiLive } from './product-unit-detail-read-server.ts';
import { productUnitsByCodeReadApiLive } from './product-units-by-code-read-server.ts';
import { productVariantSnapshotReadApiLive } from './product-variant-snapshot-read-server.ts';
import { completeSourceProductsBulkActionApiLive } from './complete-source-products-bulk-action-server.ts';
import { prepareSourceProductsBulkActionApiLive } from './prepare-source-products-bulk-action-server.ts';
import { promotePackageDefinitionActionApiLive } from './promote-package-definition-action-server.ts';
import { promotePackageDefinitionRecoveryReadApiLive } from './promote-package-definition-recovery-read-server.ts';
import { publishProductConfigurationActionApiLive } from './publish-product-configuration-action-server.ts';
import { publishProductConfigurationRecoveryReadApiLive } from './publish-product-configuration-recovery-read-server.ts';
import { quantityBasisCompatibilityReadApiLive } from './quantity-basis-compatibility-read-server.ts';
import { quantityPreparationReadApiLive } from './quantity-preparation-read-server.ts';
import { reactivateBrandActionApiLive } from './reactivate-brand-action-server.ts';
import { reactivateBrandRecoveryReadApiLive } from './reactivate-brand-recovery-read-server.ts';
import { reactivateControlledAttributeValueActionApiLive } from './reactivate-controlled-attribute-value-action-server.ts';
import { reactivateControlledAttributeValueRecoveryReadApiLive } from './reactivate-controlled-attribute-value-recovery-read-server.ts';
import { reactivateProductActionApiLive } from './reactivate-product-action-server.ts';
import { reactivateProductCategoryActionApiLive } from './reactivate-product-category-action-server.ts';
import { reactivateProductCategoryRecoveryReadApiLive } from './reactivate-product-category-recovery-read-server.ts';
import { reactivateProductRecoveryReadApiLive } from './reactivate-product-recovery-read-server.ts';
import { reactivateVariantActionApiLive } from './reactivate-variant-action-server.ts';
import { reactivateVariantRecoveryReadApiLive } from './reactivate-variant-recovery-read-server.ts';
import { releaseLocalOverrideActionApiLive } from './release-local-override-action-server.ts';
import { releaseLocalOverrideRecoveryReadApiLive } from './release-local-override-recovery-read-server.ts';
import { removeCatalogMediaActionApiLive } from './remove-catalog-media-action-server.ts';
import { removeCatalogMediaRecoveryReadApiLive } from './remove-catalog-media-recovery-read-server.ts';
import { removeProductAttributeValuesActionApiLive } from './remove-product-attribute-values-action-server.ts';
import { removeProductAttributeValuesRecoveryReadApiLive } from './remove-product-attribute-values-recovery-read-server.ts';
import { removeProductCategoryAssignmentActionApiLive } from './remove-product-category-assignment-action-server.ts';
import { removeProductCategoryAssignmentRecoveryReadApiLive } from './remove-product-category-assignment-recovery-read-server.ts';
import { removeProductLocalizedFactsActionApiLive } from './remove-product-localized-facts-action-server.ts';
import { removeProductLocalizedFactsRecoveryReadApiLive } from './remove-product-localized-facts-recovery-read-server.ts';
import { removeProductManufacturerActionApiLive } from './remove-product-manufacturer-action-server.ts';
import { removeProductManufacturerRecoveryReadApiLive } from './remove-product-manufacturer-recovery-read-server.ts';
import { removeProductRelationshipActionApiLive } from './remove-product-relationship-action-server.ts';
import { removeProductRelationshipRecoveryReadApiLive } from './remove-product-relationship-recovery-read-server.ts';
import { removeVariantAttributeOverrideActionApiLive } from './remove-variant-attribute-override-action-server.ts';
import { removeVariantAttributeOverrideRecoveryReadApiLive } from './remove-variant-attribute-override-recovery-read-server.ts';
import { removeVariantLocalizedFactsActionApiLive } from './remove-variant-localized-facts-action-server.ts';
import { removeVariantLocalizedFactsRecoveryReadApiLive } from './remove-variant-localized-facts-recovery-read-server.ts';
import { renameAttributeDefinitionActionApiLive } from './rename-attribute-definition-action-server.ts';
import { renameAttributeDefinitionRecoveryReadApiLive } from './rename-attribute-definition-recovery-read-server.ts';
import { renameBrandActionApiLive } from './rename-brand-action-server.ts';
import { renameBrandRecoveryReadApiLive } from './rename-brand-recovery-read-server.ts';
import { renameControlledAttributeValueActionApiLive } from './rename-controlled-attribute-value-action-server.ts';
import { renameControlledAttributeValueRecoveryReadApiLive } from './rename-controlled-attribute-value-recovery-read-server.ts';
import { renameProductCategoryActionApiLive } from './rename-product-category-action-server.ts';
import { renameProductCategoryRecoveryReadApiLive } from './rename-product-category-recovery-read-server.ts';
import { renameSkuActionApiLive } from './rename-sku-action-server.ts';
import { renameSkuRecoveryReadApiLive } from './rename-sku-recovery-read-server.ts';
import { reorderCatalogMediaActionApiLive } from './reorder-catalog-media-action-server.ts';
import { reorderCatalogMediaRecoveryReadApiLive } from './reorder-catalog-media-recovery-read-server.ts';
import { replaceProductSizesActionApiLive } from './replace-product-sizes-action-server.ts';
import { replaceProductSizesRecoveryReadApiLive } from './replace-product-sizes-recovery-read-server.ts';
import { retireBrandActionApiLive } from './retire-brand-action-server.ts';
import { retireBrandRecoveryReadApiLive } from './retire-brand-recovery-read-server.ts';
import { retireConfigurationUnitActionApiLive } from './retire-configuration-unit-action-server.ts';
import { retireConfigurationUnitRecoveryReadApiLive } from './retire-configuration-unit-recovery-read-server.ts';
import { retireControlledAttributeValueActionApiLive } from './retire-controlled-attribute-value-action-server.ts';
import { retireControlledAttributeValueRecoveryReadApiLive } from './retire-controlled-attribute-value-recovery-read-server.ts';
import { retireGtinActionApiLive } from './retire-gtin-action-server.ts';
import { retireGtinRecoveryReadApiLive } from './retire-gtin-recovery-read-server.ts';
import { retirePackageDefinitionActionApiLive } from './retire-package-definition-action-server.ts';
import { retirePackageDefinitionRecoveryReadApiLive } from './retire-package-definition-recovery-read-server.ts';
import { retirePackageOptionActionApiLive } from './retire-package-option-action-server.ts';
import { retirePackageOptionRecoveryReadApiLive } from './retire-package-option-recovery-read-server.ts';
import { retireProductActionApiLive } from './retire-product-action-server.ts';
import { retireProductCategoryActionApiLive } from './retire-product-category-action-server.ts';
import { retireProductCategoryRecoveryReadApiLive } from './retire-product-category-recovery-read-server.ts';
import { retireProductRecoveryReadApiLive } from './retire-product-recovery-read-server.ts';
import { retireProductUnitActionApiLive } from './retire-product-unit-action-server.ts';
import { retireProductUnitRecoveryReadApiLive } from './retire-product-unit-recovery-read-server.ts';
import { retireVariantActionApiLive } from './retire-variant-action-server.ts';
import { retireVariantRecoveryReadApiLive } from './retire-variant-recovery-read-server.ts';
import { reviseAttributeDefinitionActionApiLive } from './revise-attribute-definition-action-server.ts';
import { reviseAttributeDefinitionRecoveryReadApiLive } from './revise-attribute-definition-recovery-read-server.ts';
import { reviseConfigurationUnitActionApiLive } from './revise-configuration-unit-action-server.ts';
import { reviseConfigurationUnitRecoveryReadApiLive } from './revise-configuration-unit-recovery-read-server.ts';
import { revisePackageDefinitionActionApiLive } from './revise-package-definition-action-server.ts';
import { revisePackageDefinitionRecoveryReadApiLive } from './revise-package-definition-recovery-read-server.ts';
import { reviseProductTypeActionApiLive } from './revise-product-type-action-server.ts';
import { reviseProductTypeRecoveryReadApiLive } from './revise-product-type-recovery-read-server.ts';
import { reviseProductUnitActionApiLive } from './revise-product-unit-action-server.ts';
import { reviseProductUnitRecoveryReadApiLive } from './revise-product-unit-recovery-read-server.ts';
import { reviseSetCompositionActionApiLive } from './revise-set-composition-action-server.ts';
import { reviseSetCompositionRecoveryReadApiLive } from './revise-set-composition-recovery-read-server.ts';
import { selectionEvidenceReadApiLive } from './selection-evidence-read-server.ts';
import { selectionStockMeaningReadApiLive } from './selection-stock-meaning-read-server.ts';
import { setCompositionCurrentReadApiLive } from './set-composition-current-read-server.ts';
import { setCompositionHistoryReadApiLive } from './set-composition-history-read-server.ts';
import { setPackageOptionNameActionApiLive } from './set-package-option-name-action-server.ts';
import { setPackageOptionNameRecoveryReadApiLive } from './set-package-option-name-recovery-read-server.ts';
import { setPackageOptionTaxCategoryActionApiLive } from './set-package-option-tax-category-action-server.ts';
import { setPackageOptionTaxCategoryRecoveryReadApiLive } from './set-package-option-tax-category-recovery-read-server.ts';
import { setProductAttributeValuesActionApiLive } from './set-product-attribute-values-action-server.ts';
import { setProductAttributeValuesRecoveryReadApiLive } from './set-product-attribute-values-recovery-read-server.ts';
import { setProductBrandActionApiLive } from './set-product-brand-action-server.ts';
import { setProductBrandRecoveryReadApiLive } from './set-product-brand-recovery-read-server.ts';
import { setProductCategoryAssignmentsActionApiLive } from './set-product-category-assignments-action-server.ts';
import { setProductCategoryAssignmentsRecoveryReadApiLive } from './set-product-category-assignments-recovery-read-server.ts';
import { setProductLocalizedFactsActionApiLive } from './set-product-localized-facts-action-server.ts';
import { setProductLocalizedFactsBulkActionApiLive } from './set-product-localized-facts-bulk-action-server.ts';
import { setProductLocalizedFactsRecoveryReadApiLive } from './set-product-localized-facts-recovery-read-server.ts';
import { setProductManufacturerActionApiLive } from './set-product-manufacturer-action-server.ts';
import { setProductManufacturerRecoveryReadApiLive } from './set-product-manufacturer-recovery-read-server.ts';
import { setProductSupplementaryFactsActionApiLive } from './set-product-supplementary-facts-action-server.ts';
import { setProductSupplementaryFactsRecoveryReadApiLive } from './set-product-supplementary-facts-recovery-read-server.ts';
import { setProductTypeActionApiLive } from './set-product-type-action-server.ts';
import { setProductTypeRecoveryReadApiLive } from './set-product-type-recovery-read-server.ts';
import { setProductUnitTargetDivisibilityActionApiLive } from './set-product-unit-target-divisibility-action-server.ts';
import { setProductUnitTargetDivisibilityRecoveryReadApiLive } from './set-product-unit-target-divisibility-recovery-read-server.ts';
import { setVariantAttributeOverrideActionApiLive } from './set-variant-attribute-override-action-server.ts';
import { setVariantAttributeOverrideRecoveryReadApiLive } from './set-variant-attribute-override-recovery-read-server.ts';
import { setVariantLocalizedFactsActionApiLive } from './set-variant-localized-facts-action-server.ts';
import { setVariantLocalizedFactsBulkActionApiLive } from './set-variant-localized-facts-bulk-action-server.ts';
import { setVariantLocalizedFactsRecoveryReadApiLive } from './set-variant-localized-facts-recovery-read-server.ts';
import { skuLookupReadApiLive } from './sku-lookup-read-server.ts';
import { updateProductActionApiLive } from './update-product-action-server.ts';
import { updateProductRecoveryReadApiLive } from './update-product-recovery-read-server.ts';
import { variantCodesReadApiLive } from './variant-codes-read-server.ts';
import { variantDetailReadApiLive } from './variant-detail-read-server.ts';
import { variantGtinAssignmentsReadApiLive } from './variant-gtin-assignments-read-server.ts';
import { variantHistoryReadApiLive } from './variant-history-read-server.ts';
// </generated-governed-http-handler-imports>

import { catalogApi, catalogMarkerSchema, catalogOperationContexts } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import {
  catalogCorsAllowedHeaders,
  catalogCorsAllowedMethods,
  catalogCorsAllowedOrigins,
  resolveCatalogShellOrigin,
} from './runtime-support.ts';

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const catalogReadinessLayer = HttpApiBuilder.group(catalogApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    // The typed build marker is still decoded against the published readiness schema.
    Schema.decodeEffect(catalogMarkerSchema)(ultramodernApiMarker).pipe(
      Effect.orDie,
      Effect.map((marker) => ({
        checks: {
          api: 'ready' as const,
          moduleFederation: 'ready' as const,
          ssr: 'ready' as const,
          translations: 'ready' as const,
        },
        marker,
        status: 'ready' as const,
        versionSkew: 'none' as const,
      })),
      Effect.withSpan('ultramodern.api.catalog.readiness', {
        attributes: microVerticalOperationAttributes(catalogOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

declare const ULTRAMODERN_SHELL_ORIGIN: unknown;

const readShellOrigin = () => {
  try {
    return resolveCatalogShellOrigin(
      Schema.is(Schema.String)(ULTRAMODERN_SHELL_ORIGIN) ? ULTRAMODERN_SHELL_ORIGIN : undefined,
    );
  } catch {
    return resolveCatalogShellOrigin();
  }
};

const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);
const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(corePersistenceLive));
const moduleStateGateLive = ModuleStateGateLive.pipe(Layer.provide(tenantModuleStateServiceLive));
const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(corePersistenceLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(nodeCryptoLayer),
  Layer.provide(databaseIdentitiesLive),
);
const operationalScopeResolverLive = Layer.provide(
  OperationalScopeResolverLive,
  Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
const catalogSourceActionPersistenceLive = catalogSourceActionPersistenceFactoryLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      catalogExternalCorrelationResolverLive,
      catalogImportAcceptanceServiceFactoryLive,
      catalogLocalOverrideServiceFactoryLive,
    ),
  ),
);
const nativeHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const nativeCompositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(nativeHttpClientLive));
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(nativeCompositionSourceLive),
);
const catalogReadRuntime = makeReadRuntimeLive(ultramodernDeliveryUnit, catalogBackendRegistration).pipe(
  Layer.provide(Layer.mergeAll(catalogExternalCorrelationResolverLive, accessEnforcementLive)),
  Layer.provide(
    Layer.mergeAll(corePersistenceLive, ContextAccessLive, moduleEntrypointGatewayLive, operationalScopeResolverLive),
  ),
  // Scoped owner factories execute after receiving; their Crypto requirement must stay visible in the runtime context.
  Layer.provideMerge(nodeCryptoLayer),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, nativeHttpClientLive)))),
);

const catalogCartPopulationLive = cartOpenSelectionPopulationLive.pipe(
  Layer.provide(Layer.mergeAll(activeApplicationCompositionLive, nodeCryptoLayer)),
);
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, catalogBackendRegistration).pipe(
  Layer.provide(Layer.mergeAll(catalogSourceActionPersistenceLive, accessEnforcementLive)),
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      activeApplicationCompositionLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
    ),
  ),
  // Scoped owner factories execute after receiving; their Crypto requirement must stay visible in the runtime context.
  Layer.provideMerge(nodeCryptoLayer),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
);

const catalogActionRuntime = makeActionRuntimeLive(ultramodernDeliveryUnit, catalogBackendRegistration).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  // The source and local override Actions build their persistence from this factory while they execute in the
  // handler's request fiber, so it must stay visible beside the Action runtime.
  Layer.provideMerge(catalogSourceActionPersistenceLive),
  Layer.provide(accessEnforcementLive),
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      activeApplicationCompositionLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
    ),
  ),
  // Scoped owner factories execute after receiving; their Crypto requirement must stay visible in the runtime context.
  Layer.provideMerge(nodeCryptoLayer),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
);

/** The savepoints of a bulk Action's items, on the Core pool its Action runtime holds the transaction on. */
const catalogItemSavepointsLive = CatalogItemSavepointsLive.pipe(
  Layer.provide(ActionAuthorizationPreflightDatabaseLive),
  Layer.provide(corePersistenceLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(DatabaseConfigLive),
);
const productionActionRuntimeLive = catalogActionRuntime.pipe(Layer.provideMerge(catalogItemSavepointsLive));

/**
 * Catalog's OntOS Search staff writers: its Actions write the Product and Product Category entries in their own
 * transactions, and the first build fills the units Core provisioned, each as Catalog's own writer only.
 */
const catalogStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: catalogStaffSearchDeployment,
  writerModuleKey: productStaffIndexUnit.writerModuleKey,
});

/** The first build of the Catalog staff units for every Tenant Core provisioned them in. */
const catalogStaffFirstBuildLive = Layer.mergeAll(
  CatalogStaffFirstBuildLive,
  CatalogRecordStaffFirstBuildLive,
  CatalogSellableStaffFirstBuildLive,
).pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, catalogStaffWritersLive, databaseIdentitiesLive)),
  Layer.provide(DatabaseConfigLive),
);

const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)),
);

type CatalogApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof catalogReadRuntime>>,
  actionRuntime: Layer.Layer<
    ActionRuntime | CatalogItemSavepoints | OwnerActionApprovals,
    Layer.Error<typeof productionActionRuntimeLive>
  >,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
  /** The first build of the Catalog staff units; production runs it, a test of the HTTP assembly need not. */
  staffFirstBuild?: Layer.Layer<never, Layer.Error<typeof catalogStaffFirstBuildLive>>,
];

type CatalogApiGroups = (typeof catalogApi.groups)[keyof typeof catalogApi.groups];

export const makeCatalogApiRuntime = (
  ...args: CatalogApiRuntimeArguments
): EffectBffDefinition<typeof catalogApi> & EffectBffRuntime<typeof catalogApi> => {
  const [governedReadRuntimeLive, actionRuntimeLive, gatewayAssertionRedemption, staffFirstBuild] = args;
  const governedActionRuntimeLive = Layer.mergeAll(actionRuntimeLive, governedReadRuntimeLive);
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    catalogReadinessLayer,
    HttpApiBuilder.group(catalogApi, 'ownerActionApprovals', (handlers) =>
      handlers
        .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
        .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
    ).pipe(
      GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    // <generated-governed-http-handler-layers>
    activateLocalOverrideActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    activateLocalOverrideRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    activatePackageDefinitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    activatePackageDefinitionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    activatePackageOptionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    activatePackageOptionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    addProductCategoryAssignmentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    addProductCategoryAssignmentRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    assertSizeEquivalenceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assertSizeEquivalenceRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    assignCatalogMediaActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignCatalogMediaRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    assignSkuActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignSkusBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignSkuRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    assortmentProductClassificationBatchV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    assortmentProductClassificationV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    assortmentProductCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    assortmentSelectionAssessmentV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    assortmentSetCompositionV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    attributeDefinitionDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    bindInitialVariantSourceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    bindInitialVariantSourceRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    brandCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    brandHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogCategorySourceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogDocumentCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogDocumentDisclosureReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      // the one outbound call of that decision: Core Media's answer about the asset, asked of the Shell (#1791)
      Layer.provide(nativeHttpClientLive),
    ),
    catalogMediaContentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogMediaCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogProductInventoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogPublicationSourceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogRetailSearchPricingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogSearchCurrentnessReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogSearchPricingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogSearchSelectionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogSearchSourceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogSourceProductPageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogSourceProductsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogSourceResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    catalogTaxCategoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    changeLocalOverrideActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeLocalOverrideRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    changeProductManufacturerActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeProductManufacturerRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    changeProductRelationshipActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeProductRelationshipRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    changeVariantActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeVariantRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    colorCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    colorHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    confirmGtinActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    confirmGtinRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    confirmVariantCombinationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    confirmVariantCombinationRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    controlledAttributeValueDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    correctGtinActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    correctGtinRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    correctProductActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    correctProductRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    correctSkuActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    correctSkuRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    counterpartyClassificationFenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    createAttributeDefinitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createAttributeDefinitionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createBrandActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createBrandRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createConfigurationUnitActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createConfigurationUnitRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createControlledAttributeValueActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createControlledAttributeValueRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createPackageDefinitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createPackageDefinitionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createProductActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createProductsBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createProductCategoryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createProductCategoryRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createProductRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createProductRelationshipActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createProductRelationshipRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createProductTypeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createProductTypeRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createProductUnitActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createProductUnitRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createSetCompositionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createSetCompositionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    createVariantActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createVariantRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    customerProductDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProductPageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    decideProductTypeUnnecessaryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    decideProductTypeUnnecessaryRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    discoveryClassificationsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    effectiveAttributeValuesCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    externalTargetResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    governDiscoveryAuthorityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    governDiscoveryAuthorityRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    governProductAttributeApplicabilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    governProductAttributeApplicabilityRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    governVariantAllowedValuesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    governVariantAllowedValuesRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    governVariantAxesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    governVariantAxesRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    gtinCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    gtinHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    guestProductClassificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    historicalSelectionEquivalenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    importSourceAssertionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    importSourceAssertionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    listingGroupsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    listingGroupStateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    listProductCategoriesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    listProductsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    listRecordedVariantsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    manageListingGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    manageListingGroupRecoveryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    manufacturerRelationCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    manufacturerRelationHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    markGtinUnresolvedActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    markGtinUnresolvedRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    moveProductCategoryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    moveProductCategoryRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    packageDefinitionDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    packageDefinitionHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    packageOptionHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    pricingPurposeEquivalenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productBrandCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productBrandHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productCategoryClassificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productCategoryHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productImportStateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productPageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productRelationshipCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productRelationshipHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productSizeCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productTypeDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productUnitDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productUnitsByCodeReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    productVariantSnapshotReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    completeSourceProductsBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    prepareSourceProductsBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    promotePackageDefinitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    promotePackageDefinitionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    publishProductConfigurationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    publishProductConfigurationRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    quantityBasisCompatibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    quantityPreparationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    reactivateBrandActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reactivateBrandRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reactivateControlledAttributeValueActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reactivateControlledAttributeValueRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reactivateProductActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reactivateProductCategoryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reactivateProductCategoryRecoveryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    reactivateProductRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reactivateVariantActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reactivateVariantRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    releaseLocalOverrideActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    releaseLocalOverrideRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    removeCatalogMediaActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeCatalogMediaRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    removeProductAttributeValuesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeProductAttributeValuesRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    removeProductCategoryAssignmentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeProductCategoryAssignmentRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    removeProductLocalizedFactsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeProductLocalizedFactsRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    removeProductManufacturerActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeProductManufacturerRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    removeProductRelationshipActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeProductRelationshipRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    removeVariantAttributeOverrideActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeVariantAttributeOverrideRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    removeVariantLocalizedFactsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeVariantLocalizedFactsRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    renameAttributeDefinitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    renameAttributeDefinitionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    renameBrandActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    renameBrandRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    renameControlledAttributeValueActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    renameControlledAttributeValueRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    renameProductCategoryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    renameProductCategoryRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    renameSkuActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    renameSkuRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reorderCatalogMediaActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reorderCatalogMediaRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    replaceProductSizesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    replaceProductSizesRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retireBrandActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireBrandRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retireConfigurationUnitActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireConfigurationUnitRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retireControlledAttributeValueActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireControlledAttributeValueRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retireGtinActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireGtinRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retirePackageDefinitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retirePackageDefinitionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retirePackageOptionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retirePackageOptionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retireProductActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireProductCategoryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireProductCategoryRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retireProductRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retireProductUnitActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireProductUnitRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    retireVariantActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireVariantRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reviseAttributeDefinitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reviseAttributeDefinitionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reviseConfigurationUnitActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reviseConfigurationUnitRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    revisePackageDefinitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revisePackageDefinitionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reviseProductTypeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reviseProductTypeRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reviseProductUnitActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reviseProductUnitRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    reviseSetCompositionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reviseSetCompositionRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    selectionEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    selectionStockMeaningReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    setCompositionCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    setCompositionHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    setPackageOptionNameActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setPackageOptionNameRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setPackageOptionTaxCategoryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setPackageOptionTaxCategoryRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setProductAttributeValuesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductAttributeValuesRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setProductBrandActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductBrandRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setProductCategoryAssignmentsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductCategoryAssignmentsRecoveryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    setProductLocalizedFactsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductLocalizedFactsBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductLocalizedFactsRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setProductManufacturerActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductManufacturerRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setProductSupplementaryFactsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductSupplementaryFactsRecoveryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    setProductTypeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductTypeRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setProductUnitTargetDivisibilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setProductUnitTargetDivisibilityRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setVariantAttributeOverrideActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setVariantAttributeOverrideRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    setVariantLocalizedFactsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setVariantLocalizedFactsBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setVariantLocalizedFactsRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    skuLookupReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    updateProductActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    updateProductRecoveryReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(governedActionRuntimeLive),
    ),
    variantCodesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    variantDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    variantGtinAssignmentsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    variantHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(
    Layer.provide(catalogCartPopulationLive),
    Layer.provide(catalogStaffWritersLive),
    // The first build of the staff units runs for the lifetime of the handler layer; it serves no route.
    Layer.provide(staffFirstBuild ?? Layer.empty),
    Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)),
    Layer.provide(nativeCompositionSourceLive),
  );
  type CatalogHandlerRequirements =
    | (typeof apiHandlersLive extends Layer.Layer<infer _Services, infer _Error, infer Requirements>
        ? Requirements
        : never)
    | HttpRouter.HttpRouter;
  const resolvedApiHandlersLive: EffectBffRuntimeAssembly<
    'CatalogApi',
    CatalogApiGroups,
    CatalogHandlerRequirements
  >['handlers'] = apiHandlersLive.pipe(
    Layer.provide(r2ImageHostLayer('catalog').pipe(Layer.provide(nativeHttpClientLive))),
    Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, nodeCryptoLayer)),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );
  const transportLive = HttpRouter.cors({
    allowedHeaders: [...catalogCorsAllowedHeaders],
    allowedMethods: [...catalogCorsAllowedMethods],
    allowedOrigins: catalogCorsAllowedOrigins(readShellOrigin()),
    maxAge: 600,
  });

  return assembleEffectBffRuntime({
    api: catalogApi,
    handlers: resolvedApiHandlersLive,
    transport: Layer.mergeAll(transportLive, requestTelemetryMiddleware).pipe(
      Layer.provideMerge(runtimeObservabilityLive),
    ),
  });
};

const apiRuntime: EffectBffDefinition<typeof catalogApi> & EffectBffRuntime<typeof catalogApi> = makeCatalogApiRuntime(
  catalogReadRuntime,
  productionActionRuntimeLive,
  productionGatewayAssertionRedemptionLive,
  catalogStaffFirstBuildLive,
);

export default apiRuntime;

export { catalogActionRuntime };
