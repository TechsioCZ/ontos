import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { makeMicroverticalHttpPrincipalAuthentication } from '@app/core-runtime/http/principal-authentication';
import {
  ActionPrincipalInvalidErrorSchema,
  bindGatewayPrincipalVerifier,
} from '@app/gateway-principal-verifier/server';
import { INVITATION_ACCEPTANCE_GATEWAY_OPERATION } from '@app/shared-contracts';
import { Effect } from 'effect';
import type { Redacted } from 'effect';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

/**
 * The one route that accepts a customer assertion restricted to accepting an invitation (ADR-0034 amendment of
 * 8 December 2026). Shell issues that assertion without asking whether the customer may select the inviting company, so
 * a signed-in person with no portal role there yet can accept; every other route of this deployment refuses it. As on
 * every direct route, no calling module may relay the customer here, and the assertion is redeemed once.
 */
const verifier = bindGatewayPrincipalVerifier('commerce-customer-context', ultramodernApiMarker);
const options = { acceptsOperation: INVITATION_ACCEPTANCE_GATEWAY_OPERATION } as const;

export const authenticateInvitationAcceptancePrincipal = makeMicroverticalHttpPrincipalAuthentication(
  (authorization: Redacted.Redacted<string | undefined>) =>
    verifier.verifyAssertionClaims(authorization, options).pipe(
      Effect.filterOrFail(
        ({ actor, tokenUse }) => actor === undefined && tokenUse === undefined,
        () => ActionPrincipalInvalidErrorSchema.make({ reason: 'This assertion does not authenticate this route' }),
      ),
      Effect.andThen(
        GatewayAssertionRedemptionService.pipe(
          Effect.flatMap((redemption) => verifier.verifyAndRedeem(authorization, { ...options, redemption })),
        ),
      ),
    ),
);
