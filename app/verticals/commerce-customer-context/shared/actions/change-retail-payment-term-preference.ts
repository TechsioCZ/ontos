// Canonical schema-only contract extracted from the generated change-retail-payment-term-preference Action.
import { Schema } from 'effect';
import { CustomerPaymentTermsStateSchema } from '../domain/payment-term-contracts.ts';
import { PreferenceChangeRequestSchema } from '../domain/payment-terms.ts';
import type {
  ClearCustomerPaymentTermPreferenceSchema,
  SetCustomerPaymentTermPreferenceSchema,
} from '../domain/payment-terms.ts';
import { RetailCustomerProfileRefSchema } from '../resources/retail-customer-profile.ts';

/** The change as the owner applies it, every instant stated. */
export type RetailPaymentTermPreferenceChange =
  | typeof SetCustomerPaymentTermPreferenceSchema.Type
  | typeof ClearCustomerPaymentTermPreferenceSchema.Type;

/*
 * The change as a caller states it. An instant left out is the owner's commit instant, so a caller that repeats a
 * change under its Idempotency-Key states the same content however late it repeats it.
 */
export const ChangeRetailPaymentTermPreferencePayloadSchema = Schema.Struct({
  change: PreferenceChangeRequestSchema,
  expectedRevision: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  profileRef: RetailCustomerProfileRefSchema,
});
export type ChangeRetailPaymentTermPreferencePayload = typeof ChangeRetailPaymentTermPreferencePayloadSchema.Type;

export const ChangeRetailPaymentTermPreferenceResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  state: CustomerPaymentTermsStateSchema,
});
export type ChangeRetailPaymentTermPreferenceResult = typeof ChangeRetailPaymentTermPreferenceResultSchema.Type;
