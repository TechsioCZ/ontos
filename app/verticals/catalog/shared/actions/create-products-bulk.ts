import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { Schema } from 'effect';

import { CatalogPersistenceConflict } from '../domain/catalog-persistence-conflict.ts';
import { ProductCorrectionRequired, ProductPersistenceConflict } from '../domain/product-errors.ts';
import { CreateProductPayloadSchema, CreateProductResultSchema } from './create-product.ts';

/** Several `create-product` commands in one call; `bulk-owner-action.ts` states what an item is promised. */
export const CreateProductsBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: CreateProductPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type CreateProductsBulkPayload = typeof CreateProductsBulkPayloadSchema.Type;

/** The answers `create-product` gives for good; its unavailability is the item outcome `UNAVAILABLE`. */
export const CreateProductRefusalSchema = Schema.Union([
  CatalogPersistenceConflict,
  ProductCorrectionRequired,
  ProductPersistenceConflict,
]);
export const CreateProductsBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: CreateProductResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: CreateProductRefusalSchema,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type CreateProductsBulkResult = typeof CreateProductsBulkResultSchema.Type;
