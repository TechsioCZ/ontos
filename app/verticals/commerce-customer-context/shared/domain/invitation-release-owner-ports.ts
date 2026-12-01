import { Context } from 'effect';
import type { Effect, Option, Redacted } from 'effect';
import type { OperationalScope } from '@app/core-runtime';
import type { CounterpartyAccessUnavailable } from './counterparty-access-unavailable.ts';

export interface InvitationOwnerScope {
  readonly counterpartyResourceId: string;
  readonly legalEntityId: string;
  readonly storefrontResourceId: string | null;
  readonly tenantId: string;
}

/**
 * The three owner facts a released invitation message needs that this module does not hold itself (#1663): the Party
 * Registry's original address, and the deployment's company display name and claim-link template
 * (`src/integrations/invitation-message-facts.ts`). A fact that is not supplied leaves the invitation Reads unavailable
 * (or the name `MISSING`) and releases nothing. None is ever guessed from another value.
 */
export interface CounterpartyInvitationMessageFactsService {
  /** The name approved for the inviting company in this scope; none when no name is approved. */
  readonly approvedCompanyName: (
    scope: InvitationOwnerScope,
  ) => Effect.Effect<Option.Option<string>, CounterpartyAccessUnavailable>;
  /** The link through which the recipient presents the proof. Its base address and form belong to the deployment. */
  readonly claimLink: (
    claim: InvitationOwnerScope & {
      readonly invitationId: string;
      readonly proof: Redacted.Redacted;
      readonly proofReference: string;
    },
  ) => Effect.Effect<Redacted.Redacted, CounterpartyAccessUnavailable>;
  /**
   * The address the ORIGINAL delivery binding of the invitation stands for. Never a later contact of the invitee. It MUST
   * fail for a contact point that was revoked or replaced: the release judges the invitation, not whether the original
   * address still is the recipient's. `operation` is the Read that asks, under whose authority another owner is asked.
   */
  readonly originalAddress: (
    binding: InvitationOwnerScope & {
      readonly deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY';
      readonly deliveryReference: string;
      readonly operation: OperationalScope;
    },
  ) => Effect.Effect<Redacted.Redacted, CounterpartyAccessUnavailable>;
}

export class CounterpartyInvitationMessageFacts extends Context.Service<
  CounterpartyInvitationMessageFacts,
  CounterpartyInvitationMessageFactsService
>()('@app/commerce-customer-context/shared/domain/invitation-release-owner-ports/CounterpartyInvitationMessageFacts') {}
