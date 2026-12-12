import { Effect, Option } from 'effect';
import { rs } from 'effect-rstest';

import type { SupportAuthProvider, SupportImpersonationStore } from '../../api/auth/impersonation-service.ts';
import type { AuthenticationServiceContract, ShellContextResult, ShellSessionRead } from '../../api/auth/service.ts';

const unconfiguredEffect = (operation: string) => Effect.die(`${operation} is not configured in this test`);
const authenticationDefaults: AuthenticationServiceContract = {
  availableTenants: () => unconfiguredEffect('availableTenants'),
  createFixtureUser: () => unconfiguredEffect('createFixtureUser'),
  currentSession: () => unconfiguredEffect('currentSession'),
  readShellSession: () => unconfiguredEffect('readShellSession'),
  resolveDocumentContext: () => unconfiguredEffect('resolveDocumentContext'),
  resolveShellContext: () => unconfiguredEffect('resolveShellContext'),
  resolveTenantContext: () => unconfiguredEffect('resolveTenantContext'),
  signIn: () => unconfiguredEffect('signIn'),
  signOut: () => unconfiguredEffect('signOut'),
  switchLegalEntity: () => unconfiguredEffect('switchLegalEntity'),
  switchTenant: () => unconfiguredEffect('switchTenant'),
  switchToTenantContext: () => unconfiguredEffect('switchToTenantContext'),
};

const providerDefaults: SupportAuthProvider['api'] = {
  getSession: rs.fn<SupportAuthProvider['api']['getSession']>().mockReturnValue(unconfiguredEffect('getSession')),
  impersonateUser: rs
    .fn<SupportAuthProvider['api']['impersonateUser']>()
    .mockReturnValue(unconfiguredEffect('impersonateUser')),
  stopImpersonating: rs
    .fn<SupportAuthProvider['api']['stopImpersonating']>()
    .mockReturnValue(unconfiguredEffect('stopImpersonating')),
};

const storeDefaults: SupportImpersonationStore = {
  deleteRecovery: () => unconfiguredEffect('deleteRecovery'),
  deleteSession: () => unconfiguredEffect('deleteSession'),
  insertRecovery: () => unconfiguredEffect('insertRecovery'),
  loadExpiredRecovery: () => unconfiguredEffect('loadExpiredRecovery'),
  loadOriginalSession: () => unconfiguredEffect('loadOriginalSession'),
  loadRecoveries: () => unconfiguredEffect('loadRecoveries'),
  updateImpersonationSession: () => unconfiguredEffect('updateImpersonationSession'),
};

/** An already decided test context, exposed through the session-read contract. */
export const makeShellSessionRead = (context: ShellContextResult): ShellSessionRead =>
  context.state === 'anonymous'
    ? { setCookieHeaders: context.setCookieHeaders, state: 'anonymous' }
    : {
        complete: Effect.succeed(context),
        savedPrincipal: context.state === 'authenticated' ? Option.some(context.principal) : Option.none(),
        setCookieHeaders: context.setCookieHeaders,
        state: 'authenticated',
      };

export const makeAuthenticationServiceDouble = (
  overrides: Partial<AuthenticationServiceContract> = {},
): AuthenticationServiceContract => ({
  ...authenticationDefaults,
  ...overrides,
});

export const makeSupportAuthProviderDouble = (
  overrides: Partial<SupportAuthProvider['api']> = {},
): SupportAuthProvider => ({ api: { ...providerDefaults, ...overrides } });

export const makeSupportImpersonationStoreDouble = (
  overrides: Partial<SupportImpersonationStore> = {},
): SupportImpersonationStore => ({ ...storeDefaults, ...overrides });
