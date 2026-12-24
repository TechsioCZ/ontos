import { Schema } from 'effect';
import { ProductEvidenceReferenceSchema, ProductInstantSchema, ProductReasonSchema } from '../domain/product.ts';
import { validateGtin } from '../domain/commercial-code.ts';

const Uuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const TenantId = Uuid.pipe(Schema.brand('CatalogGtinTenantId'), Schema.decodeTo(Uuid));
const VariantId = Uuid.pipe(Schema.brand('CatalogGtinVariantId'), Schema.decodeTo(Uuid));
const PackageDefinitionId = Uuid.pipe(Schema.brand('CatalogGtinPackageDefinitionId'), Schema.decodeTo(Uuid));
export const GtinCodeSchema = Schema.String.check(Schema.isPattern(/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/u));
/** Formal GS1 validity only; attribution remains a Catalog owner decision. */
export const ValidGtinCodeSchema = GtinCodeSchema.check(
  Schema.makeFilter((code) => (validateGtin(code).status === 'VALID' ? undefined : 'GTIN check digit is invalid')),
);
export const GtinTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('VARIANT'), tenantId: TenantId, variantId: VariantId }),
  Schema.Struct({
    kind: Schema.Literal('PACKAGE_LEVEL'),
    packageDefinitionId: PackageDefinitionId,
    tenantId: TenantId,
  }),
]);
export const ConfirmGtinPayloadSchema = Schema.Struct({
  attributionEvidenceRef: ProductEvidenceReferenceSchema,
  code: GtinCodeSchema,
  effectiveAt: ProductInstantSchema,
  /** Zero for a first assignment; the current revision confirms again a RETIRED code for its own target. */
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: ProductReasonSchema,
  target: GtinTargetSchema,
});
export type ConfirmGtinPayload = typeof ConfirmGtinPayloadSchema.Type;
export const GtinStateSchema = Schema.Literals(['CONFIRMED', 'UNRESOLVED', 'RETIRED']);
/** Who holds a code whose confirmation expected another revision of it, as the refusal found it. */
export const GtinHolderSchema = Schema.Struct({
  state: GtinStateSchema,
  target: GtinTargetSchema,
  targetEligible: Schema.Boolean,
});
export type GtinHolder = typeof GtinHolderSchema.Type;
export const ConfirmGtinResultSchema = Schema.Struct({ revision: Schema.Int });
