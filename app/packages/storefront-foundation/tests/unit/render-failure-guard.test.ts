import { guardRenderFailure } from '@app/storefront-foundation/render';
import type { RenderContext } from '@app/storefront-foundation/render';
import { Effect, Fiber } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

interface MonitorEvent {
  readonly payload: object;
  readonly type: string;
}
type Monitor = (event: MonitorEvent) => void;

const HTML = 'text/html; charset=UTF-8';

/** A request context whose response is the one `next` made, as the framework's context behaves. */
const contextOf = (signal?: AbortSignal) => {
  const monitors: Monitor[] = [];
  let response = new Response(null, { status: 404 });
  const context: RenderContext = {
    get: () => ({
      push: (monitor) => {
        monitors.push(monitor);
      },
    }),
    req: { raw: { signal: signal ?? new AbortController().signal } },
    get res() {
      return response;
    },
    set res(next) {
      response = next ?? new Response(null, { status: 404 });
    },
  };
  return { context, monitors };
};

const page = (body: BodyInit, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { 'cache-control': 'public', 'content-type': HTML, ...headers }, status });

const run = (
  render: (monitors: readonly Monitor[]) => Response,
  options?: { readonly maximumBytes?: number; readonly signal?: AbortSignal },
) =>
  Effect.gen(function* runGuard() {
    const { context, monitors } = contextOf(options?.signal);
    yield* guardRenderFailure(
      context,
      async () => {
        context.res = render(monitors);
      },
      options?.maximumBytes === undefined ? undefined : { maximumBytes: options.maximumBytes },
    );
    return context.res;
  });

const text = (response: Response) => Effect.promise(() => response.text());

// P01 carried item: the hydration test reads scripts, not the page
it.effect('keeps a Content page whose text is a code sample that spells a hydrated error', () =>
  Effect.gen(function* codeSample() {
    const body = String.raw`<main><pre><code>throw new Error("boom")</code></pre><p>new Error("x")</p></main>`;
    const response = yield* run(() => page(body));
    expect(response.status).toBe(200);
    expect(yield* text(response)).toBe(body);
  }),
);

it.effect('keeps a page whose JSON-LD or data script holds the same words', () =>
  Effect.gen(function* dataScript() {
    const body = String.raw`<script type="application/ld+json">{"text":"new Error(\"x\")"}</script><script type="application/json">new Error("x")</script><p>ok</p>`;
    const response = yield* run(() => page(body));
    expect(response.status).toBe(200);
  }),
);

it.effect('still refuses a page whose inline script hydrates an error', () =>
  Effect.gen(function* hydrated() {
    const body = String.raw`<p>shell</p><script nonce="n" data-tsr-stream-part="">$R[8]=new Error("internal \"detail\"")</script>`;
    const response = yield* run(() => page(body));
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(yield* text(response)).not.toContain('shell');
  }),
);

// P01 carried item: a failed 3xx keeps where it pointed
it.effect('keeps the Location of a redirect whose render logged an error, and nothing else of it', () =>
  Effect.gen(function* failedRedirect() {
    const response = yield* run((monitors) => {
      for (const monitor of monitors) {
        monitor({ payload: { args: ['Error: internal'], level: 'error' }, type: 'log' });
      }
      return page('<p>moved</p>', 308, { location: 'https://shop.example.test/cs/x', 'set-cookie': 'a=1' });
    });
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('https://shop.example.test/cs/x');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(yield* text(response)).not.toContain('moved');
  }),
);

it.effect('does not give a Location to a failed page that was not a redirect', () =>
  Effect.gen(function* failedPage() {
    const response = yield* run(() => page('<p>x</p>', 500, { location: 'https://evil.example/' }));
    expect(response.status).toBe(500);
    expect(response.headers.get('location')).toBeNull();
  }),
);

// P01 carried item: a body cap
it.effect('refuses a page larger than the cap and cancels its render', () =>
  Effect.gen(function* oversized() {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const response = yield* run(() => page(body), { maximumBytes: 4096 });
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(cancelled).toBe(true);
  }),
);

it.effect('releases a page that is exactly as large as the cap', () =>
  Effect.gen(function* exact() {
    const response = yield* run(() => page('a'.repeat(100)), { maximumBytes: 100 });
    expect(response.status).toBe(200);
    expect(yield* text(response)).toBe('a'.repeat(100));
  }),
);

// P01 carried item: an abort stops the hold
it.effect('stops holding a render the visitor abandoned, and cancels it, without waiting for the time limit', () =>
  Effect.gen(function* abandoned() {
    const abort = new AbortController();
    const reading = Promise.withResolvers<boolean>();
    let cancelled = false;
    const request = yield* Effect.forkChild(
      run(
        () =>
          page(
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
        { signal: abort.signal },
      ),
    );
    yield* Effect.promise(() => reading.promise);
    abort.abort();
    // No clock is adjusted: the guard finished because of the abort and not because of its thirty seconds.
    const response = yield* Fiber.join(request);
    expect(response.status).toBe(500);
    expect(cancelled).toBe(true);
  }),
);

it.effect('still gives up on a render that never finishes after thirty seconds', () =>
  Effect.gen(function* endless() {
    const request = yield* Effect.forkChild(
      run(() => page(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(1)) }))),
    );
    yield* TestClock.adjust('30 seconds');
    expect((yield* Fiber.join(request)).status).toBe(500);
  }),
);
