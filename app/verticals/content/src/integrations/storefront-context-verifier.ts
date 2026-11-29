import type { StorefrontChannel } from '@app/storefront-registry-contracts/current-storefront-application';
import { Context, Effect, Layer } from 'effect';

import type { StorefrontVerification } from '../domain/resolution.ts';

/**
 * Whether Storefront's owner confirms now that a Storefront of the Tenant is Current and allows the channel. Content
 * never infers it, and treats an answer it cannot get as no answer.
 */
export class StorefrontContextVerifier extends Context.Service<
  StorefrontContextVerifier,
  {
    readonly verify: (context: {
      readonly channel: StorefrontChannel;
      readonly storefrontAppId: string;
      readonly tenantId: string;
    }) => Effect.Effect<StorefrontVerification>;
  }
>()('@app/content/integrations/storefront-context-verifier/StorefrontContextVerifier') {}

/**
 * The production adapter while the call to Storefront Registry is not approved (D23-G13): no Storefront context can be
 * confirmed, so none is. Nothing is called and no module requirement is declared.
 */
export const UnapprovedStorefrontContextVerifierLive = Layer.succeed(StorefrontContextVerifier, {
  verify: () => Effect.succeed('OWNER_UNAVAILABLE'),
});
