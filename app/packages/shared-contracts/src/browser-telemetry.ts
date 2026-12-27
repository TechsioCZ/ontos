import { Cause, Clock, Context, Effect, Exit, Logger } from 'effect';
import { HttpClient } from 'effect/http';

import { actionContext, currentPage, inAction } from './browser-propagation.ts';
import type { BrowserSdk, BrowserSession } from './browser-sdk.ts';
import { runBrowserSdk } from './browser-sdk.ts';

const outcome = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) {
    return 'success';
  }
  return Cause.hasInterruptsOnly(exit.cause) ? 'interrupted' : 'failure';
};

const complete = <A, E>(sdk: BrowserSdk, started: bigint, exit: Exit.Exit<A, E>) =>
  Clock.currentTimeNanos.pipe(
    Effect.flatMap((ended) =>
      Effect.logInfo('ontos.ui.completed').pipe(
        Effect.annotateLogs({
          'ontos.duration_ms': Number(ended - started) / 1_000_000,
          'ontos.outcome': outcome(exit),
          'ontos.schema.version': 1,
        }),
        Effect.updateContext((context: Context.Context<never>) =>
          Context.add(context, Logger.CurrentLoggers, new Set([sdk.logger])),
        ),
      ),
    ),
    Effect.ignoreCause,
  );

/** Wrap the user intent once, outside retries and inside the UI's failure-to-state mapping. */
export const withBrowserTelemetry = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const sdk = currentPage()?.ontosBrowserTelemetry?.sdk;
    if (sdk === undefined) {
      return effect;
    }
    return Effect.gen(function* traceAction() {
      if (yield* inAction) {
        return yield* effect;
      }
      const started = yield* Clock.currentTimeNanos;
      const disabled = yield* HttpClient.TracerDisabledWhen;
      return yield* effect.pipe(
        Effect.onExit((exit) => complete(sdk, started, exit)),
        Effect.withSpan('ui.action', { captureStackTrace: false }),
        Effect.withTracer(sdk.tracer),
        Effect.updateContext(actionContext<R>(disabled)),
      );
    });
  });

/** Owned by the signed-in Shell mount. Interrupting this Effect releases the page and its scoped exporters. */
export const runBrowserTelemetry = Effect.suspend(() => {
  const page = currentPage();
  if (page === undefined || page.ontosBrowserTelemetry !== undefined || page.defaultView === null) {
    return Effect.void;
  }
  const session: BrowserSession = {};
  const view = page.defaultView;
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      Object.defineProperty(page, 'ontosBrowserTelemetry', { configurable: true, value: session });
    }),
    () => runBrowserSdk(view, session),
    () =>
      Effect.sync(() => {
        delete page.ontosBrowserTelemetry;
      }),
  );
}).pipe(Effect.scoped, Effect.ignoreCause);
