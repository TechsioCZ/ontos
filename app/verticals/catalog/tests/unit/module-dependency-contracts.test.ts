import { ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY, extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';
import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { removeProductManufacturerAction } from '../../src/actions/remove-product-manufacturer.action.ts';
import { setVariantLocalizedFactsAction } from '../../src/actions/set-variant-localized-facts.action.ts';
import { assortmentProductClassificationBatchV1Read } from '../../src/api/assortment-product-classification-batch-v1.read.ts';
import { assortmentProductClassificationV1Read } from '../../src/api/assortment-product-classification-v1.read.ts';
import { assortmentProductCurrentRead } from '../../src/api/assortment-product-current.read.ts';
import { createProductRecoveryRead } from '../../src/api/create-product-recovery.read.ts';
import { createVariantRecoveryRead } from '../../src/api/create-variant-recovery.read.ts';
import { setVariantLocalizedFactsRecoveryRead } from '../../src/api/set-variant-localized-facts-recovery.read.ts';
import { updateProductRecoveryRead } from '../../src/api/update-product-recovery.read.ts';
import { correctProductRecoveryRead } from '../../src/api/correct-product-recovery.read.ts';
import { addProductCategoryAssignmentRecoveryRead } from '../../src/api/add-product-category-assignment-recovery.read.ts';
import { addProductCategoryAssignmentAction } from '../../src/actions/add-product-category-assignment.action.ts';
import { confirmGtinAction } from '../../src/actions/confirm-gtin.action.ts';
import { confirmGtinRecoveryRead } from '../../src/api/confirm-gtin-recovery.read.ts';
import { gtinCurrentRead } from '../../src/api/gtin-current.read.ts';

/**
 * The workload carrier the manifest publishes for an operation that admits workloads: its access declaration and
 * the workloads it admits, directly or as subject workloads.
 */
const expectedWorkloadCarrier = (descriptor: {
  readonly accessActor?: { readonly subjectWorkloads?: readonly string[] | undefined } | undefined;
  readonly accessDeclaration?: { readonly key: string } | undefined;
  readonly accessWorkload?: { readonly workloads: readonly string[] } | undefined;
}) => {
  const workloads = [
    ...(descriptor.accessWorkload?.workloads ?? []),
    ...(descriptor.accessActor?.subjectWorkloads ?? []),
  ];
  return descriptor.accessDeclaration === undefined || workloads.length === 0
    ? {}
    : { workloadCarrier: { declarationKey: descriptor.accessDeclaration.key, workloads: [...new Set(workloads)] } };
};

describe('Catalog owner-authored dependency contracts', () => {
  it('publishes the native owner operations required by Product integration and Assortment', () => {
    const safe = extractVerticalRuntimeSafeDescriptors(catalogRegistration);
    for (const [apiKey, operationKey, registration] of [
      ['confirm-gtin-action', 'confirmGtinAction.execute', confirmGtinAction],
      ['confirm-gtin-recovery', 'confirmGtinRecovery.execute', confirmGtinRecoveryRead],
      ['gtin-current', 'gtinCurrent.execute', gtinCurrentRead],
      [
        'add-product-category-assignment-action',
        'addProductCategoryAssignmentAction.execute',
        addProductCategoryAssignmentAction,
      ],
      [
        'add-product-category-assignment-recovery',
        'addProductCategoryAssignmentRecovery.execute',
        addProductCategoryAssignmentRecoveryRead,
      ],
      ['create-product-recovery', 'createProductRecovery.execute', createProductRecoveryRead],
      ['create-variant-recovery', 'createVariantRecovery.execute', createVariantRecoveryRead],
      ['update-product-recovery', 'updateProductRecovery.execute', updateProductRecoveryRead],
      ['correct-product-recovery', 'correctProductRecovery.execute', correctProductRecoveryRead],
      ['set-variant-localized-facts-action', 'setVariantLocalizedFactsAction.execute', setVariantLocalizedFactsAction],
      [
        'set-variant-localized-facts-recovery',
        'setVariantLocalizedFactsRecovery.execute',
        setVariantLocalizedFactsRecoveryRead,
      ],
      [
        'assortment-product-classification-v1',
        'assortmentProductClassificationV1.execute',
        assortmentProductClassificationV1Read,
      ],
      [
        'assortment-product-classification-batch-v1',
        'assortmentProductClassificationBatchV1.execute',
        assortmentProductClassificationBatchV1Read,
      ],
      ['assortment-product-current', 'assortmentProductCurrent.execute', assortmentProductCurrentRead],
    ] as const) {
      expect(safe.operationContracts).toContainEqual({
        apiKey: `commerce.catalog.${apiKey}`,
        entrypoint: registration.descriptor.entrypoint,
        operationKey,
        schemaVersion: registration.descriptor.schemaVersion,
        ...expectedWorkloadCarrier(registration.descriptor),
      });
    }
  });
  it('keeps Party validation conditional without making Party an installation dependency', () => {
    expect(catalogManifest.requirements?.intrinsic).toEqual([]);
    expect(catalogManifest.requirements?.coreCapabilities).toContainEqual(ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY);
    const operations = catalogManifest.requirements?.operations ?? [];
    expect(operations).toHaveLength(7);
    expect(operations).toContainEqual({
      callers: [
        {
          declarationKey: 'commerce.cart.open-selection-population-v2.read',
          kind: 'registered',
          legalEntityScope: 'tenant',
          pinPrincipal: false,
        },
      ],
      condition: 'commerce.catalog.condition.govern-variant-axes-open-selection-population',
      entrypointKey: 'commerce.catalog.govern-variant-axes',
      evidence: ['commerce.catalog.evidence.open-selection-population-complete'],
      key: 'commerce.catalog.requirement.govern-variant-axes-open-selection-population',
      provider: {
        entrypointKey: 'commerce.cart.api.open-selection-population-v2',
        moduleId: 'commerce.cart',
        schemaVersion: '1',
      },
    });
    expect(catalogManifest.registeredWorkloadCalls).toContainEqual({
      audience: 'commerce-cart',
      declarationKey: 'commerce.cart.open-selection-population-v2.read',
      entrypointKey: 'commerce.cart.api.open-selection-population-v2',
      jobKey: 'integration.symmy.execute-symmy-job',
      legalEntityScope: 'forbidden',
      schemaVersion: '1',
      sourceWorkloadKey: 'commerce.catalog.symmy-product-import',
      workloadKey: 'commerce.cart.open-selection-population-read',
    });
    // Core's own Legal Entity detail is satisfied by Core itself, never by the composition: the one Core
    // requirement is the call the current-relation read makes for a managed Legal Entity target.
    const coreRequirements = operations.filter(({ provider }) => provider.moduleId === 'core.identity');
    expect(coreRequirements).toEqual([
      {
        condition: 'commerce.catalog.condition.retained-manufacturer-target-legal-entity',
        entrypointKey: 'commerce.catalog.api.manufacturer-relation-current',
        evidence: [
          'commerce.catalog.evidence.manufacturer-target.legal-entity-current',
          'commerce.catalog.evidence.manufacturer-target.exact-revision',
        ],
        key: 'commerce.catalog.requirement.manufacturer-current-legal-entity',
        provider: {
          entrypointKey: 'core.identity.api.legal-entity-detail',
          moduleId: 'core.identity',
          schemaVersion: '1',
        },
      },
    ]);
    // Core Media's Current V1 is the other Core requirement: served by the Shell host for the relayed requester, so it
    // declares the requester (person) as its only caller and Catalog needs no provider credential or Core table. The
    // requester is relayed as the `subject`, with the company they selected, so Core narrows Current to that company.
    expect(operations.filter(({ provider }) => provider.moduleId === 'core.media')).toEqual([
      {
        callers: [{ kind: 'person', legalEntityScope: 'subject' }],
        condition: 'commerce.catalog.condition.core-media-current',
        entrypointKey: 'commerce.catalog.api.catalog-document-current',
        evidence: ['commerce.catalog.evidence.core-media.asset-current'],
        key: 'commerce.catalog.requirement.core-media-current',
        provider: { entrypointKey: 'core.media.api.asset-current', moduleId: 'core.media', schemaVersion: '1' },
      },
      // Which assigned media is published (D27): in-process, so no caller is declared.
      {
        condition: 'commerce.catalog.condition.core-media-public-use',
        entrypointKey: 'commerce.catalog.api.catalog-publication-source',
        evidence: ['commerce.catalog.evidence.core-media.asset-public-use'],
        key: 'commerce.catalog.requirement.core-media-public-use',
        provider: { entrypointKey: 'core.media.api.asset-public-use', moduleId: 'core.media', schemaVersion: '1' },
      },
    ]);
    const requirements = operations.filter(({ provider }) => provider.moduleId === 'party.registry');
    expect(requirements).toHaveLength(3);
    expect(
      requirements.every(
        ({ condition, provider }) =>
          provider.moduleId === 'party.registry' && condition.endsWith('manufacturer-target-party'),
      ),
    ).toBe(true);
    expect(
      operations.some(
        ({ entrypointKey }) => entrypointKey === removeProductManufacturerAction.descriptor.entrypoint.entrypointKey,
      ),
    ).toBe(false);
    expect(requirements.some(({ condition }) => condition.includes('legal-entity'))).toBe(false);
  });

  it('validates all actual consumer registrations and publishes only safe own provider claims', () => {
    const safe = extractVerticalRuntimeSafeDescriptors(catalogRegistration);
    expect(safe.requirements).toEqual(catalogManifest.requirements);
    expect(safe.operationContracts.map(({ apiKey }) => apiKey).toSorted()).toEqual(
      [
        'listing-groups',
        'listing-group-state',
        'manage-listing-group-action',
        'manage-listing-group-recovery',
        'product-import-state',
        'product-units-by-code',
        'variant-codes',
        'catalog-category-source',
        'catalog-document-disclosure',
        'catalog-media-current',
        'assign-catalog-media-action',
        'reorder-catalog-media-action',
        'remove-catalog-media-action',
        'create-product-category-action',
        'rename-product-category-action',
        'move-product-category-action',
        'variant-gtin-assignments',
        'set-product-supplementary-facts-action',
        'set-product-supplementary-facts-recovery',
        'correct-gtin-action',
        'correct-gtin-recovery',
        'create-product-unit-action',
        'create-product-unit-recovery',
        'retire-gtin-action',
        'retire-gtin-recovery',
        'confirm-gtin-action',
        'confirm-gtin-recovery',
        'gtin-current',
        'add-product-category-assignment-action',
        'govern-variant-axes-action',
        'retire-product-action',
        'retire-product-recovery',
        'retire-variant-action',
        'retire-variant-recovery',
        'reactivate-product-action',
        'reactivate-product-recovery',
        'reactivate-variant-action',
        'reactivate-variant-recovery',
        'reactivate-product-category-action',
        'reactivate-product-category-recovery',
        'remove-variant-localized-facts-action',
        'remove-variant-localized-facts-recovery',
        'set-product-category-assignments-action',
        'set-product-category-assignments-recovery',
        'confirm-variant-combination-action',
        'set-product-localized-facts-action',
        'set-product-unit-target-divisibility-action',
        'set-package-option-tax-category-action',
        'set-package-option-name-action',
        'decide-product-type-unnecessary-action',
        'selection-evidence',
        'selection-stock-meaning',
        'quantity-preparation',
        'historical-selection-equivalence',
        'quantity-basis-compatibility',
        'pricing-purpose-equivalence',
        'product-variant-snapshot',
        'assortment-product-classification-v1',
        'bind-initial-variant-source-action',
        'correct-product-action',
        'update-product-action',
        'set-variant-localized-facts-action',
        'create-variant-action',
        'create-product-action',
        'correct-product-recovery',
        'update-product-recovery',
        'set-variant-localized-facts-recovery',
        'create-variant-recovery',
        'create-product-recovery',
        'bind-initial-variant-source-recovery',
        'add-product-category-assignment-recovery',
        'remove-product-category-assignment-recovery',
        'create-product-category-recovery',
        'rename-product-category-recovery',
        'move-product-category-recovery',
        'govern-variant-axes-recovery',
        'confirm-variant-combination-recovery',
        'set-product-localized-facts-recovery',
        'set-product-unit-target-divisibility-recovery',
        'set-package-option-tax-category-recovery',
        'set-package-option-name-recovery',
        'decide-product-type-unnecessary-recovery',
        'catalog-source-product-page',
        'catalog-source-products',
        'catalog-tax-category',
        'assortment-product-classification-batch-v1',
        'customer-product-detail',
        'customer-product-page',
        'assortment-product-current',
        'assortment-selection-assessment-v1',
        'assortment-set-composition-v1',
        'catalog-product-inventory',
        'catalog-publication-source',
        'catalog-search-currentness',
        'catalog-retail-search-pricing',
        'catalog-search-pricing',
        'catalog-search-selections',
        'catalog-search-source',
        'counterparty-classification-fence',
        'discovery-classifications',
        'govern-discovery-authority-recovery',
        'guest-product-classification',
        'product-detail',
        'list-product-categories',
        'list-products',
        'attribute-definition-detail',
        'controlled-attribute-value-detail',
        'product-type-detail',
        'product-unit-detail',
        'variant-detail',
        'package-definition-detail',
        // Demo divergence: the demo's SKU assignment, product pages and media content (demo/sales-crm only).
        'assign-sku-action',
        'assign-sku-recovery',
        'assign-skus-bulk-action',
        'create-products-bulk-action',
        'complete-source-products-bulk-action',
        'prepare-source-products-bulk-action',
        'set-product-localized-facts-bulk-action',
        'set-variant-localized-facts-bulk-action',
        'catalog-media-content',
        'product-page',
      ]
        .map((apiKey) => `commerce.catalog.${apiKey}`)
        .toSorted(),
    );
    for (const contract of safe.operationContracts) {
      expect(contract.entrypoint.moduleKey).toBe('commerce.catalog');
      expect(['1', '2']).toContain(contract.schemaVersion);
      const base = ['apiKey', 'entrypoint', 'operationKey', 'schemaVersion'];
      const keys = Object.keys(contract);
      expect(keys).toHaveLength('workloadCarrier' in contract ? 5 : 4);
      expect(keys).toEqual(expect.arrayContaining('workloadCarrier' in contract ? [...base, 'workloadCarrier'] : base));
    }
  });
});
