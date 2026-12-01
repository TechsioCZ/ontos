import { ActionCommitLookup, resolveActionChangeCommit } from '@app/core-runtime';
import { decodeActionEndpointHeaders } from '@app/core-runtime/http/action-runner';
import {
  CustomerChangeCommitAuthenticationProblemSchema,
  CustomerChangeCommitInvalidProblemSchema,
  CustomerChangeCommitNotFoundProblemSchema,
  CustomerChangeCommitUnavailableProblemSchema,
} from '@app/commerce-customer-context-contracts/customer-change-commits';
import type { CustomerChangeLookup } from '@app/commerce-customer-context-contracts/customer-change-commits';
import { Effect, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import type { HttpServerRequest } from 'effect/http';
import { Option, Redacted } from 'effect';

import { commerceCustomerContextApi } from '../shared/api.ts';
import { addSavedAddressAction } from '../src/actions/add-saved-address.action.ts';
import { clearDefaultBillingAddressAction } from '../src/actions/clear-default-billing-address.action.ts';
import { clearDefaultDeliveryDestinationAction } from '../src/actions/clear-default-delivery-destination.action.ts';
import { grantCounterpartyCommerceAccessAction } from '../src/actions/grant-counterparty-commerce-access.action.ts';
import { removeSavedAddressAction } from '../src/actions/remove-saved-address.action.ts';
import { revokeCounterpartyCommerceAccessAction } from '../src/actions/revoke-counterparty-commerce-access.action.ts';
import { setDefaultBillingAddressAction } from '../src/actions/set-default-billing-address.action.ts';
import { setDefaultDeliveryDestinationAction } from '../src/actions/set-default-delivery-destination.action.ts';
import { updateSavedAddressAction } from '../src/actions/update-saved-address.action.ts';
import { authenticateDirectOperationPrincipal } from './auth/action-principal.ts';

/** The one Action each published change is recorded under; nothing else can be asked about. */
const changeActions = {
  'add-saved-address': addSavedAddressAction.descriptor,
  'clear-default-billing-address': clearDefaultBillingAddressAction.descriptor,
  'clear-default-delivery-destination': clearDefaultDeliveryDestinationAction.descriptor,
  'grant-counterparty-commerce-access': grantCounterpartyCommerceAccessAction.descriptor,
  'remove-saved-address': removeSavedAddressAction.descriptor,
  'revoke-counterparty-commerce-access': revokeCounterpartyCommerceAccessAction.descriptor,
  'set-default-billing-address': setDefaultBillingAddressAction.descriptor,
  'set-default-delivery-destination': setDefaultDeliveryDestinationAction.descriptor,
  'update-saved-address': updateSavedAddressAction.descriptor,
} as const;

const type = 'https://ontos.dev/problems/customer-change-commit';
const invalid = () =>
  CustomerChangeCommitInvalidProblemSchema.make({
    detail: 'The change to look up is invalid.',
    status: 400,
    title: 'Invalid request',
    type,
  });
const authentication = () =>
  CustomerChangeCommitAuthenticationProblemSchema.make({
    detail: 'The customer is not authenticated.',
    status: 401,
    title: 'Authentication required',
    type,
  });
const notFound = () =>
  CustomerChangeCommitNotFoundProblemSchema.make({
    detail: 'No such change was found.',
    status: 404,
    title: 'Change not found',
    type,
  });
const unavailable = () =>
  CustomerChangeCommitUnavailableProblemSchema.make({
    detail: 'The change state cannot be read now.',
    retryable: true,
    status: 503,
    title: 'Change state unavailable',
    type,
  });

/** Reads the caller's own invocation through Core; it never dispatches an Action. */
const resolve = Effect.fn('CustomerChangeCommitServer.resolve')(function* resolveCustomerChange(
  lookup: CustomerChangeLookup,
  request: HttpServerRequest.HttpServerRequest,
) {
  const { idempotencyKey } = yield* decodeActionEndpointHeaders(request.headers).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(invalid())),
  );
  // Only the customer's own assertion: no calling module may ask on someone's behalf.
  const principal = yield* authenticateDirectOperationPrincipal(Redacted.make(request.headers['authorization']), {
    authentication,
    unavailable,
  });
  // Installed beside the Action runtime; without one the state is unknown, never "not found".
  const lookupService = yield* Effect.serviceOption(ActionCommitLookup);
  if (Option.isNone(lookupService)) {
    return yield* Effect.fail(unavailable());
  }
  return yield* resolveActionChangeCommit({
    action: changeActions[lookup.action],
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

export const customerChangeCommitApiLive = HttpApiBuilder.group(
  commerceCustomerContextApi,
  'customerChangeCommit',
  (handlers) => handlers.handle('resolve', ({ payload, request }) => resolve(payload, request)),
);
