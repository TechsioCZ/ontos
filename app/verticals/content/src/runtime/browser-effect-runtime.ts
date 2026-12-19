import { Layer, Logger, ManagedRuntime, References, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';

const browserTracer = Tracer.make({ span: (options) => new Tracer.NativeSpan(options) });

const browserLayer = Layer.mergeAll(
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', credentials: 'include' }),
  Logger.layer([Logger.defaultLogger]),
  Layer.succeed(Tracer.Tracer, browserTracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

export const browserRuntime = ManagedRuntime.make(browserLayer);
