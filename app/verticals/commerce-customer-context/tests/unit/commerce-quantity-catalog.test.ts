import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { Effect, Schema } from 'effect';
import { ExactPositiveCommerceQuantitySchema } from '../../shared/domain/customer-commerce-policy.ts';
import { expect, it } from 'effect-rstest';

import { quantityCatalogLineFromHandoff } from '../../src/integrations/commerce-quantity-catalog.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const selection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef: ref('commerce.catalog.product', '22222222-2222-4222-8222-222222222222'),
  variantRef: ref('commerce.catalog.variant', '33333333-3333-4333-8333-333333333333'),
});
const line = {
  lineId: 'line-1',
  requestedQuantity: Schema.decodeUnknownSync(ExactPositiveCommerceQuantitySchema)('2'),
  selection,
};

/** The code a refused or unusable Catalog answer is stated as; a Catalog that answers is never turned into a quantity. */
const codeOf = (status: 'INVALID' | 'STALE' | 'UNVERIFIABLE') =>
  quantityCatalogLineFromHandoff(line, { reason: 'The Catalog says no', status }).pipe(
    Effect.flip,
    Effect.map(({ code }) => code),
  );

it.effect('states every Catalog failure as typed unavailability of that kind, never as a quantity', () =>
  Effect.gen(function* failures() {
    expect(yield* codeOf('INVALID')).toBe('catalog_selection_invalid');
    expect(yield* codeOf('STALE')).toBe('catalog_selection_stale');
    expect(yield* codeOf('UNVERIFIABLE')).toBe('catalog_selection_unverifiable');
  }),
);
