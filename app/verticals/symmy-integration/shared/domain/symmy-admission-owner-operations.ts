const demoMerchandise = 'demo.merchandise';
const priceGroupAssociationRead = {
  access: 'read',
  entrypointKey: 'pricing.price-group-catalog.api.price-group-source-associations',
  moduleId: 'pricing.price-group-catalog',
  requiresCompany: false,
  schemaVersion: '1',
} as const;

/**
 * Finite owner calls admitted by a current Symmy admission route. This declaration is shared by gateway scope
 * projection and append-only feature validation: an audit record alone never authorizes a retained operation.
 * Exact enrollment, installed access/version and the owner's published workload carrier remain mandatory.
 */
export const symmyAdmissionOwnerOperations = [
  { ...priceGroupAssociationRead, routeKey: 'customersBatch' },
  { ...priceGroupAssociationRead, routeKey: 'priceListPricesBatch' },
  { ...priceGroupAssociationRead, routeKey: 'productsBatch' },
  {
    access: 'read',
    entrypointKey: 'commerce.customer-context.api.customer-group-definition-source',
    moduleId: 'commerce.customer-context',
    requiresCompany: true,
    routeKey: 'customerGroupsBatch',
    schemaVersion: '1',
  },
  {
    access: 'read',
    entrypointKey: 'commerce.customer-context.api.customer-profile-source',
    moduleId: 'commerce.customer-context',
    requiresCompany: true,
    routeKey: 'customerGroupCustomersBatch',
    schemaVersion: '1',
  },
  {
    access: 'read',
    entrypointKey: 'commerce.inventory.api.source-stock-position-resolution',
    moduleId: 'commerce.inventory',
    requiresCompany: false,
    routeKey: 'inventoryStockBatch',
    schemaVersion: '1',
  },
  {
    access: 'write',
    entrypointKey: 'demo.merchandise.import-source-catalog',
    moduleId: demoMerchandise,
    requiresCompany: true,
    routeKey: 'productsBatch',
    schemaVersion: '1',
  },
  {
    access: 'write',
    entrypointKey: 'demo.merchandise.record-order-erp-import',
    moduleId: demoMerchandise,
    requiresCompany: true,
    routeKey: 'productsBatch',
    schemaVersion: '1',
  },
  {
    access: 'read',
    entrypointKey: 'demo.merchandise.api.demo-catalog-revision',
    moduleId: demoMerchandise,
    requiresCompany: true,
    routeKey: 'productsBatch',
    schemaVersion: '1',
  },
] as const;
