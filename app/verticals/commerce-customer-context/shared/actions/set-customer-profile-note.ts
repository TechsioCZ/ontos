// Canonical schema-only contract for the set-customer-profile-note Action.
import { Schema } from 'effect';
import { CustomerProfileNoteSchema } from '../domain/customer-profile-note.ts';
import { CustomerProfileSourceAssertionSchema } from '../domain/customer-profile-source.ts';
import { CommerceCustomerProfileRefSchema } from '../domain/profile-decisions.ts';

export const SetCustomerProfileNotePayloadSchema = Schema.Struct({
  /** Absent states that the source record has no note. */
  note: Schema.optionalKey(CustomerProfileNoteSchema),
  profileRef: CommerceCustomerProfileRefSchema,
  source: CustomerProfileSourceAssertionSchema,
});
export type SetCustomerProfileNotePayload = typeof SetCustomerProfileNotePayloadSchema.Type;

export const SetCustomerProfileNoteResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  profileRef: CommerceCustomerProfileRefSchema,
});
export type SetCustomerProfileNoteResult = typeof SetCustomerProfileNoteResultSchema.Type;

export class CustomerProfileNoteRejected extends Schema.TaggedError<CustomerProfileNoteRejected>()(
  'CustomerProfileNoteRejected',
  {
    code: Schema.Literals([
      'customer_profile_note_source_authority_denied',
      'customer_profile_note_source_privacy_denied',
      'customer_profile_note_profile_ineligible',
      'customer_profile_note_unavailable',
    ]),
    reason: Schema.String,
  },
) {}
