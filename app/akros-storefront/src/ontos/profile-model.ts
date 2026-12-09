import { Option, Schema } from "effect";
import { flow } from "effect/Function";

const CustomerProfileSchema = Schema.Struct({
  contactEmail: Schema.String,
  displayName: Schema.String,
  phone: Schema.String,
  version: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
export type CustomerProfile = typeof CustomerProfileSchema.Type;
export const isCustomerProfile = Schema.is(CustomerProfileSchema);

const displayNameInput = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const emailInput = Schema.Trim.check(Schema.isPattern(/^(?:[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+)?$/u));
const phoneInput = Schema.Trim.check(Schema.isPattern(/^(?:\+?[()0-9 .-]{3,100})?$/u));
const decodeProfileInput = Schema.decodeUnknownOption(
  Schema.Struct({
    contactEmail: CustomerProfileSchema.fields.contactEmail
      .check(Schema.isMaxLength(320))
      .pipe(Schema.decodeTo(emailInput)),
    displayName: displayNameInput,
    phone: CustomerProfileSchema.fields.phone
      .check(Schema.isMaxLength(100))
      .pipe(Schema.decodeTo(phoneInput)),
    version: CustomerProfileSchema.fields.version,
  }),
);

/** The browser never chooses a Party, Tenant, contact-point reference or login identity. */
export const profileInput = flow(decodeProfileInput, Option.getOrNull);
