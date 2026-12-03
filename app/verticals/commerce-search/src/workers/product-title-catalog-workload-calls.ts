import { catalogProductInventoryOperation } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { productDetailOperation } from '@app/catalog-selection-contracts/product-detail';
import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';

import { PRODUCT_TITLE_REBUILD_WORKER_KEY } from '../projection/product-title-registration.ts';
import {
  productTitleCatalogDetailDeclaration,
  productTitleCatalogInventoryDeclaration,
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
    declarationKey: productTitleCatalogInventoryDeclaration,
    entrypointKey: catalogProductInventoryOperation.provider.entrypointKey,
    schemaVersion: catalogProductInventoryOperation.provider.schemaVersion,
  },
  {
    ...source,
    declarationKey: productTitleCatalogDetailDeclaration,
    entrypointKey: productDetailOperation.provider.entrypointKey,
    schemaVersion: productDetailOperation.provider.schemaVersion,
  },
] satisfies readonly OntosRegisteredWorkloadCallInput[];
