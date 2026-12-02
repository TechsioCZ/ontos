/**
 * What happened to a change the customer sent and got no usable answer for (#1423). The storefront states the same
 * change again with the Idempotency-Key it sent it under. The owner finds it only for the same Tenant, company,
 * customer, subject and content; anything else answers like not found. Nothing is sent to an Action.
 */
import { Schema } from 'effect';

import { StorefrontSelectorSchema } from './retail-address.ts';
import {
  StorefrontRetailAddressBookAddRequestSchema,
  StorefrontRetailAddressBookClearDefaultBillingRequestSchema,
  StorefrontRetailAddressBookRemoveRequestSchema,
  StorefrontRetailAddressBookSetDefaultBillingRequestSchema,
  StorefrontRetailAddressBookUpdateRequestSchema,
} from './retail-address-book.ts';
import { StorefrontIdempotencyKeySchema } from './request-headers.ts';

const addressId = StorefrontSelectorSchema;

/** The saved address changes, each with the body its route took and, where the path named one, the address. */
export const storefrontAddressChanges = [
  Schema.Struct({ operation: Schema.Literal('add'), request: StorefrontRetailAddressBookAddRequestSchema }),
  Schema.Struct({
    addressId,
    operation: Schema.Literal('update'),
    request: StorefrontRetailAddressBookUpdateRequestSchema,
  }),
  Schema.Struct({
    addressId,
    operation: Schema.Literal('remove'),
    request: StorefrontRetailAddressBookRemoveRequestSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal('set-default-billing'),
    request: StorefrontRetailAddressBookSetDefaultBillingRequestSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal('set-default-delivery'),
    request: StorefrontRetailAddressBookSetDefaultBillingRequestSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal('clear-default-billing'),
    request: StorefrontRetailAddressBookClearDefaultBillingRequestSchema,
  }),
  Schema.Struct({
    operation: Schema.Literal('clear-default-delivery'),
    request: StorefrontRetailAddressBookClearDefaultBillingRequestSchema,
  }),
] as const;

/** The key the change was sent under, and the change itself. */
export const storefrontChangeResolutionRequest = <Change extends Schema.Top>(change: Change) =>
  Schema.Struct({ change, idempotencyKey: StorefrontIdempotencyKeySchema });

const invocationId = Schema.String.pipe(Schema.brand('ActionInvocationId'), Schema.decodeTo(Schema.String));

/**
 * `COMMITTED`: it happened; read the Current state and send nothing again. `OPEN`: no commit is recorded yet, and only now
 * may the same request be sent again, with the same key and the same content. `REJECTED`: it was refused and changed nothing.
 */
export const StorefrontChangeResolutionResponseSchema = Schema.Struct({
  invocationId: Schema.optionalKey(invocationId),
  retryCommand: Schema.Boolean,
  state: Schema.Literals(['COMMITTED', 'OPEN', 'REJECTED']),
});
export type StorefrontChangeResolutionResponse = typeof StorefrontChangeResolutionResponseSchema.Type;
