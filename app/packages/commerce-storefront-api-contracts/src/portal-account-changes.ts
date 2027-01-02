/**
 * Demo divergence (demo/sales-crm only): what a demo storefront's shopper changes at the Commerce Portal realm: signing
 * in and out, the account's own enrollment, profile, consent and password, and the e-mail links of recovery and
 * verification (`portal-realm.ts`). Each is one fixed realm operation, sent once; the realm does not read the
 * storefront's Idempotency-Key, so a repeat is a new change. The reads are `portal-account`.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { publicAction } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import {
  StorefrontPortalAddressIdSchema,
  StorefrontPortalAddressPurposesSchema,
  StorefrontPortalConsentSchema,
  StorefrontPortalEnrollmentSchema,
  StorefrontPortalPostalAddressSchema,
  StorefrontPortalProfileSchema,
} from './portal-account.ts';
import {
  PortalRemovedSchema,
  portalAccountChangeCodes,
  portalAnswer,
  portalChangeCodes,
  portalCreated,
  portalOperations,
  portalRoutesTest,
  portalShopper,
} from './portal-realm.ts';
import { storefrontProblemSchemas } from './problems.ts';

const email = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(3), Schema.isMaxLength(320));
/** A secret from decode to the realm request, never answered or logged. */
const secret = Schema.Redacted(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)));

export const StorefrontPortalSignInSchema = Schema.Struct({
  email,
  password: secret,
  rememberMe: Schema.optionalKey(Schema.Boolean),
});
/** The one-time code with which a staff member opens the shop as one customer, in place of any credentials. */
export const StorefrontPortalStaffSignInSchema = Schema.Struct({
  staffCode: Schema.Redacted(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u))),
});
export type StorefrontPortalSignIn =
  | typeof StorefrontPortalSignInSchema.Type
  | typeof StorefrontPortalStaffSignInSchema.Type;

/** A session, or the second factor the realm asks before it creates one. */
export const StorefrontPortalSignedInSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('SESSION_CREATED') }),
  Schema.Struct({ methods: Schema.Array(Schema.Literals(['otp', 'totp'])), outcome: Schema.Literal('MFA_REQUIRED') }),
]);
export type StorefrontPortalSignedIn = typeof StorefrontPortalSignedInSchema.Type;

/** The whole profile as it should be, naming the `version` it replaces. */
export const StorefrontPortalProfileChangeSchema = StorefrontPortalProfileSchema;
export type StorefrontPortalProfileChange = typeof StorefrontPortalProfileChangeSchema.Type;

export const StorefrontPortalConsentChangeSchema = Schema.Struct({
  decision: Schema.Literals(['GRANTED', 'WITHDRAWN']),
  expectedRevision: StorefrontPortalConsentSchema.fields.revision,
  noticeAcknowledged: Schema.Boolean,
  noticeVersionId: StorefrontPortalConsentSchema.fields.notice.fields.noticeVersionId,
  requestId: Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('ConsentRequestId'))),
});
export type StorefrontPortalConsentChange = typeof StorefrontPortalConsentChangeSchema.Type;

export const StorefrontPortalPasswordChangeSchema = Schema.Struct({ currentPassword: secret, newPassword: secret });
export type StorefrontPortalPasswordChange = typeof StorefrontPortalPasswordChangeSchema.Type;

export const StorefrontPortalEmailSchema = Schema.Struct({ email });
export type StorefrontPortalEmail = typeof StorefrontPortalEmailSchema.Type;

/** The one-time credential of a password reset e-mail, and the new password. */
export const StorefrontPortalPasswordResetSchema = Schema.Struct({ newPassword: secret, token: secret });
export type StorefrontPortalPasswordReset = typeof StorefrontPortalPasswordResetSchema.Type;

/** The one-time credential of a verification e-mail. */
export const StorefrontPortalEmailVerificationSchema = Schema.Struct({ token: secret });
export type StorefrontPortalEmailVerification = typeof StorefrontPortalEmailVerificationSchema.Type;

/** A recovery the realm completed for the same account, or one it holds for reconciliation by its support. */
const recovered = <const Completed extends string>(completed: Completed) =>
  Schema.Union([
    Schema.Struct({ outcome: Schema.Literal(completed) }),
    Schema.Struct({
      conflictClass: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
      outcome: Schema.Literal('ACCOUNT_RECOVERY_RECONCILIATION_REQUIRED'),
    }),
  ]);
export const StorefrontPortalPasswordResetOutcomeSchema = recovered('ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT');
export const StorefrontPortalEmailVerifiedSchema = recovered('EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT');

/**
 * One change of the customer's own address book: an addition, or the update or removal of a saved address at the
 * revision the customer read. `operationId` names the change to the owner, which answers its repeat.
 */
const addressOperationId = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('AddressOperationId')),
);
const addressTarget = {
  addressId: StorefrontPortalAddressIdSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
};
const addressWrite = {
  postalAddress: StorefrontPortalPostalAddressSchema,
  purposes: StorefrontPortalAddressPurposesSchema,
};
export const StorefrontPortalAddressCommandSchema = Schema.Union([
  Schema.Struct({ operation: Schema.Literal('add'), operationId: addressOperationId, ...addressWrite }),
  Schema.Struct({
    operation: Schema.Literal('update'),
    operationId: addressOperationId,
    ...addressTarget,
    ...addressWrite,
  }),
  Schema.Struct({ operation: Schema.Literal('remove'), operationId: addressOperationId, ...addressTarget }),
]);
export type StorefrontPortalAddressCommand = typeof StorefrontPortalAddressCommandSchema.Type;

const empty = Schema.Struct({});

const portalAccountChangesEndpoints = [
  HttpApiEndpoint.post('sign-in', '/storefront/v1/portal-sessions', {
    error: storefrontProblemSchemas,
    payload: Schema.Union([StorefrontPortalSignInSchema, StorefrontPortalStaffSignInSchema]),
    success: portalCreated(StorefrontPortalSignedInSchema),
  }),
  HttpApiEndpoint.delete('sign-out', '/storefront/v1/portal-sessions/current', {
    error: storefrontProblemSchemas,
    success: PortalRemovedSchema,
  }),
  HttpApiEndpoint.post('enrollment-resumption', '/storefront/v1/portal-account/enrollment/resumptions', {
    error: storefrontProblemSchemas,
    payload: empty,
    success: portalCreated(StorefrontPortalEnrollmentSchema),
  }),
  HttpApiEndpoint.post('enrollment-restart', '/storefront/v1/portal-account/enrollment/restarts', {
    error: storefrontProblemSchemas,
    payload: empty,
    success: portalCreated(StorefrontPortalEnrollmentSchema),
  }),
  HttpApiEndpoint.put('profile', '/storefront/v1/portal-account/profile', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalProfileChangeSchema,
    success: portalAnswer(StorefrontPortalProfileSchema),
  }),
  HttpApiEndpoint.put('consent', '/storefront/v1/portal-account/consent', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalConsentChangeSchema,
    success: portalAnswer(StorefrontPortalConsentSchema),
  }),
  HttpApiEndpoint.put('password', '/storefront/v1/portal-account/password', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalPasswordChangeSchema,
    success: portalAnswer(Schema.Struct({ outcome: Schema.Literal('PASSWORD_CHANGED') })),
  }),
  HttpApiEndpoint.post('address-book', '/storefront/v1/portal-account/address-book/commands', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalAddressCommandSchema,
    success: portalAnswer(Schema.Struct({ outcome: Schema.Literal('SAVED') })),
  }),
  HttpApiEndpoint.post('password-reset-request', '/storefront/v1/password-reset-requests', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalEmailSchema,
    success: portalAnswer(Schema.Struct({ outcome: Schema.Literal('ACCOUNT_RECOVERY_STARTED') })),
  }),
  HttpApiEndpoint.post('password-reset', '/storefront/v1/password-resets', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalPasswordResetSchema,
    success: portalAnswer(StorefrontPortalPasswordResetOutcomeSchema),
  }),
  HttpApiEndpoint.post('email-verification-request', '/storefront/v1/email-verification-requests', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalEmailSchema,
    success: portalAnswer(Schema.Struct({ outcome: Schema.Literal('EMAIL_VERIFICATION_REQUESTED') })),
  }),
  HttpApiEndpoint.post('email-verification', '/storefront/v1/email-verifications', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalEmailVerificationSchema,
    success: portalAnswer(StorefrontPortalEmailVerifiedSchema),
  }),
] as const;

const PERMISSION =
  'the commerce.storefront-client workload relayed by this edge (accessActor); the Commerce Portal realm proves the shopper’s portal session and trusts the shopper’s Origin itself';

const change = (entry: {
  readonly b2b?: boolean;
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly operation: string;
  readonly purpose: string;
  readonly row: string;
}) =>
  publicAction({
    audience: entry.b2b === true ? { actors: ['portal'], channels: ['B2C', 'B2B'] } : portalShopper,
    errorCodes: entry.errorCodes,
    negative: [portalRoutesTest('ID-03', 'RD-08')],
    ownerOperations: [entry.operation],
    permission: PERMISSION,
    positive: [portalRoutesTest(entry.row)],
    purpose: `Demo storefronts only. ${entry.purpose} The storefront forwards the shopper’s \`Origin\` (\`403\` ORIGIN_NOT_ALLOWED without one) and an Idempotency-Key; the change is sent once and the realm does not answer a repeat from it. Cookies the realm sets or clears come back in \`Ontos-Portal-Set-Cookies\`.`,
  });

const signInCodes = [
  ...portalChangeCodes,
  'PORTAL_ACCOUNT_DISABLED',
  'PORTAL_CREDENTIALS_INVALID',
  'PORTAL_EMAIL_UNVERIFIED',
  'PORTAL_SESSION_LIMIT_REACHED',
] as const satisfies readonly StorefrontProblemCode[];
const enrollmentCodes = [
  ...portalAccountChangeCodes,
  'ACTION_PERMISSION_DENIED',
  'CUSTOMER_ENROLLMENT_NOT_FOUND',
] as const satisfies readonly StorefrontProblemCode[];
const revisedCodes = [
  ...portalAccountChangeCodes,
  'ACTION_REVISION_CONFLICT',
] as const satisfies readonly StorefrontProblemCode[];
const linkCodes = [...portalChangeCodes, 'PORTAL_LINK_INVALID'] as const satisfies readonly StorefrontProblemCode[];

export const PortalAccountChangesChannelApi = HttpApi.make('PortalAccountChangesChannelApi').add(
  HttpApiGroup.make('portal-account-changes')
    .add(...portalAccountChangesEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(portalAccountChangesEndpoints, {
        'address-book': change({
          errorCodes: revisedCodes,
          operation: portalOperations.addressBookChange,
          purpose:
            "Adds a saved address to the customer's own address book, or updates or removes one at the revision the customer read (`409` ACTION_REVISION_CONFLICT when it changed meanwhile).",
          row: 'ACT-91',
        }),
        consent: change({
          errorCodes: revisedCodes,
          operation: portalOperations.consentUpdate,
          purpose:
            "Gives or withdraws the customer's own marketing consent under the stated notice, at `expectedRevision` (`409` ACTION_REVISION_CONFLICT when it changed meanwhile).",
          row: 'ACT-95',
        }),
        'email-verification': change({
          errorCodes: linkCodes,
          operation: portalOperations.verifyEmail,
          purpose:
            'Verifies the account’s e-mail address with the one-time credential of the verification e-mail; it creates no session. A used or expired credential is `400` PORTAL_LINK_INVALID.',
          row: 'ACT-99',
        }),
        'email-verification-request': change({
          errorCodes: portalChangeCodes,
          operation: portalOperations.sendVerificationEmail,
          purpose:
            'Sends the verification e-mail of an account again; the answer is the same whether the address has an account or not.',
          row: 'ACT-98',
        }),
        'enrollment-restart': change({
          errorCodes: enrollmentCodes,
          operation: portalOperations.enrollmentRestart,
          purpose:
            'Starts the signed-in account’s enrollment anew after the realm terminated the last one; answers `201` with `Location` of the account’s enrollment.',
          row: 'ACT-93',
        }),
        'enrollment-resumption': change({
          errorCodes: enrollmentCodes,
          operation: portalOperations.enrollmentResume,
          purpose:
            'Resumes the signed-in account’s enrollment, for example once its e-mail is verified; answers `201` with `Location` of the account’s enrollment.',
          row: 'ACT-92',
        }),
        password: change({
          errorCodes: [...portalAccountChangeCodes, 'PORTAL_CURRENT_PASSWORD_INVALID'],
          operation: portalOperations.changePassword,
          purpose:
            'Changes the signed-in account’s password; a wrong current password is `400` PORTAL_CURRENT_PASSWORD_INVALID. Neither password is answered or logged.',
          row: 'ACT-96',
        }),
        'password-reset': change({
          errorCodes: linkCodes,
          operation: portalOperations.resetPassword,
          purpose:
            'Sets a new password with the one-time credential of a password reset e-mail. A used or expired credential is `400` PORTAL_LINK_INVALID. Neither the credential nor the password is answered or logged.',
          row: 'ACT-97',
        }),
        'password-reset-request': change({
          errorCodes: portalChangeCodes,
          operation: portalOperations.requestPasswordReset,
          purpose: 'Sends a password reset e-mail; the answer is the same whether the address has an account or not.',
          row: 'ACT-90',
        }),
        profile: change({
          errorCodes: revisedCodes,
          operation: portalOperations.profileUpdate,
          purpose:
            "Replaces the customer's own contact profile, naming the `version` it replaces (`409` ACTION_REVISION_CONFLICT when it changed meanwhile).",
          row: 'ACT-94',
        }),
        'sign-in': change({
          b2b: true,
          errorCodes: signInCodes,
          operation: portalOperations.signIn,
          purpose:
            'Signs the shopper in with e-mail and password; answers `201` with `Location` of the portal account and the new session’s cookies. `MFA_REQUIRED` names the second factors the realm asks first. A wrong e-mail or password is `401` PORTAL_CREDENTIALS_INVALID, an unverified address `403` PORTAL_EMAIL_UNVERIFIED. The password is never answered or logged. A staff member acting as a customer sends the one-time `staffCode` of the administration instead; a used or late one is `401` PORTAL_CREDENTIALS_INVALID.',
          row: 'ACT-88',
        }),
        'sign-out': change({
          b2b: true,
          errorCodes: portalChangeCodes,
          operation: portalOperations.signOut,
          purpose: 'Signs the presented portal session out; answers `204` with the cookies that clear it.',
          row: 'ACT-89',
        }),
      }),
    ),
);
