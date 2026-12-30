import { expect, it } from 'effect-rstest';

import { merchandiseRuntimeManifest } from '../../vertical.runtime-declaration.ts';

it('opens the orders page browser-rendered because its server markup carries interactive admin forms', () => {
  const page = merchandiseRuntimeManifest.publicSurface.shellContributions.pages.find(
    ({ entrypoint }) => entrypoint.entrypointKey === 'demo.merchandise.page.orders',
  );

  expect(page?.rendering).toBe('browser');
});
