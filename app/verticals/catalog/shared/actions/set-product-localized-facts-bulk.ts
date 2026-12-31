import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { Schema } from 'effect';

import { LocalizedFactsConflict } from '../domain/localized-facts-conflict.ts';
import { LocalizedFactsNotFound } from '../domain/localized-facts-not-found.ts';
import { LocalizedFactsChangeResultSchema, SetProductLocalizedFactsPayloadSchema } from './localized-facts.ts';

/** Several `set-product-localized-facts` commands in one call; `bulk-owner-action.ts` states what an item is promised. */
export const SetProductLocalizedFactsBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: SetProductLocalizedFactsPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type SetProductLocalizedFactsBulkPayload = typeof SetProductLocalizedFactsBulkPayloadSchema.Type;

/** The answers `set-product-localized-facts` gives for good; its unavailability is the item outcome `UNAVAILABLE`. */
export const SetProductLocalizedFactsRefusalSchema = Schema.Union([LocalizedFactsConflict, LocalizedFactsNotFound]);
export const SetProductLocalizedFactsBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: LocalizedFactsChangeResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: SetProductLocalizedFactsRefusalSchema,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type SetProductLocalizedFactsBulkResult = typeof SetProductLocalizedFactsBulkResultSchema.Type;
