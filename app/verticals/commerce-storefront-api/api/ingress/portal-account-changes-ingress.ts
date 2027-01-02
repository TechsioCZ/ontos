import type { StorefrontPublicChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  StorefrontPortalConsentSchema,
  StorefrontPortalEnrollmentSchema,
  StorefrontPortalProfileSchema,
} from '@app/commerce-storefront-api-contracts/portal-account';
import {
  StorefrontPortalEmailVerifiedSchema,
  StorefrontPortalPasswordResetOutcomeSchema,
  StorefrontPortalSignedInSchema,
  StorefrontPortalStaffSignInSchema,
} from '@app/commerce-storefront-api-contracts/portal-account-changes';
import type {
  StorefrontPortalAddressCommand,
  StorefrontPortalConsentChange,
  StorefrontPortalEmail,
  StorefrontPortalEmailVerification,
  StorefrontPortalPasswordChange,
  StorefrontPortalPasswordReset,
  StorefrontPortalProfileChange,
  StorefrontPortalSignIn,
} from '@app/commerce-storefront-api-contracts/portal-account-changes';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';
import { HttpApiSchema } from 'effect/http-api';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { storefrontLocation } from './change-semantics.ts';
import { publicAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import {
  answerWithCookies,
  callRealm,
  hasRealmCode,
  portalCookieHeaders,
  realmAnswer,
  requireShopperOrigin,
} from './portal-realm.ts';
import type { RealmAnswer, RealmCall } from './portal-realm.ts';
import type { OwnerCause } from './owner-outcome-mapping.ts';

/*
 * Demo divergence (demo/sales-crm only): the changes of a demo storefront's shopper at the Commerce Portal realm
 * (`portal-account-changes` of the contracts). Each is one realm operation, sent once with the shopper's admitted
 * origin and, where it has one, portal session; the realm reads no Idempotency-Key.
 */

export const portalAccountChangesChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.portal-account-changes',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

interface Incoming<Payload> {
  readonly payload: Payload;
  readonly request: HttpServerRequest.HttpServerRequest;
}

/** Sends one realm change once: the shopper's origin is required, and the change counts as sent from here on. */
const sendChange = (
  channel: StorefrontPublicChangeChannelContext,
  request: HttpServerRequest.HttpServerRequest,
  call: RealmCall,
) =>
  requireShopperOrigin(channel, request).pipe(
    Effect.andThen(channel.change.forwarding),
    // Named by its path alone: the query of an e-mail link carries the link's credential.
    Effect.andThen(callRealm(channel, request, { ...call, write: call.path.slice(1).split('?', 1).join('') })),
  );

/** One realm change answered `200` with the realm's body, decoded with the route's public schema. */
const changeAt =
  <Payload, Body, Encoded>(
    path: RealmCall['path'],
    schema: Schema.Codec<Body, Encoded>,
    body: (payload: Payload) => Schema.Json,
    refusal?: (answer: RealmAnswer) => OwnerCause | undefined,
  ) =>
  ({ payload, request }: Incoming<Payload>, channel: StorefrontPublicChangeChannelContext) =>
    sendChange(channel, request, { body: body(payload), method: 'POST', path }).pipe(
      Effect.flatMap((answer) =>
        realmAnswer(channel, answer, schema, 'change', refusal).pipe(
          Effect.map((decoded) => answerWithCookies(decoded, answer)),
        ),
      ),
    );

/** A realm change that answers the account's enrollment, created at `Location`. */
const enrollmentAt =
  (path: RealmCall['path']) =>
  ({ request }: Incoming<object>, channel: StorefrontPublicChangeChannelContext) =>
    sendChange(channel, request, { body: {}, method: 'POST', path }).pipe(
      Effect.flatMap((answer) =>
        realmAnswer(channel, answer, StorefrontPortalEnrollmentSchema, 'change').pipe(
          Effect.map((enrollment) =>
            HttpApiSchema.withHeaders({
              body: enrollment,
              headers: {
                ...portalCookieHeaders(answer),
                location: storefrontLocation('portal-account.enrollment', {}),
              },
            }),
          ),
        ),
      ),
    );

/** A wrong e-mail or password is the shopper's to correct, not a session the realm refused. */
const signInRefusal = (answer: RealmAnswer): OwnerCause | undefined =>
  answer.status === 401 ? { code: 'PORTAL_CREDENTIALS_INVALID' } : undefined;

const isStaffSignIn = Schema.is(StorefrontPortalStaffSignInSchema);

const signIn = (
  { payload, request }: Incoming<StorefrontPortalSignIn>,
  channel: StorefrontPublicChangeChannelContext,
) =>
  sendChange(
    channel,
    request,
    isStaffSignIn(payload)
      ? {
          body: { code: Redacted.value(payload.staffCode) },
          method: 'POST',
          path: '/sign-in/staff-impersonation',
        }
      : {
          body: {
            email: payload.email,
            password: Redacted.value(payload.password),
            rememberMe: payload.rememberMe ?? false,
          },
          method: 'POST',
          path: '/sign-in/email',
        },
  ).pipe(
    Effect.flatMap((answer) =>
      realmAnswer(channel, answer, StorefrontPortalSignedInSchema, 'change', signInRefusal).pipe(
        Effect.map((signedIn) =>
          HttpApiSchema.withHeaders({
            body: signedIn,
            headers: { ...portalCookieHeaders(answer), location: storefrontLocation('portal-account.session', {}) },
          }),
        ),
      ),
    ),
  );

const SignedOutSchema = Schema.Struct({ outcome: Schema.Literal('SESSION_REVOKED') });

const signOut = (
  { request }: { readonly request: HttpServerRequest.HttpServerRequest },
  channel: StorefrontPublicChangeChannelContext,
) =>
  sendChange(channel, request, { body: {}, method: 'POST', path: '/sign-out' }).pipe(
    Effect.flatMap((answer) =>
      realmAnswer(channel, answer, SignedOutSchema, 'change').pipe(
        Effect.andThen(Effect.void),
        Effect.map((body) => HttpApiSchema.withHeaders({ body, headers: portalCookieHeaders(answer) })),
      ),
    ),
  );

/** A wrong current password is the shopper's to correct. */
const passwordRefusal = (answer: RealmAnswer): OwnerCause | undefined =>
  hasRealmCode(answer, 'current_password_invalid') ? { code: 'PORTAL_CURRENT_PASSWORD_INVALID' } : undefined;

/** A recovery or verification credential the realm rejects is a used or expired link, whatever the provider says. */
const linkRefusal = (answer: RealmAnswer): OwnerCause | undefined =>
  answer.status === 400 && !hasRealmCode(answer, 'invalid_request') ? { code: 'PORTAL_LINK_INVALID' } : undefined;

const PasswordChangedSchema = Schema.Struct({ outcome: Schema.Literal('PASSWORD_CHANGED') });
const AddressSavedSchema = Schema.Struct({ outcome: Schema.Literal('SAVED') });
const RecoveryStartedSchema = Schema.Struct({ outcome: Schema.Literal('ACCOUNT_RECOVERY_STARTED') });
const VerificationRequestedSchema = Schema.Struct({ outcome: Schema.Literal('EMAIL_VERIFICATION_REQUESTED') });

const email = ({ email: address }: StorefrontPortalEmail) => ({ email: address });

/** E-mail verification is a realm `GET` of the e-mail link: the credential travels in its query, never a log. */
const verifyEmail = (
  { payload, request }: Incoming<StorefrontPortalEmailVerification>,
  channel: StorefrontPublicChangeChannelContext,
) =>
  sendChange(channel, request, {
    method: 'GET',
    path: `/verify-email?${new URLSearchParams({ token: Redacted.value(payload.token) }).toString()}`,
  }).pipe(
    Effect.flatMap((answer) =>
      realmAnswer(channel, answer, StorefrontPortalEmailVerifiedSchema, 'change', linkRefusal).pipe(
        Effect.map((verified) => answerWithCookies(verified, answer)),
      ),
    ),
  );

export const portalAccountChangesChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'portal-account-changes',
  (handlers) =>
    handlers
      .handle('sign-in', publicAction({ channels: ['B2C', 'B2B'], routeKey: 'portal-account-changes.sign-in' }, signIn))
      .handle(
        'sign-out',
        publicAction({ channels: ['B2C', 'B2B'], routeKey: 'portal-account-changes.sign-out' }, signOut),
      )
      .handle(
        'enrollment-resumption',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.enrollment-resumption' },
          enrollmentAt('/enrollment/current/resume'),
        ),
      )
      .handle(
        'enrollment-restart',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.enrollment-restart' },
          enrollmentAt('/enrollment/current/restart'),
        ),
      )
      .handle(
        'profile',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.profile' },
          changeAt('/customer-profile', StorefrontPortalProfileSchema, (profile: StorefrontPortalProfileChange) => ({
            ...profile,
          })),
        ),
      )
      .handle(
        'consent',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.consent' },
          changeAt('/customer-consent', StorefrontPortalConsentSchema, (consent: StorefrontPortalConsentChange) => ({
            ...consent,
          })),
        ),
      )
      .handle(
        'password',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.password' },
          changeAt(
            '/change-password',
            PasswordChangedSchema,
            ({ currentPassword, newPassword }: StorefrontPortalPasswordChange) => ({
              currentPassword: Redacted.value(currentPassword),
              newPassword: Redacted.value(newPassword),
            }),
            passwordRefusal,
          ),
        ),
      )
      .handle(
        'address-book',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.address-book' },
          changeAt('/customer-address-book', AddressSavedSchema, (command: StorefrontPortalAddressCommand) => ({
            ...command,
          })),
        ),
      )
      .handle(
        'password-reset-request',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.password-reset-request' },
          changeAt('/request-password-reset', RecoveryStartedSchema, email),
        ),
      )
      .handle(
        'password-reset',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.password-reset' },
          changeAt(
            '/reset-password',
            StorefrontPortalPasswordResetOutcomeSchema,
            ({ newPassword, token }: StorefrontPortalPasswordReset) => ({
              newPassword: Redacted.value(newPassword),
              token: Redacted.value(token),
            }),
            linkRefusal,
          ),
        ),
      )
      .handle(
        'email-verification-request',
        publicAction(
          { channels: ['B2C'], routeKey: 'portal-account-changes.email-verification-request' },
          changeAt('/send-verification-email', VerificationRequestedSchema, email),
        ),
      )
      .handle(
        'email-verification',
        publicAction({ channels: ['B2C'], routeKey: 'portal-account-changes.email-verification' }, verifyEmail),
      ),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(portalAccountChangesChannelEntrypoint)),
  Layer.provide(FetchHttpClient.layer),
);
