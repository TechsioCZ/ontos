/**
 * The consumer view of `commerce.customer-context.change-retail-payment-term-preference` a channel forwards: clearing the
 * signed-in Retail customer's payment term preference. Setting one waits on the owner's catalog relay and is not part
 * of this view. The owner asserts that its own schemas conform to these.
 */
import { DateTime, Schema, SchemaGetter } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { ownerActionProblems } from './owner-problems.ts';
import { RetailCustomerProfileViewRefSchema } from './retail-address-book.ts';

const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
/** An instant, published as the ISO-8601 UTC text the consumer view is written with. */
const instant = Schema.String.pipe(
  Schema.decode({
    decode: SchemaGetter.dateTimeUtcFromInput<string>().pipe(SchemaGetter.map(DateTime.formatIso)),
    encode: SchemaGetter.dateTimeUtcFromInput<string>().pipe(SchemaGetter.map(DateTime.formatIso)),
  }),
);

export const ClearRetailPaymentTermPreferenceViewRequestSchema = Schema.Struct({
  change: Schema.TaggedStruct('CLEAR_PREFERENCE', {
    effectiveAt: instant,
  }),
  expectedRevision: revision,
  profileRef: RetailCustomerProfileViewRefSchema,
});
export type ClearRetailPaymentTermPreferenceViewRequest = typeof ClearRetailPaymentTermPreferenceViewRequestSchema.Type;

export const ChangeRetailPaymentTermPreferenceViewSchema = Schema.Struct({
  changed: Schema.Boolean,
  state: Schema.Struct({ revision }),
});
export type ChangeRetailPaymentTermPreferenceView = typeof ChangeRetailPaymentTermPreferenceViewSchema.Type;

export const RetailPaymentTermPreferenceActionViewApi = HttpApi.make('RetailPaymentTermPreferenceActionViewApi').add(
  HttpApiGroup.make('changeRetailPaymentTermPreferenceAction').add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/change-retail-payment-term-preference', {
      error: ownerActionProblems('ChangeRetailPaymentTermPreference'),
      payload: ClearRetailPaymentTermPreferenceViewRequestSchema,
      success: ChangeRetailPaymentTermPreferenceViewSchema,
    }),
  ),
);
