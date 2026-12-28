import { catalogRegistration } from '../../vertical.registration.ts';
import { NodeCrypto } from '@effect/platform-node';
import {
  OperationContextDenied,
  extractVerticalRuntimeSafeDescriptors,
  ReadHandlerNotFound,
  ReadInputValidationError,
  ReadPermissionDenied,
  ReadPermissionUnavailable,
  TrustedPrincipalContextSchema,
  defineRead,
} from '@app/core-runtime';
import type { ReadRuntimeService, TrustedPrincipalContext } from '@app/core-runtime';
import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { Struct, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { catalogAuthorityBundles, catalogPublicOperationContracts } from '../../shared/api.ts';
import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogTaxCategoryRead } from '../../src/api/catalog-tax-category.read.ts';
import { setPackageOptionTaxCategoryRecoveryRead } from '../../src/api/set-package-option-tax-category-recovery.read.ts';
import { setPackageOptionNameRecoveryRead } from '../../src/api/set-package-option-name-recovery.read.ts';
import { activatePackageDefinitionRecoveryRead } from '../../src/api/activate-package-definition-recovery.read.ts';
import { activatePackageOptionRecoveryRead } from '../../src/api/activate-package-option-recovery.read.ts';
import { activateLocalOverrideRecoveryRead } from '../../src/api/activate-local-override-recovery.read.ts';
import { addProductCategoryAssignmentRecoveryRead } from '../../src/api/add-product-category-assignment-recovery.read.ts';
import { assertSizeEquivalenceRecoveryRead } from '../../src/api/assert-size-equivalence-recovery.read.ts';
import { assignCatalogMediaRecoveryRead } from '../../src/api/assign-catalog-media-recovery.read.ts';
import { assignSkuRecoveryRead } from '../../src/api/assign-sku-recovery.read.ts';
import { changeProductManufacturerRecoveryRead } from '../../src/api/change-product-manufacturer-recovery.read.ts';
import { changeProductRelationshipRecoveryRead } from '../../src/api/change-product-relationship-recovery.read.ts';
import { changeVariantRecoveryRead } from '../../src/api/change-variant-recovery.read.ts';
import { changeLocalOverrideRecoveryRead } from '../../src/api/change-local-override-recovery.read.ts';
import { confirmGtinRecoveryRead } from '../../src/api/confirm-gtin-recovery.read.ts';
import { confirmVariantCombinationRecoveryRead } from '../../src/api/confirm-variant-combination-recovery.read.ts';
import { correctGtinRecoveryRead } from '../../src/api/correct-gtin-recovery.read.ts';
import { correctProductRecoveryRead } from '../../src/api/correct-product-recovery.read.ts';
import { correctSkuRecoveryRead } from '../../src/api/correct-sku-recovery.read.ts';
import { decideProductTypeUnnecessaryRecoveryRead } from '../../src/api/decide-product-type-unnecessary-recovery.read.ts';
import { createVariantRecoveryRead } from '../../src/api/create-variant-recovery.read.ts';
import { updateProductRecoveryRead } from '../../src/api/update-product-recovery.read.ts';
import { createAttributeDefinitionRecoveryRead } from '../../src/api/create-attribute-definition-recovery.read.ts';
import { createBrandRecoveryRead } from '../../src/api/create-brand-recovery.read.ts';
import { createConfigurationUnitRecoveryRead } from '../../src/api/create-configuration-unit-recovery.read.ts';
import { createControlledAttributeValueRecoveryRead } from '../../src/api/create-controlled-attribute-value-recovery.read.ts';
import { createPackageDefinitionRecoveryRead } from '../../src/api/create-package-definition-recovery.read.ts';
import { createProductCategoryRecoveryRead } from '../../src/api/create-product-category-recovery.read.ts';
import { createProductRelationshipRecoveryRead } from '../../src/api/create-product-relationship-recovery.read.ts';
import { createProductTypeRecoveryRead } from '../../src/api/create-product-type-recovery.read.ts';
import { createProductUnitRecoveryRead } from '../../src/api/create-product-unit-recovery.read.ts';
import { createSetCompositionRecoveryRead } from '../../src/api/create-set-composition-recovery.read.ts';
import { reviseAttributeDefinitionRecoveryRead } from '../../src/api/revise-attribute-definition-recovery.read.ts';
import { reviseConfigurationUnitRecoveryRead } from '../../src/api/revise-configuration-unit-recovery.read.ts';
import { revisePackageDefinitionRecoveryRead } from '../../src/api/revise-package-definition-recovery.read.ts';
import { reviseProductTypeRecoveryRead } from '../../src/api/revise-product-type-recovery.read.ts';
import { reviseProductUnitRecoveryRead } from '../../src/api/revise-product-unit-recovery.read.ts';
import { reviseSetCompositionRecoveryRead } from '../../src/api/revise-set-composition-recovery.read.ts';
import { retireBrandRecoveryRead } from '../../src/api/retire-brand-recovery.read.ts';
import { governDiscoveryAuthorityRecoveryRead } from '../../src/api/govern-discovery-authority-recovery.read.ts';
import { governProductAttributeApplicabilityRecoveryRead } from '../../src/api/govern-product-attribute-applicability-recovery.read.ts';
import { governVariantAllowedValuesRecoveryRead } from '../../src/api/govern-variant-allowed-values-recovery.read.ts';
import { governVariantAxesRecoveryRead } from '../../src/api/govern-variant-axes-recovery.read.ts';
import { markGtinUnresolvedRecoveryRead } from '../../src/api/mark-gtin-unresolved-recovery.read.ts';
import { importSourceAssertionRecoveryRead } from '../../src/api/import-source-assertion-recovery.read.ts';
import { moveProductCategoryRecoveryRead } from '../../src/api/move-product-category-recovery.read.ts';
import { promotePackageDefinitionRecoveryRead } from '../../src/api/promote-package-definition-recovery.read.ts';
import { publishProductConfigurationRecoveryRead } from '../../src/api/publish-product-configuration-recovery.read.ts';
import { reactivateBrandRecoveryRead } from '../../src/api/reactivate-brand-recovery.read.ts';
import { reactivateControlledAttributeValueRecoveryRead } from '../../src/api/reactivate-controlled-attribute-value-recovery.read.ts';
import { reactivateProductRecoveryRead } from '../../src/api/reactivate-product-recovery.read.ts';
import { setProductCategoryAssignmentsRecoveryRead } from '../../src/api/set-product-category-assignments-recovery.read.ts';
import { reactivateProductCategoryRecoveryRead } from '../../src/api/reactivate-product-category-recovery.read.ts';
import { reactivateVariantRecoveryRead } from '../../src/api/reactivate-variant-recovery.read.ts';
import { removeCatalogMediaRecoveryRead } from '../../src/api/remove-catalog-media-recovery.read.ts';
import { removeProductAttributeValuesRecoveryRead } from '../../src/api/remove-product-attribute-values-recovery.read.ts';
import { removeProductCategoryAssignmentRecoveryRead } from '../../src/api/remove-product-category-assignment-recovery.read.ts';
import { removeProductLocalizedFactsRecoveryRead } from '../../src/api/remove-product-localized-facts-recovery.read.ts';
import { retireConfigurationUnitRecoveryRead } from '../../src/api/retire-configuration-unit-recovery.read.ts';
import { retireControlledAttributeValueRecoveryRead } from '../../src/api/retire-controlled-attribute-value-recovery.read.ts';
import { retireGtinRecoveryRead } from '../../src/api/retire-gtin-recovery.read.ts';
import { retirePackageDefinitionRecoveryRead } from '../../src/api/retire-package-definition-recovery.read.ts';
import { retirePackageOptionRecoveryRead } from '../../src/api/retire-package-option-recovery.read.ts';
import { retireProductRecoveryRead } from '../../src/api/retire-product-recovery.read.ts';
import { retireProductCategoryRecoveryRead } from '../../src/api/retire-product-category-recovery.read.ts';
import { retireProductUnitRecoveryRead } from '../../src/api/retire-product-unit-recovery.read.ts';
import { retireVariantRecoveryRead } from '../../src/api/retire-variant-recovery.read.ts';
import { releaseLocalOverrideRecoveryRead } from '../../src/api/release-local-override-recovery.read.ts';
import { brandCurrentRead } from '../../src/api/brand-current.read.ts';
import { attributeDefinitionDetailRead } from '../../src/api/attribute-definition-detail.read.ts';
import { controlledAttributeValueDetailRead } from '../../src/api/controlled-attribute-value-detail.read.ts';
import { productTypeDetailRead } from '../../src/api/product-type-detail.read.ts';
import { productUnitDetailRead } from '../../src/api/product-unit-detail.read.ts';
import { variantDetailRead } from '../../src/api/variant-detail.read.ts';
import { packageDefinitionDetailRead } from '../../src/api/package-definition-detail.read.ts';
import { brandHistoryRead } from '../../src/api/brand-history.read.ts';
import { colorCurrentRead } from '../../src/api/color-current.read.ts';
import { colorHistoryRead } from '../../src/api/color-history.read.ts';
import { catalogMediaContentRead } from '../../src/api/catalog-media-content.read.ts';
import { catalogMediaCurrentRead } from '../../src/api/catalog-media-current.read.ts';
import { catalogDocumentDisclosureRead } from '../../src/api/catalog-document-disclosure.read.ts';
import { catalogDocumentCurrentRead } from '../../src/api/catalog-document-current.read.ts';
import { catalogSourceResolutionRead } from '../../src/api/catalog-source-resolution.read.ts';
import { catalogProductInventoryRead } from '../../src/api/catalog-product-inventory.read.ts';
import { catalogPublicationSourceRead } from '../../src/api/catalog-publication-source.read.ts';
import { catalogSearchCurrentnessRead } from '../../src/api/catalog-search-currentness.read.ts';
import { catalogRetailSearchPricingRead } from '../../src/api/catalog-retail-search-pricing.read.ts';
import { catalogSearchPricingRead } from '../../src/api/catalog-search-pricing.read.ts';
import { catalogSearchSelectionsRead } from '../../src/api/catalog-search-selections.read.ts';
import { catalogSearchSourceRead } from '../../src/api/catalog-search-source.read.ts';
import { discoveryClassificationsRead } from '../../src/api/discovery-classifications.read.ts';
import { counterpartyClassificationFenceRead } from '../../src/api/counterparty-classification-fence.read.ts';
import { guestProductClassificationRead } from '../../src/api/guest-product-classification.read.ts';
import { externalTargetResolutionRead } from '../../src/api/external-target-resolution.read.ts';
import { selectionEvidenceRead } from '../../src/api/selection-evidence.read.ts';
import { selectionStockMeaningRead } from '../../src/api/selection-stock-meaning.read.ts';
import { assortmentSelectionAssessmentV1Read } from '../../src/api/assortment-selection-assessment-v1.read.ts';
import { assortmentSetCompositionV1Read } from '../../src/api/assortment-set-composition-v1.read.ts';
import { assortmentProductClassificationBatchV1Read } from '../../src/api/assortment-product-classification-batch-v1.read.ts';
import { assortmentProductClassificationV1Read } from '../../src/api/assortment-product-classification-v1.read.ts';
import { assortmentProductCurrentRead } from '../../src/api/assortment-product-current.read.ts';
import { createProductRecoveryRead } from '../../src/api/create-product-recovery.read.ts';
import { effectiveAttributeValuesCurrentRead } from '../../src/api/effective-attribute-values-current.read.ts';
import { gtinCurrentRead } from '../../src/api/gtin-current.read.ts';
import { gtinHistoryRead } from '../../src/api/gtin-history.read.ts';
import { listProductCategoriesRead } from '../../src/api/list-product-categories.read.ts';
import { listProductsRead } from '../../src/api/list-products.read.ts';
import { listRecordedVariantsRead } from '../../src/api/list-recorded-variants.read.ts';
import { manufacturerRelationCurrentRead } from '../../src/api/manufacturer-relation-current.read.ts';
import { manufacturerRelationHistoryRead } from '../../src/api/manufacturer-relation-history.read.ts';
import { productCategoryClassificationRead } from '../../src/api/product-category-classification.read.ts';
import { productCategoryHistoryRead } from '../../src/api/product-category-history.read.ts';
import { productDetailRead } from '../../src/api/product-detail.read.ts';
import { productHistoryRead } from '../../src/api/product-history.read.ts';
import { productVariantSnapshotRead } from '../../src/api/product-variant-snapshot.read.ts';
import { variantHistoryRead } from '../../src/api/variant-history.read.ts';
import { packageDefinitionHistoryRead } from '../../src/api/package-definition-history.read.ts';
import { packageOptionHistoryRead } from '../../src/api/package-option-history.read.ts';
import { productBrandCurrentRead } from '../../src/api/product-brand-current.read.ts';
import { productBrandHistoryRead } from '../../src/api/product-brand-history.read.ts';
import { productSizeCurrentRead } from '../../src/api/product-size-current.read.ts';
import { productRelationshipCurrentRead } from '../../src/api/product-relationship-current.read.ts';
import { productRelationshipHistoryRead } from '../../src/api/product-relationship-history.read.ts';
import { pricingPurposeEquivalenceRead } from '../../src/api/pricing-purpose-equivalence.read.ts';
import { quantityBasisCompatibilityRead } from '../../src/api/quantity-basis-compatibility.read.ts';
import { historicalSelectionEquivalenceRead } from '../../src/api/historical-selection-equivalence.read.ts';
import { quantityPreparationRead } from '../../src/api/quantity-preparation.read.ts';
import { skuLookupRead } from '../../src/api/sku-lookup.read.ts';
import { removeProductManufacturerRecoveryRead } from '../../src/api/remove-product-manufacturer-recovery.read.ts';
import { removeProductRelationshipRecoveryRead } from '../../src/api/remove-product-relationship-recovery.read.ts';
import { removeVariantAttributeOverrideRecoveryRead } from '../../src/api/remove-variant-attribute-override-recovery.read.ts';
import { removeVariantLocalizedFactsRecoveryRead } from '../../src/api/remove-variant-localized-facts-recovery.read.ts';
import { renameAttributeDefinitionRecoveryRead } from '../../src/api/rename-attribute-definition-recovery.read.ts';
import { renameBrandRecoveryRead } from '../../src/api/rename-brand-recovery.read.ts';
import { renameControlledAttributeValueRecoveryRead } from '../../src/api/rename-controlled-attribute-value-recovery.read.ts';
import { renameProductCategoryRecoveryRead } from '../../src/api/rename-product-category-recovery.read.ts';
import { renameSkuRecoveryRead } from '../../src/api/rename-sku-recovery.read.ts';
import { reorderCatalogMediaRecoveryRead } from '../../src/api/reorder-catalog-media-recovery.read.ts';
import { replaceProductSizesRecoveryRead } from '../../src/api/replace-product-sizes-recovery.read.ts';
import { setProductAttributeValuesRecoveryRead } from '../../src/api/set-product-attribute-values-recovery.read.ts';
import { setProductBrandRecoveryRead } from '../../src/api/set-product-brand-recovery.read.ts';
import { setProductLocalizedFactsRecoveryRead } from '../../src/api/set-product-localized-facts-recovery.read.ts';
import { productImportStateRead } from '../../src/api/product-import-state.read.ts';
import { productUnitsByCodeRead } from '../../src/api/product-units-by-code.read.ts';
import { setProductSupplementaryFactsRecoveryRead } from '../../src/api/set-product-supplementary-facts-recovery.read.ts';
import { variantCodesRead } from '../../src/api/variant-codes.read.ts';
import { catalogCategorySourceRead } from '../../src/api/catalog-category-source.read.ts';
import { variantGtinAssignmentsRead } from '../../src/api/variant-gtin-assignments.read.ts';
import { setProductManufacturerRecoveryRead } from '../../src/api/set-product-manufacturer-recovery.read.ts';
import { setProductTypeRecoveryRead } from '../../src/api/set-product-type-recovery.read.ts';
import { setProductUnitTargetDivisibilityRecoveryRead } from '../../src/api/set-product-unit-target-divisibility-recovery.read.ts';
import { setVariantAttributeOverrideRecoveryRead } from '../../src/api/set-variant-attribute-override-recovery.read.ts';
import { setVariantLocalizedFactsRecoveryRead } from '../../src/api/set-variant-localized-facts-recovery.read.ts';
import { setCompositionCurrentRead } from '../../src/api/set-composition-current.read.ts';
import { setCompositionHistoryRead } from '../../src/api/set-composition-history.read.ts';

import { catalogSourceProductPageRead } from '../../src/api/catalog-source-product-page.read.ts';
import { productPageRead } from '../../src/api/product-page.read.ts';
import { customerProductDetailRead } from '../../src/api/customer-product-detail.read.ts';
import { customerProductPageRead } from '../../src/api/customer-product-page.read.ts';
import { catalogSourceProductsRead } from '../../src/api/catalog-source-products.read.ts';

import { bindInitialVariantSourceRecoveryRead } from '../../src/api/bind-initial-variant-source-recovery.read.ts';

import { listingGroupsRead } from '../../src/api/listing-groups.read.ts';
import { listingGroupStateRead } from '../../src/api/listing-group-state.read.ts';
import { manageListingGroupRecoveryRead } from '../../src/api/manage-listing-group-recovery.read.ts';

const reads = [
  manageListingGroupRecoveryRead,
  listingGroupStateRead,
  listingGroupsRead,
  bindInitialVariantSourceRecoveryRead,
  catalogSourceProductPageRead,
  customerProductDetailRead,
  customerProductPageRead,
  catalogSourceProductsRead,
  productPageRead,
  activateLocalOverrideRecoveryRead,
  activatePackageDefinitionRecoveryRead,
  activatePackageOptionRecoveryRead,
  addProductCategoryAssignmentRecoveryRead,
  assertSizeEquivalenceRecoveryRead,
  assignCatalogMediaRecoveryRead,
  assignSkuRecoveryRead,
  changeProductManufacturerRecoveryRead,
  changeProductRelationshipRecoveryRead,
  changeVariantRecoveryRead,
  changeLocalOverrideRecoveryRead,
  confirmGtinRecoveryRead,
  confirmVariantCombinationRecoveryRead,
  correctGtinRecoveryRead,
  correctProductRecoveryRead,
  correctSkuRecoveryRead,
  decideProductTypeUnnecessaryRecoveryRead,
  createVariantRecoveryRead,
  updateProductRecoveryRead,
  createAttributeDefinitionRecoveryRead,
  createBrandRecoveryRead,
  createConfigurationUnitRecoveryRead,
  createControlledAttributeValueRecoveryRead,
  createPackageDefinitionRecoveryRead,
  createProductCategoryRecoveryRead,
  createProductRelationshipRecoveryRead,
  createProductTypeRecoveryRead,
  createProductUnitRecoveryRead,
  createSetCompositionRecoveryRead,
  reviseAttributeDefinitionRecoveryRead,
  reviseConfigurationUnitRecoveryRead,
  revisePackageDefinitionRecoveryRead,
  reviseProductTypeRecoveryRead,
  reviseProductUnitRecoveryRead,
  reviseSetCompositionRecoveryRead,
  retireBrandRecoveryRead,
  governDiscoveryAuthorityRecoveryRead,
  governProductAttributeApplicabilityRecoveryRead,
  governVariantAllowedValuesRecoveryRead,
  governVariantAxesRecoveryRead,
  markGtinUnresolvedRecoveryRead,
  importSourceAssertionRecoveryRead,
  moveProductCategoryRecoveryRead,
  promotePackageDefinitionRecoveryRead,
  publishProductConfigurationRecoveryRead,
  reactivateBrandRecoveryRead,
  reactivateControlledAttributeValueRecoveryRead,
  reactivateProductRecoveryRead,
  setProductCategoryAssignmentsRecoveryRead,
  reactivateProductCategoryRecoveryRead,
  reactivateVariantRecoveryRead,
  removeCatalogMediaRecoveryRead,
  removeProductAttributeValuesRecoveryRead,
  removeProductCategoryAssignmentRecoveryRead,
  removeProductLocalizedFactsRecoveryRead,
  retireConfigurationUnitRecoveryRead,
  retireControlledAttributeValueRecoveryRead,
  retireGtinRecoveryRead,
  retirePackageDefinitionRecoveryRead,
  retirePackageOptionRecoveryRead,
  retireProductRecoveryRead,
  retireProductCategoryRecoveryRead,
  retireProductUnitRecoveryRead,
  retireVariantRecoveryRead,
  releaseLocalOverrideRecoveryRead,
  brandCurrentRead,
  brandHistoryRead,
  colorCurrentRead,
  colorHistoryRead,
  catalogMediaContentRead,
  catalogMediaCurrentRead,
  catalogDocumentCurrentRead,
  catalogDocumentDisclosureRead,
  catalogSourceResolutionRead,
  catalogTaxCategoryRead,
  catalogProductInventoryRead,
  catalogPublicationSourceRead,
  catalogSearchCurrentnessRead,
  catalogRetailSearchPricingRead,
  catalogSearchPricingRead,
  catalogSearchSelectionsRead,
  catalogSearchSourceRead,
  discoveryClassificationsRead,
  counterpartyClassificationFenceRead,
  guestProductClassificationRead,
  externalTargetResolutionRead,
  selectionEvidenceRead,
  selectionStockMeaningRead,
  assortmentSelectionAssessmentV1Read,
  assortmentSetCompositionV1Read,
  assortmentProductClassificationBatchV1Read,
  assortmentProductClassificationV1Read,
  assortmentProductCurrentRead,
  createProductRecoveryRead,
  effectiveAttributeValuesCurrentRead,
  gtinCurrentRead,
  gtinHistoryRead,
  listProductCategoriesRead,
  listProductsRead,
  listRecordedVariantsRead,
  manufacturerRelationCurrentRead,
  manufacturerRelationHistoryRead,
  productCategoryClassificationRead,
  productCategoryHistoryRead,
  productDetailRead,
  productHistoryRead,
  productVariantSnapshotRead,
  variantHistoryRead,
  packageDefinitionHistoryRead,
  packageOptionHistoryRead,
  productBrandCurrentRead,
  productBrandHistoryRead,
  productSizeCurrentRead,
  productRelationshipCurrentRead,
  productRelationshipHistoryRead,
  pricingPurposeEquivalenceRead,
  quantityBasisCompatibilityRead,
  quantityPreparationRead,
  historicalSelectionEquivalenceRead,
  skuLookupRead,
  removeProductManufacturerRecoveryRead,
  removeProductRelationshipRecoveryRead,
  removeVariantAttributeOverrideRecoveryRead,
  removeVariantLocalizedFactsRecoveryRead,
  renameAttributeDefinitionRecoveryRead,
  renameBrandRecoveryRead,
  renameControlledAttributeValueRecoveryRead,
  renameProductCategoryRecoveryRead,
  renameSkuRecoveryRead,
  reorderCatalogMediaRecoveryRead,
  replaceProductSizesRecoveryRead,
  setProductAttributeValuesRecoveryRead,
  setProductBrandRecoveryRead,
  setProductLocalizedFactsRecoveryRead,
  productImportStateRead,
  productUnitsByCodeRead,
  setProductSupplementaryFactsRecoveryRead,
  variantCodesRead,
  catalogCategorySourceRead,
  variantGtinAssignmentsRead,
  setProductManufacturerRecoveryRead,
  setProductTypeRecoveryRead,
  setProductUnitTargetDivisibilityRecoveryRead,
  setPackageOptionTaxCategoryRecoveryRead,
  setPackageOptionNameRecoveryRead,
  setVariantAttributeOverrideRecoveryRead,
  setVariantLocalizedFactsRecoveryRead,
  setCompositionCurrentRead,
  setCompositionHistoryRead,
  attributeDefinitionDetailRead,
  controlledAttributeValueDetailRead,
  productTypeDetailRead,
  productUnitDetailRead,
  variantDetailRead,
  packageDefinitionDetailRead,
] as const;

it('maps every published Action and governed read to one explicit atomic permission and bundle', () => {
  const actionKeys = catalogManifest.publicSurface.actions.map((action) => action.descriptor.actionKey);
  const readKeys = reads.map((read) => read.descriptor.readKey);
  // The shared Core approval API evaluates the original Action's authority; it is not a Catalog capability.
  const apiEntries = Object.entries(catalogManifest.publicSurface.api);
  expect(apiEntries.filter(([, api]) => api === OwnerActionApprovalApi)).toEqual([
    ['owner-action-approvals', OwnerActionApprovalApi],
  ]);
  const actionApiKeys = new Set(
    extractVerticalRuntimeSafeDescriptors(catalogRegistration)
      .operationContracts.filter((operation) => operation.entrypoint.role === 'action')
      .map((operation) => operation.apiKey),
  );
  const ownerReads = apiEntries.filter(
    ([name, api]) => api !== OwnerActionApprovalApi && !actionApiKeys.has(`commerce.catalog.${name}`),
  );
  expect(new Set(readKeys)).toEqual(new Set(ownerReads.map(([name]) => `commerce.catalog.api.${name}`)));
  const published = [...actionKeys, ...readKeys];
  expect(new Set(published).size).toBe(published.length);
  expect(new Set(Object.keys(catalogPublicOperationContracts))).toEqual(new Set(published));

  for (const actionKey of actionKeys) {
    const contract = Object.entries(catalogPublicOperationContracts).find(([key]) => key === actionKey)?.[1];
    expect(contract).toMatchObject({ accessKind: 'action', permission: actionKey, scope: 'tenant' });
  }
  for (const read of reads) {
    const { entrypoint, readKey } = read.descriptor;
    const contract = Object.entries(catalogPublicOperationContracts).find(([key]) => key === readKey)?.[1];
    expect(entrypoint.authorization.kind).toBe('protected');
    expect(contract).toMatchObject({ accessKind: 'read', authorityBundle: 'CATALOG_READER', scope: 'tenant' });
    expect(entrypoint.scope).toBe('tenant');
    // v2: the declaration is the only authority identity; a scope-wide read declares no legacy target.
    expect(read.descriptor.accessDeclaration).toMatchObject({ kind: 'read', selectors: [] });
  }

  expect(catalogMediaContentRead.descriptor).toMatchObject({
    accessDeclaration: { key: 'commerce.catalog.api-catalog-media-content.read' },
    accessWorkload: { workloads: ['commerce.storefront-client'] },
    legalEntityScope: 'required',
  });

  // v2 replaced every legacy read/action permission target with one declaration per operation (Q2):
  // staff catalog capabilities are scope-wide, and the declaration key is the only authority identity.
  const declarations = [
    ...catalogManifest.publicSurface.actions.map(({ descriptor }) => descriptor.accessDeclaration),
    ...reads.map(({ descriptor }) => descriptor.accessDeclaration),
  ];
  const declarationKeys = declarations.map((declaration) => declaration?.key);
  expect(declarationKeys.filter((key) => key === undefined)).toEqual([]);
  expect(new Set(declarationKeys).size).toBe(declarationKeys.length);
  for (const declaration of declarations) {
    expect(declaration?.selectors).toEqual([]);
    expect(declaration?.key.startsWith('commerce.catalog.')).toBe(true);
  }

  const bundlePermissions = Object.values(catalogAuthorityBundles).flat();
  const contractPermissions = Object.values(catalogPublicOperationContracts).map(({ permission }) => permission);
  expect(new Set(bundlePermissions).size).toBe(bundlePermissions.length);
  expect(new Set(contractPermissions).size).toBe(contractPermissions.length);
  expect(new Set(bundlePermissions)).toEqual(new Set(contractPermissions));
  for (const contract of Object.values(catalogPublicOperationContracts)) {
    expect(catalogAuthorityBundles[contract.authorityBundle]).toContain(contract.permission);
  }
});

it('keeps read, ordinary edit, shared-definition, and high-impact lifecycle authority disjoint', () => {
  const bundles = catalogAuthorityBundles;
  expect(bundles.PRODUCT_EDITOR).toContain('commerce.catalog.update-product');
  expect(bundles.PRODUCT_EDITOR).toContain('commerce.catalog.govern-variant-axes');
  expect(bundles.CATALOG_DEFINITION_MANAGER).not.toContain('commerce.catalog.govern-variant-axes');
  expect(catalogPublicOperationContracts['commerce.catalog.govern-variant-axes']).toMatchObject({
    accessKind: 'action',
    authorityBundle: 'PRODUCT_EDITOR',
    businessTarget: 'product',
  });
  expect(bundles.PRODUCT_EDITOR).toContain('commerce.catalog.set-product-brand');
  expect(bundles.PRODUCT_EDITOR).toContain('commerce.catalog.set-product-manufacturer');
  expect(bundles.PRODUCT_EDITOR).toContain('commerce.catalog.assign-catalog-media');
  expect(bundles.PRODUCT_EDITOR).toContain('commerce.catalog.replace-product-sizes');
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.create-brand');
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.assert-size-equivalence');
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.activate-package-definition');
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.create-package-definition');
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.create-product-unit');
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.revise-attribute-definition');
  expect(bundles.PRODUCT_EDITOR).not.toContain('commerce.catalog.revise-attribute-definition');
  expect(catalogPublicOperationContracts['commerce.catalog.revise-attribute-definition']).toMatchObject({
    accessKind: 'action',
    authorityBundle: 'CATALOG_DEFINITION_MANAGER',
    businessTarget: 'attribute-definition',
    permission: 'commerce.catalog.revise-attribute-definition',
    scope: 'tenant',
  });
  for (const operation of [
    'commerce.catalog.create-configuration-unit',
    'commerce.catalog.revise-configuration-unit',
    'commerce.catalog.retire-configuration-unit',
  ] as const) {
    expect(bundles.CATALOG_DEFINITION_MANAGER).toContain(operation);
    expect(bundles.PRODUCT_EDITOR).not.toContain(operation);
    expect(bundles.CATALOG_LIFECYCLE_MANAGER).not.toContain(operation);
    expect(catalogPublicOperationContracts[operation]).toMatchObject({
      accessKind: 'action',
      authorityBundle: 'CATALOG_DEFINITION_MANAGER',
      businessTarget: 'configuration-unit',
      permission: operation,
      scope: 'tenant',
    });
  }
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.govern-discovery-authority');
  expect(bundles.PRODUCT_EDITOR).not.toContain('commerce.catalog.govern-discovery-authority');
  expect(bundles.CATALOG_LIFECYCLE_MANAGER).not.toContain('commerce.catalog.govern-discovery-authority');
  expect(catalogPublicOperationContracts['commerce.catalog.govern-discovery-authority']).toEqual({
    accessKind: 'action',
    authorityBundle: 'CATALOG_DEFINITION_MANAGER',
    businessTarget: 'product',
    permission: 'commerce.catalog.govern-discovery-authority',
    scope: 'tenant',
    version: '1',
  });
  expect(bundles.CATALOG_READER).toContain('commerce.catalog.read.govern-discovery-authority-recovery');
  expect(catalogPublicOperationContracts['commerce.catalog.api.govern-discovery-authority-recovery']).toEqual({
    accessKind: 'read',
    authorityBundle: 'CATALOG_READER',
    businessTarget: 'product',
    permission: 'commerce.catalog.read.govern-discovery-authority-recovery',
    scope: 'tenant',
    version: '1',
  });
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.activate-package-option');
  expect(bundles.CATALOG_DEFINITION_MANAGER).toContain('commerce.catalog.retire-package-option');
  for (const productAction of [
    'commerce.catalog.assign-sku',
    'commerce.catalog.rename-sku',
    'commerce.catalog.correct-sku',
    'commerce.catalog.confirm-gtin',
    'commerce.catalog.correct-gtin',
    'commerce.catalog.publish-product-configuration',
    'commerce.catalog.create-set-composition',
    'commerce.catalog.revise-set-composition',
  ]) {
    expect(bundles.PRODUCT_EDITOR).toContain(productAction);
    expect(bundles.CATALOG_DEFINITION_MANAGER).not.toContain(productAction);
    expect(bundles.CATALOG_LIFECYCLE_MANAGER).not.toContain(productAction);
  }
  expect(bundles.CATALOG_LIFECYCLE_MANAGER).toContain('commerce.catalog.retire-product');
  expect(bundles.CATALOG_LIFECYCLE_MANAGER).toContain('commerce.catalog.retire-variant');
  expect(bundles.PRODUCT_EDITOR).not.toContain('commerce.catalog.retire-product');
  expect(bundles.PRODUCT_EDITOR).not.toContain('commerce.catalog.create-brand');
  expect(bundles.PRODUCT_EDITOR).not.toContain('commerce.catalog.activate-package-option');
  expect(bundles.PRODUCT_EDITOR).not.toContain('commerce.catalog.retire-package-option');
  expect(bundles.CATALOG_DEFINITION_MANAGER).not.toContain('commerce.catalog.retire-product');
  expect(bundles.CATALOG_READER).not.toContain('commerce.catalog.create-product');
});

const targetTenantId = '11111111-1111-4111-8111-111111111111';
const targetProductId = '22222222-2222-4222-8222-222222222222';
const targetVariantId = '33333333-3333-4333-8333-333333333333';
const targetUnitId = '44444444-4444-4444-8444-444444444444';
const targetEffectiveAt = '2026-09-27T12:00:00.000Z';
const targetScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '55555555-5555-4555-8555-555555555555',
    authContextRef: 'better-auth-session:catalog-resource-targets',
    authMethod: 'session',
    legalEntityId: '66666666-6666-4666-8666-666666666666',
    principalId: '77777777-7777-4777-8777-777777777777',
    tenantId: targetTenantId,
  }),
  correlationId: 'catalog-resource-targets',
};

// Encoded inputs are decoded by the actual registrations, including the malformed-kind controls.
const resourceTargetInputs = (tenantId = targetTenantId, productType = 'commerce.catalog.product') => {
  const productRef = { moduleId: 'commerce.catalog', resourceId: targetProductId, resourceType: productType, tenantId };
  const variantRef = {
    moduleId: 'commerce.catalog',
    resourceId: targetVariantId,
    resourceType: 'commerce.catalog.variant',
    tenantId,
  };
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: targetUnitId,
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  };
  const selection = { productRef, variantRef };
  const quantityBasis = { targetDivisibilityRevision: 3, targetRef: variantRef, unitRef, unitRuleRevision: 7 };
  const handoff = {
    completeness: {
      observedAt: targetEffectiveAt,
      ownerRevision: 'commerce.catalog.quantity:owner-1',
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'commerce.catalog.quantity:resource-targets' },
    },
    divisible: false,
    equivalentSelectionKey: 'commerce.catalog.selection:exact-1',
    evidence: {
      assessedAt: targetEffectiveAt,
      basis: [
        { role: 'PRODUCT', source: { resourceRef: productRef, revision: 2 } },
        { role: 'VARIANT', source: { resourceRef: variantRef, revision: 4 } },
        {
          provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
          role: 'PRODUCT_TYPE_UNTYPED_DECISION',
          source: { resourceRef: productRef, revision: 2 },
        },
      ],
      membership: {
        attestationId: 'catalog-resource-targets',
        observedAt: targetEffectiveAt,
        productRef,
        source: 'CATALOG_OWNER_CURRENT_READ',
        variant: { resourceRef: variantRef, revision: 4 },
      },
      purpose: 'PRICING',
      selection,
      status: 'VALID',
    },
    hierarchyRevision: 'commerce.catalog.hierarchy:hierarchy-1',
    ownerRevision: 'commerce.catalog.quantity:owner-1',
    quantity: {
      changed: false,
      notice: null,
      requested: '2',
      resulting: '2',
      rounding: 'UP',
      status: 'VALID',
      step: '1',
      targetId: targetVariantId,
      tenantId,
      unitId: targetUnitId,
      unitRuleRevision: 7,
    },
    quantityBasis,
    selection,
    status: 'READY',
    unitRef,
  };
  return {
    compatibility: {
      questions: [{ effectiveAt: targetEffectiveAt, handoff, price: { quantity: '1', quantityBasis } }],
    },
    equivalence: {
      questions: [
        {
          anchorSelection: selection,
          effectiveAt: targetEffectiveAt,
          members: [{ handoff, occurrenceId: 'single-member' }],
        },
      ],
    },
    media: { target: productRef },
    preparation: { items: [{ amount: '2', purpose: 'PRICING', selection }] },
  };
};

const targetReadCases = [
  {
    name: 'quantity preparation',
    run: (
      runtime: ReadRuntimeService,
      principal: TrustedPrincipalContext,
      inputs: ReturnType<typeof resourceTargetInputs>,
    ) =>
      runtime
        .runRead({
          input: inputs.preparation,
          principal,
          registration: quantityPreparationRead,
          transport: { correlationId: targetScope.correlationId },
        })
        .pipe(Effect.asVoid),
  },
  {
    name: 'basis compatibility',
    run: (
      runtime: ReadRuntimeService,
      principal: TrustedPrincipalContext,
      inputs: ReturnType<typeof resourceTargetInputs>,
    ) =>
      runtime
        .runRead({
          input: inputs.compatibility,
          principal,
          registration: quantityBasisCompatibilityRead,
          transport: { correlationId: targetScope.correlationId },
        })
        .pipe(Effect.asVoid),
  },
  {
    name: 'pricing equivalence N=1',
    run: (
      runtime: ReadRuntimeService,
      principal: TrustedPrincipalContext,
      inputs: ReturnType<typeof resourceTargetInputs>,
    ) =>
      runtime
        .runRead({
          input: inputs.equivalence,
          principal,
          registration: pricingPurposeEquivalenceRead,
          transport: { correlationId: targetScope.correlationId },
        })
        .pipe(Effect.asVoid),
  },
  {
    name: 'current media',
    run: (
      runtime: ReadRuntimeService,
      principal: TrustedPrincipalContext,
      inputs: ReturnType<typeof resourceTargetInputs>,
    ) =>
      runtime
        .runRead({
          input: inputs.media,
          principal,
          registration: catalogMediaCurrentRead,
          transport: { correlationId: targetScope.correlationId },
        })
        .pipe(Effect.asVoid),
  },
];

/** These reads take several questions, so a foreign Tenant refuses one question and not the read. */
const answeredByQuestion = new Set(['basis compatibility', 'pricing equivalence N=1']);

it.layer(NodeCrypto.layer)('Catalog registered resource target agreement', (suite) => {
  for (const read of targetReadCases) {
    suite.effect(`${read.name} reaches its original owner handler and commits governed evidence`, () =>
      Effect.gen(function* registeredResourceRead() {
        const harness = yield* makeReadTestHarness({
          access: 'allowed',
          executeOwnerQuery: (query) => {
            expect(query.scope).toEqual({ legalEntityId: targetScope.legalEntityId, tenantId: targetTenantId });
            if (query.sql.includes('"catalog"."catalog_media_assignment_sets"')) {
              return Effect.succeed([]);
            }
            expect(query.sql).toContain('"catalog"."products"');
            expect(query.params).toContain(targetTenantId);
            expect(query.params).toContain(targetProductId);
            // The real media owner sees an existing Product with no assignments. Quantity owners
            // see no Current revision and must retain their business-negative result.
            return Effect.succeed(query.sql.startsWith('select "product_id"') ? [{ productId: targetProductId }] : []);
          },
          operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(targetEffectiveAt)),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: catalogRegistration,
          scope: targetScope,
        });
        yield* read.run(harness.runtime, targetScope, resourceTargetInputs());
        expect(harness.snapshot().stages).toContain('handler_executed');
        expect(harness.snapshot().evidenceWrites).toBe(1);
        expect(harness.snapshot().statements.at(-1)).toBe('COMMIT');
      }),
    );

    for (const decision of ['denied', 'unavailable'] as const) {
      suite.effect(`${read.name} keeps a ${decision} access decision fail-closed despite module access`, () =>
        Effect.gen(function* accessDecisionFailure() {
          const harness = yield* makeReadTestHarness({
            access: decision,
            executeOwnerQuery: () => Effect.die('No owner SQL is authorized'),
            operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(targetEffectiveAt)),
            // The trusted scope itself is fine; only the read's own decision is refused.
            ownerAuthorizationDecision: 'allowed',
            ownerRegistration: catalogRegistration,
            scope: targetScope,
          });
          const failure = yield* read.run(harness.runtime, targetScope, resourceTargetInputs()).pipe(Effect.flip);
          expect(Schema.is(decision === 'denied' ? ReadPermissionDenied : ReadPermissionUnavailable)(failure)).toBe(
            true,
          );
          expect(harness.snapshot().ownerQueries).toEqual([]);
          expect(harness.snapshot().stages).not.toContain('handler_executed');
        }),
      );
    }

    suite.effect(`${read.name} rejects a malformed resource kind before owner SQL`, () =>
      Effect.gen(function* wrongResourceKind() {
        const harness = yield* makeReadTestHarness({
          access: 'allowed',
          executeOwnerQuery: () => Effect.die('No owner SQL is authorized'),
          operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(targetEffectiveAt)),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: catalogRegistration,
          scope: targetScope,
        });
        const failure = yield* read
          .run(harness.runtime, targetScope, resourceTargetInputs(targetTenantId, 'commerce.catalog.product-unit'))
          .pipe(Effect.flip);
        expect(Schema.is(ReadInputValidationError)(failure)).toBe(true);
        expect(harness.snapshot().ownerQueries).toEqual([]);
      }),
    );

    suite.effect(`${read.name} requires a selected Legal Entity before permission or owner resolution`, () =>
      Effect.gen(function* missingLegalEntity() {
        const harness = yield* makeReadTestHarness({
          access: 'allowed',
          executeOwnerQuery: () => Effect.die('No owner SQL is authorized'),
          operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(targetEffectiveAt)),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: catalogRegistration,
          scope: targetScope,
        });
        const principal = Schema.decodeSync(TrustedPrincipalContextSchema)(
          Struct.pick(targetScope, ['authBindingId', 'authContextRef', 'authMethod', 'principalId', 'tenantId']),
        );
        const failure = yield* read.run(harness.runtime, principal, resourceTargetInputs()).pipe(Effect.flip);
        expect(Schema.is(OperationContextDenied)(failure)).toBe(true);
        expect(harness.snapshot().ownerQueries).toEqual([]);
        expect(harness.snapshot().stages).not.toContain('permission_checked');
      }),
    );

    if (answeredByQuestion.has(read.name)) {
      continue;
    }

    suite.effect(`${read.name} rejects a foreign Tenant before owner SQL`, () =>
      Effect.gen(function* foreignResourceTenant() {
        const harness = yield* makeReadTestHarness({
          access: 'allowed',
          executeOwnerQuery: () => Effect.die('No owner SQL is authorized'),
          operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(targetEffectiveAt)),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: catalogRegistration,
          scope: targetScope,
        });
        const failure = yield* read
          .run(harness.runtime, targetScope, resourceTargetInputs('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))
          .pipe(Effect.flip);
        expect(Schema.is(ReadHandlerNotFound)(failure)).toBe(true);
        expect(harness.snapshot().ownerQueries).toEqual([]);
        expect(harness.snapshot().stages).toContain('scope_installed');
        expect(harness.snapshot().stages).not.toContain('handler_executed');
      }),
    );
  }

  suite.effect('answers a question about a foreign Tenant as not found, without owner SQL', () =>
    Effect.gen(function* foreignQuestions() {
      const { compatibility, equivalence } = resourceTargetInputs('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      const harness = yield* makeReadTestHarness({
        access: 'allowed',
        executeOwnerQuery: () => Effect.die('No owner SQL is authorized'),
        operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(targetEffectiveAt)),
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: catalogRegistration,
        scope: targetScope,
      });
      const transport = { correlationId: targetScope.correlationId };
      const answers = [
        yield* harness.runtime.runRead({
          input: compatibility,
          principal: targetScope,
          registration: quantityBasisCompatibilityRead,
          transport,
        }),
        yield* harness.runtime.runRead({
          input: equivalence,
          principal: targetScope,
          registration: pricingPurposeEquivalenceRead,
          transport,
        }),
      ];
      expect(answers).toEqual([{ answers: [{ outcome: 'NOT_FOUND' }] }, { answers: [{ outcome: 'NOT_FOUND' }] }]);
      expect(harness.snapshot().ownerQueries).toEqual([]);
      expect(harness.snapshot().stages).toContain('scope_installed');
    }),
  );

  suite.effect('current media reads the exact Variant target through the one access gate', () =>
    Effect.gen(function* exactMediaVariant() {
      const target = {
        moduleId: 'commerce.catalog',
        resourceId: targetVariantId,
        resourceType: 'commerce.catalog.variant',
        tenantId: targetTenantId,
      };
      const harness = yield* makeReadTestHarness({
        access: 'allowed',
        executeOwnerQuery: (query) => {
          expect(query.scope).toEqual({ legalEntityId: targetScope.legalEntityId, tenantId: targetTenantId });
          if (query.sql.includes('"catalog"."product_variants"')) {
            expect(query.params).toContain(targetVariantId);
            return Effect.succeed([{ productId: targetProductId }]);
          }
          expect(query.sql).toContain('"catalog"."catalog_media_assignment_sets"');
          return Effect.succeed([]);
        },
        operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(targetEffectiveAt)),
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: catalogRegistration,
        scope: targetScope,
      });
      const result = yield* harness.runtime.runRead({
        input: { target },
        principal: targetScope,
        registration: catalogMediaCurrentRead,
        transport: { correlationId: targetScope.correlationId },
      });
      expect(result.target).toEqual(target);
      expect(harness.snapshot().stages).toContain('handler_executed');
      expect(harness.snapshot().evidenceWrites).toBe(1);

      // Negative control: the same exact Variant request never reaches owner SQL when the gate refuses.
      const refused = yield* makeReadTestHarness({
        access: 'denied',
        executeOwnerQuery: () => Effect.die('No owner SQL is authorized'),
        operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(targetEffectiveAt)),
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: catalogRegistration,
        scope: targetScope,
      });
      const failure = yield* refused.runtime
        .runRead({
          input: { target },
          principal: targetScope,
          registration: catalogMediaCurrentRead,
          transport: { correlationId: targetScope.correlationId },
        })
        .pipe(Effect.flip);
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
      expect(refused.snapshot().ownerQueries).toEqual([]);
    }),
  );

  suite.effect('binds a record target only to a record-scoped declaration', () =>
    Effect.gen(function* rejectScopeWideTarget() {
      // The v2 replacement for the descriptor/resolver agreement: a scope-wide capability answers no
      // single record, so a detail read may not carry an accessTarget for it. It fails at definition
      // time, before any handler or owner SQL runs.
      const failure = yield* Effect.try({
        catch: (error) => error,
        try: () =>
          defineRead(
            {
              ...quantityPreparationRead.descriptor,
              accessTarget: () => ({ moduleKey: 'commerce.catalog', recordKey: targetProductId }),
            },
            () => Effect.die('Mismatch must fail before handler'),
            () => Effect.succeed({}),
          ),
      }).pipe(Effect.flip);
      expect(Schema.is(Schema.TaggedStruct('ReadDefinitionInvariantError', {}))(failure)).toBe(true);
    }),
  );
});
