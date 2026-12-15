export const symmyCustomerExportOriginalWorkload = 'integration.symmy-customer-export';
const partyRegistryModule = 'party.registry';
const partyRegistryApp = 'party-registry';
const partyExportWorkload = 'party.registry.customer-export';
const partyExportOperation = 'party.registry.api.customer-profile-export';

/** The private Read graph. Detail and Privacy are terminal for this exact purpose. */
export const symmyCustomerExportHops = [
  {
    actor: 'commerce-customer-context',
    audience: partyRegistryApp,
    consumer: 'commerce.customer-context',
    declaration: 'party.registry.customer-profile-export.read',
    destination: partyRegistryModule,
    operation: partyExportOperation,
    requirement: 'commerce.customer-context.requirement.customer-profile-export-party',
    schemaVersion: '1',
    sourceOperation: 'commerce.customer-context.api.customer-profile-export-page',
    sourceWorkload: 'commerce.customer-context.customer-export',
    workload: partyExportWorkload,
  },
  {
    actor: partyRegistryApp,
    audience: 'commerce-customer-context',
    consumer: partyRegistryModule,
    declaration: 'commerce.customer-context.customer-profile.read',
    destination: 'commerce.customer-context',
    operation: 'commerce.customer-context.api.customer-profile-read',
    requirement: 'party.registry.requirement.customer-profile-export-profile',
    schemaVersion: '1',
    sourceOperation: partyExportOperation,
    sourceWorkload: partyExportWorkload,
    workload: 'commerce.customer-context.customer-export',
  },
  {
    actor: partyRegistryApp,
    audience: 'privacy',
    consumer: partyRegistryModule,
    declaration: 'privacy.core.source-processing-eligibility.read',
    destination: 'privacy.core',
    operation: 'privacy.core.api.source-processing-eligibility',
    requirement: 'party.registry.requirement.customer-profile-export-privacy',
    schemaVersion: '2',
    sourceOperation: partyExportOperation,
    sourceWorkload: partyExportWorkload,
    workload: 'privacy.core.source-processing-check',
  },
] as const;

const admit = 'integration.symmy-admit';
const poll = 'integration.symmy-poll';
const businessRead = { context: [admit, poll], source: [admit, poll] } as const;
const write = { context: [admit, poll], source: [admit] } as const;

/** Explicit finite policy; adding an endpoint never grants a workload implicitly. */
export const symmyRouteWorkloadPolicy = {
  adminCustomerExport: {
    context: [symmyCustomerExportOriginalWorkload],
    source: [symmyCustomerExportOriginalWorkload],
  },
  adminCustomers: businessRead,
  adminProducts: businessRead,
  adminRegions: businessRead,
  assortmentRulesFixtureBatch: write,
  customerGroupCustomersBatch: write,
  customerGroupsBatch: write,
  customersBatch: write,
  inventoryStockBatch: write,
  job: { source: [poll] },
  priceListPricesBatch: write,
  priceLists: businessRead,
  priceListsBatchUpsert: write,
  productsBatch: write,
  sellerVatDeclarationsFixtureBatch: write,
} as const;
