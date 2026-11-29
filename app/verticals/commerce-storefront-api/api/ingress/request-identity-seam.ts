import { StorefrontCorrelationIdSchema, StorefrontTraceparentSchema } from '@app/commerce-storefront-api-contracts';
import { Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Headers, UrlParams } from 'effect/http';

/** Header values that are credentials. They are redacted in every span and log of the platform. */
const credentialHeaderNames = ['authorization', 'cookie', 'ontos-customer-session', 'set-cookie', 'x-api-key'];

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

/** Annotates the logs of one request with its correlation; no other module adds identity to a log. */
export const annotateWithRequestIdentity = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) =>
  ChannelRequestIdentity.pipe(
    Effect.flatMap((identity) => Effect.annotateLogs(effect, 'correlationId', identity.correlationId)),
  );

/** The only inbound facts that travel on to Shell and owners; neither grants anything. */
export const channelPropagationHeaders = Effect.gen(function* propagationHeaders() {
  const { correlationId, traceparent } = yield* ChannelRequestIdentity;
  const headers = { 'x-correlation-id': correlationId };
  return traceparent === undefined ? headers : { ...headers, traceparent };
});
