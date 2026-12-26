/**
 * The Commerce Storefront API asks a Quantity, Currency or Payment Terms resolution only for a purchase candidate it
 * holds a purchase-purpose context for (#1950, #1959, #1960, #1930). Without one the owner has nothing to verify the
 * resolution against, so the request is refused before any owner fact is read.
 */
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { readVerifiedGatewayActor } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect } from 'effect';

export const STOREFRONT_API_APP = 'commerce-storefront-api' as const;

/**
 * Whether the caller is the Commerce Storefront API acting for the managed storefront client (an API-key subject of the
 * staff namespace) and not for a signed-in customer's session (E29 D2).
 */
export const isStorefrontClientCaller = (scope: OperationalScope): boolean =>
  readVerifiedGatewayActor(scope)?.appId === STOREFRONT_API_APP &&
  scope.authMethod === 'api_key' &&
  scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID;

/**
 * A resolution for a signed-in holder is entered as the Storefront workload with the purchase-purpose context as the
 * proof of the holder: a customer's own session, or any other caller, is refused before any owner fact is read, so the
 * two modes cannot be mixed. A Guest needs no such proof of a person and is not asked for it here.
 */
export const requireStorefrontClientForSignedIn = (
  scope: OperationalScope,
  signedIn: boolean,
): Effect.Effect<void, ReadPermissionDenied> =>
  signedIn && !isStorefrontClientCaller(scope)
    ? Effect.fail(
        new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'A signed-in holder is resolved only for the Commerce Storefront API acting as the storefront client',
        }),
      )
    : Effect.void;

export const requireCandidateFromStorefront = (
  scope: OperationalScope,
  namesCandidate: boolean,
): Effect.Effect<void, ReadPermissionDenied> =>
  !namesCandidate && readVerifiedGatewayActor(scope)?.appId === STOREFRONT_API_APP
    ? Effect.fail(
        new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'The Commerce Storefront API resolves only a purchase candidate bound to a purchase-purpose context',
        }),
      )
    : Effect.void;
