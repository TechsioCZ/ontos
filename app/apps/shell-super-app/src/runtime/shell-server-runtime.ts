// Node host composition root; imported only by server/modern.server.ts.
import type effectServerPlugin from '@modern-js/plugin-bff-extensions/effect-server';
import { Duration, Layer, Logger, ManagedRuntime, References, Tracer } from 'effect';
import { authenticationQueryRedactions } from '@app/shared-contracts/credential-url';
import { UrlParams } from 'effect/http';

export const SHELL_HTTP_BUDGET = Duration.seconds(30);

// The framework owns the BFF handler and its telemetry. This runtime owns the Node pre-routing middleware.
const ShellServerLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  Layer.succeed(Tracer.Tracer, Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
  Layer.succeed(UrlParams.CurrentRedactedNames, authenticationQueryRedactions),
);
type ServerApi = Parameters<NonNullable<ReturnType<typeof effectServerPlugin>['setup']>>[0];

export const registerShellRuntime = (api: Pick<ServerApi, 'onDispose'>) => {
  const runtime = ManagedRuntime.make(ShellServerLive);
  api.onDispose(runtime.dispose);
  return runtime;
};
