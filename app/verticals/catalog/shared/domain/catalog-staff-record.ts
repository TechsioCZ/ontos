import { Schema } from 'effect';

/**
 * One Catalog tenant record as its governed staff detail read opens it (a Brand, Product Unit, Attribute Definition,
 * Controlled Attribute Value or Product Type): its name, code and meaning where it has them, its lifecycle and its
 * revision. OntOS Search indexes exactly these facts; the record's identity is the reference the read was asked for.
 */
export const CatalogStaffRecordSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  lifecycleState: Schema.optionalKey(Schema.String),
  meaning: Schema.optionalKey(Schema.String),
  name: Schema.String,
  revision: Schema.Int,
});
export type CatalogStaffRecord = typeof CatalogStaffRecordSchema.Type;
