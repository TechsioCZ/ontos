import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import { getVerticalRuntimeEntrypoints } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { commerceStorefrontApiManifest } from '../../vertical.manifest.ts';
import { commerceStorefrontApiRegistration } from '../../vertical.registration.ts';

/*
 * The contracts package lists the groups of the Storefront API once (`StorefrontApi`). The manifest and the registration
 * must keep a literal entry per group, because the module-entrypoint boundary check reads them as source, and the
 * edge's own API (`shared/api.ts`) keeps its list because its type is too long to infer from one nested definition
 * (`storefront-openapi.test.ts` holds that list equal). These tests hold the other two equal, so a group cannot be added
 * to the definition and forgotten there.
 */

const definedGroups = Object.keys(StorefrontApi.groups).toSorted();

describe('the groups of the Storefront API as the manifest and registration list them', () => {
  it('lists every defined group as one entry of the manifest, whose API holds that group alone', () => {
    const { api } = commerceStorefrontApiManifest.publicSurface;
    expect(Object.keys(api).toSorted()).toStrictEqual(definedGroups);
    for (const [key, groupApi] of Object.entries(api)) {
      expect(Object.keys(groupApi.groups), key).toStrictEqual([key]);
    }
  });

  it('lists every defined group as one entrypoint of the registration', () => {
    expect(Object.keys(getVerticalRuntimeEntrypoints(commerceStorefrontApiRegistration).api).toSorted()).toStrictEqual(
      definedGroups,
    );
  });
});
