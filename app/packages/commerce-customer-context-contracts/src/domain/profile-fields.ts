import { DateTime, Option, Schema, SchemaGetter } from 'effect';

export const ProfileBoundedKeySchema = Schema.toEncoded(
  Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('ProfileBoundedKey')),
);
const TenantIdSchema = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')));

const ProfileInstantDecodedSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    const parsed = DateTime.make(value);
    return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value
      ? undefined
      : 'must be a valid canonical UTC instant with millisecond precision';
  }),
).pipe(
  Schema.decodeTo(Schema.toType(Schema.DateTimeUtc), {
    decode: SchemaGetter.transform(DateTime.makeUnsafe),
    encode: SchemaGetter.transform(DateTime.formatIso),
  }),
);
export const ProfileInstantSchema = Schema.toEncoded(ProfileInstantDecodedSchema);

export const SellingLegalEntityRefSchema = Schema.Struct({
  moduleId: Schema.Literal('core.identity'),
  resourceId: ProfileBoundedKeySchema,
  resourceType: Schema.Literal('core.identity.legal-entity'),
  tenantId: TenantIdSchema,
});
