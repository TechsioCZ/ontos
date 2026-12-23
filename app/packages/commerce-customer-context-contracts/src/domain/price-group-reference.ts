import { DateTime, Option, Schema, SchemaGetter } from 'effect';

const BoundedIdentifierSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('PriceGroupReferenceIdentifier'),
  Schema.decodeTo(Schema.String),
);
const TenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('PriceGroupReferenceTenantId'),
  Schema.decodeTo(Schema.String),
);

export const PriceGroupRevisionSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));

const isCanonicalPriceGroupInstant = (value: string): boolean => {
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value;
};
const PriceGroupInstantSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isCanonicalPriceGroupInstant(value)
      ? undefined
      : 'timestamp must be one canonical UTC instant with millisecond precision',
  ),
).pipe(
  Schema.decodeTo(
    Schema.toType(Schema.DateTimeUtc),
    (function priceGroupInstantSchemaGetter() {
      return {
        decode: SchemaGetter.transform(DateTime.makeUnsafe),
        encode: SchemaGetter.transform(DateTime.formatIso),
      };
    })(),
  ),
);

/** Browser-safe representation of one trusted UTC instant. */
export const PriceGroupInstantJsonSchema = Schema.toEncoded(PriceGroupInstantSchema);
export type PriceGroupInstant = typeof PriceGroupInstantJsonSchema.Type;

/**
 * The reference deliberately does not fix Pricing's future module/resource identifiers. Pricing owns
 * that contract. The injected catalog port must recognize the reference as Pricing-owned before it
 * can be persisted or returned as ASSIGNED.
 */
export const PriceGroupRefSchema = Schema.Struct({
  moduleId: BoundedIdentifierSchema,
  resourceId: BoundedIdentifierSchema,
  resourceType: BoundedIdentifierSchema,
  tenantId: TenantIdSchema,
});
export type PriceGroupRef = typeof PriceGroupRefSchema.Type;
