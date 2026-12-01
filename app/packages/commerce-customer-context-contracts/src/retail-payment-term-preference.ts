/**
 * The consumer view of the Retail Payment Term Preference Action a channel forwards: the owner payload, the preference
 * facts of the committed result and the declared problems. Proposals and the entitlement list are not part of this view.
 * The owner asserts that its own schemas conform to these.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CustomerPaymentTermPreferenceViewSchema, PaymentTermViewInstantSchema } from './customer-payment-terms.ts';
import { ownerActionProblems } from './owner-problems.ts';
import { RetailCustomerProfileViewRefSchema } from './retail-address-book.ts';

const instant = PaymentTermViewInstantSchema;
const resourceId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('ResourceId')),
);
const tenantId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const paymentTermViewRef = Schema.Struct({
  moduleId: Schema.Literal('payment.term-catalog'),
  resourceId,
  resourceType: Schema.Literal('payment.term-catalog.payment-term'),
  tenantId,
});

export const ChangeRetailPaymentTermPreferenceViewRequestSchema = Schema.Struct({
  change: Schema.Union([
    Schema.TaggedStruct('SET_PREFERENCE', { effectiveFrom: instant, paymentTermRef: paymentTermViewRef }),
    Schema.TaggedStruct('CLEAR_PREFERENCE', { effectiveAt: instant }),
  ]),
  expectedRevision: revision,
  profileRef: RetailCustomerProfileViewRefSchema,
});
export type ChangeRetailPaymentTermPreferenceViewRequest =
  typeof ChangeRetailPaymentTermPreferenceViewRequestSchema.Type;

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
