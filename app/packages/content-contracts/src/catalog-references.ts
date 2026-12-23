import { Predicate, Schema } from 'effect';

const PRODUCT = 'commerce.catalog.product';
const VARIANT = 'commerce.catalog.variant';

/** The Catalog Products and Variants a value names anywhere inside it. */
interface NamedCatalog {
  readonly productIds: ReadonlySet<string>;
  readonly variantIds: ReadonlySet<string>;
}

/** A Catalog Product or Variant reference, wherever in a text it stands: a subject, a link target or a column. */
const isCatalogRecord = Schema.is(
  Schema.Struct({
    resourceId: Schema.toEncoded(Schema.String.pipe(Schema.brand('CatalogRecordId'))),
    resourceType: Schema.Literals([PRODUCT, VARIANT]),
  }),
);
/** A stored subject key, `resourceType|resourceId`, names a Catalog record too. */
const isCatalogSubjectKey = Schema.is(
  Schema.String.check(Schema.isPattern(/^commerce\.catalog\.(?:product|variant)\|[^|]+$/u)),
);

/** A decoded published answer, or any part of one: what Content answers is JSON. */
export type ContentValue =
  | boolean
  | null
  | number
  | string
  | undefined
  | readonly ContentValue[]
  | { readonly [member: string]: ContentValue };

/** A Catalog record a text names, by its stored type and id. */
interface CatalogName {
  readonly resourceId: string;
  readonly resourceType: string;
}

const catalogNames = (value: ContentValue): readonly CatalogName[] => {
  if (isCatalogSubjectKey(value)) {
    const [resourceType = '', resourceId = ''] = value.split('|');
    return [{ resourceId, resourceType }];
  }
  const own = isCatalogRecord(value) ? [value] : [];
  return Predicate.isObjectOrArray(value) ? [...own, ...Object.values(value).flatMap(catalogNames)] : own;
};

const idsOf = (names: readonly CatalogName[], type: string): ReadonlySet<string> =>
  new Set(names.flatMap(({ resourceId, resourceType }) => (resourceType === type ? [resourceId] : [])));

/**
 * Every Catalog Product and Variant a part of a text names, at any depth, so no member of any block kind, present or
 * added later, is passed over.
 */
export const namedCatalog = (unit: ContentValue): NamedCatalog => {
  const names = catalogNames(unit);
  return { productIds: idsOf(names, PRODUCT), variantIds: idsOf(names, VARIANT) };
};
