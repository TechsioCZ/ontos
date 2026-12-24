import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/party-registry/domain/bulk-owner-action';
import { Schema } from 'effect';

import {
  EnsureRetailCustomerProfilePayloadSchema,
  EnsureRetailCustomerProfileRejected,
  EnsureRetailCustomerProfileResultSchema,
} from './ensure-retail-customer-profile.ts';

/**
 * Several `ensure-retail-customer-profile` commands of an admitted source in one call; Party's `bulk-owner-action.ts`
 * states what an item is promised. An item without its source assertion is refused, as a source workload's single
 * command is.
 */
export const EnsureRetailCustomerProfilesBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: EnsureRetailCustomerProfilePayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type EnsureRetailCustomerProfilesBulkPayload = typeof EnsureRetailCustomerProfilesBulkPayloadSchema.Type;

/** A rejection that may pass, `retryable` in the single command, is the item outcome `UNAVAILABLE`. */
export const EnsureRetailCustomerProfilesBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: EnsureRetailCustomerProfileResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: EnsureRetailCustomerProfileRejected,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type EnsureRetailCustomerProfilesBulkResult = typeof EnsureRetailCustomerProfilesBulkResultSchema.Type;
