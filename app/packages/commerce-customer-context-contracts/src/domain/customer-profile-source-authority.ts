import { Schema } from 'effect';

export const CustomerProfileSourceKeySchema = Schema.toEncoded(
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(300),
    Schema.makeFilter((value) =>
      value.trim() === value ? undefined : 'must preserve one canonical nonblank source key',
    ),
  ).pipe(Schema.brand('CustomerProfileSourceKey')),
);
export const CustomerProfileSourceAuthoritySchema = Schema.Struct({
  issuer: CustomerProfileSourceKeySchema,
  mappingRevision: CustomerProfileSourceKeySchema,
  namespace: CustomerProfileSourceKeySchema,
  recordType: CustomerProfileSourceKeySchema,
  route: Schema.Struct({ id: CustomerProfileSourceKeySchema, revision: CustomerProfileSourceKeySchema }),
});
export const CustomerProfileSourceAssertionSchema = Schema.Struct({
  ...CustomerProfileSourceAuthoritySchema.fields,
  effectId: CustomerProfileSourceKeySchema,
  occurrenceId: CustomerProfileSourceKeySchema,
  order: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(2_147_483_647)),
  recordId: CustomerProfileSourceKeySchema,
  revision: CustomerProfileSourceKeySchema,
});
export type CustomerProfileSourceAssertion = typeof CustomerProfileSourceAssertionSchema.Type;
