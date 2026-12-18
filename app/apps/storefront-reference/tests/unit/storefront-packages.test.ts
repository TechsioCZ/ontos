import { expect, it } from 'effect-rstest';

import { STOREFRONT_RENDER_ENTRY } from '@app/storefront-foundation/render';
import { StorefrontRouteFamilySchema } from '@app/storefront-url-contracts';

it('resolves the storefront packages it declares', () => {
  expect(STOREFRONT_RENDER_ENTRY).toBe('@app/storefront-foundation/render');
  expect(StorefrontRouteFamilySchema.literals).toContain('HOMEPAGE');
});
