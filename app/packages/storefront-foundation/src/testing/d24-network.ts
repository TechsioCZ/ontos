import { makeStorefrontProblem, StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts/problems';
import { Effect, Layer, Match, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { HttpBody, HttpClientRequest } from 'effect/http';

export interface SeenRequest {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly method: string;
  readonly url: URL;
}

export type FakeAnswer = Response | ((seen: SeenRequest, attempt: number) => Response);

type FakeRule = readonly [(seen: SeenRequest) => boolean, FakeAnswer];

const textOf = (body: HttpBody.HttpBody): string =>
  Match.value(body).pipe(
    Match.tag('Uint8Array', ({ body: bytes }) => new TextDecoder().decode(bytes)),
    Match.orElse(() => ''),
  );

const urlOf = (request: HttpClientRequest.HttpClientRequest): URL => {
  const url = new URL(request.url);
  for (const [name, value] of request.urlParams.params) {
    url.searchParams.append(name, Redacted.isRedacted(value) ? Redacted.value(value) : value);
  }
  return url;
};

const seenOf = (request: HttpClientRequest.HttpClientRequest): SeenRequest => ({
  body: textOf(request.body),
  headers: Object.fromEntries(Object.entries(request.headers)),
  method: request.method,
  url: urlOf(request),
});

const answerOf = (rule: FakeAnswer | undefined, fallback: Response, seen: SeenRequest, attempt: number): Response => {
  if (rule === undefined) {
    return fallback.clone();
  }
  return Predicate.isFunction(rule) ? rule(seen, attempt) : rule.clone();
};

/**
 * A scripted network: it answers each request from the first rule whose predicate takes it, and records what was sent.
 * It stands in for the wire only; every header and URL the code under test builds is the real one.
 */
export const fakeNetwork = (
  rules: readonly FakeRule[],
  fallback: Response = new Response('no rule', { status: 599 }),
) => {
  const seen: SeenRequest[] = [];
  const attempts = new Map<number, number>();
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const next = seenOf(request);
      seen.push(next);
      const index = rules.findIndex(([matches]) => matches(next));
      const count = (attempts.get(index) ?? 0) + 1;
      attempts.set(index, count);
      return HttpClientResponse.fromWeb(request, answerOf(rules[index]?.[1], fallback, next, count));
    }),
  );
  return { layer: Layer.succeed(HttpClient.HttpClient, client), seen };
};

export const json = (status: number, body: Schema.Json, headers: Readonly<Record<string, string>> = {}) =>
  Response.json(body, {
    headers: {
      'cache-control': 'no-store',
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...headers,
    },
    status,
  });

const encodeProblem = Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontProblemSchema));

/** The Storefront API's declared refusal of a public code, as the API words it: the answer a scripted API gives. */
export const problemAnswer = (cause: StorefrontProblemCause) =>
  makeStorefrontProblem(cause, 'owner-correlation-1').pipe(
    Effect.flatMap((problem) =>
      encodeProblem(problem).pipe(
        Effect.map(
          (text) =>
            new Response(text, {
              headers: { 'cache-control': 'no-store', 'content-type': 'application/problem+json' },
              status: problem.status,
            }),
        ),
      ),
    ),
    Effect.orDie,
  );
