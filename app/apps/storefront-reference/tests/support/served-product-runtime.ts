import { NodeServices } from '@effect/platform-node';
import { Layer, ManagedRuntime } from 'effect';
import { Digest } from 'effect/crypto';

import { FrameworkScripts } from '../../src/bff/framework-scripts.ts';
import { HOSTILE } from './hostile-text.ts';
import { productWorld } from './product-page-world.ts';

/**
 * The runtime of a served test's Product page: what `src/runtime/storefront-server-runtime.ts` composes, with the Storefront
 * API's wire scripted in the place of the network. It holds only what lives as long as the process, as the real one does:
 * the entry builds the resolver, the disclosure gate and the page's readers for each request, from the API's answer to
 * that request. A runtime that already held them would hand the entry its own, and the answer would go unread. The served
 * test bundles this file over the built runtime of a copy of the build. It is never part of a build.
 */
const world = productWorld({
  languages: ['cs', 'en'],
  links: 2,
  name: `Vrtačka ${HOSTILE}`,
  text: `Text ${HOSTILE} `,
  uses: ['product-description'],
  xDefaultLanguage: 'cs',
});

export const storefrontServerRuntime = ManagedRuntime.make(
  Layer.mergeAll(world.server, NodeServices.layer, Digest.layerWebCrypto, FrameworkScripts.layer),
);
