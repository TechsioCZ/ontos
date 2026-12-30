import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime/modules/active-application-composition';
import { DELEGATED_GATEWAY_ASSERTION_VERSION, REPEATABLE_READ_SECONDS } from '@app/shared-contracts';
import { Effect } from 'effect';

/** Pricing's own service principal, which a fixture Shell names as the calling module. */
const PRICING_MODULE_PRINCIPAL_ID = '0198c000-0000-7000-8000-00000000ca11';

/**
 * What Shell signs when Pricing asks for a read it may present again: the requester's claims, delegated to the Pricing
 * release of the composition. Only a delegated assertion can be repeated; a requester's own is redeemed once.
 */
export const repeatableReadClaims = Effect.fnUntraced(function* repeatableReadClaims<
  Claims extends { readonly iat: number },
>(claims: Claims, { composition }: ActiveApplicationCompositionSnapshot) {
  const pricing = composition.modules.find(({ deployment }) => deployment.appId === 'pricing');
  if (pricing === undefined) {
    return yield* Effect.die('The fixture composition must hold the calling Pricing release');
  }
  const { appId, buildMarker } = pricing.deployment;
  return {
    ...claims,
    act: { appId, buildMarker, principalId: PRICING_MODULE_PRINCIPAL_ID },
    repeatableReadUntil: claims.iat + REPEATABLE_READ_SECONDS,
    ver: DELEGATED_GATEWAY_ASSERTION_VERSION,
  };
});
