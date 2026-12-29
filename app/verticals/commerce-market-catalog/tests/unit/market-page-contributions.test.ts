import { expect, it } from 'effect-rstest';

import { commerceMarketCatalogRuntimeManifest } from '../../vertical.runtime-declaration.ts';

it('opens the market pages browser-rendered because their server markup carries interactive admin forms', () => {
  for (const entrypointKey of [
    'commerce.market-catalog.page.eshops',
    'commerce.market-catalog.page.feeds',
    'commerce.market-catalog.page.market-detail',
  ]) {
    const page = commerceMarketCatalogRuntimeManifest.publicSurface.shellContributions.pages.find(
      ({ entrypoint }) => entrypoint.entrypointKey === entrypointKey,
    );
    expect(page?.rendering).toBe('browser');
  }
});
