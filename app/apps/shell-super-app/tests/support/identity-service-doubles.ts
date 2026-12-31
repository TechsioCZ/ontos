import type { PrincipalResolverService } from '@app/core-runtime';
import { Effect } from 'effect';

import type { ApiKeyServiceContract } from '../../api/auth/api-key-service.ts';
import type { GatewayIssuerService } from '../../api/auth/gateway-issuer-service.ts';

const unconfigured = (operation: string) => Effect.die(`${operation} is not configured in this test`);

const apiKeyDefaults: ApiKeyServiceContract = {
  clearPendingCleanup: () => unconfigured('clearPendingCleanup'),
  issue: () => unconfigured('issue'),
  issueServerOwned: () => unconfigured('issueServerOwned'),
  metadata: () => unconfigured('metadata'),
  pendingCleanup: () => unconfigured('pendingCleanup'),
  register: () => unconfigured('register'),
  registeredKeyId: () => unconfigured('registeredKeyId'),
  removeUnbound: () => unconfigured('removeUnbound'),
  setEnabled: () => unconfigured('setEnabled'),
  verify: () => unconfigured('verify'),
};

const principalResolverDefaults: PrincipalResolverService = {
  authenticationNamespaceId: 'test.staff.better-auth.v1',
  listAvailableTenants: () => unconfigured('listAvailableTenants'),
  loadApiKeyBindingForAdministration: () => unconfigured('loadApiKeyBindingForAdministration'),
  resolveApiKeyBindingSubject: () => unconfigured('resolveApiKeyBindingSubject'),
  resolveBetterAuthApiKey: () => unconfigured('resolveBetterAuthApiKey'),
  resolveBetterAuthUserForPrincipal: () => unconfigured('resolveBetterAuthUserForPrincipal'),
  resolveBetterAuthUserForTenant: () => unconfigured('resolveBetterAuthUserForTenant'),
  resolveDefaultBetterAuthUser: () => unconfigured('resolveDefaultBetterAuthUser'),
  resolveExternalUserBindingSubject: () => unconfigured('resolveExternalUserBindingSubject'),
  resolveProviderSubject: () => unconfigured('resolveProviderSubject'),
  resolveServicePrincipalApiKeys: () => unconfigured('resolveServicePrincipalApiKeys'),
  verifySupportImpersonationStarted: () => unconfigured('verifySupportImpersonationStarted'),
};

export const makeApiKeyServiceDouble = (overrides: Partial<ApiKeyServiceContract> = {}): ApiKeyServiceContract => ({
  ...apiKeyDefaults,
  ...overrides,
});

export const makePrincipalResolverDouble = (
  overrides: Partial<PrincipalResolverService> = {},
): PrincipalResolverService => ({ ...principalResolverDefaults, ...overrides });

const gatewayIssuerDefaults: GatewayIssuerService = {
  issue: () => unconfigured('issue'),
  issueDocument: () => unconfigured('issueDocument'),
  issueSymmy: () => unconfigured('issueSymmy'),
  now: () => Effect.succeed(1_700_000_000),
};

export const makeGatewayIssuerDouble = (overrides: Partial<GatewayIssuerService> = {}): GatewayIssuerService => ({
  ...gatewayIssuerDefaults,
  ...overrides,
});
