import type { CatalogDocumentDisclosureRequest } from '@app/catalog-customer-product-contracts/catalog-document-disclosure';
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

interface OwnerQuestion {
  readonly ask: OwnerAsk;
  readonly declarationKey: string;
  readonly decodedRequest:
    | CatalogDocumentDisclosureRequest
    | CounterpartyInvitationAssessmentRequest
    | CounterpartyInvitationReleaseRequest
    | PortalAuthIssuanceSourceRequest
    | PortalAuthProtectedReleaseRequest;
}

/** A fresh delegated assertion for ONE question to one owner, under the authority of the operation in progress. */
export const delegatedTo = (
  audience: string,
  crypto: SecureRandom.SecureRandom['Service'],
  call: OwnerCall,
  question: OwnerQuestion,
) =>
  acquireDelegatedGatewayContext(
    {
      audience,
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

/** One question to Customer Context. */
export const delegatedToCustomerContext = (
  crypto: SecureRandom.SecureRandom['Service'],
  call: OwnerCall,
  question: OwnerQuestion,
) => delegatedTo(CUSTOMER_CONTEXT_AUDIENCE, crypto, call, question);
