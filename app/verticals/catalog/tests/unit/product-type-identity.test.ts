import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import {
  ProductTypeAssignmentConflict,
  ProductTypeAssignmentSchema,
  selectCurrentProductType,
} from '../../shared/domain/product-type-identity.ts';
import { ProductTypeRulesRevisionSchema } from '../../shared/domain/product-type-rules.ts';
import { ProductTypeRefSchema } from '../../shared/resources/product-type.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const productTypeRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.product-type',
  tenantId,
} as const;

describe('Catalog Product Type identity', () => {
  it('keeps a stable tenant-scoped Resource identity separate from Product identity', () => {
    expect(Schema.decodeUnknownSync(ProductTypeRefSchema)(productTypeRef)).toEqual(productTypeRef);
    expect(() => Schema.decodeUnknownSync(ProductTypeRefSchema)(productRef)).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(ProductTypeRefSchema)({ ...productTypeRef, tenantId: ` ${tenantId}` }),
    ).toThrow();
  });

  it.effect('allows two distinct Products to select the same type without merging their identities', () =>
    Effect.gen(function* sameTypeDistinctProducts() {
      const secondProductRef = {
        ...productRef,
        resourceId: '44444444-4444-4444-8444-444444444444',
      } as const;
      const first = yield* selectCurrentProductType(
        (yield* Schema.decodeUnknownEffect(ProductTypeAssignmentSchema)({ productRef })).productRef,
        [yield* Schema.decodeUnknownEffect(ProductTypeRefSchema)(productTypeRef)],
      );
      const second = yield* selectCurrentProductType(
        (yield* Schema.decodeUnknownEffect(ProductTypeAssignmentSchema)({ productRef: secondProductRef })).productRef,
        [yield* Schema.decodeUnknownEffect(ProductTypeRefSchema)(productTypeRef)],
      );

      expect(first.currentProductTypeRef).toEqual(second.currentProductTypeRef);
      expect(first.productRef.resourceId).not.toBe(second.productRef.resourceId);
    }),
  );

  it.effect('distinguishes a service type by required data, not by a navigation label', () =>
    Effect.gen(function* serviceTypeRequirements() {
      const serviceProductRef = {
        ...productRef,
        resourceId: '55555555-5555-4555-8555-555555555555',
      } as const;
      const serviceTypeRef = {
        ...productTypeRef,
        resourceId: '66666666-6666-4666-8666-666666666666',
      } as const;
      const shelfMaterial = {
        moduleId: 'commerce.catalog',
        resourceId: '77777777-7777-4777-8777-777777777777',
        resourceType: 'commerce.catalog.attribute-definition',
        tenantId,
      } as const;
      const installationScope = {
        ...shelfMaterial,
        resourceId: '88888888-8888-4888-8888-888888888888',
      } as const;
      const decodeRules = Schema.decodeUnknownEffect(ProductTypeRulesRevisionSchema);
      const shelfRules = yield* decodeRules({
        productTypeRef,
        revision: 1,
        rules: [{ attributeDefinitionRef: shelfMaterial, level: 'PRODUCT', required: true }],
      });
      const serviceRules = yield* decodeRules({
        productTypeRef: serviceTypeRef,
        revision: 1,
        rules: [{ attributeDefinitionRef: installationScope, level: 'PRODUCT', required: true }],
      });
      const shelfAssignment = yield* selectCurrentProductType(
        (yield* Schema.decodeUnknownEffect(ProductTypeAssignmentSchema)({ productRef })).productRef,
        [yield* Schema.decodeUnknownEffect(ProductTypeRefSchema)(productTypeRef)],
      );
      const serviceAssignment = yield* selectCurrentProductType(
        (yield* Schema.decodeUnknownEffect(ProductTypeAssignmentSchema)({ productRef: serviceProductRef })).productRef,
        [yield* Schema.decodeUnknownEffect(ProductTypeRefSchema)(serviceTypeRef)],
      );

      expect(shelfRules.rules[0]?.attributeDefinitionRef).toEqual(shelfMaterial);
      expect(serviceRules.rules[0]?.attributeDefinitionRef).toEqual(installationScope);
      expect(serviceRules.rules[0]?.attributeDefinitionRef).not.toEqual(shelfRules.rules[0]?.attributeDefinitionRef);
      expect(shelfAssignment.currentProductTypeRef).toEqual(shelfRules.productTypeRef);
      expect(serviceAssignment.currentProductTypeRef).toEqual(serviceRules.productTypeRef);
      expect(serviceAssignment.productRef).toEqual(serviceProductRef);
    }),
  );

  it.effect('rejects two simultaneous current types even when they have the same identity', () =>
    Effect.gen(function* multipleCurrentTypes() {
      const decodedProductRef = (yield* Schema.decodeUnknownEffect(ProductTypeAssignmentSchema)({ productRef }))
        .productRef;
      const decodedTypeRef = yield* Schema.decodeUnknownEffect(ProductTypeRefSchema)(productTypeRef);
      const error = yield* selectCurrentProductType(decodedProductRef, [decodedTypeRef, decodedTypeRef]).pipe(
        Effect.flip,
      );

      expect(Schema.is(ProductTypeAssignmentConflict)(error)).toBe(true);
      expect(error.reason).toBe('MULTIPLE_CURRENT_TYPES');
    }),
  );

  it.effect('allows an untyped draft without claiming any type, and rejects cross-tenant assignment', () =>
    Effect.gen(function* untypedAndCrossTenant() {
      const decodedProductRef = (yield* Schema.decodeUnknownEffect(ProductTypeAssignmentSchema)({ productRef }))
        .productRef;
      expect(yield* selectCurrentProductType(decodedProductRef, [])).toEqual({ productRef: decodedProductRef });

      const otherTenantType = yield* Schema.decodeUnknownEffect(ProductTypeRefSchema)({
        ...productTypeRef,
        tenantId: '99999999-9999-4999-8999-999999999999',
      });
      const error = yield* selectCurrentProductType(decodedProductRef, [otherTenantType]).pipe(Effect.flip);
      expect(Schema.is(ProductTypeAssignmentConflict)(error)).toBe(true);
      expect(error.reason).toBe('CROSS_TENANT_TYPE');
      expect(() =>
        Schema.decodeUnknownSync(ProductTypeAssignmentSchema)({ currentProductTypeRef: otherTenantType, productRef }),
      ).toThrow();
    }),
  );
});
