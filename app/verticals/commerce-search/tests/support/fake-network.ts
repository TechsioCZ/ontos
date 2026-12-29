import { Effect, Predicate } from 'effect';
import type { Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

export interface SeenRequest {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly method: string;
  readonly url: URL;
}

export const json = (status: number, body: Schema.Json, headers: Readonly<Record<string, string>> = {}) =>
  Response.json(body, {
    headers: {
      'cache-control': 'no-store',
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...headers,
    },
    status,
  });

// Governed clients build their own HttpClient and use the request-scoped Fetch transport.
export const registryNetwork = (
  rules: readonly (readonly [
    (request: SeenRequest) => boolean,
    Response | ((request: SeenRequest, attempt: number) => Response),
  ])[],
) => {
  const seen: SeenRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const next = {
      body: await request.text(),
      headers: Object.fromEntries(request.headers),
      method: request.method,
      url: new URL(request.url),
    };
    seen.push(next);
    const rule = rules.find(([matches]) => matches(next))?.[1];
    if (rule === undefined) {
      return new Response('no rule', { status: 599 });
    }
    return Predicate.isFunction(rule) ? rule(next, seen.length) : rule.clone();
  };
  return { seen, transport: Effect.provideService(FetchHttpClient.Fetch, fetch) };
};
