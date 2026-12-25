import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/party-registry/domain/bulk-owner-action';
import { Schema } from 'effect';

import {
  CreateCounterpartyPurchasingProfilePayloadSchema,
  CreateCounterpartyPurchasingProfileRejected,
  CreateCounterpartyPurchasingProfileResultSchema,
} from './create-counterparty-purchasing-profile.ts';

/**
 * Several `create-counterparty-purchasing-profile` commands of an admitted source in one call; Party's `bulk-owner-action.ts`
 * states what an item is promised. An item without its source assertion is refused, as a source workload's single
 * command is.
 */
export const CreateCounterpartyPurchasingProfilesBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: CreateCounterpartyPurchasingProfilePayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type CreateCounterpartyPurchasingProfilesBulkPayload =
  typeof CreateCounterpartyPurchasingProfilesBulkPayloadSchema.Type;

/** A rejection that may pass, `retryable` in the single command, is the item outcome `UNAVAILABLE`. */
export const CreateCounterpartyPurchasingProfilesBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: CreateCounterpartyPurchasingProfileResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: CreateCounterpartyPurchasingProfileRejected,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type CreateCounterpartyPurchasingProfilesBulkResult =
  typeof CreateCounterpartyPurchasingProfilesBulkResultSchema.Type;
