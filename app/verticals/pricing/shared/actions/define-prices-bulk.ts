import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { Schema } from 'effect';

import { DefinePricePayloadSchema, DefinePriceResultSchema } from './define-price.ts';
import { DefinePriceRejected } from './define-price-rejected.ts';

/**
 * Several `define-price` commands of one source in one call; see `bulk-owner-action.ts` for what an item is promised.
 * They state their amounts in one currency, because the call is authorized by its highest amount.
 */
export const DefinePricesBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: DefinePricePayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
    Schema.makeFilter((items) =>
      new Set(items.map(({ payload }) => payload.monetaryAmount.currencyCode)).size === 1
        ? undefined
        : 'The Prices of one call must share one currency',
    ),
  ),
});
export type DefinePricesBulkPayload = typeof DefinePricesBulkPayloadSchema.Type;

/** The assessment `define-price` answers is an item's result, a held or invalid one too; only its scope is refused. */
export const DefinePricesBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: DefinePriceResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: DefinePriceRejected,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type DefinePricesBulkResult = typeof DefinePricesBulkResultSchema.Type;
