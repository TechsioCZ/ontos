import type { Schema } from 'effect';
import { Effect, Layer, ManagedRuntime, Match } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { HttpBody } from 'effect/http';
import { createElement } from 'react';
import type { ReactElement } from 'react';

import { SessionRuntimeContext } from '../../src/session/session-runtime.ts';

/*
 * The seam of the session screens in a test: the runtime they run their requests in is a runtime over a scripted
 * backend, which answers the anti-forgery token itself and the session routes from the answers a test queued, in order
 * (the last repeats). What a test proves is what the page sends and does with the answers. (The foundation's scripted
 * network is server-only and cannot be loaded where a window exists, so this is the browser-side twin of it.)
 */
export const TOKEN = 'token-for-the-page';

export interface SeenCall {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly method: string;
  readonly path: string;
}

const textOf = (body: HttpBody.HttpBody): string =>
  Match.value(body).pipe(
    Match.tag('Uint8Array', ({ body: bytes }) => new TextDecoder().decode(bytes)),
    Match.orElse(() => ''),
  );

type ScriptedAnswer = Response | Effect.Effect<Response>;

export const sessionWorld = () => {
  const queue: ScriptedAnswer[] = [];
  const seen: SeenCall[] = [];
  const client = HttpClient.make((request) =>
    Effect.gen(function* respond() {
      const { pathname } = new URL(request.url);
      seen.push({
        body: textOf(request.body),
        headers: Object.fromEntries(Object.entries(request.headers)),
        method: request.method,
        path: pathname,
      });
      if (pathname === '/_bff/token') {
        return HttpClientResponse.fromWeb(request, Response.json({ token: TOKEN }));
      }
      const [answer, ...rest] = queue;
      if (rest.length > 0) {
        queue.splice(0, 1);
      }
      const response = Effect.isEffect(answer) ? yield* answer : answer;
      return HttpClientResponse.fromWeb(request, response?.clone() ?? new Response(null, { status: 599 }));
    }),
  );
  const runtime = ManagedRuntime.make(Layer.succeed(HttpClient.HttpClient, client));
  return {
    /** Queues what the session route answers next. */
    answer: (...answers: readonly ScriptedAnswer[]) => {
      queue.push(...answers);
    },
    /** The scripted backend as an HTTP client layer, for a runtime of atoms. */
    layer: Layer.succeed(HttpClient.HttpClient, client),
    /** What went out, as `METHOD /path`. */
    calls: (): readonly string[] => seen.map(({ method, path }) => `${method} ${path}`),
    inside: (element: ReactElement) => createElement(SessionRuntimeContext.Provider, { value: runtime }, element),
    seen: (): readonly SeenCall[] => seen,
  };
};

export const sessionAnswer = (status: number, body: Schema.Json): Response => Response.json(body, { status });
