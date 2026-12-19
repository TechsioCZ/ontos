import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ResolveCommerceMarketRequestSchema } from '../../src/apis/resolve-commerce-market.ts';

const tenantId = '2b0e7a7e-0e43-4d3e-9d7e-1f1f7b0c4a11';
const otherTenantId = '9c1f5a6b-2c7d-4f0e-8a3b-5d6e7f8a9b0c';

const request = (sellerTenantId: string) => ({
  channel: 'B2C',
  effectiveAt: '2026-01-01T00:00:00.000Z',
  sellingLegalEntityRestriction: {
    moduleId: 'core.identity',
    resourceId: '7f4d2c1b-3a5e-4b6c-9d8e-0f1a2b3c4d5e',
    resourceType: 'core.identity.legal-entity',
    tenantId: sellerTenantId,
  },
  storefrontRef: { appId: 'storefront', tenantId },
});

const decode = Schema.decodeUnknownOption(ResolveCommerceMarketRequestSchema);

describe('resolve commerce Market request', () => {
  it('accepts a seller restriction of the Storefront Tenant only', () => {
    expect(Option.isSome(decode(request(tenantId)))).toBe(true);
    expect(Option.isNone(decode(request(otherTenantId)))).toBe(true);
  });
});
