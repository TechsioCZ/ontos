import { Context, Effect, Option, Predicate, Tracer } from 'effect';
import { HttpClient } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';

import type { BrowserSession } from './browser-sdk.ts';

const hasPropagatingParent = (span: Tracer.AnySpan): boolean =>
  !Context.get(span.annotations, Tracer.DisablePropagation) ||
  (Predicate.isTagged(span, 'Span') && Option.isSome(span.parent) && hasPropagatingParent(span.parent.value));

// Check before creating an invocation span. A local gateway call alone is not consent
// to propagate a new trace, and a caller's explicit transport opt-out always wins.
export const withCallerPropagation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.updateContext(effect, (context: Context.Context<R>) => {
    const parent = Context.getOption(context, Tracer.ParentSpan);
    return Option.isSome(parent) && hasPropagatingParent(parent.value)
      ? context
      : Context.add(context, HttpClient.TracerPropagationEnabled, false);
  });

// Separate federated bundles share the document's exporter, never an active span.
type Page = Document & { ontosBrowserTelemetry?: BrowserSession };

export const currentPage = (): Page | undefined => ('document' in globalThis ? globalThis.document : undefined);
export const inAction = Context.Reference<boolean>('ontos.browser-telemetry.action', { defaultValue: () => false });

const skipTrace = (request: HttpClientRequest.HttpClientRequest) => {
  const url = URL.parse(request.url, globalThis.location.origin);
  return (
    url === null ||
    url.origin !== globalThis.location.origin ||
    url.pathname.startsWith('/shell-super-app-api/telemetry/') ||
    'traceparent' in request.headers ||
    'b3' in request.headers ||
    'x-b3-traceid' in request.headers
  );
};

export const actionContext =
  <R>(disabled: (request: HttpClientRequest.HttpClientRequest) => boolean) =>
  (context: Context.Context<R>) =>
    context.pipe(
      Context.add(inAction, true),
      Context.add(HttpClient.SpanNameGenerator, () => 'http.client'),
      Context.add(HttpClient.TracerDisabledWhen, (request) => disabled(request) || skipTrace(request)),
    );

// Initial loads and background refreshes also use the governed gateway. A page that opted in can
// trace them without inventing a click. An existing caller retains its tracer and propagation policy.
export const withGatewaySpan = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const invocation = Effect.withSpan(effect, 'OperationGateway.invoke');
  const inherited = withCallerPropagation(invocation);
  return Effect.suspend(() => {
    const sdk = currentPage()?.ontosBrowserTelemetry?.sdk;
    if (sdk === undefined) {
      return inherited;
    }
    return Effect.gen(function* traceGateway() {
      if (Option.isSome(yield* Effect.serviceOption(Tracer.ParentSpan))) {
        return yield* inherited;
      }
      const disabled = yield* HttpClient.TracerDisabledWhen;
      return yield* invocation.pipe(Effect.withTracer(sdk.tracer), Effect.updateContext(actionContext<R>(disabled)));
    });
  });
};
