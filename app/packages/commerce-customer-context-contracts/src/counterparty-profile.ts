/**
 * The consumer view of `commerce.customer-context.api.customer-profile-read` for a Counterparty purchasing profile:
 * its state alone. The Counterparty subject, provenance and reconciliation facts stay with the owner.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CounterpartyPurchasingProfileViewRefSchema, CounterpartyViewRefSchema } from './counterparty-refs.ts';
import { ownerReadProblems } from './owner-problems.ts';
import { RetailProfileSectionViewSchema } from './retail-profile.ts';

export const CounterpartyProfileViewRequestSchema = Schema.Struct({
  authorizationSubject: Schema.Struct({
    counterpartyRef: CounterpartyViewRefSchema,
    kind: Schema.Literal('COUNTERPARTY'),
  }),
  profileRef: Schema.Struct({
    kind: Schema.Literal('COUNTERPARTY'),
    ...CounterpartyPurchasingProfileViewRefSchema.fields,
  }),
});
export type CounterpartyProfileViewRequest = typeof CounterpartyProfileViewRequestSchema.Type;

export const CounterpartyProfileViewSchema = Schema.Union([
  Schema.TaggedStruct('PROFILE_AVAILABLE', {
    completeness: Schema.Literals(['FULL', 'PARTIAL']),
    profile: Schema.Struct({
      revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      state: Schema.Literals(['ACTIVE', 'SUSPENDED', 'ARCHIVED']),
    }),
    unavailableSections: Schema.Array(RetailProfileSectionViewSchema),
  }),
  Schema.TaggedStruct('PROFILE_RECONCILIATION_REQUIRED', {}),
]);
export type CounterpartyProfileView = typeof CounterpartyProfileViewSchema.Type;

export const CounterpartyProfileReadApi = HttpApi.make('CounterpartyProfileReadApi').add(
  HttpApiGroup.make('customerProfileRead').add(
    HttpApiEndpoint.post('execute', '/reads/customer-profile-read', {
      error: ownerReadProblems('CustomerProfileRead'),
      payload: CounterpartyProfileViewRequestSchema,
      success: CounterpartyProfileViewSchema,
    }),
  ),
);
