import {
  getVerticalRuntimeActions,
  getVerticalRuntimeEntrypoints,
  getVerticalRuntimeOutboxWorkers,
} from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { commerceSearchApi } from '../../shared/api.ts';
import {
  COMMERCE_SEARCH_APP_ID,
  COMMERCE_SEARCH_CONTRACT_VERSION,
  COMMERCE_SEARCH_MODULE_ID,
} from '../../src/module.ts';
import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

const draftRisks = new Map([
  ['commerce.search.save-search-configuration-draft', 'routine'],
  ['commerce.search.save-search-lexicon-draft', 'sensitive'],
  ['commerce.search.save-search-merchandising-draft', 'sensitive'],
]);
const actionKeys = ['commerce.search.rebuild-product-title-projection', ...draftRisks.keys()];

describe('native Commerce Search consumer module', () => {
  it('keeps application and semantic module identities separate', () => {
    expect(COMMERCE_SEARCH_APP_ID).toBe('commerce-search');
    expect(COMMERCE_SEARCH_CONTRACT_VERSION).toBe(1);
    expect(commerceSearchManifest.module.id).toBe(COMMERCE_SEARCH_MODULE_ID);
    expect(commerceSearchRegistration.moduleId).toBe(COMMERCE_SEARCH_MODULE_ID);
  });

  it('starts inactive and registers its projection rebuild action, the draft-saving actions and the worker', () => {
    expect(commerceSearchManifest.activation.defaultState).toBe('inactive');
    expect(commerceSearchManifest.publicSurface.actions.map(({ descriptor }) => descriptor.actionKey)).toEqual(
      actionKeys,
    );
    expect(getVerticalRuntimeActions(commerceSearchRegistration).map(({ descriptor }) => descriptor.actionKey)).toEqual(
      actionKeys,
    );
    expect(commerceSearchManifest.publicSurface.resourceTypes).toEqual([]);
    expect(commerceSearchManifest.publicSurface.search).toEqual([]);
    expect(commerceSearchManifest.publicSurface.shellContributions?.pages).toEqual([]);
    expect(
      getVerticalRuntimeOutboxWorkers(commerceSearchRegistration).map(({ descriptor }) => descriptor.workerKey),
    ).toEqual(['commerce.search.rebuild-product-title-projection-worker']);
  });

  it('saves configuration drafts Tenant-wide, idempotently, with the risk of each section', () => {
    const drafts = getVerticalRuntimeActions(commerceSearchRegistration)
      .filter(({ descriptor }) => draftRisks.has(descriptor.actionKey))
      .map(({ descriptor }) => ({
        actionKey: descriptor.actionKey,
        idempotency: descriptor.idempotency,
        legalEntityScope: descriptor.legalEntityScope,
        risk: descriptor.accessDeclaration?.risk,
      }));
    expect(drafts).toEqual(
      [...draftRisks].map(([actionKey, risk]) => ({
        actionKey,
        idempotency: 'required',
        legalEntityScope: 'forbidden',
        risk,
      })),
    );
  });

  it('publishes the two governed reads without synthetic shop pages or search providers', () => {
    expect(Object.keys(commerceSearchApi.groups)).toEqual([
      'foundation',
      'rebuildProductTitleProjectionAction',
      'saveSearchConfigurationDraftAction',
      'saveSearchLexiconDraftAction',
      'saveSearchMerchandisingDraftAction',
      'storefrontProductSearch',
      'storefrontSearch',
    ]);
    expect(Object.keys(commerceSearchApi.groups.foundation.endpoints)).toEqual(['readiness']);
    expect(Object.keys(commerceSearchManifest.publicSurface.api)).toEqual([
      'storefront-product-search',
      'storefront-search',
    ]);
    expect(Object.keys(getVerticalRuntimeEntrypoints(commerceSearchRegistration).api)).toEqual([
      'storefront-product-search',
      'storefront-search',
    ]);
  });
});
