import { fileURLToPath } from 'node:url';

import { expect, it } from 'effect-rstest';

import { rstestBuildCache } from '../ci/rstest-build-cache.mts';

it('preserves adapter defaults unless explicitly enabled outside CI', () => {
  const disabled = {};
  expect(rstestBuildCache([], {})).toEqual(disabled);
  expect(rstestBuildCache([], { ONTOS_RSTEST_CACHE: 'true' })).toEqual(disabled);
  expect(rstestBuildCache([], { CI: 'true', ONTOS_RSTEST_CACHE: '1' })).toEqual(disabled);
  expect(rstestBuildCache([], { GITHUB_ACTIONS: 'true', ONTOS_RSTEST_CACHE: '1' })).toEqual(disabled);
});

it('tracks workspace inputs without overriding Rstest’s per-project cache directory', () => {
  const workspace = new URL('../../', import.meta.url);
  const cache = rstestBuildCache(['./modern.rstest.config.ts'], { ONTOS_RSTEST_CACHE: '1' }).performance?.buildCache;
  expect(cache).toHaveProperty('buildDependencies', expect.arrayContaining(['./modern.rstest.config.ts']));
  expect(cache).not.toHaveProperty('cacheDirectory');
  expect(cache).toHaveProperty('cacheDigest', expect.arrayContaining([workspace.href, process.version]));
  for (const file of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'rstest.config.ts', 'tsconfig.base.json']) {
    expect(cache).toHaveProperty(
      'buildDependencies',
      expect.arrayContaining([fileURLToPath(new URL(file, workspace))]),
    );
  }
});
