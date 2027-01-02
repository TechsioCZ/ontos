import { symmyProductCompletionOperation } from './symmy-source-product-completion.ts';

const catalog = 'commerce.catalog';
const party = 'party.registry';
/** The one Action that carries every readiness step but the name. */
const readiness = {
  actionKey: 'commerce.catalog.prepare-source-products-bulk',
  declarationKey: 'commerce.catalog.source-product.prepare-bulk',
} as const;

/**
 * The owner operations of an import that have a bulk form, each with the bulk Action that carries
 * several effects in one call. A plan, an effect and a route configuration name the single operation only; which Action carries
 * it is this one table's knowledge.
 */
export const symmyBulkOwnerOperations = [
  {
    actionKey: 'party.registry.create-parties-bulk',
    declarationKey: 'party.registry.party.create-bulk',
    intentTag: 'PartyCreate',
    moduleId: party,
    singleActionKey: 'party.registry.create-party',
  },
  {
    actionKey: 'party.registry.update-parties-bulk',
    declarationKey: 'party.registry.party.update-bulk',
    intentTag: 'PartyUpdate',
    moduleId: party,
    singleActionKey: 'party.registry.update-party',
  },
  {
    actionKey: 'party.registry.add-contact-points-bulk',
    declarationKey: 'party.registry.contact-point.add-bulk',
    intentTag: 'AddPartyContactPoint',
    moduleId: party,
    singleActionKey: 'party.registry.add-contact-point',
  },
  {
    actionKey: 'party.registry.onboard-counterparty-customers-bulk',
    declarationKey: 'party.registry.counterparty.onboard-bulk',
    intentTag: 'OnboardCounterpartyCustomer',
    moduleId: party,
    singleActionKey: 'party.registry.counterparty-customer-onboard',
  },
  {
    actionKey: 'commerce.customer-context.ensure-retail-customer-profiles-bulk',
    declarationKey: 'commerce.customer-context.retail-customer-profile.ensure-bulk',
    intentTag: 'EnsureRetailProfile',
    moduleId: 'commerce.customer-context',
    singleActionKey: 'commerce.customer-context.ensure-retail-customer-profile',
  },
  {
    actionKey: 'commerce.customer-context.create-counterparty-purchasing-profiles-bulk',
    declarationKey: 'commerce.customer-context.counterparty-purchasing-profile.create-bulk',
    intentTag: 'CreateCounterpartyProfile',
    moduleId: 'commerce.customer-context',
    singleActionKey: 'commerce.customer-context.create-counterparty-purchasing-profile',
  },
  {
    actionKey: 'commerce.pricing.define-prices-bulk',
    declarationKey: 'commerce.pricing.price.define-bulk',
    intentTag: 'PriceDefine',
    moduleId: 'commerce.pricing',
    singleActionKey: 'commerce.pricing.define-price',
  },
  {
    actionKey: 'commerce.catalog.create-products-bulk',
    declarationKey: 'commerce.catalog.product.create-bulk',
    intentTag: 'CatalogCreateProduct',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.create-product',
  },
  {
    actionKey: 'commerce.catalog.assign-skus-bulk',
    declarationKey: 'commerce.catalog.sku.assign-bulk',
    intentTag: 'CatalogAssignVariantSku',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.assign-sku',
  },
  // The readiness NAME step is this same command, under the same operation.
  {
    actionKey: 'commerce.catalog.set-product-localized-facts-bulk',
    declarationKey: 'commerce.catalog.product-localized-facts.set-bulk',
    intentTag: 'CatalogSetProductLocalizedFacts',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.set-product-localized-facts',
  },
  {
    actionKey: 'commerce.catalog.set-variant-localized-facts-bulk',
    declarationKey: 'commerce.catalog.variant-localized-facts.set-bulk',
    intentTag: 'CatalogSetVariantLocalizedFacts',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.set-variant-localized-facts',
  },
  // Every other readiness step goes in one Action, though a call carries the steps of one operation only.
  {
    ...readiness,
    intentTag: 'CatalogReadinessAxes',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.govern-variant-axes',
  },
  {
    ...readiness,
    intentTag: 'CatalogReadinessConfirm',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.confirm-variant-combination',
  },
  {
    ...readiness,
    intentTag: 'CatalogUpdateProduct',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.update-product',
  },
  {
    ...readiness,
    intentTag: 'CatalogReadinessUnit',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.set-product-unit-target-divisibility',
  },
  {
    ...readiness,
    intentTag: 'CatalogReadinessUntyped',
    moduleId: catalog,
    singleActionKey: 'commerce.catalog.decide-product-type-unnecessary',
  },
  // It has no single form: its one Action is the operation itself, also for a single Product.
  {
    actionKey: symmyProductCompletionOperation.entrypointKey,
    declarationKey: 'commerce.catalog.source-product.complete-bulk',
    intentTag: 'CatalogReadinessComplete',
    moduleId: catalog,
    singleActionKey: symmyProductCompletionOperation.entrypointKey,
  },
  {
    actionKey: 'commerce.inventory.provision-source-stock-items-bulk',
    declarationKey: 'commerce.inventory.source-stock-item.provision-bulk',
    intentTag: 'InventoryProvision',
    moduleId: 'commerce.inventory',
    singleActionKey: 'commerce.inventory.provision-source-stock-item',
  },
] as const;
export type SymmyBulkOwnerOperation = (typeof symmyBulkOwnerOperations)[number];

/** The bulk form of an owner operation, when it has one. */
export const symmyBulkOwnerOperationOf = (singleActionKey: string): SymmyBulkOwnerOperation | undefined =>
  symmyBulkOwnerOperations.find((operation) => operation.singleActionKey === singleActionKey);
