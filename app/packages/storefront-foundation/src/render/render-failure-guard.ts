import '../d24/server-only.ts';
import { Effect, Option, Schema, Stream } from 'effect';

import { OversizedRender } from './oversized-render.ts';
import { UnreadableRender } from './unreadable-render.ts';

/** Bounds how long a request may wait for its response, a page's whole render included. */
const RENDER_TIMEOUT = '30 seconds';

/** The most bytes of one rendered page the guard holds; a page that is larger is a defect of the render, not a page. */
export const MAXIMUM_PAGE_BYTES = 4 * 1024 * 1024;

interface MonitorEvent {
  readonly payload: object;
  readonly type: string;
}

/** The server's per-request context, as far as the guard uses it. The Hono context of the framework fits it. */
export interface RenderContext {
  readonly get: (key: 'monitors') => { push: (monitor: (event: MonitorEvent) => void) => void } | undefined;
  /** The visitor's own request: when it is aborted the render is given up, not held until the time limit. */
  readonly req?: { readonly raw: { readonly signal: AbortSignal } };
  get res(): Response;
  set res(next: Response | null);
}

export interface RenderGuardOptions {
  /** The most bytes of a page that are held. */
  readonly maximumBytes?: number;
}

const isErrorLog = Schema.is(
  Schema.Struct({
    payload: Schema.Struct({
      args: Schema.Unknown.pipe(Schema.Array, Schema.optionalKey),
      level: Schema.Literal('error'),
    }),
    type: Schema.Literal('log'),
  }),
);

/** The framework also logs a thrown not-found as an error; its page is a deliberate answer. */
const isNotFound = Schema.is(Schema.Struct({ isNotFound: Schema.Literal(true) }));

const INLINE_SCRIPT = /<script\b(?<attributes>[^>]*)>(?<body>[\s\S]*?)<\/script>/giu;

/** A script that carries data and no code: its text is a value, and a hydrated error is never written in one. */
const DATA_SCRIPT_TYPE = /\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|importmap|speculationrules)/iu;

/**
 * TanStack Router writes every Error it hydrates into an inline script of the page this way, message included, even one
 * nothing logged, such as the rejection of a loader promise no component awaits. Only the scripts are looked at: a
 * code sample in the text of a Content page is text, however it is spelled, and is never a reason to refuse the page.
 * Quotes in hydrated strings are escaped, so a string cannot match either.
 */
const HYDRATED_ERROR = /new Error\("/u;

const hydratesError = (page: string): boolean =>
  [...page.matchAll(INLINE_SCRIPT)].some(
    ({ groups }) => !DATA_SCRIPT_TYPE.test(groups?.['attributes'] ?? '') && HYDRATED_ERROR.test(groups?.['body'] ?? ''),
  );

const isRedirect = (status: number): boolean => status >= 300 && status < 400;

/**
 * A fresh response: nothing of the refused one, its headers included, may survive. A refused redirect keeps where it
 * pointed, because that answer is the one the visitor has to follow, and the page it had is the only thing refused.
 */
const refuse = (context: RenderContext, status: number, location: string | null) =>
  Effect.sync(() => {
    // Assigning over an existing response, Hono copies its headers onto the new one.
    context.res = null;
    const headers = new Headers({ 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' });
    if (isRedirect(status) && location !== null) {
      headers.set('location', location);
    }
    context.res = new Response(status === 500 ? 'Internal Server Error' : 'Request Failed', { headers, status });
  });

const textOf = (chunks: readonly Uint8Array[]): string => {
  const decoder = new TextDecoder();
  return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('') + decoder.decode();
};

/** The page as it was read: the response is put back, whole, and its text is what is looked at. */
const release = (context: RenderContext, response: Response, chunks: readonly Uint8Array[]): string => {
  const page = textOf(chunks);
  context.res = new Response(page, response);
  return page;
};

interface HeldChunk {
  readonly chunk: Uint8Array;
  readonly over: boolean;
}

/** A page that was read: too large is a failure, anything else is released whole. */
const settle = (context: RenderContext, response: Response, held: readonly HeldChunk[], maximumBytes: number) =>
  held.some(({ over }) => over)
    ? Effect.fail(new OversizedRender({ maximumBytes }))
    : Effect.sync(() =>
        release(
          context,
          response,
          held.map(({ chunk }) => chunk),
        ),
      );

/**
 * Reads a rendered page to its end, so a failure after the first byte is still known before anything is sent. The
 * stream is cancelled however the read ends (a failure, the time limit, the visitor leaving, a page that is too large),
 * and cancelling it cancels the render. Other responses are left as they are.
 */
const holdPage = (context: RenderContext, maximumBytes: number) =>
  Effect.suspend(() => {
    const response = context.res;
    const { body } = response;
    if (body === null || response.headers.get('content-type')?.startsWith('text/html') !== true) {
      return Effect.succeed('');
    }
    return Stream.fromReadableStream({
      evaluate: () => body,
      onError: (cause) => new UnreadableRender({ cause }),
    }).pipe(
      Stream.mapAccum(
        () => 0,
        (size, chunk: Uint8Array) => [
          size + chunk.byteLength,
          [{ chunk, over: size + chunk.byteLength > maximumBytes }],
        ],
      ),
      Stream.takeUntil(({ over }) => over),
      Stream.runCollect,
      Effect.flatMap((held) => settle(context, response, held, maximumBytes)),
    );
  });

/** Completes when the visitor's request is aborted, and never when it has no signal. */
const aborted = (context: RenderContext): Effect.Effect<void> => {
  const signal = context.req?.raw.signal;
  if (signal === undefined) {
    return Effect.never;
  }
  return Effect.callback((resume) => {
    const done = () => resume(Effect.void);
    if (signal.aborted) {
      done();
      return Effect.void;
    }
    signal.addEventListener('abort', done, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', done));
  });
};

/**
 * A page that fails while rendering on the server would answer 200 with an empty or partial client-rendered shell, and
 * a failed loader answers 500 with the error message in the page. The renderer only reports a failure as an error log,
 * and for a browser it may do so after the first byte, so the whole page is rendered before its status is trusted. A
 * failed response is replaced by an uncacheable one: 500 for a successful or failed status, otherwise the status it chose,
 * with the `Location` of a redirect.
 *
 * What it does not see: error text application code renders or returns as data itself, and a rejection that is not an
 * `Error` and that no component awaits (ADR-0040). The pages of this storefront return plain data from their loaders and
 * never a promise, so none is serialized.
 */
export const guardRenderFailure = Effect.fn('storefront.guardRenderFailure')(function* guardRenderFailureEffect(
  context: RenderContext,
  next: () => Promise<void>,
  { maximumBytes = MAXIMUM_PAGE_BYTES }: RenderGuardOptions = {},
) {
  let logged = false;
  let failed = false;
  context.get('monitors')?.push((event) => {
    if (isErrorLog(event)) {
      logged = true;
      failed ||= !isNotFound(event.payload.args?.[0]);
    }
  });
  const rendering = Effect.promise(next).pipe(
    Effect.andThen(holdPage(context, maximumBytes)),
    Effect.timeout(RENDER_TIMEOUT),
    Effect.map(Option.some),
  );
  const abandoned = aborted(context).pipe(Effect.as(Option.none<string>()));
  yield* Effect.raceFirst(rendering, abandoned).pipe(
    Effect.matchEffect({
      onFailure: (error) =>
        Effect.logError('The server render did not complete', error).pipe(Effect.andThen(refuse(context, 500, null))),
      onSuccess: (held) => {
        if (Option.isNone(held)) {
          // The visitor left: nothing is read any more and no failure is logged for it.
          return refuse(context, 500, null);
        }
        const { ok, status } = context.res;
        if (status === 500 || hydratesError(held.value) || failed || (logged && ok)) {
          return refuse(context, ok ? 500 : status, context.res.headers.get('location'));
        }
        return Effect.void;
      },
    }),
  );
});
