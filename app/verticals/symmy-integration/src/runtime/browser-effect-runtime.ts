import { Layer, Logger, ManagedRuntime, References, Tracer } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Atom } from 'effect/reactivity';

const browserTracer = Tracer.make({ span: (options) => new Tracer.NativeSpan(options) });
const browserLayer = Layer.mergeAll(
  SecureRandom.layerWebCrypto,
  Logger.layer([Logger.defaultLogger]),
  Layer.succeed(Tracer.Tracer, browserTracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

export const browserRuntime = ManagedRuntime.make(browserLayer);

/** The same browser services for atoms: the forms that React renders from atom state. */
export const browserAtomRuntime = Atom.runtime(browserLayer);
