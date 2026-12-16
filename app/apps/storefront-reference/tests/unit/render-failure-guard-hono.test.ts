import { Effect, Fiber, FiberSet } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';
import { Hono } from 'hono';

import { guardRenderFailure } from '@app/storefront-foundation/render';

interface MonitorEvent {
  readonly payload: object;
  readonly type: string;
}
type Monitor = (event: MonitorEvent) => void;
interface Env {
  readonly Variables: { readonly monitors: Monitor[] };
}

const HTML = 'text/html; charset=UTF-8';
const NOT_FOUND = { isNotFound: true };
/** How TanStack Router writes a hydrated Error into the page, whatever the response status is. */
const HYDRATED_ERROR = String.raw`<script>$R[8]=new Error("internal \"detail\"")</script>`;

const errorLog = (monitors: readonly Monitor[], error: string | typeof NOT_FOUND, level = 'error') => {
  for (const monitor of monitors) {
    monitor({ payload: { args: [error, '/page'], level, message: 'SSR Error - %s' }, type: 'log' });
  }
};

/** A response body that is still rendering: the log, like React's late errors, comes after the shell. */
const streamed = (chunks: readonly string[], afterShell: () => void) => {
  const pending = [...chunks];
  let shellSent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (shellSent) {
        afterShell();
      }
      const chunk = pending.shift();
      if (chunk === undefined) {
        controller.close();
        return;
      }
      shellSent = true;
      controller.enqueue(new TextEncoder().encode(chunk));
    },
  });
};

/** Runs the guard as middleware of a real Hono application, in front of the given page. */
const serve = (page: (monitors: Monitor[]) => Response) =>
  Effect.gen(function* serveOnce() {
    const run = yield* FiberSet.makeRuntimePromise();
    const app = new Hono<Env>();
    app.use('*', async (context, next) => {
      context.set('monitors', []);
      await run(guardRenderFailure(context, next));
    });
    app.get('/', (context) => page(context.get('monitors')));
    return yield* Effect.promise(async () => await app.request('/'));
  });

const text = (response: Response) => Effect.promise(() => response.text());

const document = (body: BodyInit, status = 200) =>
  new Response(body, {
    headers: {
      'cache-control': 'public, max-age=600',
      'content-type': HTML,
      etag: '"page"',
      'set-cookie': 'session=1',
    },
    status,
  });

const expectRefused = (response: Response, status: number) =>
  Effect.gen(function* refused() {
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    const body = yield* text(response);
    expect(body).not.toContain('shell');
    expect(body).not.toContain('internal');
  });

it.effect('answers 500 when the render fails after the shell, without any header of the failed page', () =>
  Effect.gen(function* lateFailure() {
    const response = yield* serve((monitors) =>
      document(streamed(['<p>shell</p>', '<p>rest</p>'], () => errorLog(monitors, 'Error: internal'))),
    );
    yield* expectRefused(response, 500);
  }),
);

it.effect('releases a rendered page unchanged, in full, when only a warning was logged', () =>
  Effect.gen(function* warnedRender() {
    // The two bytes of "č" arrive in different chunks.
    const bytes = new TextEncoder().encode('<p>č</p>');
    const response = yield* serve((monitors) => {
      errorLog(monitors, 'slow', 'warn');
      return document(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.slice(0, 4));
            controller.enqueue(bytes.slice(4));
            controller.close();
          },
        }),
      );
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=600');
    expect(response.headers.getSetCookie()).toEqual(['session=1']);
    expect(yield* text(response)).toBe('<p>č</p>');
  }),
);

it.effect('replaces the 500 a failed page loader answers, whose page hydrates the error message', () =>
  Effect.gen(function* failedLoader() {
    const response = yield* serve((monitors) => {
      errorLog(monitors, 'Error: internal');
      return document(`<p>shell</p>${HYDRATED_ERROR}`, 500);
    });
    yield* expectRefused(response, 500);
  }),
);

it.effect('makes a failed data request uncacheable', () =>
  Effect.gen(function* failedData() {
    const response = yield* serve(() =>
      Response.json({ message: 'Unexpected Server Error' }, { headers: { 'cache-control': 'public' }, status: 500 }),
    );
    yield* expectRefused(response, 500);
  }),
);

it.effect('refuses a successful page that hydrates an error nothing logged, such as an unawaited rejection', () =>
  Effect.gen(function* unawaitedRejection() {
    const response = yield* serve(() => document(`<p>shell</p>${HYDRATED_ERROR}`));
    yield* expectRefused(response, 500);
  }),
);

it.effect('keeps a page that merely mentions an error in its text or scripts', () =>
  Effect.gen(function* mentionedError() {
    const body = String.raw`<p>new Error(&quot;x&quot;)</p><script>var i=Error();var s="new Error(\"x\")"</script>`;
    const response = yield* serve(() => document(body));
    expect(response.status).toBe(200);
    expect(yield* text(response)).toBe(body);
  }),
);

it.effect('keeps the status of a failed page that refused with another one, but not its content', () =>
  Effect.gen(function* failedUnavailable() {
    const response = yield* serve((monitors) => {
      errorLog(monitors, 'Error: internal');
      return document('<p>shell</p>', 503);
    });
    yield* expectRefused(response, 503);
  }),
);

it.effect('keeps a not-found page, which the framework also logs as an error', () =>
  Effect.gen(function* notFoundPage() {
    const response = yield* serve((monitors) => {
      errorLog(monitors, NOT_FOUND);
      return document('<p>missing</p>', 404);
    });
    expect(response.status).toBe(404);
    expect(yield* text(response)).toBe('<p>missing</p>');
  }),
);

it.effect('refuses a not-found thrown too late to answer 404', () =>
  Effect.gen(function* lateNotFound() {
    const response = yield* serve((monitors) =>
      document(streamed(['<p>shell</p>', ''], () => errorLog(monitors, NOT_FOUND))),
    );
    yield* expectRefused(response, 500);
  }),
);

it.effect('keeps a page that answers its own status without failing', () =>
  Effect.gen(function* deliberateStatus() {
    for (const status of [404, 410, 503]) {
      const response = yield* serve(() => document('<p>gone</p>', status));
      expect(response.status).toBe(status);
      expect(yield* text(response)).toBe('<p>gone</p>');
    }
  }),
);

it.effect('keeps a redirect', () =>
  Effect.gen(function* redirected() {
    const response = yield* serve(() => new Response(null, { headers: { location: '/next' }, status: 308 }));
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('/next');
  }),
);

it.effect('answers 500 when the rendered stream breaks', () =>
  Effect.gen(function* brokenStream() {
    const response = yield* serve(() =>
      document(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('internal'));
          },
        }),
      ),
    );
    yield* expectRefused(response, 500);
  }),
);

it.effect('gives up on a render that never finishes and cancels it', () =>
  Effect.gen(function* endlessRender() {
    const reading = Promise.withResolvers<boolean>();
    let cancelled = false;
    const request = yield* Effect.forkChild(
      serve(() =>
        document(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
            pull() {
              reading.resolve(true);
            },
            start(controller) {
              controller.enqueue(new TextEncoder().encode('<p>shell</p>'));
            },
          }),
        ),
      ),
    );
    yield* Effect.promise(() => reading.promise);
    yield* TestClock.adjust('30 seconds');
    yield* expectRefused(yield* Fiber.join(request), 500);
    expect(cancelled).toBe(true);
  }),
);
