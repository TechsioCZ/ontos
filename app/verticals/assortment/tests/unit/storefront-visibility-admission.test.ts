import { expect, it } from 'effect-rstest';

import { storefrontProductListingRead } from '../../src/api/storefront-product-listing.read.ts';
import { storefrontProductVisibilityRead } from '../../src/api/storefront-product-visibility.read.ts';
import { assortmentManifest } from '../../vertical.manifest.ts';

it('admits only the Storefront API edge, and Merchandise for a listing, relaying the storefront workload under its company', () => {
  for (const [{ descriptor }, callers] of [
    [storefrontProductListingRead, ['commerce-storefront-api', 'merchandise']],
    [storefrontProductVisibilityRead, ['commerce-storefront-api']],
  ] as const) {
    expect(descriptor.legalEntityScope).toBe('required');
    expect(descriptor.accessActor).toMatchObject({
      callers,
      subject: 'rights',
      subjectWorkloads: ['commerce.storefront-client'],
    });
  }
});

it('declares every owner call it makes, keeping the verified Storefront where the owner takes a company', () => {
  const operations = assortmentManifest.requirements?.operations ?? [];
  for (const read of [storefrontProductListingRead, storefrontProductVisibilityRead]) {
    const declared = operations.filter(
      ({ entrypointKey }) => entrypointKey === read.descriptor.entrypoint.entrypointKey,
    );
    expect(
      declared.map((requirement) => [
        requirement.provider.entrypointKey,
        'callers' in requirement ? requirement.callers.map(({ legalEntityScope }) => legalEntityScope) : [],
      ]),
    ).toEqual([
      ['commerce.storefront-registry.api.current-storefront-application', ['subject']],
      // Catalog forbids a Selling Legal Entity, so its delegation is Tenant scoped.
      ['commerce.catalog.api.assortment-product-classification-batch-v1', ['tenant']],
      ['commerce.market-catalog.api.resolve-commerce-market', ['subject']],
    ]);
  }
});
