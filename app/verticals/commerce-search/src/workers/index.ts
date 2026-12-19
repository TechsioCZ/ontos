import type { AnyOutboxWorkerRegistration } from '@app/core-runtime';

// <generated-outbox-worker-imports>
import { observeAssortmentBindingCreatedWorker } from './observe-assortment-binding-created.worker.ts';
import { observeAssortmentBindingEndedWorker } from './observe-assortment-binding-ended.worker.ts';
import { observeAssortmentBindingReplacedWorker } from './observe-assortment-binding-replaced.worker.ts';
import { observeAssortmentBoundaryCreatedWorker } from './observe-assortment-boundary-created.worker.ts';
import { observeAssortmentBoundaryEndedWorker } from './observe-assortment-boundary-ended.worker.ts';
import { observeAssortmentBoundaryReplacedWorker } from './observe-assortment-boundary-replaced.worker.ts';
import { observeAssortmentRuleCreatedWorker } from './observe-assortment-rule-created.worker.ts';
import { observeAssortmentRuleRetiredWorker } from './observe-assortment-rule-retired.worker.ts';
import { observeAssortmentRuleRevisionCreatedWorker } from './observe-assortment-rule-revision-created.worker.ts';
import { observeCatalogBrandDescriptiveChangedWorker } from './observe-catalog-brand-descriptive-changed.worker.ts';
import { observeCatalogPackageDefinitionRevisedWorker } from './observe-catalog-package-definition-revised.worker.ts';
import { observeCatalogProductCategoryChangedWorker } from './observe-catalog-product-category-changed.worker.ts';
import { observeCatalogProductConfigurationPublishedWorker } from './observe-catalog-product-configuration-published.worker.ts';
import { observeCatalogProductDescriptionChangedWorker } from './observe-catalog-product-description-changed.worker.ts';
import { observeCatalogProductLifecycleChangedWorker } from './observe-catalog-product-lifecycle-changed.worker.ts';
import { observeCatalogProductRelationshipChangedWorker } from './observe-catalog-product-relationship-changed.worker.ts';
import { observeCatalogProductUnitRevisedWorker } from './observe-catalog-product-unit-revised.worker.ts';
import { observeCatalogSelectionSourceChangedWorker } from './observe-catalog-selection-source-changed.worker.ts';
import { observeCatalogSetCompositionRevisedWorker } from './observe-catalog-set-composition-revised.worker.ts';
import { observeCatalogVariantAxesChangedWorker } from './observe-catalog-variant-axes-changed.worker.ts';
import { observeContentPublicationChangedWorker } from './observe-content-publication-changed.worker.ts';
import { observeContentSelectionChangedWorker } from './observe-content-selection-changed.worker.ts';
import { observeCustomerContextB2bDiscoveryEnrolmentChangedWorker } from './observe-customer-context-b2b-discovery-enrolment-changed.worker.ts';
import { observeCustomerContextMarketBootstrapPolicyChangedWorker } from './observe-customer-context-market-bootstrap-policy-changed.worker.ts';
import { observeMarketCatalogMarketActivatedWorker } from './observe-market-catalog-market-activated.worker.ts';
import { observeMarketCatalogMarketCreatedWorker } from './observe-market-catalog-market-created.worker.ts';
import { observeMarketCatalogMarketDefinitionRevisedWorker } from './observe-market-catalog-market-definition-revised.worker.ts';
import { observeMarketCatalogMarketRetiredWorker } from './observe-market-catalog-market-retired.worker.ts';
import { observeMarketCatalogMarketSuspendedWorker } from './observe-market-catalog-market-suspended.worker.ts';
import { observeMarketCatalogStorefrontAssociatedWorker } from './observe-market-catalog-storefront-associated.worker.ts';
import { observeMarketCatalogStorefrontAssociationRemovedWorker } from './observe-market-catalog-storefront-association-removed.worker.ts';
import { observeMarketCatalogStorefrontAssociationRevisedWorker } from './observe-market-catalog-storefront-association-revised.worker.ts';
import { observeStorefrontRegistryStorefrontApplicationChangedWorker } from './observe-storefront-registry-storefront-application-changed.worker.ts';
import { runSearchProjectionWorkWorker } from './run-search-projection-work.worker.ts';
// </generated-outbox-worker-imports>

export const outboxWorkers = Object.freeze([
  // <generated-outbox-worker-registrations>
  observeAssortmentBindingCreatedWorker,
  observeAssortmentBindingEndedWorker,
  observeAssortmentBindingReplacedWorker,
  observeAssortmentBoundaryCreatedWorker,
  observeAssortmentBoundaryEndedWorker,
  observeAssortmentBoundaryReplacedWorker,
  observeAssortmentRuleCreatedWorker,
  observeAssortmentRuleRetiredWorker,
  observeAssortmentRuleRevisionCreatedWorker,
  observeCatalogBrandDescriptiveChangedWorker,
  observeCatalogPackageDefinitionRevisedWorker,
  observeCatalogProductCategoryChangedWorker,
  observeCatalogProductConfigurationPublishedWorker,
  observeCatalogProductDescriptionChangedWorker,
  observeCatalogProductLifecycleChangedWorker,
  observeCatalogProductRelationshipChangedWorker,
  observeCatalogProductUnitRevisedWorker,
  observeCatalogSelectionSourceChangedWorker,
  observeCatalogSetCompositionRevisedWorker,
  observeCatalogVariantAxesChangedWorker,
  observeContentPublicationChangedWorker,
  observeContentSelectionChangedWorker,
  observeCustomerContextB2bDiscoveryEnrolmentChangedWorker,
  observeCustomerContextMarketBootstrapPolicyChangedWorker,
  observeMarketCatalogMarketActivatedWorker,
  observeMarketCatalogMarketCreatedWorker,
  observeMarketCatalogMarketDefinitionRevisedWorker,
  observeMarketCatalogMarketRetiredWorker,
  observeMarketCatalogMarketSuspendedWorker,
  observeMarketCatalogStorefrontAssociatedWorker,
  observeMarketCatalogStorefrontAssociationRemovedWorker,
  observeMarketCatalogStorefrontAssociationRevisedWorker,
  observeStorefrontRegistryStorefrontApplicationChangedWorker,
  runSearchProjectionWorkWorker,
  // </generated-outbox-worker-registrations>
]) satisfies readonly AnyOutboxWorkerRegistration[];
