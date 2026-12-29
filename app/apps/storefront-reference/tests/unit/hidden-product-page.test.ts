import { D24Reader } from '@app/storefront-foundation/d24';
import { Layer, Clock, Deferred, Duration, Effect, Fiber, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { FrameworkScripts } from '../../src/bff/framework-scripts.ts';
import { decideWithin } from '../../src/bff/storefront-guard.ts';
import type { GuardContext } from '../../src/bff/storefront-guard.ts';
import { serveStorefrontRequest } from '../../src/entry.storefront-backend.ts';
import {
  alternateHost,
  hiddenProductId,
  hiddenSlug,
  host,
  productWorld,
  variantId,
} from '../support/product-page-world.ts';
import type { ProductWorldOptions } from '../support/product-page-world.ts';

const BUDGET = 40;
const expectProductReads = (world: ReturnType<typeof productWorld>, path: string) => {
  expect(world.reads().map(({ url }) => [url.pathname.split('/v1/').at(-1), url.searchParams.get('view')])).toEqual([
    ['context', null],
    [`products/${encodeURIComponent(path)}`, null],
  ]);
};

const request = (options: ProductWorldOptions, rawPath: string, method = 'GET', requestedHost = host) => {
  const world = productWorld(options);
  return Effect.flatMap(Layer.build(world.layer), (services) =>
    Effect.provideContext(
      decideWithin(BUDGET)({
        headers: new Headers({ host: requestedHost }),
        method,
        rawPath,
        rawQuery: '',
      }),
      services,
    ),
  ).pipe(Effect.map((decision) => ({ decision, world })));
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
    expectProductReads(stored.world, `/cs/cs-p/${hiddenSlug}`);
    expectProductReads(absent.world, '/cs/cs-p/nikdy');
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

const maskedPaths = ['/cs/cs-p/nikdy', `/cs/cs-p/${hiddenSlug}`, '/cs/cs-p/hidden-alias'] as const;

/** Charge the time of the authenticated read before the guard receives its prepared answer. */
const timedEntry = (path: string, readMillis: number, addressOutage = false) =>
  Effect.gen(function* timed() {
    const clock = yield* TestClock.testClockWith(Effect.succeed);
    const floorMillis = 300;
    const world = productWorld({ addressOutage, floorMillis });
    const raw = new Request(`https://${host}${path}`, { headers: { host } });
    const context: GuardContext = { get: () => {}, req: { raw }, res: new Response(), set: () => {} };
    const [elapsed, answer] = yield* serveStorefrontRequest(context, () => Promise.resolve()).pipe(
      Effect.updateService(D24Reader, (reader) => ({
        ...reader,
        read: (input) => clock.adjust(Duration.millis(readMillis)).pipe(Effect.andThen(reader.read(input))),
      })),
      Effect.provideContext(yield* Layer.build(Layer.merge(world.server, FrameworkScripts.layer))),
      // Advance the masking sleep immediately. Leave the longer request timeouts pending.
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) =>
          Duration.toMillis(duration) <= floorMillis
            ? clock.adjust(Duration.max(duration, Duration.zero))
            : clock.sleep(duration),
      }),
      Effect.timed,
    );
    expect(world.reads()).toHaveLength(1);
    const response = Option.getOrThrow(answer);
    expect(response.headers.has('location')).toBe(false);
    return { elapsed: Duration.toMillis(elapsed), response: yield* bytesOf(response) };
  });

it.effect.each([variantId, 'nope'])('includes the disclosure read in the 404 floor for variant=%s', (value) =>
  Effect.gen(function* mask() {
    const [unknown, hidden, alias] = maskedPaths;
    const query = `?variant=${value}`;
    const absent = yield* timedEntry(unknown + query, 20);
    const stored = yield* timedEntry(hidden + query, 180);
    const moved = yield* timedEntry(alias + query, 230);
    expect([absent.elapsed, stored.elapsed, moved.elapsed]).toEqual([300, 300, 300]);
    expect(absent.response.status).toBe(404);
    expect(stored.response).toEqual(absent.response);
    expect(moved.response).toEqual(absent.response);
    expect((yield* timedEntry(hidden + query, 350)).elapsed).toBe(350);
    for (const path of [unknown, hidden]) {
      expect(yield* timedEntry(path + query, 20, true)).toMatchObject({ elapsed: 20, response: { status: 503 } });
    }
  }),
);

it.effect('holds missing, hidden and alias-to-hidden answers to the same floor and makes the same API reads', () =>
  Effect.gen(function* masked() {
    const clock = yield* Clock.Clock;
    const fibers = [];
    for (const path of maskedPaths) {
      const sleeping = yield* Deferred.make<boolean>();
      const synchronizedClock: Clock.Clock = {
        currentTimeMillis: clock.currentTimeMillis,
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        sleep: (duration) =>
          Duration.toMillis(duration) === 300
            ? Deferred.succeed(sleeping, true).pipe(Effect.andThen(clock.sleep(duration)))
            : clock.sleep(duration),
      };
      fibers.push({
        fiber: yield* request({ floorMillis: 300 }, path).pipe(
          Effect.provideService(Clock.Clock, synchronizedClock),
          Effect.forkChild,
        ),
        path,
        sleeping,
      });
    }
    // HTTP decoding uses promises. Wait for every masking delay to start before moving time.
    for (const { sleeping } of fibers) {
      yield* Deferred.await(sleeping);
    }
    yield* TestClock.adjust('299 millis');
    for (const { fiber } of fibers) {
      expect(fiber.pollUnsafe()).toBeUndefined();
    }
    yield* TestClock.adjust('1 millis');
    const responses: Effect.Success<ReturnType<typeof bytesOf>>[] = [];
    for (const { fiber, path } of fibers) {
      const { decision, world } = yield* Fiber.join(fiber);
      expectProductReads(world, path);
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
    const queries = explicit.world
      .reads()
      .filter(({ url }) => url.pathname.endsWith(`/products/${encodeURIComponent(explicit.world.productPath)}`));
    expect(queries).toHaveLength(1);
    expect(queries.every(({ url }) => !url.searchParams.has('bindingSnapshot'))).toBe(true);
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
