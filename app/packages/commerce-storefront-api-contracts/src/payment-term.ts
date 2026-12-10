/** The public shapes of a customer's payment terms: allowlisted owner facts only, never an owner schema. */
import { DateTime, Option, Schema, SchemaGetter } from 'effect';

import { StorefrontSelectorSchema } from './retail-address.ts';

/** A UTC instant exactly as Customer Context records one: `YYYY-MM-DDTHH:mm:ss.sssZ`. */
export const StorefrontPaymentTermInstantSchema = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u),
  Schema.makeFilter((value) => {
    const parsed = DateTime.make(value);
    return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value
      ? undefined
      : 'Expected a canonical UTC timestamp with milliseconds';
  }),
).pipe(
  Schema.decode({
    decode: SchemaGetter.dateTimeUtcFromInput<string>().pipe(SchemaGetter.map(DateTime.formatIso)),
    encode: SchemaGetter.dateTimeUtcFromInput<string>().pipe(SchemaGetter.map(DateTime.formatIso)),
  }),
);

/** The revision of the profile's payment terms a change states as the one the customer read. */
export const StorefrontPaymentTermsRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const period = {
  effectiveFrom: StorefrontPaymentTermInstantSchema,
  effectiveTo: Schema.optionalKey(StorefrontPaymentTermInstantSchema),
};

/**
 * One payment term the profile currently holds, as Payment Term Catalog names the meaning that was granted. `days`
 * counts calendar days from the invoice issue date and is stated for `NET_DAYS` only. A `RETIRED` term is still held
 * but the catalog has retired it.
 */
export const StorefrontPaymentTermSchema = Schema.Struct({
  ...period,
  days: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  kind: Schema.Literals(['IMMEDIATE', 'NET_DAYS']),
  name: Schema.String,
  paymentTermId: StorefrontSelectorSchema,
  state: Schema.Literals(['ACTIVE', 'RETIRED']),
});
export type StorefrontPaymentTerm = typeof StorefrontPaymentTermSchema.Type;

/** The term the customer prefers, among those it holds. A preference grants nothing. */
export const StorefrontPaymentTermPreferenceSchema = Schema.Struct({
  ...period,
  paymentTermId: StorefrontSelectorSchema,
});
export type StorefrontPaymentTermPreference = typeof StorefrontPaymentTermPreferenceSchema.Type;
