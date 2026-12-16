import { request as httpRequest } from 'node:http';

import { Clock, DateTime, Effect, Schema } from 'effect';

import { sha256Hex, sha256OfBytes } from './digest.ts';
import { excerptOf, redactHeaders, redactText } from './exchange.ts';
import type { Exchange } from './exchange.ts';
import type { ExchangeOrigin } from './scenario.ts';

/*
 * A raw HTTP/1.1 client for the storefront deployments: it follows no redirect, takes no cookie, decodes nothing, and
 * connects to a loopback port while sending the Host header of the deployment under test, exactly as a browser that maps
 * `*.localhost` to loopback would. It records when each body chunk arrived, so a scenario can prove what was released
 * before a slow owner answered.
 */

export class RawHttpError extends Schema.TaggedError<RawHttpError>()('RawHttpError', {
  reason: Schema.String,
}) {}

export interface RawRequest {
  readonly body?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** The Host header the request states, port included as a browser would send it. */
  readonly host: string;
  readonly method?: string | undefined;
  readonly path: string;
  /** The loopback port the deployment listens on. */
  readonly port: number;
  readonly timeoutMillis?: number | undefined;
}

export interface RawResponse {
  readonly body: string;
  /** The body as it arrived: what its digest is taken of, so a binary file compares with its built bytes. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly chunks: readonly { readonly atMs: number; readonly bytes: number }[];
  readonly endAtMs: number;
  readonly firstByteAtMs: number;
  readonly headers: readonly (readonly [string, string])[];
  /** When the status and headers arrived, which is before any body byte; unstated where the client did not see it. */
  readonly headersAtMs?: number | undefined;
  /** When the request was sent, in milliseconds since the epoch; unstated where the client did not see it. */
  readonly sentAtMs?: number | undefined;
  readonly status: number;
  readonly statusText: string;
}

/** The value of a response header, case-insensitively; every repetition for `set-cookie`. */
export const headerValues = (response: Pick<RawResponse, 'headers'>, name: string): readonly string[] =>
  response.headers.filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);

export const headerValue = (response: Pick<RawResponse, 'headers'>, name: string): string | undefined =>
  headerValues(response, name)[0];

const pairsOf = (rawHeaders: readonly string[]): readonly (readonly [string, string])[] =>
  Array.from({ length: Math.floor(rawHeaders.length / 2) }, (_, index): readonly [string, string] => [
    rawHeaders[index * 2] ?? '',
    rawHeaders[index * 2 + 1] ?? '',
  ]);

export const rawRequest = Effect.fn('StorefrontAcceptance.rawRequest')(function* rawRequest(input: RawRequest) {
  const clock = yield* Clock.Clock;
  return yield* Effect.callback<RawResponse, RawHttpError>((resume) => {
    const sentAt = clock.currentTimeMillisUnsafe();
    const elapsed = () => clock.currentTimeMillisUnsafe() - sentAt;
    const request = httpRequest(
      {
        agent: false,
        headers: { accept: '*/*', connection: 'close', ...input.headers, host: input.host },
        host: '127.0.0.1',
        method: input.method ?? 'GET',
        path: input.path,
        port: input.port,
        timeout: input.timeoutMillis ?? 20_000,
      },
      (response) => {
        const headersAtMs = elapsed();
        const parts: Buffer[] = [];
        const chunks: { atMs: number; bytes: number }[] = [];
        response.on('data', (chunk: Buffer) => {
          parts.push(chunk);
          chunks.push({ atMs: elapsed(), bytes: chunk.length });
        });
        response.on('error', (error) => resume(Effect.fail(new RawHttpError({ reason: error.message }))));
        response.on('end', () => {
          const bytes = new Uint8Array(Buffer.concat(parts));
          resume(
            Effect.succeed({
              body: new TextDecoder().decode(bytes),
              bytes,
              chunks,
              endAtMs: elapsed(),
              firstByteAtMs: chunks[0]?.atMs ?? elapsed(),
              headers: pairsOf(response.rawHeaders),
              headersAtMs,
              sentAtMs: sentAt,
              status: response.statusCode ?? 0,
              statusText: response.statusMessage ?? '',
            }),
          );
        });
      },
    );
    request.on('timeout', () => {
      request.destroy(new Error('The request timed out'));
    });
    request.on('error', (error) => resume(Effect.fail(new RawHttpError({ reason: error.message }))));
    request.end(input.body);
    return Effect.sync(() => {
      request.destroy();
    });
  });
});

/** What a record states of the request: the port it reached and the Host header it claimed. */
export type RecordedRequest = Pick<RawRequest, 'headers' | 'host' | 'method' | 'path' | 'port'>;

/** Where a fault was injected and what it was. */
export interface Injection {
  readonly fault: string;
  readonly point: string;
}

export interface RecordOptions {
  readonly caller: string;
  readonly injection?: Injection | undefined;
  readonly language?: string | undefined;
  readonly note: string;
  readonly origin: ExchangeOrigin;
  readonly scenario: string;
  readonly secrets: readonly string[];
}

/** The sanitized record of one exchange, ready to be written as an artifact. */
export const recordRaw = Effect.fn('StorefrontAcceptance.recordRaw')(function* recordRaw(
  input: RecordedRequest,
  response: RawResponse,
  options: RecordOptions,
) {
  const { secrets } = options;
  const headers = Object.entries(input.headers ?? {});
  const cookies = headers.filter(([name]) => name.toLowerCase() === 'cookie').map(([, value]) => value);
  const exchange: Exchange = {
    caller: options.caller,
    injection: options.injection,
    language: options.language,
    note: options.note,
    origin: options.origin,
    request: {
      cookieSha256: cookies.length === 0 ? undefined : yield* sha256Hex(cookies.join('; ')),
      headers: redactHeaders(headers, secrets),
      host: input.host,
      method: input.method ?? 'GET',
      path: redactText(input.path, secrets),
      port: input.port,
    },
    response: {
      bodyBytes: response.bytes.byteLength,
      bodyExcerpt: excerptOf(response.body, secrets),
      bodySha256: yield* sha256OfBytes(response.bytes),
      chunks: response.chunks,
      endAtMs: response.endAtMs,
      firstByteAtMs: response.firstByteAtMs,
      headers: redactHeaders(response.headers, secrets),
      headersAtMs: response.headersAtMs,
      status: response.status,
    },
    scenario: options.scenario,
    startedAt: yield* DateTime.now,
  };
  return exchange;
});
