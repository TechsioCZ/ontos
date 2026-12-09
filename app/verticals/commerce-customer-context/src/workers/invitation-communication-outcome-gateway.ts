import type { CommunicationOutcomeFeed } from '@app/communications-contracts/communication-history';
import type { CommunicationOutcomeFeedRequest } from '@app/communications-contracts/communication-outcome-feed';
import { executeCommunicationOutcomeFeedWithAuthorization } from '@app/communications-contracts/communication-outcome-feed/client';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Config, Context, Effect, Layer } from 'effect';
import type { Option } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import {
  GatewayHttpUrlSchema,
  PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES,
} from '../portal-auth/communications/relay-configuration.ts';
import { INVITATION_OUTCOME_REQUIREMENT } from '../portal-auth/communications/requirement-keys.ts';
import { InvitationCommunicationOutcomeUnavailable } from './invitation-communication-outcome-unavailable.ts';

const COMMUNICATIONS_AUDIENCE = 'communications';
const FEED_DECLARATION_KEY = 'communications.core.communication-outcome-feed.read';

/**
 * How the invitation outcome observer asks the public `communication-outcome-feed` Read (#1405 INV-COM-12, HR-12): inside its
 * own genuine Core delivery it acquires a fresh registered-workload assertion for the Read, for the invitation's own company,
 * and asks about exactly one request. The Shell seals this module as the verified caller, which is the only source whose
 * requests the Read answers about. A registration, route or company the Shell cannot prove is a refusal, never an answer.
 */
export interface InvitationCommunicationOutcomeGatewayService {
  readonly ask: (
    question: CommunicationOutcomeFeedRequest,
    legalEntityId: string,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<Option.Option<CommunicationOutcomeFeed>, InvitationCommunicationOutcomeUnavailable>;
}

export class InvitationCommunicationOutcomeGateway extends Context.Service<
  InvitationCommunicationOutcomeGateway,
  InvitationCommunicationOutcomeGatewayService
>()(
  '@app/commerce-customer-context/workers/invitation-communication-outcome-gateway/InvitationCommunicationOutcomeGateway',
) {}

const unavailable = (cause: unknown) =>
  withSafeCause(new InvitationCommunicationOutcomeUnavailable({ reason: 'OUTCOME_UNAVAILABLE' }), cause);

const makeGateway = (
  baseUrl: URL,
  crypto: SecureRandom.SecureRandom['Service'],
): InvitationCommunicationOutcomeGatewayService => ({
  ask: Effect.fn('InvitationCommunicationOutcomeGateway.ask')(function* ask(question, legalEntityId, context) {
    const requestCorrelation = context.correlationId ?? context.messageId;
    const issued = yield* acquireDelegatedGatewayContext(
      {
        audience: COMMUNICATIONS_AUDIENCE,
        callingAppId: 'commerce-customer-context',
        legalEntityScope: 'subject',
        requestCorrelation,
        subject: {
          _tag: 'RegisteredWorkload' as const,
          context,
          declarationKey: FEED_DECLARATION_KEY,
          legalEntityId,
          operationRequirementKey: INVITATION_OUTCOME_REQUIREMENT.key,
        },
      },
      crypto,
    ).pipe(Effect.mapError(unavailable));
    return yield* executeCommunicationOutcomeFeedWithAuthorization(question, issued.authorization, requestCorrelation, {
      baseUrl,
      compositionRevision: context.compositionRevision,
    }).pipe(Effect.mapError(unavailable));
  }),
});

const configuration = Config.schema(
  GatewayHttpUrlSchema,
  PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES.communicationsBaseUrl,
);

/** The gateway of this deployment; without a configured Communications origin every ask is unavailable. */
export const InvitationCommunicationOutcomeGatewayLive = Layer.effect(
  InvitationCommunicationOutcomeGateway,
  Effect.gen(function* invitationCommunicationOutcomeGatewayLayer() {
    const crypto = yield* SecureRandom.SecureRandom;
    return yield* configuration.pipe(
      Effect.match({
        onFailure: (cause): InvitationCommunicationOutcomeGatewayService => ({
          ask: () =>
            Effect.fail(
              withSafeCause(new InvitationCommunicationOutcomeUnavailable({ reason: 'NOT_CONFIGURED' }), cause),
            ),
        }),
        onSuccess: (baseUrl) => makeGateway(baseUrl, crypto),
      }),
    );
  }),
);
