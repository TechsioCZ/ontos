/**
 * What happened to a saved address or Counterparty access change the customer sent and got no answer for (#1423). The
 * caller states the change again, with its Idempotency-Key: only the same Tenant, company, customer Principal, Action
 * and content is found, anything else is not found. Nothing is dispatched.
 */
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  GrantCounterpartyAccessViewRequestSchema,
  RevokeCounterpartyAccessViewRequestSchema,
} from './counterparty-access.ts';
import {
  AddSavedAddressViewRequestSchema,
  ClearAddressDefaultViewRequestSchema,
  RemoveSavedAddressViewRequestSchema,
  SetAddressDefaultViewRequestSchema,
  UpdateSavedAddressViewRequestSchema,
} from './retail-address-changes.ts';

const sent = <const Action extends string, Payload extends Schema.Top>(action: Action, payload: Payload) =>
  Schema.Struct({ action: Schema.Literal(action), payload });

/** Exactly the Actions a channel forwards, each with its own published payload view. */
export const CustomerChangeLookupSchema = Schema.Union([
  sent('add-saved-address', AddSavedAddressViewRequestSchema),
  sent('update-saved-address', UpdateSavedAddressViewRequestSchema),
  sent('remove-saved-address', RemoveSavedAddressViewRequestSchema),
  sent('set-default-billing-address', SetAddressDefaultViewRequestSchema),
  sent('set-default-delivery-destination', SetAddressDefaultViewRequestSchema),
  sent('clear-default-billing-address', ClearAddressDefaultViewRequestSchema),
  sent('clear-default-delivery-destination', ClearAddressDefaultViewRequestSchema),
  sent('grant-counterparty-commerce-access', GrantCounterpartyAccessViewRequestSchema),
  sent('revoke-counterparty-commerce-access', RevokeCounterpartyAccessViewRequestSchema),
]);
export type CustomerChangeLookup = typeof CustomerChangeLookupSchema.Type;

const invocationId = Schema.String.pipe(Schema.brand('ActionInvocationId'), Schema.decodeTo(Schema.String));

/** `OPEN`: nothing is committed and the same request may be sent again. `REJECTED`: refused, nothing changed. */
export const CustomerChangeCommitViewSchema = Schema.Struct({
  invocationId: Schema.optionalKey(invocationId),
  state: Schema.Literals(['COMMITTED', 'OPEN', 'REJECTED']),
});

export const CustomerChangeCommitInvalidProblemSchema = makeProblemDetailsSchema(
  'CustomerChangeCommitInvalidProblem',
  400,
);
export const CustomerChangeCommitAuthenticationProblemSchema = makeProblemDetailsSchema(
  'CustomerChangeCommitAuthenticationProblem',
  401,
);
export const CustomerChangeCommitNotFoundProblemSchema = makeProblemDetailsSchema(
  'CustomerChangeCommitNotFoundProblem',
  404,
);
export const CustomerChangeCommitUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'CustomerChangeCommitUnavailableProblem',
  503,
);

/** The one description of the endpoint; the owner declares its served API from it and the consumer its client. */
export const customerChangeCommitEndpoint = {
  error: [
    CustomerChangeCommitInvalidProblemSchema,
    CustomerChangeCommitAuthenticationProblemSchema,
    CustomerChangeCommitNotFoundProblemSchema,
    CustomerChangeCommitUnavailableProblemSchema,
  ],
  payload: CustomerChangeLookupSchema,
  success: CustomerChangeCommitViewSchema,
};
export const CUSTOMER_CHANGE_COMMIT_PATH = '/commerce-customer-context/customer-change-commits/resolve';

export const CustomerChangeCommitViewApi = HttpApi.make('CustomerChangeCommitApi').add(
  HttpApiGroup.make('customerChangeCommit').add(
    HttpApiEndpoint.post('resolve', CUSTOMER_CHANGE_COMMIT_PATH, customerChangeCommitEndpoint),
  ),
);
