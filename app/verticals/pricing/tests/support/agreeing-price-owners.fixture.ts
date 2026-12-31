import { CatalogSelectionOwnerAssessmentResultSchema } from '@app/catalog/domain/catalog-selection-owner-contract';
import type { PriceIdentityKey } from '@app/pricing-contracts/domain/price-definition';
import { DateTime, Effect, Schema } from 'effect';

import type { DefinePriceActionServices } from '../../src/actions/define-price.action.ts';

/** Catalog and Market Catalog as they answer, before the transaction, that they know what `key` names. */
export const agreeingPriceOwners = (
  key: PriceIdentityKey,
  observedAt: string,
): Pick<DefinePriceActionServices, 'assessCatalogSelection' | 'assessCommercialContext'> => {
  const { productRef, variantRef } = key.catalogSelection;
  const { tenantId } = productRef;
  const catalogAssessment = Schema.decodeUnknownSync(CatalogSelectionOwnerAssessmentResultSchema)({
    assessedAt: observedAt,
    basis: [
      { role: 'PRODUCT', source: { resourceRef: productRef, revision: 1 } },
      { role: 'VARIANT', source: { resourceRef: variantRef, revision: 1 } },
      {
        role: 'PRODUCT_TYPE',
        source: {
          resourceRef: {
            moduleId: 'commerce.catalog',
            resourceId: 'f3000000-0000-4000-8000-000000000018',
            resourceType: 'commerce.catalog.product-type',
            tenantId,
          },
          revision: 1,
        },
      },
    ],
    membership: {
      attestationId: 'catalog-membership-v1',
      observedAt,
      productRef,
      source: 'CATALOG_OWNER_CURRENT_READ',
      variant: { resourceRef: variantRef, revision: 1 },
    },
    purpose: 'PRICE_SOURCE_ASSERTION',
    selection: key.catalogSelection,
    status: 'VALID',
  });
  return {
    assessCatalogSelection: () => Effect.succeed(catalogAssessment),
    assessCommercialContext: () =>
      Effect.succeed({
        commercialScope: key.commercialScope,
        completenessEvidence: {
          observedAt: DateTime.makeUnsafe(observedAt),
          ownerRevision: 'commerce.market-catalog.current:v1:generation:7',
          scope: { kind: 'EXACT_PREDICATE', predicateRef: 'tenant-seller-current-markets' },
        },
        marketDefinitionRevisionRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: 'market-revision-7',
          resourceType: 'commerce.market-catalog.market-definition-revision',
          tenantId,
        },
        observedAt: DateTime.makeUnsafe(observedAt),
        status: 'VALID',
      }),
  };
};
