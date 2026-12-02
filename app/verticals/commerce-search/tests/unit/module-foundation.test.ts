import { getVerticalRuntimeEntrypoints, getVerticalRuntimeOutboxWorkers } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { commerceSearchApi } from '../../shared/api.ts';
import {
  COMMERCE_SEARCH_APP_ID,
  COMMERCE_SEARCH_CONTRACT_VERSION,
  COMMERCE_SEARCH_MODULE_ID,
} from '../../src/module.ts';
import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

describe('native Commerce Search consumer module', () => {
  it('keeps application and semantic module identities separate', () => {
    expect(COMMERCE_SEARCH_APP_ID).toBe('commerce-search');
    expect(COMMERCE_SEARCH_CONTRACT_VERSION).toBe(1);
    expect(commerceSearchManifest.module.id).toBe(COMMERCE_SEARCH_MODULE_ID);
    expect(commerceSearchRegistration.moduleId).toBe(COMMERCE_SEARCH_MODULE_ID);
  });

  it('starts inactive and registers only its own projection rebuild action and worker', () => {
    expect(commerceSearchManifest.activation.defaultState).toBe('inactive');
    expect(commerceSearchManifest.publicSurface.actions.map(({ descriptor }) => descriptor.actionKey)).toEqual([
      'commerce.search.rebuild-product-title-projection',
    ]);
    expect(commerceSearchManifest.publicSurface.resourceTypes).toEqual([]);
    expect(commerceSearchManifest.publicSurface.search).toEqual([]);
    expect(commerceSearchManifest.publicSurface.shellContributions?.pages).toEqual([]);
    expect(
      getVerticalRuntimeOutboxWorkers(commerceSearchRegistration).map(({ descriptor }) => descriptor.workerKey),
    ).toEqual(['commerce.search.rebuild-product-title-projection-worker']);
  });

  it('publishes the two governed reads without synthetic shop pages or search providers', () => {
    expect(Object.keys(commerceSearchApi.groups)).toEqual([
      'foundation',
      'rebuildProductTitleProjectionAction',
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
