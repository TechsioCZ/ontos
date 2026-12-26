import { Effect, Schema, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import type { EffectHttpApiClientOptions, HttpApi, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
import { Context, Option, Predicate, Redacted, Tracer } from 'effect';
import { Headers as HttpHeaders, HttpClient } from 'effect/http';

const EffectBffOperationContextSchema = Schema.Struct({
  method: Schema.String,
  // eslint-disable-next-line effect-native/no-unbranded-identifier-schema -- The framework operation name is owner-supplied routing metadata, not an interchangeable Resource identifier.
  operationId: Schema.String,
  routePath: Schema.String,
  source: Schema.Literals(['client', 'server', 'generated-client', 'effect-server', 'data-platform', 'unknown']),
});

export type EffectBffOperationContext = typeof EffectBffOperationContextSchema.Type;

export interface EffectBffRequestContext {
  readonly locale?: string;
  readonly operationContext?: EffectBffOperationContext;
  // eslint-disable-next-line effect-native/no-threaded-correlation-parameter -- #358 requires this browser client seam to accept and propagate the standard W3C transport field.
  readonly traceparent?: string;
}

export interface EffectBffClientOptions {
  readonly baseUrl?: string | URL;
  readonly compositionRevision?: string;
  readonly referenceCredentials?: Redacted.Redacted;
  /** Explicit read freshness; this transport directive grants no operation or data authority. */
  readonly requestCache?: 'no-store';
  readonly requestContext?: EffectBffRequestContext;
  /** Native transport policy applied at client construction, before caller tracing is enforced. */
  readonly transformClient?: EffectHttpApiClientOptions['transformClient'];
  /** Owner-resolved transport headers; undefined values stay absent on the wire. */
  readonly transportHeaders?: HttpHeaders.Input;
}

export interface EffectBffClientOptionsConfig extends EffectBffClientOptions {
  readonly defaultApiPrefix: string | URL;
}

const encodeOperationContext = Schema.encodeResult(Schema.fromJsonString(EffectBffOperationContextSchema));

const hasPropagatingParent = (span: Tracer.AnySpan): boolean =>
  !Context.get(span.annotations, Tracer.DisablePropagation) ||
  (Predicate.isTagged(span, 'Span') && Option.isSome(span.parent) && hasPropagatingParent(span.parent.value));

// Decide at dispatch, since one client can be used by concurrent fibers. Effect injects its HTTP
// client span after request transforms. Keep explicit parents and the caller's propagation opt-out.
const withCallerTraceContext = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(client, (effect, request) =>
    Effect.serviceOption(Tracer.ParentSpan).pipe(
      Effect.flatMap((parent) =>
        Option.isSome(parent) &&
        hasPropagatingParent(parent.value) &&
        !('traceparent' in request.headers || 'b3' in request.headers || 'x-b3-traceid' in request.headers)
          ? effect
          : Effect.provideService(effect, HttpClient.TracerPropagationEnabled, false),
      ),
    ),
  );

/**
 * Options for the native `makeEffectHttpApiClient`: the owner prefix fallback, the governed operation
 * context and transport headers, and the caller's locale and traceparent. The operation context is sent
 * exactly as the Effect BFF server decodes it (`x-operation-id` plus the encoded
 * `x-modernjs-bff-operation-context`), and transport headers win over it, as before.
 */
export const makeEffectBffClientOptions = ({
  baseUrl,
  defaultApiPrefix,
  requestContext,
  transformClient,
  transportHeaders,
}: EffectBffClientOptionsConfig): Effect.Effect<EffectHttpApiClientOptions, Schema.SchemaError> => {
  const { operationContext, ...callerContext } = requestContext ?? {};
  const operationContextText: Effect.Effect<string | null, Schema.SchemaError> =
    operationContext === undefined ? Effect.succeed(null) : Effect.fromResult(encodeOperationContext(operationContext));
  return operationContextText.pipe(
    Effect.map((encodedOperationContext) => {
      const operationHeaders =
        operationContext === undefined || encodedOperationContext === null
          ? {}
          : {
              'x-modernjs-bff-operation-context': encodedOperationContext,
              'x-operation-id': operationContext.operationId,
            };
      const options: EffectHttpApiClientOptions = {
        baseUrl: baseUrl ?? defaultApiPrefix,
        headers: { ...operationHeaders, ...HttpHeaders.fromInput(transportHeaders) },
        transformClient: (client) =>
          withCallerTraceContext(transformClient === undefined ? client : transformClient(client)),
      };
      if (requestContext !== undefined) {
        options.requestContext = callerContext;
      }
      return options;
    }),
  );
};

/**
 * O80: the one request mode a module endpoint transports, as a closed literal on both sides. The
 * browser client offers exactly this value, and the Action runtime decodes the same literal from
 * `x-action-intent`, so an unsupported string can never travel as a request mode.
 */
const ActionIntentSchema = Schema.Literal('propose');
export type ActionIntent = typeof ActionIntentSchema.Type;

interface GovernedEffectBffClientConfig<ApiId extends string, Groups extends HttpApiGroup.Constraint> {
  readonly api: HttpApi.HttpApi<ApiId, Groups>;
  readonly credential: Redacted.Redacted;
  readonly defaultApiPrefix: string | URL;
  /** Action transport header; endpoint contracts declare no header codec. */
  readonly idempotencyKey?: string | undefined;
  /**
   * O80: the caller's explicit proposal request. Absence is absence — no intent sends no header, so a
   * denial, a gate refusal or an ordinary write never becomes a proposal implicitly. Only a client
   * whose declared Action can park a proposal offers this option at all (O85).
   */
  readonly intent?: ActionIntent | undefined;
  readonly requestCorrelation: string;
  readonly requestTrace?: string;
}

const isGovernedBaseUrl = (value: string): boolean => {
  const url = URL.parse(value, 'https://relative-owner.invalid');
  return (
    value.trim() === value &&
    !value.includes('\\') &&
    !value.startsWith('//') &&
    (value.startsWith('/') || /^https?:\/\//u.test(value)) &&
    url !== null &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === ''
  );
};

/** Fresh per-invocation transport; credentials remain redacted until HTTP header construction. */
export const makeGovernedEffectBffClient = <ApiId extends string, Groups extends HttpApiGroup.Constraint>(
  {
    api,
    credential,
    defaultApiPrefix,
    idempotencyKey,
    intent,
    requestCorrelation,
    requestTrace,
  }: GovernedEffectBffClientConfig<ApiId, Groups>,
  options: Pick<
    EffectBffClientOptions,
    'baseUrl' | 'compositionRevision' | 'referenceCredentials' | 'requestCache' | 'transformClient'
  >,
) => {
  const baseUrl = String(options.baseUrl ?? defaultApiPrefix);
  // The intent is decoded before the client exists, so a caller outside the closed literal fails with the
  // transport's own SchemaError instead of sending an unrecognized request mode.
  const intentHeader: Effect.Effect<Option.Option<string>, Schema.SchemaError> = intent === undefined
    ? Effect.succeed(Option.none())
    : Schema.decodeUnknownEffect(ActionIntentSchema)(intent).pipe(Effect.map(Option.some));
  return Schema.decodeUnknownEffect(Schema.Literal(true))(isGovernedBaseUrl(baseUrl)).pipe(
    Effect.andThen(intentHeader),
    Effect.flatMap((decodedIntent) =>
      makeEffectBffClientOptions({
        baseUrl,
        defaultApiPrefix,
        transformClient: options.transformClient,
        // Header construction skips undefined values, so absent optional headers stay absent: no intent
        // produces no `x-action-intent` at all.
        transportHeaders: {
          authorization: Redacted.value(credential),
          'cache-control': options.requestCache,
          'idempotency-key': idempotencyKey,
          'x-action-intent': Option.getOrUndefined(decodedIntent),
          'x-correlation-id': requestCorrelation,
          'x-ontos-composition-revision': options.compositionRevision,
          'x-ontos-reference-credentials':
            options.referenceCredentials === undefined ? undefined : Redacted.value(options.referenceCredentials),
          'x-trace-id': requestTrace,
        },
      }),
    ),
    // eslint-disable-next-line effect-native/no-per-operation-http-api-client -- #358 explicitly requires lazy uncached client construction so request metadata and credentials cannot survive across operations. expires: 2026-12-31.
    Effect.flatMap((clientOptions) => makeEffectHttpApiClient(api, clientOptions)),
  );
};
