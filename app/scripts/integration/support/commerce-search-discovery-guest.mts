import { Duration, Effect, Redacted, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import {
  GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS,
  GATEWAY_ASSERTION_TTL_SECONDS,
} from '../../../packages/shared-contracts/src/gateway-context.ts';
import { StorefrontClientTokenApi } from '../../../packages/shared-contracts/src/storefront-client-token.ts';
import { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';
import { readDiscoveryGuest, verifyDiscoveryUnavailable } from './commerce-search-discovery-retail.mts';

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
interface GuestInput {
  readonly catalog: Catalog;
  readonly d24BaseUrl: string;
  readonly shellBaseUrl: string;
  readonly storefront: { readonly principalId: string; readonly secret: Redacted.Redacted };
}

const GuestProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryGuestProof'));
export type DiscoveryGuestProof = typeof GuestProof.Type;
const verified = new WeakMap<
  object,
  {
    readonly catalog: WeakRef<Catalog>;
    readonly correlations: readonly [string, string];
    readonly revision: string;
  }
>();
export const discoveryGuestCorrelations = (proof: DiscoveryGuestProof) => verified.get(proof)?.correlations;

export const isDiscoveryGuestProof = (proof: typeof Schema.Unknown.Type, catalog: Catalog, revision: string) => {
  const receipt = Schema.is(GuestProof)(proof) ? verified.get(proof) : undefined;
  return receipt?.catalog.deref() === catalog && receipt.revision === revision;
};

/** Start with the enrolled machine credential, never an existing bearer or shopper session. */
export const mintDiscoveryGuestClient = Effect.fnUntraced(function* mintDiscoveryGuestClient(
  input: Omit<GuestInput, 'catalog'>,
) {
  const { d24BaseUrl, shellBaseUrl, storefront } = input;
  const { storefrontClientToken } = yield* HttpApiClient.make(StorefrontClientTokenApi, {
    baseUrl: shellBaseUrl,
    transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader('x-forwarded-for', '203.0.113.7')),
  });
  const basic = Base64.encode(`${storefront.principalId}:${Redacted.value(storefront.secret)}`);
  const [token, response] = yield* storefrontClientToken
    .issueStorefrontClientToken({
      headers: { authorization: Redacted.make(`Basic ${basic}`) },
      payload: { grant_type: 'client_credentials' },
      responseMode: 'decoded-and-response',
    })
    .pipe(
      Effect.withTracerEnabled(false),
      Effect.mapError(() => new Error('D24: Storefront Client token unavailable')),
    );
  if (
    response.status !== 200 ||
    response.headers['cache-control'] !== 'no-store' ||
    response.headers['set-cookie'] !== undefined
  ) {
    return yield* Effect.fail(new Error('D24: invalid Storefront Client token response'));
  }
  return { bearer: Redacted.make(token.access_token), d24BaseUrl };
});

// The two-policy journey can outlive a machine token. Renew before a read, never by replaying a refusal.
export const makeDiscoveryMetricClient = Effect.fnUntraced(function* makeDiscoveryMetricClient(
  input: Omit<GuestInput, 'catalog'>,
) {
  const bearer = yield* Effect.cachedWithTTL(
    mintDiscoveryGuestClient(input).pipe(Effect.map((client) => client.bearer)),
    Duration.seconds(GATEWAY_ASSERTION_TTL_SECONDS - GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS),
  );
  return { bearer, d24BaseUrl: input.d24BaseUrl };
});
export type DiscoveryMetricClient = Effect.Success<ReturnType<typeof makeDiscoveryMetricClient>>;

export const startDiscoveryGuest = Effect.fn('Discovery.startGuest')(function* startGuest(input: GuestInput) {
  const { catalog, storefront } = input;
  yield* verifyDiscoveryUnavailable(yield* mintDiscoveryGuestClient(input), catalog, storefront);
  return Effect.fn('Discovery.finishGuest')(function* finish(projectionRevision: string) {
    const client = yield* mintDiscoveryGuestClient(input);
    const answers = yield* readDiscoveryGuest(client);
    for (const question of ['title', 'exactSku'] as const) {
      yield* verifyDiscoveryListing(catalog, question, answers[question].body);
    }
    const guestProof = GuestProof.make(Object.freeze({}));
    verified.set(guestProof, {
      catalog: new WeakRef(catalog),
      correlations: Object.freeze([answers.exactSku.correlationId, answers.title.correlationId]),
      revision: projectionRevision,
    });
    return { client, guestProof };
  });
});
