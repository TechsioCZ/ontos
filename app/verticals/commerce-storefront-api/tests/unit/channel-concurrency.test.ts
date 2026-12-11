import { ConfigProvider, Deferred, Effect, Exit, Fiber, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  ChannelClientSlots,
  ChannelClientSlotsLive,
  DEFAULT_CLIENT_IN_FLIGHT_LIMIT,
  clientInFlightLimit,
  clientLimitEntries,
  clientLimitsOf,
  DEFAULT_CLIENT_REQUEST_RATE,
  clientRequestRate,
} from '../../api/ingress/channel-concurrency.ts';

const Saturated = Schema.TaggedError<Error>()('Saturated', {});
const OwnerFailed = Schema.TaggedError<Error>()('OwnerFailed', {});

const client = { storefrontAppId: 'shop', tenantId: 'tenant-a' };

const slotsOf = (limit: number) =>
  ChannelClientSlots.pipe(
    Effect.map((slots) => ({
      run: <Value, Failure>(use: Effect.Effect<Value, Failure>, of: typeof client = client) =>
        use.pipe(slots.withSlot({ client: of, limit, refused: Effect.fail(new Saturated({})) })),
      tracked: slots.trackedClients,
    })),
  );

/** A request that occupies its slot until the test lets it go. */
const occupy = Effect.fnUntraced(function* occupy(
  slots: Effect.Success<ReturnType<typeof slotsOf>>,
  of: typeof client = client,
) {
  const entered = yield* Deferred.make<boolean>();
  const leave = yield* Deferred.make<boolean>();
  const fiber = yield* Effect.forkChild(
    slots.run(Deferred.succeed(entered, true).pipe(Effect.andThen(Deferred.await(leave))), of),
  );
  yield* Deferred.await(entered);
  return { fiber, leave: Deferred.succeed(leave, true).pipe(Effect.andThen(Fiber.join(fiber))) };
});

const isRefused = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) => Schema.is(Saturated)(failure)),
  );

describe('Commerce Storefront client slots', () => {
  it.effect('admits up to the limit of one client and refuses the next without running it', () =>
    Effect.gen(function* atTheLimit() {
      const slots = yield* slotsOf(2);
      const first = yield* occupy(slots);
      const second = yield* occupy(slots);
      let ran = false;
      expect(yield* isRefused(slots.run(Effect.sync(() => (ran = true))))).toBe(true);
      expect(ran).toBe(false);
      yield* first.leave;
      yield* second.leave;
    }).pipe(Effect.provide(ChannelClientSlotsLive)),
  );

  it.effect('counts each Tenant and application by itself', () =>
    Effect.gen(function* isolated() {
      const slots = yield* slotsOf(1);
      const held = yield* occupy(slots);
      for (const other of [
        { ...client, storefrontAppId: 'other-shop' },
        { ...client, tenantId: 'tenant-b' },
      ]) {
        expect(yield* slots.run(Effect.succeed('served'), other)).toBe('served');
      }
      expect(yield* isRefused(slots.run(Effect.void, { ...client }))).toBe(true);
      yield* held.leave;
    }).pipe(Effect.provide(ChannelClientSlotsLive)),
  );

  it.effect('releases the slot on success, failure, defect, timeout and interruption', () =>
    Effect.gen(function* released() {
      const slots = yield* slotsOf(1);
      for (const use of [Effect.void, Effect.fail(new OwnerFailed({})), Effect.die('defect')]) {
        yield* Effect.exit(slots.run(use));
        expect(yield* slots.tracked).toBe(0);
      }
      const timed = yield* Effect.forkChild(slots.run(Effect.timeout(Effect.never, 1000)));
      yield* TestClock.adjust(1000);
      expect(Exit.isFailure(yield* Fiber.await(timed))).toBe(true);
      expect(yield* slots.tracked).toBe(0);
      const held = yield* occupy(slots);
      yield* Fiber.interrupt(held.fiber);
      expect(Exit.isSuccess(yield* Effect.exit(slots.run(Effect.void)))).toBe(true);
      expect(yield* slots.tracked).toBe(0);
    }).pipe(Effect.provide(ChannelClientSlotsLive)),
  );

  it.effect('gives back only a slot it took', () =>
    Effect.gen(function* refusalHoldsNothing() {
      const slots = yield* slotsOf(1);
      const held = yield* occupy(slots);
      expect(yield* isRefused(slots.run(Effect.void))).toBe(true);
      expect(yield* isRefused(slots.run(Effect.void))).toBe(true);
      yield* held.leave;
      expect(yield* slots.tracked).toBe(0);
    }).pipe(Effect.provide(ChannelClientSlotsLive)),
  );

  it.effect('remembers a client only while it has a request in flight', () =>
    Effect.gen(function* boundedMemory() {
      const slots = yield* slotsOf(2);
      const first = yield* occupy(slots);
      const second = yield* occupy(slots);
      const other = yield* occupy(slots, { ...client, storefrontAppId: 'other-shop' });
      expect(yield* slots.tracked).toBe(2);
      yield* first.leave;
      expect(yield* slots.tracked).toBe(2);
      yield* second.leave;
      yield* other.leave;
      expect(yield* slots.tracked).toBe(0);
    }).pipe(Effect.provide(ChannelClientSlotsLive)),
  );
});

const configured = (environment: Readonly<Record<string, string>>) =>
  clientInFlightLimit.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))), Effect.exit);
const variable = 'ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT';

describe('Commerce Storefront client limit configuration', () => {
  it.effect('has a default and lets a positive whole number override it', () =>
    Effect.gen(function* defaulted() {
      expect(DEFAULT_CLIENT_IN_FLIGHT_LIMIT).toBe(32);
      expect(yield* configured({})).toEqual(Exit.succeed(32));
      expect(yield* configured({ [variable]: '1' })).toEqual(Exit.succeed(1));
      expect(yield* configured({ [variable]: '500' })).toEqual(Exit.succeed(500));
    }),
  );

  it.effect('refuses a stated value that is not a positive whole number', () =>
    Effect.gen(function* unusable() {
      for (const value of ['0', '-1', '1.5', 'many', 'Infinity']) {
        expect(Exit.isFailure(yield* configured({ [variable]: value }))).toBe(true);
      }
    }),
  );
});

const statedRate = (value: string) =>
  clientRequestRate.pipe(
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT: value })),
    ),
    Effect.exit,
  );

describe('Commerce Storefront client request rate configuration', () => {
  it.effect('has a default and lets a stated rate override it', () =>
    Effect.gen(function* defaulted() {
      expect(DEFAULT_CLIENT_REQUEST_RATE).toEqual({ requests: 300, windowSeconds: 5 });
      expect(yield* statedRate('')).toEqual(Exit.succeed(DEFAULT_CLIENT_REQUEST_RATE));
      expect(yield* statedRate('{"requests":10,"windowSeconds":1}')).toEqual(
        Exit.succeed({ requests: 10, windowSeconds: 1 }),
      );
    }),
  );
});

describe('Commerce Storefront named client limits', () => {
  it.effect('gives a named client its own limits and every other client the defaults', () =>
    Effect.gen(function* named() {
      const entries = yield* clientLimitEntries.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ONTOS_STOREFRONT_CLIENT_LIMITS: JSON.stringify([
                { ...client, inFlight: 50, requestRate: { requests: 10_000, windowSeconds: 10 } },
              ]),
            }),
          ),
        ),
      );
      const defaults = { inFlight: DEFAULT_CLIENT_IN_FLIGHT_LIMIT, requestRate: DEFAULT_CLIENT_REQUEST_RATE };
      expect(clientLimitsOf(client, defaults, entries)).toEqual({
        inFlight: 50,
        requestRate: { requests: 10_000, windowSeconds: 10 },
      });
      expect(clientLimitsOf({ ...client, storefrontAppId: 'other-shop' }, defaults, entries)).toEqual(defaults);
    }),
  );
});
