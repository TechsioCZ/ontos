import { Clock, Effect, Option, Ref, Result, Schema } from 'effect';
import type { Cookies } from 'effect/http';
import { HttpClient, HttpClientRequest } from 'effect/http';

/*
 * The proof's one HTTP primitive: a request whose real status, body and wall-clock time are kept, so every check can
 * report what DEV actually answered. A transport failure is an answer without a status. Nothing here retries.
 */

export const SHELL_API = '/shell-super-app-api';

/** A JSON value the proof composes itself from typed values. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
/** A JSON request body: one object of JSON values. */
export type JsonBody = Readonly<Record<string, JsonValue>>;

export const CorrelationIdSchema = Schema.String.check(Schema.isUUID(4), Schema.isLowercased()).pipe(
  Schema.brand('ProofCorrelationId'),
);
const isCorrelationId = Schema.is(CorrelationIdSchema);
/** One header name and value of an answer, as the HTTP client received them. */
type AnswerHeader = readonly [name: string, value: string | undefined];

export interface Exchange {
  readonly body: string;
  readonly correlationId?: typeof CorrelationIdSchema.Type;
  readonly elapsedMs: number;
  /** The response headers; absent only on a transport failure or a fixture that supplies none. */
  readonly headers?: readonly AnswerHeader[];
  readonly headerWaitMs?: number | null;
  /** The HTTP status, or null when no answer arrived (transport failure). */
  readonly status: number | null;
}

/** Sends one request and keeps its status, body, headers and elapsed time (sending to the last byte of the body). */
export const exchange = (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<Exchange> =>
  Effect.gen(function* timedExchange() {
    const started = yield* Clock.monotonicTimeNanos;
    let correlationId: Exchange['correlationId'];
    let headerWaitMs: number | null = null;
    const answered = yield* Effect.result(
      client.execute(request.pipe(HttpClientRequest.setHeader('cache-control', 'no-store'))).pipe(
        Effect.flatMap((response) =>
          Effect.gen(function* readBody() {
            headerWaitMs = Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000;
            const id = response.headers['x-correlation-id'];
            if (isCorrelationId(id)) {
              correlationId = id;
            }
            const body = yield* response.text;
            return { body, headers: Object.entries(response.headers), status: response.status };
          }),
        ),
      ),
    );
    const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000;
    const answer = Result.match(answered, {
      onFailure: (): Exchange => ({ body: '', elapsedMs, headerWaitMs, status: null }),
      onSuccess: ({ body, headers, status }): Exchange => ({ body, elapsedMs, headers, headerWaitMs, status }),
    });
    return correlationId === undefined ? answer : { ...answer, correlationId };
  });

/** The `httpStatus` member of a check: present exactly when a status is known. */
export const httpStatusField = (status: number | null): { readonly httpStatus?: number } =>
  status === null ? {} : { httpStatus: status };

/** The `httpStatus` member of a check for one answer. */
export const statusField = (answer: Exchange) => httpStatusField(answer.status);

/** The body of a 2xx answer decoded through the owner's schema; none for any other answer. */
export const decodeAnswer = <A, I>(schema: Schema.Codec<A, I>, answer: Exchange): Option.Option<A> =>
  answer.status !== null && answer.status >= 200 && answer.status < 300
    ? Schema.decodeUnknownOption(Schema.fromJsonString(schema))(answer.body)
    : Option.none();

const ProblemSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
});

export const consistentFirstPage = (count: number, total: number | undefined, continuation: string | undefined) =>
  continuation === undefined
    ? total === undefined || total === count
    : count > 0 && (total === undefined || total > count);

/** The problem code of a refusal (`code`, `error`, `title` or `type`), never its free text. */
export const problemOf = (answer: Exchange): string =>
  answer.status === 200
    ? 'invalid response body'
    : Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(ProblemSchema))(answer.body), {
        onNone: () => (answer.status === null ? 'transport' : 'no problem body'),
        onSome: ({ code, error, title, type }) => code ?? error ?? title ?? type ?? 'problem',
      });

/** One signed-in browser of the Shell: its own cookie jar and the Shell origin it sends as `origin`. */
export interface ShellBrowser {
  readonly client: HttpClient.HttpClient;
  readonly origin: string;
}

/** A new browser of the Shell with an empty cookie jar. */
export const openShellBrowser = (origin: string) =>
  Effect.gen(function* browser() {
    const jar = yield* Ref.make<readonly Cookies.Cookie[]>([]);
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.setHeaders({ origin })),
      HttpClient.withCookiesRef(jar),
    );
    return { client, origin } satisfies ShellBrowser;
  });

export const shellGet = (browser: ShellBrowser, path: string) =>
  exchange(browser.client, HttpClientRequest.get(`${browser.origin}${SHELL_API}${path}`));

export const shellPost = (browser: ShellBrowser, path: string, body: JsonBody) =>
  exchange(
    browser.client,
    HttpClientRequest.post(`${browser.origin}${SHELL_API}${path}`).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
  );
