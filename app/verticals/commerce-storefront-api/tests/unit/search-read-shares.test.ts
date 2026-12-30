import { CurrentStorefrontApplicationCurrentSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { Deferred, Effect, Fiber, Option, Redacted, Schema, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { makeSearchReadShares } from '../../api/ingress/search-read-shares.ts';

const delegation = (name: string) => ({
  apiBaseUrl: new URL('https://search.ontos.test/api'),
  authorization: Redacted.make(name),
  compositionRevision: 'a'.repeat(64),
});

/** The shares of one edge process, with the scope its background renewals run in. */
const makeShares = Scope.make().pipe(Effect.map(makeSearchReadShares));

/** Lets every fiber that can run do so: a renewal in the background starts and ends within this. */
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true });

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
const admitted = 'shop-a B2C';

/**
 * Storefront Registry as the edge asks it for the Current application: every ask is counted, and each one waits until
 * the test opens it, so a request that does not wait for an ask is seen finishing while that ask is still open.
 */
const makeRegistry = Effect.sync(() => {
  const opened: Deferred.Deferred<null>[] = [];
  const answered: Deferred.Deferred<null>[] = [];
  const ask = Effect.suspend(() => {
    const open = Deferred.makeUnsafe<null>();
    const done = Deferred.makeUnsafe<null>();
    opened.push(open);
    answered.push(done);
    return Deferred.await(open).pipe(
      Effect.as({ ...current, ownerRevision: `r${String(opened.length)}` }),
      Effect.ensuring(Deferred.succeed(done, null)),
    );
  });
  return {
    ask,
    get asks() {
      return opened.length;
    },
    /** Opens ask `index` (1-based) and waits until it answered. */
    open: (index: number) => {
      const open = opened[index - 1];
      const done = answered[index - 1];
      return open === undefined || done === undefined
        ? Effect.die(`ask ${String(index)} was never made`)
        : Deferred.succeed(open, null).pipe(Effect.andThen(Deferred.await(done)), Effect.andThen(settle));
    },
  };
});

it.effect('makes only a cold key wait for Storefront Registry, and renews a held answer off every request', () =>
  Effect.gen(function* missPathWork() {
    const shares = yield* makeShares;
    const registry = yield* makeRegistry;
    const at = (nowMillis: number) => shares.currentApplication(admitted, nowMillis, registry.ask, registry.ask);
    const burst = (nowMillis: number) =>
      Effect.all(
        Array.from({ length: 20 }, (_, index) => at(nowMillis + index)),
        { concurrency: 'unbounded' },
      );

    // A cold key: twenty concurrent searches make one ask, and every one of them waits for it.
    const cold = yield* Effect.forkChild(burst(10_000));
    yield* settle;
    expect(registry.asks).toBe(1);
    expect(cold.pollUnsafe()).toBeUndefined();
    yield* registry.open(1);
    expect(new Set((yield* Fiber.join(cold)).map(({ ownerRevision }) => ownerRevision))).toEqual(new Set(['r1']));

    // The first half of the hold asks nothing.
    yield* burst(12_000);
    expect(registry.asks).toBe(1);

    // From the second half, the first search starts one renewal, and none of the twenty waits for it.
    const served = yield* burst(12_600);
    yield* settle;
    expect(registry.asks).toBe(2);
    expect(new Set(served.map(({ ownerRevision }) => ownerRevision))).toEqual(new Set(['r1']));
    yield* registry.open(2);

    // The renewal carries the answer past the first one's end, so no search there waits either.
    expect((yield* at(15_050)).ownerRevision).toBe('r2');
    expect(registry.asks).toBe(2);

    // Nothing is served past the end of its ask (asked at 12 600, five seconds at most): the next search asks itself.
    const late = yield* Effect.forkChild(at(17_600));
    yield* settle;
    expect(registry.asks).toBe(3);
    expect(late.pollUnsafe()).toBeUndefined();
    yield* registry.open(3);
    expect((yield* Fiber.join(late)).ownerRevision).toBe('r3');
  }),
);

it.effect('bounds a renewal by the answer it renews, never by the search that started it', () =>
  Effect.gen(function* renewalBound() {
    const shares = yield* makeShares;
    const registry = yield* makeRegistry;
    const deadlines: (number | undefined)[] = [];
    const renew = RequestDeadline.pipe(
      Effect.tap((deadline) => Effect.sync(() => deadlines.push(Option.getOrUndefined(deadline)))),
      Effect.andThen(registry.ask),
    );
    const at = (nowMillis: number) => shares.currentApplication(admitted, nowMillis, registry.ask, renew);
    /** A search with a route deadline of its own, cut off at it once it was answered. */
    const searchCutOff = Effect.fnUntraced(function* searchCutOff(nowMillis: number, deadlineMillis: number) {
      const search = yield* Effect.forkChild(
        at(nowMillis).pipe(
          Effect.andThen(Effect.never),
          Effect.updateService(RequestDeadline, () => Option.some(deadlineMillis)),
        ),
      );
      yield* settle;
      yield* Fiber.interrupt(search);
    });

    const cold = yield* Effect.forkChild(at(0));
    yield* settle;
    yield* registry.open(1);
    yield* Fiber.join(cold);

    // A renewal states the end of the answer it renews as its deadline, not the deadline of the search that started it.
    yield* TestClock.adjust(2600);
    yield* searchCutOff(2600, 3400);
    expect(registry.asks).toBe(2);
    expect(deadlines).toEqual([5000]);

    // Owners still silent at that end make the renewal an outage there: the next search asks itself, not waiting on it.
    yield* TestClock.adjust(2400);
    yield* settle;
    const late = yield* Effect.forkChild(at(5000));
    yield* settle;
    expect(registry.asks).toBe(3);
    yield* registry.open(3);
    expect((yield* Fiber.join(late)).ownerRevision).toBe('r3');

    // A renewal that answers after the search that started it was cut off still replaces the held answer.
    yield* TestClock.adjust(2600);
    yield* searchCutOff(7600, 8400);
    yield* TestClock.adjust(1000);
    yield* registry.open(4);
    expect((yield* at(8600)).ownerRevision).toBe('r4');
    expect(deadlines).toEqual([5000, 10_000]);
    expect(registry.asks).toBe(4);
  }),
);

it.effect('drops a held answer whose renewal is refused, and keeps it to its end through a renewal outage', () =>
  Effect.gen(function* renewalFailure() {
    const shares = yield* makeShares;
    let asked = 0;
    const ask = Effect.sync(() => {
      asked += 1;
      return current;
    });
    const refused = Effect.fail('STOREFRONT_NOT_CURRENT' as const);
    const outage = Effect.fail({ status: 503 } as const);

    yield* shares.currentApplication(admitted, 0, ask, ask);
    // The renewal is refused: the search that started it still has the answer its ask allowed, the next one asks.
    expect(yield* shares.currentApplication(admitted, 3000, ask, refused)).toBe(current);
    yield* settle;
    expect(yield* Effect.flip(shares.currentApplication(admitted, 3001, refused, ask))).toBe('STOREFRONT_NOT_CURRENT');

    yield* shares.currentApplication(admitted, 10_000, ask, ask);
    expect(asked).toBe(2);
    // An outage of the renewal keeps the held answer until its end, and only until then.
    expect(yield* shares.currentApplication(admitted, 13_000, ask, outage)).toBe(current);
    yield* settle;
    expect(yield* shares.currentApplication(admitted, 14_999, ask, outage)).toBe(current);
    expect((yield* Effect.flip(shares.currentApplication(admitted, 15_000, outage, ask))).status).toBe(503);
    expect(asked).toBe(2);
  }),
);

it.effect('mints one storefront search read per client and selling company, and none past its life', () =>
  Effect.gen(function* shareSearchDelegation() {
    const shares = yield* makeShares;
    const shell = issuer(5);
    const at = (key: string, nowMillis: number) =>
      shares.searchDelegation(key, nowMillis, shell.issue(key, nowMillis), shell.issue(key, nowMillis));

    const first = yield* at('client-a/seller-1', 10_000);
    expect(yield* at('client-a/seller-1', 11_400)).toBe(first);
    // Another selling company, or another client, never reads with this client's assertion.
    yield* at('client-a/seller-2', 11_400);
    yield* at('client-b/seller-1', 11_400);
    expect(shell.minted).toEqual(['client-a/seller-1', 'client-a/seller-2', 'client-b/seller-1']);
    // It is presented until two seconds before it expires; from half of that hold it is renewed in the background.
    expect(yield* at('client-a/seller-1', 11_500)).toBe(first);
    yield* settle;
    expect(shell.minted).toHaveLength(4);
    const renewed = yield* at('client-a/seller-1', 12_000);
    expect(renewed).not.toBe(first);
    expect(shell.minted).toHaveLength(4);
    // Past its end no request presents it, so no search outlives a revoked client by more than its five seconds.
    expect(yield* at('client-a/seller-1', 14_000)).not.toBe(renewed);
    expect(shell.minted).toHaveLength(5);
  }),
);

it.effect('shares an admitting module state check for five seconds and never a refusal', () =>
  Effect.gen(function* shareModuleState() {
    const shares = yield* makeShares;
    let checked = 0;
    const admit = Effect.sync(() => {
      checked += 1;
    });
    yield* Effect.flip(shares.moduleState('tenant', 'search', 0, Effect.fail('STOREFRONT_NOT_PERMITTED')));
    yield* shares.moduleState('tenant', 'search', 100, admit);
    yield* shares.moduleState('tenant', 'search', 2000, admit);
    expect(checked).toBe(1);
    yield* shares.moduleState('tenant', 'search', 5200, admit);
    yield* shares.moduleState('tenant', 'search', 5300, admit);
    expect(checked).toBe(2);
    // A refused renewal revokes the held admission: the next check, which meets an outage, is not admitted by it.
    yield* shares.moduleState('tenant', 'search', 9000, Effect.fail('STOREFRONT_NOT_PERMITTED'));
    yield* settle;
    const outage = { status: 503 };
    expect(yield* Effect.flip(shares.moduleState('tenant', 'search', 9001, Effect.fail(outage)))).toBe(outage);
    yield* shares.moduleState('tenant', 'search', 9002, admit);
    expect(checked).toBe(3);
  }),
);

it.effect('a waiter asks again if the shared check completes exactly at the five-second cap', () =>
  Effect.gen(function* lateWaiter() {
    const shares = yield* makeShares;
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

const initial = { ...current, storefrontRequest: 'first' };
const refreshed = { ...current, storefrontRequest: 'second' };

it.effect('concurrent reads arm one fresh binding and an idle admission stops after one refresh', () =>
  Effect.gen(function* scheduled() {
    const shares = yield* makeShares;
    const asks: string[] = [];
    const ask = (answer: typeof initial) =>
      Effect.sync(() => {
        asks.push(answer.storefrontRequest);
        return answer;
      });
    const read = shares.admission(admitted, 0, ask(initial), ask(refreshed));
    yield* Effect.all([read, read, read], { concurrency: 3 });
    expect(asks).toEqual(['first']);
    yield* TestClock.adjust(3500);
    expect(asks).toEqual(['first', 'second']);
    yield* TestClock.adjust(5000);
    expect(asks).toEqual(['first', 'second']);
    expect(yield* read).toBe(initial);
    expect(asks).toEqual(['first', 'second', 'first']);
  }),
);

it.effect('a binding revocation or application suspension drops the held admission immediately on refusal', () =>
  Effect.gen(function* revoked() {
    const shares = yield* makeShares;
    const refused = Effect.fail({ status: 403 });
    yield* shares.admission(admitted, 0, Effect.succeed(initial), refused);
    yield* TestClock.adjust(3500);
    expect(yield* Effect.flip(shares.admission(admitted, 3500, refused, refused))).toEqual({ status: 403 });
    expect(yield* shares.admission(admitted, 3500, Effect.succeed(refreshed), refused)).toBe(refreshed);
  }),
);

it.effect('a failed refresh never extends the original admission past five seconds or applicability', () =>
  Effect.gen(function* outage() {
    const shares = yield* makeShares;
    const unavailable = Effect.fail({ status: 503 });
    const short = { ...initial, nextApplicabilityBoundary: current.effectiveAt };
    const start = Date.parse(current.effectiveAt) - 4000;
    yield* TestClock.adjust(start);
    yield* shares.admission(admitted, start, Effect.succeed(initial), unavailable);
    yield* shares.admission('other', start, Effect.succeed(short), unavailable);
    yield* TestClock.adjust(4000);
    expect(yield* Effect.flip(shares.admission('other', start, unavailable, unavailable))).toEqual({ status: 503 });
    yield* TestClock.adjust(999);
    expect(yield* shares.admission(admitted, start, unavailable, unavailable)).toBe(initial);
    yield* TestClock.adjust(1);
    expect(yield* Effect.flip(shares.admission(admitted, start, unavailable, unavailable))).toEqual({ status: 503 });
  }),
);
