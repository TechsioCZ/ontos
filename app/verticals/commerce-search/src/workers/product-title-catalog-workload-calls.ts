import { catalogProductInventoryOperation } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { productDetailOperation } from '@app/catalog-selection-contracts/product-detail';
import type { OntosOperationRequirementSchema, OntosRegisteredWorkloadCallInput } from '@app/core-runtime';

import { PRODUCT_TITLE_REBUILD_WORKER_KEY } from '../projection/product-title-registration.ts';
import {
  productTitleCatalogDetailCall,
  productTitleCatalogInventoryCall,
} from '../services/product-title-catalog-source.ts';

export const productTitleProjectionWorkload = 'commerce.search.product-title-projection';

const source = {
  audience: 'catalog',
  jobKey: PRODUCT_TITLE_REBUILD_WORKER_KEY,
  legalEntityScope: 'forbidden',
  workerKey: PRODUCT_TITLE_REBUILD_WORKER_KEY,
  workloadKey: productTitleProjectionWorkload,
} satisfies Pick<
  OntosRegisteredWorkloadCallInput,
  'audience' | 'jobKey' | 'legalEntityScope' | 'workerKey' | 'workloadKey'
>;

export const productTitleCatalogWorkloadCalls = [
  {
    ...source,
    declarationKey: productTitleCatalogInventoryCall.declarationKey,
    entrypointKey: catalogProductInventoryOperation.provider.entrypointKey,
    schemaVersion: catalogProductInventoryOperation.provider.schemaVersion,
  },
  {
    ...source,
    declarationKey: productTitleCatalogDetailCall.declarationKey,
    entrypointKey: productDetailOperation.provider.entrypointKey,
    schemaVersion: productDetailOperation.provider.schemaVersion,
  },
] satisfies readonly OntosRegisteredWorkloadCallInput[];

const catalogRequirement = (
  call: typeof productTitleCatalogInventoryCall | typeof productTitleCatalogDetailCall,
  provider: (typeof OntosOperationRequirementSchema.Encoded)['provider'],
  evidence: string,
): typeof OntosOperationRequirementSchema.Encoded => ({
  callers: [{ declarationKey: call.declarationKey, kind: 'workload', legalEntityScope: 'tenant' }],
  condition: 'commerce.search.condition.product-title-rebuild-required',
  entrypointKey: PRODUCT_TITLE_REBUILD_WORKER_KEY,
  evidence: [evidence],
  key: call.operationRequirementKey,
  provider,
});

export const productTitleCatalogWorkloadRequirements = [
  catalogRequirement(
    productTitleCatalogInventoryCall,
    catalogProductInventoryOperation.provider,
    'commerce.catalog.evidence.catalog-product-inventory-current',
  ),
  catalogRequirement(
    productTitleCatalogDetailCall,
    productDetailOperation.provider,
    'commerce.catalog.evidence.product-detail-current',
  ),
];
