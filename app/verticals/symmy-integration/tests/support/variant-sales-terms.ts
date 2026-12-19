// PUBLISHED TEST-ONLY seam (`@app/symmy-integration/testing/variant-sales-terms`): a suite outside this vertical
// reads the per-Catalog-Variant sales terms a products job admission keeps.
import { Schema } from 'effect';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { priceContextOf, priceOperation } from '../../src/persistence/symmy-price-list-plan.ts';

export { symmyProductVariantSalesTerms } from '../../src/persistence/symmy-product-plan.ts';

const legalEntityId = '22222222-2222-4222-8222-222222222222';
const route = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  items: [
    {
      effects: [{ effectKey: 'authority-0', operation: priceOperation }],
      itemKey: 'enrolled-price',
      source: {
        entityKind: 'PRICE',
        issuerId: 'akros-abra',
        sourceNamespace: 'akros-abra',
        sourceRecordId: 'enrolled-price',
      },
    },
  ],
  priceSource: {
    defaults: {
      commercialScope: { channelId: 'B2B', marketId: 'cz-market' },
      unitBasis: {
        quantity: '1',
        unitRef: {
          moduleId: 'commerce.catalog',
          resourceId: '33333333-3333-4333-8333-000000000003',
          resourceType: 'commerce.catalog.product-unit',
          tenantId: '11111111-1111-4111-8111-111111111111',
        },
      },
    },
    mapping: { mappingContractRef: 'SYMMY_PRICE_MAPPING', mappingContractVersion: 'mapping-v1' },
    sourceAuthority: { sourceAuthorityRef: 'SYMMY_PRICE_AUTHORITY', sourceAuthorityVersion: '1' },
  },
  pricingSourceSystem: { ownerModuleId: 'external.symmy', sourceSystemRef: 'SYMMY_PRICES' },
  sourceMappingVersion: 'mapping-v1',
  sourceRouteId: '66666666-6666-4666-8666-666666666666',
});

/** The price context of a route that prices with a default scope and unit basis, as the AKROS route does. */
export const symmyTestPriceContext = priceContextOf(route, legalEntityId);
