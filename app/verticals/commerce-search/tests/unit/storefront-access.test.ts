import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { storefrontAccessTarget } from '../../src/configuration/storefront-access.ts';
import { activateStorefrontSearchConfigurationAction } from '../../src/actions/activate-storefront-search-configuration.action.ts';
import { activateTenantSearchConfigurationAction } from '../../src/actions/activate-tenant-search-configuration.action.ts';
import { searchConfigurationCurrentRead } from '../../src/api/search-configuration-current.read.ts';
import { staffPreviewAuthorizeRead } from '../../src/api/staff-preview-authorize.read.ts';
import { ActivateStorefrontSearchConfigurationPayloadSchema } from '../../shared/actions/activate-storefront-search-configuration.ts';
import { SearchConfigurationCurrentRequestSchema } from '../../shared/apis/search-configuration-current.ts';
import { StaffPreviewAuthorizeRequestSchema } from '../../shared/apis/staff-preview-authorize.ts';

const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:search-storefront-access-tests:run:1',
    authMethod: 'system',
    principalId: '00000000-0000-4000-8000-000000000004',
    tenantId: '00000000-0000-4000-8000-000000000003',
  }),
  correlationId: 'search-storefront-access-tests',
};

const shopA = 'shop-a';

describe('Search storefront record access', () => {
  it('names one Storefront as the record of a per-shop Search grant', () => {
    expect(storefrontAccessTarget(shopA)).toEqual({ moduleKey: 'commerce.search', recordKey: shopA });
  });

  it('declares storefront activation record-scoped and tenant activation scope-wide', () => {
    const storefront = activateStorefrontSearchConfigurationAction.descriptor.accessDeclaration;
    expect({
      key: storefront?.key,
      risk: storefront?.risk,
      selectors: storefront?.selectors,
    }).toEqual({
      key: 'commerce.search.storefront-search-configuration.activate',
      risk: 'sensitive',
      selectors: ['all'],
    });
    const tenant = activateTenantSearchConfigurationAction.descriptor.accessDeclaration;
    expect({
      key: tenant?.key,
      risk: tenant?.risk,
      selectors: tenant?.selectors,
    }).toEqual({
      key: 'commerce.search.tenant-search-configuration.activate',
      risk: 'critical',
      selectors: [],
    });
  });

  it('decides storefront activation, the current read and the preview by the Storefront they name', () => {
    const activation = Schema.decodeSync(ActivateStorefrontSearchConfigurationPayloadSchema)({
      expectedGeneration: 0,
      operation: { kind: 'RESET' },
      storefrontAppId: shopA,
    });
    expect(activateStorefrontSearchConfigurationAction.descriptor.accessTarget?.(activation, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
    const current = Schema.decodeSync(SearchConfigurationCurrentRequestSchema)({
      languageTag: 'en',
      target: { kind: 'STOREFRONT', storefrontAppId: shopA },
    });
    expect(searchConfigurationCurrentRead.descriptor.accessTarget?.(current, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
    const preview = Schema.decodeSync(StaffPreviewAuthorizeRequestSchema)({
      executionNonce: '12345678-1234-4567-8901-123456789abc',
      intent: { kind: 'full_search', languageTag: 'en', pageSize: 12, purpose: 'text', query: 'table' },
      revisionId: '99999999-9999-4999-8999-999999999999',
      storefrontAppId: shopA,
    });
    expect(staffPreviewAuthorizeRead.descriptor.accessTarget?.(preview, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
  });

  it('declares the current read and the preview record-scoped for the Storefront', () => {
    const current = searchConfigurationCurrentRead.descriptor.accessDeclaration;
    expect({ key: current?.key, selectors: current?.selectors }).toEqual({
      key: 'commerce.search.search-configuration-current.read',
      selectors: ['all'],
    });
    expect(searchConfigurationCurrentRead.descriptor.accessKind).toBe('detail');
    const preview = staffPreviewAuthorizeRead.descriptor.accessDeclaration;
    expect({ key: preview?.key, meaningVersion: preview?.meaningVersion, selectors: preview?.selectors }).toEqual({
      key: 'commerce.search.preview.authorize',
      meaningVersion: 'scope.required',
      selectors: ['all'],
    });
    expect(staffPreviewAuthorizeRead.descriptor.accessKind).toBe('detail');
    expect(staffPreviewAuthorizeRead.descriptor.legalEntityScope).toBe('required');
  });
});
