import { Data, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpServerResponse } from 'effect/http';

class OAuthHttpFailure extends Data.TaggedError('OAuthHttpFailure')<{
  readonly cause?: unknown;
  readonly status: number;
}> {}

export const oauthHttpFailure = (status: number) => (cause?: unknown) => new OAuthHttpFailure({ cause, status });

export const oauthNoStore = { 'cache-control': 'no-store', pragma: 'no-cache' };
export const oauthFailureResponse = ({ status }: OAuthHttpFailure) =>
  HttpServerResponse.empty({
    headers: status === 401 ? { ...oauthNoStore, 'www-authenticate': 'Bearer realm="storefront"' } : oauthNoStore,
    status,
  });

export const storefrontOAuthCorrelation = SecureRandom.make((size) =>
  globalThis.crypto.getRandomValues(new Uint8Array(size)),
).uuidV4();
const nativeDeadline = '5 seconds';
export const oauthNativeCall = <A, E>(run: () => Promise<A>, mapFailure: (cause: unknown) => E) =>
  Effect.tryPromise({ catch: mapFailure, try: run }).pipe(
    Effect.timeoutOrElse({
      duration: nativeDeadline,
      orElse: () => Effect.fail(mapFailure('Native OAuth deadline exceeded')),
    }),
  );

export const NativeAuthErrorStatus = Schema.Struct({ status: Schema.String });
