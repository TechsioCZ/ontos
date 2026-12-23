import { Schema } from 'effect';

/** Internal text about a customer, stated by the source that created the profile and never shown to the customer. */
export const CustomerProfileNoteSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2000),
  Schema.makeFilter((value) => (value.trim() === value ? undefined : 'must be trimmed')),
);
