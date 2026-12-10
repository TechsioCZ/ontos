import { Schema } from 'effect';

import {
  CatalogSourceAssertionIdSchema,
  CatalogSourceFactKeySchema,
  CatalogSourceIssuerSystemIdSchema,
  CatalogSourceRecordIdSchema,
  CatalogSourceTargetIdSchema,
  CatalogSourceTargetKindSchema,
  ProductActionInvocationIdSchema,
} from '../domain/notice-event-fields.ts';
import { CatalogSelectionRevisionSchema } from '../domain/catalog-selection.ts';
import { ProductRefSchema } from '../resources/product.ts';
import { VariantRefSchema } from '../resources/variant.ts';

const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const TenantIdSchema = checkedUuid.pipe(Schema.brand('CatalogTenantId'), Schema.decodeTo(checkedUuid));
const productTypeResourceType = 'commerce.catalog.product-type';
const attributeValueSetResourceType = 'commerce.catalog.attribute-value-set';

const ProductTypeSourceChangedPayloadSchema = Schema.Struct({
  changeId: ProductActionInvocationIdSchema,
  changeKind: Schema.Literal('SOURCE_REVISED'),
  source: CatalogSelectionRevisionSchema,
  sourceKind: Schema.Literal('PRODUCT_TYPE'),
  tenantId: TenantIdSchema,
}).check(
  Schema.makeFilter(({ source, tenantId }) => {
    if (source.resourceRef.tenantId !== tenantId) {
      return 'Selection source event source must share the event Tenant';
    }
    return source.resourceRef.resourceType === productTypeResourceType
      ? undefined
      : 'A PRODUCT_TYPE source must name the changed Product Type revision';
  }),
);

const InheritedValueSourceChangedPayloadSchema = Schema.Struct({
  changeId: ProductActionInvocationIdSchema,
  changeKind: Schema.Literals(['OVERRIDE_SET', 'OVERRIDE_RELEASED', 'SOURCE_REVISED']),
  productRef: ProductRefSchema,
  source: CatalogSelectionRevisionSchema,
  sourceKind: Schema.Literal('INHERITED_VALUE'),
  tenantId: TenantIdSchema,
  variantRef: VariantRefSchema,
}).check(
  Schema.makeFilter(({ productRef, source, tenantId, variantRef }) => {
    if (
      productRef.tenantId !== tenantId ||
      source.resourceRef.tenantId !== tenantId ||
      variantRef.tenantId !== tenantId
    ) {
      return 'Selection source event Product, source, and Variant must share the event Tenant';
    }
    return source.resourceRef.resourceType === attributeValueSetResourceType
      ? undefined
      : 'An INHERITED_VALUE source must name the changed Attribute Value Set revision';
  }),
);

const CatalogFactSourceChangedPayloadSchema = Schema.Struct({
  changeId: ProductActionInvocationIdSchema,
  changeKind: Schema.Literals([
    'BASE_ACCEPTED',
    'LOCAL_OVERRIDE_ACTIVATED',
    'LOCAL_OVERRIDE_CHANGED',
    'LOCAL_OVERRIDE_RELEASED',
  ]),
  factKey: CatalogSourceFactKeySchema,
  source: Schema.Union([
    Schema.Struct({
      assertionId: CatalogSourceAssertionIdSchema,
      issuerSystemId: CatalogSourceIssuerSystemIdSchema,
      kind: Schema.Literal('ACCEPTED_BASE'),
      sourceRecordId: CatalogSourceRecordIdSchema,
      sourceRevision: Schema.String.check(Schema.isPattern(/^\d+$/u)),
    }),
    Schema.Struct({
      evidenceRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed()),
      kind: Schema.Literal('LOCAL_OVERRIDE'),
      revision: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
    }),
  ]),
  sourceKind: Schema.Literal('CATALOG_FACT'),
  targetId: CatalogSourceTargetIdSchema,
  targetKind: CatalogSourceTargetKindSchema,
  tenantId: TenantIdSchema,
});

/**
 * A committed change to a Product Type or inherited Attribute Value source that can alter
 * selection without editing a Variant. A Product Type revision names only the exact changed
 * shared source; it does not fabricate one affected Product or a per-Variant edit. An inherited
 * value change names its exact Product and affected Variant resolution. The payload carries only
 * source revision identity; it does not claim that the value is Current at delivery.
 */
export const OutboxPayloadSchema = Schema.Union([
  ProductTypeSourceChangedPayloadSchema,
  InheritedValueSourceChangedPayloadSchema,
  CatalogFactSourceChangedPayloadSchema,
]);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.selection-source-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
