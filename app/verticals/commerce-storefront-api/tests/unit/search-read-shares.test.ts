import { CurrentStorefrontApplicationCurrentSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Deferred, Effect, Fiber, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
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
    expect(yield* at('client-a/seller-1', 11_500)).toBe(first);
    // Another selling company, or another client, never reads with this client's assertion.
    yield* at('client-a/seller-2', 11_500);
    yield* at('client-b/seller-1', 11_500);
    expect(shell.minted).toEqual(['client-a/seller-1', 'client-a/seller-2', 'client-b/seller-1']);
    // A second before the edge stops presenting it (two seconds before it expires), one request mints the next one.
    const renewed = yield* at('client-a/seller-1', 12_000);
    expect(renewed).not.toBe(first);
    expect(shell.minted).toHaveLength(4);
    // Past its end no request presents it, so no search outlives a revoked client by more than its five seconds.
    expect(yield* at('client-a/seller-1', 13_000)).toBe(renewed);
    expect(yield* at('client-a/seller-1', 15_000)).not.toBe(renewed);
  }),
);

it.effect('asks Shell once for a burst of searches, and once ahead of the end while the rest keep the held one', () =>
  Effect.gen(function* singleFlight() {
    const shares = makeSearchReadShares();
    const gate = yield* Deferred.make<null>();
    let minted = 0;
    const issue = (nowMillis: number) =>
      Deferred.await(gate).pipe(
        Effect.andThen(
          Effect.sync(() => {
            minted += 1;
            return {
              delegation: delegation(`#${String(minted)}`),
              expiresAtEpochSeconds: Math.floor(nowMillis / 1000) + 5,
            };
          }),
        ),
      );
    const burst = yield* Effect.forkChild(
      Effect.all(
        Array.from({ length: 20 }, () => shares.searchDelegation('client-a/seller-1', 10_000, issue(10_000))),
        { concurrency: 'unbounded' },
      ),
    );
    yield* Effect.yieldNow;
    yield* Deferred.succeed(gate, null);
    const answers = yield* Fiber.join(burst);
    expect(minted).toBe(1);
    expect(new Set(answers.map(({ authorization }) => Redacted.value(authorization)))).toEqual(new Set(['#1']));

    // In the last second one request mints the next assertion; the others meanwhile keep the held one.
    const next = yield* Deferred.make<null>();
    const refreshing = yield* Effect.forkChild(
      shares.searchDelegation('client-a/seller-1', 12_100, Deferred.await(next).pipe(Effect.andThen(issue(12_100)))),
    );
    yield* Effect.yieldNow;
    const meanwhile = yield* shares.searchDelegation('client-a/seller-1', 12_200, issue(12_200));
    expect(Redacted.value(meanwhile.authorization)).toBe('#1');
    yield* Deferred.succeed(next, null);
    expect(Redacted.value((yield* Fiber.join(refreshing)).authorization)).toBe('#2');
    expect(minted).toBe(2);
  }),
);

it.effect('shares a Current application five seconds at most and never a refusal', () =>
  Effect.gen(function* shareCurrentApplication() {
    const shares = makeSearchReadShares();
    let asked = 0;
    const ask = Effect.sync(() => {
      asked += 1;
      return current;
    });
    const refused = yield* Effect.flip(
      shares.currentApplication(scope, 500, Effect.fail('STOREFRONT_NOT_CURRENT' as const)),
    );
    expect(refused).toBe('STOREFRONT_NOT_CURRENT');
    yield* shares.currentApplication(scope, 1000, ask);
    yield* shares.currentApplication(scope, 4999, ask);
    expect(asked).toBe(1);
    yield* shares.currentApplication(scope, 5000, ask);
    expect(asked).toBe(2);
    yield* shares.currentApplication(scope, 6000, ask);
    expect(asked).toBe(2);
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
    yield* shares.moduleState('tenant', 'search', 4000, admit);
    expect(checked).toBe(1);
    yield* shares.moduleState('tenant', 'search', 5000, admit);
    yield* shares.moduleState('tenant', 'search', 5100, admit);
    expect(checked).toBe(2);
    // A refusal revokes the held admission even if the next check meets an outage.
    yield* Effect.flip(shares.moduleState('tenant', 'search', 9000, Effect.fail('STOREFRONT_NOT_PERMITTED')));
    const outage = { status: 503 };
    expect(yield* Effect.flip(shares.moduleState('tenant', 'search', 9001, Effect.fail(outage)))).toBe(outage);
    yield* shares.moduleState('tenant', 'search', 10_000, admit);
    expect(checked).toBe(3);
  }),
);

it.effect('checks the assertion margin at outage time, not when the refresh started', () =>
  Effect.gen(function* delayedOutage() {
    const shares = makeSearchReadShares();
    const first = yield* shares.searchDelegation('client', 0, issuer(5).issue('client', 0));
    const outage = { status: 503 };
    const refresh = (now: number, delay: number) =>
      shares.searchDelegation('client', now, Effect.sleep(delay).pipe(Effect.andThen(Effect.fail(outage))));
    yield* TestClock.adjust(2000);
    const early = yield* Effect.forkChild(refresh(2000, 999));
    yield* TestClock.adjust(999);
    expect(yield* Fiber.join(early)).toBe(first);
    const late = yield* Effect.forkChild(Effect.flip(refresh(2999, 1)));
    yield* TestClock.adjust(1);
    expect(yield* Fiber.join(late)).toBe(outage);
  }),
);

it.effect('a waiter asks again if the shared check completes exactly at the five-second cap', () =>
  Effect.gen(function* lateWaiter() {
    const shares = makeSearchReadShares();
    const leader = yield* Effect.forkChild(shares.moduleState('tenant', 'search', 0, Effect.sleep(5000)));
    yield* TestClock.adjust(1);
    const waiter = yield* Effect.forkChild(
      Effect.flip(shares.moduleState('tenant', 'search', 1, Effect.fail('refused'))),
    );
    yield* TestClock.adjust(4999);
    yield* Fiber.join(leader);
    expect(yield* Fiber.join(waiter)).toBe('refused');
  }),
);

it.effect('keeps the held storefront search read when its refresh meets an outage, and none past its end', () =>
  Effect.gen(function* refreshFailure() {
    const shares = makeSearchReadShares();
    const shell = issuer(5);
    const at = <Failure>(
      nowMillis: number,
      issue: Effect.Effect<Effect.Success<ReturnType<typeof shell.issue>>, Failure>,
    ) => shares.searchDelegation('client-a/seller-1', nowMillis, issue);
    const first = yield* at(10_000, shell.issue('client-a/seller-1', 10_000));
    const unavailable = Effect.fail({ code: 'SHELL_UNAVAILABLE', status: 503 } as const);
    // In its last second the refresh meets an outage: the request keeps the held read, which still stands.
    expect(yield* at(12_000, unavailable)).toBe(first);
    // Past its end nothing is held, so the failure is the answer.
    expect((yield* Effect.flip(at(13_000, unavailable))).code).toBe('SHELL_UNAVAILABLE');
  }),
);
