import { Schema } from 'effect';

import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import {
  PartyContactPointAlreadyExists,
  PartyContactPointInvalid,
  PartyContactPointLifecycleConflict,
  PartyContactPointPartyNotFound,
} from '../domain/contact-point-errors.ts';
import { PartyEvidenceInsufficient } from '../domain/identity-contracts.ts';
import { PartyAliasWriteRejected } from '../domain/merge-alias-resolution.ts';
import { AddContactPointPayloadSchema, AddContactPointResultSchema } from './add-contact-point.ts';

/** Several `add-contact-point` commands in one call; see `bulk-owner-action.ts`. */
export const AddContactPointsBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: AddContactPointPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type AddContactPointsBulkPayload = typeof AddContactPointsBulkPayloadSchema.Type;

/** The answers `add-contact-point` gives for good; its unavailability is the item outcome `UNAVAILABLE`. */
export const AddContactPointRefusalSchema = Schema.Union([
  PartyEvidenceInsufficient,
  PartyAliasWriteRejected,
  PartyContactPointPartyNotFound,
  PartyContactPointAlreadyExists,
  PartyContactPointInvalid,
  PartyContactPointLifecycleConflict,
]);
export const AddContactPointsBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: AddContactPointResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: AddContactPointRefusalSchema,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type AddContactPointsBulkResult = typeof AddContactPointsBulkResultSchema.Type;
