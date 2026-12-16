import { Clock, Duration, Effect, Fiber, Latch } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { decideWithin } from '../../src/bff/storefront-guard.ts';
import { alternateHost, hiddenProductId, hiddenSlug, host, productWorld } from '../support/product-page-world.ts';
import type { ProductWorldOptions } from '../support/product-page-world.ts';

const BUDGET = 40;

const request = (options: ProductWorldOptions, rawPath: string, method = 'GET', requestedHost = host) => {
  const world = productWorld(options);
  return decideWithin(BUDGET)({
    headers: new Headers({ host: requestedHost }),
    method,
    rawPath,
    rawQuery: '',
  }).pipe(
    Effect.provide(world.layer),
    Effect.map((decision) => ({ decision, world })),
  );
};

const bytesOf = (response: Response) =>
  Effect.promise(async () => ({
    body: await response.text(),
    headers: [...response.headers].toSorted(([left], [right]) => left.localeCompare(right, 'en')),
    status: response.status,
  }));

// C2-F17, F26, AC10, B2-14: a Product that is not shown renders nothing, and is told exactly as one that does not exist
it.effect('answers a hidden Product page with the bytes of an unknown address, and reads nothing of the Product', () =>
  Effect.gen(function* hidden() {
    const stored = yield* request({}, `/cs/cs-p/${hiddenSlug}`);
    const absent = yield* request({}, '/cs/cs-p/nikdy');
    expect(stored.decision.kind).toBe('ANSWER');
    expect(absent.decision.kind).toBe('ANSWER');
    const [one, other] =
      stored.decision.kind === 'ANSWER' && absent.decision.kind === 'ANSWER'
        ? [yield* bytesOf(stored.decision.response), yield* bytesOf(absent.decision.response)]
        : [];
    expect(one?.status).toBe(404);
    expect(one).toEqual(other);
    expect(`${one?.body}`).not.toContain(hiddenSlug);
    expect(`${one?.body}`).not.toContain(hiddenProductId);
    expect(stored.world.reads().map(({ url }) => url.pathname.split('/').at(-1))).toEqual(['context', 'addresses']);
    expect(stored.world.reads().map(({ url }) => url.pathname)).toEqual(
      absent.world.reads().map(({ url }) => url.pathname),
    );
  }),
);

// C2-F17, AC10: a link to a Product the gate does not show has no address on the page; one it shows has
it.effect('puts no address of a hidden Product into a page that links to it, in the page, its data or its head', () =>
  Effect.gen(function* linked() {
    const { decision } = yield* request({ hidden: [0], links: 2 }, '/cs/cs-p/aku-vrtacka');
    expect(decision.kind).toBe('RENDER');
    const page = decision.kind === 'RENDER' ? JSON.stringify(decision.view.page) : '';
    expect(page).toContain('/cs/cs-p/jiny-1');
    expect(page).not.toContain('jiny-0');
    expect(page).not.toContain(hiddenProductId);
  }),
);

// #1570 T5: neither a page nor a redirect carries the Storefront API's address, the client's credential or its token
it.effect('puts no API address, credential or token into a page or a redirect', () =>
  Effect.gen(function* confined() {
    const page = yield* request({ links: 2 }, '/cs/cs-p/aku-vrtacka');
    const moved = yield* request({}, '/cs/cs-p/Aku-Vrtacka');
    const answered = [
      page.decision.kind === 'RENDER' ? JSON.stringify([page.decision.view.page, [...page.decision.headers]]) : '',
      moved.decision.kind === 'ANSWER' ? JSON.stringify(yield* bytesOf(moved.decision.response)) : '',
    ];
    expect(moved.decision.kind === 'ANSWER' && moved.decision.response.status).toBe(308);
    for (const output of answered) {
      expect(output).not.toBe('');
      for (const confidential of [new URL(page.world.profile.d24.apiBaseUrl).host, 'secret', 'token-1']) {
        expect(output).not.toContain(confidential);
      }
    }
  }),
);

const maskedPaths = ['/cs/cs-p/nikdy', `/cs/cs-p/${hiddenSlug}`, '/cs/cs-p/hidden-alias'];

it.effect('holds missing, hidden and alias-to-hidden answers to the same floor and makes the same API reads', () =>
  Effect.gen(function* masked() {
    const clock = yield* Clock.Clock;
    const pending = [];
    for (const path of maskedPaths) {
      const sleeping = yield* Latch.make();
      const completed = yield* Latch.make();
      const answer = request({ floorMillis: 300 }, path).pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillis: clock.currentTimeMillis,
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          sleep: (duration) =>
            Effect.gen(function* observeFloor() {
              if (Duration.toMillis(duration) !== 300) {
                return yield* clock.sleep(duration);
              }
              // Register the real TestClock sleep before allowing time to advance past HTTP decoding.
              const timer = yield* Effect.forkChild(clock.sleep(duration), { startImmediately: true });
              yield* sleeping.open;
              yield* Fiber.join(timer);
              return yield* completed.open;
            }),
        }),
      );
      pending.push({ completed, fiber: yield* Effect.forkChild(answer), sleeping });
    }
    for (const { sleeping } of pending) {
      yield* TestClock.withLive(sleeping.await.pipe(Effect.timeout('2 seconds')));
    }
    yield* TestClock.adjust('299 millis');
    for (const { fiber } of pending) {
      expect(fiber.pollUnsafe()).toBeUndefined();
    }
    yield* TestClock.adjust('1 millis');
    const responses: Effect.Success<ReturnType<typeof bytesOf>>[] = [];
    for (const { completed, fiber } of pending) {
      const { decision, world } = yield* TestClock.withLive(Fiber.join(fiber).pipe(Effect.timeout('2 seconds')));
      expect(completed.isOpen()).toBe(true);
      expect(world.reads().map(({ url }) => url.pathname.split('/').at(-1))).toEqual(['context', 'addresses']);
      expect(decision.kind === 'ANSWER' && decision.response.status).toBe(404);
      if (decision.kind === 'ANSWER') {
        responses.push(yield* bytesOf(decision.response));
      }
    }
    expect(responses).toEqual(maskedPaths.map(() => responses[0]));
  }),
);

for (const method of ['GET', 'HEAD']) {
  it.effect(`masks all addresses when D24 cannot establish visibility for ${method}`, () =>
    Effect.gen(function* outage() {
      const responses: Effect.Success<ReturnType<typeof bytesOf>>[] = [];
      for (const path of maskedPaths) {
        const { decision } = yield* request({ addressOutage: true }, path, method);
        expect(decision.kind === 'ANSWER' && decision.response.status).toBe(503);
        if (decision.kind === 'ANSWER') {
          expect(decision.response.headers.has('location')).toBe(false);
          responses.push(yield* bytesOf(decision.response));
        }
      }
      expect(responses).toEqual(maskedPaths.map(() => responses[0]));
    }),
  );

  it.effect(`follows Registry dispositions for ${method} without rendering aliases`, () =>
    Effect.gen(function* redirects() {
      for (const [path, from, status] of [
        ['/cs/cs-p/old', host, 308],
        ['/cs/cs-p/campaign', host, 307],
        ['/cs/cs-p/aku-vrtacka', alternateHost, 308],
        ['/cs/cs-p/retired', host, 410],
        ['/cs/cs-p/hidden-alias', host, 404],
      ] as const) {
        const { decision, world } = yield* request({}, path, method, from);
        expect(decision.kind === 'ANSWER' && decision.response.status, path).toBe(status);
        if (decision.kind === 'ANSWER') {
          expect(decision.response.headers.get('location')).toBe(
            status < 400 ? `https://${host}${world.productPath}` : null,
          );
          expect(decision.response.headers.get('cache-control')).toBe('no-store');
          if (method === 'HEAD') {
            expect(yield* Effect.promise(() => decision.response.text())).toBe('');
          }
        }
      }
    }),
  );
}

it.effect('refuses a page if Registry moved its canonical between the path lookup and the revision proof', () =>
  Effect.gen(function* revision() {
    const { decision } = yield* request({ changedRevisionFor: 'cs' }, '/cs/cs-p/aku-vrtacka');
    expect(decision.kind === 'ANSWER' && decision.response.status).toBe(503);
  }),
);

it.effect('uses the owner’s localized homepage heading even when the storefront has no labels in that language', () =>
  Effect.gen(function* localizedHome() {
    const { decision } = yield* request({ homepageUses: ['home'], languages: ['cs', 'sk'] }, '/sk');
    expect(decision.kind === 'RENDER' && decision.view.page.heading).toBe('Vitajte v obchode');
    const empty = yield* request({ languages: ['cs', 'sk'] }, '/sk');
    expect(empty.decision.kind === 'RENDER' && empty.decision.view.page.heading).toBe(host);
  }),
);

it.effect('uses only an explicit verified x-default, independently of the unprefixed language', () =>
  Effect.gen(function* designated() {
    const implicit = yield* request({}, '/cs/cs-p/aku-vrtacka');
    const explicit = yield* request({ xDefaultLanguage: 'en' }, '/cs/cs-p/aku-vrtacka');
    const queries = explicit.world.reads().filter(({ url }) => url.pathname.endsWith('/addresses'));
    expect(queries.length).toBeGreaterThan(1);
    expect(queries.every(({ url }) => url.searchParams.get('bindingSnapshot') === 'a'.repeat(64))).toBe(true);
    expect(implicit.decision.kind === 'RENDER' && implicit.decision.view.page.head.xDefault).toBeUndefined();
    expect(explicit.decision.kind === 'RENDER' && explicit.decision.view.page.head.xDefault).toBe(
      'https://shop.example.test/en/en-p/drill',
    );
  }),
);

it.effect('fails closed when the Registry snapshot changes between languages', () =>
  Effect.gen(function* staleAlternate() {
    const { decision } = yield* request({ changedRevisionFor: 'en' }, '/cs/cs-p/aku-vrtacka');
    expect(decision.kind === 'ANSWER' && decision.response.status).toBe(503);
  }),
);
