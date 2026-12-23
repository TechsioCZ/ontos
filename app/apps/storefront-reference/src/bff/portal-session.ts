import { isSessionReference } from '@app/storefront-foundation/bff';
import { Config, Effect, Option, Redacted, Schema } from 'effect';
import { Cookies, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

const endpoint = Effect.gen(function* configured() {
  const base = yield* Config.String('ONTOS_STOREFRONT_PORTAL_AUTH_URL').pipe(
    Effect.flatMap((url) => Effect.try(() => new URL(url))),
  );
  const origin = yield* Config.String('ONTOS_STOREFRONT_PORTAL_ORIGIN');
  if (
    base.protocol !== 'https:' ||
    base.username !== '' ||
    base.password !== '' ||
    base.search !== '' ||
    base.hash !== '' ||
    !origin.startsWith('https://') ||
    (yield* Effect.try(() => new URL(origin))).origin !== origin
  ) {
    return null;
  }
  return { base: base.href.replace(/\/$/u, ''), origin };
});
const created = Schema.decodeUnknownOption(Schema.Struct({ outcome: Schema.Literal('SESSION_CREATED') }));
const revoked = Schema.decodeUnknownOption(Schema.Struct({ outcome: Schema.Literal('SESSION_REVOKED') }));
const sessionName = /^(?:__Secure-)?commerce-portal\.session_token=/u;
const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeout('8 seconds'),
    Effect.withTracerEnabled(false),
    Effect.orElseSucceed(() => null),
  );
export const login = (email: string, password: Redacted.Redacted) =>
  bounded(
    Effect.gen(function* signIn() {
      const portal = yield* endpoint;
      if (portal === null) {
        return null;
      }
      const client = yield* HttpClient.HttpClient;
      const response = yield* client
        .execute(
          HttpClientRequest.post(`${portal.base}/sign-in/email`).pipe(
            HttpClientRequest.setHeaders({ 'cache-control': 'no-store', origin: portal.origin }),
            HttpClientRequest.bodyJsonUnsafe({ email, password: Redacted.value(password) }),
          ),
        )
        .pipe(Effect.timeout('8 seconds'));
      const web = HttpClientResponse.toWeb(response);
      if (Option.isNone(web)) {
        return null;
      }
      const cookies = web.value.headers.getSetCookie().filter((line) => sessionName.test(line));
      const body: unknown = yield* Effect.tryPromise(web.value.json.bind(web.value)).pipe(Effect.timeout('8 seconds'));
      if (response.status !== 200 || Option.isNone(created(body)) || cookies.length !== 1) {
        return null;
      }
      const parsed = Cookies.fromSetCookie(cookies);
      const [issued] = Object.values(parsed.cookies);
      const pair = Cookies.toCookieHeader(parsed);
      if (issued === undefined || !sessionName.test(pair) || !isSessionReference(pair)) {
        return null;
      }
      // Preserve only the portal lifetime, never its Domain, Path or other attributes.
      return { expires: issued.options?.expires, maxAge: issued.options?.maxAge, session: Redacted.make(pair) };
    }),
  );
export const logout = (session: Redacted.Redacted) =>
  bounded(
    Effect.gen(function* signOut() {
      const portal = yield* endpoint;
      if (portal === null || !sessionName.test(Redacted.value(session))) {
        return false;
      }
      const client = yield* HttpClient.HttpClient;
      const response = yield* client
        .execute(
          HttpClientRequest.post(`${portal.base}/sign-out`).pipe(
            HttpClientRequest.setHeaders({ cookie: Redacted.value(session), origin: portal.origin }),
            HttpClientRequest.bodyJsonUnsafe({}),
          ),
        )
        .pipe(Effect.timeout('8 seconds'));
      return response.status === 200 && Option.isSome(revoked(yield* response.json));
    }),
  );
