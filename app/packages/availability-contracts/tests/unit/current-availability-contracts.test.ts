import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { currentAvailabilityOperation } from '../../src/apis/current-availability.ts';
import { AvailabilityConsumerRequestSchema } from '../../src/domain/current-availability.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const ref = (type: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const request = (amount: string) => ({
  contextResolutionRef: 'market',
  quantity: { amount, unitRef: ref('product-unit', '22222222-2222-4222-8222-222222222222') },
  representedInBundle: false,
  requestedUse: 'INFORMATIONAL',
  selection: {
    productRef: ref('product', '33333333-3333-4333-8333-333333333333'),
    variantRef: ref('variant', '44444444-4444-4444-8444-444444444444'),
  },
});
const accepts = (amount: string) =>
  Option.isSome(Schema.decodeUnknownOption(AvailabilityConsumerRequestSchema)(request(amount)));

it('asks only for a positive exact decimal quantity', () => {
  expect(['1', '0.5', '12.000'].every(accepts)).toBe(true);
  expect(['0', '0.0', '-1', '1e3', ''].some(accepts)).toBe(false);
});

it('names the published Availability operation', () => {
  expect(currentAvailabilityOperation.provider).toEqual({
    entrypointKey: 'commerce.availability.api.current-availability',
    moduleId: 'commerce.availability',
    schemaVersion: '1',
  });
});
