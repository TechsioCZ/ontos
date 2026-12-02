/**
 * The consumer view of the governed Read `commerce.customer-context.api.customer-change-commit`: what happened to a
 * saved address or Counterparty access change the customer sent and got no answer for (#1423). The caller states the
 * change again with its Idempotency-Key: only the same Tenant, company, customer Principal, Action and content is
 * found, anything else is not found. Nothing is dispatched.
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

/** The bound owners apply to the header the change was sent under. */
const idempotencyKeyText = Schema.String.check(Schema.isPattern(/^\P{Cc}{1,200}$/u));
const IdempotencyKeySchema = idempotencyKeyText.pipe(
  Schema.brand('IdempotencyKey'),
  Schema.decodeTo(idempotencyKeyText),
);

/** The change as it was sent, with the Idempotency-Key it was sent under. */
export const CustomerChangeCommitRequestViewSchema = Schema.Struct({
  change: CustomerChangeLookupSchema,
  idempotencyKey: IdempotencyKeySchema,
});

const invocationId = Schema.String.pipe(Schema.brand('ActionInvocationId'), Schema.decodeTo(Schema.String));

/** `OPEN`: no commit is recorded yet and the same request may be sent again under the same key. `REJECTED`: refused, nothing changed. */
export const CustomerChangeCommitViewSchema = Schema.Struct({
  invocationId: Schema.optionalKey(invocationId),
  state: Schema.Literals(['COMMITTED', 'OPEN', 'REJECTED']),
});

export const CustomerChangeCommitViewApi = HttpApi.make('CustomerChangeCommitApi').add(
  HttpApiGroup.make('customerChangeCommit').add(
    HttpApiEndpoint.post('execute', '/reads/customer-change-commit', {
      error: [
        makeProblemDetailsSchema('CustomerChangeCommitInvalidProblem', 400),
        makeProblemDetailsSchema('CustomerChangeCommitAuthenticationProblem', 401),
        makeProblemDetailsSchema('CustomerChangeCommitForbiddenProblem', 403),
        makeProblemDetailsSchema('CustomerChangeCommitNotFoundProblem', 404),
        makeProblemDetailsSchema('CustomerChangeCommitPolicyConflictProblem', 409),
        makeProblemDetailsSchema('CustomerChangeCommitPolicyProblem', 422),
        makeRetryableProblemDetailsSchema('CustomerChangeCommitUnavailableProblem', 503),
        makeProblemDetailsSchema('CustomerChangeCommitInternalProblem', 500),
      ],
      payload: CustomerChangeCommitRequestViewSchema,
      success: CustomerChangeCommitViewSchema,
    }),
  ),
);
