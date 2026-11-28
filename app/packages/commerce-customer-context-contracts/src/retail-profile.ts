/**
 * The consumer view of `commerce.customer-context.api.customer-profile-read` for the Retail profile the caller is
 * bound to: the caller states no Party. Party references, provenance and reconciliation facts stay with the owner.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { ownerReadProblems } from './owner-problems.ts';
import { RetailCustomerProfileViewRefSchema } from './retail-address-book.ts';

const legalEntityId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('LegalEntityId')));
const tenantId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')));

export const RetailProfileViewRequestSchema = Schema.Struct({
  authorizationSubject: Schema.Struct({
    kind: Schema.Literal('RETAIL'),
    sellingLegalEntityRef: Schema.Struct({
      moduleId: Schema.Literal('core.identity'),
      resourceId: legalEntityId,
      resourceType: Schema.Literal('core.identity.legal-entity'),
      tenantId,
    }),
  }),
  profileRef: Schema.Struct({
    kind: Schema.Literal('RETAIL'),
    ...RetailCustomerProfileViewRefSchema.fields,
  }),
});
export type RetailProfileViewRequest = typeof RetailProfileViewRequestSchema.Type;

export const RetailProfileSectionViewSchema = Schema.Literals([
  'PROFILE',
  'PARTY_IDENTITY',
  'AUTHORIZATION',
  'COMMERCE_SETTINGS',
]);

export const RetailProfileViewSchema = Schema.Union([
  Schema.TaggedStruct('BOUND_PROFILE_AVAILABLE', {
    completeness: Schema.Literals(['FULL', 'PARTIAL']),
    profile: Schema.Struct({
      revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      state: Schema.Literals(['ACTIVE', 'SUSPENDED', 'ARCHIVED']),
    }),
    unavailableSections: Schema.Array(RetailProfileSectionViewSchema),
  }),
  Schema.TaggedStruct('BOUND_PROFILE_RECONCILIATION_REQUIRED', {}),
]);
export type RetailProfileView = typeof RetailProfileViewSchema.Type;

export const RetailProfileReadApi = HttpApi.make('RetailProfileReadApi').add(
  HttpApiGroup.make('customerProfileRead').add(
    HttpApiEndpoint.post('execute', '/reads/customer-profile-read', {
      error: ownerReadProblems('CustomerProfileRead'),
      payload: RetailProfileViewRequestSchema,
      success: RetailProfileViewSchema,
    }),
  ),
);
