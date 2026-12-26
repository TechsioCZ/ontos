import { Schema } from 'effect';
import {
  ListingIdSchema,
  ListingSelectionSchema,
  ListingSlugSchema,
} from '../../verticals/catalog/shared/domain/listing-group-contract.ts';

export const SourceKey = Schema.NonEmptyString.pipe(Schema.brand('SourceKey'), Schema.decodeTo(Schema.NonEmptyString));
const uuid = ListingSelectionSchema.fields.productId;
const label = Schema.Struct({
  language: Schema.Literals(['cs', 'en', 'sk']),
  locale: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
});
/** JSON handoff to display approval and Registry. Never use a dry-run category ID for an owner write.
 * Only complete groups are targets. Labels and slugs are source facts; absence is not a translation.
 */
export const AkrosManifestSchema = Schema.Struct({
  categories: Schema.Array(
    Schema.Struct({
      categoryId: uuid,
      labels: Schema.Array(Schema.Struct({ ...label.fields, slug: Schema.NonEmptyString })),
      parentId: Schema.optionalKey(uuid),
      sourceId: SourceKey,
    }),
  ),
  dryRun: Schema.Boolean,
  groups: Schema.Array(
    Schema.Struct({
      categoryIds: Schema.Array(uuid),
      groupId: ListingIdSchema,
      localized: Schema.Array(Schema.Struct({ ...label.fields, slug: ListingSlugSchema })),
      members: Schema.Array(Schema.Struct({ ...ListingSelectionSchema.fields, memberId: ListingIdSchema })),
    }),
  ),
  legalEntityId: uuid,
  tenantId: uuid,
  unresolved: Schema.Array(
    Schema.Struct({
      groupId: SourceKey,
      length: Schema.optionalKey(Schema.String),
      memberId: Schema.optionalKey(SourceKey),
      name: Schema.String,
      reason: Schema.String,
      sku: Schema.optionalKey(Schema.String),
      slug: Schema.String,
    }),
  ),
  version: Schema.Literal(1),
});
export type AkrosManifest = typeof AkrosManifestSchema.Type;
