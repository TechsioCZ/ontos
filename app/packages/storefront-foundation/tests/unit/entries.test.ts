import { expect, it } from 'effect-rstest';

import { STOREFRONT_BFF_ENTRY } from '@app/storefront-foundation/bff';
import { STOREFRONT_D24_ENTRY } from '@app/storefront-foundation/d24';
import { STOREFRONT_RENDER_ENTRY } from '@app/storefront-foundation/render';
import { STOREFRONT_ROUTING_ENTRY } from '@app/storefront-foundation/routing';

it('resolves every area without a contract yet through its own package export', () => {
  expect([STOREFRONT_ROUTING_ENTRY, STOREFRONT_D24_ENTRY, STOREFRONT_BFF_ENTRY, STOREFRONT_RENDER_ENTRY]).toEqual(
    ['routing', 'd24', 'bff', 'render'].map((area) => `@app/storefront-foundation/${area}`),
  );
});
