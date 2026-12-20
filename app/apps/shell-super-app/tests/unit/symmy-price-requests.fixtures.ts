import type { Schema } from 'effect';

export type Json = typeof Schema.Json.Type;

const tenantId = '11111111-1111-4111-8111-111111111111';
const id = (suffix: string) => `33333333-3333-4333-8333-${suffix.padStart(12, '0')}`;

export const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: id('4'),
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
};
export const productId = id('1');
export const unitId = id('3');
export const priceGroupId = priceGroupRef.resourceId;
