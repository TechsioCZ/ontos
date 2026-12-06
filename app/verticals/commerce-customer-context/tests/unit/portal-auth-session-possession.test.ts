import { inspect } from 'node:util';

import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCommercePortalAuthOptions } from '../../api/portal-auth/provider/auth.ts';
import { parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import { commercePortalAuthMfaSessionReadApiFromBetterAuth } from '../../api/portal-auth/provider/mfa/http.ts';
import { CommercePortalAuthSessionPossessionUnavailable } from '../../api/portal-auth/provider/session-possession-unavailable.ts';
import { makeCommercePortalAuthSessionPossession } from '../../api/portal-auth/provider/session-possession.ts';

// The real Better Auth session routes over an in-memory store: signature and lookup are the provider's own.
const makeRealm = Effect.gen(function* makeMemoryRealm() {
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: 'postgresql://commerce:secret@example.test/commerce_auth',
    COMMERCE_PORTAL_AUTH_SECRET: 's'.repeat(64),
    COMMERCE_PORTAL_AUTH_URL: 'https://portal.example.test',
  });
  const options = yield* makeCommercePortalAuthOptions({
    configuration,
    databaseAdapter: memoryAdapter({}),
    emailDelivery: {
      sendOTP: () => Promise.resolve(),
      sendResetPassword: () => Promise.resolve(),
      sendVerificationEmail: () => Promise.resolve(),
    },
  });
  const database = {
    account: [],
    rateLimit: [],
    session: [],
    user: [],
    verification: [],
  } satisfies Parameters<typeof memoryAdapter>[0];
  const auth = betterAuth({
    ...options,
    database: memoryAdapter(database),
    databaseHooks: {},
    emailAndPassword: { enabled: true },
    emailVerification: {},
  });
  const signUp = (email: string) =>
    Effect.promise(() =>
      auth.api.signUpEmail({ body: { email, name: 'Owner', password: 'P'.repeat(24) }, returnHeaders: true }),
    ).pipe(
      Effect.map(({ headers, response }) => ({
        cookie: headers
          .getSetCookie()
          .map((value) => value.slice(0, value.indexOf(';')))
          .join('; '),
        providerSubjectId: response.user.id,
      })),
    );
  const possession = makeCommercePortalAuthSessionPossession(
    commercePortalAuthMfaSessionReadApiFromBetterAuth(auth.api),
  );
  const revokeEverySession = Effect.sync(() => {
    database.session.splice(0);
  });
  return { possession, revokeEverySession, signUp };
});

const sessionTokenCookie = 'commerce-portal.session_token=';

it.effect('proves exactly the session whose signed cookie is presented', () =>
  Effect.gen(function* provesPresentedSession() {
    const realm = yield* makeRealm;
    const first = yield* realm.signUp('first-owner@example.test');
    const second = yield* realm.signUp('second-owner@example.test');
    expect(first.cookie).toContain(sessionTokenCookie);

    const proven = yield* realm.possession.proveSession(Redacted.make(first.cookie));
    const other = yield* realm.possession.proveSession(Redacted.make(second.cookie));

    expect(Option.getOrThrow(proven).providerSubjectId).toBe(first.providerSubjectId);
    expect(Option.getOrThrow(other).providerSubjectId).toBe(second.providerSubjectId);
    expect(Option.getOrThrow(proven).sessionId).not.toBe(Option.getOrThrow(other).sessionId);
  }),
);

it.effect('proves nothing for an unsigned token, a forged signature, a session id or a revoked session', () =>
  Effect.gen(function* refusesEverythingElse() {
    const realm = yield* makeRealm;
    const owner = yield* realm.signUp('owner@example.test');
    const signed = decodeURIComponent(
      owner.cookie.slice(owner.cookie.indexOf(sessionTokenCookie) + sessionTokenCookie.length),
    );
    const token = signed.slice(0, signed.indexOf('.'));
    const { sessionId } = Option.getOrThrow(yield* realm.possession.proveSession(Redacted.make(owner.cookie)));
    const forgedValue = `${token}.${'A'.repeat(43)}=`;
    const refused = [
      `${sessionTokenCookie}${token}`,
      `${sessionTokenCookie}${encodeURIComponent(forgedValue)}`,
      `${sessionTokenCookie}${sessionId}`,
      sessionId,
    ];
    for (const credential of refused) {
      expect(Option.isNone(yield* realm.possession.proveSession(Redacted.make(credential)))).toBe(true);
    }
    yield* realm.revokeEverySession;
    expect(Option.isNone(yield* realm.possession.proveSession(Redacted.make(owner.cookie)))).toBe(true);
  }),
);

it.effect('reports an unreadable provider as unavailable, never as a refused credential', () =>
  Effect.gen(function* unavailableProvider() {
    const possession = makeCommercePortalAuthSessionPossession({
      getSession: () => Effect.fail({ cause: new Error('cookie-secret'), reason: 'provider-error' as const }),
    });
    const failure = yield* possession
      .proveSession(Redacted.make('commerce-portal.session_token=value'))
      .pipe(Effect.flip);
    expect(Schema.is(CommercePortalAuthSessionPossessionUnavailable)(failure)).toBe(true);
    expect(JSON.stringify(failure)).not.toContain('value');
    // Inspected, not serialized: JSON drops an Error's message, so it would hide a carried provider failure.
    expect(inspect(failure, { depth: Number.POSITIVE_INFINITY, showHidden: true })).not.toContain('cookie-secret');
    expect(Object.hasOwn(failure, 'cause')).toBe(false);
  }),
);
