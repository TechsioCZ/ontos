import { expect, it } from 'effect-rstest';

import { contentRuntimeManifest } from '../../vertical.runtime-declaration.ts';

it('opens the articles page browser-rendered because its server markup carries interactive admin forms', () => {
  const page = contentRuntimeManifest.publicSurface.shellContributions.pages.find(
    ({ entrypoint }) => entrypoint.entrypointKey === 'commerce.content.page.articles',
  );

  expect(page?.rendering).toBe('browser');
});
