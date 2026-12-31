import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { Schema } from 'effect';

import { ProvisionSourceStockItemPayloadSchema } from '../domain/source-provisioning.ts';
import { SourceStockItemProvisioningRejected } from '../domain/source-stock-item-provisioning-rejected.ts';
import { ProvisionSourceStockItemResultSchema } from './provision-source-stock-item.ts';

/** Several `provision-source-stock-item` commands in one call; `bulk-owner-action.ts` states what an item is promised. */
export const ProvisionSourceStockItemsBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: ProvisionSourceStockItemPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type ProvisionSourceStockItemsBulkPayload = typeof ProvisionSourceStockItemsBulkPayloadSchema.Type;

export const ProvisionSourceStockItemsBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: ProvisionSourceStockItemResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: SourceStockItemProvisioningRejected,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type ProvisionSourceStockItemsBulkResult = typeof ProvisionSourceStockItemsBulkResultSchema.Type;
