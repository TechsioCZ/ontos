import {
  CallLimits,
  CartRelay,
  D24Reader,
  PortalAuthEndpoint,
  PortalSessionRelay,
  StorefrontTokenProvider,
} from '@app/storefront-foundation/d24';
import { StorefrontConnection, StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { CsrfTokens } from '@app/storefront-foundation/bff';
import { fakeNetwork, referenceDeployment, referenceTokenIssued } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { Layer, Option } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';

import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';
import { b2bApiAnswer } from './b2b-api.ts';
import type { B2bApiOptions } from './b2b-api.ts';
import { CheckoutRelay } from '../../src/bff/checkout-relay.ts';

export const B2B_WORLD_HOST = 'shop.example.test';

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');

/**
 * One deployment's backend as the application builds it (the server layer of `product-page-world`), over a scripted
 * Storefront API that knows only the B2B Channel's three product reads. Everything else it is asked is a `599`, so a
 * read of any other route is a visible failure, and `reads` lists exactly what reached it.
 */
export const b2bWorld = (channel: 'B2B' | 'B2C', options: B2bApiOptions = {}, reserved: readonly string[] = []) => {
  const network = fakeNetwork([
    [isToken, referenceTokenIssued('app-token-secret-1')],
    [(seen) => b2bApiAnswer(seen, options) !== undefined, (seen) => b2bApiAnswer(seen, options) ?? new Response(null)],
  ]);
  const base = Layer.mergeAll(
    network.layer,
    Layer.effect(StorefrontConnection, StorefrontDeployment).pipe(
      Layer.provide(referenceDeployment({ channel, reservedPaths: reserved })),
    ),
    SecureRandom.layerWebCrypto,
    Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
    Kdf.layerWebCrypto,
    Digest.layerWebCrypto,
    Layer.succeed(StorefrontSecurity, {}),
  );
  return {
    /** What the Storefront API was asked, apart from the token: one entry per attempt of a read. */
    reads: () => network.seen.filter((seen) => !isToken(seen)),
    server: D24Reader.connectionLayer.pipe(
      Layer.provideMerge(CartRelay.connectionLayer),
      Layer.provideMerge(CheckoutRelay.connectionLayer),
      Layer.provideMerge(PortalSessionRelay.layer),
      Layer.provideMerge(Layer.succeed(PortalAuthEndpoint, { baseUrl: Option.none() })),
      Layer.provideMerge(CsrfTokens.connectionLayer),
      Layer.provideMerge(CallLimits.layer),
      Layer.provideMerge(StorefrontTokenProvider.connectionLayer),
      Layer.provideMerge(base),
    ),
  };
};
