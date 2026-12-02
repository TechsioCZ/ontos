import { OperationContextUnavailable, isVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { readScopedAdmittedWorkload } from '@app/core-runtime/access/enforcement';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect } from 'effect';

export const guestDiscoveryWorkload = 'commerce.storefront.guest-discovery';

export const readGuestDiscoveryAdmission = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  readScopedAdmittedWorkload(transaction, scope, guestDiscoveryWorkload).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Storefront guest discovery admission could not be verified',
        }),
        'cause',
        { value: cause },
      ),
    ),
  );

export const isStorefrontOAuthRequester = (scope: OperationalScope) =>
  scope.authMethod === 'oauth_client' &&
  scope.authenticationNamespaceId === STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID &&
  isVerifiedGatewayPrincipalContext(scope) &&
  readVerifiedGatewayWorkload(scope) === undefined;
