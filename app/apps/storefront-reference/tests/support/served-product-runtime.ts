import { CsrfTokens } from '@app/storefront-foundation/bff';
import { NodeServices } from '@effect/platform-node';
import { Layer, ManagedRuntime } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';

import { FrameworkScripts } from '../../src/bff/framework-scripts.ts';
import { HOSTILE } from './hostile-text.ts';
import { productWorld } from './product-page-world.ts';

/**
 * The runtime of a served test's Product page: what `src/runtime/storefront-server-runtime.ts` composes, with the owners
 * the world scripts in its place (the address store, the host admission, the disclosure gate and the Storefront API's
 * wire). The served test bundles this file over the built runtime of a copy of the build, so the framework, the guard and
 * every route of the build are the real ones and only the owners behind the guard are scripted. It is never part of a build.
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
  Layer.mergeAll(
    world.layer,
    CsrfTokens.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          world.layer,
          SecureRandom.layerWebCrypto,
          Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Kdf.layerWebCrypto,
        ),
      ),
    ),
    NodeServices.layer,
    Digest.layerWebCrypto,
    FrameworkScripts.layer,
  ),
);
