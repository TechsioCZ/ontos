import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import { StorefrontTokenProvider } from '@app/storefront-foundation/d24';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { HttpApiClient } from 'effect/http-api';
import { isSessionReference } from '@app/storefront-foundation/bff';
import { Config, Context, Effect, Layer, Redacted } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Cookies, HttpClient, HttpClientRequest } from 'effect/http';

import type { StorefrontApiClient } from '@app/storefront-foundation/d24';
import type { ConnectionValue } from '@app/storefront-foundation/host/deployment';

const PortalHeaders = Context.Reference<Readonly<Record<string, string>>>(
  '@app/storefront-reference/bff/portal-session/PortalHeaders',
  {
    defaultValue: () => ({}),
  },
);
type PortalClient = StorefrontApiClient['portal-account-changes'];
interface PortalChangesService {
  readonly run: <A, E>(
    headers: Readonly<Record<string, string>>,
    call: (client: PortalClient) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
}
export class PortalChanges extends Context.Service<PortalChanges, PortalChangesService>()(
  '@app/storefront-reference/bff/portal-session/PortalChanges',
) {
  static readonly layer = <R>(source: Effect.Effect<ConnectionValue, never, R>) =>
    Layer.effect(
      PortalChanges,
      Effect.gen(function* makePortalClient() {
        const { profile } = yield* source;
        const http = yield* HttpClient.HttpClient;
        const client = yield* HttpApiClient.makeWith(StorefrontApi, {
          baseUrl: profile.d24.apiBaseUrl,
          httpClient: http.pipe(
            HttpClient.mapRequestEffect((request) =>
              Effect.map(Effect.service(PortalHeaders), (headers) => HttpClientRequest.setHeaders(request, headers)),
            ),
          ),
        });
        const run: PortalChangesService['run'] = (headers, call) =>
          call(client['portal-account-changes']).pipe(Effect.updateService(PortalHeaders, () => headers));
        return { run };
      }),
    );
}
const changeHeaders = Effect.fnUntraced(function* changeHeaders(
  profile: StorefrontDeploymentProfile,
  session?: Redacted.Redacted,
) {
  const origin = yield* Config.String('ONTOS_STOREFRONT_PORTAL_ORIGIN');
  if (!origin.startsWith('https://') || (yield* Effect.try(() => new URL(origin))).origin !== origin) {
    return null;
  }
  const { channel, sellingLegalEntityId } = profile.d24;
  const tokens = yield* StorefrontTokenProvider;
  const token = yield* tokens.bearer(sellingLegalEntityId === undefined ? {} : { sellingLegalEntityId });
  const random = yield* SecureRandom.SecureRandom;
  const headers = {
    authorization: `Bearer ${Redacted.value(token)}`,
    'cache-control': 'no-store',
    'idempotency-key': yield* random.uuidV4(),
    'ontos-channel': channel,
    origin,
  };
  return session === undefined ? headers : { ...headers, 'ontos-customer-session': Redacted.value(session) };
});
const sessionName = /^(?:__Secure-)?commerce-portal\.session_token=/u;
const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeout('8 seconds'),
    Effect.withTracerEnabled(false),
    Effect.orElseSucceed(() => null),
  );
export const login = (profile: StorefrontDeploymentProfile, email: string, password: Redacted.Redacted) =>
  bounded(
    Effect.gen(function* signIn() {
      const portal = yield* PortalChanges;
      const outgoing = yield* changeHeaders(profile);
      if (outgoing === null) {
        return null;
      }
      const { body, headers } = yield* portal.run(outgoing, (client) =>
        client['sign-in']({ payload: { email, password } }),
      );
      const cookies = headers['ontos-portal-set-cookies']?.filter((line) => sessionName.test(line));
      if (body.outcome !== 'SESSION_CREATED' || cookies?.length !== 1) {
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
export const logout = (profile: StorefrontDeploymentProfile, session: Redacted.Redacted) =>
  bounded(
    Effect.gen(function* signOut() {
      if (!sessionName.test(Redacted.value(session))) {
        return false;
      }
      const portal = yield* PortalChanges;
      const outgoing = yield* changeHeaders(profile, session);
      if (outgoing === null) {
        return false;
      }
      yield* portal.run(outgoing, (client) => client['sign-out']());
      return true;
    }),
  );
