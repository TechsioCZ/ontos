import { expect, it } from 'effect-rstest';

import { storefrontRegistryManifest } from '../../vertical.manifest.ts';

// A release refuses to derive the module contract when a read or an Action has no agent classification, and the Shell
// then cannot boot with the module installed.
it('classifies every published read and Action of the real manifest for agent tools', () => {
  const { actions, api, mcp } = storefrontRegistryManifest.publicSurface;
  const prefix = `${storefrontRegistryManifest.module.id}.`;
  const actionSlugs = actions.map((action) => action.descriptor.actionKey.slice(prefix.length));

  expect(Object.keys(mcp?.reads ?? {}).toSorted()).toEqual(Object.keys(api).toSorted());
  expect(Object.keys(mcp?.actions ?? {}).toSorted()).toEqual(actionSlugs.toSorted());
});
