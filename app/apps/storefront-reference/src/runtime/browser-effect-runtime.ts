import { Layer, Logger, ManagedRuntime, References, Tracer } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { storefrontBrowserCartLayer } from '../entry.storefront-browser.ts';

const browserTracer = Tracer.make({
  span: (options) => new Tracer.NativeSpan(options),
});

/**
 * The one runtime of the storefront's browser code. Its services are the HTTP client over the browser's `fetch`, the
 * Cart port over the application's own backend, and the logger, tracer and minimum level every runtime root states.
 * Bypass the HTTP cache on the request: the response's no-store arrives too late to stop Chromium queuing a second
 * tab's Cart read behind the first.
 */
export const browserRuntime = ManagedRuntime.make(
  Layer.mergeAll(
    storefrontBrowserCartLayer,
    SecureRandom.layerWebCrypto,
    Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', mode: 'same-origin', redirect: 'error' }),
    Logger.layer([Logger.defaultLogger]),
    Layer.succeed(Tracer.Tracer, browserTracer),
    Layer.succeed(References.MinimumLogLevel, 'Info'),
  ),
);
