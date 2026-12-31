import { Schema } from 'effect';

import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import {
  CounterpartyEvidenceInsufficient,
  CounterpartyNotFound,
  CounterpartyPartyArchived,
  CounterpartyPartyNotFound,
  CounterpartyRoleOverlap,
  CounterpartyScopeMismatch,
  CounterpartyTemporalConflict,
} from '../domain/counterparty-errors.ts';
import { PartyEvidenceInsufficient } from '../domain/identity-contracts.ts';
import { PartyAliasWriteRejected } from '../domain/merge-alias-resolution.ts';
import {
  CounterpartyCustomerOnboardPayloadSchema,
  CounterpartyCustomerOnboardResultSchema,
} from './counterparty-customer-onboard.ts';

/** Several `counterparty-customer-onboard` commands in one call; see `bulk-owner-action.ts`. */
export const OnboardCounterpartyCustomersBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: CounterpartyCustomerOnboardPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type OnboardCounterpartyCustomersBulkPayload = typeof OnboardCounterpartyCustomersBulkPayloadSchema.Type;

/** The answers `counterparty-customer-onboard` gives for good; its unavailability is the item outcome `UNAVAILABLE`. */
export const CounterpartyCustomerOnboardRefusalSchema = Schema.Union([
  PartyEvidenceInsufficient,
  PartyAliasWriteRejected,
  CounterpartyEvidenceInsufficient,
  CounterpartyNotFound,
  CounterpartyPartyArchived,
  CounterpartyPartyNotFound,
  CounterpartyRoleOverlap,
  CounterpartyScopeMismatch,
  CounterpartyTemporalConflict,
]);
export const OnboardCounterpartyCustomersBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: CounterpartyCustomerOnboardResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: CounterpartyCustomerOnboardRefusalSchema,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type OnboardCounterpartyCustomersBulkResult = typeof OnboardCounterpartyCustomersBulkResultSchema.Type;
