import { Cause, Context, Exit, Fiber, Predicate } from 'effect';
import type { Tracer } from 'effect';
import { HttpClientError } from 'effect/http';

export const ServingModule = Context.Reference<string>('@app/core-runtime/ServingModule', {
  defaultValue: () => 'unregistered',
});

/** A handler can log before it chooses a response. Keep only projected diagnostics until the wire status is known. */
export const RequestDiagnostics = Context.Reference<{
  completed?: { readonly durationMs: number; readonly status: number };
  readonly correlationId: string;
  readonly durations: Map<object, number>;
  readonly pending: ((status: number, durationMs: number) => void)[];
  readonly start: bigint;
} | null>('@app/core-runtime/RequestDiagnostics', { defaultValue: () => null });

// The native HTTP client ends its span before returning the failure. Associate timing with that exact
// exchange, not with the last call in a request (which might be running several calls concurrently).
export const observeClient = (span: Tracer.Span) => {
  const durations = Fiber.getCurrent()?.getRef(RequestDiagnostics)?.durations;
  if (durations === undefined) {
    return span;
  }
  const end = span.end.bind(span);
  span.end = (time, exit) => {
    if (Predicate.isTagged(span.status, 'Started') && Exit.isFailure(exit)) {
      for (const reason of exit.cause.reasons) {
        if (Cause.isFailReason(reason) && HttpClientError.isHttpClientError(reason.error)) {
          durations.set(reason.error.request, Number(time - span.status.startTime) / 1_000_000);
        }
      }
    }
    end(time, exit);
  };
  return span;
};

export const outgoingFields = <Failure>(failure: Failure, durations: ReadonlyMap<object, number>) => {
  if (!HttpClientError.isHttpClientError(failure)) {
    return {};
  }
  const { request, response } = failure;
  const route = request.url.split(/[?#]/u, 1)[0]?.replace(/^https?:\/\/[^/]*/iu, '');
  const targetModule =
    /^\/module-api\/(?<module>[a-z][a-z0-9-]*)\//u.exec(route ?? '')?.groups?.['module'] ??
    /^\/(?<module>[a-z][a-z0-9-]*)-api\//u.exec(route ?? '')?.groups?.['module'];
  return {
    targetDurationMs: durations.get(request) ?? null,
    targetModule,
    targetRoute: route,
    targetStatus: response?.status ?? null,
  };
};
