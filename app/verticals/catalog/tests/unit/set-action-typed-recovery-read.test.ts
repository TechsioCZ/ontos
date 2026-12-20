import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { SetProductManufacturerRecoveryRequestSchema } from '../../shared/apis/set-product-manufacturer-recovery.ts';
import { SetProductTypeRecoveryRequestSchema } from '../../shared/apis/set-product-type-recovery.ts';
import { SetProductUnitTargetDivisibilityRecoveryRequestSchema } from '../../shared/apis/set-product-unit-target-divisibility-recovery.ts';
import { SetVariantAttributeOverrideRecoveryRequestSchema } from '../../shared/apis/set-variant-attribute-override-recovery.ts';
import { SetVariantLocalizedFactsRecoveryRequestSchema } from '../../shared/apis/set-variant-localized-facts-recovery.ts';

const invocationId = '33333333-3333-4333-8333-333333333333';
const cases = [
  ['set-product-manufacturer', SetProductManufacturerRecoveryRequestSchema],
  ['set-product-type', SetProductTypeRecoveryRequestSchema],
  ['set-product-unit-target-divisibility', SetProductUnitTargetDivisibilityRecoveryRequestSchema],
  ['set-variant-attribute-override', SetVariantAttributeOverrideRecoveryRequestSchema],
  ['set-variant-localized-facts', SetVariantLocalizedFactsRecoveryRequestSchema],
] as const;

describe('Set Action recovery requests', () => {
  for (const [slug, requestSchema] of cases) {
    it(`${slug} requires an invocation ID`, () => {
      expect(Schema.decodeUnknownSync(requestSchema)({ invocationId })).toEqual({ invocationId });
      expect(() => Schema.decodeUnknownSync(requestSchema)({})).toThrow();
    });
  }
});
