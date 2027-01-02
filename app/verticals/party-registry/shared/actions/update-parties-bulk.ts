import { Schema } from 'effect';

import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { PartyEvidenceInsufficient, PartyLifecycleConflict, PartyNotFound } from '../domain/identity-contracts.ts';
import { PartyAliasWriteRejected } from '../domain/merge-alias-resolution.ts';
import { UpdatePartyPayloadSchema, UpdatePartyResultSchema } from './update-party.ts';

/** Several `update-party` commands in one call; see `bulk-owner-action.ts`. */
export const UpdatePartiesBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: UpdatePartyPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type UpdatePartiesBulkPayload = typeof UpdatePartiesBulkPayloadSchema.Type;

/** The answers `update-party` gives for good; its unavailability is the item outcome `UNAVAILABLE`. */
export const UpdatePartyRefusalSchema = Schema.Union([
  PartyNotFound,
  PartyLifecycleConflict,
  PartyEvidenceInsufficient,
  PartyAliasWriteRejected,
]);
export const UpdatePartiesBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: UpdatePartyResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: UpdatePartyRefusalSchema,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type UpdatePartiesBulkResult = typeof UpdatePartiesBulkResultSchema.Type;
