import { Effect, Result, Schema } from 'effect';

import {
  AuthenticationNamespaceIdSchema,
  AuthenticationNamespaceRegistrationSchema,
} from './external-identity-contracts.ts';
import { authenticationNamespaceRegistryLayer } from './external-identity/verifier.ts';

/** The namespace the Shell's staff provider (Better Auth) binds users and API keys in. */
export const STAFF_AUTHENTICATION_NAMESPACE_ID = Result.getOrThrow(
  Schema.decodeResult(AuthenticationNamespaceIdSchema)('ontos.staff.better-auth.v1'),
);

/**
 * The staff namespace registration for the given receiving audiences. Every Shell-issued gateway
 * assertion for a staff session or API key names this namespace, and Core revalidates it against
 * the receiving runtime's registry before any authorization runs, so each runtime that serves
 * those assertions registers it for exactly the audiences it serves.
 */
export const staffAuthenticationNamespaceRegistration = (allowedAudiences: readonly string[]) =>
  Schema.decodeEffect(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences,
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    provider: 'better_auth',
    requiresOperationAdmission: false,
    reservationPrincipalKind: 'human',
    subjectTypes: ['user', 'api_key'],
    trustedAttesterPrincipalIds: [],
  });

export const STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID = Result.getOrThrow(
  Schema.decodeResult(AuthenticationNamespaceIdSchema)('ontos.storefront.better-auth.oauth-client.v1'),
);

export const storefrontOAuthAuthenticationNamespaceRegistration = (allowedAudiences: readonly string[]) =>
  Schema.decodeEffect(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences,
    authenticationNamespaceId: STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID,
    provider: 'better_auth',
    requiresOperationAdmission: false,
    reservationPrincipalKind: 'service',
    subjectTypes: ['oauth_client'],
    trustedAttesterPrincipalIds: [],
  });

/** Registers separate human/API-key and OAuth-machine provider identities for the receiving audience. */
export const staffAuthenticationNamespaceRegistryLayer = (allowedAudiences: readonly string[]) =>
  authenticationNamespaceRegistryLayer(
    Effect.all(
      [
        staffAuthenticationNamespaceRegistration(allowedAudiences),
        storefrontOAuthAuthenticationNamespaceRegistration(allowedAudiences),
      ],
      { concurrency: 2 },
    ),
  );
