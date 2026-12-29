import './server-only.ts';
import type { DateTime } from 'effect';
import { Context, Duration, Effect, Layer, Option, Redacted, Result, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { withOptional } from '../optional-key.ts';
import { PortalAuthEndpoint } from './portal-auth-endpoint.ts';

/*
 * The relay of the customer's session to the Commerce Portal Auth of Customer Context (E29 #1998; the existing
 * `portal-auth` routes, no auth system of the storefront's own). One browser request is one request of the portal: it
 * sends the credentials, or the session being ended, as the portal's own routes take them and says what came back. It
 * decides nothing of who may sign in. A password is held redacted from the page's request to the portal's, and neither it
 * nor the session cookie it gets back is ever put into a message, a log line or an error of this module.
 */

/** What a sign-in the portal did not accept was refused for: all of these are the customer's to act on. */
export const PortalSignInRefusalSchema = Schema.Literals([
  'ACCOUNT_DISABLED',
  'AUTHENTICATION_FAILED',
  'INVALID',
  'MFA_NOT_SUPPORTED',
  'RATE_LIMITED',
  'SESSION_LIMIT_REACHED',
  'VERIFICATION_REQUIRED',
]);
type PortalSignInRefusal = typeof PortalSignInRefusalSchema.Type;

export type PortalSignInResult =
  | { readonly outcome: 'REFUSED'; readonly reason: PortalSignInRefusal; readonly retryAfterSeconds?: number }
  | {
      readonly expiresAt?: DateTime.Utc;
      readonly outcome: 'SIGNED_IN';
      /** `<cookie name>=<value>` of the portal's session token, exactly as the API takes it as `Ontos-Customer-Session`. */
      readonly session: Redacted.Redacted;
    }
  | { readonly outcome: 'UNAVAILABLE' };

/** `NOT_CONFIRMED`: the portal did not say the session was revoked, so it may still be valid there. */
export type PortalSignOutResult = { readonly outcome: 'NOT_CONFIRMED' } | { readonly outcome: 'SIGNED_OUT' };

export interface PortalSignInInput {
  readonly email: string;
  /** The approved origin of the storefront the visitor is on: the portal only accepts a change from an origin it trusts. */
  readonly origin: string;
  readonly password: Redacted.Redacted;
}

export interface PortalSignOutInput {
  readonly origin: string;
  readonly session: Redacted.Redacted;
}

export interface PortalSessionRelayService {
  readonly signIn: (input: PortalSignInInput) => Effect.Effect<PortalSignInResult>;
  readonly signOut: (input: PortalSignOutInput) => Effect.Effect<PortalSignOutResult>;
}

const CALL_TIMEOUT = Duration.seconds(20);
const SESSION_TOKEN_SUFFIX = 'session_token';

const SignedInBody = Schema.Struct({
  outcome: Schema.Literals(['MFA_REQUIRED', 'SESSION_CREATED']),
  session: Schema.optionalKey(Schema.Struct({ expiresAt: Schema.DateTimeUtcFromString })),
});
const ProblemBody = Schema.Struct({
  code: Schema.String,
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 86_400, minimum: 0 }))),
});
const RevokedBody = Schema.Struct({ outcome: Schema.Literal('SESSION_REVOKED') });

const decodeSignedIn = Schema.decodeUnknownResult(Schema.fromJsonString(SignedInBody));
const decodeProblem = Schema.decodeUnknownResult(Schema.fromJsonString(ProblemBody));
const decodeRevoked = Schema.decodeUnknownResult(Schema.fromJsonString(RevokedBody));

const REFUSED_CODES: ReadonlyMap<string, PortalSignInRefusal> = new Map([
  ['account_disabled', 'ACCOUNT_DISABLED'],
  ['authentication_failed', 'AUTHENTICATION_FAILED'],
  ['invalid_request', 'INVALID'],
  ['rate_limited', 'RATE_LIMITED'],
  ['session_expired', 'AUTHENTICATION_FAILED'],
  ['session_limit_reached', 'SESSION_LIMIT_REACHED'],
  ['session_revoked', 'AUTHENTICATION_FAILED'],
  ['verification_required', 'VERIFICATION_REQUIRED'],
]);

const UNAVAILABLE = { outcome: 'UNAVAILABLE' } as const;

interface Exchanged {
  readonly cookies: ReadonlyMap<string, string>;
  readonly status: number;
  readonly text: string;
}

const refusalOf = ({ status, text }: Exchanged): PortalSignInResult => {
  const problem = decodeProblem(text).pipe(Result.getOrUndefined);
  const reason = problem === undefined ? undefined : REFUSED_CODES.get(problem.code);
  // A refusal of this application's own origin, an undeclared code and any server fault are nothing the customer can act on.
  if (problem === undefined || reason === undefined || ![400, 401, 403, 429].includes(status)) {
    return UNAVAILABLE;
  }
  return {
    outcome: 'REFUSED',
    reason,
    ...withOptional({}, 'retryAfterSeconds', reason === 'RATE_LIMITED' ? problem.retryAfterSeconds : undefined),
  };
};

/** The session cookie of the portal, the only one of its cookies that is kept: `<name>=<decoded value>`. */
const sessionPairOf = (cookies: ReadonlyMap<string, string>): Option.Option<Redacted.Redacted> => {
  const found = [...cookies].filter(([name]) => name.endsWith(SESSION_TOKEN_SUFFIX));
  const [only] = found;
  return found.length === 1 && only !== undefined && only[1] !== ''
    ? Option.some(Redacted.make(`${only[0]}=${only[1]}`))
    : Option.none();
};

const answerOfSignIn = (exchanged: Exchanged): PortalSignInResult => {
  if (exchanged.status !== 200) {
    return refusalOf(exchanged);
  }
  const body = decodeSignedIn(exchanged.text).pipe(Result.getOrUndefined);
  if (body === undefined) {
    return UNAVAILABLE;
  }
  if (body.outcome === 'MFA_REQUIRED') {
    return { outcome: 'REFUSED', reason: 'MFA_NOT_SUPPORTED' };
  }
  const session = sessionPairOf(exchanged.cookies);
  return Option.isNone(session)
    ? UNAVAILABLE
    : { outcome: 'SIGNED_IN', session: session.value, ...withOptional({}, 'expiresAt', body.session?.expiresAt) };
};

/** The cookie header the portal reads a session from: the value percent-encoded, as a browser would send it. */
const cookieHeaderOf = (session: Redacted.Redacted): string => {
  const pair = Redacted.value(session);
  const separator = pair.indexOf('=');
  return `${pair.slice(0, separator)}=${encodeURIComponent(pair.slice(separator + 1))}`;
};

export class PortalSessionRelay extends Context.Service<PortalSessionRelay, PortalSessionRelayService>()(
  '@app/storefront-foundation/d24/portal-session-relay/PortalSessionRelay',
) {
  static readonly layer = Layer.effect(
    PortalSessionRelay,
    Effect.gen(function* makeRelay() {
      const { baseUrl } = yield* PortalAuthEndpoint;
      const http = yield* HttpClient.HttpClient;
      if (Option.isNone(baseUrl)) {
        return {
          signIn: () => Effect.succeed(UNAVAILABLE),
          signOut: () => Effect.succeed({ outcome: 'NOT_CONFIRMED' } as const),
        } satisfies PortalSessionRelayService;
      }
      const address = (path: string) => `${baseUrl.value.replace(/\/$/u, '')}${path}`;

      const exchange = Effect.fn('PortalSessionRelay.exchange')(function* exchanging(
        request: HttpClientRequest.HttpClientRequest,
      ) {
        const response = yield* http.execute(request).pipe(Effect.timeout(CALL_TIMEOUT));
        const cookies = new Map(response.cookies.cookies.map(({ name, value }) => [name, value] as const));
        return { cookies, status: response.status, text: yield* response.text } satisfies Exchanged;
      });
      const exchanged = (request: HttpClientRequest.HttpClientRequest) => exchange(request).pipe(Effect.result);

      const signIn = Effect.fn('PortalSessionRelay.signIn')(function* signInOnce({
        email,
        origin,
        password,
      }: PortalSignInInput) {
        const request = yield* HttpClientRequest.post(address('/sign-in/email')).pipe(
          HttpClientRequest.setHeaders({ accept: 'application/json', origin }),
          HttpClientRequest.bodyJson({ email, password: Redacted.value(password) }),
          Effect.option,
        );
        if (Option.isNone(request)) {
          return UNAVAILABLE;
        }
        const sent = yield* exchanged(request.value);
        return Result.isFailure(sent) ? UNAVAILABLE : answerOfSignIn(sent.success);
      });

      const signOut = Effect.fn('PortalSessionRelay.signOut')(function* signOutOnce({
        origin,
        session,
      }: PortalSignOutInput) {
        const request = yield* HttpClientRequest.post(address('/sign-out')).pipe(
          HttpClientRequest.setHeaders({ accept: 'application/json', cookie: cookieHeaderOf(session), origin }),
          HttpClientRequest.bodyJson({}),
          Effect.option,
        );
        if (Option.isNone(request)) {
          return { outcome: 'NOT_CONFIRMED' } as const;
        }
        const sent = yield* exchanged(request.value);
        return Result.isSuccess(sent) &&
          sent.success.status === 200 &&
          Result.isSuccess(decodeRevoked(sent.success.text))
          ? ({ outcome: 'SIGNED_OUT' } as const)
          : ({ outcome: 'NOT_CONFIRMED' } as const);
      });

      return { signIn, signOut } satisfies PortalSessionRelayService;
    }),
  );
}
