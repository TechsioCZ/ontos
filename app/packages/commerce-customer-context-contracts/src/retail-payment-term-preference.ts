/**
 * The consumer view of `commerce.customer-context.change-retail-payment-term-preference` a channel forwards: setting or
 * clearing the signed-in Retail customer's payment term preference, and the preference facts of the committed result.
 * Proposals and the entitlement list are not part of this view. The owner asserts that its own schemas conform to these.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CustomerPaymentTermPreferenceViewSchema } from './customer-payment-terms.ts';
import { ownerActionProblems } from './owner-problems.ts';
import { RetailCustomerProfileViewRefSchema } from './retail-address-book.ts';

const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const resourceId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('ResourceId')),
);
const tenantId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')));

/** A Payment Term of the Tenant's catalog; the owner accepts only one the profile holds. */
const PaymentTermViewRefSchema = Schema.Struct({
  moduleId: Schema.Literal('payment.term-catalog'),
  resourceId,
  resourceType: Schema.Literal('payment.term-catalog.payment-term'),
  tenantId,
});

/*
 * A channel states no instant: the owner takes its own commit instant, so a repeat under the same Idempotency-Key states
 * the same content and the owner's idempotency answers it (ADR-0037 decision 4).
 */
export const SetRetailPaymentTermPreferenceViewRequestSchema = Schema.Struct({
  change: Schema.TaggedStruct('SET_PREFERENCE', { paymentTermRef: PaymentTermViewRefSchema }),
  expectedRevision: revision,
  profileRef: RetailCustomerProfileViewRefSchema,
});
export type SetRetailPaymentTermPreferenceViewRequest = typeof SetRetailPaymentTermPreferenceViewRequestSchema.Type;

export const ClearRetailPaymentTermPreferenceViewRequestSchema = Schema.Struct({
  change: Schema.TaggedStruct('CLEAR_PREFERENCE', {}),
  expectedRevision: revision,
  profileRef: RetailCustomerProfileViewRefSchema,
});
export type ClearRetailPaymentTermPreferenceViewRequest = typeof ClearRetailPaymentTermPreferenceViewRequestSchema.Type;

const ChangeRetailPaymentTermPreferenceViewRequestSchema = Schema.Union([
  SetRetailPaymentTermPreferenceViewRequestSchema,
  ClearRetailPaymentTermPreferenceViewRequestSchema,
]);

export const ChangeRetailPaymentTermPreferenceViewSchema = Schema.Struct({
  changed: Schema.Boolean,
  state: Schema.Struct({ preferences: Schema.Array(CustomerPaymentTermPreferenceViewSchema), revision }),
});
export type ChangeRetailPaymentTermPreferenceView = typeof ChangeRetailPaymentTermPreferenceViewSchema.Type;

export const RetailPaymentTermPreferenceActionViewApi = HttpApi.make('RetailPaymentTermPreferenceActionViewApi').add(
  HttpApiGroup.make('changeRetailPaymentTermPreferenceAction').add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/change-retail-payment-term-preference', {
      error: ownerActionProblems('ChangeRetailPaymentTermPreference'),
      payload: ChangeRetailPaymentTermPreferenceViewRequestSchema,
      success: ChangeRetailPaymentTermPreferenceViewSchema,
    }),
  ),
);
