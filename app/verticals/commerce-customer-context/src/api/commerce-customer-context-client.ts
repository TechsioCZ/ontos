import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import type {
  HttpClientError,
  HttpApi,
  HttpApiClient,
  HttpApiGroup,
  Schema,
} from '@modern-js/bff-effect/effect-client';

import {
  commerceCustomerContextApiContract,
  commerceCustomerContextApi,
  commerceCustomerContextOperationContexts,
} from '../../shared/api.ts';
import type { OperationContext, CommerceCustomerContextReadiness } from '../../shared/api.ts';

export { Effect } from '@modern-js/bff-effect/effect-client';
// <generated-action-http-client-exports>
export * from './add-saved-address-action-client.ts';
export * from './administer-purchase-currency-policy-action-client.ts';
export * from './admit-customer-group-membership-snapshot-action-client.ts';
export * from './apply-customer-group-membership-source-action-client.ts';
export * from './archive-customer-group-action-client.ts';
export * from './archive-customer-profile-action-client.ts';
export * from './assign-consent-portal-roles-action-client.ts';
export * from './assign-counterparty-price-group-action-client.ts';
export * from './assign-customer-group-action-client.ts';
export * from './assign-customer-price-group-action-client.ts';
export * from './attribute-guest-retail-customer-action-client.ts';
export * from './bind-retail-portal-profile-action-client.ts';
export * from './bootstrap-counterparty-access-administrator-action-client.ts';
export * from './change-counterparty-purchase-limit-action-client.ts';
export * from './change-customer-payment-terms-action-client.ts';
export * from './change-customer-profile-ico-action-client.ts';
export * from './change-organization-customer-profile-ico-action-client.ts';
export * from './change-principal-purchase-limit-override-action-client.ts';
export * from './change-retail-payment-term-preference-action-client.ts';
export * from './claim-counterparty-access-invitation-action-client.ts';
export * from './claim-portal-enrollment-transition-action-client.ts';
export * from './clear-default-billing-address-action-client.ts';
export * from './clear-default-delivery-destination-action-client.ts';
export * from './complete-purchase-proposal-basis-action-client.ts';
export * from './configure-customer-source-route-action-client.ts';
export * from './consume-order-purchase-approval-action-client.ts';
export * from './consume-purchase-approval-action-client.ts';
export * from './create-approval-hierarchy-action-client.ts';
export * from './create-counterparty-access-invitation-action-client.ts';
export * from './create-counterparty-purchasing-profile-action-client.ts';
export * from './create-counterparty-purchasing-profiles-bulk-action-client.ts';
export * from './create-customer-group-action-client.ts';
export * from './create-purchase-proposal-revision-action-client.ts';
export * from './decide-purchase-approval-request-action-client.ts';
export * from './end-reconciliation-address-facts-action-client.ts';
export * from './end-reconciliation-payment-term-action-client.ts';
export * from './ensure-retail-customer-profile-action-client.ts';
export * from './ensure-retail-customer-profiles-bulk-action-client.ts';
export * from './execute-privacy-measure-action-client.ts';
export * from './grant-counterparty-commerce-access-action-client.ts';
export * from './grant-retail-portal-permission-action-client.ts';
export * from './migrate-counterparty-price-group-action-client.ts';
export * from './migrate-customer-price-group-action-client.ts';
export * from './migrate-customer-profile-ico-action-client.ts';
export * from './migrate-organization-customer-profile-ico-action-client.ts';
export * from './open-profile-reconciliation-action-client.ts';
export * from './prepare-purchase-proposal-basis-action-client.ts';
export * from './reactivate-customer-group-action-client.ts';
export * from './reactivate-customer-profile-action-client.ts';
export * from './record-address-book-reconciliation-decision-action-client.ts';
export * from './record-portal-enrollment-outcome-action-client.ts';
export * from './recover-retail-portal-profile-binding-action-client.ts';
export * from './relay-counterparty-invitation-communication-action-client.ts';
export * from './relay-portal-auth-communication-request-action-client.ts';
export * from './remove-counterparty-price-group-action-client.ts';
export * from './remove-customer-group-action-client.ts';
export * from './remove-customer-payment-term-action-client.ts';
export * from './remove-customer-price-group-action-client.ts';
export * from './remove-saved-address-action-client.ts';
export * from './repeat-counterparty-order-action-client.ts';
export * from './repeat-retail-order-action-client.ts';
export * from './reroute-purchase-approval-request-action-client.ts';
export * from './resend-counterparty-access-invitation-action-client.ts';
export * from './reserve-market-retirement-action-client.ts';
export * from './reserve-payment-term-retirement-action-client.ts';
export * from './resolve-profile-reconciliation-action-client.ts';
export * from './retire-reconciliation-retail-bindings-action-client.ts';
export * from './revalidate-order-purchase-approval-action-client.ts';
export * from './revalidate-purchase-approval-action-client.ts';
export * from './revoke-counterparty-access-invitation-action-client.ts';
export * from './revoke-counterparty-commerce-access-action-client.ts';
export * from './revoke-guest-session-action-client.ts';
export * from './revoke-retail-portal-permission-action-client.ts';
export * from './revoke-retail-portal-profile-binding-action-client.ts';
export * from './set-customer-profile-note-action-client.ts';
export * from './set-default-billing-address-action-client.ts';
export * from './set-default-delivery-destination-action-client.ts';
export * from './start-portal-enrollment-action-client.ts';
export * from './submit-purchase-approval-request-action-client.ts';
export * from './suspend-customer-profile-action-client.ts';
export * from './terminate-portal-enrollment-action-client.ts';
export * from './trigger-purchase-approval-action-client.ts';
export * from './update-customer-group-action-client.ts';
export * from './update-saved-address-action-client.ts';
export {
  executeAdministerCommerceQuantityRule,
  executeAdministerCommerceQuantityRuleWithAuthorization,
} from './administer-commerce-quantity-rule-action-client.ts';
export type { AdministerCommerceQuantityRuleActionClientOptions } from './administer-commerce-quantity-rule-action-client.ts';
export * from './start-customer-impersonation-action-client.ts';
export * from './approve-b2b-registration-action-client.ts';
// </generated-action-http-client-exports>
export * from './commerce-quantity-resolution-client.ts';
export * from './effective-customer-group-membership-set-v1-client.ts';
export * from './market-bootstrap-policy-current-client.ts';
export * from './market-bootstrap-resolution-client.ts';
export * from './payment-terms-resolution-client.ts';
export * from './purchase-currency-policy-current-client.ts';
export * from './purchase-currency-resolution-client.ts';
export * from './retail-purchasing-subject-current-v1-client.ts';
export * from './verify-effective-customer-group-membership-set-v1-client.ts';
export * from './verify-retail-purchasing-subject-current-v1-client.ts';
export * from './privacy-measure-execution-client.ts';

type CommerceCustomerContextApiGroups =
  typeof commerceCustomerContextApi extends HttpApi.HttpApi<infer _ApiId, infer Groups> ? Groups : never;

export type CommerceCustomerContextClient = HttpApiClient.Client<
  Extract<CommerceCustomerContextApiGroups, HttpApiGroup.Constraint>
>;

export type CommerceCustomerContextClientError = HttpClientError.HttpClientError | Schema.SchemaError;

export type CommerceCustomerContextClientEffect<Success> = Effect.Effect<Success, CommerceCustomerContextClientError>;

export interface CommerceCustomerContextClientOptions {
  baseUrl?: string | URL;
  locale?: string;
  operationContext?: OperationContext;
  // eslint-disable-next-line effect-native/no-threaded-correlation-parameter -- This is the standard W3C request transport field accepted by the owner BFF, not ambient application correlation state. expires: 2027-03-31.
  traceparent?: string;
}

export const createCommerceCustomerContextClient = (
  options: CommerceCustomerContextClientOptions = {},
): CommerceCustomerContextClientEffect<CommerceCustomerContextClient> => {
  /* oxlint-disable anti-slop/no-known-value-widening, effect-native/no-threaded-correlation-parameter -- This mutable request fragment intentionally preserves optional public wire metadata, including the caller-supplied W3C trace header. */
  const requestContext: {
    locale?: string;
    operationContext?: OperationContext;
    traceparent?: string;
  } = {};
  /* oxlint-enable anti-slop/no-known-value-widening, effect-native/no-threaded-correlation-parameter */
  if (options.locale !== undefined) {
    Object.assign(requestContext, { locale: options.locale });
  }
  if (options.operationContext !== undefined) {
    Object.assign(requestContext, { operationContext: options.operationContext });
  }
  if (options.traceparent !== undefined) {
    Object.assign(requestContext, { traceparent: options.traceparent });
  }
  // eslint-disable-next-line effect-native/no-per-operation-http-api-client -- The generated aggregate accepts per-call base URLs and request metadata; keeping these options on the short-lived Effect prevents cross-request state in this public factory. expires: 2027-03-31.
  return makeEffectHttpApiClient(commerceCustomerContextApi, {
    baseUrl: options.baseUrl ?? commerceCustomerContextApiContract.apiPrefix,
    requestContext,
  });
};

export const getCommerceCustomerContextReadiness = (
  options: CommerceCustomerContextClientOptions = {},
): CommerceCustomerContextClientEffect<CommerceCustomerContextReadiness> =>
  // oxlint-disable-next-line effect-native/no-per-operation-http-api-client -- This generated public wrapper delegates caller-specific base URL and request metadata without introducing shared cross-request state.
  createCommerceCustomerContextClient({
    ...options,
    operationContext: options.operationContext ?? commerceCustomerContextOperationContexts.readiness,
  }).pipe(Effect.flatMap((client) => client.foundation.readiness({})));
