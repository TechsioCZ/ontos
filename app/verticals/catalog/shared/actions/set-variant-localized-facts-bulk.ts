import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { Schema } from 'effect';

import { LocalizedFactsConflict } from '../domain/localized-facts-conflict.ts';
import { LocalizedFactsNotFound } from '../domain/localized-facts-not-found.ts';
import { LocalizedFactsChangeResultSchema, SetVariantLocalizedFactsPayloadSchema } from './localized-facts.ts';

/** Several `set-variant-localized-facts` commands in one call; `bulk-owner-action.ts` states what an item is promised. */
export const SetVariantLocalizedFactsBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: SetVariantLocalizedFactsPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type SetVariantLocalizedFactsBulkPayload = typeof SetVariantLocalizedFactsBulkPayloadSchema.Type;

/** The answers `set-variant-localized-facts` gives for good; its unavailability is the item outcome `UNAVAILABLE`. */
export const SetVariantLocalizedFactsRefusalSchema = Schema.Union([LocalizedFactsConflict, LocalizedFactsNotFound]);
export const SetVariantLocalizedFactsBulkResultSchema = Schema.Struct({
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
        refusal: SetVariantLocalizedFactsRefusalSchema,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type SetVariantLocalizedFactsBulkResult = typeof SetVariantLocalizedFactsBulkResultSchema.Type;
