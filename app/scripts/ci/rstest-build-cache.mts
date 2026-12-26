import { fileURLToPath } from 'node:url';

import type { RstestConfig } from '@rstest/core';
import { is, Literal, optionalKey, Struct, Undefined } from 'effect/Schema';

const localCacheEnabled = is(
  Struct({
    CI: optionalKey(Undefined),
    GITHUB_ACTIONS: optionalKey(Undefined),
    ONTOS_RSTEST_CACHE: Literal('1'),
  }),
);

const workspace = new URL('../../', import.meta.url);

const workspaceDependencies = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'rstest.config.ts',
  'scripts/ci/rstest-build-cache.mts',
  'tsconfig.base.json',
  'tsconfig.json',
].map((file) => fileURLToPath(new URL(file, workspace)));

export const rstestBuildCache = (
  projectDependencies: readonly string[] = [],
  environment = process.getBuiltinModule('node:process').env,
): Pick<RstestConfig, 'performance'> => {
  if (!localCacheEnabled(environment)) {
    return {};
  }

  // Rstest scopes its default directory and digest to each project's root and name.
  // It also tracks the loaded config and tsconfig. Owners need the workspace inputs too.
  return {
    performance: {
      buildCache: {
        buildDependencies: [...workspaceDependencies, ...projectDependencies],
        cacheDigest: [workspace.href, process.version, process.platform, process.arch],
      },
    },
  };
};
