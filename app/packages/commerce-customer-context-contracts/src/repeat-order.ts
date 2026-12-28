/**
 * The consumer view of Repeat Order (E29 #1976, #295): `commerce.customer-context.api.repeat-order-preparation`, which
 * authorizes the customer's own Order and returns its lines as the purchase intent, and the two Actions that record what
 * the Cart's own Action answered for that repeat. A channel states no price, discount, tax, address or permission: the
 * Order owner's lines carry the exact selection and quantity only. The owner asserts that its schemas conform to these.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { ownerActionProblems, ownerReadProblems } from './owner-problems.ts';

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const RepeatModuleIdSchema = text.pipe(Schema.brand('RepeatModuleId'), Schema.decodeTo(text));
const RepeatResourceIdSchema = text.pipe(Schema.brand('RepeatResourceId'), Schema.decodeTo(text));
const RepeatStorefrontIdSchema = text.pipe(Schema.brand('RepeatStorefrontId'), Schema.decodeTo(text));
const revisionNumber = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));
const quantityText = Schema.String.check(Schema.isMaxLength(100), Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u));
const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const RepeatTenantIdSchema = checkedUuid.pipe(Schema.brand('RepeatTenantId'), Schema.decodeTo(checkedUuid));
const intentId = checkedUuid.pipe(Schema.brand('RepeatPurchaseIntentId'), Schema.decodeTo(checkedUuid));

export const RepeatRecordRefViewSchema = Schema.Struct({
  moduleId: RepeatModuleIdSchema,
  resourceId: RepeatResourceIdSchema,
  resourceType: text,
  tenantId: RepeatTenantIdSchema,
});
export type RepeatRecordRefView = typeof RepeatRecordRefViewSchema.Type;

const RevisionReferenceViewSchema = Schema.Struct({ revision: text, sourceRef: RepeatRecordRefViewSchema });

const JsonValueSchema: Schema.Codec<Schema.Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.Array(JsonValueSchema),
    Schema.Record(Schema.String, JsonValueSchema),
  ]),
);

/** The exact Catalog selection of one historical line: Variant, Package Option, Set composition and configuration. */
export const HistoricalCatalogSelectionViewSchema = Schema.Struct({
  configuration: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('NONE') }),
    Schema.Struct({
      definitionRevision: RevisionReferenceViewSchema,
      kind: Schema.Literal('CONFIGURED'),
      value: Schema.Record(Schema.String, JsonValueSchema),
    }),
  ]),
  packageOption: Schema.optionalKey(
    Schema.Struct({ contentRevision: RevisionReferenceViewSchema, packageOptionRef: RepeatRecordRefViewSchema }),
  ),
  productRef: RepeatRecordRefViewSchema,
  setCompositionRevision: Schema.optionalKey(RevisionReferenceViewSchema),
  variantKind: Schema.Literals(['ATOMIC', 'SET']),
  variantRef: RepeatRecordRefViewSchema,
});
export type HistoricalCatalogSelectionView = typeof HistoricalCatalogSelectionViewSchema.Type;

const HistoricalQuantityViewSchema = Schema.Struct({
  packageContentBasis: Schema.optionalKey(RevisionReferenceViewSchema),
  unitRef: RepeatRecordRefViewSchema,
  value: quantityText,
});

export const RepeatOrderSubjectViewSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('RETAIL_PROFILE'), profileRef: RepeatRecordRefViewSchema }),
  Schema.Struct({
    counterpartyRef: RepeatRecordRefViewSchema,
    kind: Schema.Literal('COUNTERPARTY'),
    profileRef: RepeatRecordRefViewSchema,
  }),
]);
export type RepeatOrderSubjectView = typeof RepeatOrderSubjectViewSchema.Type;

export const RepeatOrderPreparationViewRequestSchema = Schema.Struct({
  orderRef: RepeatRecordRefViewSchema,
  subject: RepeatOrderSubjectViewSchema,
});

export const RepeatOrderLineViewSchema = Schema.Union([
  Schema.Struct({
    catalogSelection: HistoricalCatalogSelectionViewSchema,
    requestedQuantity: HistoricalQuantityViewSchema,
    sourceLineRef: text,
    status: Schema.Literal('REPEATABLE'),
  }),
  Schema.Struct({
    reason: text,
    requestedQuantity: HistoricalQuantityViewSchema,
    sourceLineRef: text,
    status: Schema.Literals(['REQUIRES_EXPLICIT_CHANGE', 'SKIPPED']),
  }),
]);
export type RepeatOrderLineView = typeof RepeatOrderLineViewSchema.Type;

export const RepeatOrderPreparationViewSchema = Schema.Struct({
  lines: Schema.Array(RepeatOrderLineViewSchema),
  outcome: Schema.Literals(['NO_REPEATABLE_LINES', 'PREPARED']),
  sourceOrderRef: RepeatRecordRefViewSchema,
});
export type RepeatOrderPreparationView = typeof RepeatOrderPreparationViewSchema.Type;

export const RepeatOrderPreparationViewApi = HttpApi.make('RepeatOrderPreparationViewApi').add(
  HttpApiGroup.make('repeatOrderPreparation').add(
    HttpApiEndpoint.post('execute', '/reads/repeat-order-preparation', {
      error: ownerReadProblems('RepeatOrderPreparation'),
      payload: RepeatOrderPreparationViewRequestSchema,
      success: RepeatOrderPreparationViewSchema,
    }),
  ),
);

const RepeatQuantityViewSchema = Schema.Struct({ amount: text, unitRef: RepeatRecordRefViewSchema });
const OpenCartReplacementViewSchema = Schema.Struct({ cartRef: RepeatRecordRefViewSchema, revision: revisionNumber });

const RepeatCartLineViewSchema = Schema.Union([
  Schema.Struct({ cartLineRef: text, outcome: Schema.Literal('ADDED'), sourceLineRef: text }),
  Schema.Struct({
    cartLineRef: text,
    changeReason: text,
    outcome: Schema.Literal('CHANGED'),
    requestedQuantity: RepeatQuantityViewSchema,
    resultingQuantity: RepeatQuantityViewSchema,
    sourceLineRef: text,
  }),
  Schema.Struct({ outcome: Schema.Literal('SKIPPED'), reason: text, sourceLineRef: text }),
]);

/** What the Cart's own Action answered for one repeat; the owner checks it against the Order before it records it. */
export const RepeatCartResultViewSchema = Schema.Struct({
  cartRef: RepeatRecordRefViewSchema,
  cartRevision: revisionNumber,
  closedCart: Schema.optionalKey(OpenCartReplacementViewSchema),
  lines: Schema.Array(RepeatCartLineViewSchema),
  outcome: Schema.Literals(['ALREADY_CREATED', 'CREATED']),
  repeatPurchaseIntentId: intentId,
});
export type RepeatCartResultView = typeof RepeatCartResultViewSchema.Type;

export const RepeatRetailOrderViewRequestSchema = Schema.Struct({
  cartResult: Schema.optionalKey(RepeatCartResultViewSchema),
  profileRef: RepeatRecordRefViewSchema,
  repeatPurchaseIntentId: Schema.optionalKey(intentId),
  replaceOpenCart: Schema.optionalKey(OpenCartReplacementViewSchema),
  sourceOrderRef: RepeatRecordRefViewSchema,
});
export type RepeatRetailOrderViewRequest = typeof RepeatRetailOrderViewRequestSchema.Type;

export const RepeatCounterpartyOrderViewRequestSchema = Schema.Struct({
  cartResult: Schema.optionalKey(RepeatCartResultViewSchema),
  counterpartyRef: RepeatRecordRefViewSchema,
  profileRef: RepeatRecordRefViewSchema,
  repeatPurchaseIntentId: Schema.optionalKey(intentId),
  replaceOpenCart: Schema.optionalKey(OpenCartReplacementViewSchema),
  sourceOrderRef: RepeatRecordRefViewSchema,
  storefrontId: RepeatStorefrontIdSchema,
});
export type RepeatCounterpartyOrderViewRequest = typeof RepeatCounterpartyOrderViewRequestSchema.Type;

export const RepeatOrderRecordedViewSchema = Schema.Struct({
  cartRef: RepeatRecordRefViewSchema,
  cartRevision: revisionNumber,
  closedCart: Schema.optionalKey(OpenCartReplacementViewSchema),
  lines: Schema.Array(RepeatCartLineViewSchema),
  outcome: Schema.Literals(['CART_ALREADY_CREATED', 'CART_CREATED']),
  sourceOrderRef: RepeatRecordRefViewSchema,
});
export type RepeatOrderRecordedView = typeof RepeatOrderRecordedViewSchema.Type;

export const RepeatRetailOrderActionViewApi = HttpApi.make('RepeatRetailOrderActionViewApi').add(
  HttpApiGroup.make('repeatRetailOrderAction').add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/repeat-retail-order', {
      error: ownerActionProblems('RepeatRetailOrder'),
      payload: RepeatRetailOrderViewRequestSchema,
      success: RepeatOrderRecordedViewSchema,
    }),
  ),
);

export const RepeatCounterpartyOrderActionViewApi = HttpApi.make('RepeatCounterpartyOrderActionViewApi').add(
  HttpApiGroup.make('repeatCounterpartyOrderAction').add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/repeat-counterparty-order', {
      error: ownerActionProblems('RepeatCounterpartyOrder'),
      payload: RepeatCounterpartyOrderViewRequestSchema,
      success: RepeatOrderRecordedViewSchema,
    }),
  ),
);
