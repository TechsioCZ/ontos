import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { saveStorefrontSearchConfigurationDraftAction } from '../../src/actions/save-storefront-search-configuration-draft.action.ts';
import { saveStorefrontSearchLexiconDraftAction } from '../../src/actions/save-storefront-search-lexicon-draft.action.ts';
import { saveStorefrontSearchMerchandisingDraftAction } from '../../src/actions/save-storefront-search-merchandising-draft.action.ts';
import { saveTenantSearchConfigurationDraftAction } from '../../src/actions/save-tenant-search-configuration-draft.action.ts';
import { saveTenantSearchLexiconDraftAction } from '../../src/actions/save-tenant-search-lexicon-draft.action.ts';
import { saveTenantSearchMerchandisingDraftAction } from '../../src/actions/save-tenant-search-merchandising-draft.action.ts';
import { validateStorefrontSearchConfigurationAction } from '../../src/actions/validate-storefront-search-configuration.action.ts';
import { validateTenantSearchConfigurationAction } from '../../src/actions/validate-tenant-search-configuration.action.ts';
import {
  SaveStorefrontSearchConfigurationDraftPayloadSchema,
  SaveTenantSearchConfigurationDraftPayloadSchema,
} from '../../shared/actions/save-search-configuration-draft.ts';
import {
  SaveStorefrontSearchLexiconDraftPayloadSchema,
  SaveTenantSearchLexiconDraftPayloadSchema,
} from '../../shared/actions/save-search-lexicon-draft.ts';
import {
  SaveStorefrontSearchMerchandisingDraftPayloadSchema,
  SaveTenantSearchMerchandisingDraftPayloadSchema,
} from '../../shared/actions/save-search-merchandising-draft.ts';
import {
  ValidateStorefrontSearchConfigurationPayloadSchema,
  ValidateTenantSearchConfigurationPayloadSchema,
} from '../../shared/actions/validate-search-configuration.ts';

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
const retiredLexiconKey = 'commerce.search.search-lexicon-draft.save';
const retiredMerchandisingKey = 'commerce.search.search-merchandising-draft.save';
const retiredValidateKey = 'commerce.search.search-configuration.validate';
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
      Exit.isFailure(
        Schema.decodeUnknownExit(SaveStorefrontSearchConfigurationDraftPayloadSchema)({
          ...draft,
          target: { kind: 'TENANT' },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        Schema.decodeUnknownExit(SaveTenantSearchConfigurationDraftPayloadSchema)({
          ...draft,
          target: { kind: 'STOREFRONT', storefrontAppId: shopA },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(SaveTenantSearchConfigurationDraftPayloadSchema)({
          ...draft,
          target: { kind: 'TENANT' },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(SaveStorefrontSearchConfigurationDraftPayloadSchema)({
          ...draft,
          target: { kind: 'STOREFRONT', storefrontAppId: shopA },
        }),
      ),
    ).toBe(true);
  });
});

describe('Search lexicon draft split permissions', () => {
  it('declares the Tenant half scope-wide and the Storefront half record-scoped', () => {
    const tenant = saveTenantSearchLexiconDraftAction.descriptor.accessDeclaration;
    const storefront = saveStorefrontSearchLexiconDraftAction.descriptor.accessDeclaration;
    expect({
      key: tenant?.key,
      lineage: tenant?.lineage,
      meaningVersion: tenant?.meaningVersion,
      risk: tenant?.risk,
      selectors: tenant?.selectors,
    }).toEqual({
      key: 'commerce.search.tenant-search-lexicon-draft.save',
      lineage: { splitFrom: retiredLexiconKey },
      meaningVersion: 'scope.forbidden',
      risk: 'sensitive',
      selectors: [],
    });
    expect({
      key: storefront?.key,
      lineage: storefront?.lineage,
      meaningVersion: storefront?.meaningVersion,
      risk: storefront?.risk,
      selectors: storefront?.selectors,
    }).toEqual({
      key: 'commerce.search.storefront-search-lexicon-draft.save',
      lineage: { splitFrom: retiredLexiconKey },
      meaningVersion: 'scope.forbidden',
      risk: 'sensitive',
      selectors: ['all'],
    });
    expect(saveTenantSearchLexiconDraftAction.descriptor.accessDeclaration?.key).not.toBe(retiredLexiconKey);
    expect(saveStorefrontSearchLexiconDraftAction.descriptor.accessDeclaration?.key).not.toBe(retiredLexiconKey);
  });

  it('resolves the Storefront access target to the Storefront the payload names', () => {
    const payload = Schema.decodeSync(SaveStorefrontSearchLexiconDraftPayloadSchema)({
      changes: [],
      expectedDraftVersion: 0,
      target: { kind: 'STOREFRONT', storefrontAppId: shopA },
    });
    expect(saveStorefrontSearchLexiconDraftAction.descriptor.accessTarget?.(payload, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
    expect(saveTenantSearchLexiconDraftAction.descriptor.accessTarget).toBeUndefined();
  });

  it('refuses a Tenant target on the Storefront payload and a Storefront target on the Tenant payload', () => {
    const draft = { changes: [], expectedDraftVersion: 0 };
    expect(
      Exit.isFailure(
        Schema.decodeUnknownExit(SaveStorefrontSearchLexiconDraftPayloadSchema)({
          ...draft,
          target: { kind: 'TENANT' },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        Schema.decodeUnknownExit(SaveTenantSearchLexiconDraftPayloadSchema)({
          ...draft,
          target: { kind: 'STOREFRONT', storefrontAppId: shopA },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(SaveTenantSearchLexiconDraftPayloadSchema)({
          ...draft,
          target: { kind: 'TENANT' },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(SaveStorefrontSearchLexiconDraftPayloadSchema)({
          ...draft,
          target: { kind: 'STOREFRONT', storefrontAppId: shopA },
        }),
      ),
    ).toBe(true);
  });
});

describe('Search merchandising draft split permissions', () => {
  it('declares the Tenant half scope-wide and the Storefront half record-scoped', () => {
    const tenant = saveTenantSearchMerchandisingDraftAction.descriptor.accessDeclaration;
    const storefront = saveStorefrontSearchMerchandisingDraftAction.descriptor.accessDeclaration;
    expect({
      key: tenant?.key,
      lineage: tenant?.lineage,
      meaningVersion: tenant?.meaningVersion,
      risk: tenant?.risk,
      selectors: tenant?.selectors,
    }).toEqual({
      key: 'commerce.search.tenant-search-merchandising-draft.save',
      lineage: { splitFrom: retiredMerchandisingKey },
      meaningVersion: 'scope.forbidden',
      risk: 'sensitive',
      selectors: [],
    });
    expect({
      key: storefront?.key,
      lineage: storefront?.lineage,
      meaningVersion: storefront?.meaningVersion,
      risk: storefront?.risk,
      selectors: storefront?.selectors,
    }).toEqual({
      key: 'commerce.search.storefront-search-merchandising-draft.save',
      lineage: { splitFrom: retiredMerchandisingKey },
      meaningVersion: 'scope.forbidden',
      risk: 'sensitive',
      selectors: ['all'],
    });
    expect(saveTenantSearchMerchandisingDraftAction.descriptor.accessDeclaration?.key).not.toBe(
      retiredMerchandisingKey,
    );
    expect(saveStorefrontSearchMerchandisingDraftAction.descriptor.accessDeclaration?.key).not.toBe(
      retiredMerchandisingKey,
    );
  });

  it('resolves the Storefront access target to the Storefront the payload names', () => {
    const payload = Schema.decodeSync(SaveStorefrontSearchMerchandisingDraftPayloadSchema)({
      expectedDraftVersion: 0,
      rules: [],
      target: { kind: 'STOREFRONT', storefrontAppId: shopA },
    });
    expect(saveStorefrontSearchMerchandisingDraftAction.descriptor.accessTarget?.(payload, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
    expect(saveTenantSearchMerchandisingDraftAction.descriptor.accessTarget).toBeUndefined();
  });

  it('refuses a Tenant target on the Storefront payload and a Storefront target on the Tenant payload', () => {
    const draft = { expectedDraftVersion: 0, rules: [] };
    expect(
      Exit.isFailure(
        Schema.decodeUnknownExit(SaveStorefrontSearchMerchandisingDraftPayloadSchema)({
          ...draft,
          target: { kind: 'TENANT' },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        Schema.decodeUnknownExit(SaveTenantSearchMerchandisingDraftPayloadSchema)({
          ...draft,
          target: { kind: 'STOREFRONT', storefrontAppId: shopA },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(SaveTenantSearchMerchandisingDraftPayloadSchema)({
          ...draft,
          target: { kind: 'TENANT' },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(SaveStorefrontSearchMerchandisingDraftPayloadSchema)({
          ...draft,
          target: { kind: 'STOREFRONT', storefrontAppId: shopA },
        }),
      ),
    ).toBe(true);
  });
});

describe('Search configuration validation split permissions', () => {
  it('declares the Tenant half scope-wide and the Storefront half record-scoped', () => {
    const tenant = validateTenantSearchConfigurationAction.descriptor.accessDeclaration;
    const storefront = validateStorefrontSearchConfigurationAction.descriptor.accessDeclaration;
    expect({
      key: tenant?.key,
      lineage: tenant?.lineage,
      meaningVersion: tenant?.meaningVersion,
      risk: tenant?.risk,
      selectors: tenant?.selectors,
    }).toEqual({
      key: 'commerce.search.tenant-search-configuration.validate',
      lineage: { splitFrom: retiredValidateKey },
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
      key: 'commerce.search.storefront-search-configuration.validate',
      lineage: { splitFrom: retiredValidateKey },
      meaningVersion: 'scope.forbidden',
      risk: 'routine',
      selectors: ['all'],
    });
    expect(validateTenantSearchConfigurationAction.descriptor.accessDeclaration?.key).not.toBe(retiredValidateKey);
    expect(validateStorefrontSearchConfigurationAction.descriptor.accessDeclaration?.key).not.toBe(retiredValidateKey);
  });

  it('resolves the Storefront access target to the Storefront the payload names', () => {
    const payload = Schema.decodeSync(ValidateStorefrontSearchConfigurationPayloadSchema)({
      expectedGeneration: 0,
      revisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      target: { kind: 'STOREFRONT', storefrontAppId: shopA },
    });
    expect(validateStorefrontSearchConfigurationAction.descriptor.accessTarget?.(payload, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
    expect(validateTenantSearchConfigurationAction.descriptor.accessTarget).toBeUndefined();
  });

  it('refuses a Tenant target on the Storefront payload and a Storefront target on the Tenant payload', () => {
    const validation = { expectedGeneration: 0, revisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
    expect(
      Exit.isFailure(
        Schema.decodeUnknownExit(ValidateStorefrontSearchConfigurationPayloadSchema)({
          ...validation,
          target: { kind: 'TENANT' },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        Schema.decodeUnknownExit(ValidateTenantSearchConfigurationPayloadSchema)({
          ...validation,
          target: { kind: 'STOREFRONT', storefrontAppId: shopA },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(ValidateTenantSearchConfigurationPayloadSchema)({
          ...validation,
          target: { kind: 'TENANT' },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(ValidateStorefrontSearchConfigurationPayloadSchema)({
          ...validation,
          target: { kind: 'STOREFRONT', storefrontAppId: shopA },
        }),
      ),
    ).toBe(true);
  });
});
