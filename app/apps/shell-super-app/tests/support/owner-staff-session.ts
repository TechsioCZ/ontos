import { randomUUID } from 'node:crypto';

import {
  CoreDatabasePool,
  CorePersistenceLive,
  DATABASE_POOLS,
  DatabaseConfig,
  PrincipalResolverLive,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Effect, Layer, Redacted } from 'effect';

import { AuthConfig, parseAuthConfig } from '../../api/auth/config.ts';
import type { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { AuthDatabase } from '../../api/auth/db/client.ts';
import type { AuthenticationServiceContract, makeAuthenticationService } from '../../api/auth/service.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { sqlOf } from './commerce-storefront-customer.ts';
import { shellAuthenticationFrameworkLive } from './shell-authentication.ts';
import { OwnerActionFailure } from './owner-actions.ts';
import type { OwnerActionSession } from './owner-actions.ts';

/*
 * The staff SESSION of the composed world (E29 #1906, lane B2). The world's Shell serves the production authentication
 * service, not a double, so its staff Principal signs in at the Shell's own `auth/sign-in` route with an e-mail and a
 * password and the Shell's own session cookie authenticates its calls (`authMethod: 'session'`). A few owners accept only
 * that proof: Storefront Registry answers Assortment's proof of a staff member's proposed Binding for a staff session
 * and refuses an API key (`isStaffBindingProof`).
 */

const { apiPrefix } = shellAuthenticationApiContract;

/** The real authentication service over the world's own databases, as the Shell serves it. */
const openStaffAuthentication = Effect.fn('OwnerStaffSession.openStaffAuthentication')(
  function* openStaffAuthentication(
    accessCase: AccessAdminCase,
    composed: StaffAuthenticationComposition,
    input: { readonly baseUrl: string; readonly secret: string },
  ) {
    const configuration = yield* parseAuthConfig({
      BETTER_AUTH_SECRET: input.secret,
      BETTER_AUTH_URL: input.baseUrl,
      DATABASE_URL: accessCase.databases.runtime.connectionString,
    }).pipe(Effect.orDie);
    const database = yield* composed.makeAuthDatabase(accessCase.databases.runtime).pipe(Effect.orDie);
    const core = CorePersistenceLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.shellRuntime)),
      Layer.provide(Layer.succeed(DatabaseConfig, accessCase.databases.runtime)),
    );
    const authenticationContext = yield* Layer.build(
      shellAuthenticationFrameworkLive({ allowFixtureSignUp: true }).pipe(
        Layer.provideMerge(PrincipalResolverLive({ authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID })),
        Layer.provideMerge(core),
        Layer.provideMerge(
          Layer.mergeAll(Layer.succeed(AuthConfig, configuration), Layer.succeed(AuthDatabase, database)),
        ),
      ),
    ).pipe(Effect.orDie);
    return yield* composed.makeAuthenticationService().pipe(Effect.provideContext(authenticationContext));
  },
);

/** The constructors a suite, as the composition root of its world, supplies for the staff's own authentication. */
export interface StaffAuthenticationComposition {
  readonly makeAuthDatabase: typeof makeAuthDatabase;
  readonly makeAuthenticationService: typeof makeAuthenticationService;
}

/** The staff's own sign-in: the real authentication service the Shell serves and the origin the staff signs in from. */
export interface WorldStaffAuthentication {
  readonly authentication: AuthenticationServiceContract;
  readonly baseUrl: string;
}

/**
 * The authentication a world's Shell serves: for a world that seeds by the owners' Actions the production service, so that
 * its staff can sign in (`session` is then set); for any other the suite's double.
 */
export const worldAuthentication = Effect.fn('OwnerStaffSession.worldAuthentication')(function* worldAuthentication(
  accessCase: AccessAdminCase,
  composed: Partial<StaffAuthenticationComposition> & {
    readonly makeAuthenticationServiceDouble: () => AuthenticationServiceContract;
  },
  input: { readonly baseUrl: string; readonly secret: string; readonly seedByActions: boolean },
) {
  if (!input.seedByActions) {
    return { authentication: composed.makeAuthenticationServiceDouble(), session: null };
  }
  const { makeAuthDatabase: database, makeAuthenticationService: service } = composed;
  if (database === undefined || service === undefined) {
    return yield* new OwnerActionFailure({
      reason: 'A world that seeds by Actions needs makeAuthDatabase and makeAuthenticationService from its suite',
    });
  }
  const authentication = yield* openStaffAuthentication(
    accessCase,
    { makeAuthDatabase: database, makeAuthenticationService: service },
    input,
  );
  return { authentication, session: { authentication, baseUrl: input.baseUrl } satisfies WorldStaffAuthentication };
});

const post = (url: string, init: RequestInit) =>
  Effect.promise(async () => {
    const response = await fetch(url, init);
    return { headers: response.headers, status: response.status, text: await response.text() };
  });

const cookieOf = (setCookie: readonly string[], kept: ReadonlyMap<string, string> = new Map()) => {
  const cookies = new Map(kept);
  for (const header of setCookie) {
    const [pair = ''] = header.split(';');
    const separator = pair.indexOf('=');
    if (separator > 0) {
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
  }
  return cookies;
};
const headerOf = (cookies: ReadonlyMap<string, string>) =>
  [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');

/**
 * The staff Principal as a person who signs in: a provider user with a password bound to the Principal in the staff
 * namespace (as an operator's invitation leaves it), signed in at the Shell's own route, with the seller company
 * selected through the Shell's own `auth/legal-entity/switch`.
 */
export const signInWorldStaff = Effect.fn('OwnerStaffSession.signIn')(function* signInWorldStaff(
  accessCase: AccessAdminCase,
  authentication: AuthenticationServiceContract,
  input: {
    readonly baseUrl: string;
    readonly principalId: string;
    readonly sellerCompanyId: string;
    readonly shellOrigin: string;
    readonly tenantId: string;
  },
) {
  const suffix = randomUUID();
  const email = `world-staff-${suffix}@fixture.invalid`;
  const password = `${randomUUID()}${randomUUID()}`;
  const providerUserId = yield* authentication
    .createFixtureUser(email, 'Composed world staff', Redacted.make(password))
    .pipe(Effect.orDie);
  yield* sqlOf(accessCase)(
    `insert into core.principal_auth_bindings
       (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider,
        subject_type, provider_subject_id, status)
     values ('${randomUUID()}', '${input.tenantId}', '${input.principalId}', '${STAFF_AUTHENTICATION_NAMESPACE_ID}',
             'better_auth', 'user', '${providerUserId}', 'active')`,
  );
  const jsonHeaders = { 'content-type': 'application/json', origin: input.baseUrl };
  const signIn = Effect.gen(function* signIn() {
    const signedIn = yield* post(`${input.shellOrigin}${apiPrefix}/auth/sign-in`, {
      body: JSON.stringify({ email, password }),
      headers: jsonHeaders,
      method: 'POST',
    });
    if (signedIn.status !== 200) {
      return yield* new OwnerActionFailure({
        reason: `staff sign-in answered ${signedIn.status}: ${signedIn.text.slice(0, 400)}`,
      });
    }
    return cookieOf(signedIn.headers.getSetCookie());
  });
  // The person's session in the seller company, selected through the Shell's own `auth/legal-entity/switch`.
  const cookies = yield* signIn;
  const selected = yield* post(`${input.shellOrigin}${apiPrefix}/auth/legal-entity/switch`, {
    body: JSON.stringify({ legalEntityId: input.sellerCompanyId }),
    headers: { ...jsonHeaders, cookie: headerOf(cookies) },
    method: 'POST',
  });
  if (selected.status !== 200) {
    return yield* new OwnerActionFailure({
      reason: `staff company selection answered ${selected.status}: ${selected.text.slice(0, 400)}`,
    });
  }
  return {
    cookie: headerOf(cookieOf(selected.headers.getSetCookie(), cookies)),
    origin: input.baseUrl,
  } satisfies OwnerActionSession;
});
