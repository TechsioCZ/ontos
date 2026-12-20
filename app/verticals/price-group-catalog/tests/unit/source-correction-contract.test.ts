import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CreatePriceGroupDefinitionRevisionPayloadSchema } from '../../shared/actions/create-price-group-definition-revision.ts';

const tenantId = 'a5600000-0000-4000-8000-000000000001';
const definitionRevisionId = 'a5600000-0000-4000-8000-000000000002';
const payload = {
  businessCode: 'WHOLESALE',
  classificationPurpose: 'Wholesale',
  compatibilityContracts: [{ contractId: 'commerce.customer-price-group-assignment', version: 1 }],
  description: 'Restated description',
  displayName: 'Restated name',
  effectiveFrom: '2026-02-01T00:00:00.000Z',
  effectiveTo: null,
  expectedCurrent: {
    catalogRevision: 1,
    definitionRevisionId,
    definitionRevisionNumber: 1,
    meaningFingerprint: 'a'.repeat(64),
    priceGroupRef: {
      moduleId: 'pricing.price-group-catalog',
      resourceId: 'a5600000-0000-4000-8000-000000000003',
      resourceType: 'pricing.price-group-catalog.price-group',
      tenantId,
    },
  },
  reason: 'Source restatement',
  semanticDecision: { comparedDefinitionRevisionId: definitionRevisionId, decision: 'SOURCE_CORRECTION' },
  sourceCorrelation: {
    issuer: 'abra',
    mappingVersion: '1',
    namespace: 'price-lists',
    recordKey: 'a',
    routeId: 'symmy-price-lists',
  },
};

const accepts = Schema.is(CreatePriceGroupDefinitionRevisionPayloadSchema);

describe('source correction payload', () => {
  it('is only for a source and only it may state a business code', () => {
    expect(accepts(payload)).toBe(true);
    const { sourceCorrelation, ...uncorrelated } = payload;
    expect(sourceCorrelation.issuer).toBe('abra');
    expect(accepts(uncorrelated)).toBe(false);
    const sameMeaning = { ...payload.semanticDecision, decision: 'SAME_MEANING' };
    expect(accepts({ ...payload, semanticDecision: sameMeaning })).toBe(false);
    const { businessCode, ...uncoded } = payload;
    expect(businessCode).toBe('WHOLESALE');
    expect(accepts({ ...uncoded, semanticDecision: sameMeaning })).toBe(true);
  });
});
