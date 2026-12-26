import { Schema } from 'effect';

import { CurrentCommerceQuantityPolicySetSchema } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { CurrentCommerceQuantityCatalogLineSchema } from '../../shared/domain/commerce-quantity-catalog-port.ts';
import { CommerceQuantityResolutionRequestSchema } from '../../shared/domain/commerce-quantity-resolution.ts';

/* The Commerce Quantity facts of a Guest candidate: one Catalog line and the rules a policy can hold (E29 #1950). */
const catalogModule = 'commerce.catalog' as const;
export const tenantId = '11111111-1111-4111-8111-111111111111';
export const sellingLegalEntityId = '22222222-2222-4222-8222-222222222222';
const observedAt = '2026-09-21T10:00:00.000Z';
const productRef = {
  moduleId: catalogModule,
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'commerce.catalog.product' as const,
  tenantId,
};
const variantRef = (resourceId: string) => ({
  moduleId: catalogModule,
  resourceId,
  resourceType: 'commerce.catalog.variant' as const,
  tenantId,
});
const basis = {
  targetDivisibilityRevision: 7,
  targetRef: {
    moduleId: catalogModule,
    resourceId: '50000000-0000-4000-8000-000000000002',
    resourceType: 'commerce.catalog.variant' as const,
    tenantId,
  },
  unitRef: {
    moduleId: catalogModule,
    resourceId: '50000000-0000-4000-8000-000000000003',
    resourceType: 'commerce.catalog.product-unit' as const,
    tenantId,
  },
  unitRuleRevision: 9,
};
const completeness = (ownerRevision: string) => ({
  observedAt,
  ownerRevision,
  scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: `${ownerRevision}:current` },
});

export const request = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
  at: observedAt,
  lines: [
    {
      lineId: 'line-1',
      requestedQuantity: '5',
      selection: {
        productRef,
        variantRef: variantRef('50000000-0000-4000-8000-000000000002'),
      },
    },
  ],
  purchasingContext: {
    channelId: 'web',
    commerceMarketId: 'cz',
    sellingLegalEntityId,
    storefrontId: 'main',
    tenantId,
  },
  subject: { kind: 'GUEST' },
});

export const catalogLine = () =>
  Schema.decodeUnknownSync(CurrentCommerceQuantityCatalogLineSchema)({
    lineId: 'line-1',
    selection: {
      basis,
      catalogSelection: request.lines[0]?.selection,
      completeness: completeness('catalog:12'),
      divisible: true,
      equivalentSelectionKey: 'selection-equivalence:1',
      hierarchyRevision: 'hierarchy:4',
      normalizedQuantity: '5',
      ownerRevision: 'selection:12',
      physicalMultiple: '1',
      requestedQuantity: '5',
    },
  });

export const uuids = [
  '30000000-0000-4000-8000-000000000001',
  '30000000-0000-4000-8000-000000000002',
  '30000000-0000-4000-8000-000000000003',
  '30000000-0000-4000-8000-000000000004',
  '30000000-0000-4000-8000-000000000005',
] as const;
type QuantityEnvelope =
  | { readonly kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' }
  | {
      readonly kind: 'BOUNDED';
      readonly maximum: null | string;
      readonly minimum: null | string;
      readonly multiple: null | string;
    };

/** One shared rule of the whole Market and Channel of the seller, for every Selection. */
export const rule = (policyRevisionId: string, input: { readonly envelope?: QuantityEnvelope } = {}) => ({
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
  policyRevisionId,
  scope: {
    channelId: 'web',
    commerceMarketId: 'cz',
    kind: 'MARKET_CHANNEL_SELLER' as const,
    sellingLegalEntityId,
  },
  value: {
    audience: 'SHARED' as const,
    basis,
    constraintMode: 'REPLACEABLE_ENVELOPE' as const,
    envelope: input.envelope ?? { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' as const },
    kind: 'COMMERCE_QUANTITY_RULE' as const,
    selector: { kind: 'ALL' as const },
  },
});

export const policy = (candidates: readonly ReturnType<typeof rule>[]) =>
  Schema.decodeUnknownSync(CurrentCommerceQuantityPolicySetSchema)({
    assignmentSet: { assignments: [], completeness: completeness('assignments:3') },
    ruleSet: { candidates, completeness: completeness('rules:9') },
  });
