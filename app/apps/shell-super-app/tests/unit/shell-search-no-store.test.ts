/* @rstest-environment node */

// Server HTTP checks need one native fetch realm; mixed DOM Response/native Headers silently drops headers.
import { HttpApi, HttpApiBuilder, HttpApiGroup } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { makeShellSearchNoStoreLayer } from '../../api/index.ts';
import {
  ShellAuthenticationApi,
  ShellCapabilityUnavailableProblemSchema,
  ShellInvalidRequestProblemSchema,
  ShellTargetForbiddenProblemSchema,
} from '../../shared/browser-api.ts';
import type { OntosSearchResponse } from '../../shared/browser-api.ts';

/** The Shell search endpoint is reused verbatim; only the response cache policy is under test. */
const searchHttpApi = HttpApi.make('searchNoStoreTest').add(
  HttpApiGroup.make('resources').add(ShellAuthenticationApi.groups.resources.endpoints.search),
);

type SearchProblem =
  | typeof ShellCapabilityUnavailableProblemSchema.Type
  | typeof ShellInvalidRequestProblemSchema.Type
  | typeof ShellTargetForbiddenProblemSchema.Type;

const problem = <S extends Schema.Decoder<SearchProblem>>(
  schema: S,
  tag: string,
  status: number,
  retryable: Readonly<Record<string, boolean>> = {},
): SearchProblem =>
  Schema.decodeUnknownSync(schema)({
    ...retryable,
    _tag: tag,
    detail: 'Search refused in the no-store fixture.',
    status,
    title: tag,
    type: `https://ontos.dev/problems/${status}`,
  });

const searchHttpResponse = Effect.fn('test.searchNoStoreResponse')(function* searchHttpResponse(
  answer: () => Effect.Effect<OntosSearchResponse, SearchProblem>,
  compositionRevision = 'a'.repeat(64),
) {
  // Production composes the group handlers through Layer.provide, never by merging the global
  // middleware into the handler Layer (which widens the handler Layer's output with request markers).
  const handlers = HttpApiBuilder.group(searchHttpApi, 'resources', (builder) =>
    builder.handle('search', () => answer()),
  ).pipe(Layer.provide(makeShellSearchNoStoreLayer()));
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(searchHttpApi).pipe(Layer.provide(handlers), Layer.provide(HttpServer.layerServices)),
        { disableLogger: true },
      ),
    ),
    (handler) => Effect.promise(() => handler.dispose()),
  );
  return yield* Effect.promise(() =>
    server.handler(
      new Request('https://shell.test/shell/search', {
        body: JSON.stringify({ compositionRevision, query: 'Eva' }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
    ),
  );
});

it.effect('marks the encoded successful search response no-store', () =>
  Effect.gen(function* successfulSearchIsNotCacheable() {
    const response = yield* searchHttpResponse(() =>
      Effect.succeed({ partial: false, reports: [], results: [], total: 0 }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }).pipe(Effect.scoped),
);

for (const failure of [
  problem(ShellInvalidRequestProblemSchema, 'ShellInvalidRequestProblem', 400),
  problem(ShellTargetForbiddenProblemSchema, 'ShellTargetForbiddenProblem', 403),
  problem(ShellCapabilityUnavailableProblemSchema, 'ShellCapabilityUnavailableProblem', 503, { retryable: true }),
]) {
  it.effect(`marks the encoded search ${failure.status} problem no-store`, () =>
    Effect.gen(function* failedSearchIsNotCacheable() {
      const response = yield* searchHttpResponse(() => Effect.fail(failure));
      expect(response.status).toBe(failure.status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-type')).toContain('application/problem+json');
    }).pipe(Effect.scoped),
  );
}

it.effect('marks a pre-handler payload validation problem no-store without invoking the search', () =>
  Effect.gen(function* malformedSearchIsNotCacheable() {
    const response = yield* searchHttpResponse(
      () => Effect.die('Invalid payload reached search'),
      'not-a-64-hex-revision',
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }).pipe(Effect.scoped),
);

it.effect('leaves unrelated response cache policy unchanged', () =>
  Effect.gen(function* unrelatedResponseCacheControl() {
    const routes = HttpRouter.add(
      'POST',
      '/unrelated',
      HttpServerResponse.setHeader(HttpServerResponse.text('control'), 'cache-control', 'private, max-age=7'),
    ).pipe(Layer.provide(makeShellSearchNoStoreLayer()));
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      (handler) => Effect.promise(() => handler.dispose()),
    );
    const response = yield* Effect.promise(() =>
      server.handler(new Request('https://shell.test/unrelated', { method: 'POST' })),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, max-age=7');
  }).pipe(Effect.scoped),
);
