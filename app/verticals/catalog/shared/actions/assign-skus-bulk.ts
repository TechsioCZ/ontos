import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { Schema } from 'effect';

import { SkuActionConflict } from '../domain/sku-action-conflict.ts';
import { SkuActionInvalid } from '../domain/sku-action-invalid.ts';
import { SkuActionNotFound } from '../domain/sku-action-not-found.ts';
import { SkuActionStale } from '../domain/sku-action-stale.ts';
import { AssignSkuPayloadSchema, AssignSkuResultSchema } from './assign-sku.ts';

/** Several `assign-sku` commands in one call; `bulk-owner-action.ts` states what an item is promised. */
export const AssignSkusBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: AssignSkuPayloadSchema })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type AssignSkusBulkPayload = typeof AssignSkusBulkPayloadSchema.Type;

/** The answers `assign-sku` gives for good; its unavailability is the item outcome `UNAVAILABLE`. */
export const AssignSkuRefusalSchema = Schema.Union([
  SkuActionConflict,
  SkuActionInvalid,
  SkuActionNotFound,
  SkuActionStale,
]);
export const AssignSkusBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: AssignSkuResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: AssignSkuRefusalSchema,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type AssignSkusBulkResult = typeof AssignSkusBulkResultSchema.Type;
