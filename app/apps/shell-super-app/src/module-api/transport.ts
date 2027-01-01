import {
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '@app/core-runtime/modules/active-application-composition';
import type { ActiveApplicationCompositionServiceContract } from '@app/core-runtime/modules/active-application-composition';
import { moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import { Context, Effect, Layer, Option, Predicate, References, Tracer } from 'effect';
import {
  Headers as HttpHeaders,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpTraceContext,
} from 'effect/http';

import { admitModuleApiRequest } from './admission.ts';
import { servedClientDescription } from './client-description.ts';
import { ownerServerTimings } from './owner-timing.ts';
import { relayModuleResponse } from './response-relay.ts';

const forwardModuleRequest = Effect.fnUntraced(function* forwardModuleRequest(
  original: Request,
  request: Request,
  module: Parameters<typeof moduleReleaseFetch>[1],
) {
  let parent: Tracer.AnySpan | undefined = yield* Effect.currentParentSpan.pipe(
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
  while (
    Predicate.isTagged(parent, 'Span') &&
    parent.kind !== 'server' &&
    !Context.get(parent.annotations, Tracer.DisablePropagation)
  ) {
    parent = Option.getOrUndefined(parent.parent);
  }
  const tracingEnabled = yield* References.TracerEnabled;
  const propagationDisabled = yield* Tracer.DisablePropagation;
  const connectionHeaders = original.headers
    .get('connection')
    ?.toLowerCase()
    .split(',')
    .map((name) => name.trim());
  const traceparent = request.headers.get('traceparent');
  if (traceparent !== null && Option.isNone(HttpTraceContext.w3c(HttpHeaders.fromRecordUnsafe({ traceparent })))) {
    request.headers.delete('traceparent');
    request.headers.delete('tracestate');
  }
  if (
    !tracingEnabled ||
    propagationDisabled ||
    !Predicate.isTagged(parent, 'Span') ||
    parent.kind !== 'server' ||
    Context.get(parent.annotations, Tracer.DisablePropagation) ||
    connectionHeaders?.some((name) => name === 'traceparent' || name === 'b3' || name.startsWith('x-b3-')) === true
  ) {
    return yield* moduleReleaseFetch(request, module);
  }
  return yield* Effect.gen(function* sendTracedRequest() {
    for (const name of [
      'traceparent',
      'tracestate',
      'baggage',
      'b3',
      'x-b3-traceid',
      'x-b3-spanid',
      'x-b3-parentspanid',
      'x-b3-sampled',
      'x-b3-flags',
    ]) {
      request.headers.delete(name);
    }
    const client = yield* Effect.option(Effect.currentSpan);
    if (Option.isSome(client) && !Context.get(client.value.annotations, Tracer.DisablePropagation)) {
      const headers = HttpTraceContext.toHeaders(client.value);
      const outboundParent = headers['traceparent'];
      if (outboundParent !== undefined && Option.isSome(HttpTraceContext.w3c(headers))) {
        request.headers.set('traceparent', outboundParent);
      }
    }
    // The release transport sends this Request directly and performs no trace injection.
    return yield* moduleReleaseFetch(request, module);
  }).pipe(Effect.withSpan('http.client', { kind: 'client', parent }));
});

export const dispatchApprovedModuleApiRequest = Effect.fn('ModuleApi.dispatchApprovedRequest')(
  function* dispatchApprovedRequest(request: Request, authority: ActiveApplicationCompositionServiceContract) {
    const snapshot = yield* loadActiveApplicationComposition(authority);
    const target = yield* admitModuleApiRequest(request, snapshot.composition);
    const response = yield* forwardModuleRequest(request, target.forwardedRequest, target.module);
    // The owner and the phases it reports itself (fixed names and numbers only), so a request that waits on owners
    // can say which one took the time and on what.
    yield* Effect.annotateCurrentSpan({
      'ontos.owner_app': target.module.deployment.appId,
      'ontos.owner_timing': ownerServerTimings(response.headers.get('server-timing') ?? '').join(', '),
    });
    // Applied at the dispatcher rather than the route, so every caller — including the exported
    // `dispatchModuleApiRequest` — gets the same response policy.
    return relayModuleResponse(response, new URL(request.url).origin, target.responseCookieNames);
  },
);

/**
 * Dispatches a request the Shell composed itself. It carries the client description of the request being served, so
 * the owner's audit rows describe the person and not the Shell; a header the Shell set itself is kept.
 */
export const dispatchModuleApiRequest = Effect.fn('ModuleApi.dispatchRequest')(function* dispatchRequest(
  request: Request,
) {
  const description = yield* servedClientDescription;
  for (const [name, value] of Object.entries(description)) {
    if (!request.headers.has(name)) {
      request.headers.set(name, value);
    }
  }
  return yield* dispatchApprovedModuleApiRequest(request, yield* ActiveApplicationCompositionService);
});

const nativeModuleApiRoute = (authority: ActiveApplicationCompositionServiceContract) =>
  HttpRouter.add('*', '/module-api/*', (request) =>
    HttpServerRequest.toWeb(request).pipe(
      Effect.flatMap((webRequest) => dispatchApprovedModuleApiRequest(webRequest, authority)),
      Effect.match({
        onFailure: (error) =>
          HttpServerResponse.text(
            Predicate.isTagged(error, 'ModuleApiDispatchError')
              ? error.reason
              : 'Approved module release is unavailable',
            {
              headers: { 'cache-control': 'no-store' },
              status: Predicate.isTagged(error, 'ModuleApiDispatchError') ? error.status : 503,
            },
          ),
        onSuccess: (response) =>
          HttpServerResponse.raw(response, { status: response.status, statusText: response.statusText }),
      }),
    ),
  );

/** The native BFF root captures its scoped authority when it registers this HTTP route. */
export const ModuleApiTransportLive = Layer.unwrap(
  ActiveApplicationCompositionService.pipe(Effect.map(nativeModuleApiRoute)),
);
