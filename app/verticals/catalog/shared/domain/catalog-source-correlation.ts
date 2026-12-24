import { Schema } from 'effect';

const sourcePart = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());

const sourceIssuerId = sourcePart.pipe(Schema.brand('CatalogSourceIssuerId'), Schema.decodeTo(sourcePart));
const sourceRecordId = sourcePart.pipe(Schema.brand('CatalogSourceRecordId'), Schema.decodeTo(sourcePart));
const sourceOccurrenceId = sourcePart.pipe(Schema.brand('CatalogSourceOccurrenceId'), Schema.decodeTo(sourcePart));

/** The source record itself, without the occurrence it was sent in. */
const sourceRecordFields = {
  issuerId: sourceIssuerId,
  mappingRevision: sourcePart,
  recordId: sourceRecordId,
  recordNamespace: sourcePart,
  routeScope: sourcePart,
};

/** Literal EBS identity with route and namespace qualification. Revisions and occurrences are evidence, never business keys. */
export const CatalogSourceCorrelationSchema = Schema.Struct({
  ...sourceRecordFields,
  sourceOccurrenceId: Schema.optionalKey(sourceOccurrenceId),
});
export type CatalogSourceCorrelation = typeof CatalogSourceCorrelationSchema.Type;

/** Only an explicitly designated source initial Variant may bind the native create receipt. */
export const CatalogProductSourceCorrelationSchema = Schema.Struct({
  ...CatalogSourceCorrelationSchema.fields,
  initialVariantRecordId: Schema.optionalKey(sourceRecordId),
});
export type CatalogProductSourceCorrelation = typeof CatalogProductSourceCorrelationSchema.Type;

/**
 * What a source expects of a fact it states again without having read it: the fact is as this same source record left
 * it. Catalog applies the statement only when the record is bound to the target and nobody else changed the fact since
 * the record's last statement. `order` places the statement among those of the record: a later one is never undone by
 * an earlier one that arrives after it.
 */
export const CatalogSourceRevisionSchema = Schema.Struct({
  kind: Schema.Literal('CURRENT_OF_SOURCE'),
  order: Schema.String.check(Schema.isPattern(/^[1-9]\d{0,17}$/u)),
  source: Schema.Struct(sourceRecordFields),
});
export type CatalogSourceRevision = typeof CatalogSourceRevisionSchema.Type;
/** Whether a command states a fact as its source's current one instead of naming the revision its caller read. */
export const isCatalogSourceRevision = Schema.is(CatalogSourceRevisionSchema);
