import { PortalChanges } from '../../src/bff/portal-session.ts';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import {
  disclosureGateDouble,
  fakeNetwork,
  referenceApiRules,
  referenceDeployment,
  referenceResolution,
  storefrontLinksDouble,
} from '@app/storefront-foundation/testing';
import { categoryPageUnavailable, mediaDeliveryBlocked } from '@app/storefront-foundation/render';
import { CanonicalPublicUrlSchema } from '@app/storefront-url-contracts';
import type { StorefrontUrlResolution } from '@app/storefront-foundation/resolution';
import type { ReferenceDeploymentOptions, SeenRequest } from '@app/storefront-foundation/testing';
import { CsrfTokens } from '@app/storefront-foundation/bff';
import { CallLimits, D24Reader, StorefrontOwnerFacts, StorefrontTokenProvider } from '@app/storefront-foundation/d24';
import { Effect, Layer } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';

import { FrameworkScripts } from '../../src/bff/framework-scripts.ts';
import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';

export const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
export const isContent = (seen: SeenRequest) => seen.url.pathname.includes('/contents/');

/**
 * One storefront deployment's backend as the app builds it, over a scripted Storefront API. Only the wire and the
 * address resolution are substituted; the token provider, the client and the owner fact ports are the real ones.
 */
export const storefrontWorld = (
  options: ReferenceDeploymentOptions = {},
  rules: Parameters<typeof fakeNetwork>[0] = referenceApiRules,
  resolution: Layer.Layer<StorefrontUrlResolution> = referenceResolution(options),
  scriptHashes: readonly string[] = [],
  security: StorefrontSecurity['Service'] = {},
) => {
  const network = fakeNetwork(rules);
  return {
    layer: CsrfTokens.layer.pipe(
      Layer.provideMerge(StorefrontOwnerFacts.layer),
      Layer.provideMerge(Layer.merge(D24Reader.layer, PortalChanges.layer(StorefrontDeployment))),
      Layer.provideMerge(CallLimits.layer),
      Layer.provideMerge(StorefrontTokenProvider.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          network.layer,
          referenceDeployment(options),
          resolution,
          // The one address the reference resolution finds, as the address store would state it, and the owners that
          // answer no Media and no Category yet.
          storefrontLinksDouble({
            links: [
              {
                language: 'cs-CZ',
                target: { kind: 'HOMEPAGE' },
                url: CanonicalPublicUrlSchema.make('https://shop.example.test/cs'),
              },
            ],
          }),
          disclosureGateDouble(Effect.succeed({ outcome: 'DISCLOSED' })),
          mediaDeliveryBlocked,
          categoryPageUnavailable,
          SecureRandom.layerWebCrypto,
          Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Kdf.layerWebCrypto,
          Digest.layerWebCrypto,
          Layer.succeed(StorefrontSecurity, security),
          FrameworkScripts.layerOf(scriptHashes),
        ),
      ),
    ),
    network,
  };
};
