import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { describe, expect, it } from 'effect-rstest';

import { pricingManifest } from '../../vertical.manifest.ts';
import { pricingRegistration } from '../../vertical.registration.ts';
import { externalPriceSourceScopesRead } from '../../src/api/external-price-source-scopes.read.ts';

describe('Pricing module contract', () => {
  it('publishes the headless governed Pricing management surface', () => {
    expect(pricingManifest.module.id).toBe('commerce.pricing');
    expect(Object.keys(pricingManifest.publicSurface.api)).toEqual([
      'admit-purchase-candidate',
      'catalog-page-prices',
      'commercial-fee-definition',
      'commercial-fee-result-lookup',
      'commercial-fee-schedule',
      'commitment-confirmation-verification',
      'contractual-discount-result-lookup',
      'currency-support-result-lookup',
      'current-prices-by-identity',
      'current-pricing-alternatives',
      'current-pricing-decision',
      'current-supported-currencies',
      'define-price-action',
      'define-prices-bulk-action',
      'exact-price-resolution',
      'external-price-source-scopes',
      'owner-action-approvals',
      'price-definition',
      'price-group-source-prices',
      'price-result-lookup',
      'price-schedule',
      'price-source-result-lookup',
      'public-offer-price',
      'purchase-purpose-pricing',
      'purchase-purpose-pricing-verification',
      'quantity-tier-result-lookup',
      'quotation-result-lookup',
      'quotation-verification',
      'revise-price-action',
      'zero-floor-authorization-result-lookup',
    ]);
    const sourceScopes = pricingManifest.publicSurface.operationContracts?.find(
      ({ apiKey }) => apiKey === 'external-price-source-scopes',
    );
    expect(sourceScopes?.operationKey).toBe('externalPriceSourceScopes.execute');
    expect(sourceScopes?.registration).toBe(externalPriceSourceScopesRead);
    expect(externalPriceSourceScopesRead.descriptor).toMatchObject({
      accessDeclaration: { key: 'commerce.pricing.external-price-source-scopes.read', kind: 'read' },
      accessWorkload: { workloads: ['commerce.symmy-demo-catalog-copy'] },
      entrypoint: { authorization: { kind: 'protected' } },
      legalEntityScope: 'required',
    });
    expect(pricingManifest.publicSurface.api['owner-action-approvals']).toBe(OwnerActionApprovalApi);
    expect(pricingManifest.publicSurface.resourceTypes.map(({ key }) => key)).toEqual(
      expect.arrayContaining(['commerce.pricing.commercial-fee', 'commerce.pricing.price']),
    );
    expect(pricingManifest.publicSurface.actions.map(({ descriptor }) => descriptor.actionKey)).toEqual(
      expect.arrayContaining([
        'commerce.pricing.define-commercial-fee',
        'commerce.pricing.define-price',
        'commerce.pricing.manage-contractual-discount',
        'commerce.pricing.manage-product-commercial-fees-bulk',
        'commerce.pricing.manage-product-prices-bulk',
        'commerce.pricing.manage-quantity-tier',
        'commerce.pricing.manage-quotation',
        'commerce.pricing.manage-zero-floor-authorization',
        'commerce.pricing.revise-commercial-fee',
        'commerce.pricing.revise-price',
        'commerce.pricing.set-supported-currencies',
      ]),
    );
    expect(pricingManifest.publicSurface.shellContributions.pages).toEqual([]);
    expect(pricingRegistration.moduleId).toBe(pricingManifest.module.id);
  });
});
