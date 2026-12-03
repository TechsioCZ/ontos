import { StorefrontCorrelationIdSchema, StorefrontTraceparentSchema } from '@app/commerce-storefront-api-contracts';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, Headers, HttpMiddleware, HttpTraceContext, UrlParams } from 'effect/http';

/** Header values that are credentials. They are redacted in every span and log of the platform. */
const credentialHeaderNames = ['authorization', 'cookie', 'ontos-customer-session', 'set-cookie', 'x-api-key'];

/** Redacts the credential headers and every query value from the platform's request diagnostics. */
export const channelHeaderRedaction = Context.make(Headers.CurrentRedactedNames, credentialHeaderNames).pipe(
  Context.add(UrlParams.CurrentRedactedNames, [/^/u]),
);
export const ChannelHeaderRedactionLive = Layer.succeedContext(channelHeaderRedaction);

const readinessSuffix = '/commerce-storefront-api/readiness';

/**
 * The platform opens its server span before any edge code runs and records the URL path on it, which holds profile
 * and Counterparty identifiers. A path cannot be redacted from inside the request, so the platform's span is off for
 * every request but the identifier-free readiness probe; the boundary opens the server span of a route itself and
 * names the route template on it.
 */
export const ChannelServerSpanLive = Layer.succeed(
  HttpMiddleware.TracerDisabledWhen,
  (request: { readonly url: string }) => !(request.url.split('?')[0] ?? '').endsWith(readinessSuffix),
);

/** Shorter shared fragments, such as `Bearer`, are not evidence that a value repeats a secret. */
const secretFragmentLength = 8;

const repeatsCredential = (candidate: string, headers: Headers.Headers): boolean =>
  credentialHeaderNames
    .flatMap((name) => headers[name]?.split(/[\s,;=]+/u) ?? [])
    .some(
      (fragment) =>
        fragment.length >= secretFragmentLength &&
        (candidate.includes(fragment) || (candidate.length >= secretFragmentLength && fragment.includes(candidate))),
    );

/** The request identity every part of one request reads; it identifies and authorizes nothing. */
export class ChannelRequestIdentity extends Context.Service<
  ChannelRequestIdentity,
  { readonly correlationId: string; readonly traceparent?: string }
>()('@app/commerce-storefront-api/api/ingress/request-identity-seam/ChannelRequestIdentity') {}

/**
 * The identity of one request: the supplied correlation when it is a safe short token that repeats
 * no credential, otherwise a generated one. An invalid trace context is ignored.
 */
export const resolveChannelRequestIdentity = Effect.fn('ChannelCorrelation.resolve')(function* resolveIdentity(
  headers: Headers.Headers,
) {
  const supplied = headers['x-correlation-id'];
  const correlationId =
    Schema.is(StorefrontCorrelationIdSchema)(supplied) && !repeatsCredential(supplied, headers)
      ? supplied
      : yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const { traceparent } = headers;
  return Schema.is(StorefrontTraceparentSchema)(traceparent)
    ? ChannelRequestIdentity.of({ correlationId, traceparent })
    : ChannelRequestIdentity.of({ correlationId });
});

/** A W3C trace identifier. A span may continue another propagation format, whose identifier is free caller text. */
const isTraceId = Schema.is(Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)));

/**
 * Annotates the logs of one request with its correlation and the trace of its span; no other module adds identity to
 * a log.
 */
export const annotateWithRequestIdentity = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.all([ChannelRequestIdentity, Effect.option(Effect.currentSpan)], { concurrency: 1 }).pipe(
    Effect.flatMap(([{ correlationId }, span]) => {
      const traceId = Option.getOrUndefined(span)?.traceId;
      return Effect.annotateLogs(effect, isTraceId(traceId) ? { correlationId, traceId } : { correlationId });
    }),
  );

/** The only inbound facts that travel on to Shell and owners; neither grants anything. */
export const channelPropagationHeaders = Effect.gen(function* propagationHeaders() {
  const { correlationId, traceparent } = yield* ChannelRequestIdentity;
  const headers = { 'x-correlation-id': correlationId };
  return traceparent === undefined ? headers : { ...headers, traceparent };
});

/** `send` with the trace context of one request on every call; it answers what `send` answers. */
const withTraceHeaders =
  <Input, Answer>(
    send: (input: Input, init?: RequestInit) => Answer,
    trace: { readonly id: string; readonly parent: string },
  ) =>
  (input: Input, init?: RequestInit): Answer => {
    const headers = new globalThis.Headers(init?.headers);
    if (!headers.has('traceparent')) {
      headers.set('traceparent', trace.parent);
    }
    headers.set('x-trace-id', trace.id);
    return send(input, { ...init, headers });
  };

/**
 * The outbound transport of one request with its trace context. The published owner clients propagate none of their own,
 * so a call that states no `traceparent` takes the one of the request's span, which continues a valid inbound trace,
 * and every call names that trace as the identifier Core records.
 */
export const channelTracePropagation = Effect.gen(function* tracePropagation() {
  const fetch = yield* FetchHttpClient.Fetch;
  const span = yield* Effect.option(Effect.currentSpan);
  if (Option.isNone(span)) {
    return Context.make(FetchHttpClient.Fetch, fetch);
  }
  const { traceparent: parent = '' } = HttpTraceContext.toHeaders(span.value);
  return Context.make(FetchHttpClient.Fetch, withTraceHeaders(fetch, { id: span.value.traceId, parent }));
});
