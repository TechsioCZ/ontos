import { CurrentStorefrontApplicationCurrentSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeSearchReadShares } from '../../api/ingress/search-read-shares.ts';

const delegation = (name: string) => ({
  apiBaseUrl: new URL('https://search.ontos.test/api'),
  authorization: Redacted.make(name),
  compositionRevision: 'a'.repeat(64),
});

/** An issuance that counts its mints and answers an assertion expiring `lifeSeconds` after `nowMillis`. */
const issuer = (lifeSeconds: number) => {
  const minted: string[] = [];
  return {
    issue: (key: string, nowMillis: number) =>
      Effect.sync(() => {
        minted.push(key);
        return {
          delegation: delegation(`${key}#${minted.length}`),
          expiresAtEpochSeconds: Math.floor(nowMillis / 1000) + lifeSeconds,
        };
      }),
    minted,
  };
};

const current = Schema.decodeUnknownSync(CurrentStorefrontApplicationCurrentSchema)({
  allowedChannels: ['B2C'],
  allowedOrigins: [],
  effectiveAt: '2026-12-11T10:00:00.000Z',
  effectiveInterval: { effectiveFrom: '2026-01-01T00:00:00.000Z' },
  lifecycle: 'ACTIVE',
  observedAt: '2026-12-11T10:00:00.000Z',
  outcome: 'CURRENT',
  ownerRevision: 'r1',
  requestedChannel: 'B2C',
  storefrontAppId: 'shop-a',
  tenantId: '50000000-0000-4000-8000-000000000001',
});
const scope = { channel: 'B2C', storefrontAppId: 'shop-a', tenantId: current.tenantId };

it.effect('mints one storefront search read per client and selling company, and none past its life', () =>
  Effect.gen(function* shareSearchDelegation() {
    const shares = makeSearchReadShares();
    const shell = issuer(5);
    const at = (key: string, nowMillis: number) => shares.searchDelegation(key, nowMillis, shell.issue(key, nowMillis));

    const first = yield* at('client-a/seller-1', 10_000);
    expect(yield* at('client-a/seller-1', 12_000)).toBe(first);
    // Another selling company, or another client, never reads with this client's assertion.
    yield* at('client-a/seller-2', 12_000);
    yield* at('client-b/seller-1', 12_000);
    expect(shell.minted).toEqual(['client-a/seller-1', 'client-a/seller-2', 'client-b/seller-1']);
    // Two seconds before it expires the edge stops presenting it, so no request outlives a revoked client by more
    // than the five seconds of its life.
    const renewed = yield* at('client-a/seller-1', 13_000);
    expect(renewed).not.toBe(first);
    expect(shell.minted).toHaveLength(4);
  }),
);

it.effect('shares a Current application until the Registry generation moves, so a suspension stops searching', () =>
  Effect.gen(function* shareCurrentApplication() {
    let generation = 7;
    const shares = makeSearchReadShares((tenantId) =>
      Effect.succeed(tenantId === current.tenantId ? Option.some(generation) : Option.none()),
    );
    let asked = 0;
    const ask = Effect.sync(() => {
      asked += 1;
      return current;
    });
    yield* shares.currentApplication(scope, 1000, ask);
    yield* shares.currentApplication(scope, 2000, ask);
    expect(asked).toBe(1);
    // The Registry suspended or retired the Storefront: the next request asks again and is refused there.
    generation = 8;
    const refused = yield* Effect.flip(
      shares.currentApplication(scope, 2500, Effect.fail('STOREFRONT_NOT_CURRENT' as const)),
    );
    expect(refused).toBe('STOREFRONT_NOT_CURRENT');
    // A refusal is never kept.
    yield* shares.currentApplication(scope, 2600, ask);
    expect(asked).toBe(2);
    // Without any Registry change the answer is shared five seconds at most.
    yield* shares.currentApplication(scope, 7600, ask);
    expect(asked).toBe(3);
  }),
);

it.effect('shares an admitting module state check for five seconds and never a refusal', () =>
  Effect.gen(function* shareModuleState() {
    const shares = makeSearchReadShares();
    let checked = 0;
    const admit = Effect.sync(() => {
      checked += 1;
    });
    yield* Effect.flip(shares.moduleState('tenant', 'search', 0, Effect.fail('STOREFRONT_NOT_PERMITTED')));
    yield* shares.moduleState('tenant', 'search', 100, admit);
    yield* shares.moduleState('tenant', 'search', 5000, admit);
    yield* shares.moduleState('tenant', 'search', 5100, admit);
    expect(checked).toBe(2);
  }),
);
