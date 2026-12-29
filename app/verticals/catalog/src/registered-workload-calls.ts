import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';

const integrationSymmyExecuteSymmyJob = 'integration.symmy.execute-symmy-job';
const commerceCatalogSymmyProductImport = 'commerce.catalog.symmy-product-import';
export const commerceCartOpenSelectionPopulationRead = 'commerce.cart.open-selection-population-read';
export const catalogOpenSelectionPopulationDeclarationKey = 'commerce.cart.open-selection-population-v2.read';
export const catalogOpenSelectionPopulationRequirementKey =
  'commerce.catalog.requirement.govern-variant-axes-open-selection-population';

/**
 * The registered-workload calls Catalog's own credential makes. A Catalog Action invoked under the Symmy product
 * import workload delegates its open-selection assessment to Cart through the Cart-owned receiving workload, with the
 * exact conditional requirement the Catalog manifest declares.
 */
export const catalogRegisteredWorkloadCalls = [
  {
    audience: 'commerce-cart',
    declarationKey: catalogOpenSelectionPopulationDeclarationKey,
    entrypointKey: 'commerce.cart.api.open-selection-population-v2',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCatalogSymmyProductImport,
    workloadKey: commerceCartOpenSelectionPopulationRead,
  },
] as const satisfies readonly OntosRegisteredWorkloadCallInput[];
