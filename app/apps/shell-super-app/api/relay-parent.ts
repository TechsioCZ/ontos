import { Effect, Layer, Option, Schema } from 'effect';
import { Headers as HttpHeaders, HttpTraceContext } from 'effect/http';

const isRequest = Schema.is(Schema.instanceOf(Request));

/** A generated client enters a separate runtime through Fetch. Only its W3C parent crosses that boundary. */
export const withRelayParent =
  <Failure, Services>(
    forward: (input: RequestInfo | URL, init?: RequestInit) => Effect.Effect<Response, Failure, Services>,
  ) =>
  (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = init?.headers ?? (isRequest(input) ? input.headers : undefined);
    const parent = HttpTraceContext.w3c(HttpHeaders.fromInput(headers));
    const relay = forward(input, init);
    return Option.isSome(parent) ? Effect.withParentSpan(relay, parent.value) : relay;
  };

/** Inherit the handler's scoped telemetry instance when crossing the ManagedRuntime boundary. */
export const relayMemoMap = Effect.context().pipe(
  Effect.map((context) => Layer.CurrentMemoMap.forkOrCreate(context)),
);
