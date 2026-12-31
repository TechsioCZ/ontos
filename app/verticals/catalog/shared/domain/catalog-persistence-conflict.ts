import { Schema } from 'effect';

export class CatalogPersistenceConflict extends Schema.TaggedError<CatalogPersistenceConflict>()(
  'CatalogPersistenceConflict',
  {
    code: Schema.Literal('catalog_persistence_conflict'),
    conflict: Schema.Literals(['PRODUCT_ID', 'VARIANT_ID', 'ACTION_INVOCATION_ID', 'REVISION']),
    reason: Schema.String,
  },
) {}
