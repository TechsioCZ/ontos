import { Layer, Logger, ManagedRuntime, References, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';

const browserTracer = Tracer.make({
  span: (options) => new Tracer.NativeSpan(options),
});

/**
 * The one runtime of the storefront's browser code. Its services are the HTTP client over the browser's `fetch` and the
 * logger, tracer and minimum level every runtime root states.
 */
export const browserRuntime = ManagedRuntime.make(
  Layer.mergeAll(
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.RequestInit, { mode: 'same-origin', redirect: 'error' }),
    Logger.layer([Logger.defaultLogger]),
    Layer.succeed(Tracer.Tracer, browserTracer),
    Layer.succeed(References.MinimumLogLevel, 'Info'),
  ),
);
