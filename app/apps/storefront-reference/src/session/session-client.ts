import { Duration, Effect, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { cartBffPath } from '../cart/cart-bff-paths.ts';
import { TokenWireSchema } from '../cart/cart-wire.ts';
import { SessionStateSchema, SignInAnswerSchema, SignOutAnswerSchema } from './session-wire.ts';
import type { SignInAnswer } from './session-wire.ts';

/*
 * What the browser asks of the application's own backend to sign in and out (E29 #1998): the anti-forgery token, then
 * the one request that changes the session. Nothing here holds a session: it is the backend's HttpOnly cookie. The
 * password goes into the one request that signs in and nowhere else, and the answer of the backend never carries it.
 */

const TIMEOUT = Duration.seconds(20);

const decodeToken = Schema.decodeUnknownEffect(TokenWireSchema);
const decodeSignIn = Schema.decodeUnknownEffect(SignInAnswerSchema);
const decodeSignOut = Schema.decodeUnknownEffect(SignOutAnswerSchema);
const decodeState = Schema.decodeUnknownEffect(SessionStateSchema);

const address = (path: string) => `${globalThis.location.origin}${path}`;

/** A change of the session: its token is asked for first, which asks the owners nothing. */
const changeOf = Effect.fn('SessionClient.change')(function* change(
  method: 'DELETE' | 'POST',
  body: Option.Option<{ readonly email: string; readonly password: Redacted.Redacted }>,
) {
  const client = yield* HttpClient.HttpClient;
  const tokenResponse = yield* client.get(address(cartBffPath.token)).pipe(Effect.timeout(TIMEOUT));
  const { token } = yield* tokenResponse.json.pipe(Effect.flatMap(decodeToken));
  const prepared = HttpClientRequest.make(method)(address(cartBffPath.session)).pipe(
    HttpClientRequest.setHeaders({ accept: 'application/json', 'x-csrf-token': token }),
  );
  const request = Option.isSome(body)
    ? yield* HttpClientRequest.bodyJson(prepared, {
        email: body.value.email,
        password: Redacted.value(body.value.password),
      })
    : prepared;
  return yield* client.execute(request).pipe(Effect.timeout(TIMEOUT));
});

/** The answer of a sign-in; anything that is not one of the backend's own answers is that signing in is unavailable. */
export const signIn = Effect.fn('SessionClient.signIn')(
  function* signInOnce(email: string, password: Redacted.Redacted) {
    const response = yield* changeOf('POST', Option.some({ email, password }));
    return yield* response.json.pipe(Effect.flatMap(decodeSignIn));
  },
  Effect.orElseSucceed((): SignInAnswer => ({ outcome: 'UNAVAILABLE' })),
);

export const SignOutResultSchema = Schema.Literals(['FAILED', 'SIGNED_OUT', 'SIGNED_OUT_NOT_CONFIRMED']);
export type SignOutResult = typeof SignOutResultSchema.Type;

/** Signs out: the browser forgets the session whatever the account service said, and says whether it confirmed. */
export const signOut = Effect.fn('SessionClient.signOut')(
  function* signOutOnce() {
    const response = yield* changeOf('DELETE', Option.none());
    const answer = yield* response.json.pipe(Effect.flatMap(decodeSignOut));
    return answer.revoked ? ('SIGNED_OUT' as const) : ('SIGNED_OUT_NOT_CONFIRMED' as const);
  },
  Effect.orElseSucceed((): SignOutResult => 'FAILED'),
);

/** Whether the browser holds a session: a read of the backend that asks no owner, and a failed read is no session. */
export const readSession = Effect.fn('SessionClient.read')(
  function* readOnce() {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(address(cartBffPath.session)).pipe(Effect.timeout(TIMEOUT));
    const { signedIn } = yield* response.json.pipe(Effect.flatMap(decodeState));
    return signedIn;
  },
  Effect.orElseSucceed(() => false),
);
