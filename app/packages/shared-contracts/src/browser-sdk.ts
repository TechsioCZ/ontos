import { safeOtlpSerialization } from '@app/core-runtime/observability/otlp-projection';
import type { Scope } from 'effect';
import { ConfigProvider, Context, Effect, FiberHandle, Layer, Logger, Metric, Predicate, Tracer } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from 'effect/http';
import { OtlpExporter, OtlpLogger, OtlpMetrics, OtlpTracer } from 'effect/observability';

import { observeBrowser } from './browser-signals.ts';

const endpoint = '/shell-super-app-api/telemetry';
const options = {
  compression: 'none',
  concurrency: 1,
  exportInterval: '8 seconds',
  maxBatchSize: 24,
  maxQueueSize: 64,
  resource: { serviceName: 'browser' },
  shutdownTimeout: '350 millis',
} as const;

const transport = (client: HttpClient.HttpClient, view: Window) =>
  client.pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.removeHeader('user-agent'),
        HttpClientRequest.setHeader('content-type', 'application/otlp+json'),
      ),
    ),
    HttpClient.transform((send, request) => {
      const dropped = Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.EncodeError({ request }),
        }),
      );
      if (
        !view.navigator.onLine ||
        !Predicate.isTagged(request.body, 'Uint8Array') ||
        request.body.body.byteLength > 32_768
      ) {
        return dropped;
      }
      return send.pipe(Effect.timeoutOrElse({ duration: '2 seconds', orElse: () => dropped }));
    }),
  );

// Omit internal Effect.fn spans without leaving missing parents in the exported tree.
const names = new Set(['ui.action', 'ui.navigation', 'OperationGateway.invoke', 'http.client']);
const browserTracer = (tracer: Tracer.Tracer) =>
  Tracer.make({
    span: (input) =>
      names.has(input.name)
        ? tracer.span(input)
        : new Tracer.NativeSpan({
            ...input,
            annotations: Context.add(input.annotations, Tracer.DisablePropagation, true),
          }),
  });

export interface BrowserSdk {
  readonly logger: Logger.Logger<unknown, void>;
  readonly tracer: Tracer.Tracer;
}

export interface BrowserSession {
  sdk?: BrowserSdk;
}

const install = Effect.fnUntraced(function* installExporters(
  view: Window,
  session: BrowserSession,
  restored: boolean,
  base: string,
) {
  const tracer = browserTracer(yield* OtlpTracer.make({ ...options, url: `${base}/v1/traces` }));
  const logger = yield* OtlpLogger.make({ ...options, excludeLogSpans: true, url: `${base}/v1/logs` });
  yield* OtlpMetrics.make({
    ...options,
    exportInterval: '30 seconds',
    temporality: 'delta',
    url: `${base}/v1/metrics`,
  });
  const flusher = yield* OtlpExporter.Flusher;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      session.sdk = { logger, tracer };
    }),
    () =>
      Effect.sync(() => {
        if (session.sdk?.tracer === tracer) {
          delete session.sdk;
        }
      }),
  );
  yield* observeBrowser(view, restored, flusher.flush).pipe(Effect.withTracer(tracer));
  return yield* Effect.never;
});

const activePage = Effect.fnUntraced(
  function* startPage(view: Window, session: BrowserSession, restored: boolean) {
    if (!view.navigator.onLine) {
      return yield* Effect.void;
    }
    const base = `${view.location.origin}${endpoint}`;
    const client = yield* HttpClient.HttpClient;
    const enabled = yield* HttpClient.withScope(client)
      .post(`${base}/enabled`)
      .pipe(
        Effect.map((response) => response.status === 204),
        Effect.timeout('2 seconds'),
        Effect.orElseSucceed(() => false),
        Effect.withTracerEnabled(false),
        Effect.scoped,
      );
    if (!enabled) {
      return yield* Effect.void;
    }
    const services = yield* safeOtlpSerialization.pipe(Layer.merge(OtlpExporter.layerFlusher), Layer.build);
    const exporter = services.pipe(
      Context.add(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      Context.add(HttpClient.HttpClient, transport(client, view)),
      Context.add(Metric.MetricRegistry, new Map()),
      Context.add(Logger.CurrentLoggers, new Set()),
    );
    return yield* install(view, session, restored, base).pipe(
      Effect.updateContext((context: Context.Context<Scope.Scope>) => Context.merge(context, exporter)),
    );
  },
  Effect.scoped,
  (page) => Effect.ignoreCause(page),
);

export const runBrowserSdk = Effect.fnUntraced(function* pageLifecycle(view: Window, session: BrowserSession) {
  const web = yield* Layer.build(FetchHttpClient.layer);
  const local = Context.add(web, FetchHttpClient.RequestInit, {
    cache: 'no-store',
    credentials: 'same-origin',
    keepalive: true,
    mode: 'same-origin',
    redirect: 'error',
    referrer: '',
    referrerPolicy: 'strict-origin',
  });
  const run = yield* FiberHandle.makeRuntime<HttpClient.HttpClient>().pipe(
    Effect.updateContext((context: Context.Context<Scope.Scope>) => Context.merge(context, local)),
  );
  const hide = () => {
    run(Effect.void);
  };
  const show = (event: PageTransitionEvent) => {
    if (event.persisted) {
      run(activePage(view, session, true));
    }
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      view.addEventListener('pagehide', hide);
      view.addEventListener('pageshow', show);
    }),
    () =>
      Effect.sync(() => {
        view.removeEventListener('pagehide', hide);
        view.removeEventListener('pageshow', show);
      }),
  );
  run(activePage(view, session, false));
  return yield* Effect.never;
});
