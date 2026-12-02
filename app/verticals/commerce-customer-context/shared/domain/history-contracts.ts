import { Schema } from 'effect';
import { CounterpartyPurchasingProfileRefSchema } from '../resources/counterparty-purchasing-profile.ts';
import { RetailCustomerProfileRefSchema } from '@app/commerce-customer-context-contracts/resources/retail-customer-profile';
import { CounterpartyRefSchema } from './access-contract.ts';
import {
  CustomerHistorySubjectSchema,
  CustomerRecordVisibilityGrantSchema,
  HistoryInstantJsonSchema,
  HistoricalRecordRefSchema,
} from './record-visibility-contracts.ts';

const NonEmptyTextSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
export const HistoryOwnerModuleIdSchema = Schema.toEncoded(
  NonEmptyTextSchema.pipe(Schema.brand('HistoryOwnerModuleId')),
);
const HistoryPrincipalIdSchema = Schema.toEncoded(NonEmptyTextSchema.pipe(Schema.brand('HistoryPrincipalId')));
const QuantitySchema = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u), Schema.isMaxLength(80));
const ProductConfigurationValueSchema: Schema.Codec<Schema.Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.Array(ProductConfigurationValueSchema),
    Schema.Record(Schema.String, ProductConfigurationValueSchema),
  ]),
);

const CurrentGateStateSchema = Schema.Literals(['CURRENT', 'ABSENT', 'INDETERMINATE']);
export type CurrentGateState = typeof CurrentGateStateSchema.Type;
const BusinessPolicyStateSchema = Schema.Literals(['ALLOWED', 'DENIED', 'INDETERMINATE']);
export type BusinessPolicyState = typeof BusinessPolicyStateSchema.Type;

const HistoryFreshnessSchema = Schema.Struct({
  observedAt: HistoryInstantJsonSchema,
  sourceRevision: NonEmptyTextSchema,
  status: Schema.Literals(['CURRENT', 'STALE']),
});
export type HistoryFreshness = typeof HistoryFreshnessSchema.Type;

const HistoryDegradationSchema = Schema.Struct({
  code: Schema.Literals(['ONBOARDING_UNAVAILABLE', 'SOURCE_STALE', 'SOURCE_UNAVAILABLE', 'VISIBILITY_UNAVAILABLE']),
  ownerModuleId: HistoryOwnerModuleIdSchema,
  retryable: Schema.Boolean,
});
export type HistoryDegradation = typeof HistoryDegradationSchema.Type;

const CustomerOrderHistoryItemSchema = Schema.Struct({
  acceptedAt: HistoryInstantJsonSchema,
  displayLabel: NonEmptyTextSchema,
  freshness: HistoryFreshnessSchema,
  orderRef: HistoricalRecordRefSchema,
  visibility: CustomerRecordVisibilityGrantSchema,
});
export type CustomerOrderHistoryItem = typeof CustomerOrderHistoryItemSchema.Type;

const CustomerFacingHistoricalFieldValueSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('BOOLEAN'), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal('DECIMAL'), value: NonEmptyTextSchema }),
  Schema.Struct({ kind: Schema.Literal('INSTANT'), value: HistoryInstantJsonSchema }),
  Schema.Struct({ kind: Schema.Literal('REFERENCE'), value: HistoricalRecordRefSchema }),
  Schema.Struct({ kind: Schema.Literal('TEXT'), value: Schema.String }),
]);

const CustomerFacingHistoricalFieldSchema = Schema.Struct({
  fieldName: NonEmptyTextSchema,
  ownerModuleId: HistoryOwnerModuleIdSchema,
  sourceRevision: NonEmptyTextSchema,
  value: CustomerFacingHistoricalFieldValueSchema,
  visibility: CustomerRecordVisibilityGrantSchema,
});

export const CustomerOrderHistoryDetailSchema = Schema.Struct({
  acceptedAt: HistoryInstantJsonSchema,
  fields: Schema.Array(CustomerFacingHistoricalFieldSchema),
  freshness: HistoryFreshnessSchema,
  orderRef: HistoricalRecordRefSchema,
  visibility: CustomerRecordVisibilityGrantSchema,
});
export type CustomerOrderHistoryDetail = typeof CustomerOrderHistoryDetailSchema.Type;

const RetailOrderHistoryDetailInputSchema = Schema.Struct({
  now: HistoryInstantJsonSchema,
  orderRef: HistoricalRecordRefSchema,
  principalId: HistoryPrincipalIdSchema,
  profileRef: RetailCustomerProfileRefSchema,
});
export type RetailOrderHistoryDetailInput = typeof RetailOrderHistoryDetailInputSchema.Type;

const CounterpartyOrderHistoryDetailInputSchema = Schema.Struct({
  counterpartyRef: CounterpartyRefSchema,
  now: HistoryInstantJsonSchema,
  orderRef: HistoricalRecordRefSchema,
  principalId: HistoryPrincipalIdSchema,
  profileRef: CounterpartyPurchasingProfileRefSchema,
});
export type CounterpartyOrderHistoryDetailInput = typeof CounterpartyOrderHistoryDetailInputSchema.Type;

const RetailOrderHistoryInputSchema = Schema.Struct({
  now: HistoryInstantJsonSchema,
  principalId: HistoryPrincipalIdSchema,
  profileRef: RetailCustomerProfileRefSchema,
});
export type RetailOrderHistoryInput = typeof RetailOrderHistoryInputSchema.Type;

export const RetailOrderHistoryResultSchema = Schema.Struct({
  degradations: Schema.Array(HistoryDegradationSchema),
  items: Schema.Array(CustomerOrderHistoryItemSchema),
  profileRef: RetailCustomerProfileRefSchema,
});

const CounterpartyHistoryScopeSchema = Schema.Literals(['OWN_ORDERS', 'ALL_COUNTERPARTY_ORDERS']);
export type CounterpartyHistoryScope = typeof CounterpartyHistoryScopeSchema.Type;

const CounterpartyOrderHistoryInputSchema = Schema.Struct({
  counterpartyRef: CounterpartyRefSchema,
  now: HistoryInstantJsonSchema,
  principalId: HistoryPrincipalIdSchema,
  profileRef: CounterpartyPurchasingProfileRefSchema,
});
export type CounterpartyOrderHistoryInput = typeof CounterpartyOrderHistoryInputSchema.Type;

export const CounterpartyOrderHistoryResultSchema = Schema.Struct({
  degradations: Schema.Array(HistoryDegradationSchema),
  items: Schema.Array(CustomerOrderHistoryItemSchema),
  profileRef: CounterpartyPurchasingProfileRefSchema,
  scope: CounterpartyHistoryScopeSchema,
});

const CustomerArchiveRecordKindSchema = Schema.Literals(['ORDER', 'BILLING_DOCUMENT', 'CLAIM']);

const CustomerArchiveItemSchema = Schema.Struct({
  displayLabel: NonEmptyTextSchema,
  freshness: HistoryFreshnessSchema,
  occurredAt: HistoryInstantJsonSchema,
  recordKind: CustomerArchiveRecordKindSchema,
  recordRef: HistoricalRecordRefSchema,
  visibility: CustomerRecordVisibilityGrantSchema,
});
export type CustomerArchiveItem = typeof CustomerArchiveItemSchema.Type;

const CustomerArchiveInputSchema = Schema.Struct({
  now: HistoryInstantJsonSchema,
  principalId: HistoryPrincipalIdSchema,
  subject: CustomerHistorySubjectSchema,
});
export type CustomerArchiveInput = typeof CustomerArchiveInputSchema.Type;

export const CustomerArchiveResultSchema = Schema.Struct({
  degradations: Schema.Array(HistoryDegradationSchema),
  items: Schema.Array(CustomerArchiveItemSchema),
  subject: CustomerHistorySubjectSchema,
});

const CatalogRevisionReferenceSchema = Schema.Struct({
  revision: NonEmptyTextSchema,
  sourceRef: HistoricalRecordRefSchema,
});

const HistoricalProductConfigurationSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('NONE') }),
  Schema.Struct({
    definitionRevision: CatalogRevisionReferenceSchema,
    kind: Schema.Literal('CONFIGURED'),
    value: Schema.Record(Schema.String, ProductConfigurationValueSchema),
  }),
]);

const HistoricalCatalogSelectionFields = {
  configuration: HistoricalProductConfigurationSchema,
  packageOption: Schema.optionalKey(
    Schema.Struct({
      contentRevision: CatalogRevisionReferenceSchema,
      packageOptionRef: HistoricalRecordRefSchema,
    }),
  ),
  productRef: HistoricalRecordRefSchema,
  variantRef: HistoricalRecordRefSchema,
};

export const HistoricalCatalogSelectionSchema = Schema.Union([
  Schema.Struct({
    ...HistoricalCatalogSelectionFields,
    variantKind: Schema.Literal('ATOMIC'),
  }),
  Schema.Struct({
    ...HistoricalCatalogSelectionFields,
    setCompositionRevision: CatalogRevisionReferenceSchema,
    variantKind: Schema.Literal('SET'),
  }),
]);

export const HistoricalPurchaseQuantitySchema = Schema.Struct({
  packageContentBasis: Schema.optionalKey(CatalogRevisionReferenceSchema),
  unitRef: HistoricalRecordRefSchema,
  value: QuantitySchema,
});

const HistoricalOrderLineIntentSchema = Schema.Struct({
  catalogSelection: HistoricalCatalogSelectionSchema,
  requestedQuantity: HistoricalPurchaseQuantitySchema,
  sourceLineRef: NonEmptyTextSchema,
});
export type HistoricalOrderLineIntent = typeof HistoricalOrderLineIntentSchema.Type;

const RepeatOrderLineResultSchema = Schema.Union([
  Schema.Struct({
    catalogSelection: HistoricalCatalogSelectionSchema,
    requestedQuantity: HistoricalPurchaseQuantitySchema,
    sourceLineRef: NonEmptyTextSchema,
    status: Schema.Literal('REPEATABLE'),
  }),
  Schema.Struct({
    reason: Schema.Literals(['CONFIGURATION_CHANGED', 'QUANTITY_RULE_CONFLICT', 'CURRENT_SELECTION_REQUIRED']),
    requestedQuantity: HistoricalPurchaseQuantitySchema,
    sourceLineRef: NonEmptyTextSchema,
    status: Schema.Literal('REQUIRES_EXPLICIT_CHANGE'),
  }),
  Schema.Struct({
    reason: Schema.Literals([
      'ASSORTMENT_NOT_ALLOWED',
      'CURRENT_RULE_UNAVAILABLE',
      'PRODUCT_NOT_FOUND',
      'PRODUCT_NOT_SELLABLE',
    ]),
    requestedQuantity: HistoricalPurchaseQuantitySchema,
    sourceLineRef: NonEmptyTextSchema,
    status: Schema.Literal('SKIPPED'),
  }),
]);
export type RepeatOrderLineResult = typeof RepeatOrderLineResultSchema.Type;

const RepeatOrderPreparationInputSchema = Schema.Struct({
  now: HistoryInstantJsonSchema,
  orderRef: HistoricalRecordRefSchema,
  principalId: HistoryPrincipalIdSchema,
  subject: CustomerHistorySubjectSchema,
});
export type RepeatOrderPreparationInput = typeof RepeatOrderPreparationInputSchema.Type;

export const RepeatOrderPreparationResultSchema = Schema.Struct({
  lines: Schema.Array(RepeatOrderLineResultSchema),
  outcome: Schema.Literals(['PREPARED', 'NO_REPEATABLE_LINES']),
  sourceOrderRef: HistoricalRecordRefSchema,
});
export type RepeatOrderPreparationResult = typeof RepeatOrderPreparationResultSchema.Type;
