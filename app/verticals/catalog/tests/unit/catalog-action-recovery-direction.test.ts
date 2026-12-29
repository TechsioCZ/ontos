import { ActionAlreadyCommitted, ActionCommitIndeterminate, ActionRequestHashConflict } from '@app/core-runtime';
import type { ActionCoreError } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { mapActivatePackageDefinitionActionProblem } from '../../api/activate-package-definition-action-problems.ts';
import { mapActivatePackageOptionActionProblem } from '../../api/activate-package-option-action-problems.ts';
import { mapAddProductCategoryAssignmentActionProblem } from '../../api/add-product-category-assignment-action-problems.ts';
import { mapAssertSizeEquivalenceActionProblem } from '../../api/assert-size-equivalence-action-problems.ts';
import { mapAssignCatalogMediaActionProblem } from '../../api/assign-catalog-media-action-problems.ts';
import { mapAssignSkuActionProblem } from '../../api/assign-sku-action-problems.ts';
import { mapChangeProductManufacturerActionProblem } from '../../api/change-product-manufacturer-action-problems.ts';
import { mapChangeProductRelationshipActionProblem } from '../../api/change-product-relationship-action-problems.ts';
import { mapChangeVariantActionProblem } from '../../api/change-variant-action-problems.ts';
import { mapConfirmGtinActionProblem } from '../../api/confirm-gtin-action-problems.ts';
import { mapCorrectGtinActionProblem } from '../../api/correct-gtin-action-problems.ts';
import { mapCorrectProductActionProblem } from '../../api/correct-product-action-problems.ts';
import { mapCorrectSkuActionProblem } from '../../api/correct-sku-action-problems.ts';
import { mapCreateAttributeDefinitionActionProblem } from '../../api/create-attribute-definition-action-problems.ts';
import { mapCreateBrandActionProblem } from '../../api/create-brand-action-problems.ts';
import { mapCreateConfigurationUnitActionProblem } from '../../api/create-configuration-unit-action-problems.ts';
import { mapCreateControlledAttributeValueActionProblem } from '../../api/create-controlled-attribute-value-action-problems.ts';
import { mapCreatePackageDefinitionActionProblem } from '../../api/create-package-definition-action-problems.ts';
import { mapCreateProductCategoryActionProblem } from '../../api/create-product-category-action-problems.ts';
import { mapCreateProductRelationshipActionProblem } from '../../api/create-product-relationship-action-problems.ts';
import { mapCreateProductTypeActionProblem } from '../../api/create-product-type-action-problems.ts';
import { mapCreateProductUnitActionProblem } from '../../api/create-product-unit-action-problems.ts';
import { mapCreateSetCompositionActionProblem } from '../../api/create-set-composition-action-problems.ts';
import { mapCreateVariantActionProblem } from '../../api/create-variant-action-problems.ts';
import { mapDecideProductTypeUnnecessaryActionProblem } from '../../api/decide-product-type-unnecessary-action-problems.ts';
import { mapGovernProductAttributeApplicabilityActionProblem } from '../../api/govern-product-attribute-applicability-action-problems.ts';
import { mapGovernVariantAxesActionProblem } from '../../api/govern-variant-axes-action-problems.ts';
import { mapMarkGtinUnresolvedActionProblem } from '../../api/mark-gtin-unresolved-action-problems.ts';
import { mapMoveProductCategoryActionProblem } from '../../api/move-product-category-action-problems.ts';
import { mapPromotePackageDefinitionActionProblem } from '../../api/promote-package-definition-action-problems.ts';
import { mapPublishProductConfigurationActionProblem } from '../../api/publish-product-configuration-action-problems.ts';
import { mapReactivateBrandActionProblem } from '../../api/reactivate-brand-action-problems.ts';
import { mapReactivateControlledAttributeValueActionProblem } from '../../api/reactivate-controlled-attribute-value-action-problems.ts';
import { mapReactivateProductActionProblem } from '../../api/reactivate-product-action-problems.ts';
import { mapReactivateVariantActionProblem } from '../../api/reactivate-variant-action-problems.ts';
import { mapRemoveCatalogMediaActionProblem } from '../../api/remove-catalog-media-action-problems.ts';
import { mapRemoveProductAttributeValuesActionProblem } from '../../api/remove-product-attribute-values-action-problems.ts';
import { mapRemoveProductCategoryAssignmentActionProblem } from '../../api/remove-product-category-assignment-action-problems.ts';
import { mapRemoveProductLocalizedFactsActionProblem } from '../../api/remove-product-localized-facts-action-problems.ts';
import { mapRemoveProductManufacturerActionProblem } from '../../api/remove-product-manufacturer-action-problems.ts';
import { mapRemoveProductRelationshipActionProblem } from '../../api/remove-product-relationship-action-problems.ts';
import { mapRemoveVariantAttributeOverrideActionProblem } from '../../api/remove-variant-attribute-override-action-problems.ts';
import { mapRemoveVariantLocalizedFactsActionProblem } from '../../api/remove-variant-localized-facts-action-problems.ts';
import { mapRenameAttributeDefinitionActionProblem } from '../../api/rename-attribute-definition-action-problems.ts';
import { mapRenameBrandActionProblem } from '../../api/rename-brand-action-problems.ts';
import { mapRenameControlledAttributeValueActionProblem } from '../../api/rename-controlled-attribute-value-action-problems.ts';
import { mapRenameProductCategoryActionProblem } from '../../api/rename-product-category-action-problems.ts';
import { mapRenameSkuActionProblem } from '../../api/rename-sku-action-problems.ts';
import { mapReorderCatalogMediaActionProblem } from '../../api/reorder-catalog-media-action-problems.ts';
import { mapReplaceProductSizesActionProblem } from '../../api/replace-product-sizes-action-problems.ts';
import { mapRetireBrandActionProblem } from '../../api/retire-brand-action-problems.ts';
import { mapRetireConfigurationUnitActionProblem } from '../../api/retire-configuration-unit-action-problems.ts';
import { mapRetireControlledAttributeValueActionProblem } from '../../api/retire-controlled-attribute-value-action-problems.ts';
import { mapRetireGtinActionProblem } from '../../api/retire-gtin-action-problems.ts';
import { mapRetirePackageDefinitionActionProblem } from '../../api/retire-package-definition-action-problems.ts';
import { mapRetirePackageOptionActionProblem } from '../../api/retire-package-option-action-problems.ts';
import { mapRetireProductActionProblem } from '../../api/retire-product-action-problems.ts';
import { mapRetireProductCategoryActionProblem } from '../../api/retire-product-category-action-problems.ts';
import { mapRetireProductUnitActionProblem } from '../../api/retire-product-unit-action-problems.ts';
import { mapRetireVariantActionProblem } from '../../api/retire-variant-action-problems.ts';
import { mapReviseProductTypeActionProblem } from '../../api/revise-product-type-action-problems.ts';
import { mapReviseProductUnitActionProblem } from '../../api/revise-product-unit-action-problems.ts';
import { mapReviseSetCompositionActionProblem } from '../../api/revise-set-composition-action-problems.ts';
import { mapSetProductAttributeValuesActionProblem } from '../../api/set-product-attribute-values-action-problems.ts';
import { mapSetProductBrandActionProblem } from '../../api/set-product-brand-action-problems.ts';
import { mapSetProductLocalizedFactsActionProblem } from '../../api/set-product-localized-facts-action-problems.ts';
import { mapSetProductManufacturerActionProblem } from '../../api/set-product-manufacturer-action-problems.ts';
import { mapSetProductTypeActionProblem } from '../../api/set-product-type-action-problems.ts';
import { mapSetProductUnitTargetDivisibilityActionProblem } from '../../api/set-product-unit-target-divisibility-action-problems.ts';
import { mapSetVariantAttributeOverrideActionProblem } from '../../api/set-variant-attribute-override-action-problems.ts';
import { mapSetVariantLocalizedFactsActionProblem } from '../../api/set-variant-localized-facts-action-problems.ts';

const invocationId = '33333333-3333-4333-8333-333333333333';
type RecoveryCase = readonly [
  resolution: string,
  map: (error: ActionCoreError) => { readonly status: number },
  uncertainReason?: string,
];

const cases: readonly RecoveryCase[] = [
  ['RECOVER_ACTIVATE_PACKAGE_DEFINITION', mapActivatePackageDefinitionActionProblem],
  ['RECOVER_ACTIVATE_PACKAGE_OPTION', mapActivatePackageOptionActionProblem],
  ['RECOVER_ADD_PRODUCT_CATEGORY_ASSIGNMENT', mapAddProductCategoryAssignmentActionProblem],
  ['RECOVER_ASSERT_SIZE_EQUIVALENCE', mapAssertSizeEquivalenceActionProblem],
  ['RECOVER_ASSIGN_CATALOG_MEDIA', mapAssignCatalogMediaActionProblem],
  ['RECOVER_ASSIGN_SKU', mapAssignSkuActionProblem],
  ['RECOVER_CHANGE_PRODUCT_MANUFACTURER', mapChangeProductManufacturerActionProblem],
  ['RECOVER_CHANGE_PRODUCT_RELATIONSHIP', mapChangeProductRelationshipActionProblem],
  ['RECOVER_CHANGE_VARIANT', mapChangeVariantActionProblem],
  ['RECOVER_CONFIRM_GTIN', mapConfirmGtinActionProblem],
  ['RECOVER_CORRECT_GTIN', mapCorrectGtinActionProblem],
  ['RECOVER_CORRECT_PRODUCT', mapCorrectProductActionProblem],
  ['RECOVER_CORRECT_SKU', mapCorrectSkuActionProblem],
  ['RECOVER_CREATE_ATTRIBUTE_DEFINITION', mapCreateAttributeDefinitionActionProblem],
  ['RECOVER_CREATE_BRAND', mapCreateBrandActionProblem],
  ['RECOVER_CREATE_CONFIGURATION_UNIT', mapCreateConfigurationUnitActionProblem],
  ['RECOVER_CREATE_CONTROLLED_ATTRIBUTE_VALUE', mapCreateControlledAttributeValueActionProblem],
  ['RECOVER_CREATE_PACKAGE_DEFINITION', mapCreatePackageDefinitionActionProblem],
  ['RECOVER_CREATE_PRODUCT_CATEGORY', mapCreateProductCategoryActionProblem],
  ['RECOVER_CREATE_PRODUCT_RELATIONSHIP', mapCreateProductRelationshipActionProblem],
  ['RECOVER_CREATE_PRODUCT_TYPE', mapCreateProductTypeActionProblem],
  ['RECOVER_CREATE_PRODUCT_UNIT', mapCreateProductUnitActionProblem],
  ['RECOVER_CREATE_SET_COMPOSITION', mapCreateSetCompositionActionProblem],
  ['RECOVER_CREATE_VARIANT', mapCreateVariantActionProblem],
  ['RECOVER_DECIDE_PRODUCT_TYPE_UNNECESSARY', mapDecideProductTypeUnnecessaryActionProblem],
  ['RECOVER_GOVERN_PRODUCT_ATTRIBUTE_APPLICABILITY', mapGovernProductAttributeApplicabilityActionProblem],
  ['RECOVER_GOVERN_VARIANT_AXES', mapGovernVariantAxesActionProblem],
  ['RECOVER_MARK_GTIN_UNRESOLVED', mapMarkGtinUnresolvedActionProblem],
  ['RECOVER_MOVE_PRODUCT_CATEGORY', mapMoveProductCategoryActionProblem],
  ['RECOVER_PROMOTE_PACKAGE_DEFINITION', mapPromotePackageDefinitionActionProblem],
  ['RECOVER_PUBLISH_PRODUCT_CONFIGURATION', mapPublishProductConfigurationActionProblem],
  ['RECOVER_REACTIVATE_BRAND', mapReactivateBrandActionProblem],
  ['RECOVER_REACTIVATE_CONTROLLED_ATTRIBUTE_VALUE', mapReactivateControlledAttributeValueActionProblem],
  ['RECOVER_REACTIVATE_PRODUCT', mapReactivateProductActionProblem],
  ['RECOVER_REACTIVATE_VARIANT', mapReactivateVariantActionProblem],
  ['RECOVER_REMOVE_CATALOG_MEDIA', mapRemoveCatalogMediaActionProblem],
  ['RECOVER_REMOVE_PRODUCT_ATTRIBUTE_VALUES', mapRemoveProductAttributeValuesActionProblem],
  ['RECOVER_REMOVE_PRODUCT_CATEGORY_ASSIGNMENT', mapRemoveProductCategoryAssignmentActionProblem],
  ['RECOVER_REMOVE_PRODUCT_LOCALIZED_FACTS', mapRemoveProductLocalizedFactsActionProblem],
  ['RECOVER_REMOVE_PRODUCT_MANUFACTURER', mapRemoveProductManufacturerActionProblem],
  ['RECOVER_REMOVE_PRODUCT_RELATIONSHIP', mapRemoveProductRelationshipActionProblem],
  ['RECOVER_REMOVE_VARIANT_ATTRIBUTE_OVERRIDE', mapRemoveVariantAttributeOverrideActionProblem],
  ['RECOVER_REMOVE_VARIANT_LOCALIZED_FACTS', mapRemoveVariantLocalizedFactsActionProblem],
  ['RECOVER_RENAME_ATTRIBUTE_DEFINITION', mapRenameAttributeDefinitionActionProblem],
  ['RECOVER_RENAME_BRAND', mapRenameBrandActionProblem],
  ['RECOVER_RENAME_CONTROLLED_ATTRIBUTE_VALUE', mapRenameControlledAttributeValueActionProblem],
  ['RECOVER_RENAME_PRODUCT_CATEGORY', mapRenameProductCategoryActionProblem],
  ['RECOVER_RENAME_SKU', mapRenameSkuActionProblem],
  ['RECOVER_REORDER_CATALOG_MEDIA', mapReorderCatalogMediaActionProblem],
  ['RECOVER_REPLACE_PRODUCT_SIZES', mapReplaceProductSizesActionProblem],
  ['RECOVER_RETIRE_BRAND', mapRetireBrandActionProblem],
  ['RECOVER_RETIRE_CONFIGURATION_UNIT', mapRetireConfigurationUnitActionProblem],
  ['RECOVER_RETIRE_CONTROLLED_ATTRIBUTE_VALUE', mapRetireControlledAttributeValueActionProblem],
  ['RECOVER_RETIRE_GTIN', mapRetireGtinActionProblem],
  ['RECOVER_RETIRE_PACKAGE_DEFINITION', mapRetirePackageDefinitionActionProblem],
  ['RECOVER_RETIRE_PACKAGE_OPTION', mapRetirePackageOptionActionProblem],
  ['RECOVER_RETIRE_PRODUCT', mapRetireProductActionProblem],
  ['RECOVER_RETIRE_PRODUCT_CATEGORY', mapRetireProductCategoryActionProblem],
  ['RECOVER_RETIRE_PRODUCT_UNIT', mapRetireProductUnitActionProblem],
  ['RECOVER_RETIRE_VARIANT', mapRetireVariantActionProblem],
  ['RECOVER_REVISE_PRODUCT_TYPE', mapReviseProductTypeActionProblem, 'commit acknowledgement lost'],
  ['RECOVER_REVISE_PRODUCT_UNIT', mapReviseProductUnitActionProblem, 'commit acknowledgement lost'],
  ['RECOVER_REVISE_SET_COMPOSITION', mapReviseSetCompositionActionProblem, 'commit acknowledgement lost'],
  ['RECOVER_SET_PRODUCT_ATTRIBUTE_VALUES', mapSetProductAttributeValuesActionProblem],
  ['RECOVER_SET_PRODUCT_BRAND', mapSetProductBrandActionProblem],
  ['RECOVER_SET_PRODUCT_LOCALIZED_FACTS', mapSetProductLocalizedFactsActionProblem],
  ['RECOVER_SET_PRODUCT_MANUFACTURER', mapSetProductManufacturerActionProblem],
  ['RECOVER_SET_PRODUCT_TYPE', mapSetProductTypeActionProblem],
  ['RECOVER_SET_PRODUCT_UNIT_TARGET_DIVISIBILITY', mapSetProductUnitTargetDivisibilityActionProblem],
  ['RECOVER_SET_VARIANT_ATTRIBUTE_OVERRIDE', mapSetVariantAttributeOverrideActionProblem],
  ['RECOVER_SET_VARIANT_LOCALIZED_FACTS', mapSetVariantLocalizedFactsActionProblem],
];

describe('Catalog Action-specific recovery direction', () => {
  for (const [resolution, map, uncertainReason = 'uncertain'] of cases) {
    it(`${resolution} recovers the committed result by invocation`, () => {
      const problem = map(
        new ActionAlreadyCommitted({ code: 'action_already_committed', invocationId, reason: 'committed' }),
      );
      expect(problem).toMatchObject({ invocationId, resolution, retryCommand: false, status: 409 });
    });

    it(`${resolution} resolves an uncertain commit before replay`, () => {
      const problem = map(
        new ActionCommitIndeterminate({ code: 'action_commit_indeterminate', invocationId, reason: uncertainReason }),
      );
      expect(problem).toMatchObject({ invocationId, resolution, retryCommand: false, status: 503 });
    });

    it(`${resolution} keeps mismatched payloads as plain conflicts`, () => {
      const problem = map(
        new ActionRequestHashConflict({ code: 'action_request_hash_conflict', reason: 'different payload' }),
      );
      expect(problem.status).toBe(409);
      expect('resolution' in problem).toBe(false);
      expect('invocationId' in problem).toBe(false);
    });
  }
});
