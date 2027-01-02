import { StorefrontCorrelationIdSchema, StorefrontTraceparentSchema } from '@app/commerce-storefront-api-contracts';
import { presentsStaffSession } from '@app/commerce-customer-context-contracts/portal-session';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, Headers, HttpClient, HttpTraceContext, UrlParams } from 'effect/http';

/** Header values that are credentials. They are redacted in every span and log of the platform. */
const credentialHeaderNames = [
  'authorization',
  'cookie',
  'ontos-customer-session',
  'ontos-guest-session',
  'set-cookie',
  'x-api-key',
];

/** Redacts the credential headers and every query value from the platform's request diagnostics. */
export const channelHeaderRedaction = Context.make(Headers.CurrentRedactedNames, credentialHeaderNames).pipe(
  Context.add(UrlParams.CurrentRedactedNames, [/^/u]),
);
export const ChannelHeaderRedactionLive = Layer.succeedContext(channelHeaderRedaction);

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
 * The identity of one request: the supplied correlation when it is a safe short token that repeats no credential,
 * otherwise a generated one. A route whose body is a `question` (free text a caller could repeat in a header) keeps
 * nothing the caller sent: a generated correlation and no inbound trace context. An invalid trace context is ignored.
 * It opens no span: it runs before the request's server span starts, so a question's correlation is fresh before any
 * span exists.
 */
export const resolveChannelRequestIdentity = Effect.fnUntraced(function* resolveIdentity(
  headers: Headers.Headers,
  body?: 'question',
) {
  const generated = (yield* SecureRandom.SecureRandom).uuidV4();
  if (body === 'question') {
    return ChannelRequestIdentity.of({ correlationId: yield* generated });
  }
  // It joins the realm's record of a staff member's change with the owner's, so no caller may choose or repeat it.
  const supplied = presentsStaffSession(headers['ontos-customer-session'] ?? '')
    ? undefined
    : headers['x-correlation-id'];
  const correlationId =
    Schema.is(StorefrontCorrelationIdSchema)(supplied) && !repeatsCredential(supplied, headers)
      ? supplied
      : yield* generated;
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

// Only the gateway supplies the request span to Shell and owners. Keep HTTP client spans local
// so automatic propagation cannot replace that parent or add a second format before fetch.
const gatewayPropagation = Context.make(HttpClient.TracerPropagationEnabled, false);

/** `fetch` with the trace of the current span on every call, when there is one. */
const tracedOver = Effect.fnUntraced(function* tracedOver(fetch: typeof globalThis.fetch) {
  const span = yield* Effect.option(Effect.currentSpan);
  // Effect skips disabled spans. The propagated trace may belong to an ancestor or be absent.
  const headers = Option.isSome(span) ? HttpTraceContext.toHeaders(span.value) : Headers.empty;
  const { traceparent: parent } = headers;
  const propagated = HttpTraceContext.w3c(headers);
  const transport =
    parent !== undefined && Option.isSome(propagated)
      ? withTraceHeaders(fetch, { id: propagated.value.traceId, parent })
      : fetch;
  return Context.add(gatewayPropagation, FetchHttpClient.Fetch, transport);
});

/**
 * Calls without an explicit `traceparent` take the request's propagating context when present.
 * The same context supplies the trace identifier for Core's invocation record.
 */
export const channelTracePropagation = Effect.gen(function* tracePropagation() {
  return yield* tracedOver(yield* FetchHttpClient.Fetch);
});

/**
 * Runs work a request started but does not wait for (the renewal of a shared answer) as work of its own: a generated
 * correlation, a root span and that span's trace on every call it makes over `fetch`, the host's transport before any
 * request's trace was put on it. Nothing it sends or records names the request that started it.
 */
export const asOwnWork = (fetch: typeof globalThis.fetch, crypto: typeof SecureRandom.SecureRandom.Service) =>
  Effect.fn('ChannelGateway.renewal', { root: true })(function* ownWork<Value, Failure, Requirements>(
    work: Effect.Effect<Value, Failure, Requirements>,
  ) {
    const correlationId = yield* crypto.uuidV4();
    yield* Effect.annotateCurrentSpan('correlationId', correlationId);
    const propagation = yield* tracedOver(fetch);
    return yield* work.pipe(
      Effect.provideContext(
        Context.add(propagation, ChannelRequestIdentity, ChannelRequestIdentity.of({ correlationId })),
      ),
      Effect.annotateLogs({ correlationId }),
    );
  });

export type OwnWork = ReturnType<typeof asOwnWork>;
