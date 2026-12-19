import { expect, it } from 'effect-rstest';

import { storefrontRegistryManifest } from '../../vertical.manifest.ts';

// Every Action the Registry publishes has an agent classification. Its reads are checked against the `/reads/<slug>`
// endpoints a release derives, in app/scripts/tests/storefront-registry-mcp-contribution.test.mts.
it('classifies every Action of the real manifest for agent tools', () => {
  const { actions, mcp } = storefrontRegistryManifest.publicSurface;
  const prefix = `${storefrontRegistryManifest.module.id}.`;
  const actionSlugs = actions.map((action) => action.descriptor.actionKey.slice(prefix.length));

  expect(Object.keys(mcp?.actions ?? {}).toSorted()).toEqual(actionSlugs.toSorted());
});
