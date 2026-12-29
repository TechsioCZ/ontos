import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import { CatalogQuantityHandoffSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { moduleOperation } from '@app/core-runtime/sdk';
import { Schema } from 'effect';

const question = Schema.Struct({
  amount: Schema.String.check(Schema.isMaxLength(1000)),
  purpose: Schema.Literal('CART_VALIDATION'),
  selection: CatalogSelectionSchema,
});

/** Catalog's Quantity Preparation, as the Cart asks for it: the CART_VALIDATION purpose, nothing else. */
export const catalogQuantityPreparationOperation = moduleOperation({
  kind: 'read',
  path: '/reads/quantity-preparation',
  provider: {
    entrypointKey: 'commerce.catalog.api.quantity-preparation',
    moduleId: 'commerce.catalog',
    schemaVersion: '2',
  },
  request: Schema.Struct({
    items: Schema.Array(question).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
  }),
  response: Schema.Struct({
    items: Schema.Array(CatalogQuantityHandoffSchema).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
  }),
});
