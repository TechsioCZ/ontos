import { Cause, Context, Effect, Layer, Metric, Option, Schema, Stream } from 'effect';
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from 'effect/http';

import { projectOtlp } from './otlp-projection.ts';
import type { TelemetryConfig } from './telemetry-config.ts';
import { telemetryConfig } from './telemetry-config.ts';

const signals = ['logs', 'metrics', 'traces'] as const;
type Signal = (typeof signals)[number];
const failedBatches = Metric.counter('ontos.telemetry.export.failures', { incremental: true });
const maxBatchBytes = 512 * 1024;
const maxResponseBytes = 64 * 1024;
const zero = Schema.optional(Schema.Literals([0, '0']));
const decodeAck = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      partialSuccess: Schema.optional(
        Schema.Struct({
          errorMessage: Schema.optional(Schema.Literal('')),
          rejectedDataPoints: zero,
          rejectedLogRecords: zero,
          rejectedSpans: zero,
        }),
      ),
    }),
  ),
  { onExcessProperty: 'error' },
);

const accepted = Effect.fnUntraced(function* readAcknowledgement(
  response: HttpClientResponse.HttpClientResponse,
  probe: boolean,
) {
  const ok = probe
    ? response.status === 200 &&
      response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json'
    : response.status >= 200 && response.status < 300;
  const source = HttpClientResponse.toWeb(response);
  if (Option.isSome(source) && source.value.body === null) {
    return ok && !probe;
  }
  let bytes = 0;
  const body = yield* response.stream.pipe(
    Stream.takeWhile((chunk) => {
      bytes += chunk.byteLength;
      return bytes <= maxResponseBytes;
    }),
    Stream.mkUint8Array,
  );
  return (
    ok && bytes <= maxResponseBytes && (bytes === 0 ? !probe : Option.isSome(decodeAck(new TextDecoder().decode(body))))
  );
});

// The gateway rejects empty envelopes. A fully filtered batch is a local no-op, not an outage.
const emptyBatches = new Set(['{"resourceLogs":[]}', '{"resourceMetrics":[]}', '{"resourceSpans":[]}']);
const emptyBatch = (body: HttpBody.Uint8Array) =>
  body.body.byteLength < 32 && emptyBatches.has(new TextDecoder().decode(body.body));

const localRequest = HttpClientRequest.post('/v1/telemetry');
const acknowledged = () => HttpClientResponse.fromWeb(localRequest, new Response(null, { status: 204 }));

// A missing acknowledgement is terminal for this batch. Never pass the credential-bearing
// request, collector error text or an unbounded Retry-After to the native retry/logger path.
const rejected = Metric.update(failedBatches, 1).pipe(
  Effect.andThen(
    Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({
          request: localRequest,
          response: HttpClientResponse.fromWeb(localRequest, Response.error()),
        }),
      }),
    ),
  ),
);

const transportSettings = Context.make(FetchHttpClient.RequestInit, {
  credentials: 'omit',
  redirect: 'error',
  referrerPolicy: 'no-referrer',
}).pipe(Context.add(HttpClient.TracerPropagationEnabled, false));

// A health page on the standard port does not establish that it accepts OTLP.
// Use the raw client so this empty request cannot recurse into the exporter.
const probeReceiver = (client: HttpClient.HttpClient, url: string) =>
  client.post(url, { body: HttpBody.text('{}', 'application/json') }).pipe(
    Effect.flatMap((response) => accepted(response, true)),
    Effect.timeout('2 seconds'),
  );

const acceptedBatch = (response: HttpClientResponse.HttpClientResponse) => accepted(response, false);

export const developmentCollectorMode = Effect.gen(function* checkReceiver() {
  const config = yield* telemetryConfig;
  if (config.key !== undefined) {
    return 'configured';
  }
  const client = Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient);
  const checks = yield* Effect.forEach(signals, (signal) => probeReceiver(client, `${config.endpoint}/v1/${signal}`), {
    concurrency: 3,
  });
  return checks.every(Boolean) ? 'reuse' : 'local';
}).pipe(
  Effect.scoped,
  Effect.updateContext((context: Context.Context<never>) => Context.merge(context, transportSettings)),
  Effect.withTracerEnabled(false),
  Effect.timeout('2 seconds'),
  Effect.orElseSucceed(() => 'local'),
);

const isJsonBody = Schema.is(Schema.instanceOf(HttpBody.Uint8Array));

export const telemetryTransport = (config: TelemetryConfig) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* telemetryClient() {
      const fetchContext = yield* Layer.build(FetchHttpClient.layer);
      const client = Context.get(fetchContext, HttpClient.HttpClient);
      return client.pipe(
        HttpClient.mapRequest(
          config.key === undefined
            ? HttpClientRequest.removeHeader('authorization')
            : HttpClientRequest.bearerToken(config.key),
        ),
        HttpClient.transform((send, request) => {
          const { body } = request;
          if (
            request.method !== 'POST' ||
            !signals.some((signal) => request.url === `${config.endpoint}/v1/${signal}`) ||
            !isJsonBody(body) ||
            body.contentType !== 'application/json' ||
            body.body.byteLength > maxBatchBytes
          ) {
            return rejected;
          }
          if (emptyBatch(body)) {
            return Effect.succeed(acknowledged());
          }
          const ready = config.key === undefined ? probeReceiver(client, request.url) : Effect.succeed(true);
          return ready.pipe(
            Effect.flatMap((ok) => (ok ? send.pipe(Effect.flatMap(acceptedBatch)) : Effect.succeed(false))),
            Effect.updateContext((context: Context.Context<never>) => Context.merge(context, transportSettings)),
            Effect.withTracerEnabled(false),
            Effect.timeout('4 seconds'),
            Effect.matchCauseEffect({
              onFailure: (cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : rejected),
              onSuccess: (ok) => (ok ? Effect.succeed(acknowledged()) : rejected),
            }),
          );
        }),
      );
    }),
  );

/** The authenticated intake owns admission. Enforce the browser projection again at the credential boundary. */
export const postTelemetry = Effect.fnUntraced(
  function* postBrowserTelemetry<Payload>(signal: Signal, payload: Payload) {
    const config = yield* telemetryConfig;
    if (!signals.includes(signal)) {
      return false;
    }
    const body = yield* HttpBody.json(projectOtlp(signal, payload, 'browser'));
    if (emptyBatch(body)) {
      return false;
    }
    const transport = yield* Layer.build(telemetryTransport(config));
    const client = Context.get(transport, HttpClient.HttpClient);
    yield* client.post(`${config.endpoint}/v1/${signal}`, { body });
    return true;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);
