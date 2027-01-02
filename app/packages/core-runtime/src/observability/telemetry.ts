import {
  ConfigProvider,
  Context,
  Effect,
  Exit,
  Layer,
  Metric,
  Option,
  Predicate,
  References,
  Schema,
  Tracer,
} from 'effect';
import type { Scope } from 'effect';
import { Otlp } from 'effect/observability';
import { Statement } from 'effect/sql';

import { databaseTracer } from '../db/database-telemetry.ts';
import { observeClient, ServingModule } from './request-diagnostics.ts';
import { safeOtlpSerialization } from './otlp-projection.ts';
import { nativeEvents, nativeSpans, service } from './otlp-values.ts';
import { telemetryConfig, telemetryResource } from './telemetry-config.ts';
import { telemetryTransport } from './telemetry-transport.ts';

export { telemetryConfig } from './telemetry-config.ts';
export { developmentCollectorMode, postTelemetry } from './telemetry-transport.ts';

const dropped = Metric.counter('ontos.telemetry.dropped', { incremental: true });

type SpanInput = Parameters<Tracer.Tracer['span']>[0];

/**
 * Effect.fn creates internal spans even for helpers whose names and fields cannot leave this service.
 * Keep those local unless a failure, a projected field/event, a link or an explicit span ID reference
 * makes them observable. In particular, do not enqueue them and then discard them at serialization.
 */
class InternalOperation extends Tracer.NativeSpan {
  private exported: Tracer.Span | undefined;
  private readonly delegate: Tracer.Tracer;
  private readonly input: SpanInput;

  constructor(delegate: Tracer.Tracer, input: SpanInput) {
    super(input);
    this.delegate = delegate;
    this.input = input;
  }

  private materialize() {
    if (this.exported === undefined) {
      this.exported = this.delegate.span(this.input);
      if (Predicate.isTagged(this.status, 'Ended')) {
        this.exported.end(this.status.endTime, this.status.exit);
      }
    }
    return this.exported;
  }

  get childParent() {
    return this.exported === undefined ? this.parent : Option.some(this.exported);
  }

  override get spanId() {
    return this.materialize().spanId;
  }

  override attribute(key: string, value: Parameters<Tracer.Span['attribute']>[1]) {
    if (Object.hasOwn(nativeSpans.operation, key)) {
      this.materialize().attribute(key, value);
    }
    super.attribute(key, value);
  }

  override event(name: string, at: bigint, attributes?: Parameters<Tracer.Span['event']>[2]) {
    if (Object.hasOwn(nativeEvents, name)) {
      this.materialize().event(name, at, attributes);
    }
    super.event(name, at, attributes);
  }

  override end(at: bigint, exit: Exit.Exit<unknown, unknown>) {
    if (Predicate.isTagged(this.status, 'Ended')) {
      return;
    }
    if (this.exported !== undefined || Exit.isFailure(exit) || this.links.length > 0) {
      this.materialize().end(at, exit);
    }
    super.end(at, exit);
  }
}

const internalOperation = Schema.is(Schema.instanceOf(InternalOperation));

/** A SQL or HTTP child must point to a real parent even when its helper finishes in a later batch. */
export const operationTracer = (delegate: Tracer.Tracer): Tracer.Tracer =>
  Tracer.make({
    context: delegate.context?.bind(delegate),
    span(options) {
      const parent = Option.getOrUndefined(options.parent);
      const input = internalOperation(parent) ? { ...options, parent: parent.childParent } : options;
      if (options.kind === 'client') {
        return observeClient(delegate.span(input));
      }
      return options.kind === 'internal' && parent !== undefined && !Object.hasOwn(nativeSpans, options.name)
        ? new InternalOperation(delegate, input)
        : delegate.span(input);
    },
  });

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
          ? databaseTracer(
              runtime.pipe(Context.get(Tracer.Tracer), operationTracer),
              Context.get(registry, Metric.MetricRegistry),
            )
          : inherited;
      return services.pipe(Context.add(Tracer.Tracer, tracer), Context.add(Statement.SpanPropagationEnabled, true));
    }),
  ).pipe(
    Layer.catchCause(() => Layer.empty),
    Layer.merge(Layer.succeed(ServingModule, serviceName)),
  );

export const OutboxWorkerTelemetryLive = makeTelemetryLive('outbox-worker-host');
