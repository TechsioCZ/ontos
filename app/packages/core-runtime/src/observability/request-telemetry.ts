import { Cause, Clock, Effect, Exit, Match, Metric, Option, Predicate, Ref, References, Stream } from 'effect';
import type { Types } from 'effect';
import {
  HttpBody,
  HttpEffect,
  HttpMiddleware,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from 'effect/http';

import { captureRequestEvidence, CurrentRequestEvidence } from '../http/request-evidence.ts';
import { RequestDiagnostics } from './request-diagnostics.ts';
import { captureRoute, startSummary, RequestSummary, summaryFields } from './request-summary.ts';

const withoutAmbientAttributes = Effect.updateService(Metric.CurrentMetricAttributes, () => ({}));

const methods = new Set(['CONNECT', 'DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'TRACE']);
const requestCount = Metric.counter('http.server.request.count', { incremental: true });
const activeRequests = Metric.gauge('http.server.active_requests');
const requestDuration = Metric.histogram('http.server.request.duration', {
  boundaries: Metric.boundariesFromIterable([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]),
});

const summarizeCause = (cause: Cause.Cause<unknown> | undefined) => {
  let failures = 0;
  let defects = 0;
  let interruptions = 0;
  for (const reason of cause?.reasons ?? []) {
    if (Cause.isFailReason(reason)) {
      failures += 1;
    } else if (Cause.isDieReason(reason)) {
      defects += 1;
    } else {
      interruptions += 1;
    }
  }
  return { defects, failures, interruptions };
};

const statusOutcome = (status: number | undefined) => {
  if (status === undefined) {
    return 'failure';
  }
  if (status >= 500) {
    return 'server_error';
  }
  return status >= 400 ? 'client_error' : 'success';
};

const causeOutcome = (counts: ReturnType<typeof summarizeCause>) => {
  if (counts.defects > 0) {
    return 'defect';
  }
  if (counts.failures > 0) {
    return 'failure';
  }
  return 'interrupted';
};

const reportCompletion = Effect.fnUntraced(function* reportRequestCompletion(
  summary: Effect.Success<typeof startSummary>,
  start: bigint,
  method: string,
  status: number | undefined,
  cause?: Cause.Cause<unknown>,
) {
  const end = yield* Clock.currentTimeNanos;
  const durationMs = Number(end - start) / 1_000_000;
  const counts = summarizeCause(cause);
  const outcome = cause === undefined ? statusOutcome(status) : causeOutcome(counts);
  const dimensions = {
    'http.request.method': method,
    'http.response.status_class': status === undefined ? 'unknown' : `${Math.floor(status / 100)}xx`,
    'ontos.outcome': outcome,
  };

  yield* requestCount.pipe(Metric.withAttributes(dimensions), Metric.update(1), withoutAmbientAttributes);
  yield* requestDuration.pipe(
    Metric.withAttributes(dimensions),
    Metric.update(durationMs / 1000),
    withoutAmbientAttributes,
  );
  const annotations = {
    ...dimensions,
    ...summaryFields(summary),
    'ontos.cause.defects': counts.defects,
    'ontos.cause.failures': counts.failures,
    'ontos.cause.interruptions': counts.interruptions,
    'ontos.duration_ms': durationMs,
    'ontos.schema.version': 1,
  };
  yield* Effect.logInfo('ontos.request.completed').pipe(
    Effect.updateService(References.CurrentLogSpans, () => []),
    Effect.updateService(References.CurrentLogAnnotations, () =>
      status === undefined ? annotations : { ...annotations, 'http.response.status_code': status },
    ),
  );
});

const routeMissStatus = (cause: Cause.Cause<unknown>) => {
  const [reason] = cause.reasons;
  return cause.reasons.length === 1 &&
    reason !== undefined &&
    Cause.isFailReason(reason) &&
    HttpServerError.isHttpServerError(reason.error) &&
    Predicate.isTagged(reason.error.reason, 'RouteNotFound')
    ? 404
    : undefined;
};

const validStatus = (status: number) =>
  Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;

type Complete = (status: number | undefined, cause?: Cause.Cause<unknown>) => Effect.Effect<void>;

const observeResponse = Effect.fnUntraced(function* observeRequestResponse(
  response: HttpServerResponse.HttpServerResponse,
  summary: Effect.Success<typeof startSummary>,
  method: string,
  complete: Complete,
) {
  const status = validStatus(response.status);
  const streamBody = Match.value(response.body).pipe(
    Match.tag('Stream', (body) => body),
    Match.orElse(() => null),
  );
  if (streamBody === null || HttpServerResponse.omitsBody(response, method === 'HEAD')) {
    yield* complete(status);
    return response;
  }

  const completed = yield* Ref.make(false);
  const stream = Stream.onExit(streamBody.stream, (exit) =>
    Ref.getAndSet(completed, true).pipe(
      Effect.flatMap((done) => (done ? Effect.void : complete(status, Exit.isFailure(exit) ? exit.cause : undefined))),
    ),
  );
  return HttpServerResponse.setBody(
    response,
    HttpBody.stream(
      stream.pipe(Stream.updateService(RequestSummary, () => summary)),
      streamBody.contentType,
      streamBody.contentLength,
    ),
  ).pipe(
    HttpServerResponse.removeHeader('content-type'),
    HttpServerResponse.removeHeader('content-length'),
    HttpServerResponse.setHeaders(response.headers),
  );
});

const observeRequest = Effect.fnUntraced(function* observeHttpRequest(
  next: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if ((yield* HttpMiddleware.TracerDisabledWhen)(request)) {
    return yield* next;
  }
  const method = methods.has(request.method) ? request.method : 'OTHER';
  const active = Metric.withAttributes(activeRequests, { 'http.request.method': method });
  const start = yield* Clock.currentTimeNanos;
  const parent = yield* Effect.option(Effect.currentParentSpan);

  const summary = yield* startSummary;
  const complete: Complete = (status, cause) => {
    const report = reportCompletion(summary, start, method, status, cause);
    return (Option.isSome(parent) ? Effect.withParentSpan(report, parent.value) : report).pipe(
      Effect.ensuring(Metric.modify(active, -1).pipe(withoutAmbientAttributes)),
      Effect.ignoreCause,
    );
  };

  return yield* Effect.uninterruptibleMask((restore) =>
    Metric.modify(active, 1).pipe(
      withoutAmbientAttributes,
      Effect.andThen(
        restore(next).pipe(
          Effect.onExit(() =>
            Effect.gen(function* observeTemplate() {
              const route = yield* Effect.serviceOption(HttpRouter.RouteContext);
              if (Option.isSome(route)) {
                captureRoute(summary, route.value.route.path);
              }
            }),
          ),
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? Effect.sync(() => routeMissStatus(exit.cause)).pipe(
                  Effect.exit,
                  Effect.flatMap((status) => complete(Exit.isSuccess(status) ? status.value : undefined, exit.cause)),
                )
              : Effect.void,
          ),
          Effect.flatMap((response) => observeResponse(response, summary, method, complete)),
          Effect.updateService(RequestSummary, () => summary),
        ),
      ),
    ),
  );
});

/** Evidence covers every request, including those telemetry skips; only the console projects a diagnostic subset. */
const auditAndObserveRequest = Effect.fnUntraced(function* auditAndObserveHttpRequest(
  next: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const evidence = yield* captureRequestEvidence(request);
  const correlation = request.headers['x-correlation-id'] ?? '';
  const diagnostics: NonNullable<typeof RequestDiagnostics.Service> = {
    correlationId: /^[\w-]{1,128}$/u.test(correlation) ? correlation : 'missing',
    durations: new Map(),
    pending: [],
    start: yield* Clock.currentTimeNanos,
  };
  yield* HttpEffect.appendPreResponseHandler((_request, response) =>
    Clock.currentTimeNanos.pipe(
      Effect.map((now) => {
        const durationMs = Number(now - diagnostics.start) / 1_000_000;
        diagnostics.completed = { durationMs, status: response.status };
        for (const write of diagnostics.pending.splice(0)) {
          write(response.status, durationMs);
        }
        return response;
      }),
    ),
  );
  const handled = next.pipe(
    Effect.onError((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError('HTTP request failed', cause),
    ),
  );
  return yield* observeRequest(handled).pipe(
    Effect.updateService(RequestDiagnostics, () => diagnostics),
    Effect.updateService(CurrentRequestEvidence, () => evidence),
  );
});

/** Register once at the native HTTP router boundary. */
export const requestTelemetryMiddleware = HttpRouter.middleware(auditAndObserveRequest, { global: true });
