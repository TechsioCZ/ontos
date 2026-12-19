import { expect, it } from 'effect-rstest';

import { storefrontRegistryManifest } from '../../verticals/storefront-registry/vertical.manifest.ts';
import { deriveOntosMcpContribution } from '../ontos-mcp-contribution.mts';

// A release derives the Storefront Registry's module contract (generate-ontos-module-contract.mts) and refuses it when
// a `/reads/<slug>` endpoint, an Action or a command of the module has no agent classification, or a classification
// names nothing the module publishes; the Shell then cannot boot with the module installed.
it('derives the Storefront Registry MCP contribution of the real manifest as a release does', () => {
  const surface = storefrontRegistryManifest.publicSurface;
  const derived = deriveOntosMcpContribution({
    actions: surface.actions,
    api: surface.api,
    appId: 'storefront-registry',
    authored: surface.mcp,
    moduleId: storefrontRegistryManifest.module.id,
  });
  expect(derived).toBeDefined();
});
