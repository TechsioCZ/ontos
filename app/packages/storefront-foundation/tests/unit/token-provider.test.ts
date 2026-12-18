import { expect, it } from 'effect-rstest';

import {
  StorefrontCredentialRejectedError,
  StorefrontTokenProvider,
  StorefrontTokenUnavailableError,
} from '@app/storefront-foundation/d24';
import { Duration, Effect, Layer, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import { clientIdText, deploymentLayer, secretText, sellerOne, sellerTwo } from '../support/deployment.ts';
import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const issued = (value: string) => json(200, { access_token: value, expires_in: 300, token_type: 'Bearer' });

/** An issuer that gives a new token each time it is asked. */
const tokenSequence = () => {
  let count = 0;
  return () => {
    count += 1;
    return issued(`token-${count}`);
  };
};

const providerWith = (network: ReturnType<typeof fakeNetwork>) =>
  StorefrontTokenProvider.layer.pipe(Layer.provide(Layer.merge(network.layer, deploymentLayer())));

it.effect('asks for a client credentials token with HTTP Basic, a form body and no scope or secret in the body', () =>
  Effect.gen(function* basic() {
    const network = fakeNetwork([[isToken, issued('token-1')]]);
    const token = yield* Effect.flatMap(Effect.service(StorefrontTokenProvider), (provider) =>
      provider.bearer({ sellingLegalEntityId: sellerOne }),
    ).pipe(Effect.provide(providerWith(network)));
    expect(Redacted.value(token)).toBe('token-1');
    const [request] = network.seen;
    expect(request?.method).toBe('POST');
    const credential = btoa([clientIdText, secretText].join(':'));
    expect(request?.headers['authorization']).toBe(`Basic ${credential}`);
    expect(request?.headers['content-type']).toContain('application/x-www-form-urlencoded');
    expect(new URLSearchParams(request?.body).get('grant_type')).toBe('client_credentials');
    expect(new URLSearchParams(request?.body).get('legal_entity_id')).toBe(sellerOne);
    expect(request?.body).not.toContain('scope');
    expect(request?.body).not.toContain(secretText);
    expect(request?.url.search).toBe('');
  }),
);

it.effect('leaves the legal entity out when the deployment states none', () =>
  Effect.gen(function* none() {
    const network = fakeNetwork([[isToken, issued('token-1')]]);
    yield* Effect.flatMap(Effect.service(StorefrontTokenProvider), (provider) => provider.bearer({})).pipe(
      Effect.provide(providerWith(network)),
    );
    expect(new URLSearchParams(network.seen[0]?.body).has('legal_entity_id')).toBe(false);
  }),
);

it.effect('reuses a token for the same seller until shortly before it expires, and never across sellers', () =>
  Effect.gen(function* reuse() {
    const network = fakeNetwork([[isToken, tokenSequence()]]);
    const program = Effect.gen(function* program() {
      const provider = yield* StorefrontTokenProvider;
      const first = yield* provider.bearer({ sellingLegalEntityId: sellerOne });
      const again = yield* provider.bearer({ sellingLegalEntityId: sellerOne });
      const other = yield* provider.bearer({ sellingLegalEntityId: sellerTwo });
      yield* TestClock.adjust(Duration.seconds(280));
      const renewed = yield* provider.bearer({ sellingLegalEntityId: sellerOne });
      return [first, again, other, renewed].map((token) => Redacted.value(token));
    });
    const tokens = yield* program.pipe(Effect.provide(providerWith(network)));
    expect(tokens).toEqual(['token-1', 'token-1', 'token-2', 'token-3']);
    expect(network.seen).toHaveLength(3);
  }),
);

it.effect('shares one request between concurrent callers of the same seller', () =>
  Effect.gen(function* single() {
    const network = fakeNetwork([[isToken, issued('token-1')]]);
    const program = Effect.gen(function* program() {
      const provider = yield* StorefrontTokenProvider;
      return yield* Effect.all(
        Array.from({ length: 8 }, () => provider.bearer({ sellingLegalEntityId: sellerOne })),
        { concurrency: 'unbounded' },
      );
    });
    yield* program.pipe(Effect.provide(providerWith(network)));
    expect(network.seen).toHaveLength(1);
  }),
);

it.effect('forgets a token the API refused, so the next read asks for a new one', () =>
  Effect.gen(function* forget() {
    const network = fakeNetwork([[isToken, tokenSequence()]]);
    const program = Effect.gen(function* program() {
      const provider = yield* StorefrontTokenProvider;
      yield* provider.bearer({ sellingLegalEntityId: sellerOne });
      yield* provider.forget({ sellingLegalEntityId: sellerOne });
      return Redacted.value(yield* provider.bearer({ sellingLegalEntityId: sellerOne }));
    });
    expect(yield* program.pipe(Effect.provide(providerWith(network)))).toBe('token-2');
  }),
);

it.effect('answers a refused client as a rejected credential and never as a visitor problem', () =>
  Effect.gen(function* rejected() {
    const network = fakeNetwork([
      [isToken, json(401, { error: 'invalid_client', status: 401, title: 'invalid client', type: 'about:blank' })],
    ]);
    const error = yield* Effect.flatMap(Effect.service(StorefrontTokenProvider), (provider) =>
      provider.bearer({}),
    ).pipe(Effect.provide(providerWith(network)), Effect.flip);
    expect(error).toBeInstanceOf(StorefrontCredentialRejectedError);
    expect(JSON.stringify(error)).not.toContain(secretText);
  }),
);

it.effect('answers an issuer outage, a throttle and a malformed answer as a token that is unavailable', () =>
  Effect.gen(function* unavailable() {
    const answers = [
      json(503, { error: 'temporarily_unavailable', retryable: true, status: 503 }),
      json(429, { error: 'temporarily_unavailable', retryAfterSeconds: 7, status: 429 }, { 'retry-after': '7' }),
      json(200, { access_token: '', expires_in: 300, token_type: 'Bearer' }),
      json(200, { access_token: 'x', expires_in: 300, token_type: 'mac' }),
    ];
    for (const answer of answers) {
      const network = fakeNetwork([[isToken, answer]]);
      const error = yield* Effect.flatMap(Effect.service(StorefrontTokenProvider), (provider) =>
        provider.bearer({}),
      ).pipe(Effect.provide(providerWith(network)), Effect.flip);
      expect(error).toBeInstanceOf(StorefrontTokenUnavailableError);
    }
  }),
);

it.effect('carries the throttle delay of the issuer', () =>
  Effect.gen(function* throttle() {
    const network = fakeNetwork([
      [
        isToken,
        json(429, { error: 'temporarily_unavailable', retryAfterSeconds: 7, status: 429 }, { 'retry-after': '7' }),
      ],
    ]);
    const error = yield* Effect.flatMap(Effect.service(StorefrontTokenProvider), (provider) =>
      provider.bearer({}),
    ).pipe(Effect.provide(providerWith(network)), Effect.flip);
    expect(error).toBeInstanceOf(StorefrontTokenUnavailableError);
    expect(Schema.is(StorefrontTokenUnavailableError)(error) ? error.retryAfterSeconds : undefined).toBe(7);
  }),
);
