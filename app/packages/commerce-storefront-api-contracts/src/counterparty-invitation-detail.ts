/**
 * One invitation of a Counterparty with the delivery its owner recorded for the invitation's newest message (D21 #326
 * read, D22 #1405 outcome), as the storefront reads it after the answer of a create or a new delivery.
 *
 * It is its own group, apart from the invitation changes in `counterparty-invitation.ts`: the edge declares one access
 * class for every ingress (`write` for a customer change, `read` otherwise), so a read cannot share a group with them.
 * The answer's shapes and rules are the ones stated there; `PROVIDER_ACCEPTED` is the provider taking the message over
 * and no state states a final delivery.
 */
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  INVITATION_READ,
  StorefrontCounterpartyInvitationParamsSchema,
  StorefrontCounterpartyInvitationQuerySchema,
  StorefrontCounterpartyInvitationReadResponseSchema,
} from './counterparty-invitation.ts';
import {
  counterparty,
  COUNTERPARTY_PERMISSION_CATALOG,
  composed,
  CUSTOMER_CONTEXT,
  customerRead,
} from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontVersionedReadSuccess } from './request-headers.ts';

const counterpartyInvitationDetailEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId', {
    error: storefrontProblemSchemas,
    params: StorefrontCounterpartyInvitationParamsSchema,
    query: StorefrontCounterpartyInvitationQuerySchema,
    success: storefrontVersionedReadSuccess(StorefrontCounterpartyInvitationReadResponseSchema),
  }),
] as const;

export const CounterpartyInvitationDetailChannelApi = HttpApi.make('CounterpartyInvitationDetailChannelApi').add(
  HttpApiGroup.make('counterparty-invitation-detail')
    .add(...counterpartyInvitationDetailEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(counterpartyInvitationDetailEndpoints, {
        read: customerRead({
          audience: counterparty,
          ownerIssues: [COUNTERPARTY_PERMISSION_CATALOG],
          ownerOperations: [INVITATION_READ],
          permission: `${CUSTOMER_CONTEXT}.counterparty-access-invitation.read; Counterparty permission counterparty.access.read for the Counterparty in the invitation's scope`,
          positive: [composed('invitations', 'ACT-06')],
          profile: false,
          purpose: `The invitation named by the path, in the scope named by \`scope\`, with the delivery the owner recorded for its newest message, so that a storefront can observe it after the answer of a create or a new delivery. \`ETag\` is the invitation's revision for the \`If-Match\` of a new delivery or a revoke; it is not a validator of \`delivery\`, which changes while the revision stays (the owner records the outcome of the message later), so the answer must not be cached by it. \`delivery\` is the current state of the owner's record of the newest message: an invitation whose newest message has no recorded outcome is \`NOT_OBSERVED\`, and so is one whose message could not be staged (the owner's own failed staging state is not stated apart). The read needs \`counterparty.access.read\`, which \`counterparty.access.manage\` does not imply. An invitation of another Counterparty or scope, or one that does not exist, is CUSTOMER_DATA_NOT_FOUND. The answer carries the INVITATION_DELIVERY_UNCONFIRMED notice: \`PROVIDER_ACCEPTED\` is the provider taking the message over and no state states a final delivery, because the owner records no provider delivery evidence. The invitation secret, the recipient, the inviter and the reason are never in the answer.`,
        }),
      }),
    ),
);
