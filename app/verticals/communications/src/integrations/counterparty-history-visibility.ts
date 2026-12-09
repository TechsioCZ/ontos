import type { CommunicationRequestScope } from '@app/communications-contracts/communication-request';
import type { OperationalScope } from '@app/core-runtime';
import { COUNTERPARTY_INVITATION_COMMUNICATION as INVITATION } from '@app/counterparty-invitation-contracts/counterparty-invitation-communication';
import { CounterpartyInvitationHistoryVisibilityRequestSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-history-visibility';
import type {
  CounterpartyInvitationHistoryVisibilityRequest,
  CounterpartyInvitationHistoryVisibilityResponse,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-history-visibility';
import { executeCounterpartyInvitationHistoryVisibilityWithAuthorization } from '@app/counterparty-invitation-contracts/counterparty-invitation-history-visibility/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Layer, Option, Schema } from 'effect';
import type { Duration } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { SourceScopeVisibility } from '../domain/access/source-visibility.ts';
import type { SourceVisibility, SourceVisibilityQuery } from '../domain/access/source-visibility.ts';
import { SourceScopeVisibilityUnavailable } from '../domain/access/source-visibility-errors.ts';
import { containDefect } from '../domain/handoff/defect-containment.ts';

/**
 * The source-owner visibility of a Counterparty scope (#1405 AC-09, #1409 ACC-02, HR-42). A company-scoped invitation
 * message names the Counterparty (Party Registry's reference) and, for a Storefront invitation, the invitation owner's
 * Storefront. Who may see facts about that Counterparty is decided by Customer Context, which owns Counterparty Commerce
 * Access: it publishes `counterparty-invitation-history-visibility`, and Communications asks it at EVERY history Read, as
 * the reading person (their own delegated assertion), so the owner answers for exactly that caller in exactly the
 * verified Tenant and Legal Entity of the Read. Nothing is remembered between Reads.
 *
 * - the owner answers `VISIBLE` or `NOT_VISIBLE`; its refusal of the caller (the forbidden problem) is `NOT_VISIBLE`;
 * - any other failure, a late answer or a defect of the call is `OWNER_UNAVAILABLE`, never an answer;
 * - a scope this owner does not answer for (a profile, a Counterparty of another registry, a Storefront that is not the
 *   invitation owner's) is `NOT_COMPOSED`: no source owner publishes its visibility, so nothing is shown on a guess.
 */

const PARTY_REGISTRY_MODULE = 'party.registry';
const PARTY_REGISTRY_COUNTERPARTY = 'party.registry.counterparty';
/** The topology app that serves the Customer Context Reads. */
const CUSTOMER_CONTEXT_AUDIENCE = 'commerce-customer-context';

/** A failed call to the owner: a published problem with its status, or any other failure to answer. */
type VisibilityCallFailure = Error | { readonly status: number };

/** How ONE question reaches the owner's Read; the only part a composition replaces. */
export type CounterpartyHistoryVisibilityTransport = (
  request: CounterpartyInvitationHistoryVisibilityRequest,
  caller: OperationalScope,
) => Effect.Effect<CounterpartyInvitationHistoryVisibilityResponse, VisibilityCallFailure>;

export interface CounterpartyHistoryVisibilitySettings {
  readonly checkTimeout: Duration.Input;
}

const decodeRequest = Schema.decodeUnknownOption(CounterpartyInvitationHistoryVisibilityRequestSchema, {
  onExcessProperty: 'error',
});
/** The owner's refusal of THIS caller: the one failure that is an answer. */
const isCallerRefused = Schema.is(Schema.TaggedStruct('CounterpartyInvitationHistoryVisibilityForbiddenProblem', {}));

const notComposed = () => new SourceScopeVisibilityUnavailable({ reason: 'NOT_COMPOSED' });
const ownerUnavailable = () => new SourceScopeVisibilityUnavailable({ reason: 'OWNER_UNAVAILABLE' });

/**
 * The owner's question for a scope, or none when the scope is not a Counterparty scope this owner answers for. A scope
 * that names a profile is never answered by the Counterparty rule.
 */
export const counterpartyVisibilityQuestionOf = (
  scope: CommunicationRequestScope,
): Option.Option<CounterpartyInvitationHistoryVisibilityRequest> => {
  const { counterpartyRef, profileRef, storefrontRef } = scope;
  if (
    profileRef !== undefined ||
    counterpartyRef === undefined ||
    counterpartyRef.moduleId !== PARTY_REGISTRY_MODULE ||
    counterpartyRef.resourceType !== PARTY_REGISTRY_COUNTERPARTY
  ) {
    return Option.none();
  }
  if (storefrontRef === undefined) {
    return decodeRequest({ counterpartyId: counterpartyRef.resourceId });
  }
  if (
    storefrontRef.moduleId !== INVITATION.sourceModule ||
    storefrontRef.resourceType !== INVITATION.storefrontResourceType
  ) {
    return Option.none();
  }
  return decodeRequest({ counterpartyId: counterpartyRef.resourceId, storefrontId: storefrontRef.resourceId });
};

/** The visibility port over a transport to the owner's Read: the real question, the real reading of the answer. */
export const counterpartySourceScopeVisibilityOver = (
  settings: CounterpartyHistoryVisibilitySettings,
  transport: CounterpartyHistoryVisibilityTransport,
) =>
  Layer.succeed(SourceScopeVisibility, {
    check: Effect.fn('CommunicationsCounterpartyHistoryVisibility.check')(function* check(
      query: SourceVisibilityQuery,
    ) {
      const question = counterpartyVisibilityQuestionOf(query.scope);
      if (Option.isNone(question)) {
        return yield* notComposed();
      }
      return yield* transport(question.value, query.caller).pipe(
        Effect.map(({ visibility }): SourceVisibility => visibility),
        Effect.catch((error) =>
          isCallerRefused(error) ? Effect.succeed<SourceVisibility>('NOT_VISIBLE') : Effect.fail(ownerUnavailable()),
        ),
        Effect.timeoutOrElse({ duration: settings.checkTimeout, orElse: () => Effect.fail(ownerUnavailable()) }),
        containDefect('SOURCE_OWNER_DEFECT', ownerUnavailable),
      );
    }),
  });

/** The owner's published Read through its generated client, with a fresh delegated assertion OF THE READER each time. */
export const counterpartyHistoryVisibilityTransportLive =
  (crypto: SecureRandom.SecureRandom['Service']): CounterpartyHistoryVisibilityTransport =>
  (request, caller) =>
    acquireDelegatedGatewayContext(
      {
        audience: CUSTOMER_CONTEXT_AUDIENCE,
        callingAppId: 'communications',
        legalEntityScope: 'subject',
        requestCorrelation: caller.correlationId,
        subject: { _tag: 'Assertion', scope: caller },
      },
      crypto,
    ).pipe(
      Effect.flatMap(({ apiBaseUrl, authorization, compositionRevision }) =>
        executeCounterpartyInvitationHistoryVisibilityWithAuthorization(request, authorization, caller.correlationId, {
          baseUrl: new URL(apiBaseUrl),
          compositionRevision,
        }),
      ),
    );

/** The production port, bounded by the given deadline. */
export const counterpartySourceScopeVisibilityLive = (settings: CounterpartyHistoryVisibilitySettings) =>
  Layer.unwrap(
    Effect.gen(function* counterpartySourceScopeVisibility() {
      const crypto = yield* SecureRandom.SecureRandom;
      return counterpartySourceScopeVisibilityOver(settings, counterpartyHistoryVisibilityTransportLive(crypto));
    }),
  );
