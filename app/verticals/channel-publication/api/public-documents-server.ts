import { DatabaseConfig, OwnerDatabasePool, configureDatabasePool } from '@app/core-runtime';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Duration, Effect, Layer, Match, Redacted } from 'effect';
import { HttpEffect, HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApiSchema } from 'effect/http-api';

import {
  PublicDocumentMethodNotAllowedProblemSchema,
  PublicDocumentNotFoundProblemSchema,
  PublicDocumentUnavailableProblemSchema,
} from '../shared/public-documents-api.ts';
import { channelPublicationApi } from '../shared/api.ts';
import { answerFor, PROBLEM_TEXT } from '../src/serving/answer.ts';
import type { PublicAnswer } from '../src/serving/answer.ts';
import { ORIGIN_MARK_HEADER } from '../src/serving/origin-mark.ts';
import { PublicDocuments } from '../src/serving/public-documents.service.ts';
import { PublicServingConfig } from '../src/serving/public-serving-config.ts';

const PUBLIC_PATH_PREFIX = '/channel-publication/public/';
const PROBLEM_TYPE = 'about:blank';
const noStoreHeaders = { 'cache-control': 'no-store' } as const;

const notFound = (originMark: string | undefined) =>
  Effect.fail(
    HttpApiSchema.withHeaders({
      body: PublicDocumentNotFoundProblemSchema.make({
        detail: PROBLEM_TEXT.NotFound.detail,
        status: 404,
        title: PROBLEM_TEXT.NotFound.title,
        type: PROBLEM_TYPE,
      }),
      headers: originMark === undefined ? noStoreHeaders : { ...noStoreHeaders, [ORIGIN_MARK_HEADER]: originMark },
    }),
  );
const unavailable = Effect.fail(
  HttpApiSchema.withHeaders({
    body: PublicDocumentUnavailableProblemSchema.make({
      detail: PROBLEM_TEXT.TemporarilyNotIssued.detail,
      retryable: true,
      status: 503,
      title: PROBLEM_TEXT.TemporarilyNotIssued.title,
      type: PROBLEM_TYPE,
    }),
    headers: noStoreHeaders,
  }),
);
const methodNotAllowed = Effect.fail(
  HttpApiSchema.withHeaders({
    body: PublicDocumentMethodNotAllowedProblemSchema.make({
      detail: PROBLEM_TEXT.MethodNotAllowed.detail,
      status: 405,
      title: PROBLEM_TEXT.MethodNotAllowed.title,
      type: PROBLEM_TYPE,
    }),
    headers: { allow: 'GET' as const, ...noStoreHeaders },
  }),
);

/** A `304` repeats the validators of the answer it stands for and carries no body. */
const notModified = (headers: { readonly 'cache-control': 'no-cache'; readonly etag: string }) =>
  Effect.void.pipe(Effect.map((body) => HttpApiSchema.withHeaders({ body, headers })));

const methodNotRefused = Effect.die('A method other than GET was not refused');
const getNotAnswered = Effect.die('A GET was answered as a refused method');

/** The answer of the matrix to a GET, carried by the endpoint as the one HTTP answer of its class. */
const respond = (answer: PublicAnswer) =>
  Match.value(answer).pipe(
    Match.tag('Body', ({ body, headers }) => Effect.succeed(HttpApiSchema.withHeaders({ body, headers }))),
    Match.tag('Empty', ({ headers }) => notModified(headers)),
    Match.tag('Problem', ({ headers, kind }) =>
      Match.value(kind).pipe(
        Match.when('NotFound', () => notFound(headers[ORIGIN_MARK_HEADER])),
        Match.when('MethodNotAllowed', () => getNotAnswered),
        Match.when('TemporarilyNotIssued', () => unavailable),
        Match.exhaustive,
      ),
    ),
    Match.exhaustive,
  );

const serveRequest = Effect.fnUntraced(function* serveRequest(request: {
  readonly ifNoneMatch: string | undefined;
  readonly partName?: string;
  readonly publicKey: string;
}) {
  const documents = yield* PublicDocuments;
  const outcome = yield* documents.open({
    artifactName: request.partName,
    ifNoneMatch: request.ifNoneMatch,
    method: 'GET',
    publicKey: request.publicKey,
  });
  return yield* respond(answerFor(outcome));
});

/** The one answer to a method that is not GET. The service decides it; the endpoint only carries it. */
const refuseMethod = Effect.fnUntraced(function* refuseMethod(method: string, publicKey: string) {
  const documents = yield* PublicDocuments;
  return yield* Match.value(answerFor(yield* documents.open({ method, publicKey }))).pipe(
    Match.tag('Problem', ({ kind }) =>
      Match.value(kind).pipe(
        Match.when('MethodNotAllowed', () => methodNotAllowed),
        Match.orElse(() => methodNotRefused),
      ),
    ),
    Match.orElse(() => methodNotRefused),
  );
});

export const publicDocumentsApiLive = HttpApiBuilder.group(channelPublicationApi, 'publicDocument', (handlers) =>
  handlers
    .handle('document', ({ headers, params }) =>
      serveRequest({ ifNoneMatch: headers['if-none-match'], publicKey: params.publicKey }),
    )
    .handle('part', ({ headers, params }) =>
      serveRequest({
        ifNoneMatch: headers['if-none-match'],
        partName: params.partName,
        publicKey: params.publicKey,
      }),
    )
    .handle('headDocument', ({ params }) => refuseMethod('HEAD', params.publicKey))
    .handle('postDocument', ({ params }) => refuseMethod('POST', params.publicKey))
    .handle('putDocument', ({ params }) => refuseMethod('PUT', params.publicKey))
    .handle('patchDocument', ({ params }) => refuseMethod('PATCH', params.publicKey))
    .handle('deleteDocument', ({ params }) => refuseMethod('DELETE', params.publicKey))
    .handle('optionsDocument', ({ params }) => refuseMethod('OPTIONS', params.publicKey))
    .handle('headPart', ({ params }) => refuseMethod('HEAD', params.publicKey))
    .handle('postPart', ({ params }) => refuseMethod('POST', params.publicKey))
    .handle('putPart', ({ params }) => refuseMethod('PUT', params.publicKey))
    .handle('patchPart', ({ params }) => refuseMethod('PATCH', params.publicKey))
    .handle('deletePart', ({ params }) => refuseMethod('DELETE', params.publicKey))
    .handle('optionsPart', ({ params }) => refuseMethod('OPTIONS', params.publicKey)),
);

/*
 * A stream holds one pooled connection for its transfer and every further chunk asks the gate on another. Of the pool,
 * which the owners of the process may share, a third may stream and as many may look a document up (the service bounds
 * both), so a third is left for what they ask meanwhile and for everybody else. One publication takes at most half of
 * the streams. A transfer longer than the deadline, or whose reader takes longer than the chunk deadline for one further
 * chunk (256 KiB, so about 26 KiB/s), is aborted and never ended short. These are bounds of one process: a bound by
 * caller address, a bound on open connections and a cache are the edge's to give.
 */
const RESPONSE_DEADLINE = Duration.seconds(60);
const CHUNK_DEADLINE = Duration.seconds(10);

/** The numbers of this process's public responses. The restore hold is provided apart (`restoreHoldLive`). */
export const publicServingConfigLive = Layer.effect(
  PublicServingConfig,
  Effect.gen(function* publicServingConfig() {
    const { connectionString } = yield* DatabaseConfig;
    const { maxConnections: databasePoolSize = 1 } = yield* configureDatabasePool(
      Redacted.make(connectionString),
      yield* OwnerDatabasePool,
    );
    const maxConcurrentResponses = Math.max(1, Math.floor(databasePoolSize / 3));
    return {
      chunkDeadline: CHUNK_DEADLINE,
      databasePoolSize,
      maxConcurrentResponses,
      maxStreamsPerPublication: Math.ceil(maxConcurrentResponses / 2),
      responseDeadline: RESPONSE_DEADLINE,
    };
  }),
);

/** Asked of the path alone: a query that quotes the prefix must not switch off the log or the trace of another route. */
export const underPublicPrefix = (request: { readonly url: string }) =>
  request.url.split('?', 1).join('').includes(PUBLIC_PATH_PREFIX);

/*
 * Nothing under the public prefix may be stored by a cache but a document and its revalidation. What the router itself
 * refuses (an unknown path, a key longer than it reads, a method no route declares) carries no cache statement of its
 * own, so it is given one here. The key is the capability to read the publication and stands in the path, so a request
 * under the prefix is neither written to the request log nor traced: an edge in front must not record it either.
 */
export const publicDocumentsAnswersLive = HttpRouter.middleware(
  (effect) =>
    HttpServerRequest.HttpServerRequest.pipe(
      Effect.flatMap((received) => {
        const answered = HttpEffect.appendPreResponseHandler((request, response) =>
          Effect.succeed(
            underPublicPrefix(request) && (response.status === 404 || response.status === 405)
              ? HttpServerResponse.setHeader(response, 'cache-control', 'no-store')
              : response,
          ),
        ).pipe(Effect.andThen(effect));
        return underPublicPrefix(received) ? HttpMiddleware.withLoggerDisabled(answered) : answered;
      }),
    ),
  { global: true },
);
export const publicDocumentsUntracedLive = Layer.succeed(HttpMiddleware.TracerDisabledWhen, underPublicPrefix);
