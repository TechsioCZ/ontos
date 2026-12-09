import type { PortalAuthIssuanceSourceRequest } from '@app/portal-auth-contracts/portal-auth-issuance-source';
import type { PortalAuthProtectedReleaseRequest } from '@app/portal-auth-contracts/portal-auth-protected-release';
import type { CounterpartyInvitationAssessmentRequest } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import type { CounterpartyInvitationReleaseRequest } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import type { OwnerAsk } from '../handoff/requirement-keys.ts';
import type { OwnerCall } from './owner-call.ts';

/** The topology app that serves the Portal Auth and the Counterparty invitation owner Reads. */
const CUSTOMER_CONTEXT_AUDIENCE = 'commerce-customer-context';

/** A fresh delegated assertion for ONE question to Customer Context, under the authority of the operation in progress. */
export const delegatedToCustomerContext = (
  crypto: SecureRandom.SecureRandom['Service'],
  call: OwnerCall,
  question: {
    readonly ask: OwnerAsk;
    readonly declarationKey: string;
    readonly decodedRequest:
      | CounterpartyInvitationAssessmentRequest
      | CounterpartyInvitationReleaseRequest
      | PortalAuthIssuanceSourceRequest
      | PortalAuthProtectedReleaseRequest;
  },
) =>
  acquireDelegatedGatewayContext(
    {
      audience: CUSTOMER_CONTEXT_AUDIENCE,
      callingAppId: 'communications',
      legalEntityScope: 'subject',
      requestCorrelation: call.correlation(),
      subject: call.subjectFor(question),
    },
    crypto,
  ).pipe(
    Effect.map(({ apiBaseUrl, authorization, compositionRevision }) => ({
      authorization,
      options: { baseUrl: new URL(apiBaseUrl), compositionRevision },
    })),
  );
