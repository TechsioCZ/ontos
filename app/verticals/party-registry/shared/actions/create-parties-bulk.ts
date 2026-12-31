import { Schema } from 'effect';

import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { PartyEvidenceInsufficient } from '../domain/identity-contracts.ts';
import { ClaimOwnedByDifferentParty, DuplicateCandidateConflict } from '../domain/matching-contracts.ts';
import { CreatePartyPayloadSchema, CreatePartyResultSchema } from './create-party.ts';

/** Several `create-party` commands in one call; see `bulk-owner-action.ts` for what an item is promised. */
export const CreatePartiesBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: CreatePartyPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export const CreatePartiesBulkPayloadJsonSchema = Schema.toEncoded(CreatePartiesBulkPayloadSchema);
export type CreatePartiesBulkPayload = typeof CreatePartiesBulkPayloadSchema.Type;

/** The answers `create-party` gives for good; its unavailability is the item outcome `UNAVAILABLE`. */
export const CreatePartyRefusalSchema = Schema.Union([
  ClaimOwnedByDifferentParty,
  DuplicateCandidateConflict,
  PartyEvidenceInsufficient,
]);
export const CreatePartiesBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: CreatePartyResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: CreatePartyRefusalSchema,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type CreatePartiesBulkResult = typeof CreatePartiesBulkResultSchema.Type;
