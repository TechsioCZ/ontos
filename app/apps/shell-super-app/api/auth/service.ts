import { RefusalObserver } from './db/access-refusals.ts';
import type {
  AvailableTenant,
  LegalEntityContext,
  PrincipalResolutionError,
  ResolvedPrincipalIdentity,
  TrustedPrincipalContext,
} from '@app/core-runtime';
import {
  isDatabaseUnavailableFailure,
  PrincipalResolver,
  recordSupportImpersonationAction,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import type { APIError } from 'better-auth';
import { isAPIError } from 'better-auth/api';
import { getCookies } from 'better-auth/cookies';
import { Cause, Context, DateTime, Effect, Layer, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { empty as emptyCookies, expireCookieUnsafe, toSetCookieHeaders } from 'effect/http/Cookies';

import { auditStaffSignIn, auditStaffSignOut } from './db/staff-security-events.ts';
import { reserveStaffSignIn, staffSignInDigest } from './db/staff-sign-in-throttle.ts';
import { AuthDatabase } from './db/client.ts';
import { AuthConfig } from './config.ts';
import {
  AUTH_OPERATION_TIMEOUT_MS,
  observeAuthenticationPhase,
  observeSignInPhase,
  withAuthenticationTimeout,
} from './observability.ts';
import { BetterAuthFramework, FORBIDDEN_IDENTITY_CODE, IDENTITY_UNAVAILABLE_CODE } from './better-auth-framework.ts';
import { observeGatewayPhase } from './gateway-timing.ts';
import { SupportImpersonationCorrelationId } from './support-impersonation-correlation-id.ts';
import type { AuthConfigValue } from './config.ts';
import {
  AuthenticationInternalError,
  AuthenticationUnavailableError,
  InvalidCredentialsError,
  OntosIdentityForbiddenError,
  TenantAccessForbiddenError,
} from './errors.ts';
import { OAuthEndpointGuards } from './oauth-server/endpoint-guards.ts';
import type { OAuthServerEndpoint } from './oauth-server/policy.ts';
import type {
  AuthenticationRuntimeError,
  AuthenticationUnavailableFailure,
  AuthenticationUnavailableReason,
  OntosIdentityForbiddenFailure,
  StaffSignInThrottled,
  SwitchTenantRuntimeError,
  TenantAccessForbiddenFailure,
} from './errors.ts';
import type { LegalEntitySelectionForbiddenError } from './legal-entity-selection.ts';
import {
  LegalEntitySelectionUnavailableError,
  canSelectTenantContext,
  resolveAuthorizedLegalEntities,
  validateAuthorizedLegalEntity,
} from './legal-entity-selection.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

const SelectedContextKindSchema = Schema.Literals(['company', 'tenant']);
const SESSION_UPDATE_PHASE = 'session.update';
const unavailable = (reason: AuthenticationUnavailableReason) => new AuthenticationUnavailableError({ reason });

type AuthenticationSecretInput = Redacted.Redacted | string;

type FixtureUserProvision = (
  email: string,
  name: string,
  authenticationSecret: AuthenticationSecretInput,
) => Effect.Effect<string, AuthenticationRuntimeError>;

const revealAuthenticationSecret = (input: AuthenticationSecretInput): string =>
  Redacted.isRedacted(input) ? Redacted.value(input) : input;

interface SafeTenantIdentity {
  readonly displayName: string;
  readonly email: string;
  readonly impersonating?: true;
  readonly principalId: string;
  readonly tenantId: string;
}

interface SafeAuthenticatedIdentity extends SafeTenantIdentity {
  readonly legalEntityId: string;
  readonly legalName: string;
}

interface AuthenticationResult {
  readonly identity: SafeTenantIdentity;
  readonly setCookieHeaders: readonly string[];
}

type TenantContextResult =
  | {
      readonly setCookieHeaders: readonly string[];
      readonly state: 'anonymous';
    }
  | {
      readonly identity: SafeTenantIdentity;
      readonly principal: TrustedPrincipalContext;
      readonly setCookieHeaders: readonly string[];
      readonly state: 'authenticated';
    };

interface CurrentSessionResult {
  readonly identity: SafeTenantIdentity | null;
  readonly setCookieHeaders: readonly string[];
}

interface SignOutResult {
  readonly setCookieHeaders: readonly string[];
}

interface AvailableTenantsResult {
  readonly setCookieHeaders: readonly string[];
  readonly tenants: readonly AvailableTenant[];
}

interface SwitchTenantResult {
  readonly selectedTenantId: string;
  readonly setCookieHeaders: readonly string[];
}

interface AnonymousResolvedSession {
  readonly setCookieHeaders: readonly string[];
  readonly state: 'anonymous';
}

interface AuthenticatedResolvedSession {
  readonly identity: SafeTenantIdentity;
  readonly principal: TrustedPrincipalContext;
  readonly savedLegalEntityId?: string;
  readonly selectedContextKind: typeof SelectedContextKindSchema.Type;
  readonly selectedTenantId: string;
  readonly setCookieHeaders: readonly string[];
  readonly state: 'authenticated';
  readonly userId: string;
}

type ResolvedSession = AnonymousResolvedSession | AuthenticatedResolvedSession;
type ResolvedSessionEffect = Effect.Effect<ResolvedSession, AuthenticationRuntimeError, AccessDecisionGate>;

interface SupportImpersonationLifecycle {
  readonly actionId: string;
  readonly originalAuthBindingId: string;
  readonly originalPrincipalId: string;
  readonly originalSessionId: string;
  readonly reason: string;
  readonly targetPrincipalId: string;
}

interface ResolvedTenantIdentity {
  readonly identity: SafeTenantIdentity;
  readonly principal: TrustedPrincipalContext;
}

type ResolveImpersonatedIdentity = (
  user: { readonly email: string; readonly id: string },
  originalBetterAuthUserId: string,
  tenantId: string,
  sessionId: string,
  lifecycle: SupportImpersonationLifecycle,
) => Effect.Effect<
  ResolvedTenantIdentity,
  AuthenticationUnavailableFailure | OntosIdentityForbiddenFailure,
  AccessDecisionGate
>;

type ResolveShellContext = (
  requestHeaders: Headers,
) => Effect.Effect<ShellContextResult, AuthenticationRuntimeError, AccessDecisionGate | LegalEntityContext>;

type ResolveAuthenticatedContext = (
  resolved: AuthenticatedResolvedSession,
  requestHeaders: Headers,
) => Effect.Effect<
  Exclude<ShellContextResult, { readonly state: 'anonymous' }>,
  AuthenticationRuntimeError,
  AccessDecisionGate | LegalEntityContext
>;

/** A session read without its company selection decided (`readShellSession`). */
export type ShellSessionRead =
  | {
      readonly setCookieHeaders: readonly string[];
      readonly state: 'anonymous';
    }
  | {
      /** The decided context; its cookie headers repeat `setCookieHeaders` and add any selection update. */
      readonly complete: Effect.Effect<
        Exclude<ShellContextResult, { readonly state: 'anonymous' }>,
        AuthenticationRuntimeError,
        AccessDecisionGate | LegalEntityContext
      >;
      /** The principal in the company the session saved; none without a saved company. */
      readonly savedPrincipal: Option.Option<TrustedPrincipalContext>;
      readonly setCookieHeaders: readonly string[];
      readonly state: 'authenticated';
    };

export type ShellContextResult =
  | {
      readonly availableLegalEntities: readonly { readonly legalEntityId: string; readonly legalName: string }[];
      readonly identity: SafeTenantIdentity;
      readonly principal: TrustedPrincipalContext;
      readonly setCookieHeaders: readonly string[];
      readonly state: 'tenant_authenticated';
    }
  | {
      readonly setCookieHeaders: readonly string[];
      readonly state: 'anonymous';
    }
  | {
      readonly availableLegalEntities: readonly {
        readonly legalEntityId: string;
        readonly legalName: string;
      }[];
      readonly identity: SafeAuthenticatedIdentity;
      readonly principal: TrustedPrincipalContext;
      readonly setCookieHeaders: readonly string[];
      readonly state: 'authenticated';
    }
  | {
      readonly availableLegalEntities: readonly {
        readonly legalEntityId: string;
        readonly legalName: string;
      }[];
      readonly identity: SafeTenantIdentity;
      readonly principal: TrustedPrincipalContext;
      readonly setCookieHeaders: readonly string[];
      readonly state: 'selection_required';
    }
  | {
      readonly availableLegalEntities: readonly [];
      readonly identity: SafeTenantIdentity;
      readonly principal: TrustedPrincipalContext;
      readonly setCookieHeaders: readonly string[];
      readonly state: 'access_blocked';
    };

export interface AuthenticationServiceContract {
  readonly availableTenants: (
    requestHeaders: Headers,
  ) => Effect.Effect<AvailableTenantsResult, AuthenticationRuntimeError, AccessDecisionGate>;
  readonly createFixtureUser: FixtureUserProvision;
  readonly currentSession: (
    requestHeaders: Headers,
  ) => Effect.Effect<CurrentSessionResult, AuthenticationRuntimeError, AccessDecisionGate>;
  /** Better Auth OAuth 2.1 authorization server for MCP clients; mounted by api/auth/oauth-server/transport.ts. Optional so test doubles stay valid. */
  readonly oauth?: OAuthServerEndpoint;
  /**
   * The BetterAuth session alone, without deciding the company selection: the principal with the company the session
   * saved, if any, and the deferred completion that decides the selection (`resolveShellContext`'s second half). The
   * staff search fast path answers a caller's kept admission from the saved company and completes only when it cannot.
   */
  readonly readShellSession: (
    requestHeaders: Headers,
  ) => Effect.Effect<ShellSessionRead, AuthenticationRuntimeError, AccessDecisionGate>;
  readonly resolveDocumentContext: (requestHeaders: Headers) => Effect.Effect<
    {
      readonly context: ShellContextResult;
      readonly tenants: Result.Result<AvailableTenantsResult, AuthenticationRuntimeError>;
    },
    AuthenticationRuntimeError,
    AccessDecisionGate | LegalEntityContext
  >;
  readonly resolveShellContext: (
    requestHeaders: Headers,
  ) => Effect.Effect<ShellContextResult, AuthenticationRuntimeError, AccessDecisionGate | LegalEntityContext>;
  readonly resolveTenantContext: (
    requestHeaders: Headers,
  ) => Effect.Effect<TenantContextResult, AuthenticationRuntimeError, AccessDecisionGate>;
  readonly signIn: (
    email: string,
    authenticationSecret: AuthenticationSecretInput,
    requestHeaders: Headers,
  ) => Effect.Effect<AuthenticationResult, AuthenticationRuntimeError | StaffSignInThrottled>;
  readonly signOut: (requestHeaders: Headers) => Effect.Effect<SignOutResult, AuthenticationRuntimeError>;
  readonly switchLegalEntity: (
    legalEntityId: string,
    requestHeaders: Headers,
  ) => Effect.Effect<
    {
      readonly selectedLegalEntityId: string;
      readonly setCookieHeaders: readonly string[];
    },
    AuthenticationRuntimeError | LegalEntitySelectionForbiddenError,
    AccessDecisionGate | LegalEntityContext
  >;
  readonly switchTenant: (
    tenantId: string,
    requestHeaders: Headers,
  ) => Effect.Effect<SwitchTenantResult, SwitchTenantRuntimeError, AccessDecisionGate>;
  readonly switchToTenantContext: (
    requestHeaders: Headers,
  ) => Effect.Effect<
    { readonly setCookieHeaders: readonly string[] },
    AuthenticationRuntimeError | TenantAccessForbiddenFailure,
    AccessDecisionGate
  >;
}

export class AuthenticationService extends Context.Service<AuthenticationService, AuthenticationServiceContract>()(
  '@app/shell-super-app/api/auth/service/AuthenticationService',
) {}

const mapResolverError = (
  error: PrincipalResolutionError,
): AuthenticationUnavailableFailure | OntosIdentityForbiddenFailure =>
  Predicate.isTagged(error, 'PrincipalResolverUnavailableError')
    ? unavailable('principal_resolver_unavailable')
    : new OntosIdentityForbiddenError();

/**
 * The trusted request scope one authentication question is asked in (O66). The correlation id is
 * ambient — the Shell's HTTP handlers publish it for the request — so no operation re-annotates it.
 */
const scopeOf = Effect.fn('AuthenticationService.scopeOf')(function* scopeOfEffect(principal: TrustedPrincipalContext) {
  const correlationId = yield* SupportImpersonationCorrelationId;
  return Object.freeze({ ...principal, correlationId });
});

type TrustedPrincipalContextInput = Readonly<{
  readonly authBindingId: string;
  readonly authContextRef: string;
  readonly authenticationNamespaceId: string;
  readonly authMethod: 'session' | 'support_impersonation';
  readonly impersonatedByPrincipalId?: string;
  readonly principalId: string;
  readonly tenantId: string;
}>;

const mapPrincipalContextDecodeError = (cause: Schema.SchemaError): OntosIdentityForbiddenFailure =>
  new OntosIdentityForbiddenError({ cause });

const decodeTrustedPrincipalContext = (
  input: TrustedPrincipalContextInput,
): Effect.Effect<TrustedPrincipalContext, OntosIdentityForbiddenFailure> =>
  Schema.decodeEffect(TrustedPrincipalContextSchema)(input).pipe(Effect.mapError(mapPrincipalContextDecodeError));

const mapTenantSwitchResolverError = (
  error: PrincipalResolutionError,
): AuthenticationUnavailableFailure | TenantAccessForbiddenFailure =>
  Predicate.isTagged(error, 'PrincipalResolverUnavailableError')
    ? unavailable('principal_resolver_unavailable')
    : new TenantAccessForbiddenError();

const mapLegalEntitySelectionError = (
  error: LegalEntitySelectionForbiddenError | LegalEntitySelectionUnavailableError,
): AuthenticationUnavailableFailure | LegalEntitySelectionForbiddenError =>
  Schema.is(LegalEntitySelectionUnavailableError)(error) ? unavailable('legal_entity_selection_unavailable') : error;

const setCookieHeaders = (headers: Headers): readonly string[] =>
  Predicate.isFunction(headers.getSetCookie) ? headers.getSetCookie() : [];

const toSafeIdentity = (email: string, principal: ResolvedPrincipalIdentity): SafeTenantIdentity => ({
  displayName: principal.displayName,
  email,
  principalId: principal.principalId,
  tenantId: principal.tenantId,
});

const isInvalidImpersonationLifecycle = (
  target: ResolvedPrincipalIdentity,
  original: ResolvedPrincipalIdentity,
  lifecycle: SupportImpersonationLifecycle,
): boolean =>
  target.principalId === original.principalId ||
  target.principalId !== lifecycle.targetPrincipalId ||
  original.principalId !== lifecycle.originalPrincipalId ||
  original.authBindingId !== lifecycle.originalAuthBindingId ||
  lifecycle.originalSessionId.length === 0 ||
  lifecycle.reason.trim().length === 0 ||
  lifecycle.reason.length > 500;

const mapApiError = (error: APIError): AuthenticationRuntimeError | undefined => {
  const code =
    Predicate.isObjectKeyword(error.body) && error.body !== null && 'code' in error.body ? error.body.code : undefined;

  if (code === FORBIDDEN_IDENTITY_CODE) {
    return new OntosIdentityForbiddenError();
  }

  if (code === IDENTITY_UNAVAILABLE_CODE) {
    return unavailable('principal_resolver_unavailable');
  }

  if (error.statusCode === 503) {
    return unavailable('auth_api_unavailable');
  }

  if (error.statusCode === 400 || error.statusCode === 401 || error.statusCode === 403) {
    return new InvalidCredentialsError();
  }
  return undefined;
};

const mapKnownRuntimeError = <Failure>(error: Failure): AuthenticationRuntimeError | undefined => {
  if (isAPIError(error)) {
    const known = mapApiError(error);
    if (known !== undefined) {
      return known;
    }
  }

  if (isDatabaseUnavailableFailure(error)) {
    return unavailable('database_unavailable');
  }

  return undefined;
};

const mapRuntimeError = <Failure>(error: Failure): AuthenticationRuntimeError => {
  const knownError = mapKnownRuntimeError(error);
  if (knownError !== undefined) {
    return knownError;
  }

  if (isAPIError(error) && error.statusCode >= 500) {
    return unavailable('auth_api_error');
  }

  return new AuthenticationInternalError();
};

const mapSessionUpdateError = <Failure>(error: Failure): AuthenticationRuntimeError => {
  const knownError = mapKnownRuntimeError(error);
  if (knownError !== undefined) {
    return knownError;
  }

  // Effect.tryPromise treats a catch-mapper throw as a defect. Keep the private rejection intact so
  // the owning HTTP boundary can log its full cause with correlation context before returning 500.
  throw error;
};

const fallbackClearingCookies = (configuration: AuthConfigValue): readonly string[] => {
  const authCookies = getCookies({
    advanced: {
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax',
        secure: configuration.secureCookies,
      },
      useSecureCookies: configuration.secureCookies,
    },
    baseURL: configuration.baseUrl,
  });
  const cookieOptions = {
    httpOnly: true,
    path: '/',
    sameSite: 'lax' as const,
    secure: configuration.secureCookies,
  };
  const sessionTokenExpired = expireCookieUnsafe(emptyCookies, authCookies.sessionToken.name, cookieOptions);
  const sessionDataExpired = expireCookieUnsafe(sessionTokenExpired, authCookies.sessionData.name, cookieOptions);
  const allExpired = expireCookieUnsafe(sessionDataExpired, authCookies.dontRememberToken.name, cookieOptions);
  return toSetCookieHeaders(allExpired);
};

/** Consumes the native framework and guard Layers without hiding either producer's requirements. */
export const makeAuthenticationService = Effect.fn('AuthenticationService.make')(
  function* makeAuthenticationServiceEffect() {
    const configuration = yield* AuthConfig;
    const database = yield* AuthDatabase;
    const resolver = yield* PrincipalResolver;
    const framework = yield* BetterAuthFramework;
    const oauthGuards = yield* OAuthEndpointGuards;
    const { callAuth, issuer: oauthIssuer } = framework;

    const resolveIdentity = (
      user: {
        readonly email: string;
        readonly id: string;
      },
      tenantId: string,
      sessionId: string,
    ): Effect.Effect<
      {
        readonly identity: SafeTenantIdentity;
        readonly principal: TrustedPrincipalContext;
      },
      AuthenticationUnavailableFailure | OntosIdentityForbiddenFailure
    > =>
      resolver.resolveBetterAuthUserForTenant(user.id, tenantId).pipe(
        Effect.mapError(mapResolverError),
        Effect.flatMap((principal) =>
          decodeTrustedPrincipalContext({
            authBindingId: principal.authBindingId,
            authContextRef: `better-auth-session:${sessionId}`,
            authenticationNamespaceId: resolver.authenticationNamespaceId,
            authMethod: 'session',
            principalId: principal.principalId,
            tenantId: principal.tenantId,
          }).pipe(
            Effect.map((trustedPrincipal) => ({
              identity: toSafeIdentity(user.email, principal),
              principal: trustedPrincipal,
            })),
          ),
        ),
      );

    const resolveDefaultIdentity = (
      user: {
        readonly email: string;
        readonly id: string;
      },
      sessionId: string,
    ): Effect.Effect<
      {
        readonly identity: SafeTenantIdentity;
        readonly principal: TrustedPrincipalContext;
      },
      AuthenticationUnavailableFailure | OntosIdentityForbiddenFailure
    > =>
      resolver.resolveDefaultBetterAuthUser(user.id).pipe(
        Effect.mapError(mapResolverError),
        Effect.flatMap((principal) =>
          decodeTrustedPrincipalContext({
            authBindingId: principal.authBindingId,
            authContextRef: `better-auth-session:${sessionId}`,
            authenticationNamespaceId: resolver.authenticationNamespaceId,
            authMethod: 'session',
            principalId: principal.principalId,
            tenantId: principal.tenantId,
          }).pipe(
            Effect.map((trustedPrincipal) => ({
              identity: toSafeIdentity(user.email, principal),
              principal: trustedPrincipal,
            })),
          ),
        ),
      );

    const resolveImpersonatedIdentity: ResolveImpersonatedIdentity = Effect.fn(
      'AuthenticationService.resolveImpersonatedIdentity',
    )(function* resolveImpersonatedIdentityEffect(
      user: { readonly email: string; readonly id: string },
      originalBetterAuthUserId: string,
      tenantId: string,
      sessionId: string,
      lifecycle: SupportImpersonationLifecycle,
    ) {
      const access = yield* AccessDecisionGate;
      const target = yield* resolver
        .resolveBetterAuthUserForTenant(user.id, tenantId)
        .pipe(Effect.mapError(mapResolverError));
      const original = yield* resolver
        .resolveBetterAuthUserForTenant(originalBetterAuthUserId, target.tenantId)
        .pipe(Effect.mapError(mapResolverError));
      if (isInvalidImpersonationLifecycle(target, original, lifecycle)) {
        return yield* new OntosIdentityForbiddenError();
      }
      const { verifySupportImpersonationStarted } = resolver;
      if (!Predicate.isFunction(verifySupportImpersonationStarted)) {
        return yield* unavailable('principal_resolver_unavailable');
      }
      const started = yield* verifySupportImpersonationStarted({
        actionId: lifecycle.actionId,
        originalPrincipalId: original.principalId,
        reason: lifecycle.reason,
        sessionId,
        targetPrincipalId: target.principalId,
        tenantId,
      }).pipe(Effect.mapError(mapResolverError));
      if (!started) {
        return yield* new OntosIdentityForbiddenError();
      }
      const impersonator = yield* decodeTrustedPrincipalContext({
        authBindingId: original.authBindingId,
        authContextRef: `better-auth-session:${sessionId}`,
        authenticationNamespaceId: resolver.authenticationNamespaceId,
        authMethod: 'session',
        principalId: original.principalId,
        tenantId: target.tenantId,
      });
      // Starting an impersonation is the impersonation capability itself (§3.2, O35): the
      // administrator's own authority, asked as that Action's declaration asks it, in the tenant
      // context. The same capability is re-checked on every request of the session by the scope
      // resolver, so a revocation ends the session even without this check; this one keeps the start
      // from ever minting a session the administrator may not hold.
      const decision = yield* access.decide({
        carrier: { accessDeclaration: recordSupportImpersonationAction.descriptor.accessDeclaration },
        legalEntityScope: 'optional',
        now: yield* DateTime.nowAsDate,
        scope: yield* scopeOf(impersonator),
      });
      if (decision.outcome === 'UNAVAILABLE') {
        return yield* new AuthenticationUnavailableError();
      }
      if (decision.outcome !== 'ALLOWED') {
        return yield* new OntosIdentityForbiddenError();
      }
      const principal = yield* decodeTrustedPrincipalContext({
        authBindingId: target.authBindingId,
        authContextRef: `better-auth-session:${sessionId}`,
        authenticationNamespaceId: resolver.authenticationNamespaceId,
        authMethod: 'support_impersonation',
        impersonatedByPrincipalId: original.principalId,
        principalId: target.principalId,
        tenantId: target.tenantId,
      });
      return {
        identity: { ...toSafeIdentity(user.email, target), impersonating: true },
        principal,
      };
    });

    const getSession = (requestHeaders: Headers) =>
      callAuth((provider) =>
        Effect.tryPromise({
          catch: mapRuntimeError,
          try: (provider.api.getSession<false, true>).bind(provider.api, {
            headers: requestHeaders,
            returnHeaders: true,
          }),
        }).pipe(withAuthenticationTimeout('session.read', requestHeaders)),
      );

    const readResolvedSession = (requestHeaders: Headers): ResolvedSessionEffect =>
      getSession(requestHeaders).pipe(
        observeGatewayPhase('session-read'),
        Effect.tap((result) =>
          result.response === null
            ? RefusalObserver.pipe(Effect.map((observe) => observe('session_refused')))
            : Effect.void,
        ),
        Effect.flatMap((result): ResolvedSessionEffect => {
          if (result.response === null) {
            return Effect.succeed({
              setCookieHeaders: setCookieHeaders(result.headers),
              state: 'anonymous' as const,
            });
          }

          const { response } = result;
          const { activeTenantId: selectedTenantId } = response.session;
          const impersonatedBy = 'impersonatedBy' in response.session ? response.session.impersonatedBy : undefined;
          if (Predicate.isString(impersonatedBy) && !Predicate.isString(selectedTenantId)) {
            return Effect.fail(new OntosIdentityForbiddenError());
          }
          if (Predicate.isString(selectedTenantId)) {
            const selectedContextKind = response.session.activeContextKind;
            if (!Schema.is(SelectedContextKindSchema)(selectedContextKind)) {
              return Effect.fail(new OntosIdentityForbiddenError());
            }
            const resolvedIdentity = (() => {
              if (!Predicate.isString(impersonatedBy)) {
                return resolveIdentity(response.user, selectedTenantId, response.session.id);
              }
              const actionId = response.session.impersonationActionId;
              const originalAuthBindingId = response.session.impersonationOriginalAuthBindingId;
              const originalPrincipalId = response.session.impersonationOriginalPrincipalId;
              const originalSessionId = response.session.impersonationOriginalSessionId;
              const reason = response.session.impersonationReason;
              const targetPrincipalId = response.session.impersonationTargetPrincipalId;
              if (
                !Predicate.isString(actionId) ||
                !Predicate.isString(originalAuthBindingId) ||
                !Predicate.isString(originalPrincipalId) ||
                !Predicate.isString(originalSessionId) ||
                !Predicate.isString(reason) ||
                !Predicate.isString(targetPrincipalId)
              ) {
                return Effect.fail(new OntosIdentityForbiddenError());
              }
              return resolveImpersonatedIdentity(response.user, impersonatedBy, selectedTenantId, response.session.id, {
                actionId,
                originalAuthBindingId,
                originalPrincipalId,
                originalSessionId,
                reason,
                targetPrincipalId,
              });
            })();
            return resolvedIdentity.pipe(
              observeAuthenticationPhase('session.principal', requestHeaders),
              observeGatewayPhase('session-principal'),
              Effect.map(({ identity, principal }) =>
                withOptionalProperty(
                  {
                    identity,
                    principal,
                  },
                  Predicate.isString(response.session.activeLegalEntityId),
                  'savedLegalEntityId',
                  response.session.activeLegalEntityId,
                  {
                    selectedContextKind,
                    selectedTenantId,
                    setCookieHeaders: setCookieHeaders(result.headers),
                    state: 'authenticated' as const,
                    userId: response.user.id,
                  },
                ),
              ),
            );
          }

          return resolveDefaultIdentity(response.user, response.session.id).pipe(
            observeAuthenticationPhase('session.principal', requestHeaders),
            observeGatewayPhase('session-principal'),
            Effect.flatMap(({ identity, principal }) =>
              callAuth((provider) =>
                Effect.tryPromise({
                  catch: mapSessionUpdateError,
                  try: provider.api.updateSession.bind(provider.api, {
                    body: {
                      activeContextKind: 'company',
                      activeLegalEntityId: null,
                      activeTenantId: identity.tenantId,
                    },
                    headers: requestHeaders,
                    returnHeaders: true,
                  }),
                }).pipe(withAuthenticationTimeout(SESSION_UPDATE_PHASE, requestHeaders)),
              ).pipe(
                Effect.map((updated) => ({
                  identity,
                  principal,
                  selectedContextKind: 'company' as const,
                  selectedTenantId: identity.tenantId,
                  setCookieHeaders: [...setCookieHeaders(result.headers), ...setCookieHeaders(updated.headers)],
                  state: 'authenticated' as const,
                  userId: response.user.id,
                })),
              ),
            ),
          );
        }),
      );

    const authenticatedSession = (
      requestHeaders: Headers,
    ): Effect.Effect<AuthenticatedResolvedSession, AuthenticationRuntimeError, AccessDecisionGate> =>
      readResolvedSession(requestHeaders).pipe(
        Effect.filterOrFail(
          (resolved) => resolved.state !== 'anonymous',
          () => new InvalidCredentialsError(),
        ),
      );

    const resolveContext: ResolveAuthenticatedContext = Effect.fn('AuthenticationService.resolveContext')(
      function* resolveContextEffect(resolved: AuthenticatedResolvedSession, requestHeaders: Headers) {
        const requestScope = yield* scopeOf(resolved.principal);
        if (resolved.selectedContextKind === 'tenant') {
          const allowed = yield* canSelectTenantContext(resolved.principal).pipe(
            Effect.catchTag('LegalEntitySelectionUnavailableError', () =>
              Effect.fail(unavailable('legal_entity_selection_unavailable')),
            ),
          );
          if (!allowed) {
            return {
              availableLegalEntities: [],
              identity: resolved.identity,
              principal: resolved.principal,
              setCookieHeaders: resolved.setCookieHeaders,
              state: 'access_blocked',
            };
          }
          return {
            // Company choices are navigation data, never a prerequisite for tenant authorization.
            availableLegalEntities: yield* resolveAuthorizedLegalEntities({ scope: requestScope }).pipe(
              Effect.map((choices) => choices.available),
              Effect.catchTag('LegalEntitySelectionUnavailableError', () => Effect.succeed([])),
            ),
            identity: resolved.identity,
            principal: resolved.principal,
            setCookieHeaders: resolved.setCookieHeaders,
            state: 'tenant_authenticated',
          };
        }
        const selection = yield* resolveAuthorizedLegalEntities(
          resolved.savedLegalEntityId === undefined
            ? { scope: requestScope }
            : { savedLegalEntityId: resolved.savedLegalEntityId, scope: requestScope },
        ).pipe(
          Effect.catchTag('LegalEntitySelectionUnavailableError', () =>
            Effect.fail(unavailable('legal_entity_selection_unavailable')),
          ),
          observeAuthenticationPhase('session.legal-entities', requestHeaders),
          observeGatewayPhase('session-legal-entities'),
        );
        const clearInvalidSavedSelection = Effect.gen(function* clearInvalidSavedSelectionEffect() {
          if (resolved.savedLegalEntityId === undefined) {
            return resolved.setCookieHeaders;
          }
          const updated = yield* callAuth((provider) =>
            Effect.tryPromise({
              catch: mapSessionUpdateError,
              try: provider.api.updateSession.bind(provider.api, {
                body: { activeLegalEntityId: null },
                headers: requestHeaders,
                returnHeaders: true,
              }),
            }).pipe(withAuthenticationTimeout(SESSION_UPDATE_PHASE, requestHeaders)),
          );
          return [...resolved.setCookieHeaders, ...setCookieHeaders(updated.headers)];
        });
        if (selection.state === 'access_blocked') {
          return {
            availableLegalEntities: [],
            identity: resolved.identity,
            principal: resolved.principal,
            setCookieHeaders: yield* clearInvalidSavedSelection,
            state: 'access_blocked',
          };
        }
        if (selection.state === 'selection_required') {
          return {
            availableLegalEntities: selection.available,
            identity: resolved.identity,
            principal: resolved.principal,
            setCookieHeaders: yield* clearInvalidSavedSelection,
            state: 'selection_required',
          };
        }
        const identity: SafeAuthenticatedIdentity = {
          ...resolved.identity,
          legalEntityId: selection.selected.legalEntityId,
          legalName: selection.selected.legalName,
        };
        const principal: TrustedPrincipalContext = Object.freeze({
          ...resolved.principal,
          legalEntityId: selection.selected.legalEntityId,
        });
        if (resolved.savedLegalEntityId === selection.selected.legalEntityId) {
          return {
            availableLegalEntities: selection.available,
            identity,
            principal,
            setCookieHeaders: resolved.setCookieHeaders,
            state: 'authenticated',
          };
        }
        const updated = yield* callAuth((provider) =>
          Effect.tryPromise({
            catch: mapSessionUpdateError,
            try: provider.api.updateSession.bind(provider.api, {
              body: { activeContextKind: 'company', activeLegalEntityId: selection.selected.legalEntityId },
              headers: requestHeaders,
              returnHeaders: true,
            }),
          }).pipe(withAuthenticationTimeout(SESSION_UPDATE_PHASE, requestHeaders)),
        );
        return {
          availableLegalEntities: selection.available,
          identity,
          principal,
          setCookieHeaders: [...resolved.setCookieHeaders, ...setCookieHeaders(updated.headers)],
          state: 'authenticated',
        };
      },
    );

    const provisionFixtureUser = (email: string, name: string, authenticationSecret: AuthenticationSecretInput) =>
      framework.allowFixtureSignUp
        ? callAuth((provider) =>
            Effect.tryPromise({
              catch: mapRuntimeError,
              try: provider.api.signUpEmail.bind(provider.api, {
                body: {
                  email,
                  name,
                  password: revealAuthenticationSecret(authenticationSecret),
                },
              }),
            }).pipe(withAuthenticationTimeout('fixture.sign-up')),
          ).pipe(Effect.map((result) => result.user.id))
        : Effect.fail(new AuthenticationInternalError());

    const resolveShellContext: ResolveShellContext = Effect.fn('AuthenticationService.resolveShellContext')(
      function* resolveShellContextEffect(requestHeaders: Headers) {
        const resolved = yield* readResolvedSession(requestHeaders);
        if (resolved.state === 'anonymous') {
          return {
            setCookieHeaders: resolved.setCookieHeaders,
            state: 'anonymous',
          } as const;
        }
        return yield* resolveContext(resolved, requestHeaders);
      },
    );

    const readShellSession: AuthenticationServiceContract['readShellSession'] = (requestHeaders) =>
      readResolvedSession(requestHeaders).pipe(
        Effect.map((resolved): ShellSessionRead =>
          resolved.state === 'anonymous'
            ? { setCookieHeaders: resolved.setCookieHeaders, state: 'anonymous' }
            : {
                complete: resolveContext(resolved, requestHeaders),
                // A tenant-context session saved no company: it is decided as without a saved one.
                savedPrincipal: Option.fromUndefinedOr(resolved.savedLegalEntityId).pipe(
                  Option.map((legalEntityId) => Object.freeze({ ...resolved.principal, legalEntityId })),
                  Option.filter(() => resolved.selectedContextKind === 'company'),
                ),
                setCookieHeaders: resolved.setCookieHeaders,
                state: 'authenticated',
              },
        ),
      );

    const availableTenantsForSession = (resolved: AuthenticatedResolvedSession, requestHeaders: Headers) =>
      resolver.listAvailableTenants(resolved.userId).pipe(
        Effect.map((tenants) => ({
          setCookieHeaders: resolved.setCookieHeaders,
          tenants,
        })),
        Effect.mapError(mapResolverError),
        observeAuthenticationPhase('tenants.list', requestHeaders),
        observeGatewayPhase('session-tenants'),
      );

    const resolveDocumentContext = Effect.fn('AuthenticationService.resolveDocumentContext')(
      function* resolveDocumentContextEffect(requestHeaders: Headers) {
        const resolved = yield* readResolvedSession(requestHeaders);
        if (resolved.state === 'anonymous') {
          return { context: resolved, tenants: Result.fail(new InvalidCredentialsError()) };
        }
        // Tenant choices and legal-entity selection use the same authenticated session. Both still
        // read their current authorities, and every new document resolves its session again.
        const [context, tenants] = yield* Effect.all(
          [
            resolveContext(resolved, requestHeaders),
            availableTenantsForSession(resolved, requestHeaders).pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        return { context, tenants };
      },
    );

    const service: AuthenticationServiceContract = {
      availableTenants: (requestHeaders) =>
        authenticatedSession(requestHeaders).pipe(
          Effect.flatMap((resolved) => availableTenantsForSession(resolved, requestHeaders)),
        ),
      createFixtureUser: provisionFixtureUser,
      currentSession: (requestHeaders) =>
        readResolvedSession(requestHeaders).pipe(
          Effect.map((resolved): CurrentSessionResult =>
            resolved.state === 'anonymous'
              ? { identity: null, setCookieHeaders: resolved.setCookieHeaders }
              : {
                  identity: resolved.identity,
                  setCookieHeaders: resolved.setCookieHeaders,
                },
          ),
        ),
      oauth: {
        guards: oauthGuards,
        handler: (request: Request) =>
          callAuth((provider) =>
            Effect.tryPromise(provider.handler.bind(provider, request)).pipe(
              Effect.timeoutOrElse({
                duration: AUTH_OPERATION_TIMEOUT_MS,
                orElse: () => Effect.fail(new Cause.UnknownError(unavailable('timeout'))),
              }),
            ),
          ),
        issuer: oauthIssuer,
      },
      readShellSession,
      resolveDocumentContext,
      resolveShellContext,
      resolveTenantContext: (requestHeaders) =>
        readResolvedSession(requestHeaders).pipe(
          Effect.map((resolved): TenantContextResult =>
            resolved.state === 'anonymous'
              ? {
                  setCookieHeaders: resolved.setCookieHeaders,
                  state: 'anonymous',
                }
              : {
                  identity: resolved.identity,
                  principal: resolved.principal,
                  setCookieHeaders: resolved.setCookieHeaders,
                  state: 'authenticated',
                },
          ),
        ),
      signIn: (email, authenticationSecret, requestHeaders) =>
        reserveStaffSignIn(database.executor, email, Redacted.make(configuration.secret)).pipe(
          withAuthenticationTimeout('sign-in.throttle', requestHeaders),
          Effect.flatMap(({ release }) =>
            callAuth((provider) =>
              Effect.tryPromise({
                catch: mapRuntimeError,
                try: provider.api.signInEmail.bind(provider.api, {
                  body: {
                    email,
                    password: revealAuthenticationSecret(authenticationSecret),
                  },
                  headers: requestHeaders,
                  returnHeaders: true,
                }),
              }).pipe(withAuthenticationTimeout('sign-in.credentials', requestHeaders)),
            ).pipe(Effect.tap(() => release)),
          ),
          Effect.flatMap((result) =>
            resolver.resolveDefaultBetterAuthUser(result.response.user.id).pipe(
              Effect.mapError(mapResolverError),
              observeAuthenticationPhase('sign-in.principal', requestHeaders),
              observeSignInPhase('principal-resolution'),
              Effect.map((principal) => ({
                identity: toSafeIdentity(result.response.user.email, principal),
                setCookieHeaders: setCookieHeaders(result.headers),
              })),
            ),
          ),
          auditStaffSignIn(database.executor, staffSignInDigest(email, Redacted.make(configuration.secret))),
        ),
      signOut: (requestHeaders) =>
        callAuth((provider) =>
          Effect.tryPromise({
            catch: mapRuntimeError,
            try: provider.api.signOut.bind(provider.api, {
              headers: requestHeaders,
              returnHeaders: true,
            }),
          }).pipe(withAuthenticationTimeout('sign-out', requestHeaders)),
        ).pipe(
          Effect.map((result) => ({
            setCookieHeaders: [...setCookieHeaders(result.headers), ...fallbackClearingCookies(configuration)],
          })),
          auditStaffSignOut(database.executor),
          Effect.catchTag('InvalidCredentialsError', () =>
            Effect.succeed({
              setCookieHeaders: fallbackClearingCookies(configuration),
            }),
          ),
        ),
      switchLegalEntity: (legalEntityId, requestHeaders) =>
        authenticatedSession(requestHeaders).pipe(
          Effect.flatMap((resolved) =>
            Effect.gen(function* validateSwitch() {
              return yield* validateAuthorizedLegalEntity({
                legalEntityId,
                scope: yield* scopeOf(resolved.principal),
              });
            }).pipe(
              Effect.mapError(mapLegalEntitySelectionError),
              observeAuthenticationPhase('legal-entity-switch.validate', requestHeaders),
              Effect.flatMap((selected) =>
                selected.legalEntityId === resolved.savedLegalEntityId
                  ? Effect.succeed({
                      selectedLegalEntityId: selected.legalEntityId,
                      setCookieHeaders: resolved.setCookieHeaders,
                    })
                  : callAuth((provider) =>
                      Effect.tryPromise({
                        catch: mapSessionUpdateError,
                        try: provider.api.updateSession.bind(provider.api, {
                          body: { activeContextKind: 'company', activeLegalEntityId: selected.legalEntityId },
                          headers: requestHeaders,
                          returnHeaders: true,
                        }),
                      }).pipe(withAuthenticationTimeout(SESSION_UPDATE_PHASE, requestHeaders)),
                    ).pipe(
                      Effect.map((updated) => ({
                        selectedLegalEntityId: selected.legalEntityId,
                        setCookieHeaders: [...resolved.setCookieHeaders, ...setCookieHeaders(updated.headers)],
                      })),
                    ),
              ),
            ),
          ),
        ),
      switchTenant: (tenantId, requestHeaders) =>
        authenticatedSession(requestHeaders).pipe(
          Effect.flatMap((resolved) =>
            resolver.resolveBetterAuthUserForTenant(resolved.userId, tenantId).pipe(
              Effect.mapError(mapTenantSwitchResolverError),
              observeAuthenticationPhase('tenant-switch.principal', requestHeaders),
              Effect.flatMap(() =>
                tenantId === resolved.selectedTenantId
                  ? Effect.succeed({
                      selectedTenantId: tenantId,
                      setCookieHeaders: resolved.setCookieHeaders,
                    })
                  : callAuth((provider) =>
                      Effect.tryPromise({
                        catch: mapSessionUpdateError,
                        try: provider.api.updateSession.bind(provider.api, {
                          body: {
                            activeContextKind: 'company',
                            activeLegalEntityId: null,
                            activeTenantId: tenantId,
                          },
                          headers: requestHeaders,
                          returnHeaders: true,
                        }),
                      }).pipe(withAuthenticationTimeout(SESSION_UPDATE_PHASE, requestHeaders)),
                    ).pipe(
                      Effect.map((updated) => ({
                        selectedTenantId: tenantId,
                        setCookieHeaders: [...resolved.setCookieHeaders, ...setCookieHeaders(updated.headers)],
                      })),
                    ),
              ),
            ),
          ),
        ),
      switchToTenantContext: Effect.fn('AuthenticationService.switchToTenantContext')(
        function* switchToTenantContextEffect(requestHeaders: Headers) {
          const resolved = yield* authenticatedSession(requestHeaders);
          const allowed = yield* canSelectTenantContext(resolved.principal).pipe(
            Effect.catchTag('LegalEntitySelectionUnavailableError', () =>
              Effect.fail(unavailable('legal_entity_selection_unavailable')),
            ),
          );
          if (!allowed) {
            return yield* new TenantAccessForbiddenError();
          }
          const updated = yield* callAuth((provider) =>
            Effect.tryPromise({
              catch: mapSessionUpdateError,
              try: provider.api.updateSession.bind(provider.api, {
                body: { activeContextKind: 'tenant', activeLegalEntityId: null },
                headers: requestHeaders,
                returnHeaders: true,
              }),
            }).pipe(withAuthenticationTimeout(SESSION_UPDATE_PHASE, requestHeaders)),
          );
          return { setCookieHeaders: [...resolved.setCookieHeaders, ...setCookieHeaders(updated.headers)] };
        },
      ),
    };
    return service;
  },
);

export const AuthenticationServiceLive = Layer.effect(AuthenticationService, makeAuthenticationService());
