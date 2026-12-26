/**
 * Catalog's answer to one question the Cart asks when a customer repeats an Order (E29 #1976, #479, #1998): does a
 * Catalog Selection recorded in the past still resolve, exactly, to a Selection that can be bought today?
 *
 * The reference is the flat, identity-and-revision-only record the edge hands the Cart: no name, SKU or price is ever part
 * of it, so none can decide the answer. The answer is buyer-independent. It states only what Catalog owns (the Selection
 * is current or it is not, and the class of the reason); quantity, assortment, availability and price are judged by their
 * owners with the whole candidate. Catalog never substitutes: a Selection pinned to an older package content, Set
 * composition or configuration revision is reported as changed and is never replaced by the latest revision.
 */
import { Schema } from 'effect';

import { CatalogSelectionSchema } from './catalog-selection.ts';

const identity = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const PackageContentSourceIdSchema = identity.pipe(
  Schema.brand('HistoricalPackageContentSourceId'),
  Schema.decodeTo(identity),
);
const PackageOptionIdSchema = identity.pipe(Schema.brand('HistoricalPackageOptionId'), Schema.decodeTo(identity));
const ProductIdSchema = identity.pipe(Schema.brand('HistoricalProductId'), Schema.decodeTo(identity));
const SetCompositionSourceIdSchema = identity.pipe(
  Schema.brand('HistoricalSetCompositionSourceId'),
  Schema.decodeTo(identity),
);
const VariantIdSchema = identity.pipe(Schema.brand('HistoricalVariantId'), Schema.decodeTo(identity));
const revisionText = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,9}$/u));

/** The historical Catalog Selection as recorded; every member is an identity or a revision, never a derived fact. */
export const HistoricalSelectionReferenceSchema = Schema.Struct({
  configurationKind: Schema.Literals(['CONFIGURED', 'NONE']),
  configurationRevision: Schema.optionalKey(revisionText),
  configurationValue: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(20_000))),
  packageContentRevision: Schema.optionalKey(revisionText),
  packageContentSourceId: Schema.optionalKey(PackageContentSourceIdSchema),
  packageOptionId: Schema.optionalKey(PackageOptionIdSchema),
  productId: ProductIdSchema,
  setCompositionRevision: Schema.optionalKey(revisionText),
  setCompositionSourceId: Schema.optionalKey(SetCompositionSourceIdSchema),
  variantId: VariantIdSchema,
  variantKind: Schema.Literals(['ATOMIC', 'SET']),
});
export type HistoricalSelectionReference = typeof HistoricalSelectionReferenceSchema.Type;

export const HistoricalSelectionRequestSchema = Schema.Struct({ reference: HistoricalSelectionReferenceSchema });
export type HistoricalSelectionRequest = typeof HistoricalSelectionRequestSchema.Type;

/** Why a recorded Selection is no longer the Selection of anything sellable today. */
export const HistoricalSelectionNotCurrentReasonSchema = Schema.Literals([
  'NOT_ACTIVE',
  'PINNED_REVISION_CHANGED',
  'RETIRED',
  'SELECTION_INVALID',
]);
export type HistoricalSelectionNotCurrentReason = typeof HistoricalSelectionNotCurrentReasonSchema.Type;

/** Why Catalog cannot say, which is never the same as "no longer current". */
export const HistoricalSelectionUnverifiableReasonSchema = Schema.Literals([
  'CURRENT_NOT_PROVEN',
  'SELECTION_NOT_REPRESENTABLE',
]);
export type HistoricalSelectionUnverifiableReason = typeof HistoricalSelectionUnverifiableReasonSchema.Type;

export const HistoricalSelectionResponseSchema = Schema.Union([
  /** The very Selection that was recorded is still a valid, active Selection today. */
  Schema.Struct({ selection: CatalogSelectionSchema, status: Schema.Literal('CURRENT') }),
  Schema.Struct({ reason: HistoricalSelectionNotCurrentReasonSchema, status: Schema.Literal('NOT_CURRENT') }),
  Schema.Struct({ reason: HistoricalSelectionUnverifiableReasonSchema, status: Schema.Literal('UNVERIFIABLE') }),
]);
export type HistoricalSelectionResponse = typeof HistoricalSelectionResponseSchema.Type;
