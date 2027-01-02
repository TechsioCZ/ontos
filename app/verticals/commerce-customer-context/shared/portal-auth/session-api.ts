import {
  CatalogPagePricesPageSchema,
  CatalogPagePricesResponseSchema,
} from '@app/pricing-contracts/catalog-page-prices';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { HttpApiMiddleware } from 'effect/http-api';

import {
  CommercePortalAuthProviderSubjectIdSchema,
  CommercePortalAuthSessionMfaMethodSchema,
  CommercePortalAuthSignInInputSchema,
} from '../../api/portal-auth/session/contracts.ts';
import { StaffImpersonationViewSchema } from '../domain/customer-impersonation.ts';
import { EnrollmentPartyResourceIdSchema, EnrollmentTenantIdSchema } from '../enrollment-contracts.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID, CommerceSessionReferenceSchema } from '../portal-auth-contracts.ts';
import {
  ActiveSavedAddressSchema,
  PostalAddressSchema,
  SavedAddressDefaultsSchema,
  SavedAddressPurposesSchema,
} from '../domain/address-book.ts';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { CounterpartyRefSchema } from '../domain/access-contract.ts';
import { CounterpartyPurchasingProfileRefSchema } from '../resources/counterparty-purchasing-profile.ts';
import { SavedAddressRefSchema } from '../resources/saved-address.ts';
import {
  CommercePortalAuthSessionAuthenticationProblemSchema,
  CommercePortalAuthSessionForbiddenProblemSchema,
  CommercePortalAuthSessionInvalidProblemSchema,
  CommercePortalAuthSessionRateLimitedProblemSchema,
  CommercePortalAuthSessionUnavailableProblemSchema,
  CustomerOwnAddressBookConflictProblemSchema,
} from './session-problems.ts';

/** Subject selection stays inside the owner; callers provide no profile or account identifier. */
export const CustomerOwnAddressBookSchema = Schema.Struct({
  addresses: Schema.Array(ActiveSavedAddressSchema),
  defaults: SavedAddressDefaultsSchema,
});
export type CustomerOwnAddressBook = typeof CustomerOwnAddressBookSchema.Type;

const addressWriteFields = {
  postalAddress: PostalAddressSchema,
  purposes: SavedAddressPurposesSchema,
};
const addressWriteTarget = {
  addressId: SavedAddressRefSchema.fields.resourceId,
  revision: ActiveSavedAddressSchema.fields.revision,
};
const operationId = { operationId: Schema.String.check(Schema.isUUID()) };
/** The operation targets the session's own retail profile. No caller-provided principal, profile or origin. */
export const CustomerOwnAddressBookCommandSchema = Schema.Union([
  Schema.Struct({ operation: Schema.Literal('add'), ...operationId, ...addressWriteFields }),
  Schema.Struct({ operation: Schema.Literal('update'), ...operationId, ...addressWriteTarget, ...addressWriteFields }),
  Schema.Struct({ operation: Schema.Literal('remove'), ...operationId, ...addressWriteTarget }),
]);
export type CustomerOwnAddressBookCommand = typeof CustomerOwnAddressBookCommandSchema.Type;

/**
 * The declared endpoint paths mirror the owner route allowlist
 * (`COMMERCE_PORTAL_AUTH_SESSION_PUBLIC_ROUTE_ALLOWLIST`) under the internal base path: the
 * router, not a prefix match, is what rejects an undeclared path. Paths are internal; the BFF
 * runtime publishes them under `COMMERCE_PORTAL_AUTH_PUBLIC_BASE_PATH`.
 */

/**
 * Callers send no fields on the cookie-authenticated routes; an extra field is a rejected request.
 * Every key is refused by the schema itself, whatever the parse options of the decode.
 */
const CommercePortalAuthSessionEmptyPayloadSchema = Schema.Record(Schema.String, Schema.Never);

/**
 * The wire projection of `CommercePortalAuthSessionSnapshot`. Dates encode as ISO-8601 strings, so
 * the published body is identical to the one the hand-built transport produced.
 */
const CommercePortalAuthSessionSnapshotSchema = Schema.Struct({
  authenticatedAt: Schema.Date,
  authenticationNamespaceId: Schema.Literal(COMMERCE_AUTHENTICATION_NAMESPACE_ID),
  createdAt: Schema.Date,
  expiresAt: Schema.Date,
  policyVersion: Schema.String,
  providerSubjectId: CommercePortalAuthProviderSubjectIdSchema,
  sessionRef: CommerceSessionReferenceSchema,
  subjectType: Schema.Literal('user'),
  updatedAt: Schema.Date,
});

export type CommercePortalAuthSessionSnapshotWire = typeof CommercePortalAuthSessionSnapshotSchema.Type;

/** A rejected payload, path parameter or header answers with the group's own 400 problem body. */
export class CommercePortalAuthSessionSchemaErrorMiddleware extends HttpApiMiddleware.Service<CommercePortalAuthSessionSchemaErrorMiddleware>()(
  'commerce-customer-context/CommercePortalAuthSessionSchemaErrorMiddleware',
  { error: CommercePortalAuthSessionInvalidProblemSchema },
) {}

const signInErrors = [
  CommercePortalAuthSessionInvalidProblemSchema,
  CommercePortalAuthSessionAuthenticationProblemSchema,
  CommercePortalAuthSessionForbiddenProblemSchema,
  CommercePortalAuthSessionRateLimitedProblemSchema,
  CommercePortalAuthSessionUnavailableProblemSchema,
] as const;
const signOutErrors = [
  CommercePortalAuthSessionForbiddenProblemSchema,
  CommercePortalAuthSessionUnavailableProblemSchema,
] as const;
const refreshErrors = [
  CommercePortalAuthSessionAuthenticationProblemSchema,
  CommercePortalAuthSessionForbiddenProblemSchema,
  CommercePortalAuthSessionRateLimitedProblemSchema,
  CommercePortalAuthSessionUnavailableProblemSchema,
] as const;
const getSessionErrors = [
  CommercePortalAuthSessionAuthenticationProblemSchema,
  CommercePortalAuthSessionForbiddenProblemSchema,
  CommercePortalAuthSessionUnavailableProblemSchema,
] as const;

/** The company the signed-in account buys for. `UNAVAILABLE`: it has one, and nobody may be priced for it now. */
const SessionCompanySchema = Schema.Union([
  Schema.Struct({
    /** The IČO. */
    companyId: Schema.optionalKey(Schema.String.pipe(Schema.brand('CompanyIco'))),
    counterpartyId: CounterpartyRefSchema.fields.resourceId,
    name: Schema.String,
    /** The organization Party the ERP import created; an order of the company names it. */
    partyId: PartyRefSchema.fields.resourceId,
    permissions: Schema.Array(Schema.String),
    profileId: CounterpartyPurchasingProfileRefSchema.fields.resourceId,
    state: Schema.Literal('ACTIVE'),
  }),
  Schema.Struct({ state: Schema.Literal('UNAVAILABLE') }),
]);

/**
 * The customer-facing session surface. `password` crosses the wire as its encoded string and is
 * re-decoded into `Schema.Redacted` by the owner contract inside the handler.
 *
 * The endpoint chain stays a `const`. The MicroVertical API boundary checker walks a root API's
 * operands through const bindings only, so a class declaration hides the composed endpoints from
 * it. The exported group is annotated with a named type alias so its type still has a name: `shared/api.ts`
 * merges roughly a hundred group types into one `HttpApi` and declaration emit serializes that
 * union verbatim, so an anonymous group type pushes the composed contract past the compiler's
 * serialization limit (TS7056).
 *
 * The same checker reads declared routes syntactically, so each path is written as a literal
 * rather than composed from `COMMERCE_PORTAL_AUTH_INTERNAL_BASE_PATH` (`/api/portal-auth`) and the
 * owner's `COMMERCE_PORTAL_AUTH_SESSION_PUBLIC_ROUTE_ALLOWLIST`; the literals below are exactly
 * that base path followed by each allowlisted route.
 */
const commercePortalAuthSessionGroupDefinition = HttpApiGroup.make('portalAuthSession')
  .add(
    HttpApiEndpoint.post('signIn', '/api/portal-auth/sign-in/email', {
      error: signInErrors,
      payload: Schema.toEncoded(CommercePortalAuthSignInInputSchema),
      success: Schema.Union([
        Schema.Struct({
          outcome: Schema.Literal('SESSION_CREATED'),
          session: CommercePortalAuthSessionSnapshotSchema,
        }),
        Schema.Struct({
          methods: Schema.Array(CommercePortalAuthSessionMfaMethodSchema),
          outcome: Schema.Literal('MFA_REQUIRED'),
        }),
      ]),
    }),
  )
  /** A staff member's one-time code, once: it opens the staff session acting as the customer it was started for. */
  .add(
    HttpApiEndpoint.post('openStaffImpersonation', '/api/portal-auth/sign-in/staff-impersonation', {
      error: signInErrors,
      payload: Schema.Struct({ code: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)) }),
      success: Schema.Struct({ outcome: Schema.Literal('SESSION_CREATED') }),
    }),
  )
  .add(
    HttpApiEndpoint.post('signOut', '/api/portal-auth/sign-out', {
      error: signOutErrors,
      payload: CommercePortalAuthSessionEmptyPayloadSchema,
      success: Schema.Struct({ outcome: Schema.Literal('SESSION_REVOKED') }),
    }),
  )
  .add(
    HttpApiEndpoint.post('refresh', '/api/portal-auth/refresh', {
      error: refreshErrors,
      payload: CommercePortalAuthSessionEmptyPayloadSchema,
      success: Schema.Union([
        Schema.Struct({
          identifierRotated: Schema.Literal(false),
          outcome: Schema.Literal('SESSION_REFRESHED'),
          session: CommercePortalAuthSessionSnapshotSchema,
        }),
        Schema.Struct({ expiredAt: Schema.Date, outcome: Schema.Literal('SESSION_EXPIRED') }),
      ]),
    }),
  )
  .add(
    HttpApiEndpoint.get('getSession', '/api/portal-auth/get-session', {
      error: getSessionErrors,
      success: Schema.Union([
        Schema.Struct({ state: Schema.Literal('anonymous') }),
        Schema.Struct({
          account: Schema.Struct({ email: Schema.String, name: Schema.String }),
          session: CommercePortalAuthSessionSnapshotSchema,
          state: Schema.Literal('authenticated'),
        }),
      ]),
    }),
  )
  .add(
    HttpApiEndpoint.get('getCustomerAccount', '/api/portal-auth/customer-account', {
      error: getSessionErrors,
      success: Schema.Union([
        Schema.Struct({ state: Schema.Literal('anonymous') }),
        Schema.Struct({
          account: Schema.Struct({
            company: Schema.optionalKey(SessionCompanySchema),
            email: Schema.String,
            id: CommercePortalAuthProviderSubjectIdSchema,
            name: Schema.String,
            partyId: EnrollmentPartyResourceIdSchema,
            tenantId: EnrollmentTenantIdSchema,
          }),
          /** Present exactly while a staff member acts as this customer. */
          impersonation: Schema.optionalKey(StaffImpersonationViewSchema),
          state: Schema.Literal('authenticated'),
        }),
      ]),
    }),
  )
  .add(
    HttpApiEndpoint.get('getCustomerAddressBook', '/api/portal-auth/customer-address-book', {
      error: getSessionErrors,
      success: CustomerOwnAddressBookSchema,
    }),
  )
  .add(
    HttpApiEndpoint.post('changeCustomerAddressBook', '/api/portal-auth/customer-address-book', {
      error: [
        ...getSessionErrors,
        CommercePortalAuthSessionInvalidProblemSchema,
        CustomerOwnAddressBookConflictProblemSchema,
      ],
      payload: CustomerOwnAddressBookCommandSchema,
      success: Schema.Struct({ outcome: Schema.Literal('SAVED') }),
    }),
  )
  /** Pricing's catalogue page Prices for the signed-in customer, with the customer's own Price Group (no profile is sent). */
  .add(
    HttpApiEndpoint.post('getCustomerCatalogPagePrices', '/api/portal-auth/catalog-page-prices', {
      error: getSessionErrors,
      payload: CatalogPagePricesPageSchema,
      success: CatalogPagePricesResponseSchema,
    }),
  )
  .annotateEndpoints(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' })
  .middleware(CommercePortalAuthSessionSchemaErrorMiddleware);

export type CommercePortalAuthSessionGroupContract = HttpApiGroup.HttpApiGroup<
  'portalAuthSession',
  HttpApiGroup.Endpoints<typeof commercePortalAuthSessionGroupDefinition>
>;

const CommercePortalAuthSessionGroup: CommercePortalAuthSessionGroupContract = commercePortalAuthSessionGroupDefinition;

export const CommercePortalAuthSessionApi =
  HttpApi.make('CommercePortalAuthSessionApi').add(CommercePortalAuthSessionGroup);
