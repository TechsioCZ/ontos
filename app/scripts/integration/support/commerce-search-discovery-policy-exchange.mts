import { randomUUID } from 'node:crypto';
import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
export const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const cursorEnvelope = /v1\.[a-z0-9-]{1,64}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+/u;
export const opaqueCursor = new RegExp(`^${cursorEnvelope.source}$`, 'u');
const allowed = new Set([
  'cache-control',
  'content-type',
  'content-length',
  'content-encoding',
  'connection',
  'date',
  'keep-alive',
  'transfer-encoding',
  'vary',
  'x-correlation-id',
]);
export const policyExchange = (
  d24BaseUrl: string,
  bearer: Redacted.Redacted,
  privateValues: readonly string[],
  privateHeaders: readonly string[],
) => {
  const correlations = new Set<string>();
  return Effect.fnUntraced(function* exchange(route: string, request: Schema.JsonObject, label: string) {
    const credential = Redacted.value(bearer);
    const sent = randomUUID();
    correlations.add(sent);
    const failure = (reason: string) => new Error(`${label}: ${reason}`);
    const response = yield* HttpBody.json(request).pipe(
      Effect.flatMap((body) =>
        HttpClient.post(`${d24BaseUrl}/storefront/v1/${route}`, {
          body,
          headers: { authorization: `Bearer ${credential}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
        }),
      ),
      Effect.withTracerEnabled(false),
      Effect.mapError(() => failure('transport failure')),
    );
    const { headers, status } = response;
    const received = headers['x-correlation-id'];
    const fields = Object.values(headers).map(normalize);
    if (
      status !== 200 ||
      headers['cache-control'] !== 'no-store' ||
      headers['content-type']?.split(';')[0] !== 'application/json' ||
      Object.keys(headers).some((key) => !allowed.has(key)) ||
      !isCorrelation(received) ||
      correlations.has(received.toLowerCase()) ||
      fields.some((field) => cursorEnvelope.test(field) || field.includes(normalize(credential))) ||
      privateHeaders.some((secret) => fields.some((field) => field.includes(secret)))
    ) {
      return yield* Effect.fail(failure('invalid headers or status'));
    }
    correlations.add(received.toLowerCase());
    const text = yield* response.text.pipe(
      Effect.withTracerEnabled(false),
      Effect.mapError(() => failure('unreadable answer')),
    );
    const normalized = normalize(text);
    const actual = Option.getOrUndefined(decode(text));
    if (
      actual === undefined ||
      normalized.includes(normalize(credential)) ||
      privateValues.some((value) => normalized.includes(value))
    ) {
      return yield* Effect.fail(failure('unexpected public answer'));
    }
    return actual;
  });
};
