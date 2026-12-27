import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { postTelemetry, telemetryConfig } from '@app/core-runtime/observability/telemetry';
import { ByteSize, Clock, Config, Context, Effect, Layer, Option, Predicate, Semaphore } from 'effect';
import { HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { AuthenticationService } from './auth/service.ts';
import { browserBatch } from './telemetry-payload.ts';
import type { BrowserSignal } from './telemetry-payload.ts';

const bodyLimit = ByteSize.kibibytes(32);
const jsonType = /^application\/(?:otlp\+)?json(?:\s*;\s*charset\s*=\s*utf-8)?$/iu;
const empty = (status: number) => HttpServerResponse.empty({ headers: { 'cache-control': 'no-store' }, status });

export const browserTelemetryEnabled = telemetryConfig.pipe(Effect.map(Option.isSome));

const sameOrigin = (request: HttpServerRequest.HttpServerRequest, publicUrl: string) => {
  // The host terminates TLS before the internal HTTP hop. Only server configuration may change the origin.
  const target = URL.parse(publicUrl);
  const site = request.headers['sec-fetch-site'];
  return (
    target !== null &&
    (target.protocol === 'https:' || target.protocol === 'http:') &&
    target.origin === request.headers['origin'] &&
    (site === undefined || site === 'same-origin')
  );
};

const monotonicMillis = Clock.monotonicTimeNanos.pipe(Effect.map((nanos) => Number(nanos / 1_000_000n)));

const reserve = (times: number[], now: number, limit: number) => {
  while (times[0] !== undefined && times[0] <= now - 60_000) {
    times.shift();
  }
  if (times.length >= limit) {
    return false;
  }
  times.push(now);
  return true;
};

// Both windows live only as long as this router. The global budget bounds the number of retained session references.
const makeBudget = () => {
  const attempts: number[] = [];
  const sessions = new Map<string, number[]>();
  return {
    attempt: (now: number) => reserve(attempts, now, 600),
    session: (key: string, now: number) => {
      for (const [id, times] of sessions) {
        if ((times.at(-1) ?? 0) <= now - 60_000) {
          sessions.delete(id);
        }
      }
      const times = sessions.get(key) ?? [];
      sessions.set(key, times);
      return reserve(times, now, 30);
    },
  };
};

const ingest = Effect.fnUntraced(
  function* ingestBatch(request: HttpServerRequest.HttpServerRequest, signal: BrowserSignal) {
    const length = request.headers['content-length'];
    if (!jsonType.test(request.headers['content-type'] ?? '') || request.headers['content-encoding'] !== undefined) {
      return empty(415);
    }
    if (length !== undefined && !/^\d+$/u.test(length)) {
      return empty(400);
    }
    if (Number(length) > Number(bodyLimit)) {
      return empty(413);
    }
    // The native reader caches the bounded bytes for request.json and cancels the stream on overflow or timeout.
    const bytes = yield* request.arrayBuffer.pipe(
      Effect.provideContext(Context.make(HttpServerRequest.MaxBodySize, bodyLimit)),
      Effect.timeout('2 seconds'),
    );
    if (length !== undefined && Number(length) !== bytes.byteLength) {
      return empty(400);
    }
    const payload = browserBatch(signal, yield* request.json, yield* Clock.currentTimeNanos);
    if (Option.isNone(payload)) {
      return empty(400);
    }
    return empty((yield* postTelemetry(signal, payload.value)) ? 204 : 503);
  },
  Effect.catchTag('HttpServerError', ({ reason }) =>
    Effect.succeed(
      empty(Predicate.isTagged(reason, 'RequestParseError') && reason.reason === 'BodyTooLarge' ? 413 : 400),
    ),
  ),
  Effect.catchTag('TimeoutError', () => Effect.succeed(empty(408))),
);

export const TelemetryTransportLive = Layer.unwrap(
  Effect.gen(function* telemetryRoutes() {
    const auth = yield* AuthenticationService;
    const gate = yield* AccessDecisionGate;
    const capacity = yield* Semaphore.make(16);
    const budget = makeBudget();

    const handle = Effect.fnUntraced(function* handleTelemetry(
      request: HttpServerRequest.HttpServerRequest,
      signal?: BrowserSignal,
    ) {
      const publicUrl = yield* Config.String('BETTER_AUTH_URL').pipe(
        Config.withDefault(request.originalUrl),
        Effect.orElseSucceed(() => ''),
      );
      if (!sameOrigin(request, publicUrl)) {
        return empty(403);
      }
      if (request.url.includes('?')) {
        return empty(400);
      }
      if (!(yield* browserTelemetryEnabled)) {
        return empty(404);
      }
      const { cookie } = request.headers;
      if (cookie === undefined || cookie === '') {
        return empty(401);
      }
      if (!budget.attempt(yield* monotonicMillis)) {
        return empty(429);
      }
      const session = yield* auth
        .resolveTenantContext(new Headers({ cookie }))
        .pipe(Effect.provideContext(Context.make(AccessDecisionGate, gate)), Effect.timeout('2 seconds'));
      if (session.state === 'anonymous' || session.principal.authContextRef === undefined) {
        return empty(401);
      }
      if (signal === undefined) {
        return empty(
          request.headers['content-type'] === undefined &&
            request.headers['content-encoding'] === undefined &&
            Number(request.headers['content-length'] ?? 0) === 0
            ? 204
            : 400,
        );
      }
      if (!budget.session(session.principal.authContextRef, yield* monotonicMillis)) {
        return empty(429);
      }
      return yield* ingest(request, signal);
    });

    const route = (signal?: BrowserSignal) => (request: HttpServerRequest.HttpServerRequest) =>
      handle(request, signal).pipe(
        capacity.withPermitsIfAvailable(1),
        Effect.map(Option.getOrElse(() => empty(429))),
        Effect.catchTags({
          AuthenticationInternalError: () => Effect.succeed(empty(503)),
          AuthenticationUnavailableError: () => Effect.succeed(empty(503)),
          InvalidCredentialsError: () => Effect.succeed(empty(401)),
          OntosIdentityForbiddenError: () => Effect.succeed(empty(403)),
          TimeoutError: () => Effect.succeed(empty(503)),
        }),
        Effect.withTracerEnabled(false),
        HttpMiddleware.withLoggerDisabled,
      );

    return Layer.mergeAll(
      HttpRouter.add('POST', '/telemetry/enabled', route()),
      HttpRouter.add('POST', '/telemetry/v1/traces', route('traces')),
      HttpRouter.add('POST', '/telemetry/v1/logs', route('logs')),
      HttpRouter.add('POST', '/telemetry/v1/metrics', route('metrics')),
    );
  }),
);
