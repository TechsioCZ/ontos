import { ActionCommitLookup, resolveActionChangeCommit } from '@app/core-runtime';
import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { decodeActionEndpointHeaders } from '@app/core-runtime/http/action-runner';
import { makeMicroverticalHttpPrincipalAuthentication } from '@app/core-runtime/http/principal-authentication';
import { bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import {
  OwnChangeCommitAuthenticationProblemSchema,
  OwnChangeCommitInvalidProblemSchema,
  OwnChangeCommitNotFoundProblemSchema,
  OwnChangeCommitUnavailableProblemSchema,
} from '@app/privacy-contracts/own-consent';
import type { OwnChangeLookup } from '@app/privacy-contracts/own-consent';
import { Effect, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import type { HttpServerRequest } from 'effect/http';
import { Option, Redacted } from 'effect';

import { privacyApi } from '../shared/api.ts';
import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';
import { ownConsentWithdrawAction } from '../src/actions/own-consent-withdraw.action.ts';
import { ACTION_GATEWAY_AUDIENCE, ActionPrincipalInvalidErrorSchema } from './auth/action-principal.ts';

const principalVerifier = bindGatewayPrincipalVerifier(ACTION_GATEWAY_AUDIENCE, ultramodernApiMarker);

const type = 'https://ontos.dev/problems/own-change-commit';
const invalid = () =>
  OwnChangeCommitInvalidProblemSchema.make({
    detail: 'The change to look up is invalid.',
    status: 400,
    title: 'Invalid request',
    type,
  });
const authentication = () =>
  OwnChangeCommitAuthenticationProblemSchema.make({
    detail: 'The customer is not authenticated.',
    status: 401,
    title: 'Authentication required',
    type,
  });
const notFound = () =>
  OwnChangeCommitNotFoundProblemSchema.make({
    detail: 'No such change was found.',
    status: 404,
    title: 'Change not found',
    type,
  });
const unavailable = () =>
  OwnChangeCommitUnavailableProblemSchema.make({
    detail: 'The change state cannot be read now.',
    retryable: true,
    status: 503,
    title: 'Change state unavailable',
    type,
  });
/*
 * A route that reads an assertion itself is not behind Core's gate, so it applies that gate's rule for an entrypoint
 * declaring no `accessActor`: no calling module may ask it (ADR-0034). A delegated assertion is not spent.
 */
const authenticateCustomer = makeMicroverticalHttpPrincipalAuthentication(
  (authorization: Redacted.Redacted<string | undefined>) =>
    principalVerifier.verifyAssertionClaims(authorization).pipe(
      Effect.filterOrFail(
        ({ actor, tokenUse }) => actor === undefined && tokenUse === undefined,
        () => ActionPrincipalInvalidErrorSchema.make({ reason: 'This assertion does not authenticate this route' }),
      ),
      Effect.andThen(
        GatewayAssertionRedemptionService.pipe(
          Effect.flatMap((redemption) => principalVerifier.verifyAndRedeem(authorization, { redemption })),
        ),
      ),
    ),
);

/** Reads the customer's own invocation through Core; it never dispatches an Action. */
const resolve = Effect.fn('OwnChangeCommitServer.resolve')(function* resolveOwnChange(
  lookup: OwnChangeLookup,
  request: HttpServerRequest.HttpServerRequest,
) {
  const { idempotencyKey } = yield* decodeActionEndpointHeaders(request.headers).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(invalid())),
  );
  const principal = yield* authenticateCustomer(Redacted.make(request.headers['authorization']), {
    authentication,
    unavailable,
  });
  // Installed beside the Action runtime; without one the state is unknown, never "not found".
  const lookupService = yield* Effect.serviceOption(ActionCommitLookup);
  if (Option.isNone(lookupService)) {
    return yield* Effect.fail(unavailable());
  }
  return yield* resolveActionChangeCommit({
    action: ownConsentWithdrawAction.descriptor,
    idempotencyKey,
    payload: lookup.payload,
    principal,
  }).pipe(
    Effect.provideService(ActionCommitLookup, lookupService.value),
    Effect.catchTags({
      ActionCommitIndeterminate: () => Effect.fail(unavailable()),
      ActionInvocationNotFound: () => Effect.fail(notFound()),
      ActionInvocationPersistenceError: () => Effect.fail(unavailable()),
      ActionPayloadValidationError: () => Effect.fail(invalid()),
      ActionTrustedContextValidationError: () => Effect.fail(authentication()),
    }),
  );
});

export const ownChangeCommitApiLive = HttpApiBuilder.group(privacyApi, 'ownChangeCommit', (handlers) =>
  handlers.handle('resolve', ({ payload, request }) => resolve(payload, request)),
);
