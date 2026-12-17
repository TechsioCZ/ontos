import { defineConfig } from '@rstest/core';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import topology from '../../topology/reference-topology.json' with { type: 'json' };

const catalog = topology.verticals.find(({ id }) => id === 'catalog');
if (catalog === undefined) {
  throw new Error('Catalog tests require their declared delivery unit');
}
const identity = resolveUltramodernReleaseIdentity({
  generationBuildMarker: catalog.deliveryUnit.buildMarker,
  unitId: catalog.deliveryUnit.unitId,
  workspaceRoot: fileURLToPath(new URL('../../', import.meta.url)),
});
// Test bundles receive the same SDK identity as the source composition they admit requests against.
const encodeIdentityString = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const source = {
  define: {
    ULTRAMODERN_BUILD_MARKER: encodeIdentityString(identity.buildMarker),
    ULTRAMODERN_SOURCE_REVISION: encodeIdentityString(identity.sourceRevision),
  },
};

const swc = { jsc: { parser: { disallowAmbiguousJsxLike: false, syntax: 'typescript' } } } as const;

export default defineConfig({
  projects: [
    {
      include: ['tests/integration/**/*.test.ts'],
      name: 'integration',
      root: import.meta.dirname,
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
      source,
      testEnvironment: 'node',
      testTimeout: 30_000,
      tools: { swc },
    },
    {
      include: ['tests/unit/**/*.test.ts'],
      name: 'unit',
      root: import.meta.dirname,
      source,
      testEnvironment: 'node',
      // Four times the slowest unit test measured here, 1_170 ms in gates runs 43616061381 and
      // 43844802542, instead of the silent 5000 ms Rstest default.
      testTimeout: 4680,
      tools: { swc },
    },
  ],
  root: import.meta.dirname,
});
