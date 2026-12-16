import { Layer, Logger, ManagedRuntime, References, Tracer } from 'effect';

const serverTracer = Tracer.make({
  span: (options) => new Tracer.NativeSpan(options),
});

/** The composition root of the storefront's own server code, which the framework calls with promises. */
export const serverRuntime = ManagedRuntime.make(
  Layer.mergeAll(
    Logger.layer([Logger.consoleJson]),
    Layer.succeed(Tracer.Tracer, serverTracer),
    Layer.succeed(References.MinimumLogLevel, 'Info'),
  ),
);
