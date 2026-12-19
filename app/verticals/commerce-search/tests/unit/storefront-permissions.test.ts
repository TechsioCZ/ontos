import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { saveStorefrontSearchConfigurationDraftAction } from '../../src/actions/save-storefront-search-configuration-draft.action.ts';
import { saveTenantSearchConfigurationDraftAction } from '../../src/actions/save-tenant-search-configuration-draft.action.ts';
import {
  SaveStorefrontSearchConfigurationDraftPayloadSchema,
  SaveTenantSearchConfigurationDraftPayloadSchema,
} from '../../shared/actions/save-search-configuration-draft.ts';

const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:search-storefront-permissions-tests:run:1',
    authMethod: 'system',
    principalId: '00000000-0000-4000-8000-000000000004',
    tenantId: '00000000-0000-4000-8000-000000000003',
  }),
  correlationId: 'search-storefront-permissions-tests',
};

const retiredKey = 'commerce.search.search-configuration-draft.save';
const shopA = 'shop-a';

describe('Search configuration draft split permissions', () => {
  it('declares the Tenant half scope-wide and the Storefront half record-scoped', () => {
    const tenant = saveTenantSearchConfigurationDraftAction.descriptor.accessDeclaration;
    const storefront = saveStorefrontSearchConfigurationDraftAction.descriptor.accessDeclaration;
    expect({
      key: tenant?.key,
      lineage: tenant?.lineage,
      meaningVersion: tenant?.meaningVersion,
      risk: tenant?.risk,
      selectors: tenant?.selectors,
    }).toEqual({
      key: 'commerce.search.tenant-search-configuration-draft.save',
      lineage: { splitFrom: retiredKey },
      meaningVersion: 'scope.forbidden',
      risk: 'routine',
      selectors: [],
    });
    expect({
      key: storefront?.key,
      lineage: storefront?.lineage,
      meaningVersion: storefront?.meaningVersion,
      risk: storefront?.risk,
      selectors: storefront?.selectors,
    }).toEqual({
      key: 'commerce.search.storefront-search-configuration-draft.save',
      lineage: { splitFrom: retiredKey },
      meaningVersion: 'scope.forbidden',
      risk: 'routine',
      selectors: ['all'],
    });
    expect(saveTenantSearchConfigurationDraftAction.descriptor.accessDeclaration?.key).not.toBe(retiredKey);
    expect(saveStorefrontSearchConfigurationDraftAction.descriptor.accessDeclaration?.key).not.toBe(retiredKey);
  });

  it('resolves the Storefront access target to the Storefront the payload names', () => {
    const payload = Schema.decodeSync(SaveStorefrontSearchConfigurationDraftPayloadSchema)({
      expectedDraftVersion: 0,
      options: [],
      target: { kind: 'STOREFRONT', storefrontAppId: shopA },
    });
    expect(saveStorefrontSearchConfigurationDraftAction.descriptor.accessTarget?.(payload, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
    expect(saveTenantSearchConfigurationDraftAction.descriptor.accessTarget).toBeUndefined();
  });

  it('refuses a Tenant target on the Storefront payload and a Storefront target on the Tenant payload', () => {
    const draft = { expectedDraftVersion: 0, options: [] };
    expect(
      Schema.decodeUnknownExit(SaveStorefrontSearchConfigurationDraftPayloadSchema)({
        ...draft,
        target: { kind: 'TENANT' },
      })._tag,
    ).toBe('Failure');
    expect(
      Schema.decodeUnknownExit(SaveTenantSearchConfigurationDraftPayloadSchema)({
        ...draft,
        target: { kind: 'STOREFRONT', storefrontAppId: shopA },
      })._tag,
    ).toBe('Failure');
    expect(
      Schema.decodeUnknownExit(SaveTenantSearchConfigurationDraftPayloadSchema)({
        ...draft,
        target: { kind: 'TENANT' },
      })._tag,
    ).toBe('Success');
    expect(
      Schema.decodeUnknownExit(SaveStorefrontSearchConfigurationDraftPayloadSchema)({
        ...draft,
        target: { kind: 'STOREFRONT', storefrontAppId: shopA },
      })._tag,
    ).toBe('Success');
  });
});
