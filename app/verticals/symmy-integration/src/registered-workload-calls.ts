import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';
import { symmySourceNameOwnership } from '../shared/domain/symmy-source-name-ownership.ts';

const commerceCustomerContext = 'commerce-customer-context';
const commerceCatalogAssignSku = 'commerce.catalog.assign-sku';
const commerceCatalogCreateProduct = 'commerce.catalog.create-product';
const commerceCatalogCreateVariant = 'commerce.catalog.create-variant';
const commerceCatalogSetVariantLocalizedFacts = 'commerce.catalog.set-variant-localized-facts';
const commerceCatalogSymmyProductImport = 'commerce.catalog.symmy-product-import';
const commerceCatalogSymmyProductRead = 'commerce.catalog.symmy-product-read';
const commerceCatalogUpdateProduct = 'commerce.catalog.update-product';
const commerceCustomerContextAddSavedAddress = 'commerce.customer-context.add-saved-address';
const commerceCustomerContextApiCustomerGroupDefinitionSource =
  'commerce.customer-context.api.customer-group-definition-source';
const commerceCustomerContextApiCustomerPriceGroupAssignmentReceipt =
  'commerce.customer-context.api.customer-price-group-assignment-receipt';
const commerceCustomerContextApiCustomerProfileSource = 'commerce.customer-context.api.customer-profile-source';
const commerceCustomerContextApiSavedAddressSourceReceipt =
  'commerce.customer-context.api.saved-address-source-receipt';
const commerceCustomerContextApplyCustomerGroupMembershipSource =
  'commerce.customer-context.apply-customer-group-membership-source';
const commerceCustomerContextAssignCounterpartyPriceGroup = 'commerce.customer-context.assign-counterparty-price-group';
const commerceCustomerContextAssignCustomerPriceGroup = 'commerce.customer-context.assign-customer-price-group';
const commerceCustomerContextChangeOrganizationCustomerProfileIco =
  'commerce.customer-context.change-organization-customer-profile-ico';
const commerceCustomerContextCreateCounterpartyPurchasingProfile =
  'commerce.customer-context.create-counterparty-purchasing-profile';
const commerceCustomerContextCreateCustomerGroup = 'commerce.customer-context.create-customer-group';
const commerceCustomerContextCustomerGroupDefinitionSourceRead =
  'commerce.customer-context.customer-group-definition-source.read';
const commerceCustomerContextCustomerGroupCreate = 'commerce.customer-context.customer-group.create';
const commerceCustomerContextCustomerPriceGroupAssignmentReceiptRead =
  'commerce.customer-context.customer-price-group-assignment-receipt.read';
const commerceCustomerContextCustomerProfileSourceRead = 'commerce.customer-context.customer-profile-source.read';
const commerceCustomerContextEnsureRetailCustomerProfile = 'commerce.customer-context.ensure-retail-customer-profile';
const commerceCustomerContextRemoveSavedAddress = 'commerce.customer-context.remove-saved-address';
const commerceCustomerContextSavedAddressSourceReceiptRead =
  'commerce.customer-context.saved-address-source-receipt.read';
const commerceCustomerContextSourceRead = 'commerce.customer-context.source-read';
const commerceCustomerContextSourceWrite = 'commerce.customer-context.source-write';
const commerceCustomerContextUpdateCustomerGroup = 'commerce.customer-context.update-customer-group';
const commerceCustomerContextUpdateSavedAddress = 'commerce.customer-context.update-saved-address';
const commerceInventoryApiInventorySourceImportReceipt = 'commerce.inventory.api.inventory-source-import-receipt';
const commerceInventoryImportSourceAssertion = 'commerce.inventory.import-source-assertion';
const commerceInventoryInventorySourceImportReceiptRead = 'commerce.inventory.inventory-source-import-receipt.read';
const commerceInventorySourceProvision = 'commerce.inventory.source-provision';
const commerceInventorySourceRead = 'commerce.inventory.source-read';
const commercePricingApiPriceSourceResultLookup = 'commerce.pricing.api.price-source-result-lookup';
const commercePricingDefinePrice = 'commerce.pricing.define-price';
const commercePricingPriceSourceResultLookupRead = 'commerce.pricing.price-source-result-lookup.read';
const commercePricingRevisePrice = 'commerce.pricing.revise-price';
const commercePricingSourceRead = 'commerce.pricing.source-read';
const commercePricingSourceWrite = 'commerce.pricing.source-write';
const integrationSymmyAdmitSymmySync = 'integration.symmy.admit-symmy-sync';
const integrationSymmyExecuteSymmyJob = symmySourceNameOwnership.call.workerKey;
const partyRegistry = 'party-registry';
const partyRegistryAddContactPoint = 'party.registry.add-contact-point';
const partyRegistryApiPartySourceEffectReceipt = 'party.registry.api.party-source-effect-receipt';
const partyRegistryCounterpartyCustomerOnboard = 'party.registry.counterparty-customer-onboard';
const partyRegistryCreateParty = 'party.registry.create-party';
const partyRegistryEndContactPoint = 'party.registry.end-contact-point';
const partyRegistryPartySourceEffectReceiptRead = 'party.registry.party-source-effect-receipt.read';
const partyRegistrySourceRead = 'party.registry.source-read';
const partyRegistrySourceWrite = 'party.registry.source-write';
const partyRegistryUpdateContactPoint = 'party.registry.update-contact-point';
const partyRegistryUpdateParty = 'party.registry.update-party';
const priceGroupCatalog = 'price-group-catalog';
const pricingPriceGroupCatalogApiPriceGroupResultLookup = 'pricing.price-group-catalog.api.price-group-result-lookup';
const pricingPriceGroupCatalogCreatePriceGroup = 'pricing.price-group-catalog.create-price-group';
const pricingPriceGroupCatalogCreatePriceGroupDefinitionRevision =
  'pricing.price-group-catalog.create-price-group-definition-revision';
const pricingPriceGroupCatalogPriceGroupResultLookupRead = 'pricing.price-group-catalog.price-group-result-lookup.read';
const pricingPriceGroupCatalogSourceRead = 'pricing.price-group-catalog.source-read';
const pricingPriceGroupCatalogSourceWrite = 'pricing.price-group-catalog.source-write';

/** Catalog's GTIN confirmation Action, called and recovered under the same key. */
const CATALOG_CONFIRM_GTIN = 'commerce.catalog.confirm-gtin';

/**
 * The registered-workload calls this module's credential makes; its manifest declares them. Each entry is verbatim
 * from the fixture named on it. The Shell keeps an entry only while the installed receiver declares its workload and
 * declaration, and a tenant still needs an active registration of that workload.
 */
export const symmyIntegrationRegisteredWorkloadCalls = [
  symmySourceNameOwnership.call,
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.gtin.confirm',
    entrypointKey: CATALOG_CONFIRM_GTIN,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-gtin',
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.gtin-current.read',
    entrypointKey: 'commerce.catalog.api.gtin-current',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-gtin-read',
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.confirm-gtin-recovery.read',
    entrypointKey: 'commerce.catalog.api.confirm-gtin-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: CATALOG_CONFIRM_GTIN, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-gtin-recovery',
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.product-category-assignment.add',
    entrypointKey: 'commerce.catalog.add-product-category-assignment',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.add-product-category-assignment-recovery.read',
    entrypointKey: 'commerce.catalog.api.add-product-category-assignment-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: {
      actionKey: 'commerce.catalog.add-product-category-assignment',
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.variant-axes.govern',
    entrypointKey: 'commerce.catalog.govern-variant-axes',
    jobKey: integrationSymmyExecuteSymmyJob,
    // The Action takes an optional company since 908ea0f4df (staff with theirs selected); Symmy calls it with none.
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.govern-variant-axes-recovery.read',
    entrypointKey: 'commerce.catalog.api.govern-variant-axes-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: 'commerce.catalog.govern-variant-axes', jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.variant-combination.confirm',
    entrypointKey: 'commerce.catalog.confirm-variant-combination',
    jobKey: integrationSymmyExecuteSymmyJob,
    // The Action takes an optional company since 908ea0f4df (staff with theirs selected); Symmy calls it with none.
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.confirm-variant-combination-recovery.read',
    entrypointKey: 'commerce.catalog.api.confirm-variant-combination-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: 'commerce.catalog.confirm-variant-combination', jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.product-localized-facts.set',
    entrypointKey: 'commerce.catalog.set-product-localized-facts',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.set-product-localized-facts-recovery.read',
    entrypointKey: 'commerce.catalog.api.set-product-localized-facts-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: 'commerce.catalog.set-product-localized-facts', jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.product-unit-target-divisibility.set',
    entrypointKey: 'commerce.catalog.set-product-unit-target-divisibility',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.set-product-unit-target-divisibility-recovery.read',
    entrypointKey: 'commerce.catalog.api.set-product-unit-target-divisibility-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: {
      actionKey: 'commerce.catalog.set-product-unit-target-divisibility',
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.product-type-unnecessary.decide',
    entrypointKey: 'commerce.catalog.decide-product-type-unnecessary',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.decide-product-type-unnecessary-recovery.read',
    entrypointKey: 'commerce.catalog.api.decide-product-type-unnecessary-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: {
      actionKey: 'commerce.catalog.decide-product-type-unnecessary',
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  {
    audience: 'inventory',
    declarationKey: 'commerce.inventory.source-stock-position-resolution.read',
    entrypointKey: 'commerce.inventory.api.source-stock-position-resolution',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: 'commerce.inventory.source-read',
  },

  {
    audience: 'inventory',
    declarationKey: 'commerce.inventory.source-stock-item.provision',
    entrypointKey: 'commerce.inventory.provision-source-stock-item',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceInventorySourceProvision,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'inventory',
    declarationKey: 'commerce.inventory.source-stock-item-provisioning-receipt.read',
    entrypointKey: 'commerce.inventory.api.source-stock-item-provisioning-receipt',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: {
      actionKey: 'commerce.inventory.provision-source-stock-item',
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceInventorySourceProvision,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy; organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.party.create',
    entrypointKey: partyRegistryCreateParty,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  // The bulk form the job worker sends PartyCreate effects in. A lost reply is recovered by the same call: the resend
  // of its pinned request under its pinned key, which Core answers from the saved reply without a second write.
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.party.create-bulk',
    entrypointKey: 'party.registry.create-parties-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy; organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.party.update',
    entrypointKey: partyRegistryUpdateParty,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.retail-customer-profile.ensure',
    entrypointKey: commerceCustomerContextEnsureRetailCustomerProfile,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // The bulk form the job worker sends EnsureRetailProfile effects in. A lost reply is recovered by the same call: the resend
  // of its pinned request under its pinned key, which Core answers from the saved reply without a second write.
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.retail-customer-profile.ensure-bulk',
    entrypointKey: 'commerce.customer-context.ensure-retail-customer-profiles-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerProfileSourceRead,
    entrypointKey: commerceCustomerContextApiCustomerProfileSource,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: {
      actionKey: commerceCustomerContextEnsureRetailCustomerProfile,
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-customer-assignment-fixture.mts — INTERNAL_C14 explicit Retail assignment retains its native command and admits only current minimal recovery after write retirement
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.customer-price-group.assign',
    entrypointKey: commerceCustomerContextAssignCustomerPriceGroup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-customer-assignment-fixture.mts — INTERNAL_C14 explicit Retail assignment retains its native command and admits only current minimal recovery after write retirement
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerPriceGroupAssignmentReceiptRead,
    entrypointKey: commerceCustomerContextApiCustomerPriceGroupAssignmentReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: { actionKey: commerceCustomerContextAssignCustomerPriceGroup, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-customer-assignment-fixture.mts — INTERNAL_C14 explicit Retail assignment retains its native command and admits only current minimal recovery after write retirement; symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority; organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: priceGroupCatalog,
    declarationKey: 'pricing.price-group-catalog.price-group.create',
    entrypointKey: pricingPriceGroupCatalogCreatePriceGroup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: pricingPriceGroupCatalogSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-customer-assignment-fixture.mts — INTERNAL_C14 explicit Retail assignment retains its native command and admits only current minimal recovery after write retirement; symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority; organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    allowHistoricalDeliveryRecovery: true,
    audience: priceGroupCatalog,
    declarationKey: pricingPriceGroupCatalogPriceGroupResultLookupRead,
    entrypointKey: pricingPriceGroupCatalogApiPriceGroupResultLookup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: pricingPriceGroupCatalogCreatePriceGroup, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: pricingPriceGroupCatalogSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-customer-assignment-fixture.mts — INTERNAL_C14 explicit Retail assignment retains its native command and admits only current minimal recovery after write retirement
  {
    audience: 'privacy',
    declarationKey: 'privacy.core.source-processing-eligibility.read',
    entrypointKey: 'privacy.core.api.source-processing-eligibility',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'privacy.core.source-processing-check',
  },
  // origin/main 5608aae1d: symmy-c14-membership-rules.mts — INTERNAL_C14 selected Group Membership route assigns the actual Retail profile and recovers its original native receipt; symmy-c14-sync-authority.mts — INTERNAL_C14 actual synchronous Group and Stock routes persist native effects and recover exact receipts without jobs
  {
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerGroupCreate,
    entrypointKey: commerceCustomerContextCreateCustomerGroup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-membership-rules.mts — INTERNAL_C14 selected Group Membership route assigns the actual Retail profile and recovers its original native receipt
  {
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerGroupDefinitionSourceRead,
    entrypointKey: commerceCustomerContextApiCustomerGroupDefinitionSource,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-membership-rules.mts — INTERNAL_C14 selected Group Membership route assigns the actual Retail profile and recovers its original native receipt; organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.customer-group-membership-source.apply',
    entrypointKey: commerceCustomerContextApplyCustomerGroupMembershipSource,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-membership-rules.mts — INTERNAL_C14 selected Group Membership route assigns the actual Retail profile and recovers its original native receipt; organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.customer-group-membership-source-receipt.read',
    entrypointKey: 'commerce.customer-context.api.customer-group-membership-source-receipt',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: {
      actionKey: commerceCustomerContextApplyCustomerGroupMembershipSource,
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-saved-address-rules.mts — INTERNAL_C14 native SavedAddress Add, Update, Remove and read-only recovery obey current Privacy
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.saved-address.add',
    entrypointKey: commerceCustomerContextAddSavedAddress,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-saved-address-rules.mts — INTERNAL_C14 native SavedAddress Add, Update, Remove and read-only recovery obey current Privacy
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.saved-address.update',
    entrypointKey: commerceCustomerContextUpdateSavedAddress,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-saved-address-rules.mts — INTERNAL_C14 native SavedAddress Add, Update, Remove and read-only recovery obey current Privacy
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.saved-address.remove',
    entrypointKey: commerceCustomerContextRemoveSavedAddress,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-saved-address-rules.mts — INTERNAL_C14 native SavedAddress Add, Update, Remove and read-only recovery obey current Privacy
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextSavedAddressSourceReceiptRead,
    entrypointKey: commerceCustomerContextApiSavedAddressSourceReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: { actionKey: commerceCustomerContextAddSavedAddress, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-saved-address-rules.mts — INTERNAL_C14 native SavedAddress Add, Update, Remove and read-only recovery obey current Privacy
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextSavedAddressSourceReceiptRead,
    entrypointKey: commerceCustomerContextApiSavedAddressSourceReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: { actionKey: commerceCustomerContextUpdateSavedAddress, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-saved-address-rules.mts — INTERNAL_C14 native SavedAddress Add, Update, Remove and read-only recovery obey current Privacy
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextSavedAddressSourceReceiptRead,
    entrypointKey: commerceCustomerContextApiSavedAddressSourceReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: { actionKey: commerceCustomerContextRemoveSavedAddress, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 62c31ce2a: symmy-c14-saved-address-owner-conformance.test.mts — INTERNAL_C14 public customers save Commerce-only addresses on an existing and on a created profile, never without their customer
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.contact-point.add',
    entrypointKey: partyRegistryAddContactPoint,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  // origin/main 62c31ce2a: symmy-c14-saved-address-owner-conformance.test.mts — INTERNAL_C14 public customers save Commerce-only addresses on an existing and on a created profile, never without their customer
  {
    allowHistoricalDeliveryRecovery: true,
    audience: partyRegistry,
    declarationKey: partyRegistryPartySourceEffectReceiptRead,
    entrypointKey: partyRegistryApiPartySourceEffectReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    recoveryOf: { actionKey: partyRegistryAddContactPoint, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceRead,
  },
  // Native proof: symmy-c14-contact-lifecycle-conformance.test.mts.
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.contact-point.update',
    entrypointKey: partyRegistryUpdateContactPoint,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: partyRegistry,
    declarationKey: partyRegistryPartySourceEffectReceiptRead,
    entrypointKey: partyRegistryApiPartySourceEffectReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    recoveryOf: { actionKey: partyRegistryUpdateContactPoint, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceRead,
  },
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.contact-point.end',
    entrypointKey: partyRegistryEndContactPoint,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  {
    allowHistoricalDeliveryRecovery: true,
    audience: partyRegistry,
    declarationKey: partyRegistryPartySourceEffectReceiptRead,
    entrypointKey: partyRegistryApiPartySourceEffectReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    recoveryOf: { actionKey: partyRegistryEndContactPoint, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-sync-authority.mts — INTERNAL_C14 actual synchronous Group and Stock routes persist native effects and recover exact receipts without jobs
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.customer-group.update',
    entrypointKey: commerceCustomerContextUpdateCustomerGroup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-sync-authority.mts — INTERNAL_C14 actual synchronous Group and Stock routes persist native effects and recover exact receipts without jobs
  {
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerGroupDefinitionSourceRead,
    entrypointKey: commerceCustomerContextApiCustomerGroupDefinitionSource,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-sync-authority.mts — INTERNAL_C14 actual synchronous Group and Stock routes persist native effects and recover exact receipts without jobs
  {
    audience: 'inventory',
    declarationKey: 'commerce.inventory.source-assertion.import',
    entrypointKey: commerceInventoryImportSourceAssertion,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: 'commerce.inventory.source-write',
  },
  // origin/main 5608aae1d: symmy-c14-sync-authority.mts — INTERNAL_C14 actual synchronous Group and Stock routes persist native effects and recover exact receipts without jobs
  {
    audience: 'inventory',
    declarationKey: commerceInventoryInventorySourceImportReceiptRead,
    entrypointKey: commerceInventoryApiInventorySourceImportReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: commerceInventorySourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-sync-authority.mts — INTERNAL_C14 actual synchronous Group and Stock routes persist native effects and recover exact receipts without jobs
  {
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerGroupDefinitionSourceRead,
    entrypointKey: commerceCustomerContextApiCustomerGroupDefinitionSource,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: { actionKey: commerceCustomerContextCreateCustomerGroup, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-sync-authority.mts — INTERNAL_C14 actual synchronous Group and Stock routes persist native effects and recover exact receipts without jobs
  {
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerGroupDefinitionSourceRead,
    entrypointKey: commerceCustomerContextApiCustomerGroupDefinitionSource,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: { actionKey: commerceCustomerContextUpdateCustomerGroup, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-sync-authority.mts — INTERNAL_C14 actual synchronous Group and Stock routes persist native effects and recover exact receipts without jobs
  {
    audience: 'inventory',
    declarationKey: commerceInventoryInventorySourceImportReceiptRead,
    entrypointKey: commerceInventoryApiInventorySourceImportReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: commerceInventoryImportSourceAssertion, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    sourceActionKey: integrationSymmyAdmitSymmySync,
    workloadKey: commerceInventorySourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect; symmy-privacy-dispatch-fixture.mts — INTERNAL actual Privacy dispatch enforces Tenant retention authority, rechecks concurrent holds and reports native execution receipts
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.product.create',
    entrypointKey: commerceCatalogCreateProduct,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '2',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.variant.create',
    entrypointKey: commerceCatalogCreateVariant,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '2',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.product.update',
    entrypointKey: commerceCatalogUpdateProduct,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.variant-localized-facts.set',
    entrypointKey: commerceCatalogSetVariantLocalizedFacts,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-localized-facts',
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.sku.assign',
    entrypointKey: commerceCatalogAssignSku,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-sku',
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.catalog-source-products.read',
    entrypointKey: 'commerce.catalog.api.catalog-source-products',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  // origin/main 2a7ebb965: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.catalog-source-product-page.read',
    entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.create-product-recovery.read',
    entrypointKey: 'commerce.catalog.api.create-product-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: commerceCatalogCreateProduct, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.create-variant-recovery.read',
    entrypointKey: 'commerce.catalog.api.create-variant-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: commerceCatalogCreateVariant, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.set-variant-localized-facts-recovery.read',
    entrypointKey: 'commerce.catalog.api.set-variant-localized-facts-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: commerceCatalogSetVariantLocalizedFacts, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-localized-facts-recovery',
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.assign-sku-recovery.read',
    entrypointKey: 'commerce.catalog.api.assign-sku-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: commerceCatalogAssignSku, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-sku-recovery',
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect; symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    audience: 'pricing',
    declarationKey: 'commerce.pricing.price.define',
    entrypointKey: commercePricingDefinePrice,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commercePricingSourceWrite,
  },
  // The bulk form of the call above. The job worker recovers a pinned one by the same call: the resend of its request
  // under its key, which Core answers from the saved reply without a second write.
  {
    audience: 'pricing',
    declarationKey: 'commerce.pricing.price.define-bulk',
    entrypointKey: 'commerce.pricing.define-prices-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commercePricingSourceWrite,
  },
  // The bulk forms of the product steps. The job worker recovers a pinned call by the same call: the resend of its
  // request under its key, which Core answers from the saved reply without a second write. New calls group only ready effects of the same operation.
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.product.create-bulk',
    entrypointKey: 'commerce.catalog.create-products-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.source-product.prepare-bulk',
    entrypointKey: 'commerce.catalog.prepare-source-products-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  // A Product completed at once has this form only, so the worker also starts it, for a job stored with one.
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.source-product.complete-bulk',
    entrypointKey: 'commerce.catalog.complete-source-products-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.product-localized-facts.set-bulk',
    entrypointKey: 'commerce.catalog.set-product-localized-facts-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductImport,
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.variant-localized-facts.set-bulk',
    entrypointKey: 'commerce.catalog.set-variant-localized-facts-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-localized-facts',
  },
  {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.sku.assign-bulk',
    entrypointKey: 'commerce.catalog.assign-skus-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.catalog.symmy-variant-sku',
  },
  {
    audience: 'inventory',
    declarationKey: 'commerce.inventory.source-stock-item.provision-bulk',
    entrypointKey: 'commerce.inventory.provision-source-stock-items-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceInventorySourceProvision,
  },
  // origin/main 5608aae1d: symmy-c14-product-owner-conformance.test.mts — INTERNAL_C14 actual Shell and durable worker create one Catalog Product with two Variants and recover the original committed effect; symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'pricing',
    declarationKey: commercePricingPriceSourceResultLookupRead,
    entrypointKey: commercePricingApiPriceSourceResultLookup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: { actionKey: commercePricingDefinePrice, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commercePricingSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    audience: priceGroupCatalog,
    declarationKey: pricingPriceGroupCatalogPriceGroupResultLookupRead,
    entrypointKey: pricingPriceGroupCatalogApiPriceGroupResultLookup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: {
      actionKey: pricingPriceGroupCatalogCreatePriceGroupDefinitionRevision,
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: pricingPriceGroupCatalogSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    audience: 'pricing',
    declarationKey: commercePricingPriceSourceResultLookupRead,
    entrypointKey: commercePricingApiPriceSourceResultLookup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: { actionKey: commercePricingRevisePrice, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commercePricingSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    audience: priceGroupCatalog,
    declarationKey: 'pricing.price-group-catalog.price-group-source-associations.read',
    entrypointKey: 'pricing.price-group-catalog.api.price-group-source-associations',
    jobKey: integrationSymmyExecuteSymmyJob,
    // The Read takes an optional company (staff list the groups with theirs selected); Symmy calls it with none.
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: pricingPriceGroupCatalogSourceRead,
  },
  // origin/main 682da68ad: symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    audience: 'pricing',
    declarationKey: 'commerce.pricing.price.read-definition',
    entrypointKey: 'commerce.pricing.api.price-definition',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commercePricingSourceRead,
  },
  // origin/main b0bc9604c: symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    audience: priceGroupCatalog,
    declarationKey: 'pricing.price-group-catalog.price-group-catalog-head.read',
    entrypointKey: 'pricing.price-group-catalog.api.price-group-catalog-head',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: pricingPriceGroupCatalogSourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    audience: priceGroupCatalog,
    declarationKey: 'pricing.price-group-catalog.price-group-definition-revision.create',
    entrypointKey: pricingPriceGroupCatalogCreatePriceGroupDefinitionRevision,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: pricingPriceGroupCatalogSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-pricing-routes-runtime.mts — INTERNAL_C14 Price List routes preserve real source Group identity, paging and current read authority
  {
    audience: 'pricing',
    declarationKey: 'commerce.pricing.price.revise',
    entrypointKey: commercePricingRevisePrice,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commercePricingSourceWrite,
  },
  // origin/main 5608aae1d: symmy-c14-policy-fixture.mts — requires Current owner facts and exact SQL enrollment before an internal Assortment import can persist
  {
    audience: 'assortment',
    declarationKey: 'commerce.assortment.symmy-fixture-rule.import',
    entrypointKey: 'commerce.assortment.import-symmy-rule',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.assortment.symmy-fixture-rule-import',
  },
  {
    audience: 'tax',
    declarationKey: 'commerce.tax.buyer-vat-status.import',
    entrypointKey: 'commerce.tax.import-buyer-vat-status',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.tax.symmy-buyer-vat-status',
  },
  // origin/main 5118b15eb: symmy-c14-policy-fixture.mts — recovers one dated seller VAT declaration through Shell and C14 after response loss and authority revocation
  {
    audience: 'tax',
    declarationKey: 'commerce.tax.seller-vat-regime-declaration.import',
    entrypointKey: 'commerce.tax.import-seller-vat-regime-declarations',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: 'commerce.tax.symmy-seller-vat-fixture-import',
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerProfileSourceRead,
    entrypointKey: commerceCustomerContextApiCustomerProfileSource,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.organization-customer-profile-ico.change',
    entrypointKey: commerceCustomerContextChangeOrganizationCustomerProfileIco,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.counterparty.onboard',
    entrypointKey: partyRegistryCounterpartyCustomerOnboard,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  // The bulk form the job worker sends PartyUpdate effects in. A lost reply is recovered by the same call: the resend
  // of its pinned request under its pinned key, which Core answers from the saved reply without a second write.
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.party.update-bulk',
    entrypointKey: 'party.registry.update-parties-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  // The bulk form the job worker sends AddPartyContactPoint effects in. A lost reply is recovered by the same call: the resend
  // of its pinned request under its pinned key, which Core answers from the saved reply without a second write.
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.contact-point.add-bulk',
    entrypointKey: 'party.registry.add-contact-points-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  // The bulk form the job worker sends OnboardCounterpartyCustomer effects in. A lost reply is recovered by the same call: the resend
  // of its pinned request under its pinned key, which Core answers from the saved reply without a second write.
  {
    audience: partyRegistry,
    declarationKey: 'party.registry.counterparty.onboard-bulk',
    entrypointKey: 'party.registry.onboard-counterparty-customers-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceWrite,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.counterparty-purchasing-profile.create',
    entrypointKey: commerceCustomerContextCreateCounterpartyPurchasingProfile,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // The bulk form the job worker sends CreateCounterpartyProfile effects in. A lost reply is recovered by the same call: the resend
  // of its pinned request under its pinned key, which Core answers from the saved reply without a second write.
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.counterparty-purchasing-profile.create-bulk',
    entrypointKey: 'commerce.customer-context.create-counterparty-purchasing-profiles-bulk',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerGroupCreate,
    entrypointKey: commerceCustomerContextCreateCustomerGroup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.counterparty-price-group.assign',
    entrypointKey: commerceCustomerContextAssignCounterpartyPriceGroup,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceWrite,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerPriceGroupAssignmentReceiptRead,
    entrypointKey: commerceCustomerContextApiCustomerPriceGroupAssignmentReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: {
      actionKey: commerceCustomerContextAssignCounterpartyPriceGroup,
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // symmy lost-response recovery: services/symmy-catalog-pricing-inventory-adapters.ts CatalogUpdateProduct recoveryEntrypointKey
  {
    allowHistoricalDeliveryRecovery: true,
    audience: 'catalog',
    declarationKey: 'commerce.catalog.update-product-recovery.read',
    entrypointKey: 'commerce.catalog.api.update-product-recovery',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    recoveryOf: { actionKey: commerceCatalogUpdateProduct, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCatalogSymmyProductRead,
  },
  // symmy lost-response recovery: services/symmy-party-commerce-adapters.ts PartyCreate -> recoverParty
  {
    allowHistoricalDeliveryRecovery: true,
    audience: partyRegistry,
    declarationKey: partyRegistryPartySourceEffectReceiptRead,
    entrypointKey: partyRegistryApiPartySourceEffectReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    recoveryOf: { actionKey: partyRegistryCreateParty, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceRead,
  },
  // symmy lost-response recovery: services/symmy-party-commerce-adapters.ts PartyUpdate -> recoverParty
  {
    allowHistoricalDeliveryRecovery: true,
    audience: partyRegistry,
    declarationKey: partyRegistryPartySourceEffectReceiptRead,
    entrypointKey: partyRegistryApiPartySourceEffectReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    recoveryOf: { actionKey: partyRegistryUpdateParty, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceRead,
  },
  // symmy lost-response recovery: services/symmy-party-commerce-adapters.ts OnboardCounterpartyCustomer -> recoverParty
  {
    allowHistoricalDeliveryRecovery: true,
    audience: partyRegistry,
    declarationKey: partyRegistryPartySourceEffectReceiptRead,
    entrypointKey: partyRegistryApiPartySourceEffectReceipt,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    recoveryOf: { actionKey: partyRegistryCounterpartyCustomerOnboard, jobKey: integrationSymmyExecuteSymmyJob },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: partyRegistrySourceRead,
  },
  // symmy lost-response recovery: services/symmy-party-commerce-adapters.ts CreateCounterpartyProfile -> recoverProfile
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: commerceCustomerContextCustomerProfileSourceRead,
    entrypointKey: commerceCustomerContextApiCustomerProfileSource,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: {
      actionKey: commerceCustomerContextCreateCounterpartyPurchasingProfile,
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
  // symmy lost-response recovery: services/symmy-party-commerce-adapters.ts OrganizationCustomerProfileIco -> recoverOrganizationIco
  {
    allowHistoricalDeliveryRecovery: true,
    audience: commerceCustomerContext,
    declarationKey: 'commerce.customer-context.organization-customer-profile-ico.read',
    entrypointKey: 'commerce.customer-context.api.organization-customer-profile-ico',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    recoveryOf: {
      actionKey: commerceCustomerContextChangeOrganizationCustomerProfileIco,
      jobKey: integrationSymmyExecuteSymmyJob,
    },
    schemaVersion: '1',
    workerKey: integrationSymmyExecuteSymmyJob,
    workloadKey: commerceCustomerContextSourceRead,
  },
] as const satisfies readonly OntosRegisteredWorkloadCallInput[];
