import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import { CatalogQuantityHandoffSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { moduleOperation } from '@app/core-runtime/sdk';
import { Schema } from 'effect';

/** Catalog's Quantity Preparation, as the Cart asks for it: the CART_VALIDATION purpose, nothing else. */
export const catalogQuantityPreparationOperation = moduleOperation({
  kind: 'read',
  path: '/reads/quantity-preparation',
  provider: {
    entrypointKey: 'commerce.catalog.api.quantity-preparation',
    moduleId: 'commerce.catalog',
    schemaVersion: '1',
  },
  request: Schema.Struct({
    amount: Schema.String.check(Schema.isMaxLength(1000)),
    purpose: Schema.Literal('CART_VALIDATION'),
    selection: CatalogSelectionSchema,
  }),
  response: CatalogQuantityHandoffSchema,
});
