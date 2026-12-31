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
    moduleId: 'party.registry',
    singleActionKey: 'party.registry.create-party',
  },
  {
    actionKey: 'party.registry.onboard-counterparty-customers-bulk',
    declarationKey: 'party.registry.counterparty.onboard-bulk',
    intentTag: 'OnboardCounterpartyCustomer',
    moduleId: 'party.registry',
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
] as const;
export type SymmyBulkOwnerOperation = (typeof symmyBulkOwnerOperations)[number];

/** The bulk form of an owner operation, when it has one. */
export const symmyBulkOwnerOperationOf = (singleActionKey: string): SymmyBulkOwnerOperation | undefined =>
  symmyBulkOwnerOperations.find((operation) => operation.singleActionKey === singleActionKey);
