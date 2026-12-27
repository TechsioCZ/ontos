import { ConfigProvider, Context, Effect, Layer, Metric, References, Tracer } from 'effect';
import type { Scope } from 'effect';
import { Otlp } from 'effect/observability';
import { Statement } from 'effect/sql';

import { databaseTracer } from '../db/database-telemetry.ts';
import { safeOtlpSerialization } from './otlp-projection.ts';
import { service } from './otlp-values.ts';
import { telemetryConfig, telemetryResource } from './telemetry-config.ts';
import { telemetryTransport } from './telemetry-transport.ts';

export { telemetryConfig } from './telemetry-config.ts';
export { developmentCollectorMode, postTelemetry } from './telemetry-transport.ts';

const dropped = Metric.counter('ontos.telemetry.dropped', { incremental: true });

/** Construct once per service root and share the layer through Layer.provideMerge. */
export const makeTelemetryLive = (serviceName: string): Layer.Layer<never> =>
  Layer.effectContext(
    Effect.gen(function* buildTelemetry() {
      const config = yield* telemetryConfig;
      if (!service(serviceName)) {
        return Context.empty();
      }
      const registry = Context.make(Metric.MetricRegistry, new Map());
      const { resource, transport } = yield* Effect.all(
        {
          resource: telemetryResource(serviceName),
          transport: safeOtlpSerialization.pipe(Layer.merge(telemetryTransport(config)), Layer.build),
        },
        { concurrency: 2 },
      );

      // Keep the authenticated transport private. Native discovery must not ingest arbitrary
      // OTEL_RESOURCE_ATTRIBUTES, and exporter diagnostics must never log collector errors.
      const exporter = Context.merge(registry, transport).pipe(
        Context.add(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
        Context.add(References.MinimumLogLevel, 'None'),
      );
      const native = Otlp.layer({
        baseUrl: config.endpoint,
        compression: 'none',
        concurrency: 1,
        loggerMergeWithExisting: true,
        maxBatchSize: 256,
        // Separate native queues for spans and logs, with one additional in-flight batch each.
        maxQueueSize: 1024,
        metricsTemporality: 'cumulative',
        onDrop: (count) => dropped.updateUnsafe(count, registry),
        resource,
        shutdownTimeout: '5 seconds',
      });
      const runtime = yield* Layer.build(native).pipe(
        Effect.updateContext((context: Context.Context<Scope.Scope>) => Context.merge(context, exporter)),
      );
      const services = Context.merge(registry, Context.pick(References.CurrentLoggers, Tracer.Tracer)(runtime));
      // A caller may install a diagnostic tracer for the lifetime of a test or proof.
      const inherited = yield* Tracer.Tracer;
      const tracer =
        inherited === Tracer.nativeTracer
          ? databaseTracer(Context.get(runtime, Tracer.Tracer), Context.get(registry, Metric.MetricRegistry))
          : inherited;
      return services.pipe(Context.add(Tracer.Tracer, tracer), Context.add(Statement.SpanPropagationEnabled, true));
    }),
  ).pipe(Layer.catchCause(() => Layer.empty));

export const OutboxWorkerTelemetryLive = makeTelemetryLive('outbox-worker-host');
