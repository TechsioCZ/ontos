/**
 * The consumer view of `commerce.customer-context.api.customer-payment-term-entitlement-read`: the terms a profile
 * holds, its preference and the revision a change states. Entitlement references, history and provenance stay with the
 * owner. The owner asserts that its own schemas conform to these.
 */
import { DateTime, Schema, SchemaGetter } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CounterpartyPurchasingProfileViewRefSchema, CounterpartyViewRefSchema } from './counterparty-refs.ts';
import { ownerReadProblems } from './owner-problems.ts';
import { RetailCustomerProfileViewRefSchema } from './retail-address-book.ts';

// Branded identifiers and instants, published as the plain strings the consumer view is read and written with.
export const PaymentTermViewInstantSchema = Schema.String.pipe(
  Schema.decode({
    decode: SchemaGetter.dateTimeUtcFromInput<string>().pipe(SchemaGetter.map(DateTime.formatIso)),
    encode: SchemaGetter.dateTimeUtcFromInput<string>().pipe(SchemaGetter.map(DateTime.formatIso)),
  }),
);
const instant = PaymentTermViewInstantSchema;
const resourceId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('ResourceId')),
);
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const CustomerPaymentTermsViewRequestSchema = Schema.Union([
  Schema.Struct({
    asOf: instant,
    authorizationSubject: Schema.Struct({ kind: Schema.Literal('RETAIL') }),
    includeHistorical: Schema.Literal(false),
    profileRef: RetailCustomerProfileViewRefSchema,
  }),
  Schema.Struct({
    asOf: instant,
    authorizationSubject: Schema.Struct({
      counterpartyRef: CounterpartyViewRefSchema,
      kind: Schema.Literal('COUNTERPARTY'),
    }),
    includeHistorical: Schema.Literal(false),
    profileRef: CounterpartyPurchasingProfileViewRefSchema,
  }),
]);
export type CustomerPaymentTermsViewRequest = typeof CustomerPaymentTermsViewRequestSchema.Type;

const period = { effectiveFrom: instant, effectiveTo: Schema.optionalKey(instant) };

export const CustomerPaymentTermPreferenceViewSchema = Schema.Struct({
  ...period,
  paymentTermRef: Schema.Struct({ resourceId }),
});
export type CustomerPaymentTermPreferenceView = typeof CustomerPaymentTermPreferenceViewSchema.Type;

export const CustomerPaymentTermsViewSchema = Schema.Union([
  Schema.TaggedStruct('CUSTOMER_PAYMENT_TERMS', {
    currentEntitlements: Schema.Array(
      Schema.Struct({
        ...period,
        paymentTermRef: Schema.Struct({ resourceId }),
        /** The meaning that was granted; the catalog is asked for exactly it. */
        semanticRevisionId: Schema.toEncoded(
          Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SemanticRevisionId')),
        ),
      }),
    ),
    currentPreference: Schema.optionalKey(CustomerPaymentTermPreferenceViewSchema),
    state: Schema.Struct({ revision }),
  }),
  Schema.TaggedStruct('PROFILE_NOT_FOUND', {}),
  Schema.TaggedStruct('BROKEN_CONFIGURATION', {}),
]);
export type CustomerPaymentTermsView = typeof CustomerPaymentTermsViewSchema.Type;

export const CustomerPaymentTermsReadApi = HttpApi.make('CustomerPaymentTermsReadApi').add(
  HttpApiGroup.make('customerPaymentTermEntitlementRead').add(
    HttpApiEndpoint.post('execute', '/reads/customer-payment-term-entitlement-read', {
      error: ownerReadProblems('CustomerPaymentTermEntitlementRead'),
      payload: CustomerPaymentTermsViewRequestSchema,
      success: CustomerPaymentTermsViewSchema,
    }),
  ),
);
