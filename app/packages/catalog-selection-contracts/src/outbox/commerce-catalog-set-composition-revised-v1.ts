import { Schema } from 'effect';

import { SetCompositionSelectionRevisionSchema } from '../domain/catalog-selection.ts';
import { CatalogRevisionInstantSchema } from '../domain/catalog-resource-reference.ts';
import { ProductActionInvocationIdSchema } from '../domain/notice-event-fields.ts';
import { ProductRefSchema } from '../resources/product.ts';
import { VariantRefSchema } from '../resources/variant.ts';

const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const TenantIdSchema = checkedUuid.pipe(Schema.brand('CatalogTenantId'), Schema.decodeTo(checkedUuid));

export const OutboxPayloadSchema = Schema.Struct({
  changeId: ProductActionInvocationIdSchema,
  changeKind: Schema.Literals(['INITIAL', 'MATERIAL_CHANGE', 'EVIDENCE_CORRECTION']),
  effectiveFrom: CatalogRevisionInstantSchema,
  lifecycleState: Schema.Literals(['DRAFT', 'ACTIVE']),
  productRef: ProductRefSchema,
  revision: SetCompositionSelectionRevisionSchema,
  tenantId: TenantIdSchema,
  variantRef: VariantRefSchema,
}).check(
  Schema.makeFilter(({ productRef, revision, tenantId, variantRef }) =>
    revision.resourceRef.tenantId === tenantId && productRef.tenantId === tenantId && variantRef.tenantId === tenantId
      ? undefined
      : 'Set composition event source and Product/Variant must share the Tenant',
  ),
);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.set-composition-revised.v1' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
