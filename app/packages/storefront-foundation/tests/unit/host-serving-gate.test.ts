import { StorefrontProblemSchema, makeStorefrontProblem } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts/problems';
import {
  CallLimits,
  D24HostAdmission,
  D24Reader,
  StorefrontTokenProvider,
  d24PageLayer,
} from '@app/storefront-foundation/d24';
import {
  HostAdmission,
  HostAdmissionRefusedError,
  HostAdmissionUnavailableError,
} from '@app/storefront-foundation/host';
import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { HostResolutionSchema, NormalizedHostSchema } from '@app/storefront-url-contracts';
import { Effect, Layer, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { decodeProfile, deploymentLayer, shopHost, tenantA } from '../support/deployment.ts';

/*
 * The serving gate (#1568, F15): a host is served only when the application D24 verified for this deployment's own
 * client is the profile's, Tenant included, and the host is both approved by the profile and Current for that
 * application now. Every other answer, and every failure to answer, admits nothing and is never cached as permission.
 */

const decodeHost = Schema.decodeSync(NormalizedHostSchema);
const decodeResolution = Schema.decodeUnknownSync(HostResolutionSchema);
const profile = decodeProfile();
const { application } = profile;
const otherTenant = '0198c000-0000-7000-8000-0000000000ee';
const otherApplication = '0198c000-0000-7000-8000-0000000000dd';

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const isBindings = (seen: SeenRequest) => seen.url.pathname.endsWith('/storefront/v1/pages');
const issued = (value: string) => json(200, { access_token: value, expires_in: 300, token_type: 'Bearer' });
const token = [isToken, issued('token-1')] as const;

const bindings = (overrides: Record<string, Schema.Json> = {}) =>
  json(200, {
    binding: {
      hosts: [
        { host: 'www.shop.example.test', revision: 4 },
        { host: shopHost, revision: 3 },
      ],
      storefrontAppId: application.storefrontAppId,
      storefrontApplicationId: application.storefrontApplicationId,
      tenantId: application.tenantId,
      ...overrides,
    },
    context: { channel: 'B2C', choices: [], status: 'SELECTION_REQUIRED' },
    page: { _tag: 'UNKNOWN' },
  });

const refusal = (cause: StorefrontProblemCause) =>
  makeStorefrontProblem(cause, 'edge-correlation').pipe(
    Effect.flatMap(Schema.encodeEffect(StorefrontProblemSchema)),
    Effect.map((body) => json(body.status, body)),
  );

const gateLayer = (network: ReturnType<typeof fakeNetwork>) => {
  const base = Layer.merge(network.layer, deploymentLayer(profile));
  const tokens = StorefrontTokenProvider.layer.pipe(Layer.provide(base));
  const reader = D24Reader.layer.pipe(Layer.provideMerge(Layer.mergeAll(base, tokens, CallLimits.layer)));
  return Layer.mergeAll(D24HostAdmission.pipe(Layer.provide(Layer.merge(base, reader))), d24PageLayer(8, 'page-1'));
};

const resolve = (host: string) =>
  Effect.flatMap(Effect.service(HostAdmission), (gate) => gate.resolve(decodeHost(host)));
const resolved = (network: ReturnType<typeof fakeNetwork>, host: string) =>
  resolve(host).pipe(Effect.provide(gateLayer(network)));
const failed = (network: ReturnType<typeof fakeNetwork>, host: string) =>
  resolved(network, host).pipe(Effect.result, Effect.map(Result.flip), Effect.map(Result.getOrThrow));

it.effect('admits a profile-approved host the verified client holds as Current, asked as its own client', () =>
  Effect.gen(function* own() {
    const network = fakeNetwork([token, [isBindings, bindings()]]);
    const answer = yield* resolved(network, shopHost);
    expect(decodeResolution(answer)).toStrictEqual({
      binding: { application, bindingRevision: 3, host: shopHost, state: 'CURRENT' },
      outcome: 'BOUND',
    });
    const sent = network.seen.find(isBindings);
    expect(sent?.method).toBe('GET');
    expect(sent?.headers['authorization']).toBe('Bearer token-1');
    expect(sent?.headers['ontos-channel']).toBe('B2C');
    expect(Object.keys(sent?.headers ?? {})).not.toContain('ontos-customer-session');
    expect(sent?.url.searchParams.get('host')).toBe(shopHost);
    expect(sent?.url.searchParams.get('path')).toBe('/');
  }),
);

it.effect('admits nothing when the verified client belongs to another Tenant than the profile declares', () =>
  Effect.gen(function* foreignTenant() {
    const network = fakeNetwork([token, [isBindings, bindings({ tenantId: otherTenant })]]);
    const error = yield* failed(network, shopHost);
    expect(error).toBeInstanceOf(HostAdmissionUnavailableError);
  }),
);

it.effect('admits nothing on a wrong pairing: another application id or another Registry application', () =>
  Effect.gen(function* wrongPairing() {
    for (const overrides of [{ storefrontAppId: 'other-shop' }, { storefrontApplicationId: otherApplication }]) {
      const network = fakeNetwork([token, [isBindings, bindings(overrides)]]);
      expect(yield* failed(network, shopHost)).toBeInstanceOf(HostAdmissionUnavailableError);
    }
  }),
);

it.effect('answers a host the application does not hold Current, such as a released one, as unknown', () =>
  Effect.gen(function* released() {
    const network = fakeNetwork([
      token,
      [isBindings, bindings({ hosts: [{ host: 'www.shop.example.test', revision: 4 }] })],
    ]);
    expect(yield* resolved(network, shopHost)).toStrictEqual({ outcome: 'UNKNOWN_HOST' });
  }),
);

it.effect('does not serve a host the Registry holds but the configuration does not approve', () =>
  Effect.gen(function* unapproved() {
    const unlisted = 'sneaky.example.test';
    const network = fakeNetwork([
      token,
      [
        isBindings,
        bindings({
          hosts: [
            { host: unlisted, revision: 1 },
            { host: shopHost, revision: 3 },
          ],
        }),
      ],
    ]);
    expect(yield* resolved(network, unlisted)).toStrictEqual({ outcome: 'UNKNOWN_HOST' });
    // A host the configuration does not approve spends none of the page's shared call budget (review m4).
    expect(network.seen.filter(isBindings)).toHaveLength(0);
  }),
);

it.effect('refuses, and does not report an outage for, a revoked client or an application that is not current', () =>
  Effect.gen(function* refused() {
    for (const code of ['STOREFRONT_AUTHENTICATION_FAILED', 'STOREFRONT_NOT_CURRENT'] as const) {
      const network = fakeNetwork([token, [isBindings, yield* refusal({ code })]]);
      const error = yield* failed(network, shopHost);
      expect(error).toBeInstanceOf(HostAdmissionRefusedError);
      expect(error).not.toBeInstanceOf(HostAdmissionUnavailableError);
      expect(error).toMatchObject({ ownerCode: code });
    }
  }),
);

it.effect('keeps the lifecycle the API states of the application, so suspended is not read as retired', () =>
  Effect.gen(function* lifecycles() {
    for (const storefrontLifecycle of ['SUSPENDED', 'RETIRED'] as const) {
      const network = fakeNetwork([
        token,
        [isBindings, yield* refusal({ code: 'STOREFRONT_NOT_CURRENT', storefrontLifecycle })],
      ]);
      expect(yield* failed(network, shopHost)).toMatchObject({ storefrontLifecycle });
    }
  }),
);

it.effect('refuses a client the token issuer no longer accepts, such as a revoked or suspended one', () =>
  Effect.gen(function* refusedAtIssuer() {
    for (const [status, issuerError] of [
      [401, 'invalid_client'],
      [400, 'unauthorized_client'],
    ] as const) {
      const network = fakeNetwork([[isToken, json(status, { error: issuerError, status })]]);
      const error = yield* failed(network, shopHost);
      expect(error).toBeInstanceOf(HostAdmissionRefusedError);
      expect(error).toMatchObject({ ownerCode: 'STOREFRONT_AUTHENTICATION_FAILED' });
    }
  }),
);

it.effect('is unavailable when the issuer rejects the request without refusing the client', () =>
  Effect.gen(function* faultyRequest() {
    for (const [status, issuerError] of [
      [400, 'invalid_request'],
      [503, 'temporarily_unavailable'],
    ] as const) {
      const network = fakeNetwork([[isToken, json(status, { error: issuerError, status })]]);
      expect(yield* failed(network, shopHost)).toBeInstanceOf(HostAdmissionUnavailableError);
    }
  }),
);

it.effect('is unavailable, never an unknown host, when the API or the Registry cannot answer', () =>
  Effect.gen(function* outage() {
    const unavailable = yield* refusal({ code: 'AUTHORIZATION_UNAVAILABLE' });
    for (const answer of [unavailable, new Response('down', { status: 503 })]) {
      const network = fakeNetwork([token, [isBindings, answer]]);
      const error = yield* failed(network, shopHost);
      expect(error).toBeInstanceOf(HostAdmissionUnavailableError);
      expect(error).not.toBeInstanceOf(HostAdmissionRefusedError);
    }
  }),
);

it.effect('is unavailable when the answer is not the contract’s', () =>
  Effect.gen(function* offContract() {
    const network = fakeNetwork([token, [isBindings, json(200, { hosts: 'all', tenantId: tenantA })]]);
    expect(yield* failed(network, shopHost)).toBeInstanceOf(HostAdmissionUnavailableError);
  }),
);

it.effect('caches nothing as permission: each admission asks again and follows the API’s latest answer', () =>
  Effect.gen(function* fresh() {
    const network = fakeNetwork([
      token,
      [
        isBindings,
        (_seen, attempt) =>
          attempt === 1 ? bindings() : bindings({ hosts: [{ host: 'www.shop.example.test', revision: 4 }] }),
      ],
    ]);
    const [first, second] = yield* Effect.gen(function* twice() {
      return [yield* resolve(shopHost), yield* resolve(shopHost)] as const;
    }).pipe(Effect.provide(gateLayer(network)));
    expect(first.outcome).toBe('BOUND');
    expect(second).toStrictEqual({ outcome: 'UNKNOWN_HOST' });
    expect(network.seen.filter(isBindings)).toHaveLength(2);
  }),
);

it.effect('is unavailable outside a page, which has no call budget for the Storefront API', () =>
  Effect.gen(function* outside() {
    const network = fakeNetwork([token, [isBindings, bindings()]]);
    const base = Layer.merge(network.layer, deploymentLayer(profile));
    const tokens = StorefrontTokenProvider.layer.pipe(Layer.provide(base));
    const reader = D24Reader.layer.pipe(Layer.provideMerge(Layer.mergeAll(base, tokens, CallLimits.layer)));
    const result = yield* resolve(shopHost).pipe(
      Effect.provide(D24HostAdmission.pipe(Layer.provide(Layer.merge(base, reader)))),
      Effect.result,
    );
    expect(Result.isFailure(result)).toBe(true);
    expect(network.seen.filter(isBindings)).toHaveLength(0);
  }),
);

it.effect('answers CONFLICT for a host listed twice, which no consumer may resolve', () =>
  Effect.gen(function* twice() {
    const network = fakeNetwork([
      token,
      [
        isBindings,
        bindings({
          hosts: [
            { host: shopHost, revision: 3 },
            { host: shopHost, revision: 4 },
          ],
        }),
      ],
    ]);
    expect(yield* resolved(network, shopHost)).toStrictEqual({ outcome: 'CONFLICT' });
  }),
);
